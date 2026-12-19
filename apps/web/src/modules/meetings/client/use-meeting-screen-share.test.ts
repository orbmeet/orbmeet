import { describe, expect, it, vi } from "vitest";
import {
  Track,
  type LocalTrack,
  type LocalTrackPublication,
  type TrackPublishOptions,
} from "livekit-client";
import { publishScreenTracksPerKind, settleEndedScreenSharePart } from "./use-meeting-screen-share";
import { SCREEN_SHARE_AUDIO_PUBLISH_OPTIONS, SCREEN_SHARE_PUBLISH_OPTIONS } from "./media/constraints";

function makeTrack(kind: Track.Kind): LocalTrack {
  const mediaStreamTrack = Object.assign(new EventTarget(), {
    readyState: "live",
    stop: vi.fn(),
  });
  return {
    kind,
    mediaStreamTrack,
    stop: vi.fn(() => {
      mediaStreamTrack.readyState = "ended";
    }),
  } as unknown as LocalTrack;
}

function makeParticipant(behaviour: {
  publishThrowOn?: Track.Kind;
  published?: LocalTrack[];
  unpublished?: LocalTrack[];
}) {
  const published = behaviour.published ?? [];
  const unpublished = behaviour.unpublished ?? [];
  return {
    async publishTrack(
      track: LocalTrack,
      options?: TrackPublishOptions,
    ): Promise<LocalTrackPublication> {
      if (behaviour.publishThrowOn && track.kind === behaviour.publishThrowOn) {
        throw new Error(`publish failed for ${track.kind}`);
      }
      published.push(track);
      // Record the options used so tests can assert per-kind routing.
      (track as unknown as { __options?: TrackPublishOptions }).__options = options;
      return {} as LocalTrackPublication;
    },
    unpublishTrack(track: LocalTrack) {
      unpublished.push(track);
    },
    published,
    unpublished,
  };
}

describe("publishScreenTracksPerKind", () => {
  it("publishes video and audio tracks with their respective per-kind options", async () => {
    const video = makeTrack(Track.Kind.Video);
    const audio = makeTrack(Track.Kind.Audio);
    const participant = makeParticipant({});

    await publishScreenTracksPerKind(participant, [video, audio]);

    expect(participant.published).toEqual([video, audio]);
    expect((video as unknown as { __options: TrackPublishOptions }).__options).toBe(
      SCREEN_SHARE_PUBLISH_OPTIONS,
    );
    expect((audio as unknown as { __options: TrackPublishOptions }).__options).toBe(
      SCREEN_SHARE_AUDIO_PUBLISH_OPTIONS,
    );
    expect(participant.unpublished).toEqual([]);
  });

  it("unpublishes the tracks that succeeded when a later track fails, then rethrows", async () => {
    const video = makeTrack(Track.Kind.Video);
    const audio = makeTrack(Track.Kind.Audio); // will throw
    const participant = makeParticipant({ publishThrowOn: Track.Kind.Audio });

    await expect(publishScreenTracksPerKind(participant, [video, audio])).rejects.toThrow(
      "publish failed",
    );

    // Video published first, then audio failed → video must be unpublished.
    expect(participant.published).toEqual([video]);
    expect(participant.unpublished).toEqual([video]);
  });

  it("rejects when the first track fails without publishing anything", async () => {
    const video = makeTrack(Track.Kind.Video);
    const participant = makeParticipant({ publishThrowOn: Track.Kind.Video });

    await expect(publishScreenTracksPerKind(participant, [video])).rejects.toThrow();

    expect(participant.published).toEqual([]);
    expect(participant.unpublished).toEqual([]);
  });

  it("swallows errors thrown by unpublishTrack during cleanup so it never masks the real failure", async () => {
    const video = makeTrack(Track.Kind.Video);
    const audio = makeTrack(Track.Kind.Audio);
    const participant = makeParticipant({ publishThrowOn: Track.Kind.Audio });
    const unpublishSpy = vi.spyOn(participant, "unpublishTrack");
    unpublishSpy.mockImplementation(() => {
      throw new Error("unpublish exploded");
    });

    // The original publish failure must propagate, not the cleanup error.
    await expect(publishScreenTracksPerKind(participant, [video, audio])).rejects.toThrow(
      "publish failed",
    );
    expect(unpublishSpy).toHaveBeenCalledWith(video, true);
  });

  it("tears down screen-share audio if video ends while audio publication is in flight", async () => {
    const video = makeTrack(Track.Kind.Video);
    const audio = makeTrack(Track.Kind.Audio);
    let resolveAudio!: (pub: LocalTrackPublication) => void;
    const unpublished: LocalTrack[] = [];

    const participant = {
      publishTrack: vi.fn((track: LocalTrack) => {
        if (track.kind === Track.Kind.Video) return Promise.resolve({} as LocalTrackPublication);
        return new Promise<LocalTrackPublication>((resolve) => {
          resolveAudio = resolve;
        });
      }),
      unpublishTrack: vi.fn((track: LocalTrack) => {
        unpublished.push(track);
      }),
    };

    const pending = publishScreenTracksPerKind(participant, [video, audio]);
    await Promise.resolve();
    // Video ends while audio publish is still in flight.
    (video.mediaStreamTrack as unknown as { readyState: string }).readyState = "ended";
    video.mediaStreamTrack.dispatchEvent(new Event("ended"));

    resolveAudio({} as LocalTrackPublication);
    await pending;

    expect(unpublished).toEqual([audio]);
    expect(audio.stop).toHaveBeenCalled();
  });
});

describe("settleEndedScreenSharePart", () => {
  /** The local participant's screen share publications, as LiveKit leaves them after one ends. */
  /** An unpublished part, its capture in `readyState`. */
  function part(source: Track.Source, readyState: MediaStreamTrackState = "ended") {
    return { source, track: { mediaStreamTrack: { readyState } } as unknown as LocalTrack };
  }

  function sharing(remaining: Track.Source[]) {
    const tracks = new Map(remaining.map((source) => [source, { source } as unknown as LocalTrack]));
    return {
      getTrackPublication: vi.fn((source: Track.Source) => (tracks.has(source) ? { track: tracks.get(source) } : undefined)),
      unpublishTrack: vi.fn(async () => {}),
      sound: tracks.get(Track.Source.ScreenShareAudio),
    };
  }

  it("stops the sound when the picture ends, so it does not play on with no control", () => {
    const participant = sharing([Track.Source.ScreenShareAudio]);
    const onShareOver = vi.fn();
    settleEndedScreenSharePart(participant, part(Track.Source.ScreenShare), onShareOver);
    expect(participant.unpublishTrack).toHaveBeenCalledWith(participant.sound, true);
    expect(onShareOver).not.toHaveBeenCalled();
  });

  it("keeps the picture showing when only the sound ends", () => {
    const participant = sharing([Track.Source.ScreenShare]);
    const onShareOver = vi.fn();
    settleEndedScreenSharePart(participant, part(Track.Source.ScreenShareAudio), onShareOver);
    expect(participant.unpublishTrack).not.toHaveBeenCalled();
    expect(onShareOver).not.toHaveBeenCalled();
  });

  it("ends the share once neither is left", () => {
    const participant = sharing([]);
    const onShareOver = vi.fn();
    settleEndedScreenSharePart(participant, part(Track.Source.ScreenShareAudio), onShareOver);
    expect(onShareOver).toHaveBeenCalledTimes(1);
  });

  it("ignores a part LiveKit unpublished to publish again, its capture still running", () => {
    const participant = sharing([Track.Source.ScreenShareAudio]);
    const onShareOver = vi.fn();
    settleEndedScreenSharePart(participant, part(Track.Source.ScreenShare, "live"), onShareOver);
    expect(participant.unpublishTrack).not.toHaveBeenCalled();
    expect(onShareOver).not.toHaveBeenCalled();
  });

  it("ignores other tracks", () => {
    const participant = sharing([]);
    const onShareOver = vi.fn();
    settleEndedScreenSharePart(participant, part(Track.Source.Camera), onShareOver);
    expect(onShareOver).not.toHaveBeenCalled();
  });
});
