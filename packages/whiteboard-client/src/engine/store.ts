import {
  createEmptyBoardDocument,
  type BoardDocument,
  type PageId,
} from "@orbmeet/whiteboard-core/document";
import {
  applyBoardOp,
  invertBoardOpFull,
  splitBoardOpForWire,
  type BoardOp,
  type OpActor,
} from "@orbmeet/whiteboard-core/ops";
import type { SequencedOp } from "@orbmeet/whiteboard-core/wire";

export interface PendingOp {
  clientOpId: string;
  op: BoardOp;
}

interface HistoryEntry {
  clientOpIds: string[];
  forward: BoardOp;
  inverse: BoardOp;
}

const MAX_UNDO_HISTORY = 100;

export type StoreListener = (doc: BoardDocument, changedPageIds: readonly PageId[]) => void;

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
  private effectiveDoc: BoardDocument;
  private pending: PendingOp[] = [];
  private undoStack: HistoryEntry[] = [];
  private redoStack: HistoryEntry[] = [];
  private readonly listeners = new Set<StoreListener>();
  private onLocalOp?: (clientOpId: string, op: BoardOp) => void;
  private actorProvider: () => OpActor | null;
  private opCounter = 0;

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

  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  get canRedo(): boolean {
    return this.redoStack.length > 0;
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

  private emit(changedPageIds: readonly PageId[]): void {
    for (const listener of this.listeners) {
      listener(this.effectiveDoc, changedPageIds);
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
    this.confirmedSeq = seq;
    this.confirmedDoc = doc;
    if (options.preservePending) {
      this.recomputeEffective();
    } else {
      this.pending = [];
      this.effectiveDoc = doc;
    }
    this.emit(this.effectiveDoc.pages.map((p) => p.id));
    return this.pending;
  }

  /**
   * Apply fast delta catch-up ops received in `welcome`. Drops any pending ops
   * whose `clientOpId` was already committed in the delta and returns remaining
   * unacknowledged pending ops for resend.
   */
  applyWelcomeDelta(seq: number, ops: readonly SequencedOp[]): readonly PendingOp[] {
    const changed = new Set<PageId>();
    const ackedClientOpIds = new Set<string>();
    const unmatchedOpsWithoutId: string[] = [];
    for (const entry of ops) {
      if (entry.clientOpId) {
        ackedClientOpIds.add(entry.clientOpId);
      } else if (entry.seq > this.confirmedSeq) {
        unmatchedOpsWithoutId.push(JSON.stringify(entry.op));
      }
      if (entry.seq <= this.confirmedSeq) continue;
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
    if (ackedClientOpIds.size > 0) {
      this.pending = this.pending.filter((p) => !ackedClientOpIds.has(p.clientOpId));
    }
    if (unmatchedOpsWithoutId.length > 0 && this.pending.length > 0) {
      const consumed = new Set<number>();
      for (const serialized of unmatchedOpsWithoutId) {
        for (let i = 0; i < this.pending.length; i += 1) {
          if (!consumed.has(i) && JSON.stringify(this.pending[i].op) === serialized) {
            consumed.add(i);
            break;
          }
        }
      }
      if (consumed.size > 0) {
        this.pending = this.pending.filter((_, idx) => !consumed.has(idx));
      }
    }
    this.confirmedSeq = Math.max(this.confirmedSeq, seq);
    this.recomputeEffective();
    this.emit([...changed]);
    return this.pending;
  }

  /** Reconcile a single broadcast server op (including idempotent reconnect echoes). */
  applyRemoteOp(seq: number, actorId: string, op: BoardOp, clientOpId?: string): void {
    const removedPending = clientOpId
      ? this.pending.some((p) => p.clientOpId === clientOpId)
      : false;
    if (clientOpId) {
      this.pending = this.pending.filter((p) => p.clientOpId !== clientOpId);
    }
    if (seq <= this.confirmedSeq) {
      // Idempotent dedupe echo of an already-applied op: recompute if we just cleared a pending entry
      if (removedPending) {
        this.recomputeEffective();
        this.emit(this.effectiveDoc.pages.map((p) => p.id));
      }
      return;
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

  /** Roll back a rejected local op cleanly without disconnecting. */
  handleNack(clientOpId: string): void {
    const before = this.pending.length;
    this.pending = this.pending.filter((p) => p.clientOpId !== clientOpId);
    this.undoStack = this.undoStack.filter((entry) => !entry.clientOpIds.includes(clientOpId));
    if (this.pending.length !== before) {
      this.recomputeEffective();
      this.emit(this.effectiveDoc.pages.map((p) => p.id));
    }
  }

  /**
   * Apply an optimistic local op, automatically chunking oversized batches/deletes
   * so every wire frame respects `MAX_BATCH_OPS`, push to undo history if
   * undoable, and dispatch to sync.
   */
  dispatch(op: BoardOp, options: { recordHistory?: boolean } = {}): boolean {
    const before = this.effectiveDoc;
    const actor = this.actorProvider();
    const chunks = splitBoardOpForWire(op);

    // Validate all chunks transactionally against local state first
    let cursor = before;
    const changed = new Set<PageId>();
    const normalizedChunks: BoardOp[] = [];
    for (const chunk of chunks) {
      const res = applyBoardOp(cursor, chunk, actor);
      if (!res.ok) return false;
      cursor = res.doc;
      normalizedChunks.push(chunk);
      for (const pid of res.changedPageIds) changed.add(pid);
    }

    const clientOpIds: string[] = [];
    for (let i = 0; i < normalizedChunks.length; i += 1) {
      this.opCounter += 1;
      clientOpIds.push(`op_${Date.now().toString(36)}_${this.opCounter}`);
    }

    const recordHistory = options.recordHistory ?? true;
    if (recordHistory) {
      const inverse = invertBoardOpFull(before, op);
      if (inverse) {
        this.undoStack.push({ clientOpIds, forward: op, inverse });
        if (this.undoStack.length > MAX_UNDO_HISTORY) {
          this.undoStack.shift();
        }
        this.redoStack = [];
      }
    }

    if (this.onLocalOp) {
      for (let i = 0; i < normalizedChunks.length; i += 1) {
        this.pending.push({ clientOpId: clientOpIds[i], op: normalizedChunks[i] });
      }
      this.effectiveDoc = cursor;
      this.emit([...changed]);
      for (let i = 0; i < normalizedChunks.length; i += 1) {
        this.onLocalOp(clientOpIds[i], normalizedChunks[i]);
      }
    } else {
      // Local/offline read-write mode (tests or local preview)
      this.confirmedDoc = cursor;
      this.effectiveDoc = cursor;
      this.emit([...changed]);
    }
    return true;
  }

  undo(): boolean {
    while (this.undoStack.length > 0) {
      const entry = this.undoStack.pop()!;
      if (this.dispatch(entry.inverse, { recordHistory: false })) {
        this.redoStack.push(entry);
        return true;
      }
      // Target page or element was deleted remotely — skip gracefully!
    }
    return false;
  }

  redo(): boolean {
    while (this.redoStack.length > 0) {
      const entry = this.redoStack.pop()!;
      if (this.dispatch(entry.forward, { recordHistory: false })) {
        this.undoStack.push(entry);
        return true;
      }
    }
    return false;
  }
}
