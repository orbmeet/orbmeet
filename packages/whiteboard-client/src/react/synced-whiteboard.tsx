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
  isFocusInsideSafeZone,
  visiblePageRange,
  zoomCameraAtPoint,
  type CameraState,
} from "../camera/camera.ts";
import {
  WHITEBOARD_PAGE_INDEX_BAND_PX,
  WHITEBOARD_PAGE_RAIL_BAND_PX,
} from "../camera/viewport-insets.ts";
import {
  isImageFile,
  isPdfFile,
  pastedImageFilename,
  pastePosition,
  type PasteTarget,
} from "../engine/clipboard.ts";
import { useBoardClipboard } from "./use-board-clipboard.ts";
import { compositePageToCanvas } from "../engine/capture.ts";
import {
  BoardController,
  type BoardPlugin,
} from "../engine/controller.ts";
import { selectionBounds } from "../engine/hit-test.ts";
import { BoardStore } from "../engine/store.ts";
import { useBoardImageCache } from "./use-board-images.ts";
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
  dropOverlay: {
    position: "absolute",
    inset: 14,
    borderRadius: 16,
    borderWidth: 2,
    borderStyle: "dashed",
    borderColor: "#5838ee",
    backgroundColor: "rgba(88, 56, 238, 0.08)",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    color: "#4527d4",
    fontSize: 15,
    fontWeight: 600,
    pointerEvents: "none",
    zIndex: 42,
  },
});

export interface WhiteboardUploadResult {
  src: string;
  width?: number;
  height?: number;
  mimeType?: string;
  blob?: Blob;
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
  onImportPdfFile?: (file: File) => void;
  onTriggerPdfImport?: () => void;
  onAskOrb?: (selected: readonly BoardElement[], controller: BoardController) => void;
  onStatusChange?: (status: "loading" | "ready" | "fatal") => void;
  onConnectionStatusChange?: (status: "online" | "offline") => void;
  onContentStateChange?: (hasContent: boolean) => void;
  onFollowStateChange?: (state: WhiteboardFollowState | null) => void;
  onCanMutateChange?: (canMutate: boolean) => void;
  editRequest?: { pending: boolean; onToggle: (active: boolean) => void };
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
  onImportPdfFile,
  onTriggerPdfImport,
  onAskOrb,
  onStatusChange,
  onConnectionStatusChange,
  onContentStateChange,
  onFollowStateChange,
  onCanMutateChange,
  editRequest,
  onToast,
  surfaceOverlay,
}: SyncedWhiteboardProps) {
  const chrome = chromeProp ?? DEFAULT_WHITEBOARD_CHROME;
  const { rootRef, viewport, viewportRef } = useBoardViewport({ width: 1280, height: 800 });
  const { resolveImage, seedImage } = useBoardImageCache(whiteboardId);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const pdfInputRef = useRef<HTMLInputElement | null>(null);
  const [dragDropActive, setDragDropActive] = useState(false);
  const surfaceMapRef = useRef<Map<string, PageSurfaceNodes>>(new Map());
  const [camera, setCamera] = useState<CameraState>({ panX: 40, panY: 56, zoom: 1 });
  const cameraRef = useRef<CameraState>(camera);
  const cameraTargetRef = useRef<CameraState>(camera);
  const cameraAnimRafRef = useRef<number | null>(null);
  const isFitZoomRef = useRef(true);
  const activePresenterSessionRef = useRef<{ sessionId: string; lastSeenAt: number } | null>(null);
  const lastPresenterSpotRef = useRef<{ pageId: PageId; focus: { x: number; y: number } } | null>(null);
  const hasPeekedAwayRef = useRef(false);
  const lastPresenterEmitAtRef = useRef(0);
  const lastPresenterActivityAtRef = useRef(0);
  const presenterEmitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingPresenterViewRef = useRef<{ pageId: PageId; focus: { x: number; y: number } } | null>(null);
  const presenterNavSyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const cancelCameraAnimation = useCallback(() => {
    if (cameraAnimRafRef.current !== null) {
      cancelAnimationFrame(cameraAnimRafRef.current);
      cameraAnimRafRef.current = null;
    }
  }, []);

  const setCameraImmediate = useCallback(
    (next: CameraState | ((curr: CameraState) => CameraState)) => {
      cancelCameraAnimation();
      setCamera((curr) => {
        const resolved = typeof next === "function" ? next(curr) : next;
        cameraRef.current = resolved;
        cameraTargetRef.current = resolved;
        return resolved;
      });
    },
    [cancelCameraAnimation],
  );

  const animateCameraTo = useCallback(
    (computeTarget: (from: CameraState) => CameraState) => {
      const target = computeTarget(cameraTargetRef.current);
      cameraTargetRef.current = target;
      const start = cameraRef.current;
      const dx = target.panX - start.panX;
      const dy = target.panY - start.panY;
      const dz = target.zoom - start.zoom;
      const reducedMotion = typeof window !== "undefined"
        && typeof window.matchMedia === "function"
        && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      if (
        reducedMotion
        || typeof requestAnimationFrame !== "function"
        || (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5 && Math.abs(dz) < 0.001)
      ) {
        cancelCameraAnimation();
        cameraRef.current = target;
        setCamera(target);
        return;
      }
      cancelCameraAnimation();
      const durationMs = 220;
      const startedAt = performance.now();
      const step = (now: number) => {
        const progress = Math.min(1, (now - startedAt) / durationMs);
        const eased = 1 - (1 - progress) ** 3;
        const next: CameraState = progress >= 1
          ? target
          : {
            panX: start.panX + dx * eased,
            panY: start.panY + dy * eased,
            zoom: start.zoom + dz * eased,
          };
        cameraRef.current = next;
        setCamera(next);
        if (progress < 1) {
          cameraAnimRafRef.current = requestAnimationFrame(step);
        } else {
          cameraAnimRafRef.current = null;
        }
      };
      cameraAnimRafRef.current = requestAnimationFrame(step);
    },
    [cancelCameraAnimation],
  );

  useEffect(() => {
    cameraRef.current = camera;
  }, [camera]);

  useEffect(() => () => {
    cancelCameraAnimation();
    if (presenterEmitTimerRef.current !== null) clearTimeout(presenterEmitTimerRef.current);
    if (presenterNavSyncTimerRef.current !== null) clearTimeout(presenterNavSyncTimerRef.current);
  }, [cancelCameraAnimation]);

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
    onStatusChangeRef.current = onStatusChange;
    onConnectionStatusChangeRef.current = onConnectionStatusChange;
    store.setLocalOpSink((clientOpId, op, collaborativeGuard) => {
      syncClientRef.current?.sendOp(clientOpId, op, collaborativeGuard);
    });
    store.setActorProvider(() => ({ userId: identity.userId, userName: identity.userName }));
    controller.setHostCallbacks({
      onAddPageRpc: onAddPage,
      onToast,
    });
  }, [
    store,
    controller,
    token,
    whiteboardUrl,
    getWebSocketUri,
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
    const u1 = store.subscribe((doc) => {
      bumpRender();
      const hasContent = Object.keys(doc.elements).length > 0 || doc.pages.length > 1;
      onContentStateChange?.(hasContent);
    });
    const u2 = controller.subscribe(bumpRender);
    return () => {
      u1();
      u2();
    };
  }, [store, controller, bumpRender, onContentStateChange]);

  // Determine presenter state
  const navControllerId = controller.ui.roomState?.navigationControllerUserId ?? null;
  const isPresenter = presents && !readOnlySurface && (
    navControllerId !== null ? navControllerId === identity.userId : identity.isHost
  );
  const isPresenterRef = useRef(isPresenter);
  useEffect(() => {
    isPresenterRef.current = isPresenter;
  }, [isPresenter]);
  const presentsRef = useRef(presents);
  useEffect(() => {
    presentsRef.current = presents;
  }, [presents]);
  const readOnlySurfaceRef = useRef(readOnlySurface);
  const serverCapabilitiesRef = useRef(controller.ui.capabilities);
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
          let toResend: ReadonlyArray<import("../engine/store.ts").PendingOp> = [];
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
          setHydrated(true);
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
          if (activePresenterSessionRef.current?.sessionId === sessionId) {
            activePresenterSessionRef.current = null;
          }
        },
        onEphemeral: (msg) => {
          controller.applyRemoteEphemeral(
            msg.sessionId,
            msg.userId,
            msg.userName,
            msg.event,
          );
          // Dedicated presenter camera follow (`presenter.view`), strictly decoupled from cursor presence.
          const followPayload = msg.event.kind === "presenter.view"
            ? { pageId: msg.event.pageId, focus: msg.event.focus }
            : null;
          if (!followPayload || !presentsRef.current || isPresenterRef.current) return;

          const activePresenterId =
            controller.ui.roomState?.navigationControllerUserId
            ?? store.document.nav.presenterId
            ?? (
              (controller.ui.roomState?.connectedUsers ?? []).find((u) => u.canManage)?.userId ?? null
            );
          if (activePresenterId !== null && msg.userId !== activePresenterId) return;

          // Pin follow to one active presenter session so an idle second tab/device never pulls followers.
          const now = performance.now();
          const currentLock = activePresenterSessionRef.current;
          if (currentLock && currentLock.sessionId !== msg.sessionId && now - currentLock.lastSeenAt < 2500) {
            return;
          }
          activePresenterSessionRef.current = { sessionId: msg.sessionId, lastSeenAt: now };

          const pIdx = store.document.pages.findIndex((p) => p.id === followPayload.pageId);
          if (pIdx < 0) return;

          lastPresenterSpotRef.current = { pageId: followPayload.pageId, focus: followPayload.focus };

          if (!controller.ui.following || store.document.nav.roam) return;

          const pageChanged = followPayload.pageId !== controller.ui.activePageId;
          if (pageChanged) {
            controller.patchUi({ activePageId: followPayload.pageId });
          }
          animateCameraTo((curr) => {
            const pages = store.document.pages;
            const vp = viewportRef.current;
            const curInsets = insetsRef.current;
            const base = pageChanged && isFitZoomRef.current
              ? cameraForPage(pIdx, vp, curInsets, pages)
              : curr;
            return followCameraTarget(base, pIdx, followPayload.focus, vp, curInsets, pages);
          });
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
  }, [store, controller, viewportRef, animateCameraTo]);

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
  useEffect(() => {
    if (!hydrated || viewport.width <= 0) return;
    const currentDoc = store.document;
    if (!didInitialPlaceRef.current) {
      didInitialPlaceRef.current = true;
      isFitZoomRef.current = true;
      const idx = Math.max(0, currentDoc.pages.findIndex((p) => p.id === currentDoc.nav.pageId));
      setCameraImmediate(cameraForPage(idx, viewport, insets, currentDoc.pages));
      return;
    }
    const idx = Math.max(0, currentDoc.pages.findIndex((p) => p.id === controller.ui.activePageId));
    if (isFitZoomRef.current) {
      setCameraImmediate(cameraForPage(idx, viewport, insets, currentDoc.pages));
    } else {
      setCameraImmediate((curr) => clampCamera(curr, viewport, insets, currentDoc.pages));
    }
  }, [hydrated, viewport, insets, store, controller, setCameraImmediate]);

  // Keep camera inside the page stack when pages are deleted (e.g. deleting the last visible page).
  const prevPageCountRef = useRef(doc.pages.length);
  useEffect(() => {
    const prevCount = prevPageCountRef.current;
    prevPageCountRef.current = doc.pages.length;
    if (!hydrated || viewport.width <= 0 || doc.pages.length >= prevCount) return;
    const idx = Math.max(0, doc.pages.findIndex((p) => p.id === controller.ui.activePageId));
    setCameraImmediate((curr) =>
      isFitZoomRef.current
        ? cameraForPage(idx, viewport, insets, doc.pages)
        : clampCamera(curr, viewport, insets, doc.pages),
    );
  }, [hydrated, doc.pages, viewport, insets, controller, setCameraImmediate]);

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
      const spot = lastPresenterSpotRef.current;
      animateCameraTo((curr) => {
        const framed = cameraForPage(idx, viewport, insets, doc.pages, isFitZoomRef.current ? undefined : curr.zoom);
        if (spot && spot.pageId === doc.nav.pageId) {
          return followCameraTarget(framed, idx, spot.focus, viewport, insets, doc.pages);
        }
        return framed;
      });
    }
  }, [presents, isPresenter, ui.following, doc.nav.roam, doc.nav.pageId, doc.pages, viewport, insets, controller, animateCameraTo]);

  // Single unified presenter spotlight emitter (`presenter.view`, leading + trailing 100 ms throttle)
  // so pan/zoom and active drawing/pointing never fight each other and pen lifts emit nothing.
  const emitPresenterView = useCallback(
    (pageId: PageId, focus: { x: number; y: number }, options?: { immediate?: boolean; fromActivity?: boolean }) => {
      if (!presentsRef.current || !isPresenterRef.current || !store.hydrated) return;
      const now = performance.now();
      if (options?.fromActivity) {
        lastPresenterActivityAtRef.current = now;
      }
      const sendNow = (targetPageId: PageId, targetFocus: { x: number; y: number }) => {
        lastPresenterEmitAtRef.current = performance.now();
        pendingPresenterViewRef.current = null;
        syncClientRef.current?.sendEphemeral({
          kind: "presenter.view",
          pageId: targetPageId,
          focus: targetFocus,
        });
      };
      const elapsed = now - lastPresenterEmitAtRef.current;
      if (options?.immediate || elapsed >= 100) {
        if (presenterEmitTimerRef.current !== null) {
          clearTimeout(presenterEmitTimerRef.current);
          presenterEmitTimerRef.current = null;
        }
        sendNow(pageId, focus);
        return;
      }
      pendingPresenterViewRef.current = { pageId, focus };
      if (presenterEmitTimerRef.current === null) {
        presenterEmitTimerRef.current = setTimeout(() => {
          presenterEmitTimerRef.current = null;
          const pending = pendingPresenterViewRef.current;
          if (pending && presentsRef.current && isPresenterRef.current) {
            sendNow(pending.pageId, pending.focus);
          }
        }, 100 - elapsed);
      }
    },
    [store],
  );

  const handlePresenterFocus = useCallback(
    (pageId: PageId, point: { x: number; y: number }) => {
      emitPresenterView(pageId, point, { fromActivity: true });
    },
    [emitPresenterView],
  );

  const cancelPresenterNavSync = useCallback(() => {
    if (presenterNavSyncTimerRef.current !== null) {
      clearTimeout(presenterNavSyncTimerRef.current);
      presenterNavSyncTimerRef.current = null;
    }
  }, []);

  // Keep `doc.nav.pageId` synchronized when the presenter scrolls onto another page so
  // late joiners, reconnects, and "Follow presenter" always land on the presenter's actual page.
  const schedulePresenterNavSync = useCallback(
    (pageId: PageId) => {
      if (!presentsRef.current || !isPresenterRef.current) return;
      cancelPresenterNavSync();
      presenterNavSyncTimerRef.current = setTimeout(() => {
        presenterNavSyncTimerRef.current = null;
        if (!presentsRef.current || !isPresenterRef.current) return;
        if (store.document.nav.pageId === pageId) return;
        if (!store.document.pages.some((p) => p.id === pageId)) return;
        controller.dispatchOp(
          { op: "nav.set", pageId, presenterId: identity.userId },
          { recordHistory: false },
        );
      }, 350);
    },
    [cancelPresenterNavSync, store, controller, identity.userId],
  );

  // Soft rubber-band check on follower manual pan/scroll:
  // never fights the viewer, and silently re-attaches once they scroll away and later back
  // onto the presenter's active spotlight (only while at fit-zoom, never overriding explicit zoom-in).
  const checkFollowerSoftReattach = useCallback(
    (nextCam: CameraState, vp: { width: number; height: number }, curInsets: typeof insetsRef.current) => {
      if (!presentsRef.current || isPresenterRef.current || store.document.nav.roam || !isFitZoomRef.current) {
        return;
      }
      const spot = lastPresenterSpotRef.current;
      if (!spot) return;
      const spotIdx = store.document.pages.findIndex((p) => p.id === spot.pageId);
      if (spotIdx < 0) return;
      const inside = isFocusInsideSafeZone(nextCam, spotIdx, spot.focus, vp, curInsets, stackRef.current);
      if (!inside) {
        hasPeekedAwayRef.current = true;
      } else if (hasPeekedAwayRef.current && !controller.ui.following) {
        hasPeekedAwayRef.current = false;
        controller.patchUi({ following: true });
      }
    },
    [store, controller],
  );

  // Emit presenter viewport center when presenter pans/zooms/switches pages.
  useEffect(() => {
    if (!presents || !isPresenter || !hydrated) return;
    // Skip redundant viewport emissions while an active drawing/pointing gesture is driving focus.
    if (performance.now() - lastPresenterActivityAtRef.current < 180) return;
    const entry = stack[activePageIdx];
    if (!entry) return;
    const centerScreenX = insets.left + (viewport.width - insets.left - insets.right) / 2;
    const centerScreenY = insets.top + (viewport.height - insets.top - insets.bottom) / 2;
    const vx = (centerScreenX - camera.panX) / camera.zoom - entry.x;
    const vy = (centerScreenY - camera.panY) / camera.zoom - entry.y;
    emitPresenterView(entry.id, { x: vx, y: vy });
  }, [presents, isPresenter, hydrated, camera, activePageIdx, stack, insets, viewport, emitPresenterView]);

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
      setCameraImmediate((curr) =>
        cameraForPage(clamped, viewportRef.current, insetsRef.current, pages, isFitZoomRef.current ? undefined : curr.zoom),
      );
      if (presents && isPresenterRef.current) {
        cancelPresenterNavSync();
        controller.dispatchOp(
          { op: "nav.set", pageId: target.id, presenterId: identity.userId },
          { recordHistory: false },
        );
      } else if (presents) {
        hasPeekedAwayRef.current = true;
        controller.patchUi({ following: false });
      }
    },
    [store, controller, presents, identity.userId, viewportRef, setCameraImmediate, cancelPresenterNavSync],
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
      presentCurrentPage: () => {
        if (!isPresenterRef.current) return false;
        const pageId = controller.ui.activePageId;
        if (!pageId || !store.document.pages.some((p) => p.id === pageId)) return false;
        cancelPresenterNavSync();
        const ok = controller.dispatchOp(
          { op: "nav.set", pageId, presenterId: identity.userId, roam: false },
          { recordHistory: false },
        );
        if (!ok) return false;
        const entry = stackRef.current.find((s) => s.id === pageId);
        if (entry) {
          const vp = viewportRef.current;
          const curInsets = insetsRef.current;
          const cam = cameraRef.current;
          const centerScreenX = curInsets.left + (vp.width - curInsets.left - curInsets.right) / 2;
          const centerScreenY = curInsets.top + (vp.height - curInsets.top - curInsets.bottom) / 2;
          const vx = Math.max(0, Math.min(entry.width, (centerScreenX - cam.panX) / cam.zoom - entry.x));
          const vy = Math.max(0, Math.min(entry.height, (centerScreenY - cam.panY) / cam.zoom - entry.y));
          emitPresenterView(pageId, { x: vx, y: vy }, { immediate: true });
        }
        return true;
      },
    }),
    [controller, store, identity.userId, cancelPresenterNavSync, emitPresenterView, viewportRef],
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
        hasPeekedAwayRef.current = false;
        controller.patchUi({ following: false });
      }
      if (e.ctrlKey || e.metaKey) {
        isFitZoomRef.current = false;
        hasPeekedAwayRef.current = false;
        const factor = Math.exp(-e.deltaY * 0.0045);
        setCameraImmediate((curr) =>
          zoomCameraAtPoint(curr, curr.zoom * factor, anchorX, anchorY, vp, curInsets, pages),
        );
      } else {
        const next = clampCamera(
          { panX: cameraRef.current.panX - e.deltaX, panY: cameraRef.current.panY - e.deltaY, zoom: cameraRef.current.zoom },
          vp,
          curInsets,
          pages,
        );
        setCameraImmediate(next);
        const pIdx = activePageIndexForCamera(next, vp, curInsets, stackRef.current);
        if (pIdx >= 0 && pages[pIdx] && pages[pIdx].id !== controller.ui.activePageId) {
          controller.patchUi({ activePageId: pages[pIdx].id });
          if (isPresenterRef.current) schedulePresenterNavSync(pages[pIdx].id);
        }
        checkFollowerSoftReattach(next, vp, curInsets);
      }
    };
    stage.addEventListener("wheel", onWheel, { passive: false });
    return () => stage.removeEventListener("wheel", onWheel);
  }, [store, controller, presents, rootRef, viewportRef, setCameraImmediate, schedulePresenterNavSync, checkFollowerSoftReattach]);

  // Multi-touch pinch-to-zoom & pan + 2/3-finger tap undo/redo + Hand/Middle-click/Space/Stylus-only 1-finger pan
  const panDragRef = useRef<{ pointerId: number; startX: number; startY: number; origPanX: number; origPanY: number } | null>(null);
  const touchPointersRef = useRef<Map<number, TouchPoint>>(new Map());
  const tapGestureRef = useRef<{ maxFingers: number; startTime: number; moved: boolean } | null>(null);
  const inkPenIdRef = useRef<number | null>(null);
  const pinchRef = useRef<PinchState | null>(null);
  const isMultiTouchActive = useCallback(() => touchPointersRef.current.size >= 2, []);

  // Single source of truth for releasing touch/pen pointers and completing
  // 2/3-finger tap Undo/Redo. Called from both the stage handler and the window
  // fallback; `Map.delete` returns `true` only once so each lift is processed
  // exactly once regardless of whether the pointer lifted inside or outside.
  const releaseTrackedPointer = useCallback(
    (pointerId: number, pointerType: string, isPointerUp: boolean) => {
      if (inkPenIdRef.current === pointerId) inkPenIdRef.current = null;
      if (pointerType === "touch" && touchPointersRef.current.delete(pointerId)) {
        if (touchPointersRef.current.size < 2) {
          pinchRef.current = null;
        }
        if (touchPointersRef.current.size === 0 && tapGestureRef.current) {
          const tap = tapGestureRef.current;
          tapGestureRef.current = null;
          if (!tap.moved && isPointerUp && performance.now() - tap.startTime < 280 && controller.canMutate) {
            if (tap.maxFingers === 2 && store.undo()) {
              controller.showToast("Undone", "info");
            } else if (tap.maxFingers >= 3 && store.redo()) {
              controller.showToast("Redone", "info");
            }
          }
        }
      }
      if (panDragRef.current && panDragRef.current.pointerId === pointerId) {
        panDragRef.current = null;
      }
    },
    [controller, store],
  );

  // Clean up touch/pen pointer tracking even if a non-captured finger lifts over
  // the toolbar or outside the whiteboard container.
  useEffect(() => {
    const onWindowRelease = (e: PointerEvent) => {
      releaseTrackedPointer(e.pointerId, e.pointerType, e.type === "pointerup");
    };
    window.addEventListener("pointerup", onWindowRelease);
    window.addEventListener("pointercancel", onWindowRelease);
    return () => {
      window.removeEventListener("pointerup", onWindowRelease);
      window.removeEventListener("pointercancel", onWindowRelease);
    };
  }, [releaseTrackedPointer]);

  const handleStagePointerDownCapture = (e: React.PointerEvent<HTMLDivElement>) => {
    // A hardware pen owns the page until lift across ALL interactive canvas tools
    // (ink, eraser, select drag/resize/rotate, shape, laser, snip). Keep palm
    // contacts out of pinch tracking even on long strokes or image drags.
    if (
      e.pointerType === "pen"
      && e.button !== 1
      && e.target instanceof HTMLCanvasElement
      && (e.target.hasAttribute("data-wb-pen-surface") || e.target.hasAttribute("data-wb-ink"))
    ) {
      inkPenIdRef.current = e.pointerId;
      touchPointersRef.current.clear();
      pinchRef.current = null;
      tapGestureRef.current = null;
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
        tapGestureRef.current = { maxFingers: 2, startTime: performance.now(), moved: false };
        if (presents && !isPresenter && ui.following) {
          hasPeekedAwayRef.current = false;
          controller.patchUi({ following: false });
        }
      } else if (touchPointersRef.current.size >= 3 && tapGestureRef.current) {
        tapGestureRef.current.maxFingers = Math.max(tapGestureRef.current.maxFingers, touchPointersRef.current.size);
      }
    }
  };

  const handleStagePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (touchPointersRef.current.size >= 2) return;
    if (e.target instanceof Element && e.target.closest("[data-wb-hud]")) return;
    // Focus the canvas root on non-input canvas interactions so meeting-level
    // shortcut handlers (e.g. `H` hand raise / `Escape` side panel) see
    // `event.target` inside `[data-orbmeet-whiteboard-canvas]` and yield to the board.
    const targetEl = e.target instanceof Element ? e.target : null;
    if (
      !targetEl?.closest("input, textarea, select, [contenteditable='true']")
      && document.activeElement !== rootRef.current
    ) {
      rootRef.current?.focus({ preventScroll: true });
    }
    const stylusOnlyFingerPan =
      e.pointerType === "touch"
      && ui.penOnlyTouch
      && inkPenIdRef.current === null
      && !ui.editingElementId;
    if (e.button === 1 || ui.tool === "hand" || spacePanActive || readOnlySurface || stylusOnlyFingerPan) {
      if (typeof e.currentTarget.setPointerCapture === "function") {
        e.currentTarget.setPointerCapture(e.pointerId);
      }
      panDragRef.current = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        origPanX: cameraRef.current.panX,
        origPanY: cameraRef.current.panY,
      };
      if (presents && !isPresenter && ui.following) {
        hasPeekedAwayRef.current = false;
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
        hasPeekedAwayRef.current = false;
        const [a, b] = [...touchPointersRef.current.values()];
        const dist = Math.max(10, Math.hypot(b.x - a.x, b.y - a.y));
        const midX = (a.x + b.x) / 2;
        const midY = (a.y + b.y) / 2;
        const p = pinchRef.current;
        if (
          tapGestureRef.current
          && (Math.abs(dist - p.initialDist) > 10 || Math.hypot(midX - p.initialMidX, midY - p.initialMidY) > 10)
        ) {
          tapGestureRef.current.moved = true;
        }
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
        setCameraImmediate(next);
        const pIdx = activePageIndexForCamera(next, viewport, insets, stack);
        if (pIdx >= 0 && doc.pages[pIdx] && doc.pages[pIdx].id !== ui.activePageId) {
          controller.patchUi({ activePageId: doc.pages[pIdx].id });
          if (isPresenterRef.current) schedulePresenterNavSync(doc.pages[pIdx].id);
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
    setCameraImmediate(next);
    const pIdx = activePageIndexForCamera(next, viewport, insets, stack);
    if (pIdx >= 0 && doc.pages[pIdx] && doc.pages[pIdx].id !== ui.activePageId) {
      controller.patchUi({ activePageId: doc.pages[pIdx].id });
      if (isPresenterRef.current) schedulePresenterNavSync(doc.pages[pIdx].id);
    }
    checkFollowerSoftReattach(next, viewport, insets);
  };

  const handleStagePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (panDragRef.current && panDragRef.current.pointerId === e.pointerId) {
      if (typeof e.currentTarget.hasPointerCapture === "function" && e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    }
    releaseTrackedPointer(e.pointerId, e.pointerType, e.type === "pointerup");
  };

  // Center pasted/uploaded content in the visible part of the active page, excluding the tools.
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

  // Single or multi-image upload & placement helper
  const insertUploadedImages = useCallback(
    async (
      items: ReadonlyArray<{ blob: Blob; fileName?: string }>,
      targetPageId = controller.ui.activePageId,
      baseTarget?: PasteTarget,
    ) => {
      if (!uploadImage || !controller.canMutate || items.length === 0) return;
      const taskId = `img_upload_${Date.now()}`;
      const label = items.length === 1 ? "Uploading image…" : `Uploading ${items.length} images…`;
      controller.setProgressTask({ id: taskId, label }, taskId);
      const insertedIds: ElementId[] = [];
      let failed = 0;
      let lastErrorMessage: string | null = null;
      try {
        const uploadedResults = await Promise.allSettled(
          items.map(async ({ blob, fileName }) => ({
            blob,
            fileName,
            uploaded: await uploadImage(blob, fileName),
          })),
        );
        const page = store.document.pages.find((p) => p.id === targetPageId);
        if (!page || !controller.canMutate || !rootRef.current) return;

        const succeeded = uploadedResults.flatMap((res) => {
          if (res.status === "fulfilled") return [res.value];
          failed += 1;
          lastErrorMessage = res.reason instanceof Error ? res.reason.message : "Image upload failed";
          return [];
        });

        if (succeeded.length > 0) {
          const fallbackTarget = getPasteTarget();
          const anchor = baseTarget
            ?? (fallbackTarget.pageId === page.id
              ? fallbackTarget
              : { pageId: page.id, x: page.width / 2, y: page.height / 2 });
          const zIndices = controller.nextZIndices(page.id, succeeded.length);
          const elements: BoardElement[] = [];
          const assets: Array<{
            id: string;
            src: string;
            mimeType: string;
            width: number;
            height: number;
            name?: string;
          }> = [];

          succeeded.forEach(({ blob, fileName, uploaded }, index) => {
            seedImage(uploaded.src, uploaded.blob ?? blob);
            const natW = Math.max(1, uploaded.width ?? 600);
            const natH = Math.max(1, uploaded.height ?? 450);
            const fitScale = Math.min((page.width * 0.7) / natW, (page.height * 0.7) / natH);
            const scale =
              natW < 40 && natH < 40
                ? Math.min(fitScale, 40 / Math.max(natW, natH))
                : Math.min(1, fitScale);
            const w = Math.max(1, Math.round(natW * scale));
            const h = Math.max(1, Math.round(natH * scale));
            const assetId = `asset_${crypto.randomUUID().slice(0, 12)}`;
            const elementId = `img_${crypto.randomUUID().slice(0, 12)}`;
            const offset = index * 28;
            const placement: PasteTarget = {
              pageId: page.id,
              x: anchor.x + offset,
              y: anchor.y + offset,
            };
            elements.push({
              id: elementId,
              type: "image",
              pageId: page.id,
              zIndex: zIndices[index],
              ...pastePosition(page, placement, w, h),
              w,
              h,
              rotation: 0,
              locked: false,
              assetId,
              opacity: 1,
              isPageBackground: false,
            });
            assets.push({
              id: assetId,
              src: uploaded.src,
              mimeType: uploaded.mimeType ?? (blob.type || "image/png"),
              width: natW,
              height: natH,
              ...(fileName ? { name: fileName } : {}),
            });
            insertedIds.push(elementId);
          });

          const inserted = controller.insertElements(elements, assets);
          if (!inserted) throw new Error("Couldn’t insert image");
          // Select the inserted image(s) unless the user started an inline edit while uploading.
          if (!controller.ui.editingElementId) {
            controller.select(insertedIds);
          }
        }

        if (failed > 0) {
          controller.showToast(
            succeeded.length > 0
              ? `Placed ${succeeded.length} image${succeeded.length === 1 ? "" : "s"}, ${failed} failed`
              : (lastErrorMessage ?? "Image upload failed"),
            "error",
          );
        }
      } catch (error) {
        controller.showToast(
          error instanceof Error ? error.message : "Image upload failed",
          "error",
        );
      } finally {
        controller.setProgressTask(null, taskId);
      }
    },
    [uploadImage, controller, store, rootRef, seedImage, getPasteTarget],
  );

  const insertUploadedImage = useCallback(
    async (file: Blob, fileName?: string, targetPageId = controller.ui.activePageId, target?: PasteTarget) => {
      await insertUploadedImages([{ blob: file, fileName }], targetPageId, target);
    },
    [controller, insertUploadedImages],
  );

  const pasteImages = useCallback(async (blobs: readonly Blob[], target: PasteTarget) => {
    if (!uploadImage) {
      controller.showToast("Image uploads are unavailable on this board.", "error");
      return;
    }
    await insertUploadedImages(
      blobs.map((blob) => ({ blob, fileName: pastedImageFilename(blob) })),
      target.pageId,
      target,
    );
  }, [controller, insertUploadedImages, uploadImage]);

  const clipboard = useBoardClipboard({
    controller,
    rootRef,
    resolveImage,
    readOnly: readOnlySurface,
    getTarget: getPasteTarget,
    insertImages: pasteImages,
    importPdfFile: onImportPdfFile,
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
          controller.setTool("select");
          return;
        }
        if (k === "h") {
          controller.setTool("hand");
          return;
        }
        if (controller.canMutate) {
          if (k === "p") controller.setTool("pen");
          else if (k === "e") controller.setTool("eraser");
          else if (k === "l") controller.setTool("laser");
          else if (k === "t") controller.setTool("text");
          else if (k === "s") controller.setTool("shape");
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

  const activePage = doc.pages[activePageIdx];
  const fitZoom = computeFitZoom(viewport, insets, activePage?.width, activePage?.height);
  const zoomPercent = Math.round((camera.zoom / Math.max(0.01, fitZoom)) * 100);

  // Compute screen position of unified selection bar (strictly select mode & idle, never during drag/resize/rotate)
  const selectedElements = controller.getSelectedElements();
  const selectionBarPos = useMemo(() => {
    if (ui.tool !== "select" || selectedElements.length === 0 || ui.editingElementId || ui.isTransforming) {
      return null;
    }
    const pageId = selectedElements[0].pageId;
    const pageEntry = stack.find((s) => s.id === pageId);
    const bounds = selectionBounds(selectedElements.filter((e) => e.pageId === pageId), doc);
    if (!pageEntry || !bounds) return null;
    return {
      x: (pageEntry.x + bounds.x + bounds.w / 2) * camera.zoom + camera.panX,
      topY: (pageEntry.y + bounds.y) * camera.zoom + camera.panY,
      bottomY: (pageEntry.y + bounds.y + bounds.h) * camera.zoom + camera.panY,
    };
  }, [ui.tool, selectedElements, ui.editingElementId, ui.isTransforming, stack, camera, doc]);

  const registerSurface = useCallback((pageId: string, nodes: PageSurfaceNodes | null) => {
    if (nodes) surfaceMapRef.current.set(pageId, nodes);
    else surfaceMapRef.current.delete(pageId);
  }, []);

  const stepZoom = (dir: 1 | -1) => {
    isFitZoomRef.current = false;
    hasPeekedAwayRef.current = false;
    const steps = WHITEBOARD_CONFIG.ZOOM_STEPS;
    const currentRatio = camera.zoom / fitZoom;
    const targetRatio = dir > 0
      ? (steps.find((s) => s > currentRatio + 0.02) ?? steps[steps.length - 1])
      : ([...steps].reverse().find((s) => s < currentRatio - 0.02) ?? steps[0]);
    setCameraImmediate((curr) =>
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

  const triggerPdfImport = onImportPdfFile
    ? () => pdfInputRef.current?.click()
    : onTriggerPdfImport;

  const handleStageDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    if ((!uploadImage && !onImportPdfFile) || readOnlySurface || !controller.canMutate) return;
    if (!e.dataTransfer.types.includes("Files")) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    if (!dragDropActive) setDragDropActive(true);
  };

  const handleStageDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    if (!stageRef.current?.contains(e.relatedTarget as Node | null)) {
      setDragDropActive(false);
    }
  };

  const handleStageDrop = (e: React.DragEvent<HTMLDivElement>) => {
    setDragDropActive(false);
    if ((!uploadImage && !onImportPdfFile) || readOnlySurface || !controller.canMutate) return;
    const dropped = Array.from(e.dataTransfer.files);
    if (dropped.length === 0) return;
    e.preventDefault();

    const pdfFile = dropped.find((f) => isPdfFile(f));
    const imageFiles = dropped.filter((f) => isImageFile(f));

    if (pdfFile) {
      if (onImportPdfFile) {
        onImportPdfFile(pdfFile);
      } else {
        controller.showToast("PDF import is unavailable on this board.", "error");
      }
      if (imageFiles.length === 0) return;
    }

    if (imageFiles.length === 0) {
      controller.showToast("Unsupported file type. Drop an image or PDF.", "info");
      return;
    }
    if (!uploadImage) {
      controller.showToast("Image uploads are unavailable on this board.", "error");
      return;
    }

    const rect = rootRef.current?.getBoundingClientRect();
    const cam = cameraRef.current;
    const sx = rect ? (e.clientX - rect.left - cam.panX) / cam.zoom : 0;
    const sy = rect ? (e.clientY - rect.top - cam.panY) / cam.zoom : 0;
    const targetEntry = stackRef.current.find(
      (entry) => sy >= entry.y && sy <= entry.y + entry.height,
    ) ?? stackRef.current.find((entry) => entry.id === controller.ui.activePageId) ?? stackRef.current[0];
    if (!targetEntry) return;
    const target: PasteTarget = {
      pageId: targetEntry.id,
      x: Math.max(0, Math.min(targetEntry.width, sx - targetEntry.x)),
      y: Math.max(0, Math.min(targetEntry.height, sy - targetEntry.y)),
    };
    void insertUploadedImages(
      imageFiles.map((file) => ({ blob: file, fileName: file.name })),
      targetEntry.id,
      target,
    );
  };

  return (
    <div ref={rootRef} className="om-wb-root" data-orbmeet-whiteboard-canvas tabIndex={-1} style={{ outline: "none" }}>
      <div {...stylex.props(styles.stage)}>
        <div
          ref={stageRef}
          {...stylex.props(styles.canvasLayer)}
          onDragOver={handleStageDragOver}
          onDragLeave={handleStageDragLeave}
          onDrop={handleStageDrop}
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
                  onPresenterFocus={presents && isPresenter ? handlePresenterFocus : undefined}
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
                onTriggerPdfImport={triggerPdfImport}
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
                    onTriggerPdfImport={triggerPdfImport}
                  />
                ) : undefined
              }
              editRequest={editRequest}
              onPrevPage={() => navigateToPageIndex(activePageIdx - 1)}
              onNextPage={() => navigateToPageIndex(activePageIdx + 1)}
              onAddPage={() => void controller.addPage(activePageIdx + 1)}
              onZoomIn={() => stepZoom(1)}
              onZoomOut={() => stepZoom(-1)}
              onZoomReset={() => {
                isFitZoomRef.current = true;
                setCameraImmediate(cameraForPage(activePageIdx, viewport, insets, doc.pages));
              }}
              onToggleRoam={() => {
                controller.dispatchOp(
                  { op: "nav.set", roam: !doc.nav.roam, presenterId: identity.userId },
                  { recordHistory: false },
                );
              }}
              onRejoinFollow={() => {
                isFitZoomRef.current = true;
                hasPeekedAwayRef.current = false;
                controller.patchUi({ following: true });
                const spot = lastPresenterSpotRef.current;
                const targetPageId = spot && doc.pages.some((p) => p.id === spot.pageId)
                  ? spot.pageId
                  : doc.nav.pageId;
                const idx = doc.pages.findIndex((p) => p.id === targetPageId);
                if (idx >= 0) {
                  controller.patchUi({ activePageId: targetPageId });
                  animateCameraTo(() => {
                    const framed = cameraForPage(idx, viewport, insets, doc.pages);
                    if (spot && spot.pageId === targetPageId) {
                      return followCameraTarget(framed, idx, spot.focus, viewport, insets, doc.pages);
                    }
                    return framed;
                  });
                }
              }}
            />

            {selectionBarPos && (
              <SelectionBar
                selected={selectedElements}
                onCopy={() => void clipboard.copy()}
                onCut={() => void clipboard.copy(true)}
                screenX={selectionBarPos.x}
                topY={selectionBarPos.topY}
                bottomY={selectionBarPos.bottomY}
                minTop={insets.top + 4}
                maxBottom={Math.max(insets.top + 4, viewport.height - insets.bottom - 52)}
                controller={controller}
                canEdit={controller.canMutate}
                onAskOrb={onAskOrb ? (sel) => onAskOrb(sel, controller) : undefined}
              />
            )}
          </>
        )}

        {dragDropActive && (
          <div {...stylex.props(styles.dropOverlay)}>
            {onImportPdfFile ? "Drop images or PDF to add to board" : "Drop images to place on page"}
          </div>
        )}

        {/* Hidden file picker for single or multi-image uploads */}
        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept="image/*"
          style={{ display: "none" }}
          onChange={(e) => {
            const files = Array.from(e.target.files ?? []);
            e.target.value = "";
            if (files.length > 0) {
              void insertUploadedImages(files.map((file) => ({ blob: file, fileName: file.name })));
            }
          }}
        />

        {/* Hidden file picker for PDF imports */}
        {onImportPdfFile && (
          <input
            ref={pdfInputRef}
            type="file"
            accept="application/pdf,.pdf"
            style={{ display: "none" }}
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (file) onImportPdfFile(file);
            }}
          />
        )}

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
