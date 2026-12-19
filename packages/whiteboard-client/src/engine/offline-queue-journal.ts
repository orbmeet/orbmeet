import type {
  DeferredAction,
  OfflineQueueSnapshot,
  PendingHistoryLink,
  PendingOp,
} from "./store.ts";

const DB_NAME = "orbmeet-whiteboard-offline-journal-v2";
const DB_VERSION = 1;
const STORE_NAME = "offlineQueues";
const BOARD_USER_INDEX = "byBoardUser";

export interface OfflineQueueRecord {
  version: 2;
  boardKey: string;
  userId: string;
  tabSessionId: string;
  documentEpoch: number;
  updatedAt: number;
  pending: PendingOp[];
  deferred: DeferredAction[];
  pendingHistoryLinks: PendingHistoryLink[];
}

export interface LoadedOfflineQueueRecord extends OfflineQueueRecord {
  readonly key: string;
}

interface StoredOfflineQueueRecord extends OfflineQueueRecord {
  key: string;
}

const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === "object");
const isNonEmptyStr = (v: unknown): v is string => typeof v === "string" && v.length > 0;

const isValidPendingOp = (v: unknown): v is PendingOp =>
  isObj(v) && isNonEmptyStr(v.clientOpId) && isObj(v.op);

const isValidHistoryEntry = (v: unknown): boolean =>
  isObj(v) && isNonEmptyStr(v.id) && isObj(v.forward) && isObj(v.inverse);

const isValidDeferredAction = (v: unknown): v is DeferredAction => {
  if (!isObj(v)) return false;
  if (v.kind === "edit") {
    return isObj(v.op) && typeof v.recordHistory === "boolean" && (v.previewEntry === null || isValidHistoryEntry(v.previewEntry));
  }
  return (v.kind === "undo" || v.kind === "redo") && isValidHistoryEntry(v.entry);
};

const isValidPendingHistoryLink = (v: unknown): v is PendingHistoryLink =>
  isObj(v)
  && (v.kind === "edit" || v.kind === "undo" || v.kind === "redo")
  && isValidHistoryEntry(v.entry)
  && Array.isArray(v.waitingClientOpIds)
  && v.waitingClientOpIds.every(isNonEmptyStr);

function parseLoadedRecord(raw: unknown, boardKey: string, userId: string): LoadedOfflineQueueRecord | null {
  if (!isObj(raw)) return null;
  const r = raw as Partial<StoredOfflineQueueRecord>;
  if (
    r.version !== 2 || r.boardKey !== boardKey || r.userId !== userId
    || !isNonEmptyStr(r.tabSessionId) || !isNonEmptyStr(r.key)
    || typeof r.documentEpoch !== "number" || !Number.isSafeInteger(r.documentEpoch) || r.documentEpoch < 0
  ) return null;
  return {
    key: r.key,
    version: 2,
    boardKey: r.boardKey,
    userId: r.userId,
    tabSessionId: r.tabSessionId,
    documentEpoch: r.documentEpoch,
    updatedAt: typeof r.updatedAt === "number" && Number.isFinite(r.updatedAt) ? r.updatedAt : 0,
    pending: Array.isArray(r.pending) ? r.pending.filter(isValidPendingOp) : [],
    deferred: Array.isArray(r.deferred) ? r.deferred.filter(isValidDeferredAction) : [],
    pendingHistoryLinks: Array.isArray(r.pendingHistoryLinks) ? r.pendingHistoryLinks.filter(isValidPendingHistoryLink) : [],
  };
}

function openJournalDb(idbFactory?: IDBFactory | null): Promise<IDBDatabase | null> {
  const factory = idbFactory !== undefined ? idbFactory : (typeof indexedDB !== "undefined" ? indexedDB : null);
  if (!factory) return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = factory.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        const store = db.objectStoreNames.contains(STORE_NAME)
          ? req.transaction!.objectStore(STORE_NAME)
          : db.createObjectStore(STORE_NAME, { keyPath: "key" });
        if (!store.indexNames.contains(BOARD_USER_INDEX)) {
          store.createIndex(BOARD_USER_INDEX, ["boardKey", "userId"], { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function withStore<T>(
  idbFactory: IDBFactory | null | undefined,
  mode: IDBTransactionMode,
  fallback: T,
  run: (store: IDBObjectStore, tx: IDBTransaction, finish: (value: T) => void) => void,
): Promise<T> {
  const db = await openJournalDb(idbFactory);
  if (!db) return fallback;
  try {
    return await new Promise<T>((resolve) => {
      const tx = db.transaction(STORE_NAME, mode);
      tx.onerror = () => resolve(fallback);
      tx.onabort = () => resolve(fallback);
      run(tx.objectStore(STORE_NAME), tx, resolve);
    });
  } catch {
    return fallback;
  } finally {
    db.close();
  }
}

/**
 * Versioned IndexedDB journal for unacknowledged local whiteboard edits and
 * deferred undo/redo actions, scoped by `(boardKey, userId, tabSessionId)`.
 */
export class OfflineQueueJournal {
  readonly boardKey: string;
  readonly userId: string;
  readonly tabSessionId: string;
  readonly ownKey: string;
  private readonly idbFactory?: IDBFactory | null;

  constructor(options: { boardKey: string; userId: string; tabSessionId?: string; indexedDB?: IDBFactory | null }) {
    this.boardKey = options.boardKey;
    this.userId = options.userId;
    this.tabSessionId = options.tabSessionId ?? crypto.randomUUID();
    this.ownKey = `${this.boardKey}\0${this.userId}\0${this.tabSessionId}`;
    this.idbFactory = options.indexedDB;
  }

  /** Load all v2 records belonging strictly to `(boardKey, userId)`, oldest first. */
  async loadForBoardUser(): Promise<LoadedOfflineQueueRecord[]> {
    if (!this.boardKey || !this.userId) return [];
    const rows = await withStore<unknown[]>(this.idbFactory, "readonly", [], (store, _tx, finish) => {
      const range = typeof IDBKeyRange !== "undefined"
        ? IDBKeyRange.only([this.boardKey, this.userId])
        : ([this.boardKey, this.userId] as unknown as IDBValidKey);
      const req = store.index(BOARD_USER_INDEX).getAll(range);
      req.onsuccess = () => finish(Array.isArray(req.result) ? req.result : []);
      req.onerror = () => finish([]);
    });
    return rows
      .map((raw) => parseLoadedRecord(raw, this.boardKey, this.userId))
      .filter((r): r is LoadedOfflineQueueRecord => r !== null)
      .sort((a, b) => a.updatedAt - b.updatedAt);
  }

  /** Persist this tab's queue under `ownKey` (deleting only `ownKey` when empty). */
  async save(documentEpoch: number, snapshot: OfflineQueueSnapshot): Promise<boolean> {
    if (!this.boardKey || !this.userId) return false;
    const isEmpty = snapshot.pending.length === 0 && snapshot.deferred.length === 0;
    return withStore(this.idbFactory, "readwrite", false, (store, tx, finish) => {
      if (isEmpty) store.delete(this.ownKey);
      else store.put({
        key: this.ownKey,
        version: 2,
        boardKey: this.boardKey,
        userId: this.userId,
        tabSessionId: this.tabSessionId,
        documentEpoch,
        updatedAt: Date.now(),
        pending: snapshot.pending,
        deferred: snapshot.deferred,
        pendingHistoryLinks: snapshot.pendingHistoryLinks,
      } satisfies StoredOfflineQueueRecord);
      tx.oncomplete = () => finish(true);
    });
  }

  /** Delete explicit record keys (stale epochs or absorbed sibling tab records). */
  async deleteKeys(keys: readonly string[]): Promise<boolean> {
    if (keys.length === 0) return true;
    return withStore(this.idbFactory, "readwrite", false, (store, tx, finish) => {
      for (const key of keys) store.delete(key);
      tx.oncomplete = () => finish(true);
    });
  }

  clearOwn(): Promise<boolean> {
    return this.deleteKeys([this.ownKey]);
  }
}

/** Merge multiple loaded offline records (oldest-first) into a single deduplicated snapshot. */
export function mergeOfflineQueueRecords(records: readonly OfflineQueueRecord[]): OfflineQueueSnapshot {
  const pending: PendingOp[] = [];
  const deferred: DeferredAction[] = [];
  const pendingHistoryLinks: PendingHistoryLink[] = [];
  const seenOpIds = new Set<string>();
  const seenLinkIds = new Set<string>();

  for (const rec of records) {
    for (const op of rec.pending) if (!seenOpIds.has(op.clientOpId)) { seenOpIds.add(op.clientOpId); pending.push(op); }
    deferred.push(...rec.deferred);
    for (const link of rec.pendingHistoryLinks) if (!seenLinkIds.has(link.entry.id)) { seenLinkIds.add(link.entry.id); pendingHistoryLinks.push(link); }
  }
  return { pending, deferred, pendingHistoryLinks };
}
