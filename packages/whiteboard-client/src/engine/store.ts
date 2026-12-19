import { WHITEBOARD_CONFIG } from "@orbmeet/whiteboard-core/config";
import {
  createEmptyBoardDocument,
  type BoardDocument,
  type ElementId,
  type PageId,
} from "@orbmeet/whiteboard-core/document";
import {
  applyBoardOp,
  estimateJsonBytes,
  invertBoardOpFull,
  resolveCollaborativeUndoOp,
  splitBoardOpForWire,
  type AtomicBoardOp,
  type BoardOp,
  type OpActor,
  type OpRejectReason,
} from "@orbmeet/whiteboard-core/ops";
import type { SequencedOp } from "@orbmeet/whiteboard-core/wire";

import {
  applyHistoryChange,
  BoardHistory,
  createHistoryEntry,
  type HistoryChange,
  type HistoryEntry,
  type HistoryStacks,
} from "./history.ts";

/**
 * Convert blanket `page.clear` ops into explicit `element.delete` ops targeting
 * only the elements present in `before`, so clearing or redoing a clear never
 * wipes elements a collaborator drew concurrently before the op reached the server.
 */
function expandPageClearOp(before: BoardDocument, op: BoardOp): BoardOp | null {
  const expandClear = (clearOp: Extract<AtomicBoardOp, { op: "page.clear" }>): AtomicBoardOp | null => {
    const keepBackground = clearOp.keepBackground ?? true;
    const elementIds: string[] = [];
    for (const [id, el] of Object.entries(before.elements)) {
      const dropped = el.pageId === clearOp.pageId && !(keepBackground && el.type === "image" && el.isPageBackground);
      if (dropped) elementIds.push(id);
    }
    return elementIds.length > 0 ? { op: "element.delete", elementIds } : null;
  };

  if (op.op === "page.clear") {
    return expandClear(op);
  }
  if (op.op === "batch" && op.ops.some((sub) => sub.op === "page.clear")) {
    const mapped = op.ops.flatMap((sub) => {
      if (sub.op !== "page.clear") return [sub];
      const expanded = expandClear(sub);
      return expanded ? [expanded] : [];
    });
    if (mapped.length === 0) return null;
    return mapped.length === 1 ? mapped[0] : { op: "batch", ops: mapped };
  }
  return op;
}

const OP_WIRE_ENVELOPE_OVERHEAD_BYTES = 160;
const GUARD_FIELD_OVERHEAD_BYTES = 32;

function combineChunkInverses(chunkInverses: readonly AtomicBoardOp[][]): BoardOp | null {
  const combined: AtomicBoardOp[] = [];
  for (let i = chunkInverses.length - 1; i >= 0; i -= 1) {
    combined.push(...chunkInverses[i]);
  }
  if (combined.length === 0) return null;
  return combined.length === 1 ? combined[0] : { op: "batch", ops: combined };
}

function opContainsUpsert(op: BoardOp): boolean {
  if (op.op === "element.upsert") return true;
  if (op.op === "batch") return op.ops.some((sub) => sub.op === "element.upsert");
  return false;
}

function historyDirectionOps(
  kind: "undo" | "redo",
  entry: HistoryEntry,
): { expectedOp: BoardOp; targetOp: BoardOp } {
  return kind === "undo"
    ? { expectedOp: entry.forward, targetOp: entry.inverse }
    : { expectedOp: entry.inverse, targetOp: entry.forward };
}

/**
 * Extract collaborative preconditions from an undo/redo reference op so
 * `WhiteboardRoom` can verify them atomically before committing. Includes
 * `element.upsert`, `table.resize`, and `page.reorder` within a bounded frame budget.
 */
function buildCollaborativeGuard(
  expectedOp: BoardOp,
  maxBytes = Math.floor(WHITEBOARD_CONFIG.MAX_CLIENT_FRAME_BYTES / 2),
): { expectedOp: BoardOp } | undefined {
  if (maxBytes <= 96) return undefined;
  const subs: readonly AtomicBoardOp[] = expectedOp.op === "batch" ? expectedOp.ops : [expectedOp];
  const guarded: AtomicBoardOp[] = [];
  let usedBytes = 64;
  for (const sub of subs) {
    if (
      sub.op !== "table.cell"
      && sub.op !== "table.resize"
      && sub.op !== "element.patch"
      && sub.op !== "page.update"
      && sub.op !== "page.reorder"
      && sub.op !== "element.upsert"
    ) {
      continue;
    }
    const subBytes = estimateJsonBytes(sub) + 2;
    if (usedBytes + subBytes > maxBytes) continue;
    guarded.push(sub);
    usedBytes += subBytes;
  }
  if (guarded.length === 0) return undefined;
  const compact: BoardOp = guarded.length === 1 ? guarded[0] : { op: "batch", ops: guarded };
  return { expectedOp: compact };
}

export interface PendingOp {
  clientOpId: string;
  op: BoardOp;
  collaborativeGuard?: { expectedOp: BoardOp };
}

type SubmitResult =
  | { ok: true }
  | { ok: false; reason: OpRejectReason; message: string };

type DeferredAction =
  | { kind: "edit"; op: BoardOp; recordHistory: boolean; previewEntry: HistoryEntry | null }
  | { kind: "undo" | "redo"; entry: HistoryEntry };

export type StoreListener = (doc: BoardDocument, changedPageIds: readonly PageId[], isLocal: boolean) => void;

/**
 * Authoritative + optimistic local document store (single source of truth for
 * unacknowledged pending ops).
 *
 * Keeps `confirmedDoc` (latest server-committed state at `seq`), an ordered
 * queue of optimistic `pending` ops on the wire, and a FIFO `deferred` queue
 * for undo/redo actions invoked before their target entry has been acknowledged
 * by the server so inverses always rebase against server truth before going on
 * the wire.
 */
export class BoardStore {
  private confirmedDoc: BoardDocument;
  private confirmedSeq = 0;
  private _hydrated = false;
  private effectiveDoc: BoardDocument;
  private pending: PendingOp[] = [];
  private deferred: DeferredAction[] = [];
  private history = new BoardHistory();
  private readonly listeners = new Set<StoreListener>();
  private onLocalOp?: (clientOpId: string, op: BoardOp, collaborativeGuard?: { expectedOp: BoardOp }) => void;
  private onHistoryFailure?: (message: string) => void;
  private onDispatchError?: (message: string, reason: OpRejectReason) => void;
  private actorProvider: () => OpActor | null;

  constructor(options: {
    initialDocument?: BoardDocument;
    onLocalOp?: (clientOpId: string, op: BoardOp, collaborativeGuard?: { expectedOp: BoardOp }) => void;
    onHistoryFailure?: (message: string) => void;
    onDispatchError?: (message: string, reason: OpRejectReason) => void;
    onHistoryTrimmed?: () => void;
    actorProvider?: () => OpActor | null;
  } = {}) {
    this.confirmedDoc = options.initialDocument ?? createEmptyBoardDocument();
    this.effectiveDoc = this.confirmedDoc;
    this.onLocalOp = options.onLocalOp;
    this.onHistoryFailure = options.onHistoryFailure;
    this.onDispatchError = options.onDispatchError;
    this.actorProvider = options.actorProvider ?? (() => null);
    if (options.onHistoryTrimmed) {
      this.history.setTrimmedHandler(options.onHistoryTrimmed);
    }
  }

  setLocalOpSink(sink?: (clientOpId: string, op: BoardOp, collaborativeGuard?: { expectedOp: BoardOp }) => void): void {
    this.onLocalOp = sink;
  }

  setHistoryFailureHandler(handler?: (message: string) => void): void {
    this.onHistoryFailure = handler;
  }

  setDispatchErrorHandler(handler?: (message: string, reason: OpRejectReason) => void): void {
    this.onDispatchError = handler;
  }

  setHistoryTrimmedHandler(handler?: () => void): void {
    this.history.setTrimmedHandler(handler);
  }

  setActorProvider(provider: () => OpActor | null): void {
    this.actorProvider = provider;
  }

  get document(): BoardDocument {
    return this.effectiveDoc;
  }

  get seq(): number {
    return this.confirmedSeq;
  }

  get hydrated(): boolean {
    return this._hydrated;
  }

  get canUndo(): boolean {
    return Boolean(this.virtualStacks().undo.at(-1));
  }

  get canRedo(): boolean {
    return Boolean(this.virtualStacks().redo.at(-1));
  }

  get pendingCount(): number {
    return this.pending.length;
  }

  getPendingOps(): readonly PendingOp[] {
    return this.pending;
  }

  subscribe(listener: StoreListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Discard an empty, never-populated element (e.g., an untouched text box
   * closed immediately on blur) without polluting undo/redo history.
   */
  discardUntouchedElement(id: ElementId): boolean {
    if (!Object.hasOwn(this.effectiveDoc.elements, id)) return false;
    const undoStack = this.history.snapshotVisible().undo;
    let creationEntry: HistoryEntry | undefined;
    for (let i = undoStack.length - 1; i >= 0; i -= 1) {
      const candidate = undoStack[i];
      if (candidate.forward.op === "element.upsert" && candidate.forward.element.id === id) {
        creationEntry = candidate;
        break;
      }
    }
    if (creationEntry) {
      this.history.record({ kind: "forget", entry: creationEntry }, []);
    }
    return this.dispatch({ op: "element.delete", elementIds: [id] }, { recordHistory: false });
  }

  private emit(changedPageIds: readonly PageId[], isLocal = false): void {
    for (const listener of this.listeners) {
      listener(this.effectiveDoc, changedPageIds, isLocal);
    }
  }

  private virtualStacks(): HistoryStacks {
    const stacks = this.history.snapshotVisible();
    for (const action of this.deferred) {
      if (action.kind === "edit") {
        if (action.previewEntry) applyHistoryChange(stacks, { kind: "edit", entry: action.previewEntry });
      } else {
        applyHistoryChange(stacks, { kind: action.kind, entry: action.entry });
      }
    }
    return stacks;
  }

  private recomputePendingDoc(): BoardDocument {
    let doc = this.confirmedDoc;
    const stillValid: PendingOp[] = [];
    const actor = this.actorProvider();
    for (const item of this.pending) {
      const res = applyBoardOp(doc, item.op, actor);
      if (res.ok) {
        doc = res.doc;
        stillValid.push(item);
      } else {
        this.history.settle(item.clientOpId, false);
      }
    }
    this.pending = stillValid;
    return doc;
  }

  private recomputeEffective(): void {
    let doc = this.recomputePendingDoc();
    const actor = this.actorProvider();
    for (const action of this.deferred) {
      let op: BoardOp | null = null;
      if (action.kind === "edit") {
        op = expandPageClearOp(doc, action.op);
      } else {
        const { expectedOp, targetOp } = historyDirectionOps(action.kind, action.entry);
        const resolved = resolveCollaborativeUndoOp(doc, expectedOp, targetOp);
        op = resolved.kind === "apply" ? resolved.op : null;
      }
      if (!op) continue;
      const res = applyBoardOp(doc, op, actor);
      if (res.ok) doc = res.doc;
    }
    this.effectiveDoc = doc;
  }

  private resolveAndSubmitHistoryStep(
    kind: "undo" | "redo",
    entry: HistoryEntry,
    options: { collectChanged?: Set<PageId>; suppressSink?: boolean; retireOnConflict?: boolean } = {},
  ): "applied" | "obsolete" | "conflict" | "error" {
    const { expectedOp, targetOp } = historyDirectionOps(kind, entry);
    const resolved = resolveCollaborativeUndoOp(this.effectiveDoc, expectedOp, targetOp);
    if (resolved.kind === "obsolete") {
      if (this.deferred.length === 0 && !this.history.isEntryPending(entry)) {
        this.history.record({ kind: "forget", entry }, []);
      }
      return "obsolete";
    }
    if (resolved.kind === "conflict") {
      if (options.retireOnConflict && this.deferred.length === 0 && !this.history.isEntryPending(entry)) {
        this.history.record({ kind: "forget", entry }, []);
      }
      this.onHistoryFailure?.(resolved.message);
      return "conflict";
    }

    const opBytes = estimateJsonBytes(resolved.op);
    const guardBudget = Math.min(
      Math.floor(WHITEBOARD_CONFIG.MAX_CLIENT_FRAME_BYTES / 2),
      WHITEBOARD_CONFIG.MAX_CLIENT_FRAME_BYTES - opBytes - OP_WIRE_ENVELOPE_OVERHEAD_BYTES - GUARD_FIELD_OVERHEAD_BYTES,
    );
    const res = this.submit(resolved.op, { kind, entry }, {
      collectChanged: options.collectChanged,
      suppressSink: options.suppressSink,
      collaborativeGuard: buildCollaborativeGuard(expectedOp, guardBudget),
    });
    if (res.ok) return "applied";
    if (res.reason === "not_found") {
      this.history.record({ kind: "forget", entry }, []);
      return "obsolete";
    }
    if (res.reason === "conflict" && options.retireOnConflict && this.deferred.length === 0 && !this.history.isEntryPending(entry)) {
      this.history.record({ kind: "forget", entry }, []);
    }
    this.onHistoryFailure?.(res.message);
    return res.reason === "conflict" ? "conflict" : "error";
  }

  private flushDeferred(options: { suppressSink?: boolean } = {}): PageId[] {
    const changed = new Set<PageId>();
    // Recompute confirmed + pending ONCE before draining deferred actions so
    // invalidated pending ops settle their history actions first. Each submitted
    // deferred action advances `this.effectiveDoc` incrementally.
    this.effectiveDoc = this.recomputePendingDoc();
    while (this.deferred.length > 0) {
      const head = this.deferred[0];
      if ((head.kind === "undo" || head.kind === "redo") && this.history.isEntryPending(head.entry)) {
        break;
      }
      this.deferred.shift();

      if (head.kind === "edit") {
        this.submit(
          head.op,
          head.recordHistory ? { kind: "edit", entryId: head.previewEntry?.id } : null,
          { collectChanged: changed, suppressSink: options.suppressSink },
        );
        continue;
      }

      const liveEntry = this.history.findEntry(head.kind, head.entry.id);
      if (!liveEntry) continue;
      this.resolveAndSubmitHistoryStep(head.kind, liveEntry, {
        collectChanged: changed,
        suppressSink: options.suppressSink,
      });
    }
    if (this.deferred.length > 0) {
      this.recomputeEffective();
    }
    return [...changed];
  }

  /**
   * Replace confirmed state on full welcome hydration or restore.
   * When `preservePending` is true (normal reconnect), settles any pending ops
   * already acknowledged in `committedClientOpIds`, rebases remaining local ops
   * on top of the hydrated document without firing `onLocalOp` re-entrantly,
   * and returns the complete FIFO list for resend.
   */
  hydrate(
    seq: number,
    doc: BoardDocument,
    options: { preservePending?: boolean; committedClientOpIds?: readonly string[] } = {},
  ): readonly PendingOp[] {
    this._hydrated = true;
    this.confirmedSeq = seq;
    this.confirmedDoc = doc;
    if (options.preservePending) {
      if (options.committedClientOpIds && options.committedClientOpIds.length > 0) {
        const committed = new Set(options.committedClientOpIds);
        for (const id of this.pending.map((item) => item.clientOpId)) {
          if (committed.has(id)) this.settle(id, true, { fromFullSnapshot: true });
        }
      }
      this.flushDeferred({ suppressSink: true });
    } else {
      this.pending = [];
      this.deferred = [];
      this.history = new BoardHistory();
      this.effectiveDoc = doc;
    }
    this.emit(this.effectiveDoc.pages.map((p) => p.id), false);
    return this.pending;
  }

  /**
   * Restore persisted offline pending ops (e.g. from IndexedDB on page reload),
   * deduplicating against already-committed or queued IDs and rebasing onto `confirmedDoc`.
   */
  restorePendingOps(
    ops: readonly PendingOp[],
    committedClientOpIds?: readonly string[],
  ): readonly PendingOp[] {
    if (ops.length === 0) return this.pending;
    const skip = new Set<string>(committedClientOpIds ?? []);
    for (const item of this.pending) skip.add(item.clientOpId);
    const toAppend = ops.filter((item) => !skip.has(item.clientOpId));
    if (toAppend.length === 0) return this.pending;
    this.pending.push(...toAppend);
    this.recomputeEffective();
    this.emit(this.effectiveDoc.pages.map((p) => p.id), false);
    return this.pending;
  }

  /**
   * Apply fast delta catch-up ops received in `welcome` transactionally.
   * Validates contiguous sequence numbers and applies every op to a staging
   * document first; if any op is missing or rejected, confirmed state is left
   * untouched and `{ ok: false }` signals the sync client to request full
   * hydration instead of silently diverging.
   */
  applyWelcomeDelta(
    seq: number,
    ops: readonly SequencedOp[],
  ): { ok: true; pending: readonly PendingOp[] } | { ok: false; reason: string } {
    const localActorId = this.actorProvider()?.userId ?? null;
    const changed = new Set<PageId>();
    let workingDoc = this.confirmedDoc;
    let workingSeq = this.confirmedSeq;
    const settledLocal: Array<{ clientOpId: string; prevDoc?: BoardDocument; op?: BoardOp }> = [];

    for (const entry of ops) {
      const isLocalEntry = Boolean(entry.clientOpId && (localActorId === null || entry.actorId === localActorId));
      if (entry.seq <= workingSeq) {
        if (isLocalEntry && entry.clientOpId) {
          settledLocal.push({ clientOpId: entry.clientOpId });
        }
        continue;
      }
      if (entry.seq !== workingSeq + 1) {
        return {
          ok: false,
          reason: `Non-contiguous delta sequence: expected ${workingSeq + 1}, got ${entry.seq}`,
        };
      }
      const res = applyBoardOp(workingDoc, entry.op, {
        userId: entry.actorId,
        userName: "",
        trustAuthorship: true,
      });
      if (!res.ok) {
        return {
          ok: false,
          reason: `Delta op ${entry.seq} rejected: ${res.message}`,
        };
      }
      if (isLocalEntry && entry.clientOpId) {
        settledLocal.push({ clientOpId: entry.clientOpId, prevDoc: workingDoc, op: entry.op });
      }
      workingDoc = res.doc;
      workingSeq = entry.seq;
      for (const p of res.changedPageIds) changed.add(p);
    }

    if (workingSeq !== seq) {
      return {
        ok: false,
        reason: `Incomplete delta sequence: expected ${seq}, reached ${workingSeq}`,
      };
    }

    this._hydrated = true;
    for (const item of settledLocal) {
      if (item.prevDoc && item.op) {
        this.history.rebaseInverse(item.clientOpId, item.prevDoc, item.op);
      }
      this.settle(item.clientOpId, true);
    }
    this.confirmedDoc = workingDoc;
    this.confirmedSeq = workingSeq;
    for (const p of this.flushDeferred({ suppressSink: true })) changed.add(p);
    this.emit([...changed], false);
    return { ok: true, pending: this.pending };
  }

  /**
   * Reconcile a single broadcast server op (including idempotent reconnect echoes).
   * Uses an O(1) head-drop fast path when the server acks `pending[0]` with no
   * deferred actions, avoiding O(P) replay of remaining pending ops.
   * Returns `false` if a forward sequence gap or rejected op indicates local
   * divergence and the caller must request full hydration.
   */
  applyRemoteOp(seq: number, actorId: string, op: BoardOp, clientOpId?: string): boolean {
    if (seq <= this.confirmedSeq) {
      // Idempotent dedupe echo of an already-applied op: recompute if we just cleared a pending entry
      if (clientOpId && this.settle(clientOpId, true)) {
        this.flushDeferred();
        this.emit(this.effectiveDoc.pages.map((p) => p.id));
      }
      return true;
    }
    if (seq !== this.confirmedSeq + 1) {
      return false;
    }
    const res = applyBoardOp(this.confirmedDoc, op, {
      userId: actorId,
      userName: "",
      trustAuthorship: true,
    });
    if (!res.ok) {
      return false;
    }
    const headPending = this.pending[0];
    const isHeadAck = Boolean(clientOpId && headPending && headPending.clientOpId === clientOpId);
    if (clientOpId) {
      this.history.rebaseInverse(clientOpId, this.confirmedDoc, op);
      this.settle(clientOpId, true);
    }
    this.confirmedDoc = res.doc;
    this.confirmedSeq = seq;
    const changed = new Set<PageId>(res.changedPageIds);
    if (this.deferred.length === 0) {
      if (this.pending.length === 0) {
        // O(1): no pending ops remain; effective state IS confirmed state.
        this.effectiveDoc = this.confirmedDoc;
      } else if (
        isHeadAck
        && !headPending.collaborativeGuard
        && (this.actorProvider()?.userId === actorId || !opContainsUpsert(op))
      ) {
        // O(1) head-drop fast path: `effectiveDoc` already equals `apply(confirmedDoc, pending[1..N])`.
      } else {
        this.effectiveDoc = this.recomputePendingDoc();
      }
    } else {
      for (const p of this.flushDeferred()) changed.add(p);
    }
    this.emit([...changed]);
    return true;
  }

  private settle(
    id: string,
    accepted: boolean,
    options: { fromFullSnapshot?: boolean } = {},
  ): boolean {
    const index = this.pending.findIndex((item) => item.clientOpId === id);
    if (index === -1) return false;
    this.pending.splice(index, 1);
    this.history.settle(id, accepted, options);
    return true;
  }

  handleNack(clientOpId: string): void {
    if (!this.settle(clientOpId, false)) return;
    this.flushDeferred();
    this.emit(this.effectiveDoc.pages.map((page) => page.id));
  }

  /**
   * Apply an optimistic local op, automatically chunking oversized batches/deletes
   * so every wire frame respects `MAX_BATCH_OPS`, push to undo history if
   * undoable, and dispatch to sync.
   */
  dispatch(op: BoardOp, options: { recordHistory?: boolean } = {}): boolean {
    const recordHistory = options.recordHistory !== false;
    if (this.onLocalOp && this.deferred.length > 0) {
      const checked = this.validateForLocalApply(this.effectiveDoc, op);
      if (!checked.ok) {
        if (checked.reason !== "not_found") {
          this.onDispatchError?.(checked.message, checked.reason);
        }
        return false;
      }
      const previewInverse = recordHistory ? combineChunkInverses(checked.chunkInverses) : null;
      const previewEntry = previewInverse ? createHistoryEntry(checked.op, previewInverse) : null;
      this.deferred.push({ kind: "edit", op: checked.op, recordHistory, previewEntry });
      this.effectiveDoc = checked.doc;
      this.emit([...checked.changed], true);
      return true;
    }
    const res = this.submit(op, recordHistory ? { kind: "edit" } : null);
    if (!res.ok && res.reason !== "not_found") {
      this.onDispatchError?.(res.message, res.reason);
    }
    return res.ok;
  }

  private validateForLocalApply(
    before: BoardDocument,
    rawOp: BoardOp,
    collaborativeGuard?: { expectedOp: BoardOp },
  ):
    | {
        ok: true;
        op: BoardOp;
        chunks: BoardOp[];
        chunkInverses: AtomicBoardOp[][];
        doc: BoardDocument;
        changed: Set<PageId>;
      }
    | { ok: false; reason: OpRejectReason; message: string } {
    const op = expandPageClearOp(before, rawOp);
    if (!op) return { ok: false, reason: "not_found", message: "Nothing to update" };
    const actor = this.actorProvider();
    const chunks = splitBoardOpForWire(op);

    // Reject single-element ops whose wire frame (including any collaborativeGuard)
    // exceeds the server's 1 MiB frame cap before enqueueing them, preventing an
    // unsendable pending op / reconnect loop.
    if (this.onLocalOp) {
      const guardBytes = chunks.length === 1 && collaborativeGuard
        ? estimateJsonBytes(collaborativeGuard) + GUARD_FIELD_OVERHEAD_BYTES
        : 0;
      for (const chunk of chunks) {
        if (
          estimateJsonBytes(chunk) + guardBytes + OP_WIRE_ENVELOPE_OVERHEAD_BYTES
          > WHITEBOARD_CONFIG.MAX_CLIENT_FRAME_BYTES
        ) {
          return { ok: false, reason: "limit_exceeded", message: "Edit exceeds maximum frame size" };
        }
      }
    }

    // Validate all chunks transactionally against local state first and record
    // each chunk's optimistic inverse so duplicate reconnect acks never drop chunks.
    let cursor = before;
    const changed = new Set<PageId>();
    const chunkInverses: AtomicBoardOp[][] = [];
    for (const chunk of chunks) {
      const res = applyBoardOp(cursor, chunk, actor);
      if (!res.ok) return res;
      const inv = invertBoardOpFull(cursor, chunk);
      chunkInverses.push(inv ? (inv.op === "batch" ? inv.ops : [inv]) : []);
      cursor = res.doc;
      for (const pid of res.changedPageIds) changed.add(pid);
    }

    return { ok: true, op, chunks, chunkInverses, doc: cursor, changed };
  }

  private submit(
    rawOp: BoardOp,
    history: HistoryChange | { kind: "edit"; entryId?: string } | null,
    options: {
      collectChanged?: Set<PageId>;
      suppressSink?: boolean;
      collaborativeGuard?: { expectedOp: BoardOp };
    } = {},
  ): SubmitResult {
    const before = this.effectiveDoc;
    const checked = this.validateForLocalApply(before, rawOp, options.collaborativeGuard);
    if (!checked.ok) return checked;

    const attachGuard = checked.chunks.length === 1 ? options.collaborativeGuard : undefined;
    const outgoing: PendingOp[] = this.onLocalOp
      ? checked.chunks.map((chunk) => ({
          clientOpId: "op_" + crypto.randomUUID(),
          op: chunk,
          ...(attachGuard ? { collaborativeGuard: attachGuard } : {}),
        }))
      : [];
    const initialChunkInverses = new Map<string, AtomicBoardOp[]>();
    const initialChunkForwards = new Map<string, AtomicBoardOp[]>();
    const isUndo = history && "entry" in history && history.kind === "undo";
    for (let i = 0; i < outgoing.length; i += 1) {
      const chunkOp = outgoing[i].op;
      const chunkList: AtomicBoardOp[] = chunkOp.op === "batch" ? chunkOp.ops : [chunkOp];
      const inverseList = checked.chunkInverses[i];
      if (isUndo) {
        initialChunkInverses.set(outgoing[i].clientOpId, chunkList);
        initialChunkForwards.set(outgoing[i].clientOpId, inverseList);
      } else {
        initialChunkForwards.set(outgoing[i].clientOpId, chunkList);
        initialChunkInverses.set(outgoing[i].clientOpId, inverseList);
      }
    }

    const fullInverse = combineChunkInverses(checked.chunkInverses);
    let resolvedHistory: HistoryChange | null = null;
    if (history && "entry" in history) {
      resolvedHistory = history;
    } else if (history?.kind === "edit") {
      resolvedHistory = fullInverse
        ? { kind: "edit", entry: createHistoryEntry(checked.op, fullInverse, history.entryId) }
        : null;
    }
    if (resolvedHistory) {
      // In local-only mode (no server sink), keep forward/inverse symmetrically
      // narrowed immediately when an undo or redo applied a partial op.
      if (!this.onLocalOp && (resolvedHistory.kind === "undo" || resolvedHistory.kind === "redo")) {
        if (!fullInverse) {
          resolvedHistory = { kind: "forget", entry: resolvedHistory.entry };
        } else if (resolvedHistory.kind === "undo") {
          resolvedHistory.entry.inverse = checked.op;
          resolvedHistory.entry.forward = fullInverse;
        } else {
          resolvedHistory.entry.forward = checked.op;
          resolvedHistory.entry.inverse = fullInverse;
        }
      }
      this.history.record(
        resolvedHistory,
        outgoing.map((item) => item.clientOpId),
        initialChunkInverses,
        initialChunkForwards,
      );
    }
    if (!this.onLocalOp) this.confirmedDoc = checked.doc;
    this.pending.push(...outgoing);
    this.effectiveDoc = checked.doc;
    if (options.collectChanged) {
      for (const p of checked.changed) options.collectChanged.add(p);
    } else {
      this.emit([...checked.changed], true);
    }
    if (!options.suppressSink) {
      for (const item of outgoing) this.onLocalOp?.(item.clientOpId, item.op, item.collaborativeGuard);
    }
    return { ok: true };
  }

  private move(kind: "undo" | "redo"): boolean {
    for (;;) {
      const entry = this.virtualStacks()[kind].at(-1);
      if (!entry) return false;

      if (this.onLocalOp && (this.deferred.length > 0 || this.history.isEntryPending(entry))) {
        const { expectedOp, targetOp } = historyDirectionOps(kind, entry);
        const resolved = resolveCollaborativeUndoOp(this.effectiveDoc, expectedOp, targetOp);
        if (resolved.kind === "obsolete") return false;
        if (resolved.kind === "conflict") {
          this.onHistoryFailure?.(resolved.message);
          return false;
        }
        const checked = this.validateForLocalApply(this.effectiveDoc, resolved.op);
        if (!checked.ok) {
          this.onHistoryFailure?.(checked.message);
          return false;
        }
        this.deferred.push({ kind, entry });
        this.effectiveDoc = checked.doc;
        this.emit([...checked.changed], true);
        return true;
      }

      const outcome = this.resolveAndSubmitHistoryStep(kind, entry, { retireOnConflict: true });
      if (outcome === "applied") return true;
      if (outcome === "obsolete") continue;
      return false;
    }
  }

  undo(): boolean { return this.move("undo"); }
  redo(): boolean { return this.move("redo"); }
}
