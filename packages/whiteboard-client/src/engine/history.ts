import type { BoardOp } from "@orbmeet/whiteboard-core/ops";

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

/**
 * History has the same confirmed / pending boundary as the document. Each undo
 * or redo has its own wire IDs. Rejecting one removes just that transition,
 * then later local actions are replayed in order.
 */
export class BoardHistory {
  private readonly confirmed: Stacks = { undo: [], redo: [] };
  private readonly pending: Array<{ change: HistoryChange; waiting: Set<string>; size: number }> = [];
  private visible = this.confirmed;

  next(kind: "undo" | "redo"): Entry | undefined {
    return this.visible[kind].at(-1);
  }

  record(change: HistoryChange, ids: string[]): void {
    this.pending.push({ change, waiting: new Set(ids), size: ids.length });
    this.refresh();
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
