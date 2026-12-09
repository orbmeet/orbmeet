import { describe, expect, it, vi } from "vitest";
import type { LocalAudioTrack, LocalVideoTrack } from "livekit-client";
import { PreJoinMediaHandoff } from "./media-handoff";

function fakeTrack<T extends LocalAudioTrack | LocalVideoTrack>() {
  const mediaStreamTrack = { stop: vi.fn(), readyState: "live" };
  return {
    detach: vi.fn(),
    stop: vi.fn(),
    mediaStreamTrack,
  } as unknown as T & {
    detach: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
    mediaStreamTrack: { stop: ReturnType<typeof vi.fn> };
  };
}

describe("PreJoinMediaHandoff", () => {
  it("transfers staged tracks once and detaches preview video before handoff", () => {
    const handoff = new PreJoinMediaHandoff();
    const audio = fakeTrack<LocalAudioTrack>();
    const video = fakeTrack<LocalVideoTrack>();

    handoff.stage({ audioTrack: audio, videoTrack: video });
    expect(video.detach).toHaveBeenCalledTimes(1);

    const claimed = handoff.take();
    expect(claimed.audioTrack).toBe(audio);
    expect(claimed.videoTrack).toBe(video);

    // One-shot claim: second take is empty and dispose does not stop claimed tracks.
    expect(handoff.take()).toEqual({ audioTrack: null, videoTrack: null });
    handoff.dispose();
    expect(audio.stop).not.toHaveBeenCalled();
    expect(video.stop).not.toHaveBeenCalled();
  });

  it("stops unclaimed tracks on dispose or when replaced by a newer stage", () => {
    const handoff = new PreJoinMediaHandoff();
    const firstAudio = fakeTrack<LocalAudioTrack>();
    const secondAudio = fakeTrack<LocalAudioTrack>();
    const video = fakeTrack<LocalVideoTrack>();

    handoff.stage({ audioTrack: firstAudio, videoTrack: null });
    handoff.stage({ audioTrack: secondAudio, videoTrack: video });

    expect(firstAudio.stop).toHaveBeenCalledTimes(1);
    expect(firstAudio.mediaStreamTrack.stop).toHaveBeenCalledTimes(1);
    expect(secondAudio.stop).not.toHaveBeenCalled();

    handoff.dispose();
    expect(secondAudio.stop).toHaveBeenCalledTimes(1);
    expect(video.stop).toHaveBeenCalledTimes(1);
  });
});
