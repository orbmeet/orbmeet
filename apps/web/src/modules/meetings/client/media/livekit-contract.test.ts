// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalAudioTrack, LocalVideoTrack, Room } from "livekit-client";
import { BackgroundProcessor } from "@livekit/track-processors";
import { buildInteractiveRoomOptions } from "./constraints";

/**
 * Contract tests against the real pinned `livekit-client` and
 * `@livekit/track-processors` packages. Fails loudly on upgrade if any SDK
 * internal relied upon by `media/` changes shape or behavior.
 */
describe("LiveKit & track-processors SDK contracts", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("Room exposes releaseAudioContext and interactive RoomOptions use stopLocalTrackOnUnpublish: true & stopMicTrackOnMute: false", () => {
    const opts = buildInteractiveRoomOptions();
    const room = new Room(opts);
    const internals = room as unknown as {
      releaseAudioContext?: unknown;
      options?: {
        stopLocalTrackOnUnpublish?: boolean;
        publishDefaults?: { stopMicTrackOnMute?: boolean };
      };
    };
    expect(typeof internals.releaseAudioContext).toBe("function");
    expect(internals.options?.stopLocalTrackOnUnpublish).toBe(true);
    expect(internals.options?.publishDefaults?.stopMicTrackOnMute).toBe(false);
  });

  it("LocalAudioTrack and LocalVideoTrack honor userProvidedTrack: false", async () => {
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

    const audio = new LocalAudioTrack(makeFakeTrack("audio"), undefined, false);
    expect(audio.isUserProvided).toBe(false);

    const video = new LocalVideoTrack(makeFakeTrack("video"), undefined, false);
    expect(video.isUserProvided).toBe(false);

    // Flush the microtask lock in LocalTrack constructor before unstubbing MediaStream.
    await new Promise((r) => setTimeout(r, 0));
  });

  it("BackgroundProcessor exposes transformer.isFirstFrame, loadAndSetBackground(), and keeps isFirstFrame=false across restart()", async () => {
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
          isFirstFrame?: boolean;
          loadAndSetBackground?: unknown;
          destroy?: (options?: { willProcessorRestart?: boolean }) => Promise<void>;
        };
      }
    ).transformer;

    expect(transformer).toBeDefined();
    expect(typeof transformer?.isFirstFrame).toBe("boolean");
    expect(typeof transformer?.loadAndSetBackground).toBe("function");

    // Set fail-closed first-frame guard and verify restart-destroy preserves it.
    transformer!.isFirstFrame = false;
    await transformer!.destroy?.({ willProcessorRestart: true });
    expect(transformer!.isFirstFrame).toBe(false);

    // Verify full non-restart destroy resets it (confirming the contract is real).
    await transformer!.destroy?.();
    expect(transformer!.isFirstFrame).toBe(true);
  });
});
