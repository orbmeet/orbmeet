import type { BoardDocument } from "@orbmeet/whiteboard-core/document";
import { invertBoardOpFull, type AtomicBoardOp, type BoardOp } from "@orbmeet/whiteboard-core/ops";

const LIMIT = 500;
let nextHistoryEntrySeq = 0;

export interface HistoryEntry {
  readonly id: string;
  forward: BoardOp;
  inverse: BoardOp;
}

export function createHistoryEntry(forward: BoardOp, inverse: BoardOp, id?: string): HistoryEntry {
  return {
    id: id ?? `hist_${++nextHistoryEntrySeq}`,
    forward,
    inverse,
  };
}

export type HistoryChange = { kind: "edit" | "undo" | "redo" | "forget"; entry: HistoryEntry };

export interface HistoryStacks {
  undo: HistoryEntry[];
  redo: HistoryEntry[];
}

export function applyHistoryChange(stacks: HistoryStacks, { kind, entry }: HistoryChange): boolean {
  if (kind === "edit") {
    stacks.undo.push(entry);
    let trimmed = false;
    if (stacks.undo.length > LIMIT) {
      stacks.undo.shift();
      trimmed = true;
    }
    stacks.redo.length = 0;
    return trimmed;
  }
  if (kind === "forget") {
    stacks.undo = stacks.undo.filter((item) => item.id !== entry.id);
    stacks.redo = stacks.redo.filter((item) => item.id !== entry.id);
    return false;
  }
  const from = stacks[kind];
  const index = from.findIndex((item) => item.id === entry.id);
  if (index === -1) return false;
  const [matched] = from.splice(index, 1);
  stacks[kind === "undo" ? "redo" : "undo"].push(matched);
  return false;
}

/**
 * True when an entry's undo inverse restores prior state that another
 * collaborator could have overwritten while we were disconnected (so settling
 * via a full snapshot without `confirmedBefore` cannot safely reconstruct the
 * inverse). Only pure element-creation inverses (`element.delete`) carry no
 * pre-disconnect value assumptions; replacing an existing element via
 * `element.upsert` and appending table rows/columns (whose inverse restores
 * the previous table extent) are value-dependent.
 */
function hasValueDependentInverse(entry: HistoryEntry): boolean {
  const inverseOps: readonly AtomicBoardOp[] =
    entry.inverse.op === "batch" ? entry.inverse.ops : [entry.inverse];
  return inverseOps.some((sub) => sub.op !== "element.delete");
}

interface PendingHistoryAction {
  change: HistoryChange;
  waiting: Set<string>;
  chunkIds: string[];
  chunkForwards: Map<string, AtomicBoardOp[]>;
  chunkInverses: Map<string, AtomicBoardOp[]>;
  unsafeSnapshotSettled: boolean;
}

/**
 * History has the same confirmed / pending boundary as the document. Each edit,
 * undo, or redo tracks its own wire chunk IDs and stable `HistoryEntry.id` so:
 * - Previewed deferred edits and their submitted entries share one identity.
 * - Multi-chunk ops retain per-chunk inverses even when a chunk settles via a
 *   duplicate reconnect acknowledgement (`seq <= confirmedSeq`).
 * - Both original edits and redos rebase their undo inverse against the
 *   server-confirmed document immediately before commit.
 * - Rejecting a pending action rolls back just that transition.
 */
export interface PendingHistoryLink {
  entry: HistoryEntry;
  kind: "edit" | "undo" | "redo";
  waitingClientOpIds: string[];
}

export class BoardHistory {
  private readonly confirmed: HistoryStacks = { undo: [], redo: [] };
  private readonly pending: PendingHistoryAction[] = [];
  private visible: HistoryStacks = this.confirmed;
  private onTrimmed?: () => void;

  setTrimmedHandler(handler?: () => void): void {
    this.onTrimmed = handler;
  }

  snapshotVisible(): HistoryStacks {
    return {
      undo: this.visible.undo.slice(),
      redo: this.visible.redo.slice(),
    };
  }

  findEntry(kind: "undo" | "redo", entryId: string): HistoryEntry | undefined {
    return this.visible[kind].find((item) => item.id === entryId);
  }

  isEntryPending(entry: HistoryEntry): boolean {
    return this.pending.some((item) => item.change.entry.id === entry.id && item.waiting.size > 0);
  }

  exportPendingLinks(): PendingHistoryLink[] {
    const links: PendingHistoryLink[] = [];
    for (const action of this.pending) {
      if (action.waiting.size === 0 || action.change.kind === "forget") continue;
      links.push({
        entry: structuredClone(action.change.entry),
        kind: action.change.kind,
        waitingClientOpIds: [...action.waiting],
      });
    }
    return links;
  }

  record(
    change: HistoryChange,
    ids: string[],
    initialChunkInverses?: ReadonlyMap<string, AtomicBoardOp[]>,
    initialChunkForwards?: ReadonlyMap<string, AtomicBoardOp[]>,
  ): void {
    const chunkForwards = new Map<string, AtomicBoardOp[]>();
    if (initialChunkForwards) {
      for (const [id, ops] of initialChunkForwards) {
        chunkForwards.set(id, ops);
      }
    }
    const chunkInverses = new Map<string, AtomicBoardOp[]>();
    if (initialChunkInverses) {
      for (const [id, ops] of initialChunkInverses) {
        chunkInverses.set(id, ops);
      }
    }
    this.pending.push({
      change,
      waiting: new Set(ids),
      chunkIds: ids.slice(),
      chunkForwards,
      chunkInverses,
      unsafeSnapshotSettled: false,
    });
    this.refresh();
  }

  /**
   * Recompute an edit, undo, or redo's `(forward, inverse)` pair symmetrically
   * against the server-confirmed document immediately before `confirmedOp`
   * commits. Keeping both sides synchronized ensures multi-cycle undo/redo
   * preserves concurrent peer edits on every subsequent cycle.
   */
  rebaseInverse(id: string, confirmedBefore: BoardDocument, confirmedOp: BoardOp): void {
    const action = this.pending.find((item) => item.waiting.has(id));
    if (!action || action.change.kind === "forget") return;
    const confirmedList: AtomicBoardOp[] = confirmedOp.op === "batch" ? confirmedOp.ops : [confirmedOp];
    const chunkInverse = invertBoardOpFull(confirmedBefore, confirmedOp);
    const inverseList: AtomicBoardOp[] = chunkInverse
      ? (chunkInverse.op === "batch" ? chunkInverse.ops : [chunkInverse])
      : [];
    if (action.change.kind === "undo") {
      // `confirmedOp` is the (possibly narrowed) undo op that actually committed;
      // its inverse against `confirmedBefore` is the narrowed redo (`forward`).
      action.chunkInverses.set(id, confirmedList);
      action.chunkForwards.set(id, inverseList);
    } else {
      action.chunkForwards.set(id, confirmedList);
      action.chunkInverses.set(id, inverseList);
    }
  }

  settle(id: string, accepted: boolean, options: { fromFullSnapshot?: boolean } = {}): void {
    const index = this.pending.findIndex((action) => action.waiting.has(id));
    if (index === -1) return;
    const action = this.pending[index];
    if (accepted) {
      if (
        options.fromFullSnapshot
        && (action.change.kind !== "edit" || hasValueDependentInverse(action.change.entry))
      ) {
        action.unsafeSnapshotSettled = true;
      }
      action.waiting.delete(id);
      if (action.waiting.size === 0 && action.change.kind !== "forget") {
        this.finalizeRebasedPair(action);
      }
    } else if (action.chunkIds.length > 1) {
      // A partially applied multi-frame edit cannot safely be inverted as a whole.
      action.change = { kind: "forget", entry: action.change.entry };
      action.waiting.clear();
    } else {
      this.pending.splice(index, 1);
    }
    this.refresh();
  }

  private finalizeRebasedPair(action: PendingHistoryAction): void {
    if (action.unsafeSnapshotSettled) {
      // Settled via full snapshot without observing `confirmedBefore`: we cannot
      // safely reconstruct what a peer may have written immediately beforehand.
      action.change = { kind: "forget", entry: action.change.entry };
      return;
    }
    if (action.chunkInverses.size === 0 && action.chunkForwards.size === 0) return;

    const combine = (
      map: ReadonlyMap<string, AtomicBoardOp[]>,
      reverse: boolean,
    ): AtomicBoardOp[] => {
      const combined: AtomicBoardOp[] = [];
      if (reverse) {
        for (let i = action.chunkIds.length - 1; i >= 0; i -= 1) {
          const part = map.get(action.chunkIds[i]);
          if (part) combined.push(...part);
        }
      } else {
        for (let i = 0; i < action.chunkIds.length; i += 1) {
          const part = map.get(action.chunkIds[i]);
          if (part) combined.push(...part);
        }
      }
      return combined;
    };

    const isUndo = action.change.kind === "undo";
    const combinedInverse = action.chunkInverses.size > 0
      ? combine(action.chunkInverses, !isUndo)
      : null;
    const combinedForward = action.chunkForwards.size > 0
      ? combine(action.chunkForwards, isUndo)
      : null;

    if (
      (combinedInverse !== null && combinedInverse.length === 0)
      || (combinedForward !== null && combinedForward.length === 0)
    ) {
      action.change = { kind: "forget", entry: action.change.entry };
      return;
    }
    if (combinedInverse && combinedInverse.length > 0) {
      action.change.entry.inverse =
        combinedInverse.length === 1 ? combinedInverse[0] : { op: "batch", ops: combinedInverse };
    }
    if (combinedForward && combinedForward.length > 0) {
      action.change.entry.forward =
        combinedForward.length === 1 ? combinedForward[0] : { op: "batch", ops: combinedForward };
    }
  }

  private refresh(): void {
    let trimmed = false;
    while (this.pending[0]?.waiting.size === 0) {
      if (applyHistoryChange(this.confirmed, this.pending.shift()!.change)) {
        trimmed = true;
      }
    }
    this.visible = this.pending.length
      ? { undo: this.confirmed.undo.slice(), redo: this.confirmed.redo.slice() }
      : this.confirmed;
    for (const { change } of this.pending) applyHistoryChange(this.visible, change);
    if (trimmed) this.onTrimmed?.();
  }
}
