// @vitest-environment jsdom
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { useBoardImageCache, useBoardImages } from "./use-board-images.ts";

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

it("evicts a seeded blob on decode error and falls back to the remote asset URL", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const revokeSpy = vi.fn();
  const createSpy = vi.fn(() => "blob:seeded-bad");
  vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: createSpy, revokeObjectURL: revokeSpy }));
  const root = createRoot(document.createElement("div"));
  const src = "whiteboards/board/assets/transcoded.webp";
  let cacheApi!: ReturnType<typeof useBoardImageCache>;
  function Viewer() {
    const api = useBoardImageCache("board");
    useEffect(() => {
      cacheApi = api;
    }, [api]);
    return null;
  }

  act(() => root.render(<Viewer />));
  act(() => {
    cacheApi.seedImage(src, new Blob(["bad"], { type: "image/png" }));
  });
  const seeded = cacheApi.resolveImage(src)!;
  expect(seeded.src).toContain("blob:seeded-bad");

  act(() => {
    seeded.dispatchEvent(new Event("error"));
  });
  expect(revokeSpy).toHaveBeenCalledWith("blob:seeded-bad");

  const fallback = cacheApi.resolveImage(src)!;
  expect(fallback).not.toBe(seeded);
  expect(fallback.src).toContain("/api/wb-assets/whiteboards/board/assets/transcoded.webp");
  act(() => root.unmount());
});
