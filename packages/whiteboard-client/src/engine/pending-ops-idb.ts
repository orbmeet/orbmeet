import type { PendingOp } from "./store.ts";

const DB_NAME = "orbmeet-whiteboard-pending-v1";
const STORE_NAME = "pendingOps";

function openPendingDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

/** Persist unacknowledged local pending ops for `boardKey` in IndexedDB (graceful no-op when unavailable). */
export async function savePendingOps(boardKey: string, ops: readonly PendingOp[]): Promise<void> {
  if (!boardKey) return;
  const db = await openPendingDb();
  if (!db) return;
  try {
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      if (ops.length === 0) {
        store.delete(boardKey);
      } else {
        store.put([...ops], boardKey);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    });
  } catch {
    // Private browsing or quota errors must never break editing
  } finally {
    db.close();
  }
}

/** Load previously persisted pending ops for `boardKey` (returns `[]` when unavailable or corrupt). */
export async function loadPendingOps(boardKey: string): Promise<PendingOp[]> {
  if (!boardKey) return [];
  const db = await openPendingDb();
  if (!db) return [];
  try {
    const raw = await new Promise<unknown>((resolve) => {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).get(boardKey);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    });
    if (!Array.isArray(raw)) return [];
    return raw.filter(
      (item): item is PendingOp =>
        Boolean(
          item
          && typeof item === "object"
          && typeof (item as PendingOp).clientOpId === "string"
          && (item as PendingOp).op
          && typeof (item as PendingOp).op === "object",
        ),
    );
  } catch {
    return [];
  } finally {
    db.close();
  }
}

export async function clearPendingOps(boardKey: string): Promise<void> {
  await savePendingOps(boardKey, []);
}
