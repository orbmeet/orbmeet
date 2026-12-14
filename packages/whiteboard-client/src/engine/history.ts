import type { BoardDocument } from "@orbmeet/whiteboard-core/document";
import { invertBoardOpFull, type AtomicBoardOp, type BoardOp } from "@orbmeet/whiteboard-core/ops";

const LIMIT = 100;
interface Entry {
  forward: BoardOp;
  inverse: BoardOp;
}

export type HistoryChange = { kind: "edit" | "undo" | "redo" | "forget"; entry: Entry };
interface Stacks {
  undo: Entry[];
  redo: Entry[];
}

function apply(stacks: Stacks, { kind, entry }: HistoryChange): void {
  if (kind === "edit") {
    stacks.undo.push(entry);
    if (stacks.undo.length > LIMIT) stacks.undo.shift();
    stacks.redo.length = 0;
    return;
  }
  if (kind === "forget") {
    stacks.undo = stacks.undo.filter(item => item !== entry);
    stacks.redo = stacks.redo.filter(item => item !== entry);
    return;
  }
  const from = stacks[kind];
  const index = from.indexOf(entry);
  if (index === -1) return;
  from.splice(index, 1);
  stacks[kind === "undo" ? "redo" : "undo"].push(entry);
}

interface PendingHistoryAction {
  change: HistoryChange;
  waiting: Set<string>;
  size: number;
  rebasedInverseChunks?: AtomicBoardOp[][];
}

/**
 * History has the same confirmed / pending boundary as the document. Each undo
 * or redo has its own wire IDs. Rejecting one removes just that transition,
 * then later local actions are replayed in order.
 */
export class BoardHistory {
  private readonly confirmed: Stacks = { undo: [], redo: [] };
  private readonly pending: PendingHistoryAction[] = [];
  private visible = this.confirmed;

  next(kind: "undo" | "redo"): Entry | undefined {
    return this.visible[kind].at(-1);
  }

  record(change: HistoryChange, ids: string[]): void {
    this.pending.push({ change, waiting: new Set(ids), size: ids.length });
    this.refresh();
  }

  /**
   * Recompute an edit's undo inverse against the server-confirmed document
   * immediately before `confirmedOp` commits, so concurrent peer edits to the
   * same field/cell are preserved when the local user later presses Undo.
   */
  rebaseInverse(id: string, confirmedBefore: BoardDocument, confirmedOp: BoardOp): void {
    const action = this.pending.find(item => item.waiting.has(id));
    if (!action || action.change.kind !== "edit") return;
    const chunkInverse = invertBoardOpFull(confirmedBefore, confirmedOp);
    if (action.size === 1) {
      if (chunkInverse) {
        action.change.entry.inverse = chunkInverse;
      } else {
        action.change = { kind: "forget", entry: action.change.entry };
      }
      return;
    }
    const parts = action.rebasedInverseChunks ?? [];
    if (chunkInverse) {
      parts.push(chunkInverse.op === "batch" ? chunkInverse.ops : [chunkInverse]);
    }
    action.rebasedInverseChunks = parts;
    if (action.waiting.size === 1) {
      const combined: AtomicBoardOp[] = [];
      for (let i = parts.length - 1; i >= 0; i -= 1) {
        combined.push(...parts[i]);
      }
      if (combined.length > 0) {
        action.change.entry.inverse = combined.length === 1 ? combined[0] : { op: "batch", ops: combined };
      } else {
        action.change = { kind: "forget", entry: action.change.entry };
      }
    }
  }

  settle(id: string, accepted: boolean): void {
    const index = this.pending.findIndex(action => action.waiting.has(id));
    if (index === -1) return;
    const action = this.pending[index];
    if (accepted) {
      action.waiting.delete(id);
    } else if (action.size > 1) {
      // A partially applied multi-frame edit cannot safely be inverted as a whole.
      action.change = { kind: "forget", entry: action.change.entry };
      action.waiting.clear();
    } else {
      this.pending.splice(index, 1);
    }
    this.refresh();
  }

  private refresh(): void {
    while (this.pending[0]?.waiting.size === 0) {
      apply(this.confirmed, this.pending.shift()!.change);
    }
    this.visible = this.pending.length
      ? { undo: this.confirmed.undo.slice(), redo: this.confirmed.redo.slice() }
      : this.confirmed;
    for (const { change } of this.pending) apply(this.visible, change);
  }
}
