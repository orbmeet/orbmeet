import { readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { collectSourceFiles, stripComments } from "./boundary-utils";

/**
 * Whiteboard mutation-facade boundary.
 *
 * `BoardController` owns document-level invariants such as detaching bound
 * lines/arrows when elements are deleted (`controller.deleteElements`).
 * External app code (`apps/web/src/**`) must call semantic methods on
 * `BoardController` rather than raw `dispatchOp`, and no caller outside
 * `controller.ts` may dispatch a raw `element.delete` op directly.
 */

const webSrcRoot = resolve(fileURLToPath(new URL("../../../", import.meta.url)), "src");
const whiteboardClientRoot = resolve(
  fileURLToPath(new URL("../../../../../", import.meta.url)),
  "packages/whiteboard-client/src",
);

describe("whiteboard mutation-facade boundary", () => {
  it("prevents apps/web from calling controller.dispatchOp directly", () => {
    const violations: string[] = [];
    for (const path of collectSourceFiles(webSrcRoot)) {
      const rel = relative(webSrcRoot, path);
      if (rel.endsWith(".gen.ts")) continue;
      const code = stripComments(readFileSync(path, "utf8"));
      if (/\.dispatchOp\s*\(/.test(code)) {
        violations.push(rel);
      }
    }
    expect(violations).toEqual([]);
  });

  it("prevents raw element.delete dispatchOp calls outside controller.ts", () => {
    const violations: string[] = [];
    const RAW_ELEMENT_DELETE = /dispatchOp\s*\(\s*\{[\s\S]{0,120}op\s*:\s*["']element\.delete["']/;
    for (const path of collectSourceFiles(whiteboardClientRoot)) {
      const rel = relative(whiteboardClientRoot, path);
      if (rel === "engine/controller.ts") continue;
      const code = stripComments(readFileSync(path, "utf8"));
      if (RAW_ELEMENT_DELETE.test(code)) {
        violations.push(rel);
      }
    }
    expect(violations).toEqual([]);
  });
});
