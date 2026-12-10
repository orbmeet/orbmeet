import { describe, expect, it } from "vitest";
import {
  computePageStack,
  findPageIndexAtY,
  stackToPagePoint,
  totalStackHeight,
} from "./page-geometry.ts";

describe("page-geometry", () => {
  const pages = [
    { id: "p1", width: 1200, height: 900 },
    { id: "p2", width: 1200, height: 1500 },
    { id: "p3", width: 1200, height: 900 },
  ];

  it("computes vertical stack offsets and total height", () => {
    const stack = computePageStack(pages, 40);
    expect(stack.map((p) => [p.y, p.bottom])).toEqual([
      [0, 900],
      [940, 2440],
      [2480, 3380],
    ]);
    expect(totalStackHeight(pages, 40)).toBe(3380);
  });

  it("finds page index and converts stack coordinates to page-local coordinates", () => {
    const stack = computePageStack(pages, 40);
    expect(findPageIndexAtY(stack, -50)).toBe(0);
    expect(findPageIndexAtY(stack, 450)).toBe(0);
    expect(findPageIndexAtY(stack, 940)).toBe(1);
    expect(findPageIndexAtY(stack, 3000)).toBe(2);

    const local = stackToPagePoint(stack, 250, 1000);
    expect(local?.page.id).toBe("p2");
    expect(local?.x).toBe(250);
    expect(local?.y).toBe(60);
  });
});
