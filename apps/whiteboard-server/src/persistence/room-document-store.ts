import { createHash } from "node:crypto";
import { NodeSqliteWrapper, SQLiteSyncStorage } from "@tldraw/sync-core";
import type { TLRecord } from "@tldraw/tlschema";
import { isPageFrameRecord } from "@orbmeet/whiteboard-core/page-frame-model";
import { WHITEBOARD_PAGE_SHAPE_TYPE } from "@orbmeet/whiteboard-core/page-shape-schema";
import { whiteboardAssetKeyOfSrc } from "@orbmeet/whiteboard-core/whiteboard-asset-key";
import { openSqliteDatabase, type SqliteDatabase } from "./sqlite.ts";
import type { SnapshotMeta } from "@orbmeet/whiteboard-core/sync-commands";
import { logError, logWarn } from "../lib/log.ts";

const utf8Decoder = new TextDecoder();
/** Exact JSON envelope bytes for RoomSnapshot around clocks, documents, tombstones, and schema. */
const SNAPSHOT_ENVELOPE_BYTES =
  '{"tombstoneHistoryStartsAtClock":,"documentClock":,"documents":[],"tombstones":{},"schema":}'.length;

/**
 * Persistence-owned construction of a room's document database.
 *
 * One room database serves two readers over one handle: the `whiteboard_meta`
 * key/value table (board identity, generation, lifecycle and navigation) and tldraw's own `SQLiteSyncStorage` document storage. Opening
 * both, deciding whether the initial snapshot seeds an empty database, and
 * closing in the right order are storage mechanics — the Room consumes them and
 * owns none of the SQL.
 *
 * Like every module here, the SQLite driver is reached only through
 * `persistence/sqlite.ts`.
 */

/** The board a room database holds; a room never changes boards. */
export const WHITEBOARD_ID_META_KEY = "whiteboardId";
/**
 * The generation this node holds the board at, as D1 numbers it; absent (0)
 * for a database written before boards moved between nodes.
 */
export const GENERATION_META_KEY = "syncGeneration";

/**
 * One restore's outcome, by command id: the stored state it replaced, or null
 * when there was nothing to undo. It holds the restore point's whole
 * description, so a retry answers from this database alone.
 */
export interface RestoreRecord {
  restorePoint: SnapshotMeta | null;
}

const RESTORE_META_PREFIX = "restore:";
const restoreMetaKey = (commandId: string) => `${RESTORE_META_PREFIX}${commandId}`;

export function readRestoreRecord(store: Pick<RoomDocumentStore, "getMeta">, commandId: string): RestoreRecord | null {
  const value = store.getMeta(restoreMetaKey(commandId));
  return value === null ? null : JSON.parse(value) as RestoreRecord;
}

export function writeRestoreRecord(
  store: Pick<RoomDocumentStore, "setMeta" | "deleteMetaPrefix">,
  commandId: string,
  record: RestoreRecord,
): void {
  // Commands run sequentially per board, so only the latest restore command
  // can ever be retried; pruning older keys keeps whiteboard_meta bounded.
  store.deleteMetaPrefix(RESTORE_META_PREFIX);
  store.setMeta(restoreMetaKey(commandId), JSON.stringify(record));
}

const META_TABLE_DDL =
  "CREATE TABLE IF NOT EXISTS whiteboard_meta (key TEXT PRIMARY KEY, value TEXT)";

export interface RoomDocumentStore {
  /** tldraw document storage over this room's database handle. */
  readonly syncStorage: SQLiteSyncStorage<TLRecord>;
  /** The database held no document before this open, so `initialSnapshot` (or nothing) seeded it. */
  readonly seeded: boolean;
  getMeta(key: string): string | null;
  setMeta(key: string, value: string | null): void;
  deleteMetaPrefix(prefix: string): void;
  /** Read and decode one record directly without starting a transaction or cloning. */
  getDocumentRecord(id: string): unknown;
  /** Exact upper-bound UTF-8 byte length of `JSON.stringify(getCurrentSnapshot())` computed in SQLite. */
  measureSnapshotBytes(): number;
  /** Read page-frame record IDs directly from `documents` without decoding non-shape records. */
  readPageFrameIds(): Set<string>;
  /** Read referenced whiteboard asset keys directly from `asset:%` rows without scanning shapes. */
  readAssetKeys(): string[];
  close(): void;
}

export function openRoomDocumentStore(dbPath: string, initialSnapshot: unknown): RoomDocumentStore {
  const db = openSqliteDatabase(dbPath);
  // Everything past the open can throw on corrupt or incompatible persisted
  // room state. Guard it so a failure releases the SQLite handle instead of
  // leaking the fd for the process lifetime; the caller only ever sees the
  // original error.
  try {
    // Readers don't block the room's writes, so the nightly backup can copy a
    // board while it is being edited. A reader starting can still hold the
    // WAL index for an instant; the short timeout waits that out rather than
    // failing the write. It is a wait on the event loop every room shares, so
    // it stays far below anything a client would notice.
    // `synchronous = NORMAL` is WAL-safe (no corruption on crash) and avoids a
    // blocking OS fsync on every pen-stroke transaction.
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA synchronous = NORMAL");
    db.exec("PRAGMA busy_timeout = 500");
    db.exec(META_TABLE_DDL);

    // `query` rather than `prepare`: it returns the statement compiled once for
    // that SQL and kept with the handle, while `prepare` recompiles every call.
    // Every metadata read and write goes through them, so recompiling would
    // cost a fresh prepare per key for statements that never vary. Closing the handle
    // releases them, so closing the store needs no extra teardown.
    const getMeta = (key: string): string | null => {
      const row = db.query("SELECT value FROM whiteboard_meta WHERE key = ?").get(key) as
        | { value: string }
        | undefined;
      return row?.value ?? null;
    };
    const setMeta = (key: string, value: string | null): void => {
      if (value === null) {
        db.query("DELETE FROM whiteboard_meta WHERE key = ?").run(key);
      } else {
        db.query("INSERT OR REPLACE INTO whiteboard_meta (key, value) VALUES (?, ?)").run(
          key,
          value,
        );
      }
    };
    const deleteMetaPrefix = (prefix: string): void => {
      db.query("DELETE FROM whiteboard_meta WHERE key LIKE ?").run(`${prefix}%`);
    };

    const sql = new NodeSqliteWrapper(db);
    const hasStorageData = SQLiteSyncStorage.hasBeenInitialized(sql);
    const syncStorage = new SQLiteSyncStorage<TLRecord>({
      sql,
      snapshot: hasStorageData ? undefined : (initialSnapshot as never),
    });

    const getDocumentRecord = (id: string): unknown => {
      const row = db.query("SELECT state FROM documents WHERE id = ?").get(id) as
        | { state: Uint8Array }
        | undefined;
      if (!row) return undefined;
      return JSON.parse(utf8Decoder.decode(row.state));
    };

    const measureSnapshotBytes = (): number => {
      const meta = db.query(
        "SELECT length(CAST(tombstoneHistoryStartsAtClock AS TEXT)) + length(CAST(documentClock AS TEXT)) + length(CAST(schema AS BLOB)) AS bytes FROM metadata",
      ).get() as { bytes: number } | undefined;
      const docs = db.query(
        "SELECT COALESCE(SUM(length(state) + length(CAST(lastChangedClock AS TEXT)) + 31), 0) AS bytes FROM documents",
      ).get() as { bytes: number };
      const tombstones = db.query(
        "SELECT COALESCE(SUM(length(CAST(json_quote(id) AS BLOB)) + length(CAST(clock AS TEXT)) + 2), 0) AS bytes FROM tombstones",
      ).get() as { bytes: number };
      return SNAPSHOT_ENVELOPE_BYTES + (meta?.bytes ?? 0) + docs.bytes + tombstones.bytes;
    };

    const readPageFrameIds = (): Set<string> => {
      const ids = new Set<string>();
      const rows = db.query(
        "SELECT id, state FROM documents WHERE id >= 'shape:' AND id < 'shape;' AND instr(CAST(state AS TEXT), ?) > 0",
      ).all(`"${WHITEBOARD_PAGE_SHAPE_TYPE}"`) as Array<{ id: string; state: Uint8Array }>;
      for (const row of rows) {
        if (isPageFrameRecord(JSON.parse(utf8Decoder.decode(row.state)))) {
          ids.add(row.id);
        }
      }
      return ids;
    };

    const readAssetKeys = (): string[] => {
      const keys = new Set<string>();
      const rows = db.query("SELECT state FROM documents WHERE id >= 'asset:' AND id < 'asset;'").all() as Array<{
        state: Uint8Array;
      }>;
      for (const row of rows) {
        const record = JSON.parse(utf8Decoder.decode(row.state)) as {
          typeName?: unknown;
          props?: { src?: unknown };
        };
        if (record.typeName === "asset" && typeof record.props?.src === "string") {
          const key = whiteboardAssetKeyOfSrc(record.props.src);
          if (key) keys.add(key);
        }
      }
      return [...keys].sort();
    };

    return {
      syncStorage,
      seeded: !hasStorageData,
      getMeta,
      setMeta,
      deleteMetaPrefix,
      getDocumentRecord,
      measureSnapshotBytes,
      readPageFrameIds,
      readAssetKeys,
      close: () => {
        // Fold the WAL back in, so a closed room's `.db` file alone is the
        // whole board. A reader mid-copy can keep this from finishing; the
        // WAL then stays beside the file, still correct, until the next close.
        try {
          db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
        } catch (error) {
          logWarn(`Could not checkpoint ${dbPath} on close:`, error);
        }
        db.close();
      },
    };
  } catch (error) {
    try {
      db.close();
    } catch (closeError) {
      logError(`Failed to close room database after opening failed:`, closeError);
    }
    throw error;
  }
}

/**
 * A value that changes whenever the room's database does: tldraw's document
 * clock (every document change) and the room's own metadata (lifecycle,
 * navigation, restore records). The backup compares it between runs. File
 * times can't serve: a reader opening an idle room rewrites its WAL files.
 */
export function roomDatabaseFingerprint(db: SqliteDatabase): string {
  const clock = SQLiteSyncStorage.getDocumentClock(new NodeSqliteWrapper(db));
  let meta: unknown[] = [];
  try {
    meta = db.prepare("SELECT key, value FROM whiteboard_meta ORDER BY key").all();
  } catch {
    // A database the room never opened has no metadata table yet.
  }
  return createHash("sha256").update(JSON.stringify([clock, meta])).digest("hex");
}

