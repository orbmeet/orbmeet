// @vitest-environment jsdom
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/modules/meetings/client/media/constraints", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/meetings/client/media/constraints")>();
  return {
    ...actual,
    isWebKit: () => true,
  };
});

const { useRotationRepaintRef } = await import("./meeting-video-track");

let root: Root | null = null;
let rafCallbacks: Map<number, FrameRequestCallback>;
let nextRafId: number;

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
  rafCallbacks = new Map();
  nextRafId = 1;
  vi.stubGlobal("requestAnimationFrame", vi.fn((cb: FrameRequestCallback) => {
    const id = nextRafId++;
    rafCallbacks.set(id, cb);
    return id;
  }));
  vi.stubGlobal("cancelAnimationFrame", vi.fn((id: number) => {
    rafCallbacks.delete(id);
  }));
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  vi.unstubAllGlobals();
});

/**
 * Mirrors `@livekit/components-react`'s `<VideoTrack>`: exposes its `<video>`
 * via `useImperativeHandle` with NO dependency array, so React 19 tears down
 * and re-attaches the forwarded ref on every render.
 */
function FakeLiveKitVideoTrack({
  ref,
  videoRef,
}: {
  ref?: React.Ref<HTMLVideoElement>;
  videoRef: React.RefObject<HTMLVideoElement | null>;
}) {
  // Intentionally no dependency array — matching @livekit/components-react's VideoTrack.
  React.useImperativeHandle(ref, () => videoRef.current!);
  return (
    <video ref={videoRef}>
      <track kind="captions" />
    </video>
  );
}

function setVideoMetrics(el: HTMLVideoElement, width: number, height: number) {
  Object.defineProperty(el, "videoWidth", { configurable: true, value: width });
  Object.defineProperty(el, "videoHeight", { configurable: true, value: height });
}

describe("useRotationRepaintRef under React 19 re-renders (N1-3)", () => {
  it("preserves orientation and completes the RAF repaint across re-renders", () => {
    const videoRef = React.createRef<HTMLVideoElement | null>();
    function Host({ tick }: { tick: number }) {
      const repaintRef = useRotationRepaintRef();
      return (
        <div data-tick={tick}>
          <FakeLiveKitVideoTrack ref={repaintRef} videoRef={videoRef} />
        </div>
      );
    }

    const container = document.createElement("div");
    root = createRoot(container);
    act(() => root!.render(<Host tick={0} />));

    const el = videoRef.current!;
    const stream = { id: "fake-stream" } as unknown as MediaStream;
    let currentStream: MediaProvider | null = stream;
    Object.defineProperty(el, "srcObject", {
      configurable: true,
      get: () => currentStream,
      set: (value: MediaProvider | null) => {
        currentStream = value;
      },
    });
    el.play = vi.fn(async () => {});

    // 1. Initial portrait resize establishes orientation.
    setVideoMetrics(el, 720, 1280);
    el.dispatchEvent(new Event("resize"));
    expect(currentStream).toBe(stream);

    // 2. Parent re-renders (re-running useImperativeHandle on the same <video>).
    act(() => root!.render(<Host tick={1} />));

    // 3. Device rotates to landscape — orientation state must survive the re-render!
    setVideoMetrics(el, 1280, 720);
    el.dispatchEvent(new Event("resize"));
    expect(currentStream).toBeNull();
    expect(rafCallbacks.size).toBe(1);

    // 4. Parent re-renders AGAIN mid-RAF — must NOT cancel RAF or strand srcObject = null!
    act(() => root!.render(<Host tick={2} />));
    expect(rafCallbacks.size).toBe(1);

    // 5. Animation frame runs and restores the stream.
    for (const cb of rafCallbacks.values()) cb(16);
    expect(currentStream).toBe(stream);
    expect(el.play).toHaveBeenCalledTimes(1);
  });

  it("restores srcObject immediately if unmounted mid-RAF", () => {
    const videoRef = React.createRef<HTMLVideoElement | null>();
    function Host() {
      const repaintRef = useRotationRepaintRef();
      return <FakeLiveKitVideoTrack ref={repaintRef} videoRef={videoRef} />;
    }

    const container = document.createElement("div");
    root = createRoot(container);
    act(() => root!.render(<Host />));

    const el = videoRef.current!;
    const stream = { id: "fake-stream" } as unknown as MediaStream;
    let currentStream: MediaProvider | null = stream;
    Object.defineProperty(el, "srcObject", {
      configurable: true,
      get: () => currentStream,
      set: (value: MediaProvider | null) => {
        currentStream = value;
      },
    });
    el.play = vi.fn(async () => {});

    setVideoMetrics(el, 720, 1280);
    el.dispatchEvent(new Event("resize"));
    setVideoMetrics(el, 1280, 720);
    el.dispatchEvent(new Event("resize"));
    expect(currentStream).toBeNull();

    act(() => root!.unmount());
    root = null;
    expect(currentStream).toBe(stream);
    expect(rafCallbacks.size).toBe(0);
  });
});
