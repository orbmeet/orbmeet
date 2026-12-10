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
import type { BoardDocument, BoardElement, ElementId, PageId, PageRecord, Rect } from "@orbmeet/whiteboard-core/document";
import { computePageStack } from "@orbmeet/whiteboard-core/page-geometry";
import { buildWhiteboardConnectUrl } from "@orbmeet/whiteboard-core/protocol";
import { buildWhiteboardAssetViewerUrl } from "@orbmeet/whiteboard-core/whiteboard-asset-key";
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
  type ViewportBox,
} from "../camera/camera.ts";
import { WHITEBOARD_PAGE_RAIL_BAND_PX } from "../camera/viewport-insets.ts";
import { BoardController, type BoardPlugin } from "../engine/controller.ts";
import { selectionBounds } from "../engine/hit-test.ts";
import { BoardStore } from "../engine/store.ts";
import {
  WhiteboardSyncClient,
  type WhiteboardConnectAttempt,
} from "../engine/sync-client.ts";
import {
  computeBoardCameraInsets,
  resolveWhiteboardChrome,
  type WhiteboardChromeConfig,
} from "./chrome.ts";
import { WhiteboardPageRail } from "./page-rail.tsx";
import { PageView } from "./page-view.tsx";
import { SelectionBar } from "./selection-bar.tsx";
import { WhiteboardToolbar } from "./toolbar.tsx";
import { ViewportControls } from "./viewport-controls.tsx";

const styles = stylex.create({
  stage: {
    position: "relative",
    width: "100%",
    height: "100%",
    overflow: "hidden",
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
}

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
  onTriggerPdfImport,
  onAskOrb,
  onStatusChange,
  onConnectionStatusChange,
  onContentStateChange,
  onLocalPageEdited,
  onPagePresented,
  onFollowStateChange,
  onToast,
  surfaceOverlay,
}: SyncedWhiteboardProps) {
  const chrome = chromeProp ?? resolveWhiteboardChrome({ isPhone: false, isPhonePortrait: false });
  const rootRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const canvasMapRef = useRef<Map<string, HTMLCanvasElement>>(new Map());
  const imageCacheRef = useRef<Map<string, HTMLImageElement>>(new Map());

  const [viewport, setViewport] = useState<ViewportBox>({ width: 1280, height: 800 });
  const [camera, setCamera] = useState<CameraState>({ panX: 40, panY: 56, zoom: 1 });
  const [hydrated, setHydrated] = useState(false);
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
  const syncClientRef = useRef<WhiteboardSyncClient | null>(null);
  const insetsRef = useRef(computeBoardCameraInsets(chrome, false));

  // Create store + controller once per board mount (pure initializer, zero ref access)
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
    store.setLocalOpSink((clientOpId, op) => {
      syncClientRef.current?.sendOp(clientOpId, op);
    });
    store.setActorProvider(() => ({ userId: identity.userId, userName: identity.userName }));
    controller.setHostCallbacks({
      onAddPageRpc: onAddPage,
      onToast,
    });
  }, [store, controller, token, whiteboardUrl, getWebSocketUri, onLocalPageEdited, onAddPage, onToast, identity]);

  // Register host plugins cleanly
  useEffect(() => {
    const unsubs = plugins.map((plugin) => controller.registerPlugin(plugin));
    return () => {
      for (const unsub of unsubs) unsub();
    };
  }, [controller, plugins]);

  // Subscribe to store & controller changes
  useEffect(() => {
    const u1 = store.subscribe((doc, changedPageIds) => {
      bumpRender();
      const hasContent = Object.keys(doc.elements).length > 0 || doc.pages.length > 1;
      onContentStateChange?.(hasContent);
      if (changedPageIds.length > 0 && store.pendingCount > 0) {
        onLocalPageEditedRef.current?.(changedPageIds);
      }
    });
    const u2 = controller.subscribe(bumpRender);
    return () => {
      u1();
      u2();
    };
  }, [store, controller, bumpRender, onContentStateChange]);

  // Connect WebSocket sync client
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
            onConnectionStatusChange?.("online");
            onStatusChange?.("ready");
          } else if (status === "fatal") {
            onConnectionStatusChange?.("offline");
            onStatusChange?.("fatal");
          } else if (status === "offline") {
            onConnectionStatusChange?.("offline");
          } else {
            onStatusChange?.("loading");
          }
        },
        onWelcome: (welcome) => {
          if (welcome.document) {
            store.hydrate(welcome.seq, welcome.document);
          } else if (welcome.ops) {
            store.applyWelcomeDelta(welcome.seq, welcome.ops);
          }
          controller.setCapabilities(
            readOnlySurface
              ? { canEditWhiteboard: false, canControlSurface: false, canManageWhiteboard: false }
              : welcome.capabilities,
          );
          controller.setRoomState(welcome.roomState);
          controller.patchUi({ activePageId: store.document.nav.pageId });
          setHydrated(true);
        },
        onOp: (seq, actorId, op, clientOpId) => {
          store.applyRemoteOp(seq, actorId, op, clientOpId);
        },
        onNack: (clientOpId, _reason, message) => {
          store.handleNack(clientOpId);
          controller.showToast(message, "error");
        },
        onEphemeral: (msg) => {
          controller.applyRemoteEphemeral(msg.sessionId, msg.userId, msg.userName, msg.event);
          // Smooth presenter follow on ephemeral cursor/viewport updates
          if (
            presents
            && controller.ui.following
            && !store.document.nav.roam
            && msg.event.kind === "presence"
            && msg.userId === store.document.nav.presenterId
          ) {
            const pIdx = store.document.pages.findIndex((p) => p.id === msg.event.pageId);
            if (pIdx >= 0) {
              const focus = msg.event.cursor ?? msg.event.viewportCenter ?? null;
              setCamera((curr) =>
                followCameraTarget(curr, pIdx, focus, viewport, insetsRef.current, store.document.pages),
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
  }, [store, controller, readOnlySurface, presents, onStatusChange, onConnectionStatusChange, viewport]);

  // Measure viewport via ResizeObserver
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const update = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setViewport({ width: rect.width, height: rect.height });
      }
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const doc = store.document;
  const ui = controller.ui;
  const showPageRail = !readOnlySurface && chrome.showPageRailToggle && ui.pageRailOpen;
  const railOffset = showPageRail ? WHITEBOARD_PAGE_RAIL_BAND_PX : 0;
  const insets = useMemo(() => {
    const base = computeBoardCameraInsets(chrome, !readOnlySurface && controller.canEdit);
    return { ...base, left: base.left + railOffset };
  }, [chrome, readOnlySurface, controller.canEdit, railOffset]);
  useEffect(() => {
    insetsRef.current = insets;
  }, [insets]);

  const stack = useMemo(() => computePageStack(doc.pages), [doc.pages]);
  const activePageIdx = Math.max(
    0,
    doc.pages.findIndex((p) => p.id === ui.activePageId),
  );

  // Determine presenter state
  const navControllerId = ui.roomState?.navigationControllerUserId ?? null;
  const isPresenter = presents && !readOnlySurface && (
    navControllerId !== null ? navControllerId === identity.userId : identity.isHost
  );

  // Initial camera placement on hydration
  const didInitialPlaceRef = useRef(false);
  useEffect(() => {
    if (!hydrated || didInitialPlaceRef.current || viewport.width <= 0) return;
    didInitialPlaceRef.current = true;
    const idx = Math.max(0, doc.pages.findIndex((p) => p.id === doc.nav.pageId));
    setCamera(cameraForPage(idx, viewport, insets, doc.pages));
  }, [hydrated, viewport, insets, doc.pages, doc.nav.pageId]);

  // Follow presenter page changes when `following && !roam`
  const lastNavPageRef = useRef(doc.nav.pageId);
  useEffect(() => {
    if (!presents || isPresenter || !ui.following || doc.nav.roam) return;
    if (doc.nav.pageId !== lastNavPageRef.current) {
      lastNavPageRef.current = doc.nav.pageId;
      const idx = doc.pages.findIndex((p) => p.id === doc.nav.pageId);
      if (idx >= 0) {
        controller.patchUi({ activePageId: doc.nav.pageId });
        setCamera((curr) => cameraForPage(idx, viewport, insets, doc.pages, curr.zoom));
      }
    }
  }, [presents, isPresenter, ui.following, doc.nav.roam, doc.nav.pageId, doc.pages, viewport, insets, controller]);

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

  const navigateToPageIndex = useCallback(
    (index: number) => {
      const clamped = Math.max(0, Math.min(index, doc.pages.length - 1));
      const target = doc.pages[clamped];
      if (!target) return;
      controller.patchUi({ activePageId: target.id });
      setCamera((curr) => cameraForPage(clamped, viewport, insets, doc.pages, curr.zoom));
      if (presents && isPresenter) {
        controller.dispatchOp(
          { op: "nav.set", pageId: target.id, presenterId: identity.userId },
          { recordHistory: false },
        );
        onPagePresented?.(target.id);
      } else if (presents) {
        controller.patchUi({ following: false });
      }
    },
    [doc.pages, viewport, insets, controller, presents, isPresenter, identity.userId, onPagePresented],
  );

  // Wire BoardController canvas hooks
  useEffect(() => {
    controller.setCanvasHooks({
      navigateToPage: (pageId) => {
        const idx = doc.pages.findIndex((p) => p.id === pageId);
        if (idx >= 0) navigateToPageIndex(idx);
      },
      focusElements: (pageId, ids) => {
        const idx = doc.pages.findIndex((p) => p.id === pageId);
        if (idx >= 0) navigateToPageIndex(idx);
        controller.select(ids);
      },
      capturePagePng: async (pageId) => {
        const canvas = canvasMapRef.current.get(pageId);
        return canvas ? canvas.toDataURL("image/jpeg", 0.85) : null;
      },
    });
  }, [controller, doc.pages, navigateToPageIndex]);

  useImperativeHandle(
    ref,
    () => ({
      controller,
      focusElements: (pageId, ids) => controller.focusElements(pageId, ids),
      capturePagePng: (pageId) => controller.capturePagePng(pageId),
      getDocument: () => store.document,
      reconnect: (markTokenStale) => syncClientRef.current?.reconnectNow(markTokenStale),
    }),
    [controller, store],
  );

  // Image cache + automatic retry for /api/wb-assets/
  const resolveImage = useCallback(
    (src: string): HTMLImageElement | null => {
      const viewerUrl = buildWhiteboardAssetViewerUrl(src, whiteboardId);
      if (!viewerUrl) return null;
      const cached = imageCacheRef.current.get(viewerUrl);
      if (cached) return cached;
      const img = new Image();
      img.decoding = "async";
      let attempts = 0;
      img.onload = () => bumpRender();
      img.onerror = () => {
        if (attempts < 4) {
          attempts += 1;
          const delay = 500 * Math.pow(2, attempts - 1);
          setTimeout(() => {
            const sep = viewerUrl.includes("?") ? "&" : "?";
            img.src = `${viewerUrl}${sep}attempt=${attempts}`;
          }, delay);
        }
      };
      img.src = viewerUrl;
      imageCacheRef.current.set(viewerUrl, img);
      return img;
    },
    [whiteboardId, bumpRender],
  );

  // Pan & zoom interactions on the stage
  const panDragRef = useRef<{ startX: number; startY: number; origPanX: number; origPanY: number } | null>(null);

  const handleStageWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    e.preventDefault();
    const rect = rootRef.current?.getBoundingClientRect();
    const anchorX = rect ? e.clientX - rect.left : viewport.width / 2;
    const anchorY = rect ? e.clientY - rect.top : viewport.height / 2;
    if (presents && !isPresenter && ui.following) {
      controller.patchUi({ following: false });
    }
    if (e.ctrlKey || e.metaKey) {
      const factor = Math.exp(-e.deltaY * 0.004);
      setCamera((curr) =>
        zoomCameraAtPoint(curr, curr.zoom * factor, anchorX, anchorY, viewport, insets, doc.pages),
      );
    } else {
      setCamera((curr) => {
        const next = clampCamera(
          { panX: curr.panX - e.deltaX, panY: curr.panY - e.deltaY, zoom: curr.zoom },
          viewport,
          insets,
          doc.pages,
        );
        const pIdx = activePageIndexForCamera(next, viewport, insets, stack);
        if (pIdx >= 0 && doc.pages[pIdx] && doc.pages[pIdx].id !== ui.activePageId) {
          controller.patchUi({ activePageId: doc.pages[pIdx].id });
        }
        return next;
      });
    }
  };

  const handleStagePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button === 1 || ui.tool === "hand" || readOnlySurface) {
      e.currentTarget.setPointerCapture(e.pointerId);
      panDragRef.current = {
        startX: e.clientX,
        startY: e.clientY,
        origPanX: camera.panX,
        origPanY: camera.panY,
      };
      if (presents && !isPresenter && ui.following) {
        controller.patchUi({ following: false });
      }
    }
  };

  const handleStagePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = panDragRef.current;
    if (!drag) return;
    const next = clampCamera(
      {
        panX: drag.origPanX + (e.clientX - drag.startX),
        panY: drag.origPanY + (e.clientY - drag.startY),
        zoom: camera.zoom,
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
    if (!panDragRef.current) return;
    panDragRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  };

  // Keyboard shortcuts
  useEffect(() => {
    if (readOnlySurface) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (ui.editingElementId) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) {
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z") {
        e.preventDefault();
        if (e.shiftKey) store.redo();
        else store.undo();
        return;
      }
      if ((e.key === "Delete" || e.key === "Backspace") && ui.selectedIds.size > 0) {
        e.preventDefault();
        controller.deleteSelected();
        return;
      }
      if (!e.metaKey && !e.ctrlKey && !e.altKey && controller.canMutate) {
        const k = e.key.toLowerCase();
        if (k === "v") controller.patchUi({ tool: "select" });
        else if (k === "h") controller.patchUi({ tool: "hand" });
        else if (k === "p") controller.patchUi({ tool: "pen" });
        else if (k === "e") controller.patchUi({ tool: "eraser" });
        else if (k === "l") controller.patchUi({ tool: "laser" });
        else if (k === "t") controller.patchUi({ tool: "text" });
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [readOnlySurface, ui.editingElementId, ui.selectedIds.size, store, controller]);

  // Image file insertion helper
  const insertUploadedImage = useCallback(
    async (file: Blob, fileName?: string, targetPageId?: PageId) => {
      if (!uploadImage || !controller.canMutate) return;
      const taskId = `img_upload_${Date.now()}`;
      controller.setProgressTask({ id: taskId, label: "Uploading image…" }, taskId);
      try {
        const uploaded = await uploadImage(file, fileName);
        const pageId = targetPageId ?? ui.activePageId;
        const page = doc.pages.find((p) => p.id === pageId) ?? doc.pages[0];
        const natW = uploaded.width ?? 600;
        const natH = uploaded.height ?? 450;
        const scale = Math.min(1, (page.width * 0.7) / natW, (page.height * 0.7) / natH);
        const w = Math.max(40, Math.round(natW * scale));
        const h = Math.max(40, Math.round(natH * scale));
        const assetId = `asset_${crypto.randomUUID().slice(0, 12)}`;
        const elementId = `img_${crypto.randomUUID().slice(0, 12)}`;
        controller.insertElements(
          [
            {
              id: elementId,
              type: "image",
              pageId: page.id,
              zIndex: controller.topZIndex(page.id),
              x: Math.round((page.width - w) / 2),
              y: Math.round((page.height - h) / 2),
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
        controller.select([elementId]);
      } catch (error) {
        controller.showToast(
          error instanceof Error ? error.message : "Image upload failed",
          "error",
        );
      } finally {
        controller.setProgressTask(null, taskId);
      }
    },
    [uploadImage, controller, ui.activePageId, doc.pages],
  );

  // Snip tool handler
  const handleSnipCapture = useCallback(
    (page: PageRecord, rect: Rect, sourceCanvas: HTMLCanvasElement) => {
      if (!uploadImage) return;
      const sx = (rect.x / page.width) * sourceCanvas.width;
      const sy = (rect.y / page.height) * sourceCanvas.height;
      const sw = (rect.w / page.width) * sourceCanvas.width;
      const sh = (rect.h / page.height) * sourceCanvas.height;
      const out = document.createElement("canvas");
      out.width = Math.max(1, Math.round(sw));
      out.height = Math.max(1, Math.round(sh));
      const ctx = out.getContext("2d");
      if (!ctx) return;
      ctx.drawImage(sourceCanvas, sx, sy, sw, sh, 0, 0, out.width, out.height);
      out.toBlob((blob) => {
        if (blob) void insertUploadedImage(blob, "snip.png", page.id);
      }, "image/png");
    },
    [uploadImage, insertUploadedImage],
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
    const bounds = selectionBounds(selectedElements.filter((e) => e.pageId === pageId));
    if (!pageEntry || !bounds) return null;
    return {
      x: (pageEntry.x + bounds.x + bounds.w / 2) * camera.zoom + camera.panX,
      y: (pageEntry.y + bounds.y) * camera.zoom + camera.panY,
    };
  }, [selectedElements, ui.editingElementId, stack, camera]);

  const registerCanvas = useCallback((pageId: string, canvas: HTMLCanvasElement | null) => {
    if (canvas) canvasMapRef.current.set(pageId, canvas);
    else canvasMapRef.current.delete(pageId);
  }, []);

  const stepZoom = (dir: 1 | -1) => {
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
      <div
        {...stylex.props(styles.stage)}
        onWheel={handleStageWheel}
        onPointerDown={handleStagePointerDown}
        onPointerMove={handleStagePointerMove}
        onPointerUp={handleStagePointerUp}
        onPointerCancel={handleStagePointerUp}
      >
        <div {...stylex.props(styles.canvasLayer)}>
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
                  registerCanvas={registerCanvas}
                  readOnly={readOnlySurface}
                />
              );
            })}
          </div>
        </div>

        {showPageRail && (
          <WhiteboardPageRail
            pages={doc.pages}
            activePageId={ui.activePageId}
            controller={controller}
            canEdit={controller.canMutate}
          />
        )}

        {!readOnlySurface && (
          <>
            <WhiteboardToolbar
              controller={controller}
              chrome={chrome}
              onTriggerImageUpload={uploadImage ? () => fileInputRef.current?.click() : undefined}
              onTriggerPdfImport={onTriggerPdfImport}
            />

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
              onPrevPage={() => navigateToPageIndex(activePageIdx - 1)}
              onNextPage={() => navigateToPageIndex(activePageIdx + 1)}
              onAddPage={() => void controller.addPage(activePageIdx + 1)}
              onZoomIn={() => stepZoom(1)}
              onZoomOut={() => stepZoom(-1)}
              onZoomReset={() => setCamera(cameraForPage(activePageIdx, viewport, insets, doc.pages))}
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
