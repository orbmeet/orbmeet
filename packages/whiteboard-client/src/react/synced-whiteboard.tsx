import "./whiteboard-canvas.css";
import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from "react";
import { WHITEBOARD_CONFIG } from "@orbmeet/whiteboard-core/config";
import {
  pageElements,
  type BoardDocument,
  type BoardElement,
  type ElementId,
  type PageId,
  type PageRecord,
  type Rect,
} from "@orbmeet/whiteboard-core/document";
import { computePageStack } from "@orbmeet/whiteboard-core/page-geometry";
import { buildWhiteboardConnectUrl } from "@orbmeet/whiteboard-core/protocol";
import { decodeUnverifiedWhiteboardJwtPayload } from "@orbmeet/whiteboard-core/whiteboard-jwt";
import * as stylex from "@stylexjs/stylex";
import {
  activePageIndexForCamera,
  cameraForPage,
  clampCamera,
  computeFitZoom,
  followCameraTarget,
  visiblePageRange,
  zoomCameraAtPoint,
  type CameraState,
} from "../camera/camera.ts";
import {
  WHITEBOARD_PAGE_INDEX_BAND_PX,
  WHITEBOARD_PAGE_RAIL_BAND_PX,
} from "../camera/viewport-insets.ts";
import { pastePosition, type PasteTarget } from "../engine/clipboard.ts";
import { useBoardClipboard } from "./use-board-clipboard.ts";
import { compositePageToCanvas } from "../engine/capture.ts";
import {
  BoardController,
  type BoardPlugin,
  type PendingEditRequest,
} from "../engine/controller.ts";
import { selectionBounds } from "../engine/hit-test.ts";
import { BoardStore } from "../engine/store.ts";
import { useBoardImages } from "./use-board-images.ts";
import { useBoardViewport } from "./use-board-viewport.ts";
import {
  WhiteboardSyncClient,
  type WhiteboardConnectAttempt,
} from "../engine/sync-client.ts";
import {
  computeBoardCameraInsets,
  resolveWhiteboardChrome,
  type WhiteboardChromeConfig,
} from "./chrome.ts";
import { WhiteboardPageIndex, WhiteboardPageRail } from "./page-rail.tsx";
import { PageView, type PageSurfaceNodes } from "./page-view.tsx";
import { SelectionBar } from "./selection-bar.tsx";
import { WhiteboardToolbar } from "./toolbar.tsx";
import { ViewportControls } from "./viewport-controls.tsx";

const styles = stylex.create({
  stage: {
    position: "relative",
    width: "100%",
    height: "100%",
    overflow: "hidden",
    touchAction: "none",
  },
  canvasLayer: {
    position: "absolute",
    inset: 0,
    overflow: "hidden",
  },
  world: (transform: string) => ({
    position: "absolute",
    top: 0,
    left: 0,
    transformOrigin: "0 0",
    willChange: "transform",
    transform,
  }),
  overlayBanner: {
    position: "absolute",
    inset: 0,
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "rgba(232, 232, 236, 0.85)",
    color: "#334155",
    fontSize: 14,
    fontWeight: 500,
    zIndex: 40,
  },
  tray: {
    position: "absolute",
    bottom: 16,
    left: "50%",
    transform: "translateX(-50%)",
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    gap: 8,
    pointerEvents: "none",
    zIndex: 45,
  },
  pill: {
    pointerEvents: "auto",
    display: "inline-flex",
    alignItems: "center",
    gap: 8,
    paddingBlock: 6,
    paddingInline: 14,
    borderRadius: 999,
    backgroundColor: "rgba(15, 23, 42, 0.9)",
    color: "#ffffff",
    fontSize: 13,
    fontWeight: 500,
    boxShadow: "0 6px 20px rgba(15, 23, 42, 0.2)",
  },
  pillError: {
    backgroundColor: "#b91c1c",
  },
});

export interface WhiteboardUploadResult {
  src: string;
  width?: number;
  height?: number;
}

export interface WhiteboardFollowState {
  isPresenter: boolean;
  following: boolean;
  roam: boolean;
  pageNumber: number;
  pageCount: number;
}

export interface SyncedWhiteboardHandle {
  controller: BoardController;
  focusElements: (pageId: PageId, ids: readonly ElementId[]) => void;
  capturePagePng: (pageId: PageId) => Promise<string | null>;
  getDocument: () => BoardDocument;
  reconnect: (markTokenStale?: boolean) => void;
  clearPendingEditRequest: (principalKey: string) => void;
  presentCurrentPage: () => boolean;
}

const DEFAULT_WHITEBOARD_CHROME = resolveWhiteboardChrome({
  isPhone: false,
  isPhonePortrait: false,
});

export interface SyncedWhiteboardProps {
  ref?: Ref<SyncedWhiteboardHandle>;
  whiteboardId?: string;
  whiteboardUrl: string;
  token: string;
  getWebSocketUri?: (attempt: WhiteboardConnectAttempt) => Promise<string>;
  presents?: boolean;
  readOnlySurface?: boolean;
  chrome?: WhiteboardChromeConfig;
  plugins?: readonly BoardPlugin[];
  uploadImage?: (file: Blob, fileName?: string) => Promise<WhiteboardUploadResult>;
  onAddPage?: (afterPageNumber?: number) => Promise<{ pageId: PageId } | null>;
  onTriggerPdfImport?: () => void;
  onAskOrb?: (selected: readonly BoardElement[], controller: BoardController) => void;
  onStatusChange?: (status: "loading" | "ready" | "fatal") => void;
  onConnectionStatusChange?: (status: "online" | "offline") => void;
  onContentStateChange?: (hasContent: boolean) => void;
  onLocalPageEdited?: (pageIds: readonly PageId[]) => void;
  onPagePresented?: (pageId: PageId) => void;
  onFollowStateChange?: (state: WhiteboardFollowState | null) => void;
  onCanMutateChange?: (canMutate: boolean) => void;
  onPendingEditRequestsChange?: (requests: PendingEditRequest[]) => void;
  onToast?: (message: string, tone?: "info" | "success" | "error") => void;
  surfaceOverlay?: ReactNode;
}

interface TouchPoint {
  x: number;
  y: number;
}

interface PinchState {
  initialDist: number;
  initialMidX: number;
  initialMidY: number;
  initialCamera: CameraState;
}

export function SyncedWhiteboard({
  ref,
  whiteboardId,
  whiteboardUrl,
  token,
  getWebSocketUri,
  presents = false,
  readOnlySurface = false,
  chrome: chromeProp,
  plugins = [],
  uploadImage,
  onAddPage,
  onTriggerPdfImport,
  onAskOrb,
  onStatusChange,
  onConnectionStatusChange,
  onContentStateChange,
  onLocalPageEdited,
  onPagePresented,
  onFollowStateChange,
  onCanMutateChange,
  onPendingEditRequestsChange,
  onToast,
  surfaceOverlay,
}: SyncedWhiteboardProps) {
  const chrome = chromeProp ?? DEFAULT_WHITEBOARD_CHROME;
  const { rootRef, viewport, viewportRef } = useBoardViewport({ width: 1280, height: 800 });
  const resolveImage = useBoardImages(whiteboardId);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const surfaceMapRef = useRef<Map<string, PageSurfaceNodes>>(new Map());
  const [camera, setCamera] = useState<CameraState>({ panX: 40, panY: 56, zoom: 1 });
  const cameraRef = useRef<CameraState>(camera);
  useEffect(() => {
    cameraRef.current = camera;
  }, [camera]);

  const [hydrated, setHydrated] = useState(false);
  const [spacePanActive, setSpacePanActive] = useState(false);
  const [, setRenderTick] = useState(0);
  const bumpRender = useCallback(() => setRenderTick((n) => n + 1), []);

  const identity = useMemo(() => {
    const claims = decodeUnverifiedWhiteboardJwtPayload(token);
    return {
      userId: typeof claims?.sub === "string" ? claims.sub : "anon",
      userName: typeof claims?.name === "string" ? claims.name : "",
      isHost: Boolean((claims?.capabilities as { canManageWhiteboard?: boolean } | undefined)?.canManageWhiteboard),
    };
  }, [token]);

  const tokenRef = useRef(token);
  const whiteboardUrlRef = useRef(whiteboardUrl);
  const getUriPropRef = useRef(getWebSocketUri);
  const onLocalPageEditedRef = useRef(onLocalPageEdited);
  const onStatusChangeRef = useRef(onStatusChange);
  const onConnectionStatusChangeRef = useRef(onConnectionStatusChange);
  const syncClientRef = useRef<WhiteboardSyncClient | null>(null);
  const insetsRef = useRef(computeBoardCameraInsets(chrome, false));

  // Create store + controller once per board mount
  const [engine] = useState(() => {
    const nextStore = new BoardStore();
    const nextController = new BoardController(nextStore);
    return { store: nextStore, controller: nextController };
  });

  const { store, controller } = engine;

  useEffect(() => {
    tokenRef.current = token;
    whiteboardUrlRef.current = whiteboardUrl;
    getUriPropRef.current = getWebSocketUri;
    onLocalPageEditedRef.current = onLocalPageEdited;
    onStatusChangeRef.current = onStatusChange;
    onConnectionStatusChangeRef.current = onConnectionStatusChange;
    store.setLocalOpSink((clientOpId, op) => {
      syncClientRef.current?.sendOp(clientOpId, op);
    });
    store.setActorProvider(() => ({ userId: identity.userId, userName: identity.userName }));
    controller.setHostCallbacks({
      onAddPageRpc: onAddPage,
      onToast,
      sendEphemeral: (event) => syncClientRef.current?.sendEphemeral(event),
    });
  }, [
    store,
    controller,
    token,
    whiteboardUrl,
    getWebSocketUri,
    onLocalPageEdited,
    onStatusChange,
    onConnectionStatusChange,
    onAddPage,
    onToast,
    identity,
  ]);

  // Register host plugins cleanly
  useEffect(() => {
    const unsubs = plugins.map((plugin) => controller.registerPlugin(plugin));
    return () => {
      for (const unsub of unsubs) unsub();
    };
  }, [controller, plugins]);

  // Subscribe to store & controller changes
  useEffect(() => {
    const u1 = store.subscribe((doc, changedPageIds, isLocal) => {
      bumpRender();
      const hasContent = Object.keys(doc.elements).length > 0 || doc.pages.length > 1;
      onContentStateChange?.(hasContent);
      if (isLocal && changedPageIds.length > 0) {
        onLocalPageEditedRef.current?.(changedPageIds);
      }
    });
    const u2 = controller.subscribe(bumpRender);
    return () => {
      u1();
      u2();
    };
  }, [store, controller, bumpRender, onContentStateChange]);

  // Forward pending edit-access requests to meeting host
  const pendingEditRequests = controller.ui.pendingEditRequests;
  useEffect(() => {
    onPendingEditRequestsChange?.(pendingEditRequests);
  }, [pendingEditRequests, onPendingEditRequestsChange]);

  // Determine presenter state
  const navControllerId = controller.ui.roomState?.navigationControllerUserId ?? null;
  const isPresenter = presents && !readOnlySurface && (
    navControllerId !== null ? navControllerId === identity.userId : identity.isHost
  );
  const isPresenterRef = useRef(isPresenter);
  useEffect(() => {
    isPresenterRef.current = isPresenter;
  }, [isPresenter]);

  // Connect WebSocket sync client (NEVER depends on `viewport` or callback identity!)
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
          let toResend: ReadonlyArray<{ clientOpId: string; op: import("@orbmeet/whiteboard-core/ops").BoardOp }> = [];
          if (welcome.document) {
            toResend = store.hydrate(welcome.seq, welcome.document, {
              preservePending: wasHydrated && !isReset,
            });
          } else if (welcome.ops) {
            for (const entry of welcome.ops) {
              controller.reconcileCommittedOp(entry.op);
            }
            toResend = store.applyWelcomeDelta(welcome.seq, welcome.ops);
          }
          controller.clearAllRemoteEphemeral();
          controller.setCapabilities(
            readOnlySurface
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
          setHydrated(true);
          // Resend any still-unacknowledged local pending ops idempotently on the fresh socket
          for (const pending of toResend) {
            client.sendOp(pending.clientOpId, pending.op);
          }
        },
        onOp: (seq, actorId, op, clientOpId) => {
          controller.reconcileCommittedOp(op);
          store.applyRemoteOp(seq, actorId, op, clientOpId);
        },
        onNack: (clientOpId, _reason, message) => {
          store.handleNack(clientOpId);
          controller.showToast(message, "error");
        },
        onPeerLeft: (sessionId) => {
          controller.clearPeerEphemeral(sessionId);
        },
        onEphemeral: (msg) => {
          controller.applyRemoteEphemeral(
            msg.sessionId,
            msg.userId,
            msg.userName,
            msg.event,
            msg.principalKey,
          );
          // Smooth presenter follow on ephemeral cursor / viewportCenter updates
          const activePresenterId =
            controller.ui.roomState?.navigationControllerUserId
            ?? store.document.nav.presenterId
            ?? (
              (controller.ui.roomState?.connectedUsers ?? []).find((u) => u.canManage)?.userId ?? null
            );
          if (
            presents
            && !isPresenterRef.current
            && controller.ui.following
            && !store.document.nav.roam
            && msg.event.kind === "presence"
            && (activePresenterId !== null ? msg.userId === activePresenterId : msg.event.viewportCenter != null)
          ) {
            const presenceEvent = msg.event;
            const pIdx = store.document.pages.findIndex((p) => p.id === presenceEvent.pageId);
            if (pIdx >= 0) {
              if (presenceEvent.pageId !== controller.ui.activePageId) {
                controller.patchUi({ activePageId: presenceEvent.pageId });
              }
              const focus = presenceEvent.cursor ?? presenceEvent.viewportCenter ?? null;
              setCamera((curr) =>
                followCameraTarget(
                  curr,
                  pIdx,
                  focus,
                  viewportRef.current,
                  insetsRef.current,
                  store.document.pages,
                ),
              );
            }
          }
        },
        onPermissions: (caps) => {
          controller.setCapabilities(
            readOnlySurface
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
  }, [store, controller, readOnlySurface, presents, viewportRef]);

  const doc = store.document;
  const ui = controller.ui;
  const showPageRail = !readOnlySurface && chrome.showPageRailToggle && ui.pageRailOpen;
  const showPageIndex = !readOnlySurface && chrome.showPageRailToggle && !ui.pageRailOpen;
  // Base insets already include the slim left page index on regular boards;
  // expanding the full thumbnail rail only adds the delta beyond that index.
  const railExtraOffset = showPageRail ? Math.max(0, WHITEBOARD_PAGE_RAIL_BAND_PX - WHITEBOARD_PAGE_INDEX_BAND_PX) : 0;
  const insets = useMemo(() => {
    const base = computeBoardCameraInsets(chrome, !readOnlySurface && controller.canEdit);
    return { ...base, left: base.left + railExtraOffset };
  }, [chrome, readOnlySurface, controller.canEdit, railExtraOffset]);
  useEffect(() => {
    insetsRef.current = insets;
  }, [insets]);

  const stack = useMemo(() => computePageStack(doc.pages), [doc.pages]);
  const stackRef = useRef(stack);
  useEffect(() => {
    stackRef.current = stack;
  }, [stack]);

  const activePageIdx = Math.max(
    0,
    doc.pages.findIndex((p) => p.id === ui.activePageId),
  );

  // Initial camera placement on hydration + smooth re-fit/re-center on viewport or inset changes.
  // Deliberately does NOT depend on `doc.pages` or `doc.nav.pageId` so unrelated page edits
  // never snap scrolled users back to the top of their current page.
  const didInitialPlaceRef = useRef(false);
  const isFitZoomRef = useRef(true);
  useEffect(() => {
    if (!hydrated || viewport.width <= 0) return;
    const currentDoc = store.document;
    if (!didInitialPlaceRef.current) {
      didInitialPlaceRef.current = true;
      isFitZoomRef.current = true;
      const idx = Math.max(0, currentDoc.pages.findIndex((p) => p.id === currentDoc.nav.pageId));
      setCamera(cameraForPage(idx, viewport, insets, currentDoc.pages));
      return;
    }
    const idx = Math.max(0, currentDoc.pages.findIndex((p) => p.id === controller.ui.activePageId));
    if (isFitZoomRef.current) {
      setCamera(cameraForPage(idx, viewport, insets, currentDoc.pages));
    } else {
      setCamera((curr) => clampCamera(curr, viewport, insets, currentDoc.pages));
    }
  }, [hydrated, viewport, insets, store, controller]);

  // Keep camera inside the page stack when pages are deleted (e.g. deleting the last visible page).
  const prevPageCountRef = useRef(doc.pages.length);
  useEffect(() => {
    const prevCount = prevPageCountRef.current;
    prevPageCountRef.current = doc.pages.length;
    if (!hydrated || viewport.width <= 0 || doc.pages.length >= prevCount) return;
    const idx = Math.max(0, doc.pages.findIndex((p) => p.id === controller.ui.activePageId));
    setCamera((curr) =>
      isFitZoomRef.current
        ? cameraForPage(idx, viewport, insets, doc.pages)
        : clampCamera(curr, viewport, insets, doc.pages),
    );
  }, [hydrated, doc.pages, viewport, insets, controller]);

  // Follow presenter page changes when `following && !roam` (including immediately on re-enabling follow).
  const lastNavKeyRef = useRef(`${doc.nav.pageId}:${doc.nav.roam}:${ui.following}`);
  useEffect(() => {
    const navKey = `${doc.nav.pageId}:${doc.nav.roam}:${ui.following}`;
    if (navKey === lastNavKeyRef.current) return;
    lastNavKeyRef.current = navKey;
    if (!presents || isPresenter || !ui.following || doc.nav.roam) return;
    const idx = doc.pages.findIndex((p) => p.id === doc.nav.pageId);
    if (idx >= 0) {
      controller.patchUi({ activePageId: doc.nav.pageId });
      setCamera((curr) =>
        cameraForPage(idx, viewport, insets, doc.pages, isFitZoomRef.current ? undefined : curr.zoom),
      );
    }
  }, [presents, isPresenter, ui.following, doc.nav.roam, doc.nav.pageId, doc.pages, viewport, insets, controller]);

  // Emit presenter `viewportCenter` smoothly (throttled) when presenter pans/zooms
  const lastPresenterBroadcastRef = useRef(0);
  useEffect(() => {
    if (!presents || !isPresenter || !hydrated) return;
    const now = performance.now();
    if (now - lastPresenterBroadcastRef.current < 120) return;
    lastPresenterBroadcastRef.current = now;
    const entry = stack[activePageIdx];
    if (!entry) return;
    const centerScreenX = insets.left + (viewport.width - insets.left - insets.right) / 2;
    const centerScreenY = insets.top + (viewport.height - insets.top - insets.bottom) / 2;
    const vx = (centerScreenX - camera.panX) / camera.zoom - entry.x;
    const vy = (centerScreenY - camera.panY) / camera.zoom - entry.y;
    syncClientRef.current?.sendEphemeral({
      kind: "presence",
      pageId: entry.id,
      cursor: null,
      viewportCenter: { x: vx, y: vy },
      active: true,
    });
  }, [presents, isPresenter, hydrated, camera, activePageIdx, stack, insets, viewport]);

  // Emit follow state to meeting host
  useEffect(() => {
    if (!presents) {
      onFollowStateChange?.(null);
      return;
    }
    onFollowStateChange?.({
      isPresenter,
      following: ui.following,
      roam: doc.nav.roam,
      pageNumber: activePageIdx + 1,
      pageCount: doc.pages.length,
    });
  }, [presents, isPresenter, ui.following, doc.nav.roam, activePageIdx, doc.pages.length, onFollowStateChange]);

  const canMutate = controller.canMutate;
  useEffect(() => {
    onCanMutateChange?.(canMutate);
  }, [canMutate, onCanMutateChange]);

  const navigateToPageIndex = useCallback(
    (index: number) => {
      // Read live `store.document.pages` so synchronous post-dispatch navigation (addPage/duplicatePage) always sees new pages
      const pages = store.document.pages;
      const clamped = Math.max(0, Math.min(index, pages.length - 1));
      const target = pages[clamped];
      if (!target) return;
      const pageChanged = target.id !== controller.ui.activePageId;
      controller.patchUi({
        activePageId: target.id,
        ...(pageChanged ? { selectedIds: new Set(), editingElementId: null } : {}),
      });
      setCamera((curr) => cameraForPage(clamped, viewportRef.current, insetsRef.current, pages, curr.zoom));
      if (presents && isPresenterRef.current) {
        controller.dispatchOp(
          { op: "nav.set", pageId: target.id, presenterId: identity.userId },
          { recordHistory: false },
        );
        onPagePresented?.(target.id);
      } else if (presents) {
        controller.patchUi({ following: false });
      }
    },
    [store, controller, presents, identity.userId, onPagePresented, viewportRef],
  );

  useEffect(() => {
    controller.setCanvasHooks({
      navigateToPage: (pageId) => {
        const idx = store.document.pages.findIndex((p) => p.id === pageId);
        if (idx >= 0) navigateToPageIndex(idx);
      },
      focusElements: (pageId, ids) => {
        const idx = store.document.pages.findIndex((p) => p.id === pageId);
        if (idx >= 0) navigateToPageIndex(idx);
        controller.select(ids);
      },
      capturePagePng: async (pageId) => {
        const page = store.document.pages.find((p) => p.id === pageId);
        if (!page) return null;
        const nodes = surfaceMapRef.current.get(pageId);
        const canvas = await compositePageToCanvas({
          doc: store.document,
          page,
          resolveImage,
          staticCanvas: nodes?.canvas ?? null,
          domOverlay: nodes?.domOverlay ?? null,
          scale: 1.25,
        });
        return canvas.toDataURL("image/jpeg", 0.86);
      },
    });
  }, [controller, store, doc.pages, navigateToPageIndex, resolveImage]);

  useImperativeHandle(
    ref,
    () => ({
      controller,
      focusElements: (pageId, ids) => controller.focusElements(pageId, ids),
      capturePagePng: (pageId) => controller.capturePagePng(pageId),
      getDocument: () => store.document,
      reconnect: (markTokenStale) => syncClientRef.current?.reconnectNow(markTokenStale),
      clearPendingEditRequest: (principalKey) => controller.clearPendingEditRequest(principalKey),
      presentCurrentPage: () => {
        if (!isPresenterRef.current) return false;
        const pageId = controller.ui.activePageId;
        if (!pageId || !store.document.pages.some((p) => p.id === pageId)) return false;
        const ok = controller.dispatchOp(
          { op: "nav.set", pageId, presenterId: identity.userId, roam: false },
          { recordHistory: false },
        );
        if (!ok) return false;
        const entry = stackRef.current.find((s) => s.id === pageId);
        if (entry) {
          syncClientRef.current?.sendEphemeral({
            kind: "presence",
            pageId,
            cursor: null,
            viewportCenter: { x: entry.width / 2, y: entry.height / 2 },
            active: true,
          });
        }
        return true;
      },
    }),
    [controller, store, identity.userId],
  );

  // Non-passive native wheel listener (eliminates passive-listener preventDefault warnings)
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = rootRef.current?.getBoundingClientRect();
      const vp = viewportRef.current;
      const curInsets = insetsRef.current;
      const pages = store.document.pages;
      const anchorX = rect ? e.clientX - rect.left : vp.width / 2;
      const anchorY = rect ? e.clientY - rect.top : vp.height / 2;
      if (presents && !isPresenterRef.current && controller.ui.following) {
        controller.patchUi({ following: false });
      }
      if (e.ctrlKey || e.metaKey) {
        isFitZoomRef.current = false;
        const factor = Math.exp(-e.deltaY * 0.0045);
        setCamera((curr) =>
          zoomCameraAtPoint(curr, curr.zoom * factor, anchorX, anchorY, vp, curInsets, pages),
        );
      } else {
        const next = clampCamera(
          { panX: cameraRef.current.panX - e.deltaX, panY: cameraRef.current.panY - e.deltaY, zoom: cameraRef.current.zoom },
          vp,
          curInsets,
          pages,
        );
        cameraRef.current = next;
        setCamera(next);
        const pIdx = activePageIndexForCamera(next, vp, curInsets, stackRef.current);
        if (pIdx >= 0 && pages[pIdx] && pages[pIdx].id !== controller.ui.activePageId) {
          controller.patchUi({ activePageId: pages[pIdx].id });
        }
      }
    };
    stage.addEventListener("wheel", onWheel, { passive: false });
    return () => stage.removeEventListener("wheel", onWheel);
  }, [store, controller, presents, rootRef, viewportRef]);

  // Multi-touch pinch-to-zoom & pan + Hand/Middle-click/Space pan on the stage
  const panDragRef = useRef<{ pointerId: number; startX: number; startY: number; origPanX: number; origPanY: number } | null>(null);
  const touchPointersRef = useRef<Map<number, TouchPoint>>(new Map());
  const inkPenIdRef = useRef<number | null>(null);
  const pinchRef = useRef<PinchState | null>(null);
  const isMultiTouchActive = useCallback(() => touchPointersRef.current.size >= 2, []);

  // Clean up touch/pen pointer tracking even if a non-captured finger lifts over
  // the toolbar or outside the whiteboard container.
  useEffect(() => {
    const releasePointer = (e: PointerEvent) => {
      if (inkPenIdRef.current === e.pointerId) inkPenIdRef.current = null;
      if (e.pointerType === "touch" && touchPointersRef.current.delete(e.pointerId)) {
        if (touchPointersRef.current.size < 2) {
          pinchRef.current = null;
        }
      }
      if (panDragRef.current && panDragRef.current.pointerId === e.pointerId) {
        panDragRef.current = null;
      }
    };
    window.addEventListener("pointerup", releasePointer);
    window.addEventListener("pointercancel", releasePointer);
    return () => {
      window.removeEventListener("pointerup", releasePointer);
      window.removeEventListener("pointercancel", releasePointer);
    };
  }, []);

  const handleStagePointerDownCapture = (e: React.PointerEvent<HTMLDivElement>) => {
    // A hardware pen owns the page until lift. Keep palm contacts out of
    // pinch tracking, even on long strokes that outlast the pen grace period.
    if (
      e.pointerType === "pen"
      && e.button !== 1
      && e.target instanceof HTMLCanvasElement
      && e.target.hasAttribute("data-wb-ink")
    ) {
      inkPenIdRef.current = e.pointerId;
      touchPointersRef.current.clear();
      pinchRef.current = null;
    }
    if (e.pointerType === "touch") {
      if (inkPenIdRef.current !== null) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      const rect = rootRef.current?.getBoundingClientRect();
      const x = rect ? e.clientX - rect.left : e.clientX;
      const y = rect ? e.clientY - rect.top : e.clientY;
      touchPointersRef.current.set(e.pointerId, { x, y });
      if (touchPointersRef.current.size === 2) {
        panDragRef.current = null;
        const [a, b] = [...touchPointersRef.current.values()];
        pinchRef.current = {
          initialDist: Math.max(10, Math.hypot(b.x - a.x, b.y - a.y)),
          initialMidX: (a.x + b.x) / 2,
          initialMidY: (a.y + b.y) / 2,
          initialCamera: { ...cameraRef.current },
        };
        if (presents && !isPresenter && ui.following) {
          controller.patchUi({ following: false });
        }
      }
    }
  };

  const handleStagePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (touchPointersRef.current.size >= 2) return;
    if (e.target instanceof Element && e.target.closest("[data-wb-hud]")) return;
    if (e.button === 1 || ui.tool === "hand" || spacePanActive || readOnlySurface) {
      e.currentTarget.setPointerCapture(e.pointerId);
      panDragRef.current = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        origPanX: cameraRef.current.panX,
        origPanY: cameraRef.current.panY,
      };
      if (presents && !isPresenter && ui.following) {
        controller.patchUi({ following: false });
      }
    }
  };

  const handleStagePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    // Track the first finger in capture, before the canvas consumes ink moves.
    // A second finger must start the pinch at the current distance.
    if (e.pointerType === "touch" && touchPointersRef.current.has(e.pointerId)) {
      const rect = rootRef.current?.getBoundingClientRect();
      const x = rect ? e.clientX - rect.left : e.clientX;
      const y = rect ? e.clientY - rect.top : e.clientY;
      touchPointersRef.current.set(e.pointerId, { x, y });

      if (touchPointersRef.current.size >= 2 && pinchRef.current) {
        isFitZoomRef.current = false;
        const [a, b] = [...touchPointersRef.current.values()];
        const dist = Math.max(10, Math.hypot(b.x - a.x, b.y - a.y));
        const midX = (a.x + b.x) / 2;
        const midY = (a.y + b.y) / 2;
        const p = pinchRef.current;
        const ratio = dist / p.initialDist;
        const nextZoom = Math.max(
          WHITEBOARD_CONFIG.MIN_ZOOM,
          Math.min(WHITEBOARD_CONFIG.MAX_ZOOM, p.initialCamera.zoom * ratio),
        );
        const stackX = (p.initialMidX - p.initialCamera.panX) / p.initialCamera.zoom;
        const stackY = (p.initialMidY - p.initialCamera.panY) / p.initialCamera.zoom;
        const panX = midX - stackX * nextZoom;
        const panY = midY - stackY * nextZoom;
        const next = clampCamera({ panX, panY, zoom: nextZoom }, viewport, insets, doc.pages);
        setCamera(next);
        const pIdx = activePageIndexForCamera(next, viewport, insets, stack);
        if (pIdx >= 0 && doc.pages[pIdx] && doc.pages[pIdx].id !== ui.activePageId) {
          controller.patchUi({ activePageId: doc.pages[pIdx].id });
        }
        return;
      }
    }

    const drag = panDragRef.current;
    if (!drag || e.pointerId !== drag.pointerId) return;
    const next = clampCamera(
      {
        panX: drag.origPanX + (e.clientX - drag.startX),
        panY: drag.origPanY + (e.clientY - drag.startY),
        zoom: cameraRef.current.zoom,
      },
      viewport,
      insets,
      doc.pages,
    );
    setCamera(next);
    const pIdx = activePageIndexForCamera(next, viewport, insets, stack);
    if (pIdx >= 0 && doc.pages[pIdx] && doc.pages[pIdx].id !== ui.activePageId) {
      controller.patchUi({ activePageId: doc.pages[pIdx].id });
    }
  };

  const handleStagePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (inkPenIdRef.current === e.pointerId) inkPenIdRef.current = null;
    if (e.pointerType === "touch") {
      touchPointersRef.current.delete(e.pointerId);
      if (touchPointersRef.current.size < 2) {
        pinchRef.current = null;
      }
    }
    if (panDragRef.current && panDragRef.current.pointerId === e.pointerId) {
      panDragRef.current = null;
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    }
  };

  // Image file insertion helper
  const insertUploadedImage = useCallback(
    async (file: Blob, fileName?: string, targetPageId = controller.ui.activePageId, target?: PasteTarget) => {
      if (!uploadImage || !controller.canMutate) return;
      const taskId = `img_upload_${Date.now()}`;
      controller.setProgressTask({ id: taskId, label: "Uploading image…" }, taskId);
      try {
        const uploaded = await uploadImage(file, fileName);
        const page = store.document.pages.find((p) => p.id === targetPageId);
        if (!page || !controller.canMutate || !rootRef.current) return;
        const natW = uploaded.width ?? 600;
        const natH = uploaded.height ?? 450;
        const scale = Math.min(1, (page.width * 0.7) / natW, (page.height * 0.7) / natH);
        const w = Math.max(40, Math.round(natW * scale));
        const h = Math.max(40, Math.round(natH * scale));
        const assetId = `asset_${crypto.randomUUID().slice(0, 12)}`;
        const elementId = `img_${crypto.randomUUID().slice(0, 12)}`;
        const inserted = controller.insertElements(
          [
            {
              id: elementId,
              type: "image",
              pageId: page.id,
              zIndex: controller.topZIndex(page.id),
              ...pastePosition(page, target ?? { pageId: page.id, x: page.width / 2, y: page.height / 2 }, w, h),
              w,
              h,
              rotation: 0,
              locked: false,
              assetId,
              opacity: 1,
              isPageBackground: false,
            },
          ],
          [
            {
              id: assetId,
              src: uploaded.src,
              mimeType: file.type || "image/png",
              width: natW,
              height: natH,
              ...(fileName ? { name: fileName } : {}),
            },
          ],
        );
        if (!inserted) throw new Error("Couldn’t insert image");
        controller.select([elementId]);
        if (target) controller.patchUi({ tool: "select" });
      } catch (error) {
        controller.showToast(
          error instanceof Error ? error.message : "Image upload failed",
          "error",
        );
      } finally {
        controller.setProgressTask(null, taskId);
      }
    },
    [uploadImage, controller, store, rootRef],
  );

  // Center pasted content in the visible part of the active page, excluding the tools.
  const getPasteTarget = useCallback((): PasteTarget => {
    const { panX, panY, zoom } = cameraRef.current;
    const { width, height } = viewportRef.current;
    const { left, top, right, bottom } = insetsRef.current;
    const page = stackRef.current.find(p => p.id === controller.ui.activePageId) ?? stackRef.current[0];
    const center = (start: number, end: number, size: number) => {
      const from = Math.max(0, start);
      const to = Math.min(size, end);
      return from < to ? (from + to) / 2 : size / 2;
    };
    return {
      pageId: page.id,
      x: center((left - panX) / zoom - page.x, (width - right - panX) / zoom - page.x, page.width),
      y: center((top - panY) / zoom - page.y, (height - bottom - panY) / zoom - page.y, page.height),
    };
  }, [controller, viewportRef]);

  const pasteImage = useCallback(async (blob: Blob, target: PasteTarget) => {
    if (!uploadImage) {
      controller.showToast("Image uploads are unavailable on this board.", "error");
      return;
    }
    await insertUploadedImage(blob, `pasted-image.${blob.type.split("/")[1]}`, target.pageId, target);
  }, [controller, insertUploadedImage, uploadImage]);

  const clipboard = useBoardClipboard({
    controller, rootRef, resolveImage, readOnly: readOnlySurface,
    getTarget: getPasteTarget, insertImage: pasteImage,
  });

  // Keyboard shortcuts + Space-to-pan
  useEffect(() => {
    if (readOnlySurface) return;
    const isBoardActive = () => {
      const root = rootRef.current;
      return Boolean(root && !root.closest('[inert], [hidden], [aria-hidden="true"]'));
    };
    const isInteractiveTarget = (target: EventTarget | null) => {
      if (!(target instanceof Element)) return false;
      if (target === document.body || target === document.documentElement) return false;
      if (!rootRef.current?.contains(target)) return true;
      return Boolean(
        target.closest('input, textarea, select, button, a[href], [contenteditable], [role="textbox"]'),
      );
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || !isBoardActive() || controller.ui.editingElementId || isInteractiveTarget(e.target)) {
        return;
      }

      if (e.code === "Space" && !e.repeat) {
        e.preventDefault();
        setSpacePanActive(true);
        return;
      }

      if (e.key === "Escape") {
        controller.clearSelection();
        return;
      }

      const mod = e.metaKey || e.ctrlKey;
      const k = e.key.toLowerCase();

      if (mod && k === "z" && controller.canMutate) {
        e.preventDefault();
        if (e.shiftKey) store.redo();
        else store.undo();
        return;
      }
      if (mod && k === "y" && controller.canMutate) {
        e.preventDefault();
        store.redo();
        return;
      }
      if (mod && k === "d" && controller.ui.selectedIds.size > 0) {
        e.preventDefault();
        controller.duplicateSelected();
        return;
      }
      if (mod && k === "a" && controller.canMutate) {
        e.preventDefault();
        const unlocked = pageElements(store.document, controller.ui.activePageId)
          .filter((el) => !el.locked)
          .map((el) => el.id);
        controller.select(unlocked);
        return;
      }
      if ((e.key === "Delete" || e.key === "Backspace") && controller.ui.selectedIds.size > 0) {
        e.preventDefault();
        controller.deleteSelected();
        return;
      }

      // Arrow key nudging
      if (controller.ui.selectedIds.size > 0 && controller.canMutate) {
        const step = e.shiftKey ? 10 : 2;
        if (e.key === "ArrowLeft") { e.preventDefault(); controller.nudgeSelected(-step, 0); return; }
        if (e.key === "ArrowRight") { e.preventDefault(); controller.nudgeSelected(step, 0); return; }
        if (e.key === "ArrowUp") { e.preventDefault(); controller.nudgeSelected(0, -step); return; }
        if (e.key === "ArrowDown") { e.preventDefault(); controller.nudgeSelected(0, step); return; }
      }

      if (!mod && !e.altKey) {
        if (k === "v" && controller.canMutate) {
          controller.patchUi({ tool: "select" });
          return;
        }
        if (k === "h") {
          controller.patchUi({ tool: "hand" });
          return;
        }
        if (controller.canMutate) {
          if (k === "p") controller.patchUi({ tool: "pen" });
          else if (k === "e") controller.patchUi({ tool: "eraser" });
          else if (k === "l") controller.patchUi({ tool: "laser" });
          else if (k === "t") controller.patchUi({ tool: "text" });
          else if (k === "s") controller.patchUi({ tool: "shape" });
        }
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === "Space") setSpacePanActive(false);
    };
    const onBlur = () => {
      setSpacePanActive(false);
    };

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
    };
  }, [readOnlySurface, store, controller, rootRef]);

  // Composite Snip tool handler (includes Canvas2D ink/shapes AND KaTeX text/tables!)
  const handleSnipCapture = useCallback(
    (page: PageRecord, rect: Rect, nodes: PageSurfaceNodes) => {
      if (!uploadImage) return;
      void (async () => {
        const out = await compositePageToCanvas({
          doc: store.document,
          page,
          resolveImage,
          staticCanvas: nodes.canvas,
          domOverlay: nodes.domOverlay,
          cropRect: rect,
          scale: 2,
        });
        out.toBlob((blob) => {
          if (blob) void insertUploadedImage(blob, "snip.png", page.id);
        }, "image/png");
      })();
    },
    [uploadImage, store, resolveImage, insertUploadedImage],
  );

  // Visible virtualized page range (±1 page buffer)
  const visibleRange = useMemo(
    () => visiblePageRange(camera, viewport, stack, 1),
    [camera, viewport, stack],
  );

  const fitZoom = computeFitZoom(viewport, insets, doc.pages[activePageIdx]?.width);
  const zoomPercent = Math.round((camera.zoom / Math.max(0.01, fitZoom)) * 100);

  // Compute screen position of unified selection bar
  const selectedElements = controller.getSelectedElements();
  const selectionBarPos = useMemo(() => {
    if (selectedElements.length === 0 || ui.editingElementId) return null;
    const pageId = selectedElements[0].pageId;
    const pageEntry = stack.find((s) => s.id === pageId);
    const bounds = selectionBounds(selectedElements.filter((e) => e.pageId === pageId), doc);
    if (!pageEntry || !bounds) return null;
    return {
      x: (pageEntry.x + bounds.x + bounds.w / 2) * camera.zoom + camera.panX,
      y: (pageEntry.y + bounds.y) * camera.zoom + camera.panY,
    };
  }, [selectedElements, ui.editingElementId, stack, camera, doc]);

  const registerSurface = useCallback((pageId: string, nodes: PageSurfaceNodes | null) => {
    if (nodes) surfaceMapRef.current.set(pageId, nodes);
    else surfaceMapRef.current.delete(pageId);
  }, []);

  const stepZoom = (dir: 1 | -1) => {
    isFitZoomRef.current = false;
    const steps = WHITEBOARD_CONFIG.ZOOM_STEPS;
    const currentRatio = camera.zoom / fitZoom;
    const targetRatio = dir > 0
      ? (steps.find((s) => s > currentRatio + 0.02) ?? steps[steps.length - 1])
      : ([...steps].reverse().find((s) => s < currentRatio - 0.02) ?? steps[0]);
    setCamera((curr) =>
      zoomCameraAtPoint(
        curr,
        fitZoom * targetRatio,
        viewport.width / 2,
        viewport.height / 2,
        viewport,
        insets,
        doc.pages,
      ),
    );
  };

  return (
    <div ref={rootRef} className="om-wb-root" data-orbmeet-whiteboard-canvas>
      <div {...stylex.props(styles.stage)}>
        <div
          ref={stageRef}
          {...stylex.props(styles.canvasLayer)}
          onPointerDownCapture={handleStagePointerDownCapture}
          onPointerDown={handleStagePointerDown}
          onPointerMoveCapture={handleStagePointerMove}
          onPointerUp={handleStagePointerUp}
          onPointerCancel={handleStagePointerUp}
          onLostPointerCapture={(e) => {
            if (inkPenIdRef.current === e.pointerId) inkPenIdRef.current = null;
          }}
        >
          <div
            {...stylex.props(
              styles.world(`translate3d(${camera.panX}px, ${camera.panY}px, 0) scale(${camera.zoom})`),
            )}
          >
            {stack.slice(visibleRange.start, visibleRange.end + 1).map((entry) => {
              const page = doc.pages[entry.index];
              if (!page) return null;
              return (
                <PageView
                  key={page.id}
                  doc={doc}
                  page={page}
                  stackX={entry.x}
                  stackY={entry.y}
                  zoom={camera.zoom}
                  controller={controller}
                  resolveImage={resolveImage}
                  onEphemeral={(ev) => syncClientRef.current?.sendEphemeral(ev)}
                  onSnipCapture={handleSnipCapture}
                  registerSurface={registerSurface}
                  isMultiTouchActive={isMultiTouchActive}
                  spacePanActive={spacePanActive}
                  readOnly={readOnlySurface}
                />
              );
            })}
          </div>
        </div>

        {showPageRail && (
          <WhiteboardPageRail
            doc={doc}
            pages={doc.pages}
            activePageId={ui.activePageId}
            controller={controller}
            resolveImage={resolveImage}
            canEdit={controller.canMutate}
          />
        )}

        {showPageIndex && (
          <WhiteboardPageIndex
            pages={doc.pages}
            activeIndex={activePageIdx}
            canEdit={controller.canMutate}
            onSelectPage={(idx) => navigateToPageIndex(idx)}
            onOpenThumbnails={() => controller.patchUi({ pageRailOpen: true })}
            onAddPage={() => void controller.addPage(activePageIdx + 1)}
          />
        )}

        {!readOnlySurface && (
          <>
            {chrome.variant !== "regular" && (
              <WhiteboardToolbar
                controller={controller}
                chrome={chrome}
                onPaste={() => void clipboard.paste()}
                onTriggerImageUpload={uploadImage ? () => fileInputRef.current?.click() : undefined}
                onTriggerPdfImport={onTriggerPdfImport}
              />
            )}

            <ViewportControls
              controller={controller}
              pageIndex={activePageIdx}
              pageCount={doc.pages.length}
              zoomPercent={zoomPercent}
              presents={presents}
              isPresenter={isPresenter}
              roam={doc.nav.roam}
              following={ui.following}
              showPageRailToggle={chrome.showPageRailToggle}
              compact={chrome.variant !== "regular"}
              centerSlot={
                chrome.variant === "regular" ? (
                  <WhiteboardToolbar
                    controller={controller}
                    chrome={chrome}
                    embedded
                    onPaste={() => void clipboard.paste()}
                    onTriggerImageUpload={uploadImage ? () => fileInputRef.current?.click() : undefined}
                    onTriggerPdfImport={onTriggerPdfImport}
                  />
                ) : undefined
              }
              onPrevPage={() => navigateToPageIndex(activePageIdx - 1)}
              onNextPage={() => navigateToPageIndex(activePageIdx + 1)}
              onAddPage={() => void controller.addPage(activePageIdx + 1)}
              onZoomIn={() => stepZoom(1)}
              onZoomOut={() => stepZoom(-1)}
              onZoomReset={() => {
                isFitZoomRef.current = true;
                setCamera(cameraForPage(activePageIdx, viewport, insets, doc.pages));
              }}
              onToggleRoam={() => {
                controller.dispatchOp(
                  { op: "nav.set", roam: !doc.nav.roam, presenterId: identity.userId },
                  { recordHistory: false },
                );
              }}
              onRejoinFollow={() => {
                controller.patchUi({ following: true });
                const idx = doc.pages.findIndex((p) => p.id === doc.nav.pageId);
                if (idx >= 0) {
                  controller.patchUi({ activePageId: doc.nav.pageId });
                  setCamera((curr) => cameraForPage(idx, viewport, insets, doc.pages, curr.zoom));
                }
              }}
            />

            {selectionBarPos && (
              <SelectionBar
                selected={selectedElements}
                onCopy={() => void clipboard.copy()}
                onCut={() => void clipboard.copy(true)}
                screenX={selectionBarPos.x}
                screenY={selectionBarPos.y}
                controller={controller}
                canEdit={controller.canMutate}
                onAskOrb={onAskOrb ? (sel) => onAskOrb(sel, controller) : undefined}
              />
            )}
          </>
        )}

        {/* Hidden file picker for image uploads */}
        <input
          ref={fileInputRef}
          type="file"
          accept="image/png,image/jpeg,image/webp,image/gif"
          style={{ display: "none" }}
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (file) void insertUploadedImage(file, file.name);
          }}
        />

        {/* Plugin overlays (e.g. Mathatic modal, MathInk preview) */}
        {controller.getPlugins().map((plugin) =>
          plugin.overlaySlot ? <div key={plugin.id}>{plugin.overlaySlot(controller)}</div> : null,
        )}

        {surfaceOverlay}

        {/* Shared progress & toast tray */}
        {(ui.progressTasks.length > 0 || ui.toasts.length > 0) && (
          <div {...stylex.props(styles.tray)}>
            {ui.progressTasks.map((task) => (
              <div key={task.id} {...stylex.props(styles.pill)}>
                <span>{task.label}</span>
              </div>
            ))}
            {ui.toasts.map((toast) => (
              <div
                key={toast.id}
                {...stylex.props(styles.pill, toast.tone === "error" && styles.pillError)}
              >
                <span>{toast.message}</span>
              </div>
            ))}
          </div>
        )}

        {!hydrated && ui.syncStatus !== "fatal" && (
          <div {...stylex.props(styles.overlayBanner)}>Opening whiteboard…</div>
        )}
        {ui.syncStatus === "fatal" && (
          <div {...stylex.props(styles.overlayBanner)}>
            Whiteboard unavailable ({ui.fatalReason ?? "disconnected"})
          </div>
        )}
      </div>
    </div>
  );
}
