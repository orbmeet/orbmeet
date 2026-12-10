import { describe, expect, it } from "vitest";
import {
  compareFractionalIndex,
  generateKeyBetween,
  generateNKeysBetween,
  isFractionalIndex,
} from "./fractional-index.ts";

describe("fractional-index", () => {
  it("generates strictly ordered keys at start, end, and middle", () => {
    const first = generateKeyBetween(null, null);
    const second = generateKeyBetween(first, null);
    const zero = generateKeyBetween(null, first);
    const mid = generateKeyBetween(first, second);

    expect(compareFractionalIndex(zero, first)).toBe(-1);
    expect(compareFractionalIndex(first, mid)).toBe(-1);
    expect(compareFractionalIndex(mid, second)).toBe(-1);
    expect(isFractionalIndex(zero)).toBe(true);
    expect(isFractionalIndex(mid)).toBe(true);
  });

  it("handles repeated midpoint subdivision without collisions", () => {
    let lo = generateKeyBetween(null, null);
    const hi = generateKeyBetween(lo, null);
    for (let i = 0; i < 60; i += 1) {
      const next = generateKeyBetween(lo, hi);
      expect(compareFractionalIndex(lo, next)).toBe(-1);
      expect(compareFractionalIndex(next, hi)).toBe(-1);
      lo = next;
    }
  });

  it("handles repeated prepending below initial key", () => {
    let head = generateKeyBetween(null, null);
    for (let i = 0; i < 100; i += 1) {
      const prev = generateKeyBetween(null, head);
      expect(compareFractionalIndex(prev, head)).toBe(-1);
      head = prev;
    }
  });

  it("generates N strictly ascending keys between bounds", () => {
    const lo = generateKeyBetween(null, null);
    const hi = generateKeyBetween(lo, null);
    const keys = generateNKeysBetween(lo, hi, 15);
    expect(keys).toHaveLength(15);
    let prev = lo;
    for (const k of keys) {
      expect(compareFractionalIndex(prev, k)).toBe(-1);
      prev = k;
    }
    expect(compareFractionalIndex(prev, hi)).toBe(-1);
  });
});
