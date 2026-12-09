import { ConnectionState, Room, type RoomOptions } from "livekit-client";
import { getPlatformEnvironment } from "@/lib/browser-capabilities";
import { emitMeetingEntryDiagnostic } from "@/modules/meetings/client/entry/diagnostics";
import { applyAudioSessionType, describeAudioPolicy } from "./audio-policy";
import { getActiveAudioPolicy } from "./audio-policy-context";

/**
 * LiveKit's `Room.disconnect()` returns early when `state === Disconnected`
 * without closing the `AudioContext` or dummy iOS `<audio>` element created by
 * `room.startAudio()`. Call LiveKit's internal release hooks explicitly when
 * discarding a pre-unlocked room that never connected.
 */
interface UnconnectedRoomCleanupInternals {
  releaseDummyAudioElement?: () => void;
  releaseAudioContext?: () => Promise<void>;
  options?: RoomOptions;
  localParticipant?: {
    activeDeviceMap?: Map<MediaDeviceKind, string>;
  };
}

export function disposeUnconnectedRoom(room: Room): void {
  const internals = room as unknown as UnconnectedRoomCleanupInternals;
  try {
    internals.releaseDummyAudioElement?.();
  } catch {
    // Ignore cleanup errors on already-released dummy elements.
  }
  if (typeof internals.releaseAudioContext === "function") {
    void internals.releaseAudioContext().catch(() => undefined);
  }
  if (room.state !== ConnectionState.Disconnected) {
    void room.disconnect().catch(() => undefined);
  }
}

function unwrapDeviceId(
  deviceId: ConstrainDOMString | undefined,
): string | undefined {
  if (typeof deviceId === "string") return deviceId || undefined;
  if (deviceId && typeof deviceId === "object" && !Array.isArray(deviceId)) {
    const candidate = deviceId.exact ?? deviceId.ideal;
    return typeof candidate === "string" ? candidate || undefined : undefined;
  }
  return undefined;
}

/**
 * Syncs lobby device updates onto a pre-unlocked `Room` before `connect()`.
 *
 * `CoreRoom` shares its `this.options` object reference with `localParticipant`,
 * so updating `audioCaptureDefaults`, `videoCaptureDefaults`, `audioOutput`,
 * `publishDefaults`, and `activeDeviceMap` ensures any device changed while
 * waiting in the lobby is respected instead of the stale Join-tap selection.
 */
function syncPreUnlockedRoomOptions(room: Room, latestOptions: RoomOptions): void {
  const internals = room as unknown as UnconnectedRoomCleanupInternals;
  const target = internals.options;
  if (!target) return;

  if (latestOptions.audioCaptureDefaults) {
    target.audioCaptureDefaults = {
      ...target.audioCaptureDefaults,
      ...latestOptions.audioCaptureDefaults,
      deviceId: latestOptions.audioCaptureDefaults.deviceId,
    };
  }
  if (latestOptions.videoCaptureDefaults) {
    target.videoCaptureDefaults = {
      ...target.videoCaptureDefaults,
      ...latestOptions.videoCaptureDefaults,
      deviceId: latestOptions.videoCaptureDefaults.deviceId,
    };
  }
  if (latestOptions.publishDefaults) {
    target.publishDefaults = {
      ...target.publishDefaults,
      ...latestOptions.publishDefaults,
    };
  }
  target.audioOutput = latestOptions.audioOutput;

  const activeDeviceMap = internals.localParticipant?.activeDeviceMap;
  if (activeDeviceMap) {
    const audioId = unwrapDeviceId(latestOptions.audioCaptureDefaults?.deviceId);
    if (audioId) activeDeviceMap.set("audioinput", audioId);
    else activeDeviceMap.delete("audioinput");

    const videoId = unwrapDeviceId(latestOptions.videoCaptureDefaults?.deviceId);
    if (videoId) activeDeviceMap.set("videoinput", videoId);
    else activeDeviceMap.delete("videoinput");

    const outputId = latestOptions.audioOutput?.deviceId;
    if (outputId) activeDeviceMap.set("audiooutput", outputId);
    else activeDeviceMap.delete("audiooutput");
  }
}

/**
 * A tiny silent looping `<audio>` playback anchor for iOS / iPadOS.
 *
 * `livekit-client` only creates its dummy iOS audio element when `browser.os === "iOS"`,
 * which misses every desktop-mode iPad (whose UA reports `Macintosh`). In WebKit's
 * `MediaElementSession`, once `document->mediaState() & IsPlayingAudio` is set,
 * every WebRTC `MediaStream` `<audio>` element is exempt from autoplay blocking —
 * even when joining muted or without a microphone.
 *
 * On `document.hidden`, `srcObject` is cleared so iOS Lock Screen media controls
 * never appear for the silent anchor, and restored when returning to foreground.
 */
interface SilentPlaybackAnchor {
  play: () => void;
  dispose: () => void;
}

function createSilentPlaybackAnchor(): SilentPlaybackAnchor | null {
  if (typeof window === "undefined" || typeof document === "undefined") return null;
  if (typeof window.AudioContext !== "function") return null;

  let context: AudioContext | null = null;
  let oscillator: OscillatorNode | null = null;
  let gain: GainNode | null = null;
  let stream: MediaStream | null = null;
  let element: HTMLAudioElement | null = null;
  let disposed = false;

  try {
    context = new window.AudioContext();
    const destination = context.createMediaStreamDestination();
    oscillator = context.createOscillator();
    gain = context.createGain();
    gain.gain.value = 0;
    oscillator.connect(gain).connect(destination);
    oscillator.start();

    stream = destination.stream;
    element = document.createElement("audio");
    element.setAttribute("playsinline", "");
    element.srcObject = stream;
    element.style.display = "none";
    document.body?.appendChild(element);
  } catch {
    oscillator?.disconnect();
    gain?.disconnect();
    stream?.getTracks().forEach((track) => track.stop());
    element?.remove();
    void context?.close().catch(() => undefined);
    return null;
  }

  const play = () => {
    if (disposed || !element || !stream) return;
    if (context?.state === "suspended") {
      void context.resume().catch(() => undefined);
    }
    if (document.visibilityState === "visible") {
      if (element.srcObject !== stream) element.srcObject = stream;
      void element.play().catch(() => undefined);
    }
  };

  const handleVisibilityChange = () => {
    if (disposed || !element) return;
    if (document.visibilityState === "hidden") {
      element.pause();
      element.srcObject = null;
    } else {
      play();
    }
  };

  document.addEventListener("visibilitychange", handleVisibilityChange);
  play();

  return {
    play,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      if (element) {
        element.pause();
        element.srcObject = null;
        element.remove();
        element = null;
      }
      stream?.getTracks().forEach((track) => track.stop());
      stream = null;
      try {
        oscillator?.stop();
      } catch {
        // Already stopped.
      }
      oscillator?.disconnect();
      gain?.disconnect();
      oscillator = null;
      gain = null;
      const closing = context;
      context = null;
      void closing?.close().catch(() => undefined);
    },
  };
}

/**
 * Route-scoped audio session initialized synchronously inside the Join tap.
 *
 * Owns three things that cannot wait until after the async join RPC:
 * 1. Declaring `navigator.audioSession.type = "play-and-record"` on iOS/iPadOS
 *    before capture starts, and resetting to `"auto"` when leaving the meeting.
 * 2. Pre-constructing and unlocking LiveKit's first `Room` (`room.startAudio()`)
 *    inside the Join tap while `window.hasTransientActivation()` is true, so
 *    LiveKit's `AudioContext` is already `"running"` before `room.connect()`.
 * 3. Maintaining the silent `<audio>` playback anchor on iOS/iPadOS so new
 *    remote audio tracks autoplay even when joining without a microphone.
 */
export class MeetingAudioSession {
  private audioSessionApplied = false;
  private policyReported = false;
  private anchor: SilentPlaybackAnchor | null = null;
  private preUnlockedRoom: { room: Room; claimedByLinkId: string | number | null } | null = null;

  /**
   * Call synchronously inside the Join button click handler, before any async
   * RPC runs, so WebKit honors the user gesture for audio session + AudioContext.
   */
  prepareForJoin(roomOptions: RoomOptions): void {
    const policy = getActiveAudioPolicy();
    const outcome = applyAudioSessionType(policy.audioSessionType);
    if (outcome === "applied") this.audioSessionApplied = true;

    if (!this.policyReported) {
      this.policyReported = true;
      emitMeetingEntryDiagnostic("audio_policy_resolved", {
        ...describeAudioPolicy(getPlatformEnvironment(), policy),
        audioSessionOutcome: outcome,
      });
    }

    if (policy.needsSilentPlaybackAnchor) {
      if (!this.anchor) this.anchor = createSilentPlaybackAnchor();
      else this.anchor.play();
    }

    // Replace any unconsumed pre-unlocked room (e.g. after a failed join retry).
    this.discardPreUnlockedRoom();
    const room = new Room(roomOptions);
    this.preUnlockedRoom = { room, claimedByLinkId: null };
    // Synchronously start unlocking LiveKit's internal AudioContext while the
    // Join tap's transient activation is active.
    void room.startAudio().catch(() => undefined);
  }

  /**
   * Idempotently claim the pre-unlocked Room for `linkId` (safe across React
   * StrictMode double-invocations and discarded concurrent renders), syncing
   * any device options updated while waiting in the lobby.
   */
  claimRoomForLink(linkId: string | number, latestOptions: RoomOptions): Room {
    if (
      this.preUnlockedRoom &&
      (this.preUnlockedRoom.claimedByLinkId === null ||
        this.preUnlockedRoom.claimedByLinkId === linkId)
    ) {
      this.preUnlockedRoom.claimedByLinkId = linkId;
      syncPreUnlockedRoomOptions(this.preUnlockedRoom.room, latestOptions);
      return this.preUnlockedRoom.room;
    }
    return new Room(latestOptions);
  }

  /** Re-kick the silent playback anchor inside a user gesture or visibility restore. */
  unlockAnchor(): void {
    this.anchor?.play();
  }

  /** Discard an unconsumed pre-unlocked room without leaking its AudioContext. */
  discardPreUnlockedRoom(): void {
    if (!this.preUnlockedRoom || this.preUnlockedRoom.claimedByLinkId !== null) return;
    const { room } = this.preUnlockedRoom;
    this.preUnlockedRoom = null;
    disposeUnconnectedRoom(room);
  }

  /** Tear down the route audio session and restore `navigator.audioSession.type`. */
  release(): void {
    this.discardPreUnlockedRoom();
    this.anchor?.dispose();
    this.anchor = null;
    if (this.audioSessionApplied) {
      this.audioSessionApplied = false;
      applyAudioSessionType("auto");
    }
  }
}
