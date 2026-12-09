/** Serializes browser media mutations without dropping later user intent. */
export class MediaOperationQueue {
  private tail: Promise<void> = Promise.resolve();
  private disposed = false;

  get isDisposed(): boolean {
    return this.disposed;
  }

  enqueue(operation: () => Promise<void>): Promise<void> {
    if (this.disposed) return Promise.resolve();
    const run = this.tail.then(
      () => (this.disposed ? undefined : operation()),
      () => (this.disposed ? undefined : operation()),
    );
    this.tail = run.catch(() => undefined);
    return run;
  }

  /** Prevents queued or future operations from running after unmount/teardown. */
  dispose(): void {
    this.disposed = true;
  }
}
