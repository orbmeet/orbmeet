import { Errors } from "@/lib/app-errors";

const MAX_QUEUE_DEPTH = 64;

/**
 * Runs work one piece at a time, in the order it was handed over. A piece
 * that fails does not stop the ones behind it. A piece with a `deadline` (ms
 * since the epoch) whose turn comes after it is refused (BUSY) unrun, and a
 * queue past `MAX_QUEUE_DEPTH` sheds excess load immediately.
 */
export class SerialQueue {
  private tail: Promise<unknown> = Promise.resolve();
  private pending = 0;

  run<T>(work: () => Promise<T>, deadline: number | null = null): Promise<T> {
    if (this.pending >= MAX_QUEUE_DEPTH) {
      return Promise.reject(Errors.BUSY());
    }
    this.pending += 1;
    const result = this.tail.then(() => {
      if (deadline !== null && Date.now() > deadline) throw Errors.BUSY();
      return work();
    });
    this.tail = result.then(
      () => {
        this.pending -= 1;
      },
      () => {
        this.pending -= 1;
      },
    );
    return result;
  }
}
