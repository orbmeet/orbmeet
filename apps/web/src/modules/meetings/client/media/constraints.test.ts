import { describe, expect, it } from "vitest";
import { VideoPresets, VideoPresets43 } from "livekit-client";
import {
  buildInteractiveRoomOptions,
  buildVideoCaptureOptions,
  getCameraPublishOptions,
  getScreenShareCaptureOptionsForEnvironment,
  resolveAudioPolicy,
  videoCaptureOptionsToConstraints,
} from "./constraints";

const IOS_SAFARI = {
  userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1",
  maxTouchPoints: 5,
  displayMedia: false,
};

const IPAD_DESKTOP_MODE = {
  userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15",
  maxTouchPoints: 5,
  displayMedia: false,
};

const DESKTOP_CHROME = {
  userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/140.0.0.0 Safari/537.36",
  uaDataPlatform: "macOS",
  maxTouchPoints: 0,
  displayMedia: true,
  supportsRestrictOwnAudio: true,
};

const DESKTOP_CHROME_LEGACY = {
  userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/135.0.0.0 Safari/537.36",
  uaDataPlatform: "macOS",
  maxTouchPoints: 0,
  displayMedia: true,
  supportsRestrictOwnAudio: false,
};

const SAFARI_17 = {
  userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/17.5 Safari/605.1.15",
  maxTouchPoints: 0,
  displayMedia: true,
};

const SAFARI_18 = {
  userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.2 Safari/605.1.15",
  maxTouchPoints: 0,
  displayMedia: true,
};

describe("media constraints & policies", () => {
  it("sets stopLocalTrackOnUnpublish: true and stopMicTrackOnMute: false on interactive RoomOptions", () => {
    const opts = buildInteractiveRoomOptions("speaker-1", DESKTOP_CHROME);
    expect(opts.stopLocalTrackOnUnpublish).toBe(true);
    expect(opts.audioOutput).toEqual({ deviceId: "speaker-1" });
    expect(opts.publishDefaults?.stopMicTrackOnMute).toBe(false);
    expect(opts.audioCaptureDefaults?.echoCancellation).toBe(true);
  });

  it("uses 4:3 540p on handsets and 16:9 720p on desktop", () => {
    expect(videoCaptureOptionsToConstraints(buildVideoCaptureOptions(undefined, false, IOS_SAFARI))).toMatchObject({
      width: { ideal: VideoPresets43.h540.resolution.width },
      height: { ideal: VideoPresets43.h540.resolution.height },
    });
    expect(videoCaptureOptionsToConstraints(buildVideoCaptureOptions(undefined, false, DESKTOP_CHROME))).toMatchObject({
      width: { ideal: VideoPresets.h720.resolution.width },
      height: { ideal: VideoPresets.h720.resolution.height },
    });
    expect(getCameraPublishOptions(IOS_SAFARI).degradationPreference).toBe("balanced");
    expect(getCameraPublishOptions(DESKTOP_CHROME).degradationPreference).toBe("maintain-framerate");
  });

  it("resolves play-and-record on Apple touch and silent anchor only on desktop-mode iPadOS", () => {
    const ipadPolicy = resolveAudioPolicy(IPAD_DESKTOP_MODE);
    expect(ipadPolicy.audioSessionType).toBe("play-and-record");
    expect(ipadPolicy.needsSilentPlaybackAnchor).toBe(true);

    const iphonePolicy = resolveAudioPolicy(IOS_SAFARI);
    expect(iphonePolicy.audioSessionType).toBe("play-and-record");
    expect(iphonePolicy.needsSilentPlaybackAnchor).toBe(false);

    const desktopPolicy = resolveAudioPolicy(DESKTOP_CHROME);
    expect(desktopPolicy.audioSessionType).toBeNull();
    expect(desktopPolicy.needsSilentPlaybackAnchor).toBe(false);
  });

  it("leaves Safari 17 screen share unconstrained and caps Safari 18+ at 720p", () => {
    expect(getScreenShareCaptureOptionsForEnvironment(SAFARI_17, true).resolution).toBeUndefined();
    expect(getScreenShareCaptureOptionsForEnvironment(SAFARI_18, true).resolution).toEqual(
      VideoPresets.h720.resolution,
    );
    expect(getScreenShareCaptureOptionsForEnvironment(DESKTOP_CHROME, true)).toMatchObject({
      resolution: VideoPresets.h1080.resolution,
      audio: { restrictOwnAudio: true },
      systemAudio: "include",
    });
    expect(getScreenShareCaptureOptionsForEnvironment(DESKTOP_CHROME_LEGACY, true)).toMatchObject({
      resolution: VideoPresets.h1080.resolution,
      audio: true,
      systemAudio: "exclude",
    });
  });
});
