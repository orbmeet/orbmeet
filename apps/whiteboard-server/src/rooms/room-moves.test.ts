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
import { Room } from "./room.ts";
import { fakeAuthority } from "./room-test-support.ts";

// Two nodes sharing one R2 bucket, as production's do: a board moves between
// them by its generation.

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

describe("moving a board between nodes", () => {
  it("creates a new board at the generation it is first used at", async () => {
    const objects = createMemoryObjectStore();
    const { manager } = node(objects);

    await expect(dispatchSyncCommand("open", open(1), manager)).resolves.toMatchObject({ ok: true });

    expect(manager.openRoom(ROOM, "wb_a")!.document.generation).toBe(1);
  });

  it("hands a board off and loads it on the next node at the next generation", async () => {
    const objects = createMemoryObjectStore();
    const singapore = node(objects);
    const amsterdam = node(objects);
    await dispatchSyncCommand("open", open(1), singapore.manager);

    await expect(dispatchSyncCommand("handoff", { whiteboardRoomId: ROOM, whiteboardId: "wb_a", generation: 1 }, singapore.manager))
      .resolves.toEqual({ ok: true, savedGeneration: 1 });
    expect(roomDatabaseExists(singapore.dir, ROOM)).toBe(false);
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
    await expect(dispatchSyncCommand("handoff", { whiteboardRoomId: ROOM, whiteboardId: "wb_a", generation: 2 }, manager))
      .resolves.toMatchObject({ ok: false, reason: "conflict" });
  });

  it("refuses the generation it handed off while the Worker records the move", async () => {
    const objects = createMemoryObjectStore();
    const { dir, manager } = node(objects);
    await dispatchSyncCommand("open", open(1), manager);
    await dispatchSyncCommand("handoff", { whiteboardRoomId: ROOM, whiteboardId: "wb_a", generation: 1 }, manager);

    // A request decided before D1 named the next node must not reopen the
    // board here from the copy the handoff just saved.
    await expect(manager.prepare(ROOM, 1)).resolves.toMatchObject({ ok: false, reason: "conflict" });
    await expect(manager.prepare(ROOM, undefined)).resolves.toMatchObject({ ok: false, reason: "conflict" });
    await expect(dispatchSyncCommand("open", open(1), manager))
      .resolves.toMatchObject({ ok: false, reason: "conflict" });
    await expect(dispatchSyncCommand("open", open(), manager))
      .resolves.toMatchObject({ ok: false, reason: "conflict" });
    expect(roomDatabaseExists(dir, ROOM)).toBe(false);

    // The board coming back at a newer generation is served.
    await expect(dispatchSyncCommand("open", open(2), manager)).resolves.toMatchObject({ ok: true });
    expect(shapes(manager)).toBe(1);
  });

  it("serves the handed-off generation again once the short fence passes, avoiding a 2-minute blackout (n#3.3)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const objects = createMemoryObjectStore();
      const { manager } = node(objects);
      await dispatchSyncCommand("open", open(1), manager);
      await dispatchSyncCommand("handoff", { whiteboardRoomId: ROOM, whiteboardId: "wb_a", generation: 1 }, manager);

      // Immediately after handoff, generation 1 is fenced while D1 commits the move.
      await expect(dispatchSyncCommand("open", open(1), manager)).resolves.toMatchObject({
        ok: false,
        reason: "conflict",
      });

      // If D1 never commits the move (e.g. reply timed out or Worker crashed),
      // the fence expires after seconds instead of a 2-minute blackout.
      vi.setSystemTime(Date.now() + 5_000);

      await expect(dispatchSyncCommand("open", open(1), manager)).resolves.toMatchObject({ ok: true });
      expect(shapes(manager)).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a copy of its own that is newer than the newest saved one", async () => {
    const objects = createMemoryObjectStore();
    const { manager } = node(objects);
    await dispatchSyncCommand("open", open(1), manager);
    await manager.saveAllRooms();
    // A save that never reached R2: what this node holds is newer.
    objects.objects.clear();

    await dispatchSyncCommand("open", open(2), manager);

    expect(shapes(manager)).toBe(1);
    expect(manager.openRoom(ROOM, "wb_a")!.document.generation).toBe(2);
  });

  it("never lets a node the board moved on from overwrite the newer copy", async () => {
    const objects = createMemoryObjectStore();
    const stale = node(objects);
    const current = node(objects);
    await dispatchSyncCommand("open", open(1), stale.manager);
    await stale.manager.saveAllRooms();
    // The board moves without the stale node hearing (it was unreachable).
    await dispatchSyncCommand("open", open(2), current.manager);
    current.manager.openRoom(ROOM, "wb_a")!.document.store.setMeta("written-by", "current");
    await current.manager.saveAllRooms();

    // The stale node keeps writing, and saves: only under its own generation.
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
    await dispatchSyncCommand("handoff", { whiteboardRoomId: ROOM, whiteboardId: "wb_a", generation: 1 }, singapore.manager);
    await dispatchSyncCommand("open", open(2), amsterdam.manager);

    await amsterdam.manager.saveAllRooms();

    expect([...objects.objects.keys()]).toEqual([whiteboardRoomCopyKey(ROOM, 2)]);
  });

  it("hands an idle board off only while no one is connected to it", async () => {
    const objects = createMemoryObjectStore();
    const singapore = node(objects);
    await dispatchSyncCommand("open", open(1), singapore.manager);
    const handoff = { whiteboardRoomId: ROOM, whiteboardId: "wb_a", generation: 1, ifIdle: true };

    const connected = vi.spyOn(Room.prototype, "isEmpty").mockReturnValue(false);
    await expect(dispatchSyncCommand("handoff", handoff, singapore.manager))
      .resolves.toMatchObject({ ok: false, reason: "busy" });
    // Refused before anything changed: the board stays open here.
    expect(singapore.manager.openRoom(ROOM, "wb_a")).not.toBeNull();
    expect(roomDatabaseExists(singapore.dir, ROOM)).toBe(true);

    connected.mockReturnValue(true);
    await expect(dispatchSyncCommand("handoff", handoff, singapore.manager))
      .resolves.toEqual({ ok: true, savedGeneration: 1 });
    connected.mockRestore();
  });

  it("answers a handoff of a board this node does not hold", async () => {
    const { manager } = node(createMemoryObjectStore());

    await expect(dispatchSyncCommand("handoff", { whiteboardRoomId: ROOM, whiteboardId: "wb_a" }, manager))
      .resolves.toEqual({ ok: true, savedGeneration: null });
  });

  it("deletes a purged board's saved copies", async () => {
    const objects = createMemoryObjectStore();
    const { manager } = node(objects);
    await dispatchSyncCommand("open", open(1), manager);
    await manager.saveAllRooms();

    await dispatchSyncCommand("purge", { whiteboardRoomId: ROOM, whiteboardId: "wb_a" }, manager);

    expect(objects.objects.size).toBe(0);
  });

  it("creates a board at its own generation after it was read here as new and then moved away", async () => {
    // Seeding from a board nobody opened prepares it without creating it; the
    // generation it would have been created at must not outlive the move.
    const objects = createMemoryObjectStore();
    const singapore = node(objects);
    const amsterdam = node(objects);
    await expect(singapore.manager.seed("meet-b", "wb_b", "cmd-seed-1", {
      whiteboardRoomId: ROOM, whiteboardId: "wb_a", generation: 1,
    })).resolves.toMatchObject({ ok: true });
    await dispatchSyncCommand("handoff", { whiteboardRoomId: ROOM, whiteboardId: "wb_a", generation: 1 }, singapore.manager);
    await dispatchSyncCommand("open", open(2), amsterdam.manager);
    await dispatchSyncCommand("handoff", { whiteboardRoomId: ROOM, whiteboardId: "wb_a", generation: 2 }, amsterdam.manager);

    await expect(dispatchSyncCommand("open", open(3), singapore.manager)).resolves.toMatchObject({ ok: true });

    expect(singapore.manager.openRoom(ROOM, "wb_a")!.document.generation).toBe(3);
    await expect(dispatchSyncCommand("handoff", { whiteboardRoomId: ROOM, whiteboardId: "wb_a", generation: 3 }, singapore.manager))
      .resolves.toEqual({ ok: true, savedGeneration: 3 });
  });

  it("leaves no handoff fence behind a purge that ran while the board was being handed off", async () => {
    const objects = createMemoryObjectStore();
    const { dir, manager } = node(objects);
    await dispatchSyncCommand("open", open(1), manager);

    const handoff = manager.handoff(ROOM, "wb_a", 1);
    const purge = manager.purge(ROOM, "wb_a");
    await Promise.all([handoff, purge]);

    await expect(purge).resolves.toEqual({ ok: true, status: "purged" });
    await expect(manager.prepare(ROOM, undefined)).resolves.toBeNull();
    expect(roomDatabaseExists(dir, ROOM)).toBe(false);
    expect(objects.objects.size).toBe(0);
  });

  it("leaves a room it was refused to purge as it found it", async () => {
    const objects = createMemoryObjectStore();
    const first = node(objects);
    await dispatchSyncCommand("open", open(1), first.manager);
    await first.manager.closeAll();
    // A restarted process: the database is on disk, and no room is open.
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
    await dispatchSyncCommand("handoff", { whiteboardRoomId: ROOM, whiteboardId: "wb_a", generation: 1 }, amsterdam.manager);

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
    await dispatchSyncCommand("handoff", { whiteboardRoomId: ROOM, whiteboardId: "wb_a", generation: 1 }, amsterdam.manager);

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

    // Concurrent prepare() + openRoomForSocket()/withRoom() on a hot resident board all succeed.
    const results = await Promise.all(
      Array.from({ length: 5 }, async (_, index) => {
        const preparing = manager.prepare(ROOM, 2);
        // Fast path never fences the resident room while resolving.
        expect(manager.getRoomIfExists(ROOM)).not.toBeNull();
        expect(await preparing).toBeNull();
        if (index % 2 === 0) {
          return manager.openRoomForSocket(ROOM, "wb_a")?.document.generation ?? null;
        }
        return manager.withRoom(ROOM, "wb_a", (room) => room.document.generation);
      }),
    );
    expect(results).toEqual([2, 2, 2, 2, 2]);

    // A stale-generation prepare() returns conflict without fencing the live room.
    const stale = manager.prepare(ROOM, 1);
    expect(manager.getRoomIfExists(ROOM)).not.toBeNull();
    await expect(stale).resolves.toMatchObject({ ok: false, reason: "conflict" });
  });
});
