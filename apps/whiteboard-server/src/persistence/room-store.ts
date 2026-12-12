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
export const MAX_LOCAL_OP_HISTORY = 2_000;
/** Periodically snapshot `room_state` in SQLite so crash replay stays short. */
const LOCAL_CHECKPOINT_INTERVAL = 100;
/** Compact a full R2 checkpoint after this many ops since last compaction. */
const COMPACT_AFTER_OPS = 250;
/** Covers the restore job's 39-minute retry window, including after a handoff. */
const RESTORE_RECEIPT_TTL_MS = 60 * 60_000;

export interface RoomMetaSnapshot {
  whiteboardId: string | null;
  generation: number;
  navControllerUserId: string | null;
  lastFlushedSeq: number;
  lastCompactedSeq: number;
  lastLocalCheckpointSeq: number;
}

interface StoredOpRow {
  seq: number;
  actor_id: string;
  client_op_id: string | null;
  op_json: string;
}

export interface OperationReceipt {
  seq: number;
  actorId: string;
  clientOpId: string;
}

export interface CommandReceipt {
  commandId: string;
  result: unknown;
}

interface RestoreReceipt extends CommandReceipt {
  createdAt: number;
}

function replay(document: BoardDocument, seq: number, entry: SequencedOp): BoardDocument {
  if (entry.seq !== seq + 1) {
    throw new Error(`Whiteboard operation gap after ${seq}, got ${entry.seq}`);
  }
  const applied = applyBoardOp(document, entry.op, {
    userId: entry.actorId,
    userName: "",
    trustAuthorship: true,
  });
  if (!applied.ok) throw new Error(`Invalid whiteboard operation at ${entry.seq}. ${applied.message}`);
  return applied.doc;
}

/**
 * Per-room SQLite op-log store + streaming incremental R2 persistence.
 *
 * Uses a 4-table WAL schema (`room_meta`, `room_state`, `room_ops`,
 * `room_commands`), appends ops in O(op size), checkpoints `room_state`
 * periodically, persists `client_op_id` for idempotent reconnect recovery, and
 * flushes gzipped NDJSON op segments + checkpoints to R2.
 */
export class RoomStore {
  readonly roomId: WhiteboardRoomId;
  readonly dbPath: string;
  private readonly db: SqliteDatabase;
  private readonly assertOwned: () => void;
  private closed = false;
  /** Monotonic epoch incremented on full document replacements (seed/restore) to fence async R2 flushes. */
  private writeEpoch = 0;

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
        client_op_id TEXT,
        op_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS room_commands (
        command_id TEXT PRIMARY KEY,
        result_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS room_commands_created_at ON room_commands(created_at);
    `);

    // Upgrade existing local DBs created before `client_op_id` was added
    const cols = this.db.prepare("PRAGMA table_info(room_ops)").all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === "client_op_id")) {
      this.db.exec("ALTER TABLE room_ops ADD COLUMN client_op_id TEXT");
    }
  }

  get isClosed(): boolean {
    return this.closed;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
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
      lastLocalCheckpointSeq: Number(this.getMeta("last_local_checkpoint_seq") ?? "0"),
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
    let seq = 0;
    let document: BoardDocument;
    let bytes: number;

    if (!row) {
      document = createEmptyBoardDocument();
      const json = JSON.stringify(document);
      bytes = UTF8_ENCODER.encode(json).byteLength;
      this.writeState(0, document, json, bytes);
    } else {
      const validated = validateBoardDocument(row.document_json);
      if (!validated.ok) {
        throw new Error(`Corrupted room state for ${this.roomId}: ${validated.message}`);
      }
      seq = row.seq;
      document = validated.document;
      bytes = row.bytes;
    }

    // Replay any WAL ops committed after the last local `room_state` checkpoint.
    const tailOps = this.db.prepare(
      "SELECT seq, actor_id, client_op_id, op_json FROM room_ops WHERE seq > ? ORDER BY seq ASC",
    ).all(seq) as unknown as StoredOpRow[];
    if (tailOps.length > 0) {
      for (const entry of tailOps) {
        document = replay(document, seq, {
          seq: entry.seq, actorId: entry.actor_id, op: JSON.parse(entry.op_json) as BoardOp,
        });
        seq = entry.seq;
      }
      bytes = this.checkpointState(seq, document);
    }

    return { seq, document, bytes };
  }

  // Receipts outlive delta history. A full replacement drops the old log but a
  // reconnecting peer can still retry an edit from before that replacement.
  readReceipts(through: number): OperationReceipt[] {
    const recent = this.db.prepare(
      "SELECT seq, actor_id AS actorId, client_op_id AS clientOpId FROM room_ops WHERE client_op_id IS NOT NULL AND seq <= ? ORDER BY seq DESC LIMIT ?",
    ).all(through, MAX_LOCAL_OP_HISTORY) as unknown as OperationReceipt[];
    const saved = JSON.parse(this.getMeta("receipts") ?? "[]") as OperationReceipt[];
    return saved.concat(recent.reverse()).slice(-MAX_LOCAL_OP_HISTORY);
  }

  private transaction(write: () => void): void {
    this.assertOwned();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      write();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  writeState(seq: number, document: BoardDocument, preSerializedJson?: string, preBytes?: number): number {
    this.assertOwned();
    const json = preSerializedJson ?? JSON.stringify(document);
    const bytes = preBytes ?? UTF8_ENCODER.encode(json).byteLength;
    this.db.prepare(
      "INSERT OR REPLACE INTO room_state (id, seq, document_json, bytes) VALUES (1, ?, ?, ?)",
    ).run(seq, json, bytes);
    this.setMeta("last_local_checkpoint_seq", String(seq));
    return bytes;
  }

  /** Persist a local `room_state` checkpoint and prune safely flushed+checkpointed old ops. */
  checkpointState(seq: number, document: BoardDocument): number {
    this.assertOwned();
    const currentRow = this.db.prepare("SELECT seq FROM room_state WHERE id = 1").get() as
      | { seq: number }
      | undefined;
    if (currentRow && currentRow.seq > seq) {
      return UTF8_ENCODER.encode(JSON.stringify(document)).byteLength;
    }
    const json = JSON.stringify(document);
    const bytes = UTF8_ENCODER.encode(json).byteLength;
    this.transaction(() => this.writeCheckpoint(seq, document, json, bytes));
    return bytes;
  }

  private writeCheckpoint(seq: number, document: BoardDocument, json?: string, bytes?: number): number {
    const written = this.writeState(seq, document, json, bytes);
    const pruneThrough = Math.min(seq - MAX_LOCAL_OP_HISTORY, Number(this.getMeta("last_flushed_seq") ?? 0));
    if (pruneThrough > 0) this.db.prepare("DELETE FROM room_ops WHERE seq <= ?").run(pruneThrough);
    return written;
  }

  commitOp(entry: SequencedOp, nextDoc: BoardDocument, command?: CommandReceipt): number | null {
    const last = Number(this.getMeta("last_local_checkpoint_seq") ?? 0);
    const checkpoint = entry.seq - last >= LOCAL_CHECKPOINT_INTERVAL;
    const json = JSON.stringify(entry.op);
    const append = () => {
      this.db.query(
        "INSERT INTO room_ops (seq, actor_id, client_op_id, op_json, created_at) VALUES (?, ?, ?, ?, ?)",
      ).run(entry.seq, entry.actorId, entry.clientOpId ?? null, json, Date.now());
    };
    if (!checkpoint && !command) {
      this.assertOwned();
      append();
      return null;
    }
    let bytes: number | null = null;
    this.transaction(() => {
      append();
      if (checkpoint) bytes = this.writeCheckpoint(entry.seq, nextDoc);
      if (command) this.saveCommandResult(command.commandId, command.result);
    });
    return bytes;
  }

  /** The command result, document, sequence and retry window commit together. */
  replaceDocument(
    seq: number,
    nextDoc: BoardDocument,
    options: { receipts?: OperationReceipt[]; command?: CommandReceipt; restoreReceipts?: RestoreReceipt[] } = {},
  ): number {
    const receipts = options.receipts ?? this.readReceipts(seq);
    let bytes = 0;
    this.transaction(() => {
      this.db.prepare("DELETE FROM room_ops").run();
      bytes = this.writeState(seq, nextDoc);
      this.setMeta("receipts", JSON.stringify(receipts));
      this.setMeta("last_flushed_seq", "0");
      this.setMeta("last_compacted_seq", "0");
      for (const receipt of options.restoreReceipts ?? []) {
        this.saveCommandResult(receipt.commandId, receipt.result, receipt.createdAt);
      }
      if (options.command) {
        this.saveCommandResult(options.command.commandId, options.command.result);
        this.setMeta("replacement", JSON.stringify(options.command));
      } else {
        this.deleteMeta("replacement");
      }
    });
    this.writeEpoch += 1;
    return bytes;
  }

  /**
   * Return contiguous ops strictly after `afterSeq`, or `null` if full-document
   * hydration is required (including whenever `afterSeq > currentSeq`).
   */
  readOpsAfter(afterSeq: number, currentSeq: number): SequencedOp[] | null {
    if (afterSeq > currentSeq) return null;
    if (afterSeq === currentSeq) return [];
    const minRow = this.db.prepare("SELECT MIN(seq) as min_seq FROM room_ops").get() as
      | { min_seq: number | null }
      | undefined;
    if (!minRow || minRow.min_seq === null || minRow.min_seq > afterSeq + 1) {
      return null;
    }
    const rows = this.db.prepare(
      "SELECT seq, actor_id, client_op_id, op_json FROM room_ops WHERE seq > ? ORDER BY seq ASC",
    ).all(afterSeq) as unknown as StoredOpRow[];
    if (rows.length !== currentSeq - afterSeq || rows.some((row, i) => row.seq !== afterSeq + i + 1)) {
      return null;
    }
    return rows.map((row) => ({
      seq: row.seq,
      actorId: row.actor_id,
      ...(row.client_op_id ? { clientOpId: row.client_op_id } : {}),
      op: JSON.parse(row.op_json) as BoardOp,
    }));
  }

  getCommandResult<T>(commandId: string): T | null {
    const row = this.db.prepare("SELECT result_json FROM room_commands WHERE command_id = ?").get(commandId) as
      | { result_json: string }
      | undefined;
    return row ? (JSON.parse(row.result_json) as T) : null;
  }

  saveCommandResult(commandId: string, result: unknown, createdAt = Date.now()): void {
    this.assertOwned();
    this.db.prepare(
      "INSERT OR REPLACE INTO room_commands (command_id, result_json, created_at) VALUES (?, ?, ?)",
    ).run(commandId, JSON.stringify(result), createdAt);
  }

  private readRestoreReceipts(replacement: CommandReceipt | null): RestoreReceipt[] {
    // The latest replacement already travels in the checkpoint. json_type also
    // matches an explicit JSON null, the receipt for a restore with no changes.
    const rows = this.db.prepare(`
      SELECT command_id, result_json, created_at FROM room_commands
      WHERE created_at >= ? AND command_id <> ? AND json_type(result_json, '$.restorePoint') IS NOT NULL
    `).all(Date.now() - RESTORE_RECEIPT_TTL_MS, replacement?.commandId ?? "") as Array<{
      command_id: string; result_json: string; created_at: number;
    }>;
    return rows.map(row => ({
      commandId: row.command_id, result: JSON.parse(row.result_json), createdAt: row.created_at,
    }));
  }

  /**
   * Flush dirty state to R2 incrementally and return the exact `flushedSeq`
   * written to R2 so callers only clear `dirtyForR2` if no newer ops arrived.
   */
  async flushToR2(
    objects: ObjectStore,
    options: { forceCheckpoint?: boolean; liveState?: { seq: number; document: BoardDocument } } = {},
  ): Promise<{ flushedSeq: number }> {
    const epochBefore = this.writeEpoch;
    const meta = this.readMeta();
    const state = options.liveState ?? this.loadState();
    const generation = meta.generation;

    const needsCheckpoint =
      options.forceCheckpoint
      || meta.lastCompactedSeq === 0
      || (state.seq - meta.lastCompactedSeq >= COMPACT_AFTER_OPS);

    if (needsCheckpoint) {
      const replacement = JSON.parse(this.getMeta("replacement") ?? "null") as CommandReceipt | null;
      const payload = JSON.stringify({
        seq: state.seq,
        whiteboardId: meta.whiteboardId,
        navControllerUserId: meta.navControllerUserId,
        document: state.document,
        receipts: this.readReceipts(state.seq),
        replacement,
        restoreReceipts: this.readRestoreReceipts(replacement),
      });
      const gz = new Uint8Array(await gzipAsync(UTF8_ENCODER.encode(payload)));
      const checkpointKey = whiteboardRoomCheckpointKey(this.roomId, generation);
      await objects.put(checkpointKey, gz, { seq: String(state.seq), generation: String(generation) });
      // Never write an older flush back into SQLite if `replaceDocument` ran while R2 was in flight.
      if (!this.closed && this.writeEpoch === epochBefore) {
        this.assertOwned();
        this.checkpointState(state.seq, state.document);
        const currentFlushed = Number(this.getMeta("last_flushed_seq") ?? "0");
        const currentCompacted = Number(this.getMeta("last_compacted_seq") ?? "0");
        if (state.seq >= currentFlushed) this.setMeta("last_flushed_seq", String(state.seq));
        if (state.seq >= currentCompacted) this.setMeta("last_compacted_seq", String(state.seq));
      }
      return { flushedSeq: this.writeEpoch === epochBefore ? state.seq : 0 };
    }

    if (state.seq <= meta.lastFlushedSeq) {
      return { flushedSeq: meta.lastFlushedSeq };
    }

    const rows = this.db.prepare(
      "SELECT seq, actor_id, client_op_id, op_json FROM room_ops WHERE seq > ? AND seq <= ? ORDER BY seq ASC",
    ).all(meta.lastFlushedSeq, state.seq) as unknown as StoredOpRow[];

    if (rows.length !== state.seq - meta.lastFlushedSeq || rows.some((row, i) => row.seq !== meta.lastFlushedSeq + i + 1)) {
      return this.flushToR2(objects, { forceCheckpoint: true, liveState: state });
    }

    const fromSeq = rows[0].seq;
    const toSeq = rows[rows.length - 1].seq;
    const ndjson = rows
      .map((r) =>
        JSON.stringify({
          seq: r.seq,
          actorId: r.actor_id,
          ...(r.client_op_id ? { clientOpId: r.client_op_id } : {}),
          op: JSON.parse(r.op_json) as BoardOp,
        }),
      )
      .join("\n");
    const gz = new Uint8Array(await gzipAsync(UTF8_ENCODER.encode(ndjson)));
    const key = whiteboardRoomOpSegmentKey(this.roomId, generation, fromSeq, toSeq);
    await objects.put(key, gz, { from_seq: String(fromSeq), to_seq: String(toSeq) });
    if (!this.closed && this.writeEpoch === epochBefore) {
      this.assertOwned();
      const currentFlushed = Number(this.getMeta("last_flushed_seq") ?? "0");
      if (toSeq >= currentFlushed) this.setMeta("last_flushed_seq", String(toSeq));
    }
    return { flushedSeq: this.writeEpoch === epochBefore ? toSeq : 0 };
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
 * loads `checkpoint.json.gz` (failing loudly if corrupt or missing when segments
 * depend on it) and replays any newer `ops/*.ndjson.gz` segments in order.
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
  receipts: OperationReceipt[];
  replacement?: CommandReceipt;
  restoreReceipts: RestoreReceipt[];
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
  let receipts: OperationReceipt[] = [];
  let replacement: CommandReceipt | undefined;
  let restoreReceipts: RestoreReceipt[] = [];

  const segments = (segmentsByGen.get(bestGen) ?? []).sort((a, b) => a.fromSeq - b.fromSeq);

  if (checkpointKey) {
    const obj = await objects.get(checkpointKey);
    if (!obj) {
      throw new Error(`Missing R2 checkpoint ${checkpointKey} for room ${roomId}`);
    }
    const raw = UTF8_DECODER.decode(await gunzipAsync(obj.body));
    const parsed = JSON.parse(raw) as {
      seq: number;
      whiteboardId?: string | null;
      navControllerUserId?: string | null;
      document: unknown;
      receipts?: OperationReceipt[];
      replacement?: CommandReceipt;
      restoreReceipts?: RestoreReceipt[];
    };
    const validated = validateBoardDocument(parsed.document);
    if (!validated.ok) {
      throw new Error(`Corrupt R2 checkpoint ${checkpointKey} for room ${roomId}: ${validated.message}`);
    }
    if (!Number.isSafeInteger(parsed.seq) || parsed.seq < 0) throw new Error("Invalid checkpoint sequence");
    seq = parsed.seq;
    receipts = parsed.receipts ?? [];
    replacement = parsed.replacement ?? undefined;
    restoreReceipts = parsed.restoreReceipts ?? [];
    whiteboardId = parsed.whiteboardId ?? null;
    navControllerUserId = parsed.navControllerUserId ?? null;
    document = validated.document;
  } else if (segments.length > 0 && segments[0].fromSeq > 1) {
    throw new Error(`R2 op segments for room ${roomId} gen ${bestGen} start at seq ${segments[0].fromSeq} without a checkpoint`);
  }

  for (const seg of segments) {
    if (seg.toSeq <= seq) continue;
    const obj = await objects.get(seg.key);
    if (!obj) {
      throw new Error(`Missing R2 op segment ${seg.key} for room ${roomId}`);
    }
    const text = UTF8_DECODER.decode(await gunzipAsync(obj.body));
    let expected = seg.fromSeq;
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      const entry = JSON.parse(line) as SequencedOp;
      if (entry.seq !== expected++) throw new Error("Invalid sequence in " + seg.key);
      if (entry.seq <= seq) continue;
      document = replay(document, seq, entry);
      seq = entry.seq;
      if (entry.clientOpId) receipts.push({ seq, actorId: entry.actorId, clientOpId: entry.clientOpId });
    }
    if (expected !== seg.toSeq + 1) throw new Error("Truncated whiteboard segment " + seg.key);
  }

  return {
    seq, generation: bestGen, whiteboardId, navControllerUserId, document,
    receipts: receipts.slice(-MAX_LOCAL_OP_HISTORY), replacement, restoreReceipts,
  };
}

/** Delete every R2 checkpoint & op-segment under `whiteboardRoomCopiesPrefix(roomId)`. */
export async function purgeRoomFromR2(objects: ObjectStore, roomId: WhiteboardRoomId): Promise<void> {
  const keys = await objects.list(whiteboardRoomCopiesPrefix(roomId));
  await Promise.all(keys.map((key) => objects.delete(key)));
}
