import type { BoardDocument } from "@orbmeet/whiteboard-core/document";
import { invertBoardOpFull, type AtomicBoardOp, type BoardOp } from "@orbmeet/whiteboard-core/ops";

const LIMIT = 100;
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

export function applyHistoryChange(stacks: HistoryStacks, { kind, entry }: HistoryChange): void {
  if (kind === "edit") {
    stacks.undo.push(entry);
    if (stacks.undo.length > LIMIT) stacks.undo.shift();
    stacks.redo.length = 0;
    return;
  }
  if (kind === "forget") {
    stacks.undo = stacks.undo.filter((item) => item.id !== entry.id);
    stacks.redo = stacks.redo.filter((item) => item.id !== entry.id);
    return;
  }
  const from = stacks[kind];
  const index = from.findIndex((item) => item.id === entry.id);
  if (index === -1) return;
  const [matched] = from.splice(index, 1);
  stacks[kind === "undo" ? "redo" : "undo"].push(matched);
}

interface PendingHistoryAction {
  change: HistoryChange;
  waiting: Set<string>;
  chunkIds: string[];
  chunkInverses: Map<string, AtomicBoardOp[]>;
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
export class BoardHistory {
  private readonly confirmed: HistoryStacks = { undo: [], redo: [] };
  private readonly pending: PendingHistoryAction[] = [];
  private visible: HistoryStacks = this.confirmed;

  next(kind: "undo" | "redo"): HistoryEntry | undefined {
    return this.visible[kind].at(-1);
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

  hasEntry(kind: "undo" | "redo", entry: HistoryEntry): boolean {
    return this.visible[kind].some((item) => item.id === entry.id);
  }

  isEntryPending(entry: HistoryEntry): boolean {
    return this.pending.some((item) => item.change.entry.id === entry.id && item.waiting.size > 0);
  }

  record(
    change: HistoryChange,
    ids: string[],
    initialChunkInverses?: ReadonlyMap<string, AtomicBoardOp[]>,
  ): void {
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
      chunkInverses,
    });
    this.refresh();
  }

  /**
   * Recompute an edit or redo's undo inverse against the server-confirmed
   * document immediately before `confirmedOp` commits, so concurrent peer edits
   * to the same field/cell are preserved when the local user later presses Undo.
   */
  rebaseInverse(id: string, confirmedBefore: BoardDocument, confirmedOp: BoardOp): void {
    const action = this.pending.find((item) => item.waiting.has(id));
    if (!action || (action.change.kind !== "edit" && action.change.kind !== "redo")) return;
    const chunkInverse = invertBoardOpFull(confirmedBefore, confirmedOp);
    action.chunkInverses.set(
      id,
      chunkInverse ? (chunkInverse.op === "batch" ? chunkInverse.ops : [chunkInverse]) : [],
    );
  }

  settle(id: string, accepted: boolean): void {
    const index = this.pending.findIndex((action) => action.waiting.has(id));
    if (index === -1) return;
    const action = this.pending[index];
    if (accepted) {
      action.waiting.delete(id);
      if (action.waiting.size === 0 && (action.change.kind === "edit" || action.change.kind === "redo")) {
        this.finalizeRebasedInverse(action);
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

  private finalizeRebasedInverse(action: PendingHistoryAction): void {
    if (action.chunkInverses.size === 0) return;
    const combined: AtomicBoardOp[] = [];
    for (let i = action.chunkIds.length - 1; i >= 0; i -= 1) {
      const part = action.chunkInverses.get(action.chunkIds[i]);
      if (part) combined.push(...part);
    }
    if (combined.length > 0) {
      action.change.entry.inverse = combined.length === 1 ? combined[0] : { op: "batch", ops: combined };
    } else {
      action.change = { kind: "forget", entry: action.change.entry };
    }
  }

  private refresh(): void {
    while (this.pending[0]?.waiting.size === 0) {
      applyHistoryChange(this.confirmed, this.pending.shift()!.change);
    }
    this.visible = this.pending.length
      ? { undo: this.confirmed.undo.slice(), redo: this.confirmed.redo.slice() }
      : this.confirmed;
    for (const { change } of this.pending) applyHistoryChange(this.visible, change);
  }
}
