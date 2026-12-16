import type { ReactNode } from "react";
import {
  createPageRecord,
  pageElements,
  type BoardAsset,
  type BoardDocument,
  type BoardElement,
  type DashStyle,
  type ElementId,
  type PageId,
  type PageRecord,
  type ShapeKind,
  type TextAlign,
} from "@orbmeet/whiteboard-core/document";
import { generateKeyAfter, generateNKeysBetween } from "@orbmeet/whiteboard-core/fractional-index";
import type { AtomicBoardOp, BoardOp } from "@orbmeet/whiteboard-core/ops";
import { isDarkPageBackground, type PageBackground } from "@orbmeet/whiteboard-core/page-background";
import type { WhiteboardCapabilities } from "@orbmeet/whiteboard-core/whiteboard-jwt";
import type { EphemeralEvent, WhiteboardRoomState } from "@orbmeet/whiteboard-core/wire";
import type { EraserCursor, LiveLaser, LiveStroke, RemoteCursor } from "./renderer.ts";
import type { BoardStore } from "./store.ts";
import {
  buildAttachedLineSyncPatches,
  materializeLineGeometry,
  selectionBounds,
} from "./hit-test.ts";

export type BoardTool =
  | "select"
  | "hand"
  | "pen"
  | "highlighter"
  | "eraser"
  | "laser"
  | "shape"
  | "text"
  | "table"
  | "snip";

export interface BoardToast {
  id: string;
  message: string;
  tone?: "info" | "success" | "error";
}

export interface BoardProgressTask {
  id: string;
  label: string;
  progress?: number;
  onCancel?: () => void;
}

const MAX_REMOTE_STROKE_POINTS = 4_096;

interface TransformPatch {
  id: ElementId;
  x: number;
  y: number;
  w?: number;
  h?: number;
  rotation?: number;
  points?: Array<[number, number]>;
}

/**
 * Clean Extension / Plugin API.
 *
 * App-level features (Mathatic, MathInk, PDF Library, Orb quick-actions)
 * register declaratively here without monkey-patching canvas internals.
 */
export interface BoardInsertAction {
  id: string;
  label: string;
  description?: string;
  icon?: ReactNode;
  onSelect: (controller: BoardController) => void;
}

export interface BoardSelectionAction {
  id: string;
  label: string;
  icon?: ReactNode;
  isVisible: (selected: readonly BoardElement[], controller: BoardController) => boolean;
  onSelect: (selected: readonly BoardElement[], controller: BoardController) => void;
}

export interface BoardPageDecoration {
  id: string;
  render: (page: PageRecord, elements: readonly BoardElement[]) => ReactNode;
}

export interface BoardPlugin {
  id: string;
  insertActions?: readonly BoardInsertAction[];
  selectionActions?: readonly BoardSelectionAction[];
  pageDecorations?: readonly BoardPageDecoration[];
  topBarSlot?: (controller: BoardController) => ReactNode;
  emptyPageSlot?: (page: PageRecord, controller: BoardController) => ReactNode;
  overlaySlot?: (controller: BoardController) => ReactNode;
}

export interface BoardUiState {
  tool: BoardTool;
  shapeKind: ShapeKind;
  strokeColor: string;
  fillColor: string;
  strokeSize: number;
  dash: DashStyle;
  highlighterColor: string;
  penOnlyTouch: boolean;
  selectedIds: Set<ElementId>;
  editingElementId: ElementId | null;
  isTransforming: boolean;
  activePageId: PageId;
  capabilities: WhiteboardCapabilities;
  syncStatus: "connecting" | "online" | "offline" | "fatal";
  fatalReason: string | null;
  roomState: WhiteboardRoomState | null;
  following: boolean;
  pageRailOpen: boolean;
  toasts: BoardToast[];
  progressTasks: BoardProgressTask[];
}

export const BOARD_COLORS = [
  "#111827",
  "#dc2626",
  "#2563eb",
  "#16a34a",
  "#ea580c",
  "#7c3aed",
  "#db2777",
  "#ffffff",
] as const;

export const FILL_COLORS = [
  "transparent",
  "#ffffff",
  "#fef08a",
  "#dbeafe",
  "#dcfce7",
  "#fce7f3",
  "#ffedd5",
  "#f1f5f9",
] as const;

export const HIGHLIGHTER_COLORS = [
  "#facc15",
  "#4ade80",
  "#60a5fa",
  "#f472b6",
  "#fb923c",
] as const;

const REMOTE_CURSOR_COLORS = ["#2563eb", "#dc2626", "#16a34a", "#9333ea", "#ea580c", "#0891b2"];

function colorForUser(userId: string): string {
  let hash = 0;
  for (let i = 0; i < userId.length; i += 1) {
    hash = ((hash << 5) - hash + userId.charCodeAt(i)) | 0;
  }
  return REMOTE_CURSOR_COLORS[Math.abs(hash) % REMOTE_CURSOR_COLORS.length];
}

function applyTransformToElement(el: BoardElement, patch: TransformPatch): BoardElement {
  const next: Record<string, unknown> = {
    ...el,
    x: patch.x,
    y: patch.y,
    ...(patch.w !== undefined ? { w: patch.w } : {}),
    ...(patch.h !== undefined ? { h: patch.h } : {}),
    ...(patch.rotation !== undefined ? { rotation: patch.rotation } : {}),
  };
  if (patch.points !== undefined && el.type === "shape") {
    next.points = patch.points;
  }
  return next as BoardElement;
}

/**
 * Single per-board reactive controller owning UI state, ephemeral streams
 * (live ink, lasers, cursors, transient drag/resize/rotate previews),
 * clipboard, plugins, and high-level editing commands.
 */
interface TrackedRemoteStroke {
  sessionId: string;
  updatedAt: number;
  stroke: LiveStroke;
}

interface TrackedRemoteLaser {
  updatedAt: number;
  laser: LiveLaser;
}

interface TrackedRemoteCursor {
  updatedAt: number;
  cursor: RemoteCursor;
}

interface TrackedRemoteTransformPreview {
  pageId: PageId;
  updatedAt: number;
  transforms: Map<ElementId, TransformPatch>;
}

interface TrackedRemoteErasePreview {
  pageId: PageId;
  updatedAt: number;
  elementIds: Set<ElementId>;
}

const EPHEMERAL_STALE_TTL_MS = 12_000;

export class BoardController {
  readonly store: BoardStore;
  private state: BoardUiState;
  private readonly listeners = new Set<() => void>();
  private readonly ephemeralListeners = new Set<() => void>();
  private readonly resetListeners = new Set<() => void>();
  private readonly canvasInteractionListeners = new Set<() => void>();
  private readonly plugins = new Map<string, BoardPlugin>();
  private readonly remoteStrokes = new Map<string, TrackedRemoteStroke>();
  private readonly remoteLasers = new Map<string, TrackedRemoteLaser>();
  private readonly remoteCursors = new Map<string, TrackedRemoteCursor>();
  private readonly localLiveStrokes = new Map<string, LiveStroke>();
  private readonly localPreviewElements = new Map<ElementId, BoardElement>();
  private readonly localErasingIds = new Set<ElementId>();
  private readonly remoteTransformPreviews = new Map<string, TrackedRemoteTransformPreview>();
  private readonly remoteErasePreviews = new Map<string, TrackedRemoteErasePreview>();
  private ephemeralExpiryTimer: ReturnType<typeof setTimeout> | null = null;
  private localLaser: LiveLaser | null = null;
  private eraserCursor: EraserCursor | null = null;
  private bindingHighlight: BoardElement | null = null;
  private clipboard: BoardElement[] = [];
  private pendingNavigatePageId: PageId | null = null;

  private pageCaptureHandler: ((pageId: PageId) => Promise<string | null>) | null = null;
  private navigateToPageHandler: ((pageId: PageId) => void) | null = null;
  private focusElementsHandler: ((pageId: PageId, ids: readonly ElementId[]) => void) | null = null;
  private onAddPageRpc?: (afterPageNumber?: number) => Promise<{ pageId: PageId } | null>;
  private onToastExternal?: (message: string, tone?: "info" | "success" | "error") => void;

  constructor(
    store: BoardStore,
    options: {
      initialCapabilities?: WhiteboardCapabilities;
      initialPageRailOpen?: boolean;
      onAddPageRpc?: (afterPageNumber?: number) => Promise<{ pageId: PageId } | null>;
      onToast?: (message: string, tone?: "info" | "success" | "error") => void;
    } = {},
  ) {
    this.store = store;
    this.store.setHistoryFailureHandler((message) => this.showToast(message, "info"));
    this.onAddPageRpc = options.onAddPageRpc;
    this.onToastExternal = options.onToast;
    const caps = options.initialCapabilities ?? {
      canEditWhiteboard: false,
      canControlSurface: false,
      canManageWhiteboard: false,
    };
    this.state = {
      tool: caps.canEditWhiteboard ? "pen" : "hand",
      shapeKind: "rect",
      strokeColor: BOARD_COLORS[0],
      fillColor: "transparent",
      strokeSize: 3.5,
      dash: "solid",
      highlighterColor: HIGHLIGHTER_COLORS[0],
      penOnlyTouch: false,
      selectedIds: new Set(),
      editingElementId: null,
      isTransforming: false,
      activePageId: store.document.pages[0]?.id ?? "page_1",
      capabilities: caps,
      syncStatus: "online",
      fatalReason: null,
      roomState: null,
      following: true,
      pageRailOpen: options.initialPageRailOpen ?? false,
      toasts: [],
      progressTasks: [],
    };
    // Reconcile page removals, pending RPC page navigation, and deleted edited/selected elements.
    let previousPages = store.document.pages;
    store.subscribe((doc) => {
      const { pages, elements } = doc;
      const patch: Partial<BoardUiState> = {};

      if (this.pendingNavigatePageId && pages.some((page) => page.id === this.pendingNavigatePageId)) {
        const targetId = this.pendingNavigatePageId;
        this.pendingNavigatePageId = null;
        previousPages = pages;
        this.navigateToPage(targetId);
        return;
      }

      if (pages !== previousPages) {
        const before = previousPages;
        previousPages = pages;
        const active = this.state.activePageId;
        if (pages.length && !pages.some(page => page.id === active)) {
          const index = Math.max(0, before.findIndex(page => page.id === active));
          patch.activePageId = pages[Math.min(index, pages.length - 1)].id;
        }
      }

      if (this.state.editingElementId && !Object.hasOwn(elements, this.state.editingElementId)) {
        patch.editingElementId = null;
      }

      if (this.state.selectedIds.size > 0) {
        let pruned = false;
        const remaining = new Set<ElementId>();
        for (const id of this.state.selectedIds) {
          if (Object.hasOwn(elements, id)) remaining.add(id);
          else pruned = true;
        }
        if (pruned) patch.selectedIds = remaining;
      }

      if (Object.keys(patch).length > 0) {
        this.patchUi(patch);
      }
    });
  }

  setHostCallbacks(callbacks: {
    onAddPageRpc?: (afterPageNumber?: number) => Promise<{ pageId: PageId } | null>;
    onToast?: (message: string, tone?: "info" | "success" | "error") => void;
  }): void {
    this.onAddPageRpc = callbacks.onAddPageRpc;
    this.onToastExternal = callbacks.onToast;
  }

  get ui(): BoardUiState { return this.state; }
  get document(): BoardDocument { return this.store.document; }
  get canEdit(): boolean { return this.state.capabilities.canEditWhiteboard; }
  get canMutate(): boolean {
    return (
      this.state.capabilities.canEditWhiteboard
      && this.state.syncStatus !== "fatal"
      && (this.state.syncStatus === "online" || this.store.hydrated)
    );
  }

  subscribeReset(listener: () => void): () => void {
    this.resetListeners.add(listener);
    return () => this.resetListeners.delete(listener);
  }

  subscribeCanvasInteraction(listener: () => void): () => void {
    this.canvasInteractionListeners.add(listener);
    return () => this.canvasInteractionListeners.delete(listener);
  }

  /** Notify HUD surfaces (e.g. open toolbar popovers) that the user began interacting with the canvas. */
  notifyCanvasInteraction(): void {
    for (const fn of this.canvasInteractionListeners) fn();
  }

  /** Notify active input surfaces (e.g. `PageView`) to abort any in-flight gesture after a board reset. */
  notifyDocumentReset(): void {
    this.clearLocalPreviews();
    this.clearLocalErasingIds();
    this.setLocalLiveStroke(null);
    this.setLocalLaser(null);
    this.setEraserCursor(null);
    this.setBindingHighlight(null);
    if (this.state.isTransforming) {
      this.patchUi({ isTransforming: false });
    }
    for (const fn of this.resetListeners) fn();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  subscribeEphemeral(listener: () => void): () => void {
    this.ephemeralListeners.add(listener);
    return () => this.ephemeralListeners.delete(listener);
  }

  private emit(): void {
    for (const fn of this.listeners) fn();
  }

  private emitEphemeral(): void {
    for (const fn of this.ephemeralListeners) fn();
  }

  patchUi(patch: Partial<BoardUiState>): void {
    const next: BoardUiState = { ...this.state, ...patch };
    const explicitTool = patch.tool;

    // Enforce the core Tool <-> Selection state machine invariant:
    // 1. Switching to any tool other than "select" immediately clears selection,
    //    inline editing, and transform state so select-mode chrome can never leak.
    // 2. Selecting elements or entering inline editing promotes the active tool to "select".
    if (explicitTool !== undefined && explicitTool !== "select") {
      next.selectedIds = new Set();
      next.editingElementId = null;
      next.isTransforming = false;
    } else if (
      (patch.selectedIds !== undefined && patch.selectedIds.size > 0)
      || (patch.editingElementId !== undefined && patch.editingElementId !== null)
    ) {
      next.tool = "select";
    }

    if (next.tool !== "select" && (next.selectedIds.size > 0 || next.editingElementId !== null || next.isTransforming)) {
      next.selectedIds = new Set();
      next.editingElementId = null;
      next.isTransforming = false;
    }

    if (next.tool !== "eraser" && this.eraserCursor !== null) {
      this.eraserCursor = null;
      this.emitEphemeral();
    }

    const toolChanged = next.tool !== this.state.tool;
    this.state = next;
    if (toolChanged) {
      for (const fn of this.resetListeners) fn();
    }
    this.emit();
  }

  /** Switch the active board tool cleanly, enforcing selection/cursor/gesture cleanup. */
  setTool(tool: BoardTool, options?: { shapeKind?: ShapeKind }): void {
    this.patchUi({
      tool,
      ...(options?.shapeKind ? { shapeKind: options.shapeKind } : {}),
      ...(tool !== "select" ? { selectedIds: new Set(), editingElementId: null, isTransforming: false } : {}),
    });
  }

  setTransforming(active: boolean): void {
    if (this.state.isTransforming === active) return;
    this.patchUi({ isTransforming: active });
  }

  // --- Plugin Registry ------------------------------------------------------

  registerPlugin(plugin: BoardPlugin): () => void {
    this.plugins.set(plugin.id, plugin);
    this.emit();
    return () => {
      this.plugins.delete(plugin.id);
      this.emit();
    };
  }

  getPlugins(): BoardPlugin[] {
    return [...this.plugins.values()];
  }

  // --- Handler Hooks (wired by canvas shell) --------------------------------

  setCanvasHooks(hooks: {
    capturePagePng?: (pageId: PageId) => Promise<string | null>;
    navigateToPage?: (pageId: PageId) => void;
    focusElements?: (pageId: PageId, ids: readonly ElementId[]) => void;
  }): void {
    this.pageCaptureHandler = hooks.capturePagePng ?? null;
    this.navigateToPageHandler = hooks.navigateToPage ?? null;
    this.focusElementsHandler = hooks.focusElements ?? null;
  }

  // --- Permissions & Sync Lifecycle -----------------------------------------

  setCapabilities(capabilities: WhiteboardCapabilities): void {
    const prevCanEdit = this.state.capabilities.canEditWhiteboard;
    const nextTool = !capabilities.canEditWhiteboard
      ? "hand"
      : (!prevCanEdit && this.state.tool === "hand" ? "pen" : this.state.tool);
    this.patchUi({
      capabilities,
      tool: nextTool,
      ...(!capabilities.canEditWhiteboard ? { selectedIds: new Set(), editingElementId: null } : {}),
    });
  }

  setSyncStatus(syncStatus: BoardUiState["syncStatus"], fatalReason?: string): void {
    this.patchUi({ syncStatus, fatalReason: fatalReason ?? null });
  }

  setRoomState(roomState: WhiteboardRoomState): void {
    this.patchUi({ roomState });
  }

  // --- Ephemeral & Transient Gesture Preview State --------------------------

  setLocalLiveStroke(stroke: LiveStroke | null, key = "local"): void {
    if (stroke) this.localLiveStrokes.set(key, stroke);
    else this.localLiveStrokes.delete(key);
    this.emitEphemeral();
  }

  setLocalLaser(laser: LiveLaser | null): void {
    this.localLaser = laser;
    this.emitEphemeral();
  }

  setEraserCursor(cursor: EraserCursor | null): void {
    this.eraserCursor = cursor;
    this.emitEphemeral();
  }

  getEraserCursor(): EraserCursor | null {
    return this.eraserCursor;
  }

  setBindingHighlight(target: BoardElement | null): void {
    if (this.bindingHighlight?.id === target?.id) return;
    this.bindingHighlight = target;
    this.emitEphemeral();
  }

  getBindingHighlight(): BoardElement | null {
    return this.bindingHighlight;
  }

  /** Set transient local preview elements (drag/resize/rotate/shape-draw) without committing ops. */
  setLocalPreviews(elements: readonly BoardElement[]): void {
    this.localPreviewElements.clear();
    for (const el of elements) {
      this.localPreviewElements.set(el.id, el);
    }
    this.emitEphemeral();
  }

  clearLocalPreviews(): void {
    if (this.localPreviewElements.size === 0) return;
    this.localPreviewElements.clear();
    this.emitEphemeral();
  }

  setLocalErasingIds(ids: readonly ElementId[]): void {
    this.localErasingIds.clear();
    for (const id of ids) this.localErasingIds.add(id);
    this.emitEphemeral();
  }

  clearLocalErasingIds(): void {
    if (this.localErasingIds.size === 0) return;
    this.localErasingIds.clear();
    this.emitEphemeral();
  }

  /** Effective preview override map for a page (local gesture previews win over remote previews). */
  getPreviewOverridesForPage(pageId: PageId): Map<ElementId, BoardElement> {
    const now = Date.now();
    const map = new Map<ElementId, BoardElement>();
    const doc = this.store.document;
    for (const [sid, entry] of this.remoteTransformPreviews) {
      if (now - entry.updatedAt > EPHEMERAL_STALE_TTL_MS) {
        this.remoteTransformPreviews.delete(sid);
        continue;
      }
      if (entry.pageId !== pageId) continue;
      for (const [id, patch] of entry.transforms) {
        const base = doc.elements[id];
        if (base && base.pageId === pageId) {
          map.set(id, applyTransformToElement(base, patch));
        }
      }
    }
    for (const [id, el] of this.localPreviewElements) {
      if (el.pageId === pageId) {
        map.set(id, el);
      }
    }
    return map;
  }

  getHiddenStaticIdsForPage(pageId: PageId): Set<ElementId> {
    const now = Date.now();
    const hidden = new Set<ElementId>();
    for (const [id, el] of this.localPreviewElements) {
      if (el.pageId === pageId) hidden.add(id);
    }
    for (const id of this.localErasingIds) {
      if (this.store.document.elements[id]?.pageId === pageId) hidden.add(id);
    }
    for (const [sid, entry] of this.remoteTransformPreviews) {
      if (now - entry.updatedAt > EPHEMERAL_STALE_TTL_MS) {
        this.remoteTransformPreviews.delete(sid);
        continue;
      }
      if (entry.pageId !== pageId) continue;
      for (const id of entry.transforms.keys()) hidden.add(id);
    }
    for (const [sid, entry] of this.remoteErasePreviews) {
      if (now - entry.updatedAt > EPHEMERAL_STALE_TTL_MS) {
        this.remoteErasePreviews.delete(sid);
        continue;
      }
      if (entry.pageId !== pageId) continue;
      for (const id of entry.elementIds) hidden.add(id);
    }
    return hidden;
  }

  /** Clear all remote ephemeral overlays (called on reconnect/restore). */
  clearAllRemoteEphemeral(): void {
    const changed =
      this.remoteCursors.size > 0
      || this.remoteLasers.size > 0
      || this.remoteTransformPreviews.size > 0
      || this.remoteErasePreviews.size > 0
      || this.remoteStrokes.size > 0;
    this.remoteCursors.clear();
    this.remoteLasers.clear();
    this.remoteTransformPreviews.clear();
    this.remoteErasePreviews.clear();
    this.remoteStrokes.clear();
    this.clearEphemeralExpiryTimer();
    if (changed) this.emitEphemeral();
  }

  private clearEphemeralExpiryTimer(): void {
    if (this.ephemeralExpiryTimer !== null) {
      clearTimeout(this.ephemeralExpiryTimer);
      this.ephemeralExpiryTimer = null;
    }
  }

  private scheduleEphemeralExpiryCheck(): void {
    this.clearEphemeralExpiryTimer();
    let earliest = Number.POSITIVE_INFINITY;
    for (const entry of this.remoteTransformPreviews.values()) earliest = Math.min(earliest, entry.updatedAt);
    for (const entry of this.remoteErasePreviews.values()) earliest = Math.min(earliest, entry.updatedAt);
    for (const entry of this.remoteStrokes.values()) earliest = Math.min(earliest, entry.updatedAt);
    for (const entry of this.remoteLasers.values()) earliest = Math.min(earliest, entry.updatedAt);
    if (!Number.isFinite(earliest)) return;
    const delayMs = Math.max(50, earliest + EPHEMERAL_STALE_TTL_MS - Date.now() + 25);
    this.ephemeralExpiryTimer = setTimeout(() => {
      this.ephemeralExpiryTimer = null;
      const now = Date.now();
      let pruned = false;
      for (const [sid, entry] of this.remoteTransformPreviews) {
        if (now - entry.updatedAt > EPHEMERAL_STALE_TTL_MS) {
          this.remoteTransformPreviews.delete(sid);
          pruned = true;
        }
      }
      for (const [sid, entry] of this.remoteErasePreviews) {
        if (now - entry.updatedAt > EPHEMERAL_STALE_TTL_MS) {
          this.remoteErasePreviews.delete(sid);
          pruned = true;
        }
      }
      for (const [id, entry] of this.remoteStrokes) {
        if (now - entry.updatedAt > EPHEMERAL_STALE_TTL_MS) {
          this.remoteStrokes.delete(id);
          pruned = true;
        }
      }
      for (const [sid, entry] of this.remoteLasers) {
        if (now - entry.updatedAt > EPHEMERAL_STALE_TTL_MS) {
          this.remoteLasers.delete(sid);
          pruned = true;
        }
      }
      if (pruned) this.emitEphemeral();
      this.scheduleEphemeralExpiryCheck();
    }, delayMs);
  }

  /** Clear all ephemeral overlays (cursor, laser, live strokes, transforms, erases) for a departed peer. */
  clearPeerEphemeral(sessionId: string): void {
    let changed = false;
    if (this.remoteCursors.delete(sessionId)) changed = true;
    if (this.remoteLasers.delete(sessionId)) changed = true;
    if (this.remoteTransformPreviews.delete(sessionId)) changed = true;
    if (this.remoteErasePreviews.delete(sessionId)) changed = true;
    for (const [strokeId, tracked] of this.remoteStrokes) {
      if (tracked.sessionId === sessionId) {
        this.remoteStrokes.delete(strokeId);
        changed = true;
      }
    }
    if (changed) this.emitEphemeral();
  }

  /** Drop remote live stroke/transform/erase previews whose committed op just arrived. */
  reconcileCommittedOp(op: BoardOp): void {
    const subs = op.op === "batch" ? op.ops : [op];
    let changed = false;
    const touchedIds = new Set<ElementId>();
    const clearedPages = new Set<PageId>();
    for (const sub of subs) {
      if (sub.op === "element.upsert") {
        if (this.remoteStrokes.delete(sub.element.id)) changed = true;
        touchedIds.add(sub.element.id);
      } else if (sub.op === "element.patch") {
        touchedIds.add(sub.elementId);
      } else if (sub.op === "element.delete") {
        for (const id of sub.elementIds) touchedIds.add(id);
      } else if (sub.op === "page.clear" || sub.op === "page.delete") {
        clearedPages.add(sub.pageId);
      }
    }
    if (touchedIds.size > 0 || clearedPages.size > 0) {
      for (const [sid, entry] of this.remoteTransformPreviews) {
        if (clearedPages.has(entry.pageId)) {
          this.remoteTransformPreviews.delete(sid);
          changed = true;
          continue;
        }
        for (const id of touchedIds) {
          if (entry.transforms.delete(id)) changed = true;
        }
        if (entry.transforms.size === 0) {
          this.remoteTransformPreviews.delete(sid);
        }
      }
      for (const [sid, entry] of this.remoteErasePreviews) {
        if (clearedPages.has(entry.pageId)) {
          this.remoteErasePreviews.delete(sid);
          changed = true;
          continue;
        }
        for (const id of touchedIds) {
          if (entry.elementIds.delete(id)) changed = true;
        }
        if (entry.elementIds.size === 0) {
          this.remoteErasePreviews.delete(sid);
        }
      }
    }
    if (changed) this.emitEphemeral();
  }

  applyRemoteEphemeral(
    sessionId: string,
    userId: string,
    userName: string,
    event: EphemeralEvent,
  ): void {
    const now = Date.now();
    switch (event.kind) {
      case "presenter.view":
        // Camera follow is handled directly by SyncedWhiteboard; keep remote cursor state untouched.
        break;
      case "presence":
        if (event.active && event.cursor) {
          this.remoteCursors.set(sessionId, {
            updatedAt: now,
            cursor: {
              sessionId,
              userId,
              userName,
              pageId: event.pageId,
              x: event.cursor.x,
              y: event.cursor.y,
              color: colorForUser(userId),
            },
          });
        } else {
          this.remoteCursors.delete(sessionId);
        }
        this.emitEphemeral();
        break;
      case "laser":
        if (event.active && event.points.length > 0) {
          this.remoteLasers.set(sessionId, {
            updatedAt: now,
            laser: {
              sessionId,
              pageId: event.pageId,
              color: event.color ?? "#ef4444",
              points: event.points,
            },
          });
        } else {
          this.remoteLasers.delete(sessionId);
        }
        this.emitEphemeral();
        break;
      case "stroke.start":
        this.remoteStrokes.set(event.strokeId, {
          sessionId,
          updatedAt: now,
          stroke: {
            strokeId: event.strokeId,
            pageId: event.pageId,
            tool: event.tool,
            color: event.color,
            size: event.size,
            opacity: event.opacity,
            points: [event.point],
          },
        });
        this.emitEphemeral();
        break;
      case "stroke.points": {
        const existing = this.remoteStrokes.get(event.strokeId);
        if (existing && existing.sessionId === sessionId) {
          const remaining = MAX_REMOTE_STROKE_POINTS - existing.stroke.points.length;
          if (remaining > 0) {
            existing.stroke.points.push(...event.points.slice(0, remaining));
          }
          existing.updatedAt = now;
          this.emitEphemeral();
        }
        break;
      }
      case "stroke.end": {
        const existing = this.remoteStrokes.get(event.strokeId);
        if (existing && existing.sessionId === sessionId) {
          this.remoteStrokes.delete(event.strokeId);
          this.emitEphemeral();
        }
        break;
      }
      case "transform.preview":
        if (event.active && event.transforms.length > 0) {
          const map = new Map<ElementId, TransformPatch>();
          for (const t of event.transforms) map.set(t.id, t);
          this.remoteTransformPreviews.set(sessionId, { pageId: event.pageId, updatedAt: now, transforms: map });
        } else {
          this.remoteTransformPreviews.delete(sessionId);
        }
        this.scheduleEphemeralExpiryCheck();
        this.emitEphemeral();
        break;
      case "erase.preview":
        if (event.active && event.elementIds.length > 0) {
          this.remoteErasePreviews.set(sessionId, {
            pageId: event.pageId,
            updatedAt: now,
            elementIds: new Set(event.elementIds),
          });
        } else {
          this.remoteErasePreviews.delete(sessionId);
        }
        this.scheduleEphemeralExpiryCheck();
        this.emitEphemeral();
        break;
    }
  }

  getLiveStrokesForPage(pageId: PageId): LiveStroke[] {
    const now = Date.now();
    const out: LiveStroke[] = [];
    for (const [id, entry] of this.remoteStrokes) {
      if (now - entry.updatedAt > EPHEMERAL_STALE_TTL_MS) {
        this.remoteStrokes.delete(id);
        continue;
      }
      if (entry.stroke.pageId === pageId) out.push(entry.stroke);
    }
    for (const s of this.localLiveStrokes.values()) if (s.pageId === pageId) out.push(s);
    return out;
  }

  getLiveLasersForPage(pageId: PageId): LiveLaser[] {
    const now = Date.now();
    const out: LiveLaser[] = [];
    for (const [sid, entry] of this.remoteLasers) {
      if (now - entry.updatedAt > EPHEMERAL_STALE_TTL_MS) {
        this.remoteLasers.delete(sid);
        continue;
      }
      if (entry.laser.pageId === pageId) out.push(entry.laser);
    }
    if (this.localLaser && this.localLaser.pageId === pageId) out.push(this.localLaser);
    return out;
  }

  getRemoteCursorsForPage(pageId: PageId): RemoteCursor[] {
    const now = Date.now();
    const out: RemoteCursor[] = [];
    for (const [sid, entry] of this.remoteCursors) {
      if (now - entry.updatedAt > EPHEMERAL_STALE_TTL_MS) {
        this.remoteCursors.delete(sid);
        continue;
      }
      if (entry.cursor.pageId === pageId) out.push(entry.cursor);
    }
    return out;
  }

  // --- Selection, Clipboard, Z-Order & High-Level Commands ------------------

  select(ids: readonly ElementId[]): void {
    const next = new Set(ids);
    this.patchUi({
      ...(next.size > 0 ? { tool: "select" as const } : {}),
      selectedIds: next,
      editingElementId: null,
    });
  }

  clearSelection(): void {
    if (this.state.selectedIds.size === 0 && !this.state.editingElementId && !this.state.isTransforming) return;
    this.patchUi({ selectedIds: new Set(), editingElementId: null, isTransforming: false });
  }

  getSelectedElements(): BoardElement[] {
    const out: BoardElement[] = [];
    for (const id of this.state.selectedIds) {
      const el = this.store.document.elements[id];
      if (el) out.push(el);
    }
    return out;
  }

  topZIndex(pageId: PageId): string {
    const els = pageElements(this.store.document, pageId);
    const last = els[els.length - 1];
    return generateKeyAfter(last?.zIndex ?? null);
  }

  /** Generate `count` strictly ascending z-indices above everything on `pageId`. */
  nextZIndices(pageId: PageId, count: number): string[] {
    const out: string[] = [];
    let cursor: string | null = pageElements(this.store.document, pageId).at(-1)?.zIndex ?? null;
    for (let i = 0; i < count; i += 1) {
      cursor = generateKeyAfter(cursor);
      out.push(cursor);
    }
    return out;
  }

  dispatchOp(op: BoardOp, options?: { recordHistory?: boolean }): boolean {
    if (!this.canMutate && op.op !== "nav.set") return false;
    return this.store.dispatch(op, options);
  }

  insertElements(elements: readonly BoardElement[], assets: readonly BoardAsset[] = []): boolean {
    const ops: AtomicBoardOp[] = [
      ...assets.map((asset): AtomicBoardOp => ({ op: "asset.upsert", asset })),
      ...elements.map((element): AtomicBoardOp => ({ op: "element.upsert", element })),
    ];
    if (ops.length === 0) return false;
    return this.dispatchOp(ops.length === 1 ? ops[0] : { op: "batch", ops });
  }

  replaceElements(deleteIds: readonly ElementId[], insert: readonly BoardElement[]): boolean {
    const deleteSet = new Set(deleteIds);
    const ops: AtomicBoardOp[] = buildAttachedLineSyncPatches(this.store.document, deleteSet, {
      detachIds: deleteSet,
      skipIds: deleteSet,
    });
    if (deleteIds.length > 0) ops.push({ op: "element.delete", elementIds: [...deleteIds] });
    for (const el of insert) ops.push({ op: "element.upsert", element: el });
    if (ops.length === 0) return false;
    const ok = this.dispatchOp(ops.length === 1 ? ops[0] : { op: "batch", ops });
    if (ok) this.select(insert.map((e) => e.id));
    return ok;
  }

  deleteElements(elementIds: readonly ElementId[]): boolean {
    const ids = [...new Set(elementIds)];
    if (ids.length === 0) return false;
    const deleteSet = new Set(ids);
    const ops: AtomicBoardOp[] = [
      ...buildAttachedLineSyncPatches(this.store.document, deleteSet, {
        detachIds: deleteSet,
        skipIds: deleteSet,
      }),
      { op: "element.delete", elementIds: ids },
    ];
    return this.dispatchOp(ops.length === 1 ? ops[0] : { op: "batch", ops });
  }

  deleteSelected(): boolean {
    const ids = this.getSelectedElements()
      .filter((el) => !el.locked)
      .map((el) => el.id);
    if (ids.length === 0) return false;
    const ok = this.deleteElements(ids);
    if (ok) this.clearSelection();
    return ok;
  }

  duplicateSelected(offset = 24): boolean {
    const selected = this.getSelectedElements()
      .filter((el) => !el.locked)
      .sort((a, b) => (a.zIndex < b.zIndex ? -1 : a.zIndex > b.zIndex ? 1 : 0));
    if (selected.length === 0) return false;
    const doc = this.store.document;
    const byPage = new Map<PageId, BoardElement[]>();
    for (const el of selected) {
      const list = byPage.get(el.pageId) ?? [];
      list.push(el);
      byPage.set(el.pageId, list);
    }
    const idMap = new Map(
      selected.map((el) => [el.id, `${el.type.slice(0, 3)}_${crypto.randomUUID().slice(0, 12)}`]),
    );
    const clones: BoardElement[] = [];
    for (const [pageId, group] of byPage) {
      const zs = this.nextZIndices(pageId, group.length);
      for (let i = 0; i < group.length; i += 1) {
        const el = group[i];
        const cloned = structuredClone(el);
        cloned.id = idMap.get(el.id)!;
        cloned.zIndex = zs[i];
        if (el.type === "shape" && cloned.type === "shape" && (cloned.kind === "line" || cloned.kind === "arrow")) {
          const geom = materializeLineGeometry(doc, el);
          cloned.x = geom.x + offset;
          cloned.y = geom.y + offset;
          cloned.w = geom.w;
          cloned.h = geom.h;
          cloned.points = geom.points;
          for (const key of ["startBinding", "endBinding"] as const) {
            const binding = cloned[key];
            const remapped = binding && idMap.get(binding.elementId);
            if (binding && remapped) binding.elementId = remapped;
            else delete cloned[key];
          }
        } else {
          cloned.x = el.x + offset;
          cloned.y = el.y + offset;
        }
        clones.push(cloned);
      }
    }
    const ok = this.insertElements(clones);
    if (ok) this.select(clones.map((c) => c.id));
    return ok;
  }

  copySelected(): number {
    const selected = this.getSelectedElements()
      .filter((el) => !el.locked)
      .sort((a, b) => (a.zIndex < b.zIndex ? -1 : a.zIndex > b.zIndex ? 1 : 0));
    if (selected.length === 0) return 0;
    const doc = this.store.document;
    this.clipboard = selected.map((el) => {
      const cloned = structuredClone(el);
      if (el.type === "shape" && cloned.type === "shape" && (cloned.kind === "line" || cloned.kind === "arrow")) {
        const geom = materializeLineGeometry(doc, el);
        cloned.x = geom.x;
        cloned.y = geom.y;
        cloned.w = geom.w;
        cloned.h = geom.h;
        cloned.points = geom.points;
      }
      return cloned;
    });
    return this.clipboard.length;
  }

  get copiedElements(): readonly BoardElement[] {
    return this.clipboard;
  }

  pasteClipboard(targetPageId?: PageId, center?: { x: number; y: number }): boolean {
    if (!this.canMutate || this.clipboard.length === 0) return false;
    const pageId = targetPageId ?? this.state.activePageId;
    const page = this.store.document.pages.find((p) => p.id === pageId);
    if (!page) return false;
    const bounds = selectionBounds(this.clipboard)!;
    const x = center ? center.x - bounds.w / 2 : bounds.x + 28;
    const y = center ? center.y - bounds.h / 2 : bounds.y + 28;
    const dx = Math.max(0, Math.min(page.width - bounds.w, x)) - bounds.x;
    const dy = Math.max(0, Math.min(page.height - bounds.h, y)) - bounds.y;
    const zs = this.nextZIndices(page.id, this.clipboard.length);
    const ids = new Map(this.clipboard.map(el => [el.id, `${el.type.slice(0, 3)}_${crypto.randomUUID().slice(0, 12)}`]));
    const pasted: BoardElement[] = this.clipboard.map((el, i) => {
      const clone = structuredClone(el);
      clone.id = ids.get(el.id)!;
      clone.pageId = page.id;
      clone.zIndex = zs[i];
      clone.x += dx;
      clone.y += dy;
      if (clone.type === "shape") {
        for (const key of ["startBinding", "endBinding"] as const) {
          const binding = clone[key];
          const target = binding && ids.get(binding.elementId);
          if (binding && target) binding.elementId = target;
          else delete clone[key];
        }
      }
      return clone;
    });
    const ok = this.insertElements(pasted);
    if (ok) {
      this.select(pasted.map((e) => e.id));
      if (!center) this.clipboard = pasted.map((e) => structuredClone(e));
    }
    return ok;
  }

  nudgeSelected(dx: number, dy: number): boolean {
    const selected = this.getSelectedElements().filter((el) => !el.locked);
    if (selected.length === 0) return false;
    const overrides = new Map<string, BoardElement>();
    const movedIds = new Set<string>();
    const ops: AtomicBoardOp[] = selected.map((el) => {
      movedIds.add(el.id);
      overrides.set(el.id, { ...el, x: el.x + dx, y: el.y + dy });
      return {
        op: "element.patch",
        elementId: el.id,
        patch: { x: el.x + dx, y: el.y + dy },
      };
    });
    ops.push(
      ...buildAttachedLineSyncPatches(this.store.document, movedIds, {
        overrides,
        skipIds: movedIds,
      }),
    );
    return this.dispatchOp(ops.length === 1 ? ops[0] : { op: "batch", ops });
  }

  updateSelectedStyle(style: {
    color?: string;
    fillColor?: string;
    strokeWidth?: number;
    dash?: DashStyle;
    opacity?: number;
    fontSize?: number;
    align?: TextAlign;
  }): boolean {
    const selected = this.getSelectedElements().filter((el) => !el.locked);
    if (selected.length === 0) return false;
    const ops: AtomicBoardOp[] = [];
    for (const el of selected) {
      const patch: Record<string, unknown> = {};
      if (el.type === "stroke") {
        if (style.color !== undefined) patch.color = style.color;
        if (style.strokeWidth !== undefined) patch.size = Math.max(1, style.strokeWidth);
        if (style.opacity !== undefined) patch.opacity = style.opacity;
      } else if (el.type === "shape") {
        if (style.color !== undefined) patch.strokeColor = style.color;
        if (style.fillColor !== undefined) patch.fillColor = style.fillColor;
        if (style.strokeWidth !== undefined) patch.strokeWidth = style.strokeWidth;
        if (style.dash !== undefined) patch.dash = style.dash;
        if (style.opacity !== undefined) patch.opacity = style.opacity;
        if (style.fontSize !== undefined) patch.fontSize = style.fontSize;
      } else if (el.type === "text") {
        if (style.color !== undefined) patch.color = style.color;
        if (style.fontSize !== undefined) patch.fontSize = style.fontSize;
        if (style.align !== undefined) patch.align = style.align;
      } else if (el.type === "table") {
        if (style.color !== undefined) patch.color = style.color;
      } else if (el.type === "image") {
        if (style.opacity !== undefined) patch.opacity = style.opacity;
      }
      if (Object.keys(patch).length > 0) {
        ops.push({ op: "element.patch", elementId: el.id, patch });
      }
    }
    if (ops.length === 0) return false;
    return this.dispatchOp(ops.length === 1 ? ops[0] : { op: "batch", ops });
  }

  bringSelectedToFront(): boolean {
    const selected = this.getSelectedElements().filter((el) => !el.locked);
    if (selected.length === 0) return false;
    const byPage = new Map<PageId, BoardElement[]>();
    for (const el of selected) {
      const list = byPage.get(el.pageId) ?? [];
      list.push(el);
      byPage.set(el.pageId, list);
    }
    const ops: AtomicBoardOp[] = [];
    for (const [pageId, group] of byPage) {
      // Preserve existing relative stacking order
      group.sort((a, b) => (a.zIndex < b.zIndex ? -1 : a.zIndex > b.zIndex ? 1 : a.id < b.id ? -1 : 1));
      const zs = this.nextZIndices(pageId, group.length);
      for (let i = 0; i < group.length; i += 1) {
        ops.push({ op: "element.patch", elementId: group[i].id, patch: { zIndex: zs[i] } });
      }
    }
    return this.dispatchOp(ops.length === 1 ? ops[0] : { op: "batch", ops });
  }

  sendSelectedToBack(): boolean {
    const selected = this.getSelectedElements().filter((el) => !el.locked);
    if (selected.length === 0) return false;
    const byPage = new Map<PageId, BoardElement[]>();
    for (const el of selected) {
      const list = byPage.get(el.pageId) ?? [];
      list.push(el);
      byPage.set(el.pageId, list);
    }
    const ops: AtomicBoardOp[] = [];
    for (const [pageId, group] of byPage) {
      group.sort((a, b) => (a.zIndex < b.zIndex ? -1 : a.zIndex > b.zIndex ? 1 : a.id < b.id ? -1 : 1));
      const selectedSet = new Set(group.map((e) => e.id));
      const ordered = pageElements(this.store.document, pageId);
      // Keep PDF page background images at the very bottom
      const lastBg = [...ordered].reverse().find((el) => el.type === "image" && el.isPageBackground);
      const lowerBound = lastBg?.zIndex ?? null;
      const firstRemaining = ordered.find(
        (el) =>
          !selectedSet.has(el.id)
          && !(el.type === "image" && el.isPageBackground)
          && (lowerBound === null || el.zIndex > lowerBound),
      );
      const upperBound = firstRemaining?.zIndex ?? null;
      const zs = generateNKeysBetween(lowerBound, upperBound, group.length);
      for (let i = 0; i < group.length; i += 1) {
        ops.push({ op: "element.patch", elementId: group[i].id, patch: { zIndex: zs[i] } });
      }
    }
    return this.dispatchOp(ops.length === 1 ? ops[0] : { op: "batch", ops });
  }

  async addPage(afterPageNumber?: number): Promise<PageId | null> {
    if (!this.canMutate) return null;
    if (this.onAddPageRpc) {
      try {
        const res = await this.onAddPageRpc(afterPageNumber);
        if (res) {
          this.navigateToPageWhenReady(res.pageId);
          return res.pageId;
        }
        return null;
      } catch (error) {
        this.showToast(error instanceof Error ? error.message : "Could not add page", "error");
        return null;
      }
    }
    const pages = this.store.document.pages;
    const insertIdx = afterPageNumber !== undefined
      ? Math.max(0, Math.min(afterPageNumber, pages.length))
      : pages.length;
    const pageId = `page_${crypto.randomUUID().slice(0, 12)}`;
    const bg = pages[Math.max(0, insertIdx - 1)]?.background ?? "white";
    const page = createPageRecord({ id: pageId, name: `Page ${insertIdx + 1}`, background: bg });
    const ok = this.dispatchOp({ op: "page.insert", page, index: insertIdx }, { recordHistory: false });
    if (ok) {
      this.navigateToPage(pageId);
      return pageId;
    }
    return null;
  }

  duplicatePage(pageId: PageId): PageId | null {
    if (!this.canMutate) return null;
    const pages = this.store.document.pages;
    const idx = pages.findIndex((p) => p.id === pageId);
    if (idx < 0) return null;
    const source = pages[idx];
    const newPageId = `page_${crypto.randomUUID().slice(0, 12)}`;
    const newPage = createPageRecord({
      id: newPageId,
      name: `${source.name} (copy)`,
      width: source.width,
      height: source.height,
      background: source.background,
    });
    const sourceEls = pageElements(this.store.document, pageId);
    const idMap = new Map<ElementId, ElementId>();
    for (const el of sourceEls) {
      idMap.set(el.id, `${el.type.slice(0, 3)}_${crypto.randomUUID().slice(0, 12)}`);
    }
    const ops: AtomicBoardOp[] = [{ op: "page.insert", page: newPage, index: idx + 1 }];
    for (const el of sourceEls) {
      const clone = structuredClone(el);
      clone.id = idMap.get(el.id)!;
      clone.pageId = newPageId;
      if (clone.type === "shape") {
        if (clone.startBinding && idMap.has(clone.startBinding.elementId)) {
          clone.startBinding = { ...clone.startBinding, elementId: idMap.get(clone.startBinding.elementId)! };
        }
        if (clone.endBinding && idMap.has(clone.endBinding.elementId)) {
          clone.endBinding = { ...clone.endBinding, elementId: idMap.get(clone.endBinding.elementId)! };
        }
      }
      ops.push({ op: "element.upsert", element: clone });
    }
    const ok = this.dispatchOp({ op: "batch", ops }, { recordHistory: false });
    if (ok) {
      this.navigateToPage(newPageId);
      return newPageId;
    }
    return null;
  }

  reorderPages(pageIds: PageId[]): boolean {
    return this.dispatchOp({ op: "page.reorder", pageIds });
  }

  setPageBackground(pageId: PageId, background: PageBackground): boolean {
    const ok = this.dispatchOp({ op: "page.update", pageId, patch: { background } });
    if (ok && pageId === this.state.activePageId) {
      const dark = isDarkPageBackground(background);
      if (dark && this.state.strokeColor === "#111827") {
        this.patchUi({ strokeColor: "#ffffff" });
      } else if (!dark && this.state.strokeColor === "#ffffff") {
        this.patchUi({ strokeColor: "#111827" });
      }
    }
    return ok;
  }

  clearPage(pageId: PageId): boolean {
    return this.dispatchOp({ op: "page.clear", pageId, keepBackground: true });
  }

  deletePage(pageId: PageId): boolean {
    return this.dispatchOp({ op: "page.delete", pageId }, { recordHistory: false });
  }

  navigateToPage(pageId: PageId): void {
    const changed = pageId !== this.state.activePageId;
    this.patchUi({
      activePageId: pageId,
      ...(changed ? { selectedIds: new Set(), editingElementId: null } : {}),
    });
    this.navigateToPageHandler?.(pageId);
  }

  /**
   * Navigates immediately if `pageId` is already present in the local document;
   * otherwise queues navigation for the moment its `page.insert` frame arrives.
   */
  navigateToPageWhenReady(pageId: PageId): void {
    if (this.store.document.pages.some((p) => p.id === pageId)) {
      this.pendingNavigatePageId = null;
      this.navigateToPage(pageId);
    } else {
      this.pendingNavigatePageId = pageId;
    }
  }

  focusElements(pageId: PageId, ids: readonly ElementId[]): void {
    this.patchUi({ activePageId: pageId, selectedIds: new Set(ids) });
    this.focusElementsHandler?.(pageId, ids);
  }

  async capturePagePng(pageId: PageId): Promise<string | null> {
    return this.pageCaptureHandler ? this.pageCaptureHandler(pageId) : null;
  }

  showToast(message: string, tone: "info" | "success" | "error" = "info"): void {
    if (this.onToastExternal) {
      this.onToastExternal(message, tone);
      return;
    }
    const id = `toast_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    this.patchUi({ toasts: [...this.state.toasts.slice(-2), { id, message, tone }] });
    setTimeout(() => {
      this.patchUi({ toasts: this.state.toasts.filter((t) => t.id !== id) });
    }, 4_000);
  }

  setProgressTask(task: BoardProgressTask | null, id: string): void {
    const filtered = this.state.progressTasks.filter((t) => t.id !== id);
    this.patchUi({ progressTasks: task ? [...filtered, task] : filtered });
  }
}
