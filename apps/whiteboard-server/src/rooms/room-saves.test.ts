import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { whiteboardRoomCopyKey } from "@orbmeet/whiteboard-core/document-keys";
import type { WhiteboardRoomId } from "@orbmeet/whiteboard-core/whiteboard-room-id";
import { dispatchSyncCommand } from "../http/commands.ts";
import { createMemoryObjectStore, type ObjectStore } from "../persistence/r2.ts";
import { openSqliteDatabase } from "../persistence/sqlite.ts";
import { RoomManager } from "./room-manager.ts";
import { RoomManagerUnavailableError } from "./room-manager-types.ts";
import { fakeAuthority } from "./room-test-support.ts";

const ROOM = "meet-saves" as WhiteboardRoomId;
const managers: RoomManager[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const manager of managers.splice(0)) await manager.closeAll();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** An object store whose uploads wait until the test lets them through. */
function gatedObjects() {
  const objects = createMemoryObjectStore();
  const waiting: Array<() => void> = [];
  let puts = 0;
  const store: ObjectStore = {
    ...objects,
    async put(key, body, metadata, expectedEtag) {
      puts += 1;
      await new Promise<void>((release) => waiting.push(release));
      await objects.put(key, body, metadata, expectedEtag);
    },
  };
  return {
    store,
    objects,
    puts: () => puts,
    async releaseNext() {
      while (waiting.length === 0) await new Promise((resolve) => setTimeout(resolve, 1));
      waiting.shift()!();
    },
  };
}

async function openRoom(objects: ObjectStore): Promise<{ dir: string; manager: RoomManager }> {
  const dir = mkdtempSync(join(tmpdir(), "wb-saves-"));
  dirs.push(dir);
  const manager = new RoomManager(dir, { objects, authority: fakeAuthority() });
  managers.push(manager);
  await dispatchSyncCommand(
    "open",
    { whiteboardRoomId: ROOM, whiteboardId: "wb_saves", commandId: "cmd-open-saves", generation: 1 },
    manager,
  );
  return { dir, manager };
}

/** Change the room's database the way a write would, so its fingerprint moves on. */
function touch(dir: string, value: string): void {
  const db = openSqliteDatabase(join(dir, `${ROOM}.db`));
  try {
    db.prepare("INSERT OR REPLACE INTO whiteboard_meta (key, value) VALUES ('test-touch', ?)").run(value);
  } finally {
    db.close();
  }
}

describe("saving rooms to R2", () => {
  it("saves at most two rooms at once, however many separate calls ask", async () => {
    const gated = gatedObjects();
    const { manager } = await openRoom(gated.store);
    const others = ["meet-saves-b", "meet-saves-c", "meet-saves-d"] as WhiteboardRoomId[];
    for (const [index, room] of others.entries()) {
      await dispatchSyncCommand(
        "open",
        { whiteboardRoomId: room, whiteboardId: `wb_saves_${index}`, commandId: `cmd-open-${index}`, generation: 1 },
        manager,
      );
    }
    const before = gated.puts();

    const saves = [ROOM, ...others].map((room) => manager.saveRooms([room], { fresh: true }));
    await expect.poll(() => gated.puts()).toBe(before + 2);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(gated.puts()).toBe(before + 2);

    for (let released = 0; released < 4; released += 1) await gated.releaseNext();
    await Promise.all(saves);
    expect(gated.puts()).toBe(before + 4);
  });

  it("joins a save already running for a room instead of queueing another behind it", async () => {
    const gated = gatedObjects();
    const { manager } = await openRoom(gated.store);

    const first = manager.saveRooms([ROOM], { fresh: false });
    const second = manager.saveRooms([ROOM], { fresh: false });
    await gated.releaseNext();
    await Promise.all([first, second]);

    expect(gated.puts()).toBe(1);
    expect(gated.objects.objects.has(whiteboardRoomCopyKey(ROOM, 1))).toBe(true);
  });

  it("saves again after a running save when asked for everything written so far", async () => {
    const gated = gatedObjects();
    const { dir, manager } = await openRoom(gated.store);

    const periodic = manager.saveRooms([ROOM], { fresh: false });
    while (gated.puts() === 0) await new Promise((resolve) => setTimeout(resolve, 1));
    // Written after the running save copied the database.
    touch(dir, "after-the-copy");
    const shutdown = manager.saveRooms([ROOM], { fresh: true });
    await gated.releaseNext();
    await gated.releaseNext();
    await Promise.all([periodic, shutdown]);

    expect(gated.puts()).toBe(2);
  });

  it("lets a save already on its way land before a purge deletes the copies, and starts none after", async () => {
    const gated = gatedObjects();
    const { dir, manager } = await openRoom(gated.store);

    const periodic = manager.saveRooms([ROOM], { fresh: false });
    while (gated.puts() === 0) await new Promise((resolve) => setTimeout(resolve, 1));
    const purge = dispatchSyncCommand("purge", { whiteboardRoomId: ROOM, whiteboardId: "wb_saves" }, manager);
    // A round that comes due while the purge waits saves nothing.
    touch(dir, "during-the-purge");
    const queued = manager.saveRooms([ROOM], { fresh: true });
    await gated.releaseNext();
    await Promise.all([periodic, purge, queued]);

    expect(gated.puts()).toBe(1);
    expect([...gated.objects.objects.keys()].filter((key) => key.includes(ROOM))).toEqual([]);
  });

  it("skips a room that has not changed since its last saved copy", async () => {
    const objects = createMemoryObjectStore();
    let puts = 0;
    const counting: ObjectStore = { ...objects, put: async (...args) => { puts += 1; await objects.put(...args); } };
    const { manager } = await openRoom(counting);

    await manager.saveRooms([ROOM], { fresh: true });
    await manager.saveRooms([ROOM], { fresh: true });

    expect(puts).toBe(1);
  });

  it("skips clean rooms and saves only dirty rooms during closeAll", async () => {
    const objects = createMemoryObjectStore();
    const putKeys: string[] = [];
    const counting: ObjectStore = {
      ...objects,
      put: async (key, body, metadata, expectedEtag) => {
        putKeys.push(key);
        await objects.put(key, body, metadata, expectedEtag);
      },
    };
    const { dir, manager } = await openRoom(counting);
    const cleanRoom = "meet-saves-clean" as WhiteboardRoomId;
    await dispatchSyncCommand(
      "open",
      { whiteboardRoomId: cleanRoom, whiteboardId: "wb_clean", commandId: "cmd-open-clean", generation: 1 },
      manager,
    );

    // Save both rooms so both are clean, then dirty only `ROOM`.
    await manager.saveRooms([ROOM, cleanRoom], { fresh: true });
    putKeys.length = 0;
    touch(dir, "dirty-before-shutdown");

    await manager.closeAll();

    expect(putKeys).toEqual([whiteboardRoomCopyKey(ROOM, 1)]);
  });

  it("raises save concurrency during closeAll so dirty rooms drain faster than live traffic", async () => {
    const gated = gatedObjects();
    const { manager } = await openRoom(gated.store);
    const others = ["meet-drain-b", "meet-drain-c", "meet-drain-d", "meet-drain-e"] as WhiteboardRoomId[];
    for (const [index, room] of others.entries()) {
      await dispatchSyncCommand(
        "open",
        { whiteboardRoomId: room, whiteboardId: `wb_drain_${index}`, commandId: `cmd-drain-${index}`, generation: 1 },
        manager,
      );
    }

    const closing = manager.closeAll();
    // All 5 dirty rooms start uploading concurrently (live traffic limit is 2).
    await expect.poll(() => gated.puts()).toBe(5);

    for (let released = 0; released < 5; released += 1) await gated.releaseNext();
    await closing;
  });

  it("retries a failed room save during closeAll even after the room left the resident map", async () => {
    const objects = createMemoryObjectStore();
    let failFirstPut = true;
    let puts = 0;
    const flaky: ObjectStore = {
      ...objects,
      async put(key, body, metadata, expectedEtag) {
        puts += 1;
        if (failFirstPut) {
          failFirstPut = false;
          throw new Error("transient R2 outage");
        }
        await objects.put(key, body, metadata, expectedEtag);
      },
    };
    const { dir, manager } = await openRoom(flaky);
    touch(dir, "edited-before-idle");

    // Simulate a room whose idle save failed after leaving `this.rooms`.
    await manager.saveRooms([ROOM], { fresh: true });
    expect(puts).toBe(1);
    expect(objects.objects.has(whiteboardRoomCopyKey(ROOM, 1))).toBe(false);

    await manager.closeAll();

    expect(puts).toBe(2);
    expect(objects.objects.has(whiteboardRoomCopyKey(ROOM, 1))).toBe(true);
  });

  it("keeps a room tracked for periodic save and closeAll when R2 fails during handoff", async () => {
    const objects = createMemoryObjectStore();
    let failFirstPut = true;
    let puts = 0;
    const flaky: ObjectStore = {
      ...objects,
      async put(key, body, metadata, expectedEtag) {
        puts += 1;
        if (failFirstPut) {
          failFirstPut = false;
          throw new Error("transient R2 outage during handoff");
        }
        await objects.put(key, body, metadata, expectedEtag);
      },
    };
    const { dir, manager } = await openRoom(flaky);
    touch(dir, "edited-before-failed-handoff");

    // handoff closes the resident room before attempting R2 save; the transient
    // failure removes the room from `this.rooms` but must keep it pending save.
    const result = await manager.handoff(ROOM, "wb_saves", 1);
    expect(result).toMatchObject({ ok: false, reason: "unavailable" });
    expect(manager.roomCount).toBe(0);
    expect(puts).toBe(1);
    expect(objects.objects.has(whiteboardRoomCopyKey(ROOM, 1))).toBe(false);

    await manager.closeAll();

    expect(puts).toBe(2);
    expect(objects.objects.has(whiteboardRoomCopyKey(ROOM, 1))).toBe(true);
  });

  it("flushes a room in closeAll when shutdown arrives mid-handoff while draining operations", async () => {
    const objects = createMemoryObjectStore();
    const { dir, manager } = await openRoom(objects);
    const room = manager.openRoom(ROOM, "wb_saves")!;
    touch(dir, "edited-before-mid-handoff-shutdown");

    // Hold an in-flight operation so handoff pauses inside closeResidentRoom().
    expect(room.connections.beginOperation()).toBe(true);
    const handoff = manager.handoff(ROOM, "wb_saves", 1);

    // Shutdown begins before handoff finishes draining; once the operation ends,
    // closeResidentRoom() removes the room from `this.rooms` and handoff aborts
    // at assertAcceptingWork() before calling saveRoom().
    manager.beginShutdown();
    room.connections.endOperation();
    await expect(handoff).rejects.toBeInstanceOf(RoomManagerUnavailableError);
    expect(manager.roomCount).toBe(0);
    expect(objects.objects.has(whiteboardRoomCopyKey(ROOM, 1))).toBe(false);

    // closeAll() must still flush the dirty SQLite DB via pendingSaveRooms.
    await manager.closeAll();
    expect(objects.objects.has(whiteboardRoomCopyKey(ROOM, 1))).toBe(true);
  });
});
