import { useEffect, useRef, type RefObject } from "react";
import { buildWhiteboardConnectUrl } from "@orbmeet/whiteboard-core/protocol";
import type { EphemeralEvent } from "@orbmeet/whiteboard-core/wire";
import type { BoardController } from "../engine/controller.ts";
import { clearPendingOps, loadPendingOps } from "../engine/pending-ops-idb.ts";
import type { BoardStore, PendingOp } from "../engine/store.ts";
import { WhiteboardSyncClient, type WhiteboardConnectAttempt } from "../engine/sync-client.ts";

export interface UseBoardSyncOptions {
  store: BoardStore;
  controller: BoardController;
  syncClientRef: RefObject<WhiteboardSyncClient | null>;
  boardStorageKey?: string;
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

/**
 * Manages the WebSocket `WhiteboardSyncClient` lifecycle, capability mirroring
 * across `readOnlySurface` toggles, welcome hydration/delta catch-up, and op/ephemeral routing.
 */
export function useBoardSync({
  store,
  controller,
  syncClientRef,
  boardStorageKey,
  whiteboardUrl,
  token,
  getWebSocketUri,
  readOnlySurface,
  onStatusChange,
  onConnectionStatusChange,
  onHydrated,
  onPeerLeft,
  onRemotePresenterView,
}: UseBoardSyncOptions): void {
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
  const boardStorageKeyRef = useRef(boardStorageKey);
  const restoredOfflineOpsRef = useRef<PendingOp[] | null>(null);
  const didReplayOfflineOpsRef = useRef(false);

  useEffect(() => {
    boardStorageKeyRef.current = boardStorageKey;
    if (!boardStorageKey) return;
    let cancelled = false;
    void loadPendingOps(boardStorageKey).then((ops) => {
      if (cancelled || ops.length === 0) return;
      if (didReplayOfflineOpsRef.current) return;
      if (store.hydrated) {
        didReplayOfflineOpsRef.current = true;
        const restored = store.restorePendingOps(ops);
        for (const pending of restored) {
          syncClientRef.current?.sendOp(pending.clientOpId, pending.op, pending.collaborativeGuard);
        }
      } else {
        restoredOfflineOpsRef.current = ops;
      }
    });
    return () => {
      cancelled = true;
    };
  }, [boardStorageKey, store, syncClientRef]);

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
        onWelcome: (welcome) => {
          const wasHydrated = store.hydrated;
          const isReset = Boolean(welcome.reset);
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
          if (isReset) {
            didReplayOfflineOpsRef.current = true;
            restoredOfflineOpsRef.current = null;
            if (boardStorageKeyRef.current) void clearPendingOps(boardStorageKeyRef.current);
          } else if (!didReplayOfflineOpsRef.current && restoredOfflineOpsRef.current && restoredOfflineOpsRef.current.length > 0) {
            didReplayOfflineOpsRef.current = true;
            const restoredOps = restoredOfflineOpsRef.current;
            restoredOfflineOpsRef.current = null;
            toResend = store.restorePendingOps(restoredOps, welcome.committedClientOpIds);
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
      },
    );
    syncClientRef.current = client;
    client.start();
    return () => {
      client.dispose();
      syncClientRef.current = null;
    };
  }, [store, controller, syncClientRef]);
}
