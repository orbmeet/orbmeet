import { readdirSync } from "node:fs";
import { join } from "node:path";

/** Recursively collects non-test TypeScript source files under `dir`. */
export function collectSourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) return collectSourceFiles(fullPath);
    if (!entry.isFile() || !/\.(tsx?|mts)$/.test(entry.name)) return [];
    if (/\.test\.[mt]sx?$/.test(entry.name)) return [];
    return [fullPath];
  });
}

/** Strips block and line comments so boundary checks only inspect executable code. */
export function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}
