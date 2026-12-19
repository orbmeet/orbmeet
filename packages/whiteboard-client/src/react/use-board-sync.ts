import { useEffect, useRef, useState, type RefObject } from "react";
import { buildWhiteboardConnectUrl } from "@orbmeet/whiteboard-core/protocol";
import type { EphemeralEvent } from "@orbmeet/whiteboard-core/wire";
import type { BoardController } from "../engine/controller.ts";
import {
  mergeOfflineQueueRecords,
  OfflineQueueJournal,
  type LoadedOfflineQueueRecord,
} from "../engine/offline-queue-journal.ts";
import type { BoardStore, PendingOp } from "../engine/store.ts";
import { WhiteboardSyncClient, type WhiteboardConnectAttempt } from "../engine/sync-client.ts";

export interface UseBoardSyncOptions {
  store: BoardStore;
  controller: BoardController;
  syncClientRef: RefObject<WhiteboardSyncClient | null>;
  boardStorageKey?: string;
  userId: string;
  whiteboardUrl: string;
  token: string;
  getWebSocketUri?: (attempt: WhiteboardConnectAttempt) => Promise<string>;
  readOnlySurface: boolean;
  onStatusChange?: (status: "loading" | "ready" | "fatal") => void;
  onConnectionStatusChange?: (status: "online" | "offline") => void;
  onHydrated: () => void;
  onPeerLeft: (sessionId: string) => void;
  onRemotePresenterView: (msg: { sessionId: string; userId: string; event: EphemeralEvent }) => void;
}

export interface UseBoardSyncResult {
  offlinePersistenceFailed: boolean;
}

/**
 * Manages the WebSocket `WhiteboardSyncClient` lifecycle, capability mirroring
 * across `readOnlySurface` toggles, welcome hydration/delta catch-up,
 * engine-owned IndexedDB offline queue recovery & persistence, and op/ephemeral routing.
 */
export function useBoardSync({
  store,
  controller,
  syncClientRef,
  boardStorageKey,
  userId,
  whiteboardUrl,
  token,
  getWebSocketUri,
  readOnlySurface,
  onStatusChange,
  onConnectionStatusChange,
  onHydrated,
  onPeerLeft,
  onRemotePresenterView,
}: UseBoardSyncOptions): UseBoardSyncResult {
  const tokenRef = useRef(token);
  const whiteboardUrlRef = useRef(whiteboardUrl);
  const getUriPropRef = useRef(getWebSocketUri);
  const onStatusChangeRef = useRef(onStatusChange);
  const onConnectionStatusChangeRef = useRef(onConnectionStatusChange);
  const readOnlySurfaceRef = useRef(readOnlySurface);
  const serverCapabilitiesRef = useRef(controller.ui.capabilities);
  const onHydratedRef = useRef(onHydrated);
  const onPeerLeftRef = useRef(onPeerLeft);
  const onRemotePresenterViewRef = useRef(onRemotePresenterView);

  const [offlinePersistenceFailed, setOfflinePersistenceFailed] = useState(false);

  const tabSessionIdRef = useRef<string | null>(null);
  tabSessionIdRef.current ??= crypto.randomUUID();

  const journalRef = useRef<OfflineQueueJournal | null>(null);
  const initialLoadPromiseRef = useRef<Promise<void> | null>(null);
  const initialLoadSettledRef = useRef(false);
  const loadedRecordsRef = useRef<LoadedOfflineQueueRecord[]>([]);
  const offlineRecoveryReadyRef = useRef(false);
  const currentDocumentEpochRef = useRef(0);
  const lastPersistedQueueRevisionRef = useRef(store.queueRevision);
  const writeTailRef = useRef<Promise<void>>(Promise.resolve());
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Start loading the user-scoped IndexedDB journal immediately on mount so
  // `beforeWelcome` can hold initial welcome reconciliation until IDB settles.
  useEffect(() => {
    loadedRecordsRef.current = [];
    offlineRecoveryReadyRef.current = false;
    if (!boardStorageKey || !userId) {
      journalRef.current = null;
      initialLoadSettledRef.current = true;
      initialLoadPromiseRef.current = null;
      return;
    }

    const journal = new OfflineQueueJournal({
      boardKey: boardStorageKey,
      userId,
      tabSessionId: tabSessionIdRef.current!,
    });
    journalRef.current = journal;
    initialLoadSettledRef.current = false;

    let cancelled = false;
    const loadPromise = journal.loadForBoardUser().then((records) => {
      if (cancelled) return;
      loadedRecordsRef.current = records;
      initialLoadSettledRef.current = true;
    }).catch(() => {
      if (cancelled) return;
      loadedRecordsRef.current = [];
      initialLoadSettledRef.current = true;
    });
    initialLoadPromiseRef.current = loadPromise;

    return () => {
      cancelled = true;
    };
  }, [boardStorageKey, userId]);

  // Persist local queue snapshots strictly when `store.queueRevision` changes
  // AFTER initial IDB load + first welcome reconciliation have settled.
  useEffect(() => {
    return store.subscribe(() => {
      if (!offlineRecoveryReadyRef.current) return;
      const rev = store.queueRevision;
      if (rev === lastPersistedQueueRevisionRef.current) return;
      lastPersistedQueueRevisionRef.current = rev;
      const journal = journalRef.current;
      if (!journal) return;
      const epoch = currentDocumentEpochRef.current;
      const snapshot = store.exportOfflineQueue();
      writeTailRef.current = writeTailRef.current.then(async () => {
        const ok = await journal.save(epoch, snapshot);
        if (mountedRef.current) {
          setOfflinePersistenceFailed(!ok);
        }
      });
    });
  }, [store]);

  useEffect(() => {
    tokenRef.current = token;
    whiteboardUrlRef.current = whiteboardUrl;
    getUriPropRef.current = getWebSocketUri;
    onStatusChangeRef.current = onStatusChange;
    onConnectionStatusChangeRef.current = onConnectionStatusChange;
    onHydratedRef.current = onHydrated;
    onPeerLeftRef.current = onPeerLeft;
    onRemotePresenterViewRef.current = onRemotePresenterView;
  }, [
    token,
    whiteboardUrl,
    getWebSocketUri,
    onStatusChange,
    onConnectionStatusChange,
    onHydrated,
    onPeerLeft,
    onRemotePresenterView,
  ]);

  useEffect(() => {
    readOnlySurfaceRef.current = readOnlySurface;
    controller.setCapabilities(
      readOnlySurface
        ? { canEditWhiteboard: false, canControlSurface: false, canManageWhiteboard: false }
        : serverCapabilitiesRef.current,
    );
  }, [controller, readOnlySurface]);

  // Connect WebSocket sync client (NEVER depends on `viewport`, `presents`, `readOnlySurface`, or callback identity!)
  useEffect(() => {
    const client = new WhiteboardSyncClient(
      async (attempt) => {
        if (getUriPropRef.current) return getUriPropRef.current(attempt);
        return buildWhiteboardConnectUrl(whiteboardUrlRef.current, tokenRef.current);
      },
      {
        onStatusChange: (status, fatalReason) => {
          controller.setSyncStatus(status, fatalReason);
          if (status === "online") {
            onConnectionStatusChangeRef.current?.("online");
            onStatusChangeRef.current?.("ready");
          } else if (status === "fatal") {
            onConnectionStatusChangeRef.current?.("offline");
            onStatusChangeRef.current?.("fatal");
          } else if (status === "offline") {
            onConnectionStatusChangeRef.current?.("offline");
          } else {
            onStatusChangeRef.current?.("loading");
          }
        },
        beforeWelcome: () => {
          if (initialLoadSettledRef.current) return undefined;
          return initialLoadPromiseRef.current ?? undefined;
        },
        onWelcome: (welcome) => {
          const wasHydrated = store.hydrated;
          const isReset = Boolean(welcome.reset);
          const epoch = welcome.documentEpoch ?? 0;
          currentDocumentEpochRef.current = epoch;

          let toResend: ReadonlyArray<PendingOp> = [];
          if (welcome.document) {
            toResend = store.hydrate(welcome.seq, welcome.document, {
              preservePending: wasHydrated && !isReset,
              committedClientOpIds: welcome.committedClientOpIds,
            });
          } else if (welcome.ops) {
            const delta = store.applyWelcomeDelta(welcome.seq, welcome.ops);
            if (!delta.ok) {
              client.requestFullRehydration();
              return;
            }
            for (const entry of welcome.ops) {
              controller.reconcileCommittedOp(entry.op);
            }
            toResend = delta.pending;
          }

          const journal = journalRef.current;
          if (isReset) {
            const stale = loadedRecordsRef.current;
            loadedRecordsRef.current = [];
            offlineRecoveryReadyRef.current = true;
            lastPersistedQueueRevisionRef.current = store.queueRevision;
            if (journal) {
              const keysToDelete = [...new Set([...stale.map((r) => r.key), journal.ownKey])];
              writeTailRef.current = writeTailRef.current.then(async () => {
                await journal.deleteKeys(keysToDelete);
              });
            }
          } else if (!offlineRecoveryReadyRef.current) {
            const loaded = loadedRecordsRef.current;
            loadedRecordsRef.current = [];
            const staleEpochKeys: string[] = [];
            const matching: LoadedOfflineQueueRecord[] = [];
            for (const rec of loaded) {
              if (rec.documentEpoch !== epoch) {
                staleEpochKeys.push(rec.key);
              } else {
                matching.push(rec);
              }
            }
            if (matching.length > 0) {
              const merged = mergeOfflineQueueRecords(matching);
              toResend = store.restoreOfflineQueue(merged, welcome.committedClientOpIds);
            }
            offlineRecoveryReadyRef.current = true;
            lastPersistedQueueRevisionRef.current = store.queueRevision;

            if (journal && (staleEpochKeys.length > 0 || matching.length > 0)) {
              const snapshotAfterRestore = store.exportOfflineQueue();
              const hasUnsynced = snapshotAfterRestore.pending.length > 0 || snapshotAfterRestore.deferred.length > 0;
              const absorbedSiblingKeys = matching
                .map((rec) => rec.key)
                .filter((key) => key !== journal.ownKey);

              writeTailRef.current = writeTailRef.current.then(async () => {
                if (staleEpochKeys.length > 0) {
                  await journal.deleteKeys(staleEpochKeys);
                }
                if (hasUnsynced) {
                  const saved = await journal.save(epoch, snapshotAfterRestore);
                  if (mountedRef.current) {
                    setOfflinePersistenceFailed(!saved);
                  }
                  if (saved && absorbedSiblingKeys.length > 0) {
                    await journal.deleteKeys(absorbedSiblingKeys);
                  }
                } else if (absorbedSiblingKeys.length > 0) {
                  await journal.deleteKeys(absorbedSiblingKeys);
                }
              });
            }
          }

          controller.clearAllRemoteEphemeral();
          if (isReset) controller.notifyDocumentReset();
          serverCapabilitiesRef.current = welcome.capabilities;
          controller.setCapabilities(
            readOnlySurfaceRef.current
              ? { canEditWhiteboard: false, canControlSurface: false, canManageWhiteboard: false }
              : welcome.capabilities,
          );
          controller.setRoomState(welcome.roomState);
          if (!wasHydrated || isReset || !store.document.pages.some((p) => p.id === controller.ui.activePageId)) {
            controller.patchUi({
              activePageId: store.document.nav.pageId,
              ...(isReset ? { selectedIds: new Set(), editingElementId: null } : {}),
            });
          }
          onHydratedRef.current();
          // Resend any still-unacknowledged local pending ops idempotently on the fresh socket
          for (const pending of toResend) {
            client.sendOp(pending.clientOpId, pending.op, pending.collaborativeGuard);
          }
        },
        onOp: (seq, actorId, op, clientOpId) => {
          const applied = store.applyRemoteOp(seq, actorId, op, clientOpId);
          if (!applied) {
            client.requestFullRehydration();
            return;
          }
          controller.reconcileCommittedOp(op);
        },
        onNack: (clientOpId, _reason, message) => {
          store.handleNack(clientOpId);
          controller.showToast(message, "error");
        },
        onPeerLeft: (sessionId) => {
          controller.clearPeerEphemeral(sessionId);
          onPeerLeftRef.current(sessionId);
        },
        onEphemeral: (msg) => {
          controller.applyRemoteEphemeral(
            msg.sessionId,
            msg.userId,
            msg.userName,
            msg.event,
          );
          onRemotePresenterViewRef.current(msg);
        },
        onPermissions: (caps) => {
          serverCapabilitiesRef.current = caps;
          controller.setCapabilities(
            readOnlySurfaceRef.current
              ? { canEditWhiteboard: false, canControlSurface: false, canManageWhiteboard: false }
              : caps,
          );
        },
        onRoomState: (state) => {
          controller.setRoomState(state);
        },
        getLastSeq: () => store.seq,
        getPendingOps: () => store.getPendingOps(),
      },
    );
    syncClientRef.current = client;
    client.start();
    return () => {
      client.dispose();
      syncClientRef.current = null;
    };
  }, [store, controller, syncClientRef]);

  return { offlinePersistenceFailed };
}
