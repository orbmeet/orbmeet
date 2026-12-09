// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalAudioTrack, LocalVideoTrack, Room } from "livekit-client";
import { BackgroundProcessor } from "@livekit/track-processors";

/**
 * Contract tests against the real pinned `livekit-client` and
 * `@livekit/track-processors` packages. Fails loudly on upgrade if any SDK
 * internal relied upon by `media/` changes shape or behavior.
 */
describe("LiveKit & track-processors SDK contracts", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("Room exposes releaseAudioContext and supports stopLocalTrackOnUnpublish: false", () => {
    const room = new Room({ stopLocalTrackOnUnpublish: false });
    const internals = room as unknown as {
      releaseAudioContext?: unknown;
      options?: { stopLocalTrackOnUnpublish?: boolean };
    };
    expect(typeof internals.releaseAudioContext).toBe("function");
    expect(internals.options?.stopLocalTrackOnUnpublish).toBe(false);
  });

  it("LocalAudioTrack and LocalVideoTrack honor userProvidedTrack: true", async () => {
    vi.stubGlobal(
      "MediaStream",
      class FakeMediaStream {
        constructor(public readonly tracks: MediaStreamTrack[] = []) {}
        getTracks() {
          return this.tracks;
        }
      },
    );

    const makeFakeTrack = (kind: "audio" | "video") =>
      ({
        kind,
        id: `track-${kind}`,
        readyState: "live",
        enabled: true,
        muted: false,
        addEventListener: () => {},
        removeEventListener: () => {},
        getConstraints: () => ({}),
        getSettings: () => ({}),
        stop: () => {},
      }) as unknown as MediaStreamTrack;

    const audio = new LocalAudioTrack(makeFakeTrack("audio"), undefined, true);
    expect(audio.isUserProvided).toBe(true);

    const video = new LocalVideoTrack(makeFakeTrack("video"), undefined, true);
    expect(video.isUserProvided).toBe(true);

    // Flush the microtask lock in LocalTrack constructor before unstubbing MediaStream.
    await new Promise((r) => setTimeout(r, 0));
  });

  it("BackgroundProcessor exposes transformer.isFirstFrame (boolean) and loadAndSetBackground()", () => {
    vi.stubGlobal("MediaStreamTrackProcessor", class {});
    vi.stubGlobal("MediaStreamTrackGenerator", class {});
    vi.stubGlobal("VideoFrame", class {});
    vi.stubGlobal("createImageBitmap", vi.fn());
    vi.stubGlobal(
      "OffscreenCanvas",
      class {
        getContext() {
          return {};
        }
      },
    );
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({} as never);

    const processor = BackgroundProcessor({ mode: "background-blur", blurRadius: 12 });
    const transformer = (
      processor as unknown as {
        transformer?: {
          isFirstFrame?: unknown;
          loadAndSetBackground?: unknown;
        };
      }
    ).transformer;

    expect(transformer).toBeDefined();
    expect(typeof transformer?.isFirstFrame).toBe("boolean");
    expect(typeof transformer?.loadAndSetBackground).toBe("function");
  });
});
