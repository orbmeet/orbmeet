import type { ReactNode } from "react";
import {
  createPageRecord,
  pageElements,
  type BoardAsset,
  type BoardDocument,
  type BoardElement,
  type ElementId,
  type PageId,
  type PageRecord,
  type ShapeKind,
} from "@orbmeet/whiteboard-core/document";
import { generateKeyBetween } from "@orbmeet/whiteboard-core/fractional-index";
import type { AtomicBoardOp, BoardOp } from "@orbmeet/whiteboard-core/ops";
import type { PageBackground } from "@orbmeet/whiteboard-core/page-background";
import type { WhiteboardCapabilities } from "@orbmeet/whiteboard-core/whiteboard-jwt";
import type { WhiteboardRoomState } from "@orbmeet/whiteboard-core/wire";
import type { LiveLaser, LiveStroke, RemoteCursor } from "./renderer.ts";
import type { BoardStore } from "./store.ts";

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

/**
 * Clean Extension / Plugin API!
 *
 * App-level features (Mathatic, MathInk, PDF Library, Orb quick-actions)
 * register declaratively here — never importing or monkey-patching canvas
 * internals.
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
  highlighterColor: string;
  selectedIds: Set<ElementId>;
  editingElementId: ElementId | null;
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

/**
 * Single per-board reactive controller replacing v1's 24-field toolbar context,
 * imperative `overlayActionsRef`, module-level `WeakMap`s, and `window` events.
 */
export class BoardController {
  readonly store: BoardStore;
  private state: BoardUiState;
  private readonly listeners = new Set<() => void>();
  private readonly ephemeralListeners = new Set<() => void>();
  private readonly plugins = new Map<string, BoardPlugin>();
  private readonly remoteStrokes = new Map<string, LiveStroke>();
  private readonly remoteLasers = new Map<string, LiveLaser>();
  private readonly remoteCursors = new Map<string, RemoteCursor>();
  private readonly localLiveStrokes = new Map<string, LiveStroke>();
  private localLaser: LiveLaser | null = null;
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
      strokeSize: 3,
      highlighterColor: HIGHLIGHTER_COLORS[0],
      selectedIds: new Set(),
      editingElementId: null,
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
  get canMutate(): boolean { return this.state.capabilities.canEditWhiteboard && this.state.syncStatus === "online"; }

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
    this.state = { ...this.state, ...patch };
    this.emit();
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

  // --- Ephemeral State (live strokes, laser, cursors) -----------------------

  setLocalLiveStroke(stroke: LiveStroke | null, key = "local"): void {
    if (stroke) this.localLiveStrokes.set(key, stroke);
    else this.localLiveStrokes.delete(key);
    this.emitEphemeral();
  }

  setLocalLaser(laser: LiveLaser | null): void {
    this.localLaser = laser;
    this.emitEphemeral();
  }

  applyRemoteEphemeral(
    sessionId: string,
    userId: string,
    userName: string,
    event: import("@orbmeet/whiteboard-core/wire").EphemeralEvent,
  ): void {
    switch (event.kind) {
      case "presence":
        if (event.active && event.cursor) {
          this.remoteCursors.set(sessionId, {
            sessionId,
            userId,
            userName,
            pageId: event.pageId,
            x: event.cursor.x,
            y: event.cursor.y,
            color: colorForUser(userId),
          });
        } else {
          this.remoteCursors.delete(sessionId);
        }
        break;
      case "laser":
        if (event.active && event.points.length > 0) {
          this.remoteLasers.set(sessionId, {
            sessionId,
            pageId: event.pageId,
            color: event.color ?? "#ef4444",
            points: event.points,
          });
        } else {
          this.remoteLasers.delete(sessionId);
        }
        break;
      case "stroke.start":
        this.remoteStrokes.set(event.strokeId, {
          strokeId: event.strokeId,
          pageId: event.pageId,
          tool: event.tool,
          color: event.color,
          size: event.size,
          opacity: event.opacity,
          points: [event.point],
        });
        break;
      case "stroke.points": {
        const existing = this.remoteStrokes.get(event.strokeId);
        if (existing) {
          existing.points.push(...event.points);
        }
        break;
      }
      case "stroke.end":
        this.remoteStrokes.delete(event.strokeId);
        break;
    }
    this.emitEphemeral();
  }

  getLiveStrokesForPage(pageId: PageId): LiveStroke[] {
    const out: LiveStroke[] = [];
    for (const s of this.remoteStrokes.values()) if (s.pageId === pageId) out.push(s);
    for (const s of this.localLiveStrokes.values()) if (s.pageId === pageId) out.push(s);
    return out;
  }

  getLiveLasersForPage(pageId: PageId): LiveLaser[] {
    const out: LiveLaser[] = [];
    for (const l of this.remoteLasers.values()) if (l.pageId === pageId) out.push(l);
    if (this.localLaser && this.localLaser.pageId === pageId) out.push(this.localLaser);
    return out;
  }

  getRemoteCursorsForPage(pageId: PageId): RemoteCursor[] {
    const out: RemoteCursor[] = [];
    for (const c of this.remoteCursors.values()) if (c.pageId === pageId) out.push(c);
    return out;
  }

  // --- Selection, Notifications & High-Level Board Commands -----------------

  select(ids: readonly ElementId[]): void {
    this.patchUi({ selectedIds: new Set(ids), editingElementId: null });
  }

  clearSelection(): void {
    if (this.state.selectedIds.size === 0 && !this.state.editingElementId) return;
    this.patchUi({ selectedIds: new Set(), editingElementId: null });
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
    return generateKeyBetween(last?.zIndex ?? null, null);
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
    const ops: AtomicBoardOp[] = [];
    if (deleteIds.length > 0) ops.push({ op: "element.delete", elementIds: [...deleteIds] });
    for (const el of insert) ops.push({ op: "element.upsert", element: el });
    if (ops.length === 0) return false;
    const ok = this.dispatchOp(ops.length === 1 ? ops[0] : { op: "batch", ops });
    if (ok) this.select(insert.map((e) => e.id));
    return ok;
  }

  deleteSelected(): boolean {
    const ids = [...this.state.selectedIds];
    if (ids.length === 0) return false;
    const ok = this.dispatchOp({ op: "element.delete", elementIds: ids });
    if (ok) this.clearSelection();
    return ok;
  }

  async addPage(afterPageNumber?: number): Promise<PageId | null> {
    if (!this.canMutate) return null;
    if (this.onAddPageRpc) {
      const res = await this.onAddPageRpc(afterPageNumber);
      if (res) {
        this.navigateToPage(res.pageId);
        return res.pageId;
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
