import {
  createEmptyBoardDocument,
  type BoardDocument,
  type PageId,
} from "@orbmeet/whiteboard-core/document";
import {
  applyBoardOp,
  invertBoardOpFull,
  type BoardOp,
  type OpActor,
} from "@orbmeet/whiteboard-core/ops";
import type { SequencedOp } from "@orbmeet/whiteboard-core/wire";

interface PendingOp {
  clientOpId: string;
  op: BoardOp;
}

interface HistoryEntry {
  clientOpId: string;
  forward: BoardOp;
  inverse: BoardOp;
}

const MAX_UNDO_HISTORY = 100;

export type StoreListener = (doc: BoardDocument, changedPageIds: readonly PageId[]) => void;

/**
 * Authoritative + optimistic local document store.
 *
 * Keeps `confirmedDoc` (latest server-committed state at `seq`) plus an
 * ordered queue of optimistic `pending` ops. When a server op arrives,
 * `confirmedDoc` advances and remaining pending ops rebase cleanly on top.
 * When a `nack` arrives, the rejected op is dropped and local state snaps back
 * to valid truth automatically.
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

  /** Replace confirmed state on full welcome hydration or restore. */
  hydrate(seq: number, doc: BoardDocument): void {
    this.confirmedSeq = seq;
    this.confirmedDoc = doc;
    this.pending = [];
    this.effectiveDoc = doc;
    this.emit(doc.pages.map((p) => p.id));
  }

  /** Apply fast delta catch-up ops received in `welcome`. */
  applyWelcomeDelta(seq: number, ops: readonly SequencedOp[]): void {
    const changed = new Set<PageId>();
    for (const entry of ops) {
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
    this.confirmedSeq = Math.max(this.confirmedSeq, seq);
    this.recomputeEffective();
    this.emit([...changed]);
  }

  /** Reconcile a single broadcast server op. */
  applyRemoteOp(seq: number, actorId: string, op: BoardOp, clientOpId?: string): void {
    if (seq <= this.confirmedSeq) return;
    if (clientOpId) {
      this.pending = this.pending.filter((p) => p.clientOpId !== clientOpId);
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
    this.undoStack = this.undoStack.filter((entry) => entry.clientOpId !== clientOpId);
    if (this.pending.length !== before) {
      this.recomputeEffective();
      this.emit(this.effectiveDoc.pages.map((p) => p.id));
    }
  }

  /** Apply an optimistic local op, push to undo history if undoable, and dispatch to sync. */
  dispatch(op: BoardOp, options: { recordHistory?: boolean } = {}): boolean {
    const before = this.effectiveDoc;
    const actor = this.actorProvider();
    const res = applyBoardOp(before, op, actor);
    if (!res.ok) return false;

    this.opCounter += 1;
    const clientOpId = `op_${Date.now().toString(36)}_${this.opCounter}`;

    const recordHistory = options.recordHistory ?? true;
    if (recordHistory) {
      const inverse = invertBoardOpFull(before, op);
      if (inverse) {
        this.undoStack.push({ clientOpId, forward: op, inverse });
        if (this.undoStack.length > MAX_UNDO_HISTORY) {
          this.undoStack.shift();
        }
        this.redoStack = [];
      }
    }

    if (this.onLocalOp) {
      this.pending.push({ clientOpId, op });
      this.effectiveDoc = res.doc;
      this.emit(res.changedPageIds);
      this.onLocalOp(clientOpId, op);
    } else {
      // Local/offline read-write mode (tests or local preview)
      this.confirmedDoc = res.doc;
      this.effectiveDoc = res.doc;
      this.emit(res.changedPageIds);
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
