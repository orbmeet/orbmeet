import {
  detectEngine,
  detectOS,
  isAppleTouchDevice,
  type PlatformEnvironment,
} from "@/lib/browser-capabilities";

/**
 * Platform-conditional audio policy resolved in one place.
 *
 * Keeping microphone capture live across mute (`stopMicTrackOnMute: false`)
 * avoids WebKit's 1-minute / 10-minute inactive-capture permission wipes,
 * preserves `document.isCapturing()` so new remote tracks autoplay without
 * "Enable audio" banners, and prevents Bluetooth A2DP <-> HFP dropouts on mute.
 */

/** Values WebKit accepts for `navigator.audioSession.type`. */
export type AudioSessionType =
  | "auto"
  | "playback"
  | "transient"
  | "transient-solo"
  | "ambient"
  | "play-and-record";

export interface AudioPolicy {
  /** Keep capture live across mute (`track.enabled = false`) for instant mute without reprompts. */
  stopMicTrackOnMute: boolean;
  /** Browser echo cancellation. */
  echoCancellation: boolean;
  /** Declared to WebKit on join (and restored to `"auto"` on leave), or null. */
  audioSessionType: AudioSessionType | null;
  /**
   * Maintain a silent `<audio>` playback anchor on iOS/iPadOS (including
   * desktop-mode iPad, which livekit-client misclassifies as macOS).
   */
  needsSilentPlaybackAnchor: boolean;
  /** Why each non-default choice was made, for diagnostics and triage. */
  reasons: string[];
}

export function resolveAudioPolicy(env: PlatformEnvironment): AudioPolicy {
  const reasons: string[] = [];
  const appleTouch = isAppleTouchDevice(env);

  const audioSessionType: AudioSessionType | null = appleTouch ? "play-and-record" : null;
  if (appleTouch) {
    reasons.push("ios/ipados: declare a stable play-and-record audio session");
    reasons.push("ios/ipados: maintain silent playback anchor for desktop-mode iPadOS");
  }

  return {
    stopMicTrackOnMute: false,
    echoCancellation: true,
    audioSessionType,
    needsSilentPlaybackAnchor: appleTouch,
    reasons,
  };
}

interface AudioSessionCapableNavigator extends Navigator {
  audioSession?: { type?: string };
}

/**
 * Declares the page's audio session type where WebKit supports it. Returns what
 * happened so diagnostics can distinguish "applied" from "unsupported"/"failed".
 */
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

/** Compact, PII-free description of the resolved policy for diagnostics. */
export function describeAudioPolicy(
  env: PlatformEnvironment,
  policy: AudioPolicy,
): Record<string, unknown> {
  return {
    os: detectOS(env),
    engine: detectEngine(env),
    stopMicTrackOnMute: policy.stopMicTrackOnMute,
    echoCancellation: policy.echoCancellation,
    audioSessionType: policy.audioSessionType ?? "none",
    needsSilentPlaybackAnchor: policy.needsSilentPlaybackAnchor,
    reasons: policy.reasons,
  };
}
