export class ReceiverRateLimiter {
  private windows = new Map<string, number[]>();
  private lastPrunedAt = 0;

  constructor(
    private maxRate = 10,
    private windowMs = 1000,
    private maxTrackedSenders = 500,
  ) {}

  private prune(now: number, cutoff: number): void {
    const overCap = this.windows.size > this.maxTrackedSenders;
    if (!overCap && now - this.lastPrunedAt <= 10_000) return;
    this.lastPrunedAt = now;
    for (const [k, v] of this.windows) {
      if (v.length === 0 || v[v.length - 1] < cutoff) this.windows.delete(k);
    }
    while (this.windows.size > this.maxTrackedSenders) {
      const oldestKey = this.windows.keys().next().value;
      if (oldestKey === undefined) break;
      this.windows.delete(oldestKey);
    }
  }

  private touch(senderId: string, timestamps: number[]): void {
    // Re-insert so Map iteration order tracks least-recently-active senders.
    this.windows.delete(senderId);
    this.windows.set(senderId, timestamps);
  }

  shouldAllow(senderId: string): boolean {
    const now = Date.now();
    const cutoff = now - this.windowMs;

    let timestamps = this.windows.get(senderId);
    if (!timestamps) {
      this.windows.set(senderId, [now]);
      this.prune(now, cutoff);
      return true;
    }

    // Drop timestamps outside the sliding window
    const firstValid = timestamps.findIndex((t) => t > cutoff);
    if (firstValid > 0) timestamps = timestamps.slice(firstValid);
    else if (firstValid === -1) timestamps = [];

    if (timestamps.length >= this.maxRate) {
      this.touch(senderId, timestamps);
      this.prune(now, cutoff);
      return false;
    }

    timestamps.push(now);
    this.touch(senderId, timestamps);
    this.prune(now, cutoff);

    return true;
  }
}
