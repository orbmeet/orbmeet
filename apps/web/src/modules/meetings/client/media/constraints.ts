import {
  AudioPresets,
  VideoPresets,
  VideoPresets43,
  type AudioCaptureOptions,
  type RoomOptions,
  type ScreenShareCaptureOptions,
  type TrackPublishOptions,
  type VideoCaptureOptions,
} from "livekit-client";
import {
  canCaptureDisplayAudio,
  detectEngine,
  detectOS,
  getPlatformEnvironment,
  isAppleTouchDevice,
  prefersMobileCaptureProfile,
  supportsHighResDisplayCapture,
  type PlatformEnvironment,
} from "@/lib/browser-capabilities";
import { MeetingReconnectPolicy } from "@/modules/meetings/client/meeting-reconnect-policy";
import { loadShareScreenSound } from "@/modules/meetings/client/screen-share-sound";

export type AudioSessionType =
  | "auto"
  | "playback"
  | "transient"
  | "transient-solo"
  | "ambient"
  | "play-and-record";

export interface AudioPolicy {
  echoCancellation: boolean;
  audioSessionType: AudioSessionType | null;
  needsSilentPlaybackAnchor: boolean;
  reasons: string[];
}

export function isWebKit(env: PlatformEnvironment = getPlatformEnvironment()): boolean {
  return detectEngine(env) === "webkit";
}

export function resolveAudioPolicy(env: PlatformEnvironment = getPlatformEnvironment()): AudioPolicy {
  const reasons: string[] = [];
  const appleTouch = isAppleTouchDevice(env);
  if (appleTouch) {
    reasons.push("ios/ipados: declare play-and-record audio session");
    reasons.push("ios/ipados: maintain silent playback anchor for desktop-mode iPadOS");
  }
  return {
    echoCancellation: true,
    audioSessionType: appleTouch ? "play-and-record" : null,
    needsSilentPlaybackAnchor: appleTouch,
    reasons,
  };
}

interface AudioSessionCapableNavigator extends Navigator {
  audioSession?: { type?: string };
}

export function applyAudioSessionType(
  type: AudioSessionType | null,
): "applied" | "unsupported" | "skipped" | "failed" {
  if (!type) return "skipped";
  if (typeof navigator === "undefined") return "unsupported";
  const audioSession = (navigator as AudioSessionCapableNavigator).audioSession;
  if (!audioSession || typeof audioSession.type !== "string") return "unsupported";
  try {
    audioSession.type = type;
    return audioSession.type === type ? "applied" : "failed";
  } catch {
    return "failed";
  }
}

export function describeAudioPolicy(
  env: PlatformEnvironment,
  policy: AudioPolicy,
): Record<string, unknown> {
  return {
    os: detectOS(env),
    engine: detectEngine(env),
    echoCancellation: policy.echoCancellation,
    audioSessionType: policy.audioSessionType ?? "none",
    needsSilentPlaybackAnchor: policy.needsSilentPlaybackAnchor,
    reasons: policy.reasons,
  };
}

/**
 * Microphone `MediaTrackConstraints` for `getUserMedia`.
 * Always sets `deviceId` (defaulting to `{ ideal: "default" }`) so LiveKit's
 * `LocalTrack.restart()` preserves `echoCancellation`, `noiseSuppression`,
 * `autoGainControl`, and `channelCount` instead of falling back to `audio: true`.
 * Note: WebKit honors `echoCancellation` and silently ignores the other fields.
 */
export function buildAudioTrackConstraints(
  deviceId?: string,
  exact = false,
  env: PlatformEnvironment = getPlatformEnvironment(),
): MediaTrackConstraints {
  const policy = resolveAudioPolicy(env);
  return {
    autoGainControl: true,
    channelCount: 1,
    echoCancellation: policy.echoCancellation,
    noiseSuppression: true,
    deviceId: deviceId
      ? exact
        ? { exact: deviceId }
        : { ideal: deviceId }
      : { ideal: "default" },
  };
}

/**
 * LiveKit `AudioCaptureOptions` for `LocalAudioTrack.restartTrack()` and
 * `RoomOptions.audioCaptureDefaults`.
 */
export function buildAudioCaptureOptions(
  deviceId?: string,
  exact = false,
  env: PlatformEnvironment = getPlatformEnvironment(),
): AudioCaptureOptions {
  const policy = resolveAudioPolicy(env);
  return {
    autoGainControl: true,
    channelCount: 1,
    echoCancellation: policy.echoCancellation,
    noiseSuppression: true,
    deviceId: deviceId
      ? exact
        ? { exact: deviceId }
        : { ideal: deviceId }
      : { ideal: "default" },
  };
}

/**
 * Camera `MediaTrackConstraints` for `getUserMedia`.
 * Handsets capture 4:3 540p so portrait framing isn't double-cropped.
 */
export function buildCameraTrackConstraints(
  deviceId?: string,
  exact = false,
  env: PlatformEnvironment = getPlatformEnvironment(),
): MediaTrackConstraints {
  const preset = prefersMobileCaptureProfile(env) ? VideoPresets43.h540 : VideoPresets.h720;
  return {
    width: { ideal: preset.resolution.width },
    height: { ideal: preset.resolution.height },
    frameRate: { ideal: preset.resolution.frameRate },
    ...(deviceId ? { deviceId: exact ? { exact: deviceId } : { ideal: deviceId } } : {}),
  };
}

/**
 * LiveKit `VideoCaptureOptions` for `LocalVideoTrack.restartTrack()` and
 * `RoomOptions.videoCaptureDefaults`.
 */
export function buildVideoCaptureOptions(
  deviceId?: string,
  exact = false,
  env: PlatformEnvironment = getPlatformEnvironment(),
): VideoCaptureOptions {
  const preset = prefersMobileCaptureProfile(env) ? VideoPresets43.h540 : VideoPresets.h720;
  return {
    resolution: preset.resolution,
    ...(deviceId ? { deviceId: exact ? { exact: deviceId } : { ideal: deviceId } } : {}),
  };
}

export const AUDIO_PUBLISH_OPTIONS: TrackPublishOptions = {
  audioPreset: AudioPresets.music,
  red: true,
  dtx: true,
  forceStereo: false,
};

const DESKTOP_CAMERA_PUBLISH_OPTIONS: TrackPublishOptions = {
  videoCodec: "h264",
  simulcast: true,
  videoEncoding: VideoPresets.h720.encoding,
  videoSimulcastLayers: [VideoPresets.h180, VideoPresets.h360],
  degradationPreference: "maintain-framerate",
};

const MOBILE_CAMERA_PUBLISH_OPTIONS: TrackPublishOptions = {
  videoCodec: "h264",
  simulcast: true,
  videoEncoding: VideoPresets43.h540.encoding,
  videoSimulcastLayers: [VideoPresets43.h180],
  degradationPreference: "balanced",
};

export function getCameraPublishOptions(
  env: PlatformEnvironment = getPlatformEnvironment(),
): TrackPublishOptions {
  return prefersMobileCaptureProfile(env)
    ? MOBILE_CAMERA_PUBLISH_OPTIONS
    : DESKTOP_CAMERA_PUBLISH_OPTIONS;
}

export const SCREEN_SHARE_PUBLISH_OPTIONS: TrackPublishOptions = {
  videoCodec: "h264",
  simulcast: true,
  screenShareEncoding: VideoPresets.h1080.encoding,
  screenShareSimulcastLayers: [VideoPresets.h360, VideoPresets.h720],
  degradationPreference: "maintain-resolution",
};

export const SCREEN_SHARE_AUDIO_PUBLISH_OPTIONS: TrackPublishOptions = {
  audioPreset: AudioPresets.music,
  red: true,
  dtx: false,
};

export const RECORDER_ROOM_MEDIA_OPTIONS: RoomOptions = {
  dynacast: true,
  adaptiveStream: true,
  disconnectOnPageLeave: true,
};

/**
 * Interactive Room options.
 *
 * Delegates track lifecycle to `livekit-client`:
 * - `stopLocalTrackOnUnpublish: true` stops screen-share and local tracks
 *   cleanly on unpublish, `TrackEnded`, and terminal disconnect.
 * - `publishDefaults.stopMicTrackOnMute: false` keeps the mic hardware warm on
 *   mute (0ms mute/unmute, zero Bluetooth HFP flaps).
 */
export function buildInteractiveRoomOptions(
  audioOutputDeviceId?: string,
  env: PlatformEnvironment = getPlatformEnvironment(),
): RoomOptions {
  return {
    dynacast: true,
    adaptiveStream: true,
    disconnectOnPageLeave: false,
    stopLocalTrackOnUnpublish: true,
    reconnectPolicy: new MeetingReconnectPolicy(),
    audioCaptureDefaults: buildAudioCaptureOptions(undefined, false, env),
    videoCaptureDefaults: buildVideoCaptureOptions(undefined, false, env),
    publishDefaults: {
      ...getCameraPublishOptions(env),
      ...AUDIO_PUBLISH_OPTIONS,
      stopMicTrackOnMute: false,
    },
    ...(audioOutputDeviceId ? { audioOutput: { deviceId: audioOutputDeviceId } } : {}),
  };
}

export function getScreenShareCaptureOptionsForEnvironment(
  env: PlatformEnvironment,
  withSound = true,
): ScreenShareCaptureOptions {
  const audio = withSound && canCaptureDisplayAudio(env);
  const supportsRestrictOwnAudio =
    env.supportsRestrictOwnAudio ??
    (typeof navigator !== "undefined" &&
      Boolean(
        (navigator.mediaDevices?.getSupportedConstraints?.() as Record<string, boolean> | undefined)
          ?.restrictOwnAudio,
      ));
  const ua = env.userAgent ?? "";
  // Safari 17 has WebKit bug 263015 where passing `max` resolution constraints
  // produces degraded screen-share quality; Safari 18+ caps cleanly at 720p.
  const isSafari17 = !supportsHighResDisplayCapture(env) && /Version\/17\./.test(ua);
  const resolution = supportsHighResDisplayCapture(env)
    ? VideoPresets.h1080.resolution
    : isSafari17
      ? undefined
      : VideoPresets.h720.resolution;
  return {
    audio: audio ? (supportsRestrictOwnAudio ? { restrictOwnAudio: true } : true) : false,
    ...(audio
      ? { systemAudio: supportsRestrictOwnAudio ? ("include" as const) : ("exclude" as const) }
      : {}),
    selfBrowserSurface: "exclude",
    video: true,
    contentHint: "detail",
    ...(resolution ? { resolution } : {}),
  };
}

export function getScreenShareCaptureOptions(): ScreenShareCaptureOptions {
  return getScreenShareCaptureOptionsForEnvironment(getPlatformEnvironment(), loadShareScreenSound());
}
