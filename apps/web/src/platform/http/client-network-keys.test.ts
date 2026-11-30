import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(import.meta.dirname, "..", "..");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
  });
}

/**
 * A key interpolated from a raw client address — a rate-limit key, a quota
 * bucket — gives an IPv6 client one budget per address in its /64. Keys go
 * through `getClientNetwork` / `clientNetworkFromRequest` / `context.clientNetwork`
 * instead. Storing the address (a session's `ipAddress`) is not a key and stays allowed.
 */
const RAW_ADDRESS_KEY = /(?<!sql)`[^`]*\$\{[^}]*(?:getClientIP(?:FromRequest)?\(|\bclientIP\b)/;

describe("per-client keys", () => {
  it("are never built from a raw client address", () => {
    const offenders = sourceFiles(SRC)
      .filter((path) => !/platform\/http\/client-ip(\.server)?\.ts$/.test(path))
      .filter((path) => RAW_ADDRESS_KEY.test(readFileSync(path, "utf8")))
      .map((path) => relative(SRC, path));
    expect(offenders).toEqual([]);
  });
});
