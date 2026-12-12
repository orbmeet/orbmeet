import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { createEmptyBoardDocument } from "@orbmeet/whiteboard-core/document";
import { whiteboardRoomCheckpointKey, whiteboardRoomOpSegmentKey } from "@orbmeet/whiteboard-core/document-keys";
import { toWhiteboardRoomId } from "@orbmeet/whiteboard-core/whiteboard-room-id";
import type { BoardOp } from "@orbmeet/whiteboard-core/ops";
import type { ServerWireMessage } from "@orbmeet/whiteboard-core/wire";
import { afterEach, expect, it } from "vitest";
import { createMemoryObjectStore } from "../persistence/r2.ts";
import { hydrateRoomFromR2 } from "../persistence/room-store.ts";
import { openSqliteDatabase } from "../persistence/sqlite.ts";
import type { Room } from "./room.ts";
import { RoomManager } from "./room-manager.ts";

const id = toWhiteboardRoomId("recovery");
const request = {
  whiteboardRoomId: id, generation: 1, whiteboardId: "board",
  commandId: "restore1", sourceKey: "source", restorePointKey: "backup",
};
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function open(objects = createMemoryObjectStore(), generation = 1) {
  const dataDir = mkdtempSync(join(tmpdir(), "wb-recovery-"));
  const manager = new RoomManager({ dataDir, objects, authority: { verdicts: async () => [] }, assertOwned() {} });
  cleanups.push(async () => {
    await manager.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const room = await manager.prepare(id, generation);
  if (room === "conflict") throw new Error("Unexpected generation conflict");
  const source = createEmptyBoardDocument("restored");
  await objects.put("source", new TextEncoder().encode(JSON.stringify(source)), {});
  return { manager, room, objects, restore: () => manager.executeCommand("restore", { ...request, generation }) };
}

function editor(room: Room, sub = "alice") {
  const messages: ServerWireMessage[] = [];
  const session = room.connect({
    readyState: 1, bufferedAmount: 0, send: data => messages.push(JSON.parse(data)),
    close() {}, terminate() {},
  }, {
    sid: id, sub, name: sub, connectionId: sub, role: "participant", grantPrincipal: { type: "user", id: sub },
    capabilities: { canEditWhiteboard: true, canControlSurface: false, canManageWhiteboard: false },
    exp: 1, iat: 0, iss: "test", aud: "test",
  })!;
  room.handleMessage(session.sessionId, JSON.stringify({ type: "hello" }));
  return (name: string, op: BoardOp = { op: "page.update", pageId: "page_1", patch: { name } }) => {
    room.handleMessage(session.sessionId, JSON.stringify({ type: "op", clientOpId: name, op }));
    expect(messages.at(-1)).toMatchObject({ type: "op", clientOpId: name });
  };
}

it("repeats the backup if an acknowledged edit landed during upload", async () => {
  const { room, objects, restore } = await open();
  const edit = editor(room);
  edit("before");
  const put = objects.put;
  objects.put = async (...args) => {
    if (args[0] === "backup" && room.seq === 1) edit("during");
    await put(...args);
  };
  expect(await restore()).toMatchObject({ ok: true, restorePoint: { documentClock: 2 } });
  expect(room.document.pages[0].id).toBe("restored");
  expect(JSON.parse(new TextDecoder().decode((await objects.get("backup"))!.body)).pages[0].name).toBe("during");
});

it("rolls back the command and sequence with the document on a SQLite fault", async () => {
  const { room, restore } = await open();
  editor(room)("before");
  const db = openSqliteDatabase(room.store.dbPath);
  try {
    db.exec("CREATE TRIGGER fail BEFORE INSERT ON room_state BEGIN SELECT RAISE(ABORT, 'write failed'); END");
    await expect(restore()).rejects.toThrow("write failed");
    expect(room.seq).toBe(1);
    expect(room.store.getCommandResult(request.commandId)).toBeNull();
    db.exec("DROP TRIGGER fail");
    expect(await restore()).toMatchObject({ ok: true });
    expect(room.store.loadState().document.pages[0].id).toBe("restored");
    expect(room.seq).toBe(2);
  } finally {
    db.close();
  }
});

it("retries a failed checkpoint without replacing twice, including after handoff", async () => {
  const { room, restore, objects } = await open();
  const put = objects.put;
  objects.put = async (...args) => {
    if (args[0] !== "backup") throw new Error("offline");
    await put(...args);
  };
  await expect(restore()).rejects.toThrow("offline");
  objects.put = put;
  const result = await restore();
  expect(result).toMatchObject({ ok: true, restorePoint: { documentClock: 0 } });
  expect(room.seq).toBe(1);
  const next = await open(objects, 2);
  expect(await next.restore()).toEqual(result);
  expect(next.room.seq).toBe(1);
});

it("retries a failed checkpoint for a no-op restore on an untouched board", async () => {
  const { room, manager, objects } = await open();
  const same = { ...request, sourceKey: "unchanged" };
  await objects.put(same.sourceKey, new TextEncoder().encode(JSON.stringify(room.document)), {});
  const put = objects.put;
  objects.put = async () => { throw new Error("offline"); };
  await expect(manager.executeCommand("restore", same)).rejects.toThrow("offline");
  objects.put = put;
  const result = await manager.executeCommand("restore", same);
  expect(result).toEqual({ ok: true, restorePoint: null });

  const next = await open(objects, 2);
  expect(next.room.store.getCommandResult(same.commandId)).toEqual(result);
  expect(next.room.seq).toBe(0);
});

it("remembers a no-op restore across failover even after a later edit", async () => {
  const { room, manager, objects } = await open();
  const edit = editor(room);
  edit("before");
  await manager.flushDirtyRooms();
  const same = { ...request, sourceKey: "unchanged" };
  await objects.put(same.sourceKey, new TextEncoder().encode(JSON.stringify(room.document)), {});
  const result = await manager.executeCommand("restore", same);
  expect(result).toEqual({ ok: true, restorePoint: null });
  edit("later");
  await manager.flushDirtyRooms();

  const next = await open(objects, 2);
  expect(await next.manager.executeCommand("restore", { ...same, generation: 2 })).toEqual(result);
  expect(next.room.document.pages[0].name).toBe("later");
  expect(next.room.seq).toBe(2);
});

it("keeps both restore results when the first request retries on a new node", async () => {
  const { manager, objects, restore } = await open();
  const first = await restore();
  const second = { ...request, commandId: "restore2", sourceKey: "second", restorePointKey: "backup2" };
  await objects.put(second.sourceKey, new TextEncoder().encode(JSON.stringify(createEmptyBoardDocument("second"))), {});
  const latest = await manager.executeCommand("restore", second);
  expect(latest.ok).toBe(true);

  const next = await open(objects, 2);
  expect(await next.restore()).toEqual(first);
  expect(await next.manager.executeCommand("restore", { ...second, generation: 2 })).toEqual(latest);
  expect(next.room.document.pages[0].id).toBe("second");
  expect(next.room.seq).toBe(2);
});

it("deduplicates both checkpoint and segment edits on a new node", async () => {
  const { room, objects } = await open();
  const alice = editor(room);
  alice("one");
  await room.store.flushToR2(objects, { forceCheckpoint: true });
  alice("two");
  editor(room, "bob")("latest");
  await room.store.flushToR2(objects);
  const next = await open(objects, 2);
  const retry = editor(next.room);
  retry("one");
  retry("two");
  expect(next.room.seq).toBe(3);
  expect(next.room.document.pages[0].name).toBe("latest");
});

it("replays independent cell edits from two connections on a new node", async () => {
  const { room, objects } = await open();
  const alice = editor(room);
  const bob = editor(room, "bob");
  alice("insert", {
    op: "element.upsert",
    element: {
      id: "grid", pageId: "page_1", zIndex: "a0", type: "table", x: 0, y: 0, w: 300, h: 80,
      rotation: 0, locked: false, headerRow: false, color: "#000000", cells: [["", ""]],
    },
  });
  await room.store.flushToR2(objects, { forceCheckpoint: true });
  alice("left", { op: "table.cell", elementId: "grid", row: 0, column: 0, value: "A" });
  bob("right", { op: "table.cell", elementId: "grid", row: 0, column: 1, value: "B" });
  alice("expand", {
    op: "table.resize", elementId: "grid", axis: "column", action: "append", index: 2, values: [""], extent: 390,
  });
  await room.store.flushToR2(objects);
  const next = await open(objects, 2);
  expect(next.room.document.elements.grid).toMatchObject({ cells: [["A", "B", ""]], w: 390 });
  expect(next.room.seq).toBe(4);
});

it("refuses a missing operation after a checkpoint", async () => {
  const objects = createMemoryObjectStore();
  const checkpoint = { seq: 1, document: createEmptyBoardDocument() };
  const entry = { seq: 3, actorId: "alice", op: { op: "page.update", pageId: "page_1", patch: { name: "late" } } };
  await objects.put(whiteboardRoomCheckpointKey(id, 1), gzipSync(JSON.stringify(checkpoint)), {});
  await objects.put(whiteboardRoomOpSegmentKey(id, 1, 3, 3), gzipSync(JSON.stringify(entry)), {});
  await expect(hydrateRoomFromR2(objects, id, 1)).rejects.toThrow(/gap/);
});
