// @vitest-environment jsdom

import * as React from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RecorderWhiteboardErrorBoundary } from "./recorder-page";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
});

afterEach(() => {
  container.remove();
  vi.restoreAllMocks();
});

describe("RecorderWhiteboardErrorBoundary", () => {
  it("catches a whiteboard render crash without unmounting sibling audio/video stage", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const onError = vi.fn();

    function CrashingWhiteboard(): React.ReactNode {
      throw new Error("canvas boom");
    }

    const root = createRoot(container);
    React.act(() => {
      root.render(
        <div>
          <div data-testid="audio-mixer">audio active</div>
          <RecorderWhiteboardErrorBoundary onError={onError}>
            <CrashingWhiteboard />
          </RecorderWhiteboardErrorBoundary>
        </div>,
      );
    });

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][0]).toBeInstanceOf(Error);
    expect((onError.mock.calls[0][0] as Error).message).toBe("canvas boom");
    expect(container.querySelector('[data-testid="audio-mixer"]')?.textContent).toBe("audio active");

    React.act(() => {
      root.unmount();
    });
  });

  it("catches a lazy whiteboard chunk load failure and notifies onError", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const onError = vi.fn();
    const BrokenLazy = React.lazy(() => Promise.reject(new Error("chunk failed")));

    const root = createRoot(container);
    await React.act(async () => {
      root.render(
        <div>
          <div data-testid="video-stage">video fallback</div>
          <RecorderWhiteboardErrorBoundary onError={onError}>
            <React.Suspense fallback={<div>loading</div>}>
              <BrokenLazy />
            </React.Suspense>
          </RecorderWhiteboardErrorBoundary>
        </div>,
      );
      await Promise.resolve();
    });

    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0][0] as Error).message).toBe("chunk failed");
    expect(container.querySelector('[data-testid="video-stage"]')?.textContent).toBe("video fallback");

    React.act(() => {
      root.unmount();
    });
  });
});
