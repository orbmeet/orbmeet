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
  createDefaultTableElement,
  DEFAULT_TABLE_HEIGHT,
  DEFAULT_TABLE_WIDTH,
  pageElements,
  type BoardDocument,
  type BoardElement,
  type ElementId,
  type PageId,
} from "@orbmeet/whiteboard-core/document";
import { computePageStack } from "@orbmeet/whiteboard-core/page-geometry";
import { decodeUnverifiedWhiteboardJwtPayload } from "@orbmeet/whiteboard-core/whiteboard-jwt";
import * as stylex from "@stylexjs/stylex";
import {
  cameraForPage,
  clampCamera,
  computeFitZoom,
  visiblePageRange,
  zoomCameraAtPoint,
} from "../camera/camera.ts";
import {
  WHITEBOARD_PAGE_INDEX_BAND_PX,
  WHITEBOARD_PAGE_RAIL_BAND_PX,
} from "../camera/viewport-insets.ts";
import {
  isImageFile,
  isPdfFile,
  pastePosition,
  type PasteTarget,
} from "../engine/clipboard.ts";
import { useBoardCamera } from "./use-board-camera.ts";
import { useBoardClipboard } from "./use-board-clipboard.ts";
import { useBoardShortcuts } from "./use-board-shortcuts.ts";
import { canMutateFromUi, useBoardDocument, useBoardUi } from "./use-board-store.ts";
import { useBoardSync } from "./use-board-sync.ts";
import { useBoardUploads, type BoardImageUploadResult } from "./use-board-uploads.ts";
import { usePresenterFollow } from "./use-presenter-follow.ts";
import { useStageGestures } from "./use-stage-gestures.ts";
import { compositePageToCanvas } from "../engine/capture.ts";
import {
  BoardController,
  type BoardPlugin,
} from "../engine/controller.ts";
import { selectionBounds } from "../engine/hit-test.ts";
import { savePendingOps } from "../engine/pending-ops-idb.ts";
import { BoardStore } from "../engine/store.ts";
import { useBoardImageCache } from "./use-board-images.ts";
import { useBoardViewport } from "./use-board-viewport.ts";
import type {
  WhiteboardConnectAttempt,
  WhiteboardSyncClient,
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
  pillWarn: {
    backgroundColor: "#92400e",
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

export type WhiteboardUploadResult = BoardImageUploadResult;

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
  const {
    camera,
    cameraRef,
    isFitZoomRef,
    setCameraImmediate,
    animateCameraTo,
  } = useBoardCamera();

  const [hydrated, setHydrated] = useState(false);

  const identity = useMemo(() => {
    const claims = decodeUnverifiedWhiteboardJwtPayload(token);
    return {
      userId: typeof claims?.sub === "string" ? claims.sub : "anon",
      userName: typeof claims?.name === "string" ? claims.name : "",
      isHost: Boolean((claims?.capabilities as { canManageWhiteboard?: boolean } | undefined)?.canManageWhiteboard),
    };
  }, [token]);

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
    store.setLocalOpSink((clientOpId, op, collaborativeGuard) => {
      syncClientRef.current?.sendOp(clientOpId, op, collaborativeGuard);
    });
    store.setActorProvider(() => ({ userId: identity.userId, userName: identity.userName }));
    controller.setHostCallbacks({
      onAddPageRpc: onAddPage,
      onToast,
    });
  }, [store, controller, onAddPage, onToast, identity]);

  // Register host plugins cleanly
  useEffect(() => {
    const unsubs = plugins.map((plugin) => controller.registerPlugin(plugin));
    return () => {
      for (const unsub of unsubs) unsub();
    };
  }, [controller, plugins]);

  const doc = useBoardDocument(store);
  const ui = useBoardUi(controller);

  // Notify host whenever board content transitions between empty and non-empty
  useEffect(() => {
    const hasContent = Object.keys(doc.elements).length > 0 || doc.pages.length > 1;
    onContentStateChange?.(hasContent);
  }, [doc, onContentStateChange]);

  // Determine presenter state
  const navControllerId = ui.roomState?.navigationControllerUserId ?? null;
  const isPresenter = presents && !readOnlySurface && (
    navControllerId !== null ? navControllerId === identity.userId : identity.isHost
  );
  const isPresenterRef = useRef(isPresenter);
  useEffect(() => {
    isPresenterRef.current = isPresenter;
  }, [isPresenter]);
  const isGestureActiveRef = useRef(false);

  const showPageRail = !readOnlySurface && chrome.showPageRailToggle && ui.pageRailOpen;
  const showPageIndex = !readOnlySurface && chrome.showPageRailToggle && !ui.pageRailOpen;
  // Base insets already include the slim left page index on regular boards;
  // expanding the full thumbnail rail only adds the delta beyond that index.
  const railExtraOffset = showPageRail ? Math.max(0, WHITEBOARD_PAGE_RAIL_BAND_PX - WHITEBOARD_PAGE_INDEX_BAND_PX) : 0;
  const insets = useMemo(() => {
    const base = computeBoardCameraInsets(chrome, !readOnlySurface && ui.capabilities.canEditWhiteboard);
    return { ...base, left: base.left + railExtraOffset };
  }, [chrome, readOnlySurface, ui.capabilities.canEditWhiteboard, railExtraOffset]);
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

  const {
    hasPeekedAwayRef,
    clearPresenterSession,
    handleRemotePresenterView,
    emitPresenterView,
    handlePresenterFocus,
    cancelPresenterNavSync,
    schedulePresenterNavSync,
    checkFollowerSoftReattach,
    flushDeferredFollow,
    rejoinFollow,
  } = usePresenterFollow({
    store,
    controller,
    doc,
    ui,
    syncClientRef,
    presents,
    isPresenter,
    hydrated,
    userId: identity.userId,
    camera,
    viewport,
    insets,
    stack,
    activePageIdx,
    isFitZoomRef,
    isGestureActiveRef,
    animateCameraTo,
  });

  const handleGestureActiveChange = useCallback(
    (active: boolean) => {
      isGestureActiveRef.current = active;
      if (!active) flushDeferredFollow();
    },
    [flushDeferredFollow],
  );

  const boardStorageKey = whiteboardId || whiteboardUrl || undefined;
  const markHydrated = useCallback(() => setHydrated(true), []);

  useBoardSync({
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
    onHydrated: markHydrated,
    onPeerLeft: clearPresenterSession,
    onRemotePresenterView: handleRemotePresenterView,
  });

  // Persist unacknowledged pending ops per board in IndexedDB for reload durability.
  useEffect(() => {
    if (!boardStorageKey) return;
    void savePendingOps(boardStorageKey, store.getPendingOps());
  }, [boardStorageKey, store, ui.pendingOpsCount, doc]);

  // Warn before closing/reloading the tab while local edits are still unsynced.
  useEffect(() => {
    if (ui.pendingOpsCount <= 0) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [ui.pendingOpsCount]);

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
  }, [hydrated, viewport, insets, store, controller, isFitZoomRef, setCameraImmediate]);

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
  }, [hydrated, doc.pages, viewport, insets, controller, isFitZoomRef, setCameraImmediate]);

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

  const canMutate = canMutateFromUi(ui);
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
    [store, controller, presents, identity.userId, viewportRef, isFitZoomRef, hasPeekedAwayRef, setCameraImmediate, cancelPresenterNavSync],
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
    [controller, store, identity.userId, cancelPresenterNavSync, emitPresenterView, viewportRef, cameraRef],
  );

  const spacePanActive = useBoardShortcuts(store, controller, rootRef, readOnlySurface);

  const {
    isMultiTouchActive,
    handleStagePointerDownCapture,
    handleStagePointerDown,
    handleStagePointerMove,
    handleStagePointerUp,
    handleStageLostPointerCapture,
  } = useStageGestures({
    store,
    controller,
    doc,
    ui,
    rootRef,
    stageRef,
    viewport,
    viewportRef,
    insets,
    insetsRef,
    stack,
    stackRef,
    cameraRef,
    isFitZoomRef,
    hasPeekedAwayRef,
    presents,
    isPresenter,
    isPresenterRef,
    readOnlySurface,
    spacePanActive,
    setCameraImmediate,
    schedulePresenterNavSync,
    checkFollowerSoftReattach,
  });

  const {
    getPasteTarget,
    insertUploadedImages,
    pasteImages,
    handleSnipCapture,
  } = useBoardUploads({
    store,
    controller,
    rootRef,
    cameraRef,
    viewportRef,
    insetsRef,
    stackRef,
    uploadImage,
    seedImage,
    resolveImage,
  });

  const clipboard = useBoardClipboard({
    controller,
    rootRef,
    resolveImage,
    readOnly: readOnlySurface,
    getTarget: getPasteTarget,
    insertImages: pasteImages,
    importPdfFile: onImportPdfFile,
  });

  // Visible virtualized page range (±1 page buffer)
  const visibleRange = useMemo(
    () => visiblePageRange(camera, viewport, stack, 1),
    [camera, viewport, stack],
  );

  const activePage = doc.pages[activePageIdx];
  const fitZoom = computeFitZoom(viewport, insets, activePage?.width, activePage?.height);
  const zoomPercent = Math.round((camera.zoom / Math.max(0.01, fitZoom)) * 100);

  // Compute screen position of unified selection bar (strictly select mode & idle, never during drag/resize/rotate)
  const selectedElements = useMemo(() => {
    const out: BoardElement[] = [];
    for (const id of ui.selectedIds) {
      const el = doc.elements[id];
      if (el) out.push(el);
    }
    return out;
  }, [ui.selectedIds, doc.elements]);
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

  const insertTable = useCallback(() => {
    if (readOnlySurface || !controller.canMutate) return;
    const target = getPasteTarget();
    const page = store.document.pages.find((p) => p.id === target.pageId) ?? store.document.pages[0];
    if (!page) return;
    const w = DEFAULT_TABLE_WIDTH;
    const h = DEFAULT_TABLE_HEIGHT;
    const pad = 16;
    const minX = Math.min(pad, Math.max(0, page.width - w));
    const maxX = Math.max(minX, page.width - w - pad);
    const minY = Math.min(pad, Math.max(0, page.height - h));
    const maxY = Math.max(minY, page.height - h - pad);
    const clamp = (val: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, val));
    const rawPos = pastePosition(page, target, w, h);
    let pos = { x: clamp(rawPos.x, minX, maxX), y: clamp(rawPos.y, minY, maxY) };
    let stepX = 28;
    let stepY = 28;
    const existing = pageElements(store.document, page.id).filter((el) => el.type === "table");
    for (let tries = 0; tries < 24; tries += 1) {
      const collides = existing.some(
        (el) => Math.abs(el.x - pos.x) < 12 && Math.abs(el.y - pos.y) < 12,
      );
      if (!collides) break;
      let nextX = pos.x + stepX;
      let nextY = pos.y + stepY;
      if (nextX > maxX || nextX < minX) {
        stepX = -stepX;
        nextX = clamp(pos.x + stepX, minX, maxX);
      }
      if (nextY > maxY || nextY < minY) {
        stepY = -stepY;
        nextY = clamp(pos.y + stepY, minY, maxY);
      }
      if (Math.abs(nextX - pos.x) < 1 && Math.abs(nextY - pos.y) < 1) {
        nextX = minX + ((tries * 37) % Math.max(1, Math.round(maxX - minX) + 1));
        nextY = minY + ((tries * 53) % Math.max(1, Math.round(maxY - minY) + 1));
      }
      pos = { x: nextX, y: nextY };
    }
    const id = `tbl_${crypto.randomUUID().slice(0, 12)}`;
    const tableEl = createDefaultTableElement({
      id,
      pageId: page.id,
      zIndex: controller.topZIndex(page.id),
      x: pos.x,
      y: pos.y,
      w,
      h,
    });
    if (controller.insertElements([tableEl])) {
      controller.patchUi({ tool: "select", selectedIds: new Set([id]), editingElementId: id });
      if (presents && isPresenterRef.current) {
        handlePresenterFocus(page.id, { x: pos.x + w / 2, y: pos.y + h / 2 });
      }
    }
  }, [readOnlySurface, controller, getPasteTarget, store, presents, handlePresenterFocus]);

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
          onLostPointerCapture={handleStageLostPointerCapture}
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
                  onGestureActiveChange={handleGestureActiveChange}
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
            canEdit={canMutate}
          />
        )}

        {showPageIndex && (
          <WhiteboardPageIndex
            pages={doc.pages}
            activeIndex={activePageIdx}
            canEdit={canMutate}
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
                onInsertTable={insertTable}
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
                    onInsertTable={insertTable}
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
              onRejoinFollow={rejoinFollow}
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
                canEdit={canMutate}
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

        {/* Shared progress, offline/unsynced status & toast tray */}
        {(ui.progressTasks.length > 0 || ui.toasts.length > 0 || (hydrated && (ui.syncStatus === "offline" || ui.pendingOpsCount > 0))) && (
          <div {...stylex.props(styles.tray)}>
            {hydrated && ui.syncStatus === "offline" && (
              <div role="status" data-wb-sync-indicator="offline" {...stylex.props(styles.pill, styles.pillWarn)}>
                <span>
                  {ui.pendingOpsCount > 0
                    ? `Offline — ${ui.pendingOpsCount} unsynced ${ui.pendingOpsCount === 1 ? "change" : "changes"} saved locally`
                    : "Offline — changes will save locally until reconnected"}
                </span>
              </div>
            )}
            {hydrated && ui.syncStatus === "online" && ui.pendingOpsCount > 0 && (
              <div role="status" data-wb-sync-indicator="syncing" {...stylex.props(styles.pill)}>
                <span>
                  Syncing {ui.pendingOpsCount} {ui.pendingOpsCount === 1 ? "change" : "changes"}…
                </span>
              </div>
            )}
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
