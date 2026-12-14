import { WHITEBOARD_CONFIG } from "@orbmeet/whiteboard-core/config";
import {
  createEmptyBoardDocument,
  type BoardDocument,
  type PageId,
} from "@orbmeet/whiteboard-core/document";
import {
  applyBoardOp,
  estimateJsonBytes,
  invertBoardOpFull,
  splitBoardOpForWire,
  type AtomicBoardOp,
  type BoardOp,
  type OpActor,
} from "@orbmeet/whiteboard-core/ops";
import type { SequencedOp } from "@orbmeet/whiteboard-core/wire";

import { BoardHistory, type HistoryChange } from "./history.ts";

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

const OP_WIRE_ENVELOPE_OVERHEAD_BYTES = 128;

export interface PendingOp {
  clientOpId: string;
  op: BoardOp;
}

export type StoreListener = (doc: BoardDocument, changedPageIds: readonly PageId[], isLocal: boolean) => void;

/**
 * Authoritative + optimistic local document store (single source of truth for
 * unacknowledged pending ops).
 *
 * Keeps `confirmedDoc` (latest server-committed state at `seq`) plus an
 * ordered queue of optimistic `pending` ops. On reconnect `welcome`, confirmed
 * ops (matched by `clientOpId`) drop from `pending` and any remaining ops are
 * returned for clean idempotent resend.
 */
export class BoardStore {
  private confirmedDoc: BoardDocument;
  private confirmedSeq = 0;
  private _hydrated = false;
  private effectiveDoc: BoardDocument;
  private pending: PendingOp[] = [];
  private history = new BoardHistory();
  private readonly listeners = new Set<StoreListener>();
  private onLocalOp?: (clientOpId: string, op: BoardOp) => void;
  private actorProvider: () => OpActor | null;

  constructor(options: {
    initialDocument?: BoardDocument;
    onLocalOp?: (clientOpId: string, op: BoardOp) => void;
    actorProvider?: () => OpActor | null;
  } = {}) {
    this.confirmedDoc = options.initialDocument ?? createEmptyBoardDocument();
    this.effectiveDoc = this.confirmedDoc;
    this.onLocalOp = options.onLocalOp;
    this.actorProvider = options.actorProvider ?? (() => null);
  }

  setLocalOpSink(sink?: (clientOpId: string, op: BoardOp) => void): void {
    this.onLocalOp = sink;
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
    return Boolean(this.history.next("undo"));
  }

  get canRedo(): boolean {
    return Boolean(this.history.next("redo"));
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

  private emit(changedPageIds: readonly PageId[], isLocal = false): void {
    for (const listener of this.listeners) {
      listener(this.effectiveDoc, changedPageIds, isLocal);
    }
  }

  private recomputeEffective(): void {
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
    this.effectiveDoc = doc;
  }

  /**
   * Replace confirmed state on full welcome hydration or restore.
   * When `preservePending` is true (normal reconnect), rebases unacknowledged
   * local ops on top of the hydrated document and returns them for resend.
   */
  hydrate(
    seq: number,
    doc: BoardDocument,
    options: { preservePending?: boolean } = {},
  ): readonly PendingOp[] {
    this._hydrated = true;
    this.confirmedSeq = seq;
    this.confirmedDoc = doc;
    if (options.preservePending) {
      this.recomputeEffective();
    } else {
      this.pending = [];
      this.history = new BoardHistory();
      this.effectiveDoc = doc;
    }
    this.emit(this.effectiveDoc.pages.map((p) => p.id), false);
    return this.pending;
  }

  /**
   * Apply fast delta catch-up ops received in `welcome`. Drops any pending ops
   * whose `clientOpId` was already committed in the delta for the local actor
   * and returns remaining unacknowledged pending ops for resend.
   */
  applyWelcomeDelta(seq: number, ops: readonly SequencedOp[]): readonly PendingOp[] {
    this._hydrated = true;
    const localActorId = this.actorProvider()?.userId ?? null;
    const changed = new Set<PageId>();
    for (const entry of ops) {
      const isLocalEntry = Boolean(entry.clientOpId && (localActorId === null || entry.actorId === localActorId));
      if (entry.seq <= this.confirmedSeq) {
        if (isLocalEntry && entry.clientOpId) this.settle(entry.clientOpId, true);
        continue;
      }
      if (isLocalEntry && entry.clientOpId) {
        this.history.rebaseInverse(entry.clientOpId, this.confirmedDoc, entry.op);
        this.settle(entry.clientOpId, true);
      }
      const res = applyBoardOp(this.confirmedDoc, entry.op, {
        userId: entry.actorId,
        userName: "",
        trustAuthorship: true,
      });
      if (res.ok) {
        this.confirmedDoc = res.doc;
        this.confirmedSeq = entry.seq;
        for (const p of res.changedPageIds) changed.add(p);
      }
    }
    this.confirmedSeq = Math.max(this.confirmedSeq, seq);
    this.recomputeEffective();
    this.emit([...changed], false);
    return this.pending;
  }

  /** Reconcile a single broadcast server op (including idempotent reconnect echoes). */
  applyRemoteOp(seq: number, actorId: string, op: BoardOp, clientOpId?: string): void {
    if (seq <= this.confirmedSeq) {
      // Idempotent dedupe echo of an already-applied op: recompute if we just cleared a pending entry
      if (clientOpId && this.settle(clientOpId, true)) {
        this.recomputeEffective();
        this.emit(this.effectiveDoc.pages.map((p) => p.id));
      }
      return;
    }
    if (clientOpId) {
      this.history.rebaseInverse(clientOpId, this.confirmedDoc, op);
      this.settle(clientOpId, true);
    }
    const res = applyBoardOp(this.confirmedDoc, op, {
      userId: actorId,
      userName: "",
      trustAuthorship: true,
    });
    if (res.ok) {
      this.confirmedDoc = res.doc;
      this.confirmedSeq = seq;
      this.recomputeEffective();
      this.emit(res.changedPageIds);
    }
  }

  private settle(id: string, accepted: boolean): boolean {
    const index = this.pending.findIndex(item => item.clientOpId === id);
    if (index === -1) return false;
    this.pending.splice(index, 1);
    this.history.settle(id, accepted);
    return true;
  }

  handleNack(clientOpId: string): void {
    if (!this.settle(clientOpId, false)) return;
    this.recomputeEffective();
    this.emit(this.effectiveDoc.pages.map(page => page.id));
  }

  /**
   * Apply an optimistic local op, automatically chunking oversized batches/deletes
   * so every wire frame respects `MAX_BATCH_OPS`, push to undo history if
   * undoable, and dispatch to sync.
   */
  dispatch(op: BoardOp, options: { recordHistory?: boolean } = {}): boolean {
    return this.submit(op, options.recordHistory === false ? null : "edit");
  }

  private submit(rawOp: BoardOp, history: HistoryChange | "edit" | null): boolean {
    const before = this.effectiveDoc;
    const op = expandPageClearOp(before, rawOp);
    if (!op) return false;
    const actor = this.actorProvider();
    const chunks = splitBoardOpForWire(op);

    // Reject single-element ops whose wire frame exceeds the server's frame cap
    // before enqueueing them, preventing an unsendable pending op / reconnect loop.
    if (this.onLocalOp) {
      for (const chunk of chunks) {
        if (estimateJsonBytes(chunk) + OP_WIRE_ENVELOPE_OVERHEAD_BYTES > WHITEBOARD_CONFIG.MAX_CLIENT_FRAME_BYTES) {
          return false;
        }
      }
    }

    // Validate all chunks transactionally against local state first
    let cursor = before;
    const changed = new Set<PageId>();
    for (const chunk of chunks) {
      const res = applyBoardOp(cursor, chunk, actor);
      if (!res.ok) return false;
      cursor = res.doc;
      for (const pid of res.changedPageIds) changed.add(pid);
    }

    const outgoing = this.onLocalOp
      ? chunks.map(chunk => ({ clientOpId: "op_" + crypto.randomUUID(), op: chunk }))
      : [];
    if (history === "edit") {
      const inverse = invertBoardOpFull(before, op);
      history = inverse ? { kind: "edit", entry: { forward: op, inverse } } : null;
    }
    if (history) this.history.record(history, outgoing.map(item => item.clientOpId));
    if (!this.onLocalOp) this.confirmedDoc = cursor;
    this.pending.push(...outgoing);
    this.effectiveDoc = cursor;
    this.emit([...changed], true);
    for (const item of outgoing) this.onLocalOp?.(item.clientOpId, item.op);
    return true;
  }

  private move(kind: "undo" | "redo"): boolean {
    for (let entry = this.history.next(kind); entry; entry = this.history.next(kind)) {
      const op = kind === "undo" ? entry.inverse : entry.forward;
      if (this.submit(op, { kind, entry })) return true;
      // A peer deleted the target.
      this.history.record({ kind: "forget", entry }, []);
    }
    return false;
  }

  undo(): boolean { return this.move("undo"); }
  redo(): boolean { return this.move("redo"); }
}
