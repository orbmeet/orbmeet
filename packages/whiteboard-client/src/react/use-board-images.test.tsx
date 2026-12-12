// @vitest-environment jsdom
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { useBoardImages } from "./use-board-images.ts";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("repaints loaded images once and stops retrying after the viewer closes", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  const root = createRoot(document.createElement("div"));
  const src = "whiteboards/board/assets/page.png";
  let resolve!: ReturnType<typeof useBoardImages>;
  function Viewer() {
    const resolveImage = useBoardImages("board");
    useEffect(() => {
      resolve = resolveImage;
    }, [resolveImage]);
    return null;
  }

  act(() => root.render(<Viewer />));
  const first = resolve;
  const image = resolve(src)!;
  expect(resolve(src)).toBe(image);
  image.dispatchEvent(new Event("error"));
  vi.advanceTimersByTime(500);
  expect(image.src).toContain("?whiteboardId=board&attempt=1");
  act(() => {
    image.dispatchEvent(new Event("load"));
  });
  expect(resolve).not.toBe(first);
  expect(resolve(src)).toBe(image);

  const pending = resolve("whiteboards/board/assets/other.png")!;
  pending.dispatchEvent(new Event("error"));
  act(() => root.unmount());
  vi.advanceTimersByTime(1000);
  expect(pending.src).not.toContain("attempt=");
  expect(pending.onload).toBeNull();
});
