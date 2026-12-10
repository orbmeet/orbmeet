import { rmSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";
import {
  createEmptyBoardDocument,
  type BoardDocument,
} from "@orbmeet/whiteboard-core/document";
import {
  parseWhiteboardRoomStorageKey,
  whiteboardRoomCheckpointKey,
  whiteboardRoomCopiesPrefix,
  whiteboardRoomOpSegmentKey,
} from "@orbmeet/whiteboard-core/document-keys";
import { applyBoardOp, type BoardOp } from "@orbmeet/whiteboard-core/ops";
import { validateBoardDocument } from "@orbmeet/whiteboard-core/snapshot";
import type { WhiteboardRoomId } from "@orbmeet/whiteboard-core/whiteboard-room-id";
import type { SequencedOp } from "@orbmeet/whiteboard-core/wire";
import type { ObjectStore } from "./r2.ts";
import { openSqliteDatabase, type SqliteDatabase } from "./sqlite.ts";

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);
const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder();

/** Keep recent ops in SQLite for fast reconnect delta catch-up. */
const MAX_LOCAL_OP_HISTORY = 1_000;
/** Compact a full R2 checkpoint after this many ops since last compaction. */
const COMPACT_AFTER_OPS = 250;

export interface RoomMetaSnapshot {
  whiteboardId: string | null;
  generation: number;
  navControllerUserId: string | null;
  lastFlushedSeq: number;
  lastCompactedSeq: number;
}

interface StoredOpRow {
  seq: number;
  actor_id: string;
  op_json: string;
}

/**
 * Per-room SQLite op-log store + streaming incremental R2 persistence.
 *
 * Replaces v1's 25 MiB whole-DB gzip-in-RAM copies and private tldraw SQLite
 * table queries with a tiny, explicit 4-table schema and small NDJSON op
 * segments flushed every few seconds.
 */
export class RoomStore {
  readonly roomId: WhiteboardRoomId;
  readonly dbPath: string;
  private readonly db: SqliteDatabase;
  private readonly assertOwned: () => void;

  constructor(dataDir: string, roomId: WhiteboardRoomId, assertOwned: () => void) {
    this.roomId = roomId;
    this.dbPath = join(dataDir, `${roomId}.db`);
    this.assertOwned = assertOwned;
    this.assertOwned();
    this.db = openSqliteDatabase(this.dbPath);
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA synchronous = NORMAL");
    this.db.exec("PRAGMA busy_timeout = 500");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS room_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS room_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        seq INTEGER NOT NULL,
        document_json TEXT NOT NULL,
        bytes INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS room_ops (
        seq INTEGER PRIMARY KEY,
        actor_id TEXT NOT NULL,
        op_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS room_commands (
        command_id TEXT PRIMARY KEY,
        result_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
  }

  close(): void {
    this.db.close();
  }

  private getMeta(key: string): string | null {
    const row = this.db.prepare("SELECT value FROM room_meta WHERE key = ?").get(key) as { value: string } | undefined;
    return row ? row.value : null;
  }

  private setMeta(key: string, value: string): void {
    this.db.prepare("INSERT OR REPLACE INTO room_meta (key, value) VALUES (?, ?)").run(key, value);
  }

  private deleteMeta(key: string): void {
    this.db.prepare("DELETE FROM room_meta WHERE key = ?").run(key);
  }

  readMeta(): RoomMetaSnapshot {
    return {
      whiteboardId: this.getMeta("whiteboard_id"),
      generation: Number(this.getMeta("generation") ?? "0"),
      navControllerUserId: this.getMeta("nav_controller"),
      lastFlushedSeq: Number(this.getMeta("last_flushed_seq") ?? "0"),
      lastCompactedSeq: Number(this.getMeta("last_compacted_seq") ?? "0"),
    };
  }

  setWhiteboardId(whiteboardId: string): void {
    this.assertOwned();
    this.setMeta("whiteboard_id", whiteboardId);
  }

  setGeneration(generation: number): void {
    this.assertOwned();
    this.setMeta("generation", String(generation));
  }

  setNavController(userId: string | null): void {
    this.assertOwned();
    if (userId === null) this.deleteMeta("nav_controller");
    else this.setMeta("nav_controller", userId);
  }

  loadState(): { seq: number; document: BoardDocument; bytes: number } {
    const row = this.db.prepare("SELECT seq, document_json, bytes FROM room_state WHERE id = 1").get() as
      | { seq: number; document_json: string; bytes: number }
      | undefined;
    if (!row) {
      const empty = createEmptyBoardDocument();
      const json = JSON.stringify(empty);
      const bytes = UTF8_ENCODER.encode(json).byteLength;
      this.writeState(0, empty, json, bytes);
      return { seq: 0, document: empty, bytes };
    }
    const validated = validateBoardDocument(row.document_json);
    if (!validated.ok) {
      throw new Error(`Corrupted room state for ${this.roomId}: ${validated.message}`);
    }
    return { seq: row.seq, document: validated.document, bytes: row.bytes };
  }

  writeState(seq: number, document: BoardDocument, preSerializedJson?: string, preBytes?: number): number {
    this.assertOwned();
    const json = preSerializedJson ?? JSON.stringify(document);
    const bytes = preBytes ?? UTF8_ENCODER.encode(json).byteLength;
    this.db.prepare(
      "INSERT OR REPLACE INTO room_state (id, seq, document_json, bytes) VALUES (1, ?, ?, ?)",
    ).run(seq, json, bytes);
    return bytes;
  }

  /** Atomically commit an applied op and updated document state. */
  commitOp(seq: number, actorId: string, op: BoardOp, nextDoc: BoardDocument): number {
    this.assertOwned();
    const docJson = JSON.stringify(nextDoc);
    const bytes = UTF8_ENCODER.encode(docJson).byteLength;
    const opJson = JSON.stringify(op);
    const now = Date.now();

    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare(
        "INSERT INTO room_ops (seq, actor_id, op_json, created_at) VALUES (?, ?, ?, ?)",
      ).run(seq, actorId, opJson, now);
      this.db.prepare(
        "INSERT OR REPLACE INTO room_state (id, seq, document_json, bytes) VALUES (1, ?, ?, ?)",
      ).run(seq, docJson, bytes);
      if (seq > MAX_LOCAL_OP_HISTORY) {
        const pruneBefore = seq - MAX_LOCAL_OP_HISTORY;
        const lastFlushed = Number(this.getMeta("last_flushed_seq") ?? "0");
        const safePrune = Math.min(pruneBefore, lastFlushed);
        if (safePrune > 0) {
          this.db.prepare("DELETE FROM room_ops WHERE seq <= ?").run(safePrune);
        }
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return bytes;
  }

  /** Replace the full document (used by seed/restore), clearing prior op delta history. */
  replaceDocument(seq: number, nextDoc: BoardDocument): number {
    this.assertOwned();
    const docJson = JSON.stringify(nextDoc);
    const bytes = UTF8_ENCODER.encode(docJson).byteLength;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("DELETE FROM room_ops").run();
      this.db.prepare(
        "INSERT OR REPLACE INTO room_state (id, seq, document_json, bytes) VALUES (1, ?, ?, ?)",
      ).run(seq, docJson, bytes);
      this.setMeta("last_flushed_seq", "0");
      this.setMeta("last_compacted_seq", "0");
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return bytes;
  }

  /** Return contiguous ops strictly after `afterSeq`, or null if local history has moved past `afterSeq`. */
  readOpsAfter(afterSeq: number, currentSeq: number): SequencedOp[] | null {
    if (afterSeq >= currentSeq) return [];
    const minRow = this.db.prepare("SELECT MIN(seq) as min_seq FROM room_ops").get() as
      | { min_seq: number | null }
      | undefined;
    if (!minRow || minRow.min_seq === null || minRow.min_seq > afterSeq + 1) {
      return null;
    }
    const rows = this.db.prepare(
      "SELECT seq, actor_id, op_json FROM room_ops WHERE seq > ? ORDER BY seq ASC",
    ).all(afterSeq) as unknown as StoredOpRow[];
    if (rows.length === 0 || rows[rows.length - 1].seq !== currentSeq) {
      return null;
    }
    return rows.map((row) => ({
      seq: row.seq,
      actorId: row.actor_id,
      op: JSON.parse(row.op_json) as BoardOp,
    }));
  }

  getCommandResult<T>(commandId: string): T | null {
    const row = this.db.prepare("SELECT result_json FROM room_commands WHERE command_id = ?").get(commandId) as
      | { result_json: string }
      | undefined;
    return row ? (JSON.parse(row.result_json) as T) : null;
  }

  saveCommandResult(commandId: string, result: unknown): void {
    this.assertOwned();
    this.db.prepare(
      "INSERT OR REPLACE INTO room_commands (command_id, result_json, created_at) VALUES (?, ?, ?)",
    ).run(commandId, JSON.stringify(result), Date.now());
  }

  /**
   * Flush dirty state to R2 incrementally:
   * - Writes small gzipped NDJSON op segments for ops since `lastFlushedSeq`.
   * - Compacts a clean `checkpoint.json.gz` whenever `forceCheckpoint` is true,
   *   no checkpoint exists yet for this generation, or >= COMPACT_AFTER_OPS have accumulated.
   */
  async flushToR2(objects: ObjectStore, options: { forceCheckpoint?: boolean } = {}): Promise<void> {
    const meta = this.readMeta();
    const state = this.loadState();
    const generation = meta.generation;

    const needsCheckpoint =
      options.forceCheckpoint
      || meta.lastCompactedSeq === 0
      || (state.seq - meta.lastCompactedSeq >= COMPACT_AFTER_OPS);

    if (needsCheckpoint) {
      const payload = JSON.stringify({
        seq: state.seq,
        whiteboardId: meta.whiteboardId,
        navControllerUserId: meta.navControllerUserId,
        document: state.document,
      });
      const gz = new Uint8Array(await gzipAsync(UTF8_ENCODER.encode(payload)));
      const checkpointKey = whiteboardRoomCheckpointKey(this.roomId, generation);
      await objects.put(checkpointKey, gz, { seq: String(state.seq), generation: String(generation) });
      this.assertOwned();
      this.setMeta("last_flushed_seq", String(state.seq));
      this.setMeta("last_compacted_seq", String(state.seq));
      return;
    }

    if (state.seq <= meta.lastFlushedSeq) return;

    const rows = this.db.prepare(
      "SELECT seq, actor_id, op_json FROM room_ops WHERE seq > ? AND seq <= ? ORDER BY seq ASC",
    ).all(meta.lastFlushedSeq, state.seq) as unknown as StoredOpRow[];

    if (rows.length === 0) {
      // No op rows (e.g. post-restore): write checkpoint instead
      await this.flushToR2(objects, { forceCheckpoint: true });
      return;
    }

    const fromSeq = rows[0].seq;
    const toSeq = rows[rows.length - 1].seq;
    const ndjson = rows
      .map((r) => JSON.stringify({ seq: r.seq, actorId: r.actor_id, op: JSON.parse(r.op_json) as BoardOp }))
      .join("\n");
    const gz = new Uint8Array(await gzipAsync(UTF8_ENCODER.encode(ndjson)));
    const key = whiteboardRoomOpSegmentKey(this.roomId, generation, fromSeq, toSeq);
    await objects.put(key, gz, { from_seq: String(fromSeq), to_seq: String(toSeq) });
    this.assertOwned();
    this.setMeta("last_flushed_seq", String(toSeq));
  }
}

/** Delete local SQLite + WAL/SHM files for a room. */
export function removeLocalRoomFiles(dataDir: string, roomId: WhiteboardRoomId): void {
  const base = join(dataDir, `${roomId}.db`);
  rmSync(base, { force: true });
  rmSync(`${base}-wal`, { force: true });
  rmSync(`${base}-shm`, { force: true });
}

/**
 * Hydrate the newest persisted room state from R2 (highest generation <= `maxGeneration`):
 * loads `checkpoint.json.gz` and replays any newer `ops/*.ndjson.gz` segments in order.
 */
export async function hydrateRoomFromR2(
  objects: ObjectStore,
  roomId: WhiteboardRoomId,
  maxGeneration: number,
): Promise<{
  seq: number;
  generation: number;
  whiteboardId: string | null;
  navControllerUserId: string | null;
  document: BoardDocument;
} | null> {
  const keys = await objects.list(whiteboardRoomCopiesPrefix(roomId));
  let bestGen = -1;
  let checkpointKey: string | null = null;
  const segmentsByGen = new Map<number, Array<{ key: string; fromSeq: number; toSeq: number }>>();

  for (const key of keys) {
    const parsed = parseWhiteboardRoomStorageKey(roomId, key);
    if (!parsed || parsed.generation > maxGeneration) continue;
    if (parsed.generation > bestGen) {
      bestGen = parsed.generation;
      checkpointKey = null;
    }
    if (parsed.kind === "checkpoint" && parsed.generation === bestGen) {
      checkpointKey = key;
    } else if (parsed.kind === "op_segment") {
      const list = segmentsByGen.get(parsed.generation) ?? [];
      list.push({ key, fromSeq: parsed.fromSeq!, toSeq: parsed.toSeq! });
      segmentsByGen.set(parsed.generation, list);
    }
  }

  if (bestGen < 0) return null;

  let seq = 0;
  let whiteboardId: string | null = null;
  let navControllerUserId: string | null = null;
  let document = createEmptyBoardDocument();

  if (checkpointKey) {
    const obj = await objects.get(checkpointKey);
    if (obj) {
      const raw = UTF8_DECODER.decode(await gunzipAsync(obj.body));
      const parsed = JSON.parse(raw) as {
        seq: number;
        whiteboardId?: string | null;
        navControllerUserId?: string | null;
        document: unknown;
      };
      const validated = validateBoardDocument(parsed.document);
      if (validated.ok) {
        seq = parsed.seq;
        whiteboardId = parsed.whiteboardId ?? null;
        navControllerUserId = parsed.navControllerUserId ?? null;
        document = validated.document;
      }
    }
  }

  const segments = (segmentsByGen.get(bestGen) ?? []).sort((a, b) => a.fromSeq - b.fromSeq);
  for (const seg of segments) {
    if (seg.toSeq <= seq) continue;
    const obj = await objects.get(seg.key);
    if (!obj) continue;
    const text = UTF8_DECODER.decode(await gunzipAsync(obj.body));
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      const entry = JSON.parse(line) as { seq: number; actorId: string; op: BoardOp };
      if (entry.seq <= seq) continue;
      const applied = applyBoardOp(document, entry.op, {
        userId: entry.actorId,
        userName: "",
        trustAuthorship: true,
      });
      if (applied.ok) {
        document = applied.doc;
        seq = entry.seq;
      }
    }
  }

  return { seq, generation: bestGen, whiteboardId, navControllerUserId, document };
}

/** Delete every R2 checkpoint & op-segment under `whiteboardRoomCopiesPrefix(roomId)`. */
export async function purgeRoomFromR2(objects: ObjectStore, roomId: WhiteboardRoomId): Promise<void> {
  const keys = await objects.list(whiteboardRoomCopiesPrefix(roomId));
  await Promise.all(keys.map((key) => objects.delete(key)));
}
