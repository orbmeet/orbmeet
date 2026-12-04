import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { whiteboardRoomCopyKey } from "@orbmeet/whiteboard-core/document-keys";
import type { WhiteboardRoomId } from "@orbmeet/whiteboard-core/whiteboard-room-id";
import { dispatchSyncCommand } from "../http/commands.ts";
import { createMemoryObjectStore, type ObjectStore } from "../persistence/r2.ts";
import { roomDatabaseExists } from "../persistence/room-storage.ts";
import { RoomManager } from "./room-manager.ts";
import { fakeAuthority } from "./room-test-support.ts";

// Two nodes sharing one R2 bucket, as production's do: on cold failover the
// surviving node loads the latest saved copy at the next generation.

const managers: RoomManager[] = [];
const dirs: string[] = [];

function node(objects: ObjectStore): { dir: string; manager: RoomManager } {
  const dir = mkdtempSync(join(tmpdir(), "wb-moves-"));
  dirs.push(dir);
  const manager = new RoomManager(dir, { objects, authority: fakeAuthority() });
  managers.push(manager);
  return { dir, manager };
}

afterEach(async () => {
  for (const manager of managers.splice(0)) await manager.closeAll();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const ROOM = "meet-a" as WhiteboardRoomId;
let commands = 0;
const open = (generation?: number) => ({
  whiteboardRoomId: ROOM,
  whiteboardId: "wb_a",
  commandId: `cmd-open-${++commands}`,
  ...(generation === undefined ? {} : { generation }),
});

function shapes(manager: RoomManager): number {
  const snapshot = manager.openRoom(ROOM, "wb_a")!.document.currentSnapshot();
  return snapshot.documents.filter((document) => document.state.typeName === "shape").length;
}

describe("cold failover and generations", () => {
  it("creates a new board at the generation it is first used at", async () => {
    const objects = createMemoryObjectStore();
    const { manager } = node(objects);

    await expect(dispatchSyncCommand("open", open(1), manager)).resolves.toMatchObject({ ok: true });

    expect(manager.openRoom(ROOM, "wb_a")!.document.generation).toBe(1);
  });

  it("loads a board's saved R2 copy on another node at the next generation", async () => {
    const objects = createMemoryObjectStore();
    const singapore = node(objects);
    const amsterdam = node(objects);
    await dispatchSyncCommand("open", open(1), singapore.manager);
    await singapore.manager.saveAllRooms();
    expect(objects.objects.has(whiteboardRoomCopyKey(ROOM, 1))).toBe(true);

    await expect(dispatchSyncCommand("open", open(2), amsterdam.manager)).resolves.toMatchObject({ ok: true });
    expect(shapes(amsterdam.manager)).toBe(1);
    expect(amsterdam.manager.openRoom(ROOM, "wb_a")!.document.generation).toBe(2);
  });

  it("refuses a request made for a generation the board has moved on from", async () => {
    const objects = createMemoryObjectStore();
    const { manager } = node(objects);
    await dispatchSyncCommand("open", open(3), manager);

    await expect(dispatchSyncCommand("open", open(2), manager))
      .resolves.toMatchObject({ ok: false, reason: "conflict" });
  });

  it("keeps a copy of its own that is newer than the newest saved one", async () => {
    const objects = createMemoryObjectStore();
    const { manager } = node(objects);
    await dispatchSyncCommand("open", open(1), manager);
    await manager.saveAllRooms();
    objects.objects.clear();

    await dispatchSyncCommand("open", open(2), manager);

    expect(shapes(manager)).toBe(1);
    expect(manager.openRoom(ROOM, "wb_a")!.document.generation).toBe(2);
  });

  it("never lets a stale node overwrite a newer generation copy", async () => {
    const objects = createMemoryObjectStore();
    const stale = node(objects);
    const current = node(objects);
    await dispatchSyncCommand("open", open(1), stale.manager);
    await stale.manager.saveAllRooms();
    await dispatchSyncCommand("open", open(2), current.manager);
    current.manager.openRoom(ROOM, "wb_a")!.document.store.setMeta("written-by", "current");
    await current.manager.saveAllRooms();

    stale.manager.openRoom(ROOM, "wb_a")!.document.store.setMeta("written-by", "stale");
    await stale.manager.saveAllRooms();
    expect(objects.objects.has(whiteboardRoomCopyKey(ROOM, 1))).toBe(true);

    const third = node(objects);
    await dispatchSyncCommand("open", open(3), third.manager);
    expect(third.manager.openRoom(ROOM, "wb_a")!.document.store.getMeta("written-by")).toBe("current");
  });

  it("deletes older generations once a newer one is saved", async () => {
    const objects = createMemoryObjectStore();
    const singapore = node(objects);
    const amsterdam = node(objects);
    await dispatchSyncCommand("open", open(1), singapore.manager);
    await singapore.manager.saveAllRooms();
    await dispatchSyncCommand("open", open(2), amsterdam.manager);

    await amsterdam.manager.saveAllRooms();

    expect([...objects.objects.keys()]).toEqual([whiteboardRoomCopyKey(ROOM, 2)]);
  });

  it("deletes a purged board's saved copies", async () => {
    const objects = createMemoryObjectStore();
    const { manager } = node(objects);
    await dispatchSyncCommand("open", open(1), manager);
    await manager.saveAllRooms();

    await dispatchSyncCommand("purge", { whiteboardRoomId: ROOM, whiteboardId: "wb_a" }, manager);

    expect(objects.objects.size).toBe(0);
  });

  it("leaves a room it was refused to purge as it found it", async () => {
    const objects = createMemoryObjectStore();
    const first = node(objects);
    await dispatchSyncCommand("open", open(1), first.manager);
    await first.manager.closeAll();
    const manager = new RoomManager(first.dir, { objects, authority: fakeAuthority() });
    managers.push(manager);

    await expect(manager.purge(ROOM, "wb_other")).resolves.toMatchObject({ ok: false, reason: "conflict" });
    expect(manager.roomCount).toBe(0);
    expect(roomDatabaseExists(first.dir, ROOM)).toBe(true);
  });

  it("refuses to seed a board while a newer copy of it is still loading", async () => {
    const objects = createMemoryObjectStore();
    const singapore = node(objects);
    const amsterdam = node(objects);
    await dispatchSyncCommand("open", open(1), amsterdam.manager);
    await amsterdam.manager.saveAllRooms();

    const preparing = singapore.manager.prepare(ROOM, 2);
    await expect(singapore.manager.seed(ROOM, "wb_a", "cmd-seed-2", {
      whiteboardRoomId: "meet-source", whiteboardId: "wb_source", generation: 1,
    })).resolves.toMatchObject({ ok: false, reason: "conflict" });
    await expect(preparing).resolves.toBeNull();
    expect(shapes(singapore.manager)).toBe(1);
  });

  it("coalesces concurrent prepare() calls for a cold board so every caller opens the room", async () => {
    const inner = createMemoryObjectStore();
    const amsterdam = node(inner);
    await dispatchSyncCommand("open", open(1), amsterdam.manager);
    await amsterdam.manager.saveAllRooms();

    let getCalls = 0;
    let releaseGet = () => {};
    const getGate = new Promise<void>((resolve) => {
      releaseGet = resolve;
    });
    const gatedObjects: ObjectStore = {
      ...inner,
      async get(key) {
        getCalls += 1;
        await getGate;
        return inner.get(key);
      },
    };
    const singapore = node(gatedObjects);

    const callers = Array.from({ length: 5 }, async (_, index) => {
      const failure = await singapore.manager.prepare(ROOM, 2);
      expect(failure).toBeNull();
      if (index % 2 === 0) {
        return singapore.manager.openRoomForSocket(ROOM, "wb_a")?.document.generation ?? null;
      }
      return singapore.manager.withRoom(ROOM, "wb_a", (room) => room.document.generation);
    });

    await vi.waitFor(() => expect(getCalls).toBe(1));
    releaseGet();

    expect(await Promise.all(callers)).toEqual([2, 2, 2, 2, 2]);
    expect(getCalls).toBe(1);
  });

  it("fast-paths prepare() on a resident board without fencing concurrent callers or stale tokens", async () => {
    const objects = createMemoryObjectStore();
    const { manager } = node(objects);
    await dispatchSyncCommand("open", open(2), manager);

    const results = await Promise.all(
      Array.from({ length: 5 }, async (_, index) => {
        const preparing = manager.prepare(ROOM, 2);
        expect(manager.getRoomIfExists(ROOM)).not.toBeNull();
        expect(await preparing).toBeNull();
        if (index % 2 === 0) {
          return manager.openRoomForSocket(ROOM, "wb_a")?.document.generation ?? null;
        }
        return manager.withRoom(ROOM, "wb_a", (room) => room.document.generation);
      }),
    );
    expect(results).toEqual([2, 2, 2, 2, 2]);

    const stale = manager.prepare(ROOM, 1);
    expect(manager.getRoomIfExists(ROOM)).not.toBeNull();
    await expect(stale).resolves.toMatchObject({ ok: false, reason: "conflict" });
  });

  it("fences live-only commands against resident generation without loading cold rooms from R2", async () => {
    let getCalls = 0;
    const baseObjects = createMemoryObjectStore();
    const countedObjects: ObjectStore = {
      ...baseObjects,
      async get(key) {
        getCalls += 1;
        return baseObjects.get(key);
      },
    };
    const { manager } = node(countedObjects);

    // Cold room: pageAdd skips R2 completely and reports unavailable.
    const cold = await dispatchSyncCommand("pageAdd", {
      whiteboardRoomId: ROOM,
      generation: 1,
      userId: "user_1",
      commandId: "cmd_cold",
      name: "Cold",
    }, manager);
    expect(cold).toMatchObject({ ok: false, reason: "unavailable" });
    expect(getCalls).toBe(0);

    // Resident room at gen 2: stale gen 1 is rejected with conflict.
    await dispatchSyncCommand("open", open(2), manager);
    expect(manager.openRoom(ROOM, "wb_a")!.document.generation).toBe(2);
    const stale = await dispatchSyncCommand("pageAdd", {
      whiteboardRoomId: ROOM,
      generation: 1,
      userId: "user_1",
      commandId: "cmd_stale",
      name: "Stale",
    }, manager);
    expect(stale).toMatchObject({ ok: false, reason: "conflict" });

    // Board moved away and returned at gen 4 while gen 2 is still resident:
    // fenceResident closes the stale resident room instead of accepting a write against gen 2.
    const movedBack = await dispatchSyncCommand("pageAdd", {
      whiteboardRoomId: ROOM,
      generation: 4,
      userId: "user_1",
      commandId: "cmd_moved_back",
      name: "MovedBack",
    }, manager);
    expect(movedBack).toMatchObject({ ok: false, reason: "unavailable" });
    expect(manager.getRoomIfExists(ROOM)).toBeNull();
  });
});
