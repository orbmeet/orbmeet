import type { ReactNode } from "react";
import { WHITEBOARD_CONFIG } from "@orbmeet/whiteboard-core/config";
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
import { BoardEphemeralTracker } from "./ephemeral-tracker.ts";
import {
  buildAttachedLineSyncPatches,
  buildMoveOps,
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
  | "snip";

export type BoardResetReason = "document-reset" | "tool-change";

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

export type BoardSyncIndicator =
  | null
  | { kind: "offline"; pendingCount: number }
  | { kind: "syncing"; pendingCount: number };

const SYNC_STALL_INDICATOR_DELAY_MS = 2_000;

function syncIndicatorEquals(a: BoardSyncIndicator, b: BoardSyncIndicator): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.kind === b.kind && a.pendingCount === b.pendingCount;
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
  syncIndicator: BoardSyncIndicator;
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

/**
 * Single per-board reactive controller owning UI state, ephemeral streams
 * (live ink, lasers, cursors, transient drag/resize/rotate previews),
 * clipboard, plugins, and high-level editing commands.
 */
export class BoardController {
  readonly store: BoardStore;
  private state: BoardUiState;
  private readonly listeners = new Set<() => void>();
  private readonly ephemeralListeners = new Set<() => void>();
  private readonly resetListeners = new Set<(reason: BoardResetReason) => void>();
  private readonly canvasInteractionListeners = new Set<() => void>();
  private readonly plugins = new Map<string, BoardPlugin>();
  private readonly ephemeral: BoardEphemeralTracker;
  private clipboard: BoardElement[] = [];
  private pendingNavigatePageId: PageId | null = null;
  private lastActivePageDark = false;
  private lastHistoryTrimToastAt = -Infinity;
  private syncStallTimer: ReturnType<typeof setTimeout> | null = null;
  private syncStallHeadOpId: string | null = null;
  private syncStalled = false;
  private drainingOfflineQueue = false;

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
    this.ephemeral = new BoardEphemeralTracker(() => this.store.document, () => this.emitEphemeral());
    this.store.setHistoryFailureHandler((message) => this.showToast(message, "info"));
    this.store.setDispatchErrorHandler((message) => this.showToast(message, "error"));
    this.store.setHistoryTrimmedHandler(() => {
      const now = Date.now();
      if (now - this.lastHistoryTrimToastAt > 30_000) {
        this.lastHistoryTrimToastAt = now;
        this.showToast("Undo history limit reached (500 steps) — oldest step removed", "info");
      }
    });
    this.onAddPageRpc = options.onAddPageRpc;
    this.onToastExternal = options.onToast;
    const caps = options.initialCapabilities ?? {
      canEditWhiteboard: false,
      canControlSurface: false,
      canManageWhiteboard: false,
    };
    const firstPage = store.document.pages[0];
    this.lastActivePageDark = isDarkPageBackground(firstPage?.background ?? "white");
    this.state = {
      tool: caps.canEditWhiteboard ? "pen" : "hand",
      shapeKind: "rect",
      strokeColor: this.lastActivePageDark ? "#ffffff" : BOARD_COLORS[0],
      fillColor: "transparent",
      strokeSize: 3.5,
      dash: "solid",
      highlighterColor: HIGHLIGHTER_COLORS[0],
      penOnlyTouch: false,
      selectedIds: new Set(),
      editingElementId: null,
      isTransforming: false,
      activePageId: firstPage?.id ?? "page_1",
      capabilities: caps,
      syncStatus: "online",
      syncIndicator: null,
      fatalReason: null,
      roomState: null,
      following: true,
      pageRailOpen: options.initialPageRailOpen ?? false,
      toasts: [],
      progressTasks: [],
    };
    // Reconcile page removals, pending RPC page navigation, dark/light ink tone
    // adaptation (covering toggle, Undo/Redo, and remote updates), pending op
    // count, and deleted edited/selected elements.
    let previousPages = store.document.pages;
    store.subscribe((doc) => {
      const { pages, elements } = doc;
      const patch: Partial<BoardUiState> = {};

      const nextSyncIndicator = this.reconcileSyncIndicator(this.state.syncStatus);
      if (!syncIndicatorEquals(nextSyncIndicator, this.state.syncIndicator)) {
        patch.syncIndicator = nextSyncIndicator;
      }

      if (this.pendingNavigatePageId && pages.some((page) => page.id === this.pendingNavigatePageId)) {
        const targetId = this.pendingNavigatePageId;
        this.pendingNavigatePageId = null;
        previousPages = pages;
        if (patch.syncIndicator !== undefined) {
          this.patchUi({ syncIndicator: patch.syncIndicator });
        }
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

      const activePageId = patch.activePageId ?? this.state.activePageId;
      const activePage = pages.find((p) => p.id === activePageId);
      if (activePage) {
        const nextDark = isDarkPageBackground(activePage.background);
        if (nextDark !== this.lastActivePageDark) {
          this.lastActivePageDark = nextDark;
          if (nextDark && this.state.strokeColor === "#111827") {
            patch.strokeColor = "#ffffff";
          } else if (!nextDark && this.state.strokeColor === "#ffffff") {
            patch.strokeColor = "#111827";
          }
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

  subscribeReset(listener: (reason: BoardResetReason) => void): () => void {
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
    this.ephemeral.resetLocal();
    this.emitEphemeral();
    if (this.state.isTransforming) {
      this.patchUi({ isTransforming: false });
    }
    for (const fn of this.resetListeners) fn("document-reset");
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

    if (next.tool !== "eraser" && this.ephemeral.getEraserCursor() !== null) {
      this.ephemeral.setEraserCursor(null);
    }

    if (patch.activePageId !== undefined && patch.activePageId !== this.state.activePageId) {
      if (patch.selectedIds === undefined) next.selectedIds = new Set();
      if (patch.editingElementId === undefined) next.editingElementId = null;
      next.isTransforming = false;
      const targetPage = this.store.document.pages.find((p) => p.id === patch.activePageId);
      if (targetPage) {
        const nextDark = isDarkPageBackground(targetPage.background);
        if (nextDark !== this.lastActivePageDark) {
          this.lastActivePageDark = nextDark;
          if (patch.strokeColor === undefined) {
            if (nextDark && next.strokeColor === "#111827") next.strokeColor = "#ffffff";
            else if (!nextDark && next.strokeColor === "#ffffff") next.strokeColor = "#111827";
          }
        }
      }
    }

    const toolChanged = next.tool !== this.state.tool;
    this.state = next;
    if (toolChanged) {
      for (const fn of this.resetListeners) fn("tool-change");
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
    const syncIndicator = this.reconcileSyncIndicator(syncStatus);
    const nextFatal = fatalReason ?? null;
    if (
      syncStatus === this.state.syncStatus
      && nextFatal === this.state.fatalReason
      && syncIndicatorEquals(syncIndicator, this.state.syncIndicator)
    ) {
      return;
    }
    this.patchUi({ syncStatus, fatalReason: nextFatal, syncIndicator });
  }

  /** Clear transient controller timers on shell unmount. */
  dispose(): void {
    this.clearSyncStallTimer();
  }

  private clearSyncStallTimer(): void {
    if (this.syncStallTimer !== null) {
      clearTimeout(this.syncStallTimer);
      this.syncStallTimer = null;
    }
    this.syncStallHeadOpId = null;
  }

  /**
   * Compute the user-visible sync indicator while keeping normal healthy online
   * edits completely silent (zero UI state churn on fast WebSocket ACKs).
   *
   * - Offline: always visible with the unsynced count; remembers if offline work
   *   accumulated so reconnecting transitions straight into `"syncing"`.
   * - Online with pending ops: shows `"syncing"` immediately while draining an
   *   offline backlog, or after the head pending op waits > 2s without an ACK.
   */
  private reconcileSyncIndicator(syncStatus: BoardUiState["syncStatus"]): BoardSyncIndicator {
    const pendingCount = this.store.pendingCount;

    if (syncStatus === "offline") {
      this.clearSyncStallTimer();
      this.syncStalled = false;
      if (pendingCount > 0) this.drainingOfflineQueue = true;
      return { kind: "offline", pendingCount };
    }

    if (syncStatus !== "online" || pendingCount === 0) {
      this.clearSyncStallTimer();
      this.syncStalled = false;
      if (pendingCount === 0 || syncStatus === "fatal") {
        this.drainingOfflineQueue = false;
      }
      return null;
    }

    if (this.drainingOfflineQueue || this.syncStalled) {
      this.clearSyncStallTimer();
      return { kind: "syncing", pendingCount };
    }

    const headOpId = this.store.getPendingOps()[0]?.clientOpId ?? "deferred";
    if (this.syncStallHeadOpId !== headOpId) {
      this.clearSyncStallTimer();
      this.syncStallHeadOpId = headOpId;
      this.syncStallTimer = setTimeout(() => {
        this.syncStallTimer = null;
        this.syncStallHeadOpId = null;
        if (this.state.syncStatus !== "online" || this.store.pendingCount <= 0) return;
        this.syncStalled = true;
        const next: BoardSyncIndicator = { kind: "syncing", pendingCount: this.store.pendingCount };
        if (!syncIndicatorEquals(this.state.syncIndicator, next)) {
          this.patchUi({ syncIndicator: next });
        }
      }, SYNC_STALL_INDICATOR_DELAY_MS);
    }

    return null;
  }

  setRoomState(roomState: WhiteboardRoomState): void {
    this.patchUi({ roomState });
  }

  // --- Ephemeral & Transient Gesture Preview State --------------------------

  setLocalLiveStroke(stroke: LiveStroke | null, key = "local"): void {
    this.ephemeral.setLocalLiveStroke(stroke, key);
  }

  setLocalLaser(laser: LiveLaser | null): void {
    this.ephemeral.setLocalLaser(laser);
  }

  setEraserCursor(cursor: EraserCursor | null): void {
    this.ephemeral.setEraserCursor(cursor);
  }

  getEraserCursor(): EraserCursor | null {
    return this.ephemeral.getEraserCursor();
  }

  setBindingHighlight(target: BoardElement | null): void {
    this.ephemeral.setBindingHighlight(target);
  }

  getBindingHighlight(): BoardElement | null {
    return this.ephemeral.getBindingHighlight();
  }

  /** Set transient local preview elements (drag/resize/rotate/shape-draw) without committing ops. */
  setLocalPreviews(elements: readonly BoardElement[]): void {
    this.ephemeral.setLocalPreviews(elements);
  }

  clearLocalPreviews(): void {
    this.ephemeral.clearLocalPreviews();
  }

  setLocalErasingIds(ids: readonly ElementId[]): void {
    this.ephemeral.setLocalErasingIds(ids);
  }

  clearLocalErasingIds(): void {
    this.ephemeral.clearLocalErasingIds();
  }

  /** Effective preview override map for a page (local gesture previews win over remote previews). */
  getPreviewOverridesForPage(pageId: PageId): Map<ElementId, BoardElement> {
    return this.ephemeral.getPreviewOverridesForPage(pageId);
  }

  getHiddenStaticIdsForPage(pageId: PageId): Set<ElementId> {
    return this.ephemeral.getHiddenStaticIdsForPage(pageId);
  }

  /** Clear all remote ephemeral overlays (called on reconnect/restore). */
  clearAllRemoteEphemeral(): void {
    this.ephemeral.clearAllRemote();
  }

  /** Clear all ephemeral overlays (cursor, laser, live strokes, transforms, erases) for a departed peer. */
  clearPeerEphemeral(sessionId: string): void {
    this.ephemeral.clearPeer(sessionId);
  }

  /** Drop remote live stroke/transform/erase previews whose committed op just arrived. */
  reconcileCommittedOp(op: BoardOp): void {
    this.ephemeral.reconcileCommittedOp(op);
  }

  applyRemoteEphemeral(
    sessionId: string,
    userId: string,
    userName: string,
    event: EphemeralEvent,
  ): void {
    this.ephemeral.applyRemote(sessionId, userId, userName, event);
  }

  getLiveStrokesForPage(pageId: PageId): LiveStroke[] {
    return this.ephemeral.getLiveStrokesForPage(pageId);
  }

  getLiveLasersForPage(pageId: PageId): LiveLaser[] {
    return this.ephemeral.getLiveLasersForPage(pageId);
  }

  getRemoteCursorsForPage(pageId: PageId): RemoteCursor[] {
    return this.ephemeral.getRemoteCursorsForPage(pageId);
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

  discardUntouchedElement(id: ElementId): boolean {
    if (!this.canMutate) return false;
    const ok = this.store.discardUntouchedElement(id);
    if (ok && this.state.selectedIds.has(id)) {
      const next = new Set(this.state.selectedIds);
      next.delete(id);
      this.patchUi({ selectedIds: next });
    }
    return ok;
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
      const page = doc.pages.find((p) => p.id === pageId);
      const bounds = selectionBounds(group, doc);
      let dx = offset;
      let dy = offset;
      if (page && bounds) {
        const maxX = Math.max(0, page.width - bounds.w);
        const maxY = Math.max(0, page.height - bounds.h);
        const nextX = bounds.x + offset;
        const nextY = bounds.y + offset;
        const clampedX = nextX > maxX
          ? (bounds.x >= maxX ? Math.min(maxX, 16) : maxX)
          : Math.max(0, nextX);
        const clampedY = nextY > maxY
          ? (bounds.y >= maxY ? Math.min(maxY, 16) : maxY)
          : Math.max(0, nextY);
        dx = clampedX - bounds.x;
        dy = clampedY - bounds.y;
      }
      const zs = this.nextZIndices(pageId, group.length);
      for (let i = 0; i < group.length; i += 1) {
        const el = group[i];
        const cloned = structuredClone(el);
        cloned.id = idMap.get(el.id)!;
        cloned.zIndex = zs[i];
        if (el.type === "shape" && cloned.type === "shape" && (cloned.kind === "line" || cloned.kind === "arrow")) {
          const geom = materializeLineGeometry(doc, el);
          cloned.x = geom.x + dx;
          cloned.y = geom.y + dy;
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
          cloned.x = el.x + dx;
          cloned.y = el.y + dy;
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
    const ops = buildMoveOps(this.store.document, selected, dx, dy);
    if (ops.length === 0) return false;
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
    if (this.store.document.pages.length >= WHITEBOARD_CONFIG.MAX_PAGES) {
      this.showToast(`Boards may have at most ${WHITEBOARD_CONFIG.MAX_PAGES} pages`, "error");
      return null;
    }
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
    return this.dispatchOp({ op: "page.update", pageId, patch: { background } });
  }

  clearPage(pageId: PageId): boolean {
    return this.dispatchOp({ op: "page.clear", pageId, keepBackground: true });
  }

  deletePage(pageId: PageId): boolean {
    return this.dispatchOp({ op: "page.delete", pageId }, { recordHistory: false });
  }

  navigateToPage(pageId: PageId): void {
    this.patchUi({ activePageId: pageId });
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
