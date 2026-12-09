import { ConnectionState, Room, type RoomOptions } from "livekit-client";
import { getPlatformEnvironment } from "@/lib/browser-capabilities";
import { emitMeetingEntryDiagnostic } from "@/modules/meetings/client/entry/diagnostics";
import {
  applyAudioSessionType,
  describeAudioPolicy,
  resolveAudioPolicy,
} from "./constraints";

/**
 * LiveKit's `Room.disconnect()` returns early when `state === Disconnected`
 * without closing the `AudioContext` or dummy iOS `<audio>` element created by
 * `room.startAudio()`. Verified by `livekit-contract.test.ts`.
 */
interface UnconnectedRoomCleanupInternals {
  releaseDummyAudioElement?: () => void;
  releaseAudioContext?: () => Promise<void>;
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

interface SilentPlaybackAnchor {
  play: () => void;
  dispose: () => void;
}

/**
 * Silent `<audio>` playback anchor for iOS / iPadOS (including desktop-mode
 * iPad, which livekit-client misclassifies as macOS).
 *
 * Per WebKit `MediaElementSession.cpp:509-514`, once `document->mediaState()`
 * contains `IsPlayingAudio`, WebRTC `MediaStream` `<audio>` elements autoplay
 * even when joining muted. On `document.hidden`, `srcObject` is cleared (so
 * Lock Screen media controls never appear) and the `AudioContext` is suspended
 * so the audio render thread idles in the background.
 */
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
    if (document.visibilityState !== "visible") return;
    if (context?.state === "suspended") {
      void context.resume().catch(() => undefined);
    }
    if (element.srcObject !== stream) element.srcObject = stream;
    void element.play().catch(() => undefined);
  };

  const handleVisibilityChange = () => {
    if (disposed || !element) return;
    if (document.visibilityState === "hidden") {
      element.pause();
      element.srcObject = null;
      if (context?.state === "running") {
        void context.suspend().catch(() => undefined);
      }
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
 * Route-scoped audio session initialized synchronously inside the Join tap:
 * 1. Declares `navigator.audioSession.type = "play-and-record"` on iOS/iPadOS.
 * 2. Maintains the silent `<audio>` playback anchor on iOS/iPadOS.
 * 3. Pre-unlocks LiveKit's first `Room` (`room.startAudio()`) while the Join
 *    tap's transient user activation is active.
 */
export class MeetingAudioSession {
  private audioSessionApplied = false;
  private policyReported = false;
  private anchor: SilentPlaybackAnchor | null = null;
  private preUnlockedRoom: { room: Room; claimedByLinkId: string | number | null } | null = null;

  prepareForJoin(roomOptions: RoomOptions): void {
    const env = getPlatformEnvironment();
    const policy = resolveAudioPolicy(env);
    const outcome = applyAudioSessionType(policy.audioSessionType);
    if (outcome === "applied") this.audioSessionApplied = true;

    if (!this.policyReported) {
      this.policyReported = true;
      emitMeetingEntryDiagnostic("audio_policy_resolved", {
        ...describeAudioPolicy(env, policy),
        audioSessionOutcome: outcome,
      });
    }

    if (policy.needsSilentPlaybackAnchor) {
      if (!this.anchor) this.anchor = createSilentPlaybackAnchor();
      else this.anchor.play();
    }

    this.discardPreUnlockedRoom();
    const room = new Room(roomOptions);
    this.preUnlockedRoom = { room, claimedByLinkId: null };
    void room.startAudio().catch(() => undefined);
  }

  claimRoomForLink(linkId: string | number, latestOptions: RoomOptions): Room {
    if (this.preUnlockedRoom) {
      if (
        this.preUnlockedRoom.claimedByLinkId === null ||
        this.preUnlockedRoom.claimedByLinkId === linkId
      ) {
        this.preUnlockedRoom.claimedByLinkId = linkId;
        return this.preUnlockedRoom.room;
      }
      // Superseded by a replacement link — drop strong reference so the old Room can be GC'd.
      this.preUnlockedRoom = null;
    }
    return new Room(latestOptions);
  }

  unlockAnchor(): void {
    this.anchor?.play();
  }

  discardPreUnlockedRoom(): void {
    if (!this.preUnlockedRoom || this.preUnlockedRoom.claimedByLinkId !== null) return;
    const { room } = this.preUnlockedRoom;
    this.preUnlockedRoom = null;
    disposeUnconnectedRoom(room);
  }

  release(): void {
    this.discardPreUnlockedRoom();
    this.preUnlockedRoom = null;
    this.anchor?.dispose();
    this.anchor = null;
    if (this.audioSessionApplied) {
      this.audioSessionApplied = false;
      applyAudioSessionType("auto");
    }
  }
}
