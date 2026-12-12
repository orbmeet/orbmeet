import { describe, expect, it } from "vitest";
import { ReceiverRateLimiter } from "./receiver-rate-limiter";

describe("ReceiverRateLimiter", () => {
  it("enforces maxTrackedSenders even below 50 and evicts least-recently-active senders", () => {
    const limiter = new ReceiverRateLimiter(2, 60_000, 3);

    // Exhaust sender A's quota.
    expect(limiter.shouldAllow("a")).toBe(true);
    expect(limiter.shouldAllow("a")).toBe(true);
    expect(limiter.shouldAllow("a")).toBe(false);

    // B and C fill the remaining slots.
    expect(limiter.shouldAllow("b")).toBe(true);
    expect(limiter.shouldAllow("c")).toBe(true);

    // A keeps spamming -> stays most-recently-active, so B (idle) is evicted when D arrives, not A.
    expect(limiter.shouldAllow("a")).toBe(false);
    expect(limiter.shouldAllow("d")).toBe(true);
    expect(limiter.shouldAllow("a")).toBe(false);
  });
});
