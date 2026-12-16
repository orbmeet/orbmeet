import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  getRuntimeDynamicImports,
  getRuntimeStaticImports,
  getRuntimeStaticReexports,
} from "../../../build/source-analysis/static-imports";
import { collectSourceFiles } from "./boundary-utils";

/**
 * Feature-module dependency DAG.
 *
 * Server code in `modules/<m>/server/**` and client code in `modules/<m>/client/**`
 * may depend on other modules' `contract/` slices freely, and on other modules'
 * implementations only along an acyclic dependency graph. Cycles between feature
 * modules blur ownership and turn localized changes into cross-module cascades.
 */
const srcRoot = fileURLToPath(new URL("../../", import.meta.url));
const modulesRoot = join(srcRoot, "modules");

function collectSliceFiles(slice: "server" | "client"): string[] {
  return collectSourceFiles(modulesRoot).filter((fullPath) => {
    const rel = relative(modulesRoot, fullPath).replace(/\\/g, "/");
    return rel.includes(`/${slice}/`);
  });
}

function targetModule(path: string, specifier: string): { mod: string; isContract: boolean } | null {
  const target = specifier.startsWith("@/")
    ? resolve(srcRoot, specifier.slice(2))
    : specifier.startsWith(".")
      ? resolve(dirname(path), specifier)
      : null;
  if (!target) return null;
  const rel = relative(modulesRoot, target).replace(/\\/g, "/");
  if (rel.startsWith("..")) return null;
  const parts = rel.split("/");
  const mod = parts[0];
  if (!mod) return null;
  return { mod, isContract: parts[1] === "contract" || parts[1]?.startsWith("contract.") === true };
}

function findCycles(adj: Map<string, Set<string>>): string[][] {
  const visited = new Set<string>();
  const stack = new Set<string>();
  const path: string[] = [];
  const cycles: string[][] = [];

  function dfs(node: string): void {
    visited.add(node);
    stack.add(node);
    path.push(node);
    for (const next of adj.get(node) ?? []) {
      if (stack.has(next)) {
        const start = path.indexOf(next);
        cycles.push([...path.slice(start), next]);
      } else if (!visited.has(next)) {
        dfs(next);
      }
    }
    path.pop();
    stack.delete(node);
  }

  for (const node of [...adj.keys()].sort()) {
    if (!visited.has(node)) dfs(node);
  }
  return cycles;
}

function buildModuleGraph(slice: "server" | "client"): Map<string, Set<string>> {
  const adj = new Map<string, Set<string>>();

  for (const file of collectSliceFiles(slice)) {
    const fromMod = relative(modulesRoot, file).replace(/\\/g, "/").split("/")[0];
    if (!fromMod) continue;
    const specs = [
      ...getRuntimeStaticImports(file),
      ...getRuntimeStaticReexports(file),
      ...getRuntimeDynamicImports(file),
    ];
    for (const spec of specs) {
      const target = targetModule(file, spec);
      if (!target || target.mod === fromMod || target.isContract) continue;
      let deps = adj.get(fromMod);
      if (!deps) {
        deps = new Set();
        adj.set(fromMod, deps);
      }
      deps.add(target.mod);
    }
  }
  return adj;
}

describe("module dependency boundary", () => {
  it("keeps runtime server imports between feature modules acyclic", () => {
    const cycles = findCycles(buildModuleGraph("server")).map((cycle) => cycle.join(" -> "));
    expect(cycles).toEqual([]);
  });

  it("keeps runtime client imports between feature modules acyclic", () => {
    const cycles = findCycles(buildModuleGraph("client")).map((cycle) => cycle.join(" -> "));
    expect(cycles).toEqual([]);
  });
});
