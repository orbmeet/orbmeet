import { readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { collectSourceFiles, stripComments } from "./boundary-utils";

/**
 * StyleX `[env.hoverable]` cascade-precedence boundary.
 *
 * StyleX emits `@media` conditional rules in a higher priority bucket than
 * top-level pseudo-classes and attribute selectors. When a style property sets
 * `[env.hoverable]: { default: ..., ":hover": ... }` alongside a top-level
 * interactive state (`:active`, `:disabled`, `[ACTIVE]`, `:is(...)`, etc.),
 * the `@media` branch overrides that state on mouse/trackpad devices unless the
 * state is also mirrored inside `[env.hoverable]`.
 */

const repoRoot = resolve(fileURLToPath(new URL("../../../../../", import.meta.url)));
const scanRoots = [
  resolve(repoRoot, "apps/web/src"),
  resolve(repoRoot, "packages/ui/src"),
  resolve(repoRoot, "packages/whiteboard-client/src"),
];

interface ParsedProp {
  key: string;
  valueStart: number;
  valueEnd: number;
  isObject: boolean;
}

function skipString(src: string, start: number): number {
  const quote = src[start];
  let i = start + 1;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === quote) return i + 1;
    i += 1;
  }
  return i;
}

function findMatching(src: string, openIdx: number, openCh: string, closeCh: string): number {
  let depth = 0;
  let i = openIdx;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      i = skipString(src, i);
      continue;
    }
    if (ch === openCh) depth += 1;
    else if (ch === closeCh) {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return src.length - 1;
}

/** Parses direct key/value entries of a JS/TS object literal `{ ... }`. */
function parseObjectEntries(src: string, openBrace: number, closeBrace: number): ParsedProp[] {
  const entries: ParsedProp[] = [];
  let i = openBrace + 1;

  const skipWs = () => {
    while (i < closeBrace && /\s/.test(src[i])) i += 1;
  };

  while (i < closeBrace) {
    skipWs();
    if (i >= closeBrace) break;
    if (src[i] === ",") {
      i += 1;
      continue;
    }

    // Read property key
    let key = "";
    if (src[i] === "[" ) {
      const end = findMatching(src, i, "[", "]");
      key = src.slice(i, end + 1).replace(/\s+/g, " ");
      i = end + 1;
    } else if (src[i] === "'" || src[i] === '"' || src[i] === "`") {
      const end = skipString(src, i);
      key = src.slice(i + 1, end - 1);
      i = end;
    } else {
      const start = i;
      while (i < closeBrace && /[A-Za-z0-9_$-]/.test(src[i])) i += 1;
      key = src.slice(start, i);
      if (!key) {
        i += 1;
        continue;
      }
    }

    skipWs();
    if (src[i] !== ":") {
      // Shorthand property or spread — advance to next top-level comma
      while (i < closeBrace && src[i] !== ",") {
        const ch = src[i];
        if (ch === "{" ) i = findMatching(src, i, "{", "}") + 1;
        else if (ch === "(") i = findMatching(src, i, "(", ")") + 1;
        else if (ch === "[") i = findMatching(src, i, "[", "]") + 1;
        else if (ch === "'" || ch === '"' || ch === "`") i = skipString(src, i);
        else i += 1;
      }
      continue;
    }

    i += 1; // skip ':'
    skipWs();
    const valueStart = i;
    const isObject = src[i] === "{";
    let valueEnd = i;
    if (isObject) {
      valueEnd = findMatching(src, i, "{", "}") + 1;
      i = valueEnd;
    } else {
      while (i < closeBrace && src[i] !== ",") {
        const ch = src[i];
        if (ch === "{") i = findMatching(src, i, "{", "}") + 1;
        else if (ch === "(") i = findMatching(src, i, "(", ")") + 1;
        else if (ch === "[") i = findMatching(src, i, "[", "]") + 1;
        else if (ch === "'" || ch === '"' || ch === "`") i = skipString(src, i);
        else i += 1;
      }
      valueEnd = i;
    }

    entries.push({ key, valueStart, valueEnd, isObject });
  }
  return entries;
}

function isHoverableKey(key: string): boolean {
  return key === "[env.hoverable]" || key.endsWith(".hoverable]");
}

function isMediaConditionKey(key: string): boolean {
  return (
    key.startsWith("[bp.")
    || key.startsWith("[env.")
    || key.startsWith("@media")
    || key.startsWith("@supports")
    || key.startsWith("@container")
  );
}

function isTopLevelInteractiveStateKey(key: string): boolean {
  if (key === "default" || isMediaConditionKey(key)) return false;
  if (key.startsWith("::")) return false;
  return true;
}

function lineNumberAt(src: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (src[i] === "\n") line += 1;
  }
  return line;
}

function findViolationsInFile(filePath: string): string[] {
  const raw = readFileSync(filePath, "utf8");
  if (!raw.includes("stylex.create") || !raw.includes("hoverable")) return [];
  const src = stripComments(raw);
  const violations: string[] = [];

  const inspectObject = (openBrace: number, closeBrace: number) => {
    const entries = parseObjectEntries(src, openBrace, closeBrace);
    const hoverable = entries.find((e) => isHoverableKey(e.key) && e.isObject);
    if (hoverable) {
      const siblingStates = entries
        .filter((e) => !isHoverableKey(e.key) && isTopLevelInteractiveStateKey(e.key))
        .map((e) => e.key);
      if (siblingStates.length > 0) {
        const nestedEntries = parseObjectEntries(src, hoverable.valueStart, hoverable.valueEnd - 1);
        const nestedKeys = new Set(nestedEntries.map((e) => e.key));
        const missing = siblingStates.filter((k) => !nestedKeys.has(k));
        if (missing.length > 0) {
          violations.push(
            `${relative(repoRoot, filePath)}:${lineNumberAt(src, openBrace)} missing inside [env.hoverable]: ${missing.join(", ")}`,
          );
        }
      }
    }

    for (const entry of entries) {
      if (entry.isObject) {
        inspectObject(entry.valueStart, entry.valueEnd - 1);
      }
    }
  };

  const CREATE_RE = /stylex\.create\s*\(\s*\{/g;
  let match: RegExpExecArray | null;
  while ((match = CREATE_RE.exec(src)) !== null) {
    const openBrace = match.index + match[0].length - 1;
    const closeBrace = findMatching(src, openBrace, "{", "}");
    inspectObject(openBrace, closeBrace);
  }

  return violations;
}

describe("stylex [env.hoverable] cascade-precedence boundary", () => {
  it("mirrors top-level interactive states inside [env.hoverable] branches", () => {
    const violations = scanRoots.flatMap((root) =>
      collectSourceFiles(root).flatMap((file) => findViolationsInFile(file)),
    );
    expect(violations).toEqual([]);
  });
});
