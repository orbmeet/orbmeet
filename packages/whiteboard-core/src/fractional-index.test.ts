import { describe, expect, it } from "vitest";
import {
  compareFractionalIndex,
  generateKeyAfter,
  generateKeyBetween,
  generateNKeysBetween,
  isFractionalIndex,
  isSafeClientFractionalIndex,
  MAX_CLIENT_FRACTIONAL_INDEX_LENGTH,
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

  it("handles 50 repeated Send-to-Back insertions above PDF background a0 without trailing zeroes", () => {
    let upper = generateKeyBetween("a0", null);
    for (let i = 0; i < 50; i += 1) {
      const next = generateKeyBetween("a0", upper);
      expect(isFractionalIndex(next)).toBe(true);
      expect(compareFractionalIndex("a0", next)).toBe(-1);
      expect(compareFractionalIndex(next, upper)).toBe(-1);
      upper = next;
    }
  });

  it("structurally validates fractional index keys", () => {
    expect(isFractionalIndex("a0")).toBe(true);
    expect(isFractionalIndex("a0V")).toBe(true);
    expect(isFractionalIndex("a00")).toBe(false);
    expect(isFractionalIndex("z1")).toBe(false);
    expect(isFractionalIndex("A00000000000000000000000000")).toBe(false);
    expect(isFractionalIndex("a!")).toBe(false);
    expect(isFractionalIndex("a_0")).toBe(false);
    expect(isFractionalIndex("")).toBe(false);

    const smallest = "A00000000000000000000000001";
    const beforeSmallest = generateKeyBetween(null, smallest);
    expect(isFractionalIndex(beforeSmallest)).toBe(true);
    expect(compareFractionalIndex(beforeSmallest, smallest)).toBe(-1);
  });

  it("enforces client zIndex length ceiling and keeps generateKeyAfter bounded under 256 chars", () => {
    const safeKey = `a0${"1".repeat(MAX_CLIENT_FRACTIONAL_INDEX_LENGTH - 2)}`;
    const tooLongKey = `a0${"1".repeat(MAX_CLIENT_FRACTIONAL_INDEX_LENGTH - 1)}`;
    expect(isSafeClientFractionalIndex(safeKey)).toBe(true);
    expect(isSafeClientFractionalIndex(tooLongKey)).toBe(false);

    // Generating a key after a safe near-limit key stays strictly ascending and within client ceiling
    const nearClientCeiling = `y${"z".repeat(25)}${"V".repeat(160)}`;
    expect(isSafeClientFractionalIndex(nearClientCeiling)).toBe(true);
    const afterSafe = generateKeyAfter(nearClientCeiling);
    expect(isSafeClientFractionalIndex(afterSafe)).toBe(true);
    expect(compareFractionalIndex(nearClientCeiling, afterSafe)).toBe(-1);

    // Generating a key after a safe near-max integer (just below LARGEST_INTEGER)
    // uses generateKeyBetween(lower, LARGEST_INTEGER) so it never sorts backwards!
    const nearMaxSafe = `z${"z".repeat(25)}y`;
    expect(isSafeClientFractionalIndex(nearMaxSafe)).toBe(true);
    const afterNearMax = generateKeyAfter(nearMaxSafe);
    expect(isSafeClientFractionalIndex(afterNearMax)).toBe(true);
    expect(compareFractionalIndex(nearMaxSafe, afterNearMax)).toBe(-1);

    // LARGEST_INTEGER and legacy 256-char ceiling keys are rejected as client input,
    // and generateKeyAfter never throws on them
    const legacyCeiling = `z${"z".repeat(26)}${"V".repeat(229)}`;
    expect(isFractionalIndex(legacyCeiling)).toBe(true);
    expect(isSafeClientFractionalIndex(legacyCeiling)).toBe(false);
    const afterLegacy = generateKeyAfter(legacyCeiling);
    expect(isSafeClientFractionalIndex(afterLegacy)).toBe(true);
  });
});
