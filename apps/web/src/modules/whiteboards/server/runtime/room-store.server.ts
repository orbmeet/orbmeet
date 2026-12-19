import {
  createEmptyBoardDocument,
  type BoardDocument,
  type ElementId,
} from "@orbmeet/whiteboard-core/document";
import {
  parseWhiteboardRoomStorageKey,
  whiteboardRoomCopiesPrefix,
} from "@orbmeet/whiteboard-core/document-keys";
import { applyBoardOp, type BoardOp } from "@orbmeet/whiteboard-core/ops";
import type { ShapeAuthor } from "@orbmeet/whiteboard-core/shape-author";
import { validateBoardDocument } from "@orbmeet/whiteboard-core/snapshot";
import type { WhiteboardRoomId } from "@orbmeet/whiteboard-core/whiteboard-room-id";
import { WHITEBOARD_CONFIG } from "@orbmeet/whiteboard-core/config";
import type { TouchedMeetingPage } from "@orbmeet/whiteboard-core/sync-commands";

import type { SequencedOp } from "@orbmeet/whiteboard-core/wire";

const MAX_TRACKED_MEETING_PAGES = WHITEBOARD_CONFIG.MAX_PAGES * 2;
const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder();

/** Keep recent ops in DO SQLite for fast reconnect delta catch-up. */
export const MAX_LOCAL_OP_HISTORY = 2_000;
/** Cap per-room op dedupe receipts while retaining enough history for long offline sessions. */
const MAX_OP_RECEIPTS = 50_000;
/** Retain idempotent RPC command receipts for 7 days (exceeds max Workflow retry span). */
const COMMAND_RECEIPT_TTL_MS = 7 * 24 * 60 * 60_000;
/** Keep recent deleted element authors in SQLite so undo preserves authorship across DO hibernation. */
const MAX_DELETED_AUTHORS = 2_000;
/** Periodically snapshot `room_state` in SQLite so cold wake replay stays short. */
const LOCAL_CHECKPOINT_INTERVAL = 100;
/**
 * Max UTF-16 code units per `room_state_chunks` row.
 * Worst-case UTF-8 expansion is 3 bytes per BMP code unit (768 KiB), staying
 * well below Cloudflare DO SQLite's 2 MiB per-row limit even for 20 MiB boards.
 */
export const MAX_STATE_CHUNK_CHARS = 256 * 1024;
/** Cloudflare R2 permits at most 1,000 keys per `bucket.delete()` call. */
const R2_DELETE_BATCH_SIZE = 1_000;

export interface RoomMetaSnapshot {
  initialized: boolean;
  whiteboardId: string | null;
  lastLocalCheckpointSeq: number;
  documentEpoch: number;
  lastAuthoritySuccessAt: number | null;
}

type StoredOpRow = {
  seq: number;
  actor_id: string;
  client_op_id: string | null;
  op_json: string;
};

export type OperationReceipt = {
  seq: number;
  actorId: string;
  clientOpId: string;
};

export interface CommandReceipt {
  commandId: string;
  result: unknown;
}

interface RestoreReceipt extends CommandReceipt {
  createdAt: number;
}

/** Narrow storage adapter so `RoomStore` works over real DO `ctx.storage` and unit-test fakes. */
export interface WhiteboardSqlStorage {
  exec<T extends Record<string, SqlStorageValue> = Record<string, SqlStorageValue>>(
    query: string,
    ...bindings: unknown[]
  ): Iterable<T> & { toArray(): T[] };
  transactionSync<T>(closure: () => T): T;
}

function replay(document: BoardDocument, seq: number, entry: SequencedOp): BoardDocument {
  if (entry.seq !== seq + 1) {
    throw new Error(`Whiteboard operation gap after ${seq}, got ${entry.seq}`);
  }
  const applied = applyBoardOp(document, entry.op, {
    userId: entry.actorId,
    userName: "",
    trustAuthorship: true,
    isReplay: true,
  });
  if (!applied.ok) throw new Error(`Invalid whiteboard operation at ${entry.seq}. ${applied.message}`);
  return applied.doc;
}

function splitStateChunks(json: string): string[] {
  if (json.length <= MAX_STATE_CHUNK_CHARS) return [json];
  const chunks: string[] = [];
  let offset = 0;
  while (offset < json.length) {
    let end = Math.min(offset + MAX_STATE_CHUNK_CHARS, json.length);
    // Keep UTF-16 surrogate pairs intact across chunk boundaries.
    if (end < json.length) {
      const lastCode = json.charCodeAt(end - 1);
      if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
        end -= 1;
      }
    }
    chunks.push(json.slice(offset, end));
    offset = end;
  }
  return chunks;
}

async function gunzipBytes(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream("gzip"));
  const buffer = await new Response(stream).arrayBuffer();
  return new Uint8Array(buffer);
}

/**
 * Durable per-room SQLite store backed directly by Cloudflare Durable Object
 * SQLite storage (`ctx.storage.sql`).
 *
 * Because DO SQLite is replicated durable storage, working copies no longer
 * stream continuous gzipped op segments to R2. R2 holds only immutable pinned
 * snapshots (revisions, meeting captures, restore points) and binary assets.
 */
export class WhiteboardRoomStore {
  readonly roomId: WhiteboardRoomId;
  private readonly storage: WhiteboardSqlStorage;

  constructor(roomId: WhiteboardRoomId, storage: WhiteboardSqlStorage) {
    this.roomId = roomId;
    this.storage = storage;
    this.storage.exec(`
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
      CREATE TABLE IF NOT EXISTS room_state_chunks (
        chunk_index INTEGER PRIMARY KEY,
        chunk TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS room_ops (
        seq INTEGER PRIMARY KEY,
        actor_id TEXT NOT NULL,
        client_op_id TEXT,
        op_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS room_op_receipts (
        actor_id TEXT NOT NULL,
        client_op_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (actor_id, client_op_id)
      );
      CREATE INDEX IF NOT EXISTS room_op_receipts_actor_seq ON room_op_receipts(actor_id, seq DESC);
      CREATE INDEX IF NOT EXISTS room_op_receipts_seq ON room_op_receipts(seq DESC);
      CREATE TABLE IF NOT EXISTS room_deleted_authors (
        element_id TEXT PRIMARY KEY,
        author_id TEXT NOT NULL,
        author_name TEXT NOT NULL,
        deleted_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS room_commands (
        command_id TEXT PRIMARY KEY,
        result_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS room_commands_created_at ON room_commands(created_at);
      CREATE TABLE IF NOT EXISTS room_meeting_pages (
        meeting_id TEXT NOT NULL,
        page_id TEXT NOT NULL,
        first_presented_at INTEGER,
        first_edited_at INTEGER,
        handout_order INTEGER NOT NULL,
        PRIMARY KEY (meeting_id, page_id)
      );
      CREATE INDEX IF NOT EXISTS room_meeting_pages_order ON room_meeting_pages(meeting_id, handout_order);
    `);
    this.backfillLegacyReceiptsIfNeeded();
  }

  private backfillLegacyReceiptsIfNeeded(): void {
    if (this.getMeta("receipts_table_v1") === "1") return;
    const saved = JSON.parse(this.getMeta("receipts") ?? "[]") as OperationReceipt[];
    const fromOps = this.storage.exec<OperationReceipt>(
      "SELECT seq, actor_id AS actorId, client_op_id AS clientOpId FROM room_ops WHERE client_op_id IS NOT NULL ORDER BY seq ASC",
    ).toArray();
    const now = Date.now();
    this.storage.transactionSync(() => {
      for (const item of saved) {
        this.storage.exec(
          "INSERT OR IGNORE INTO room_op_receipts (actor_id, client_op_id, seq, created_at) VALUES (?, ?, ?, ?)",
          item.actorId,
          item.clientOpId,
          item.seq,
          now,
        );
      }
      for (const item of fromOps) {
        this.storage.exec(
          "INSERT OR IGNORE INTO room_op_receipts (actor_id, client_op_id, seq, created_at) VALUES (?, ?, ?, ?)",
          item.actorId,
          item.clientOpId,
          item.seq,
          now,
        );
      }
      this.deleteMeta("receipts");
      this.setMeta("receipts_table_v1", "1");
    });
  }

  private getMeta(key: string): string | null {
    const rows = this.storage.exec<{ value: string }>(
      "SELECT value FROM room_meta WHERE key = ?",
      key,
    ).toArray();
    return rows[0]?.value ?? null;
  }

  private setMeta(key: string, value: string): void {
    this.storage.exec(
      "INSERT OR REPLACE INTO room_meta (key, value) VALUES (?, ?)",
      key,
      value,
    );
  }

  private deleteMeta(key: string): void {
    this.storage.exec("DELETE FROM room_meta WHERE key = ?", key);
  }

  readMeta(): RoomMetaSnapshot {
    const rawAuthority = this.getMeta("last_authority_success_at");
    const parsedAuthority = rawAuthority !== null ? Number(rawAuthority) : Number.NaN;
    return {
      initialized: this.getMeta("initialized") === "1",
      whiteboardId: this.getMeta("whiteboard_id"),
      lastLocalCheckpointSeq: Number(this.getMeta("last_local_checkpoint_seq") ?? "0"),
      documentEpoch: Number(this.getMeta("document_epoch") ?? "0"),
      lastAuthoritySuccessAt: Number.isFinite(parsedAuthority) ? parsedAuthority : null,
    };
  }

  setLastAuthoritySuccessAt(timestampMs: number): void {
    this.setMeta("last_authority_success_at", String(timestampMs));
  }

  markInitialized(): void {
    this.setMeta("initialized", "1");
  }

  setWhiteboardId(whiteboardId: string): void {
    this.setMeta("whiteboard_id", whiteboardId);
  }

  readStateBytes(): number {
    const row = this.storage.exec<{ bytes: number }>(
      "SELECT bytes FROM room_state WHERE id = 1",
    ).toArray()[0];
    return row?.bytes ?? 0;
  }

  private readStateJson(inlineJson: string): string {
    const chunkRows = this.storage.exec<{ chunk: string }>(
      "SELECT chunk FROM room_state_chunks ORDER BY chunk_index ASC",
    ).toArray();
    if (chunkRows.length > 0) {
      return chunkRows.map((row) => row.chunk).join("");
    }
    return inlineJson;
  }

  loadState(): { seq: number; document: BoardDocument; bytes: number } {
    const rows = this.storage.exec<{ seq: number; document_json: string; bytes: number }>(
      "SELECT seq, document_json, bytes FROM room_state WHERE id = 1",
    ).toArray();
    const row = rows[0];
    let seq = 0;
    let document: BoardDocument;
    let bytes: number;

    if (!row) {
      document = createEmptyBoardDocument();
      const json = JSON.stringify(document);
      bytes = UTF8_ENCODER.encode(json).byteLength;
      this.storage.transactionSync(() => this.writeStateInTx(0, document, json, bytes));
    } else {
      const validated = validateBoardDocument(this.readStateJson(row.document_json));
      if (!validated.ok) {
        throw new Error(`Corrupted room state for ${this.roomId}: ${validated.message}`);
      }
      seq = row.seq;
      document = validated.document;
      bytes = row.bytes;
    }

    const tailOps = this.storage.exec<StoredOpRow>(
      "SELECT seq, actor_id, client_op_id, op_json FROM room_ops WHERE seq > ? ORDER BY seq ASC",
      seq,
    ).toArray();
    if (tailOps.length > 0) {
      for (const entry of tailOps) {
        document = replay(document, seq, {
          seq: entry.seq,
          actorId: entry.actor_id,
          op: JSON.parse(entry.op_json) as BoardOp,
        });
        seq = entry.seq;
      }
      bytes = this.checkpointState(seq, document);
    }

    return { seq, document, bytes };
  }

  getOpReceipt(actorId: string, clientOpId: string): number | null {
    const rows = this.storage.exec<{ seq: number }>(
      "SELECT seq FROM room_op_receipts WHERE actor_id = ? AND client_op_id = ?",
      actorId,
      clientOpId,
    ).toArray();
    return rows[0]?.seq ?? null;
  }

  readRecentClientOpIds(actorId: string, limit = 500): string[] {
    const rows = this.storage.exec<{ client_op_id: string }>(
      "SELECT client_op_id FROM room_op_receipts WHERE actor_id = ? ORDER BY seq DESC LIMIT ?",
      actorId,
      limit,
    ).toArray();
    return rows.map((row) => row.client_op_id);
  }

  loadDeletedAuthors(): Map<ElementId, ShapeAuthor> {
    const rows = this.storage.exec<{ element_id: string; author_id: string; author_name: string }>(
      "SELECT element_id, author_id, author_name FROM room_deleted_authors ORDER BY deleted_at ASC",
    ).toArray();
    const map = new Map<ElementId, ShapeAuthor>();
    for (const row of rows) {
      map.set(row.element_id, { id: row.author_id, name: row.author_name });
    }
    return map;
  }

  syncDeletedAuthors(
    added: ReadonlyArray<{ id: ElementId; author: ShapeAuthor }>,
    removed: readonly ElementId[],
  ): void {
    if (added.length === 0 && removed.length === 0) return;
    const now = Date.now();
    this.storage.transactionSync(() => {
      for (const id of removed) {
        this.storage.exec("DELETE FROM room_deleted_authors WHERE element_id = ?", id);
      }
      for (let i = 0; i < added.length; i += 1) {
        const { id, author } = added[i];
        this.storage.exec(
          "INSERT OR REPLACE INTO room_deleted_authors (element_id, author_id, author_name, deleted_at) VALUES (?, ?, ?, ?)",
          id,
          author.id,
          author.name,
          now + i,
        );
      }
      if (added.length > 0) {
        this.storage.exec(
          "DELETE FROM room_deleted_authors WHERE element_id IN (SELECT element_id FROM room_deleted_authors ORDER BY deleted_at DESC LIMIT -1 OFFSET ?)",
          MAX_DELETED_AUTHORS,
        );
      }
    });
  }

  private writeStateInTx(
    seq: number,
    document: BoardDocument,
    preSerializedJson?: string,
    preBytes?: number,
  ): number {
    const json = preSerializedJson ?? JSON.stringify(document);
    const bytes = preBytes ?? UTF8_ENCODER.encode(json).byteLength;
    const chunks = splitStateChunks(json);
    this.storage.exec("DELETE FROM room_state_chunks");
    for (let i = 0; i < chunks.length; i += 1) {
      this.storage.exec(
        "INSERT INTO room_state_chunks (chunk_index, chunk) VALUES (?, ?)",
        i,
        chunks[i],
      );
    }
    this.storage.exec(
      "INSERT OR REPLACE INTO room_state (id, seq, document_json, bytes) VALUES (1, ?, '', ?)",
      seq,
      bytes,
    );
    this.setMeta("last_local_checkpoint_seq", String(seq));
    return bytes;
  }

  checkpointState(seq: number, document: BoardDocument): number {
    const current = this.storage.exec<{ seq: number }>(
      "SELECT seq FROM room_state WHERE id = 1",
    ).toArray()[0];
    if (current && current.seq > seq) {
      return UTF8_ENCODER.encode(JSON.stringify(document)).byteLength;
    }
    const json = JSON.stringify(document);
    const bytes = UTF8_ENCODER.encode(json).byteLength;
    this.storage.transactionSync(() => this.writeCheckpoint(seq, document, json, bytes));
    return bytes;
  }

  private writeCheckpoint(seq: number, document: BoardDocument, json?: string, bytes?: number): number {
    const written = this.writeStateInTx(seq, document, json, bytes);
    const pruneOpsThrough = seq - MAX_LOCAL_OP_HISTORY;
    if (pruneOpsThrough > 0) {
      this.storage.exec("DELETE FROM room_ops WHERE seq <= ?", pruneOpsThrough);
    }
    // Keep up to `MAX_OP_RECEIPTS` newest dedupe receipts so long-lived boards
    // stay bounded in SQLite while protecting offline reconnects from replay.
    const receiptCutoff = this.storage.exec<{ seq: number }>(
      "SELECT seq FROM room_op_receipts ORDER BY seq DESC LIMIT 1 OFFSET ?",
      MAX_OP_RECEIPTS - 1,
    ).toArray()[0];
    if (receiptCutoff) {
      this.storage.exec("DELETE FROM room_op_receipts WHERE seq < ?", receiptCutoff.seq);
    }
    this.storage.exec("DELETE FROM room_commands WHERE created_at < ?", Date.now() - COMMAND_RECEIPT_TTL_MS);
    return written;
  }

  commitOp(entry: SequencedOp, nextDoc: BoardDocument, command?: CommandReceipt): number | null {
    const last = Number(this.getMeta("last_local_checkpoint_seq") ?? "0");
    const checkpoint = entry.seq - last >= LOCAL_CHECKPOINT_INTERVAL;
    const json = JSON.stringify(entry.op);
    const now = Date.now();
    const append = () => {
      this.storage.exec(
        "INSERT INTO room_ops (seq, actor_id, client_op_id, op_json, created_at) VALUES (?, ?, ?, ?, ?)",
        entry.seq,
        entry.actorId,
        entry.clientOpId ?? null,
        json,
        now,
      );
      if (entry.clientOpId) {
        this.storage.exec(
          "INSERT OR IGNORE INTO room_op_receipts (actor_id, client_op_id, seq, created_at) VALUES (?, ?, ?, ?)",
          entry.actorId,
          entry.clientOpId,
          entry.seq,
          now,
        );
      }
    };
    if (!checkpoint && !command && !entry.clientOpId) {
      append();
      return null;
    }
    let bytes: number | null = null;
    this.storage.transactionSync(() => {
      append();
      if (checkpoint) bytes = this.writeCheckpoint(entry.seq, nextDoc);
      if (command) this.saveCommandResult(command.commandId, command.result);
    });
    return bytes;
  }

  replaceDocument(
    seq: number,
    nextDoc: BoardDocument,
    options: { receipts?: OperationReceipt[]; command?: CommandReceipt; restoreReceipts?: RestoreReceipt[] } = {},
  ): number {
    const nextEpoch = Number(this.getMeta("document_epoch") ?? "0") + 1;
    const now = Date.now();
    let bytes = 0;
    this.storage.transactionSync(() => {
      this.storage.exec("DELETE FROM room_ops");
      this.storage.exec("DELETE FROM room_op_receipts");
      this.storage.exec("DELETE FROM room_deleted_authors");
      this.storage.exec("DELETE FROM room_commands WHERE created_at < ?", now - COMMAND_RECEIPT_TTL_MS);
      bytes = this.writeStateInTx(seq, nextDoc);
      for (const item of options.receipts ?? []) {
        this.storage.exec(
          "INSERT OR IGNORE INTO room_op_receipts (actor_id, client_op_id, seq, created_at) VALUES (?, ?, ?, ?)",
          item.actorId,
          item.clientOpId,
          item.seq,
          now,
        );
      }
      this.setMeta("document_epoch", String(nextEpoch));
      this.setMeta("initialized", "1");
      for (const receipt of options.restoreReceipts ?? []) {
        this.saveCommandResult(receipt.commandId, receipt.result, receipt.createdAt);
      }
      if (options.command) {
        this.saveCommandResult(options.command.commandId, options.command.result);
      }
    });
    return bytes;
  }

  readOpsAfter(afterSeq: number, currentSeq: number): SequencedOp[] | null {
    if (afterSeq > currentSeq) return null;
    if (afterSeq === currentSeq) return [];
    const minRow = this.storage.exec<{ min_seq: number | null }>(
      "SELECT MIN(seq) as min_seq FROM room_ops",
    ).toArray()[0];
    if (!minRow || minRow.min_seq === null || minRow.min_seq > afterSeq + 1) {
      return null;
    }
    const rows = this.storage.exec<StoredOpRow>(
      "SELECT seq, actor_id, client_op_id, op_json FROM room_ops WHERE seq > ? ORDER BY seq ASC",
      afterSeq,
    ).toArray();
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

  recordMeetingPage(
    meetingId: string,
    pageId: string,
    kind: "presented" | "edited",
    nowMs = Date.now(),
  ): void {
    if (!meetingId || !pageId) return;
    const nowSeconds = Math.floor(nowMs / 1000);
    const existing = this.storage.exec<{ first_presented_at: number | null; first_edited_at: number | null }>(
      "SELECT first_presented_at, first_edited_at FROM room_meeting_pages WHERE meeting_id = ? AND page_id = ?",
      meetingId,
      pageId,
    ).toArray()[0];
    if (existing) {
      if (kind === "presented" && existing.first_presented_at === null) {
        this.storage.exec(
          "UPDATE room_meeting_pages SET first_presented_at = ? WHERE meeting_id = ? AND page_id = ?",
          nowSeconds,
          meetingId,
          pageId,
        );
      } else if (kind === "edited" && existing.first_edited_at === null) {
        this.storage.exec(
          "UPDATE room_meeting_pages SET first_edited_at = ? WHERE meeting_id = ? AND page_id = ?",
          nowSeconds,
          meetingId,
          pageId,
        );
      }
      return;
    }

    const stats = this.storage.exec<{ cnt: number; max_order: number | null }>(
      "SELECT COUNT(*) AS cnt, MAX(handout_order) AS max_order FROM room_meeting_pages WHERE meeting_id = ?",
      meetingId,
    ).toArray()[0];
    if ((stats?.cnt ?? 0) >= MAX_TRACKED_MEETING_PAGES) return;
    const nextOrder = (stats?.max_order ?? -1) + 1;
    this.storage.exec(
      "INSERT OR IGNORE INTO room_meeting_pages (meeting_id, page_id, first_presented_at, first_edited_at, handout_order) VALUES (?, ?, ?, ?, ?)",
      meetingId,
      pageId,
      kind === "presented" ? nowSeconds : null,
      kind === "edited" ? nowSeconds : null,
      nextOrder,
    );
  }

  readMeetingPages(meetingId: string): TouchedMeetingPage[] {
    const rows = this.storage.exec<{
      page_id: string;
      first_presented_at: number | null;
      first_edited_at: number | null;
      handout_order: number;
    }>(
      "SELECT page_id, first_presented_at, first_edited_at, handout_order FROM room_meeting_pages WHERE meeting_id = ? ORDER BY handout_order ASC",
      meetingId,
    ).toArray();
    return rows.map((row) => ({
      pageId: row.page_id,
      firstPresentedAt: row.first_presented_at,
      firstEditedAt: row.first_edited_at,
      handoutOrder: row.handout_order,
    }));
  }

  getCommandResult<T>(commandId: string): T | null {
    const row = this.storage.exec<{ result_json: string }>(
      "SELECT result_json FROM room_commands WHERE command_id = ?",
      commandId,
    ).toArray()[0];
    return row ? (JSON.parse(row.result_json) as T) : null;
  }

  saveCommandResult(commandId: string, result: unknown, createdAt = Date.now()): void {
    this.storage.exec(
      "INSERT OR REPLACE INTO room_commands (command_id, result_json, created_at) VALUES (?, ?, ?)",
      commandId,
      JSON.stringify(result),
      createdAt,
    );
  }
}

async function listAllR2Keys(bucket: R2Bucket, prefix: string): Promise<string[]> {
  const keys: string[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await bucket.list({ prefix, cursor });
    for (const obj of page.objects) keys.push(obj.key);
    if (!page.truncated) break;
    cursor = page.cursor;
  }
  return keys;
}

/**
 * One-time migration loader for pre-DO beta boards whose working copy was
 * flushed to R2 by the former `whiteboard-server`. Runs once per uninitialized
 * DO and imports the newest checkpoint + op segments into DO SQLite.
 */
export async function hydrateLegacyRoomFromR2(
  bucket: R2Bucket,
  roomId: WhiteboardRoomId,
): Promise<{
  seq: number;
  whiteboardId: string | null;
  document: BoardDocument;
  receipts: OperationReceipt[];
  replacement?: CommandReceipt;
  restoreReceipts: RestoreReceipt[];
} | null> {
  const keys = await listAllR2Keys(bucket, whiteboardRoomCopiesPrefix(roomId));
  let bestGen = -1;
  let checkpointKey: string | null = null;
  const segmentsByGen = new Map<number, Array<{ key: string; fromSeq: number; toSeq: number }>>();

  for (const key of keys) {
    const parsed = parseWhiteboardRoomStorageKey(roomId, key);
    if (!parsed) continue;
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
  let document = createEmptyBoardDocument();
  let receipts: OperationReceipt[] = [];
  let replacement: CommandReceipt | undefined;
  let restoreReceipts: RestoreReceipt[] = [];

  const segments = (segmentsByGen.get(bestGen) ?? []).sort((a, b) => a.fromSeq - b.fromSeq);

  if (checkpointKey) {
    const obj = await bucket.get(checkpointKey);
    if (!obj) throw new Error(`Missing legacy R2 checkpoint ${checkpointKey} for room ${roomId}`);
    const gzBytes = new Uint8Array(await obj.arrayBuffer());
    const raw = UTF8_DECODER.decode(await gunzipBytes(gzBytes));
    const parsed = JSON.parse(raw) as {
      seq: number;
      whiteboardId?: string | null;
      document: unknown;
      receipts?: OperationReceipt[];
      replacement?: CommandReceipt;
      restoreReceipts?: RestoreReceipt[];
    };
    const validated = validateBoardDocument(parsed.document);
    if (!validated.ok) {
      throw new Error(`Corrupt legacy R2 checkpoint ${checkpointKey} for room ${roomId}: ${validated.message}`);
    }
    if (!Number.isSafeInteger(parsed.seq) || parsed.seq < 0) throw new Error("Invalid checkpoint sequence");
    seq = parsed.seq;
    receipts = parsed.receipts ?? [];
    replacement = parsed.replacement ?? undefined;
    restoreReceipts = parsed.restoreReceipts ?? [];
    whiteboardId = parsed.whiteboardId ?? null;
    document = validated.document;
  } else if (segments.length > 0 && segments[0].fromSeq > 1) {
    throw new Error(`Legacy R2 op segments for room ${roomId} start at seq ${segments[0].fromSeq} without a checkpoint`);
  }

  for (const seg of segments) {
    if (seg.toSeq <= seq) continue;
    const obj = await bucket.get(seg.key);
    if (!obj) throw new Error(`Missing legacy R2 op segment ${seg.key} for room ${roomId}`);
    const gzBytes = new Uint8Array(await obj.arrayBuffer());
    const text = UTF8_DECODER.decode(await gunzipBytes(gzBytes));
    let expected = seg.fromSeq;
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      const entry = JSON.parse(line) as SequencedOp;
      if (entry.seq !== expected++) throw new Error(`Invalid sequence in ${seg.key}`);
      if (entry.seq <= seq) continue;
      document = replay(document, seq, entry);
      seq = entry.seq;
      if (entry.clientOpId) receipts.push({ seq, actorId: entry.actorId, clientOpId: entry.clientOpId });
    }
    if (expected !== seg.toSeq + 1) throw new Error(`Truncated whiteboard segment ${seg.key}`);
  }

  return {
    seq,
    whiteboardId,
    document,
    receipts: receipts.slice(-MAX_LOCAL_OP_HISTORY),
    replacement,
    restoreReceipts,
  };
}

/** Delete any legacy R2 op-segments / checkpoints left by the former `whiteboard-server`. */
export async function purgeLegacyRoomFromR2(bucket: R2Bucket, roomId: WhiteboardRoomId): Promise<void> {
  const keys = await listAllR2Keys(bucket, whiteboardRoomCopiesPrefix(roomId));
  for (let i = 0; i < keys.length; i += R2_DELETE_BATCH_SIZE) {
    await bucket.delete(keys.slice(i, i + R2_DELETE_BATCH_SIZE));
  }
}
