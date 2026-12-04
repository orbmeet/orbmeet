import { beforeEach, describe, expect, it } from "vitest";
import { env as workerEnv } from "cloudflare:workers";
import { nodeHealth, users, whiteboards } from "@orbmeet/db/schema";
import { createTestDb, type TestDb } from "@/test/db";
import { seedPersonalSpace } from "@/test/fixtures";
import { nodeForNewBoard, placeBoard } from "./board-placement.server";

const NOW = new Date("2026-10-11T00:00:00.000Z");
const FROM_LONDON = { sg1: 170, ams1: 8 };

function node(id: string, weight = 1) {
  const key = (kind: string) => ({ [`${id}-${kind}`]: `${id}-${kind}-${"k".repeat(40)}` });
  return {
    weight,
    media: { url: `wss://${id}.rtc.example`, capacity: 100, keys: key("lk") },
    whiteboard: { url: `https://${id}.whiteboard.example`, jwt: key("jwt"), command: key("cmd"), callback: key("cb") },
  };
}

const env = (nodes: Record<string, object> = {}) => ({
  DB: workerEnv.DB,
  NODES: JSON.stringify({ sg1: node("sg1"), ams1: node("ams1"), ...nodes }),
}) as unknown as Env;

async function recordFailures(nodeId: string, service: "media" | "whiteboard", failures: number) {
  await db.insert(nodeHealth).values({ nodeId, service, checkedAt: NOW, failures });
}

let db: TestDb;

beforeEach(async () => {
  db = await createTestDb();
  await db.insert(users).values({
    id: "user_1",
    name: "User One",
    email: "user@example.com",
    normalizedEmail: "user@example.com",
    createdAt: NOW,
    updatedAt: NOW,
  });
  await seedPersonalSpace(db, "user_1", { now: NOW });
});

async function insertBoard(syncNodeId: string | null, syncGeneration = 0) {
  await db.insert(whiteboards).values({
    id: "wb_1",
    syncRoomId: "wb_1",
    syncNodeId,
    syncGeneration,
    spaceId: "user_1_space",
    title: "Board",
    status: "active",
    createdByUserId: "user_1",
    createdAt: NOW,
    updatedAt: NOW,
  });
}

async function boardRow() {
  return db.query.whiteboards.findFirst({ where: { id: "wb_1" }, columns: { syncNodeId: true, syncGeneration: true } });
}

describe("placeBoard", () => {
  it("gives a board with no node yet the one nearest its editor", async () => {
    await insertBoard(null);

    const placement = await placeBoard(db, env(), "wb_1", { kind: "editor", latencies: FROM_LONDON });

    expect(placement).toMatchObject({ node: { id: "ams1" }, generation: 1 });
    expect(await boardRow()).toEqual({ syncNodeId: "ams1", syncGeneration: 1 });
  });

  it("keeps a board pinned to its healthy node for editors and meetings without live handoff", async () => {
    await insertBoard("sg1", 1);

    const forEditor = await placeBoard(db, env(), "wb_1", { kind: "editor", latencies: FROM_LONDON });
    const forMeeting = await placeBoard(db, env(), "wb_1", { kind: "meeting", meetingId: "m1", mediaNodeId: "ams1" });

    expect(forEditor).toMatchObject({ node: { id: "sg1" }, generation: 1 });
    expect(forMeeting).toMatchObject({ node: { id: "sg1" }, generation: 1 });
    expect(await boardRow()).toEqual({ syncNodeId: "sg1", syncGeneration: 1 });
  });

  it("fails a board over off a down node to the nearest healthy node", async () => {
    await insertBoard("sg1", 1);
    await recordFailures("sg1", "whiteboard", 2);

    const placement = await placeBoard(db, env(), "wb_1", { kind: "editor", latencies: FROM_LONDON });

    expect(placement).toMatchObject({ node: { id: "ams1" }, generation: 2 });
    expect(await boardRow()).toEqual({ syncNodeId: "ams1", syncGeneration: 2 });
  });

  it("keeps a board on a node whose LiveKit is down: only its sync server's health counts", async () => {
    await insertBoard("sg1", 1);
    await recordFailures("sg1", "media", 5);

    const placement = await placeBoard(db, env(), "wb_1", { kind: "editor", latencies: FROM_LONDON });

    expect(placement).toMatchObject({ node: { id: "sg1" }, generation: 1 });
  });

  it("keeps an active board pinned on a healthy retiring node instead of uncoordinated cold failover", async () => {
    await insertBoard("sg1", 1);
    const retiringEnv = env({ sg1: node("sg1", 0) });

    const forService = await placeBoard(db, retiringEnv, "wb_1", { kind: "service" });
    expect(forService).toMatchObject({ node: { id: "sg1" }, generation: 1 });

    const forSameMeeting = await placeBoard(db, retiringEnv, "wb_1", { kind: "meeting", meetingId: "m1", mediaNodeId: "sg1" });
    expect(forSameMeeting).toMatchObject({ node: { id: "sg1" }, generation: 1 });

    const forEditor = await placeBoard(db, retiringEnv, "wb_1", { kind: "editor", latencies: FROM_LONDON });
    expect(forEditor).toMatchObject({ node: { id: "sg1" }, generation: 1 });
    expect(await boardRow()).toEqual({ syncNodeId: "sg1", syncGeneration: 1 });
  });

  it("avoids cold-placing a board onto a retiring meeting node when another weighted node is up", async () => {
    await insertBoard(null);
    const retiringEnv = env({ sg1: node("sg1", 0) });

    const placement = await placeBoard(db, retiringEnv, "wb_1", { kind: "meeting", meetingId: "m1", mediaNodeId: "sg1" });
    expect(placement).toMatchObject({ node: { id: "ams1" }, generation: 1 });
  });

  it("avoids placing a cold board onto a node with a recent probe failure when a healthy node exists", async () => {
    await insertBoard(null);
    await recordFailures("ams1", "whiteboard", 1);
    await recordFailures("sg1", "whiteboard", 0);

    const placement = await placeBoard(db, env(), "wb_1", { kind: "editor", latencies: FROM_LONDON });
    expect(placement).toMatchObject({ node: { id: "sg1" }, generation: 1 });
  });

  it("keeps weight-zero draining nodes behind active nodes with unknown health or a single probe failure", async () => {
    await insertBoard(null);
    await recordFailures("sg1", "whiteboard", 0);
    await recordFailures("ams1", "whiteboard", 1);
    const drainingEnv = env({ sg1: node("sg1", 0), ams1: node("ams1", 1) });

    const placement = await placeBoard(db, drainingEnv, "wb_1", { kind: "editor", latencies: FROM_LONDON });
    expect(placement).toMatchObject({ node: { id: "ams1" }, generation: 1 });

    const created = await nodeForNewBoard(db, drainingEnv, FROM_LONDON, "wb_new");
    expect(created.id).toBe("ams1");
  });

  it("answers null for a board with no row", async () => {
    expect(await placeBoard(db, env(), "wb_missing", { kind: "service" })).toBeNull();
  });
});
