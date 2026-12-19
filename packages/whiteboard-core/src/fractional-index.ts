/**
 * Lexicographic fractional indexing (Greenspan algorithm) for deterministic
 * element z-ordering without ever renumbering sibling elements.
 *
 * Every key has an integer part prefixed by a length-sign byte (`A`..`Z` for
 * negative, `a`..`z` for non-negative) followed by an optional base-62
 * fractional suffix, guaranteeing strict UTF-16 code-unit order forever.
 */
const DIGITS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const ZERO = DIGITS[0];
const SMALLEST_INTEGER = "A00000000000000000000000000";
const LARGEST_INTEGER = "z" + "z".repeat(26);
const INTEGER_ZERO = "a0";
const KEY_PATTERN = /^[A-Za-z][0-9A-Za-z]{1,255}$/;
export const MAX_FRACTIONAL_INDEX_LENGTH = 256;
/** Safe upper bound for client-supplied keys so subsequent `generateKeyBetween` calls always have headroom. */
export const MAX_CLIENT_FRACTIONAL_INDEX_LENGTH = 192;

export type FractionalIndex = string;

export function isFractionalIndex(value: unknown): value is FractionalIndex {
  if (typeof value !== "string" || !KEY_PATTERN.test(value)) return false;
  if (value === SMALLEST_INTEGER) return false;
  const intLen = getIntegerLength(value[0]);
  if (intLen > value.length) return false;
  const fracPart = value.slice(intLen);
  if (fracPart.endsWith(ZERO)) return false;
  return true;
}

/**
 * Whether `value` is a valid fractional index with sufficient headroom that
 * future insertions above/below it cannot exceed `MAX_FRACTIONAL_INDEX_LENGTH`.
 */
export function isSafeClientFractionalIndex(value: unknown): value is FractionalIndex {
  if (!isFractionalIndex(value)) return false;
  if (value.length > MAX_CLIENT_FRACTIONAL_INDEX_LENGTH) return false;
  const intPart = getIntegerPart(value);
  if (intPart === LARGEST_INTEGER || intPart === SMALLEST_INTEGER) return false;
  return true;
}

export function compareFractionalIndex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function getIntegerLength(head: string): number {
  if (head >= "a" && head <= "z") {
    return head.charCodeAt(0) - "a".charCodeAt(0) + 2;
  }
  if (head >= "A" && head <= "Z") {
    return "Z".charCodeAt(0) - head.charCodeAt(0) + 2;
  }
  throw new RangeError(`Invalid fractional index head: ${head}`);
}

function getIntegerPart(key: string): string {
  const len = getIntegerLength(key[0]);
  if (len > key.length) {
    throw new RangeError(`Invalid fractional index: ${key}`);
  }
  return key.slice(0, len);
}

function validateKey(key: string): void {
  if (!KEY_PATTERN.test(key)) {
    throw new RangeError(`Invalid fractional index: ${key}`);
  }
  if (key === SMALLEST_INTEGER) {
    throw new RangeError("Invalid fractional index: minimum bound");
  }
  const intPart = getIntegerPart(key);
  const fracPart = key.slice(intPart.length);
  if (fracPart.endsWith(ZERO)) {
    throw new RangeError(`Invalid trailing zero in fractional index: ${key}`);
  }
}

function incrementInteger(x: string): string | null {
  const head = x[0];
  const digs = x.slice(1).split("");
  let carry = true;
  for (let i = digs.length - 1; carry && i >= 0; i -= 1) {
    const d = DIGITS.indexOf(digs[i]) + 1;
    if (d === DIGITS.length) {
      digs[i] = ZERO;
    } else {
      digs[i] = DIGITS[d]!;
      carry = false;
    }
  }
  if (carry) {
    if (head === "Z") return "a0";
    if (head === "z") return null;
    const nextHead = String.fromCharCode(head.charCodeAt(0) + 1);
    if (nextHead > "a") {
      digs.push(ZERO);
    } else {
      digs.pop();
    }
    return nextHead + digs.join("");
  }
  return head + digs.join("");
}

function decrementInteger(x: string): string | null {
  const head = x[0];
  const digs = x.slice(1).split("");
  let borrow = true;
  for (let i = digs.length - 1; borrow && i >= 0; i -= 1) {
    const d = DIGITS.indexOf(digs[i]) - 1;
    if (d === -1) {
      digs[i] = DIGITS[DIGITS.length - 1]!;
    } else {
      digs[i] = DIGITS[d]!;
      borrow = false;
    }
  }
  if (borrow) {
    if (head === "a") return `Z${DIGITS[DIGITS.length - 1]}`;
    if (head === "A") return null;
    const prevHead = String.fromCharCode(head.charCodeAt(0) - 1);
    if (prevHead < "Z") {
      digs.push(DIGITS[DIGITS.length - 1]);
    } else {
      digs.pop();
    }
    return prevHead + digs.join("");
  }
  return head + digs.join("");
}

function midpoint(a: string, b: string | null): string {
  if (b !== null && a >= b) {
    throw new RangeError(`Fractional index bounds out of order: ${a} >= ${b}`);
  }
  if (a.endsWith(ZERO) || (b !== null && b.endsWith(ZERO))) {
    throw new RangeError("Invalid trailing zero in fractional index");
  }
  if (b !== null) {
    let n = 0;
    while ((a[n] ?? ZERO) === b[n]) {
      n += 1;
    }
    if (n > 0) {
      return b.slice(0, n) + midpoint(a.slice(n), b.slice(n));
    }
  }
  const digitA = a.length > 0 ? DIGITS.indexOf(a[0]) : 0;
  const digitB = b !== null ? DIGITS.indexOf(b[0]) : DIGITS.length;
  if (digitB - digitA > 1) {
    return DIGITS[Math.round(0.5 * (digitA + digitB))];
  }
  if (b !== null && b.length > 1) {
    return b.slice(0, 1);
  }
  return DIGITS[digitA] + midpoint(a.slice(1), null);
}

/** Generate a key strictly between `a` and `b` (either or both may be null). */
export function generateKeyBetween(
  a: string | null | undefined,
  b: string | null | undefined,
): FractionalIndex {
  const lower = a ?? null;
  const upper = b ?? null;
  if (lower !== null) validateKey(lower);
  if (upper !== null) validateKey(upper);
  if (lower !== null && upper !== null && lower >= upper) {
    throw new RangeError(`Fractional index bounds out of order: ${lower} >= ${upper}`);
  }
  let out: FractionalIndex;
  if (lower === null) {
    if (upper === null) return INTEGER_ZERO;
    const ib = getIntegerPart(upper);
    const fb = upper.slice(ib.length);
    if (ib === SMALLEST_INTEGER) {
      out = ib + midpoint("", fb);
    } else if (ib < upper) {
      out = ib;
    } else {
      const dec = decrementInteger(ib);
      if (dec === null || dec === SMALLEST_INTEGER) {
        out = SMALLEST_INTEGER + midpoint("", null);
      } else {
        out = dec;
      }
    }
  } else if (upper === null) {
    const ia = getIntegerPart(lower);
    const fa = lower.slice(ia.length);
    const inc = incrementInteger(ia);
    out = inc === null ? ia + midpoint(fa, null) : inc;
  } else {
    const ia = getIntegerPart(lower);
    const fa = lower.slice(ia.length);
    const ib = getIntegerPart(upper);
    const fb = upper.slice(ib.length);
    if (ia === ib) {
      out = ia + midpoint(fa, fb);
    } else {
      const inc = incrementInteger(ia);
      if (inc === null) throw new RangeError("Cannot increment maximum integer");
      out = inc < upper ? inc : ia + midpoint(fa, null);
    }
  }
  if (out.length > MAX_FRACTIONAL_INDEX_LENGTH) {
    throw new RangeError("Generated fractional index exceeded maximum length");
  }
  return out;
}

/**
 * Generate a safe key after `lower` without ever throwing on legacy documents
 * that already contain near-ceiling keys.
 */
export function generateKeyAfter(lower: string | null | undefined): FractionalIndex {
  if (lower == null) return generateKeyBetween(null, null);
  if (isFractionalIndex(lower)) {
    try {
      const next = generateKeyBetween(lower, null);
      if (isSafeClientFractionalIndex(next)) return next;
    } catch {
      // Fall through to bounded midpoint attempt below.
    }
    if (lower < LARGEST_INTEGER) {
      try {
        const bounded = generateKeyBetween(lower, LARGEST_INTEGER);
        if (isSafeClientFractionalIndex(bounded)) return bounded;
      } catch {
        // Fall through to bounded safe key when `lower` is at the length ceiling.
      }
    }
  }
  return generateKeyBetween(`y${"0".repeat(25)}`, null);
}

/** Generate `count` strictly ascending keys between `a` and `b`. */
export function generateNKeysBetween(
  a: string | null | undefined,
  b: string | null | undefined,
  count: number,
): FractionalIndex[] {
  if (count <= 0) return [];
  if (count === 1) return [generateKeyBetween(a, b)];
  if (b == null) {
    let cursor = generateKeyBetween(a, null);
    const result = [cursor];
    for (let i = 1; i < count; i += 1) {
      cursor = generateKeyBetween(cursor, null);
      result.push(cursor);
    }
    return result;
  }
  if (a == null) {
    let cursor = generateKeyBetween(null, b);
    const result = [cursor];
    for (let i = 1; i < count; i += 1) {
      cursor = generateKeyBetween(null, cursor);
      result.push(cursor);
    }
    result.reverse();
    return result;
  }
  const mid = Math.floor(count / 2);
  const c = generateKeyBetween(a, b);
  return [
    ...generateNKeysBetween(a, c, mid),
    c,
    ...generateNKeysBetween(c, b, count - mid - 1),
  ];
}
