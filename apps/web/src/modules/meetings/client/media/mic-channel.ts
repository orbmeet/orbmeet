import {
  ConnectionState,
  LocalAudioTrack,
  MediaDeviceFailure,
  RoomEvent,
  Track,
  TrackEvent,
  type Participant,
  type Room,
  type TrackPublication,
} from "livekit-client";
import { logWarn } from "@/lib/logger";
import { emitMeetingEntryDiagnostic } from "@/modules/meetings/client/entry/diagnostics";
import { MediaOperationQueue } from "@/modules/meetings/client/media-operation-queue";
import { isPageVisible, whenPageVisible } from "@/modules/meetings/client/page-visibility";
import { AUDIO_PUBLISH_OPTIONS, buildAudioTrackConstraints } from "./constraints";
import { isConcreteMediaDeviceId } from "./devices";

export type MicrophoneInterruptionCause = "session" | "device";
export type MicrophoneFailure = "enable" | "disable" | "switch" | "initial";
type AudioSessionState = "active" | "inactive" | "interrupted";

interface AudioSessionLike extends EventTarget {
  state?: string;
}

function getAudioSession(): AudioSessionLike | null {
  if (typeof navigator === "undefined") return null;
  return (navigator as Navigator & { audioSession?: AudioSessionLike }).audioSession ?? null;
}

function readAudioSessionState(): AudioSessionState | null {
  const state = getAudioSession()?.state;
  return state === "active" || state === "inactive" || state === "interrupted" ? state : null;
}

function applySpeechContentHint(track: MediaStreamTrack): void {
  if (!("contentHint" in track)) return;
  try {
    track.contentHint = "speech";
  } catch {
    // Best-effort only.
  }
}

function stopStream(stream: MediaStream | null | undefined): void {
  if (!stream) return;
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      // Ignore already-stopped tracks.
    }
  }
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return new Promise<T>((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(label)), timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export interface MicChannelSnapshot {
  /** User's desired on/off state. Always reflects the latest choice (and rollback on failure). */
  desiredEnabled: boolean;
  /** True when the microphone is live (or desired-on while publishing on join). */
  isOn: boolean;
  /** True while a mic mutation is in flight. */
  pending: boolean;
  /** Concrete device ID selected by the user, or `undefined` for System default. */
  deviceId: string | undefined;
  /** Live MediaStreamTrack for the input level meter, or null when off/ended. */
  mediaTrack: MediaStreamTrack | null;
  /** LiveKit LocalAudioTrack owned by this channel. */
  localTrack: LocalAudioTrack | null;
  /** Why an active mic is not reaching the room, or null when healthy. */
  interruption: MicrophoneInterruptionCause | null;
  /** True when the mic went off only because its hardware disappeared. */
  lostToDevice: boolean;
}

export interface MicChannelCallbacks {
  onSnapshot?: () => void;
  onFailure?: (failure: MicrophoneFailure, error: unknown, context?: { restored?: boolean }) => void;
  onDeviceLost?: () => void;
  onDeviceRestored?: () => void;
  code?: () => string;
}

const DEFAULT_CAPTURE_TIMEOUT_MS = 10_000;
const REPLACE_TIMEOUT_MS = 5_000;

/**
 * Single owner of local microphone capture, mute/unmute, device switching,
 * hardware loss, interruption recovery, and LiveKit publication.
 *
 * Uses `userProvidedTrack: true` so LiveKit acts purely as WebRTC transport:
 * `mute()`/`unmute()` only flips `track.enabled` (0ms, zero `getUserMedia`,
 * zero `trackChangeLock`/`muteLock` deadlocks, zero Bluetooth HFP flaps).
 */
export class MicChannel {
  private readonly queue = new MediaOperationQueue();
  private desiredEnabled = true;
  private deviceId: string | undefined = undefined;
  private localTrack: LocalAudioTrack | null = null;
  private rawTrack: MediaStreamTrack | null = null;
  private room: Room | null = null;
  private pendingCount = 0;
  private generation = 0;
  private lostToDevice = false;
  private disposed = false;

  // Interruption tracking
  private interruptionCause: MicrophoneInterruptionCause | null = null;
  private interruptedAt = 0;
  private resumeAttempts = 0;
  private wasRestartAllowed = true;
  private autoResuming = false;

  // Listener disposers
  private unbindRawTrack: (() => void) | null = null;
  private unbindLocalTrack: (() => void) | null = null;
  private unbindRoom: (() => void) | null = null;
  private unbindGlobal: (() => void) | null = null;
  private cancelHiddenRetry: (() => void) | null = null;
  private expectedRoomMute: boolean | null = null;

  private snapshot: MicChannelSnapshot;

  constructor(
    private readonly callbacks: MicChannelCallbacks = {},
    private readonly captureTimeoutMs = DEFAULT_CAPTURE_TIMEOUT_MS,
  ) {
    this.snapshot = this.buildSnapshot();
    this.bindGlobalListeners();
  }

  getSnapshot = (): MicChannelSnapshot => this.snapshot;

  /**
   * Capture a microphone stream synchronously inside a click handler so WebKit
   * preserves `UserGestureIndicator::currentUserGesture()`. Always attaches a
   * suppression handler so fast rejections never surface as unhandled.
   */
  private startRawCapture(deviceId: string | undefined, exact: boolean): Promise<MediaStream> {
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
      return Promise.reject(new Error("Microphone capture is unavailable in this browser."));
    }
    const streamPromise = navigator.mediaDevices.getUserMedia({
      audio: buildAudioTrackConstraints(deviceId, exact),
    });
    // Prevent unhandled rejections if the caller is superseded or queued behind work.
    streamPromise.catch(() => undefined);
    return streamPromise;
  }

  /**
   * Sets whether the user wants the microphone on or off.
   *
   * - Before joining (`!room`): off stops the raw track immediately so the OS
   *   mic indicator turns off on pre-join.
   * - In a room (`room`): off flips `localTrack.mute()` (`enabled = false`)
   *   keeping capture alive for 0ms unmute without WebKit permission wipes.
   * - Turning on when no live track exists kicks off `getUserMedia`
   *   synchronously in the caller's turn (preserving WebKit user activation).
   */
  setEnabled(enabled: boolean, options: { fromUserGesture?: boolean } = {}): Promise<void> {
    if (this.disposed) return Promise.resolve();
    this.lostToDevice = false;
    this.cancelHiddenRetry?.();
    this.cancelHiddenRetry = null;

    const gen = ++this.generation;
    const prevDesired = this.desiredEnabled;
    this.desiredEnabled = enabled;
    this.emit();

    const needsCapture =
      enabled && (!this.rawTrack || this.rawTrack.readyState !== "live");
    const gestureStream =
      needsCapture && options.fromUserGesture
        ? this.startRawCapture(this.deviceId, false)
        : null;

    if (enabled === prevDesired && !needsCapture && (!this.room || this.isPublishedAndUnmuted())) {
      if (gestureStream) void gestureStream.then(stopStream, () => undefined);
      return Promise.resolve();
    }

    return this.runQueued(async () => {
      if (this.disposed || gen !== this.generation) {
        if (gestureStream) void gestureStream.then(stopStream, () => undefined);
        return;
      }

      if (!enabled) {
        if (gestureStream) void gestureStream.then(stopStream, () => undefined);
        await this.applyDisable();
        return;
      }

      try {
        await this.applyEnable(gen, gestureStream);
      } catch (error) {
        if (this.disposed || gen !== this.generation) return;
        this.desiredEnabled = false;
        this.emit();
        this.callbacks.onFailure?.("enable", error);
        emitMeetingEntryDiagnostic("local_mic_failure", {
          code: this.callbacks.code?.(),
          failure: "enable",
          errorName: error instanceof Error ? error.name : undefined,
          errorMessage: error instanceof Error ? error.message : undefined,
        });
      }
    });
  }

  toggle(): Promise<void> {
    return this.setEnabled(!this.desiredEnabled, { fromUserGesture: true });
  }

  /** Sets desired state without capturing yet (used while pre-join probe is pending). */
  setDesiredWithoutCapture(enabled: boolean): void {
    if (this.disposed || this.desiredEnabled === enabled) return;
    this.desiredEnabled = enabled;
    if (!enabled && !this.room) {
      this.generation += 1;
      this.teardownOwnedTracks();
    }
    this.emit();
  }

  /**
   * Switches the active microphone (or `undefined` for System default).
   * Preserves the previous capture if acquiring the new device fails.
   */
  selectDevice(deviceId: string | undefined, options: { silent?: boolean } = {}): Promise<void> {
    if (this.disposed) return Promise.resolve();
    const normalized = isConcreteMediaDeviceId(deviceId) ? deviceId : undefined;
    const previousDeviceId = this.deviceId;
    if (normalized === previousDeviceId) return Promise.resolve();

    const gen = ++this.generation;
    const hasLiveTrack = Boolean(this.rawTrack && this.rawTrack.readyState === "live");
    // Only capture synchronously if we already need an active mic track.
    const shouldReacquire = hasLiveTrack || (this.desiredEnabled && Boolean(this.room));
    const capturePromise = shouldReacquire
      ? this.startRawCapture(normalized, Boolean(normalized))
      : null;

    return this.runQueued(async () => {
      if (this.disposed || gen !== this.generation) {
        if (capturePromise) void capturePromise.then(stopStream, () => undefined);
        return;
      }

      if (!shouldReacquire || !capturePromise) {
        this.deviceId = normalized;
        this.emit();
        return;
      }

      try {
        const stream = await withTimeout(
          capturePromise,
          this.captureTimeoutMs,
          "Microphone switch timed out",
        );
        if (this.disposed || gen !== this.generation) {
          stopStream(stream);
          return;
        }
        const nextRaw = this.extractAudioTrack(stream);
        this.deviceId = normalized;
        await this.installRawTrack(nextRaw, { muted: !this.desiredEnabled });
        this.checkInterruption();
      } catch (error) {
        if (this.disposed || gen !== this.generation) return;
        this.deviceId = previousDeviceId;
        this.emit();
        if (!options.silent) {
          this.callbacks.onFailure?.("switch", error, {
            restored: Boolean(this.rawTrack && this.rawTrack.readyState === "live"),
          });
        }
        this.checkInterruption();
      }
    });
  }

  /**
   * Re-acquires the default microphone when using System default and the OS
   * default input changes (e.g., AirPods connected on pre-join).
   */
  reacquireDefaultIfGroupChanged(defaultGroupId: string | undefined): void {
    if (this.disposed || this.deviceId !== undefined || !this.rawTrack) return;
    if (!defaultGroupId) return;
    const currentGroupId = this.rawTrack.getSettings?.().groupId;
    if (!currentGroupId || currentGroupId === defaultGroupId) return;
    void this.reacquireActive("system-default-changed");
  }

  /**
   * Reconciles selected device against an updated `DeviceInventory` snapshot
   * (running outside `enumerateDevices()`).
   */
  reconcileInventory(
    audioInputs: readonly MediaDeviceInfo[],
    hasUnexposedAudio: boolean,
  ): void {
    if (this.disposed) return;

    // If the user explicitly selected a device that disappeared, fall back to System default.
    const concreteOnly = audioInputs.length > 0 || !hasUnexposedAudio;
    if (
      this.deviceId &&
      concreteOnly &&
      !audioInputs.some((device) => device.deviceId === this.deviceId)
    ) {
      void this.selectDevice(undefined, { silent: true });
    }

    // If the mic went off only because its hardware disappeared and a mic is back, restore it.
    if (this.lostToDevice && audioInputs.length > 0) {
      this.lostToDevice = false;
      emitMeetingEntryDiagnostic("local_mic_device_restored", { code: this.callbacks.code?.() });
      this.callbacks.onDeviceRestored?.();
      void this.setEnabled(true);
    }
  }

  /** Explicit Resume button click: starts `getUserMedia` synchronously inside the gesture. */
  resume(): Promise<void> {
    if (this.disposed || !this.desiredEnabled) return Promise.resolve();
    const gen = ++this.generation;
    const capturePromise = this.startRawCapture(this.deviceId, false);
    this.resumeAttempts += 1;
    const attempt = this.resumeAttempts;

    return this.runQueued(async () => {
      if (this.disposed || gen !== this.generation || !this.desiredEnabled) {
        void capturePromise.then(stopStream, () => undefined);
        return;
      }
      try {
        const stream = await withTimeout(
          capturePromise,
          this.captureTimeoutMs,
          "Microphone resume timed out",
        );
        if (this.disposed || gen !== this.generation || !this.desiredEnabled) {
          stopStream(stream);
          return;
        }
        const nextRaw = this.extractAudioTrack(stream);
        await this.installRawTrack(nextRaw, { muted: false });
        this.clearInterruption("restart", "explicit");
      } catch (error) {
        if (this.disposed || gen !== this.generation) return;
        emitMeetingEntryDiagnostic("local_mic_resume_failed", {
          code: this.callbacks.code?.(),
          trigger: "explicit",
          attempts: attempt,
          errorName: error instanceof Error ? error.name : undefined,
          errorMessage: error instanceof Error ? error.message : undefined,
        });
      }
    });
  }

  /**
   * Attaches a newly connected LiveKit `Room` and publishes the microphone if
   * `desiredEnabled` is true (using any already-live pre-join or failover track
   * directly with zero cold-start gap).
   */
  attachRoom(room: Room): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.room === room) return Promise.resolve();
    this.detachRoom(this.room);
    this.room = room;
    this.bindRoomListeners(room);

    const gen = ++this.generation;
    const hiddenAtStart = !isPageVisible();

    return this.runQueued(async () => {
      if (this.disposed || this.room !== room || gen !== this.generation) return;
      if (!this.desiredEnabled) return;

      try {
        await this.applyEnable(gen, null);
      } catch (error) {
        if (this.disposed || this.room !== room || gen !== this.generation) return;
        const wasHidden = hiddenAtStart || !isPageVisible();
        const failure = error instanceof Error ? MediaDeviceFailure.getFailure(error) : undefined;
        emitMeetingEntryDiagnostic("initial_microphone_publish_failed", {
          code: this.callbacks.code?.(),
          failure,
          errorName: error instanceof Error ? error.name : undefined,
          errorMessage: error instanceof Error ? error.message : undefined,
          pageVisible: !wasHidden,
        });

        if (failure === MediaDeviceFailure.PermissionDenied && wasHidden) {
          this.cancelHiddenRetry?.();
          this.cancelHiddenRetry = whenPageVisible(() => {
            this.cancelHiddenRetry = null;
            if (this.disposed || this.room !== room || !this.desiredEnabled) return;
            emitMeetingEntryDiagnostic("initial_microphone_retry", { code: this.callbacks.code?.() });
            void this.setEnabled(true);
          });
          return;
        }

        this.desiredEnabled = false;
        this.emit();
        this.callbacks.onFailure?.("initial", error);
      }
    });
  }

  /**
   * Detaches `room` without stopping our owned hardware tracks (so replacement
   * rooms after failover inherit the live mic with zero interruption).
   */
  detachRoom(room: Room | null): void {
    if (!room || this.room !== room) return;
    this.cancelHiddenRetry?.();
    this.cancelHiddenRetry = null;
    this.unbindRoom?.();
    this.unbindRoom = null;
    this.room = null;
    this.emit();
  }

  /**
   * Synchronously stops hardware capture (mic indicator off in 0ms) without
   * waiting on any LiveKit lock or queued operation.
   */
  stopHardwareNow(): void {
    this.generation += 1;
    this.cancelHiddenRetry?.();
    this.cancelHiddenRetry = null;
    this.teardownOwnedTracks();
    this.clearInterruption("muted", null);
    this.emit();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.queue.dispose();
    this.stopHardwareNow();
    this.detachRoom(this.room);
    this.unbindGlobal?.();
    this.unbindGlobal = null;
  }

  // ── Internal operations ──────────────────────────────────────────────────

  private async applyEnable(gen: number, preStartedStream: Promise<MediaStream> | null): Promise<void> {
    // 1. If we already have a live rawTrack, reuse it directly!
    if (this.rawTrack && this.rawTrack.readyState === "live" && this.localTrack) {
      if (preStartedStream) void preStartedStream.then(stopStream, () => undefined);
      await this.ensurePublishedAndUnmuted(this.localTrack);
      this.checkInterruption();
      return;
    }

    // 2. Otherwise acquire a fresh raw track (reusing synchronous gesture stream if available).
    const streamPromise = preStartedStream ?? this.startRawCapture(this.deviceId, false);
    const stream = await withTimeout(
      streamPromise,
      this.captureTimeoutMs,
      "Microphone capture timed out",
    );
    if (this.disposed || gen !== this.generation || !this.desiredEnabled) {
      stopStream(stream);
      return;
    }
    const nextRaw = this.extractAudioTrack(stream);
    await this.installRawTrack(nextRaw, { muted: false });
    this.checkInterruption();
  }

  private async applyDisable(): Promise<void> {
    this.clearInterruption("muted", null);

    // Pre-join / not attached to a room: stop hardware immediately so OS indicator turns off.
    if (!this.room) {
      this.teardownOwnedTracks();
      this.emit();
      return;
    }

    // In-call: keep capture live and flip track.enabled = false (0ms, no WebKit re-prompt).
    if (!this.localTrack) {
      this.emit();
      return;
    }
    this.expectedRoomMute = true;
    try {
      await this.localTrack.mute();
    } catch (error) {
      // Adopt actual observed state instead of blindly assuming the mic is still live.
      const stillLive = Boolean(this.localTrack && !this.localTrack.isMuted);
      this.desiredEnabled = stillLive;
      this.callbacks.onFailure?.("disable", error);
      emitMeetingEntryDiagnostic("local_mic_failure", {
        code: this.callbacks.code?.(),
        failure: "disable",
        errorName: error instanceof Error ? error.name : undefined,
        errorMessage: error instanceof Error ? error.message : undefined,
      });
    } finally {
      queueMicrotask(() => {
        if (this.expectedRoomMute === true) this.expectedRoomMute = null;
      });
    }
    this.emit();
  }

  private async ensurePublishedAndUnmuted(track: LocalAudioTrack): Promise<void> {
    this.expectedRoomMute = false;
    try {
      if (track.isMuted) {
        await track.unmute();
      }
      const room = this.room;
      if (room && !this.isTrackPublishedInRoom(room, track)) {
        await this.publishToRoom(room, track);
      }
    } finally {
      queueMicrotask(() => {
        if (this.expectedRoomMute === false) this.expectedRoomMute = null;
      });
    }
    this.emit();
  }

  private async installRawTrack(
    nextRaw: MediaStreamTrack,
    options: { muted: boolean },
  ): Promise<void> {
    applySpeechContentHint(nextRaw);
    nextRaw.enabled = !options.muted;

    const oldRaw = this.rawTrack;
    const existingLocal = this.localTrack;
    const room = this.room;

    // If we already have a published LocalAudioTrack, try swapping its MediaStreamTrack in-place
    // with a bounded timeout; fall back to unpublish+republish if replaceTrack is stuck/fails.
    if (existingLocal && room && this.isTrackPublishedInRoom(room, existingLocal)) {
      let swapped = false;
      try {
        await withTimeout(
          existingLocal.replaceTrack(nextRaw, true),
          REPLACE_TIMEOUT_MS,
          "Microphone track swap timed out",
        );
        swapped = true;
      } catch (err) {
        logWarn("[Meeting] replaceTrack failed; republishing microphone track:", err);
      }

      if (swapped) {
        this.bindRawTrack(nextRaw);
        if (oldRaw && oldRaw !== nextRaw) this.stopMediaTrack(oldRaw);
        this.expectedRoomMute = options.muted;
        try {
          if (options.muted && !existingLocal.isMuted) await existingLocal.mute();
          if (!options.muted && existingLocal.isMuted) await existingLocal.unmute();
        } finally {
          queueMicrotask(() => {
            if (this.expectedRoomMute === options.muted) this.expectedRoomMute = null;
          });
        }
        this.emit();
        return;
      }

      // Fallback: unpublish old track and publish a fresh LocalAudioTrack.
      await room.localParticipant.unpublishTrack(existingLocal, false).catch(() => undefined);
    }

    // Create a fresh LocalAudioTrack with userProvidedTrack = true.
    const constraints = buildAudioTrackConstraints(this.deviceId, false);
    const nextLocal = new LocalAudioTrack(nextRaw, constraints, true);
    if (options.muted) {
      await nextLocal.mute();
    }

    this.unbindLocalTrack?.();
    this.localTrack = nextLocal;
    this.bindLocalTrack(nextLocal);
    this.bindRawTrack(nextRaw);

    if (oldRaw && oldRaw !== nextRaw) this.stopMediaTrack(oldRaw);
    if (existingLocal && existingLocal !== nextLocal) {
      try {
        existingLocal.stop();
      } catch {
        // Ignore cleanup errors on superseded track.
      }
    }

    if (room && !options.muted) {
      await this.publishToRoom(room, nextLocal);
    }
    this.emit();
  }

  private async publishToRoom(room: Room, track: LocalAudioTrack): Promise<void> {
    // Unpublish any stale microphone publication on this room first so we never double-publish.
    const existingPub = room.localParticipant.getTrackPublication(Track.Source.Microphone);
    if (existingPub?.track && existingPub.track !== track) {
      await room.localParticipant.unpublishTrack(existingPub.track, false).catch(() => undefined);
    }
    await room.localParticipant.publishTrack(track, {
      ...AUDIO_PUBLISH_OPTIONS,
      source: Track.Source.Microphone,
    });
  }

  private isTrackPublishedInRoom(room: Room, track: LocalAudioTrack): boolean {
    return room.localParticipant.getTrackPublication(Track.Source.Microphone)?.track === track;
  }

  private isPublishedAndUnmuted(): boolean {
    if (!this.room || !this.localTrack) return false;
    return this.isTrackPublishedInRoom(this.room, this.localTrack) && !this.localTrack.isMuted;
  }

  private extractAudioTrack(stream: MediaStream): MediaStreamTrack {
    const audioTracks = stream.getAudioTracks();
    const primary = audioTracks[0];
    for (const track of stream.getTracks()) {
      if (track !== primary) this.stopMediaTrack(track);
    }
    if (!primary) {
      throw new Error("Microphone stream returned no audio track.");
    }
    return primary;
  }

  private reacquireActive(reason: "auto-session" | "system-default-changed" | "reconnected"): Promise<void> {
    if (this.disposed || !this.desiredEnabled) return Promise.resolve();
    const gen = ++this.generation;
    return this.runQueued(async () => {
      if (this.disposed || gen !== this.generation || !this.desiredEnabled) return;
      if (reason === "auto-session") {
        this.autoResuming = true;
        this.resumeAttempts += 1;
      }
      const attempt = this.resumeAttempts;
      try {
        const stream = await withTimeout(
          this.startRawCapture(this.deviceId, false),
          this.captureTimeoutMs,
          "Microphone reacquire timed out",
        );
        if (this.disposed || gen !== this.generation || !this.desiredEnabled) {
          stopStream(stream);
          return;
        }
        const nextRaw = this.extractAudioTrack(stream);
        await this.installRawTrack(nextRaw, { muted: false });
        if (reason === "auto-session") {
          this.clearInterruption("restart", "auto");
        }
      } catch (error) {
        if (reason === "auto-session" && !this.disposed) {
          emitMeetingEntryDiagnostic("local_mic_resume_failed", {
            code: this.callbacks.code?.(),
            trigger: "auto",
            attempts: attempt,
            errorName: error instanceof Error ? error.name : undefined,
            errorMessage: error instanceof Error ? error.message : undefined,
          });
        }
      } finally {
        if (reason === "auto-session") this.autoResuming = false;
      }
    });
  }

  // ── Listeners & Interruption Detection ───────────────────────────────────

  private bindRawTrack(track: MediaStreamTrack): void {
    this.unbindRawTrack?.();
    this.rawTrack = track;

    const handleEnded = () => {
      if (this.disposed || this.rawTrack !== track) return;
      if (!this.room) {
        // Pre-join: reacquire if still desired on.
        this.unbindRawTrack?.();
        this.unbindRawTrack = null;
        this.rawTrack = null;
        this.localTrack = null;
        this.emit();
        if (this.desiredEnabled) void this.setEnabled(true);
        return;
      }
      if (this.desiredEnabled) {
        this.lostToDevice = true;
        this.desiredEnabled = false;
        this.clearInterruption("muted", null);
        if (this.localTrack && !this.localTrack.isMuted) {
          this.expectedRoomMute = true;
          void this.localTrack.mute().catch(() => undefined).finally(() => {
            queueMicrotask(() => {
              if (this.expectedRoomMute === true) this.expectedRoomMute = null;
            });
          });
        }
        emitMeetingEntryDiagnostic("local_mic_device_lost", { code: this.callbacks.code?.() });
        this.callbacks.onDeviceLost?.();
        this.emit();
      } else {
        this.emit();
      }
    };

    const handleMuteOrUnmute = () => {
      if (this.disposed || this.rawTrack !== track) return;
      this.checkInterruption();
    };

    track.addEventListener("ended", handleEnded);
    track.addEventListener("mute", handleMuteOrUnmute);
    track.addEventListener("unmute", handleMuteOrUnmute);
    this.unbindRawTrack = () => {
      track.removeEventListener("ended", handleEnded);
      track.removeEventListener("mute", handleMuteOrUnmute);
      track.removeEventListener("unmute", handleMuteOrUnmute);
    };
  }

  private bindLocalTrack(track: LocalAudioTrack): void {
    const onUpstreamChange = () => this.checkInterruption();
    track.on(TrackEvent.UpstreamPaused, onUpstreamChange);
    track.on(TrackEvent.UpstreamResumed, onUpstreamChange);
    this.unbindLocalTrack = () => {
      track.off(TrackEvent.UpstreamPaused, onUpstreamChange);
      track.off(TrackEvent.UpstreamResumed, onUpstreamChange);
    };
  }

  private bindRoomListeners(room: Room): void {
    const handleTrackMuted = (publication: TrackPublication, participant: Participant) => {
      if (participant !== room.localParticipant || publication.source !== Track.Source.Microphone) return;
      if (this.expectedRoomMute === true) {
        this.expectedRoomMute = null;
        return;
      }
      // Adopt server/external mute cleanly even if a restart/operation is in flight.
      if (this.desiredEnabled && !this.lostToDevice) {
        this.generation += 1;
        this.desiredEnabled = false;
        this.clearInterruption("muted", null);
        this.emit();
      }
    };

    const handleReconnected = () => {
      this.checkInterruption();
      if (!this.desiredEnabled || this.disposed) return;
      if (!this.rawTrack || this.rawTrack.readyState !== "live") {
        whenPageVisible(() => {
          if (!this.disposed && this.room === room && this.desiredEnabled) {
            void this.reacquireActive("reconnected");
          }
        });
      }
    };

    const handleSilence = () => {
      if (!this.desiredEnabled) return;
      emitMeetingEntryDiagnostic("local_audio_silence_detected", { code: this.callbacks.code?.() });
    };

    room
      .on(RoomEvent.TrackMuted, handleTrackMuted)
      .on(RoomEvent.Reconnected, handleReconnected)
      .on(RoomEvent.LocalAudioSilenceDetected, handleSilence);

    this.unbindRoom = () => {
      room
        .off(RoomEvent.TrackMuted, handleTrackMuted)
        .off(RoomEvent.Reconnected, handleReconnected)
        .off(RoomEvent.LocalAudioSilenceDetected, handleSilence);
    };
  }

  private bindGlobalListeners(): void {
    if (typeof document === "undefined") return;
    const onCheck = () => this.checkInterruption();
    const audioSession = getAudioSession();
    audioSession?.addEventListener("statechange", onCheck);
    document.addEventListener("visibilitychange", onCheck);
    this.unbindGlobal = () => {
      audioSession?.removeEventListener("statechange", onCheck);
      document.removeEventListener("visibilitychange", onCheck);
    };
  }

  private isBusyForInterruption(): boolean {
    return (
      this.pendingCount > 0 ||
      !this.room ||
      this.room.state !== ConnectionState.Connected
    );
  }

  private observedInterruptionCause(): MicrophoneInterruptionCause | null {
    const audioSession = readAudioSessionState();
    if (audioSession === "interrupted") return "session";
    if (
      this.rawTrack?.readyState === "ended" ||
      this.rawTrack?.muted === true ||
      this.localTrack?.isUpstreamPaused === true
    ) {
      return "device";
    }
    return null;
  }

  private isRestartAllowed(): boolean {
    return isPageVisible() && readAudioSessionState() !== "interrupted";
  }

  private checkInterruption(): void {
    if (this.disposed) return;
    if (!this.desiredEnabled || !this.room) {
      this.wasRestartAllowed = this.isRestartAllowed();
      if (this.interruptionCause) this.clearInterruption("muted", null);
      return;
    }
    if (this.isBusyForInterruption()) return;

    const wasAllowed = this.wasRestartAllowed;
    const allowedNow = this.isRestartAllowed();
    this.wasRestartAllowed = allowedNow;

    const observed = this.observedInterruptionCause();
    if (observed) {
      if (!this.interruptionCause) {
        this.interruptionCause = observed;
        this.interruptedAt = Date.now();
        this.resumeAttempts = 0;
        emitMeetingEntryDiagnostic("local_mic_interrupted", {
          code: this.callbacks.code?.(),
          cause: observed,
          trackMuted: this.rawTrack ? this.rawTrack.muted : null,
          trackEnded: this.rawTrack ? this.rawTrack.readyState === "ended" : false,
          upstreamPaused: this.localTrack?.isUpstreamPaused ?? false,
          audioSession: readAudioSessionState() ?? "unsupported",
        });
        this.emit();
      } else if (this.interruptionCause === "device" && observed === "session") {
        // On iOS CallKit interruptions, track.mute can fire before audioSession.statechange.
        this.interruptionCause = "session";
        this.emit();
      }

      if (this.interruptionCause === "session" && !wasAllowed && allowedNow && !this.autoResuming) {
        void this.reacquireActive("auto-session");
      }
      return;
    }

    if (this.interruptionCause) {
      this.clearInterruption("system", null);
    }
  }

  private clearInterruption(
    via: "system" | "restart" | "muted",
    trigger: "auto" | "explicit" | null,
  ): void {
    const cause = this.interruptionCause;
    if (!cause) return;
    emitMeetingEntryDiagnostic("local_mic_resumed", {
      code: this.callbacks.code?.(),
      via,
      cause,
      trigger: trigger ?? undefined,
      attempts: this.resumeAttempts,
      interruptedForMs: Math.round(Date.now() - this.interruptedAt),
    });
    this.interruptionCause = null;
    this.resumeAttempts = 0;
    this.emit();
  }

  private teardownOwnedTracks(): void {
    this.unbindRawTrack?.();
    this.unbindRawTrack = null;
    this.unbindLocalTrack?.();
    this.unbindLocalTrack = null;

    if (this.rawTrack) {
      this.stopMediaTrack(this.rawTrack);
      this.rawTrack = null;
    }
    if (this.localTrack) {
      try {
        this.localTrack.stop();
      } catch {
        // Ignore already-stopped track errors.
      }
      this.localTrack = null;
    }
  }

  private stopMediaTrack(track: MediaStreamTrack): void {
    try {
      track.stop();
    } catch {
      // Ignore already-stopped track errors.
    }
  }

  private runQueued(operation: () => Promise<void>): Promise<void> {
    this.pendingCount += 1;
    this.emit();
    return this.queue
      .enqueue(async () => {
        if (this.disposed) return;
        await operation();
      })
      .finally(() => {
        this.pendingCount = Math.max(0, this.pendingCount - 1);
        if (!this.disposed) {
          this.emit();
          this.checkInterruption();
        }
      });
  }

  private buildSnapshot(): MicChannelSnapshot {
    const raw = this.rawTrack;
    const liveTrack = raw && raw.readyState === "live" ? raw : null;
    return {
      desiredEnabled: this.desiredEnabled,
      isOn: this.desiredEnabled,
      pending: this.pendingCount > 0,
      deviceId: this.deviceId,
      mediaTrack: this.desiredEnabled ? liveTrack : null,
      localTrack: this.localTrack,
      interruption: this.interruptionCause,
      lostToDevice: this.lostToDevice,
    };
  }

  private emit(): void {
    const next = this.buildSnapshot();
    const prev = this.snapshot;
    if (
      next.desiredEnabled === prev.desiredEnabled &&
      next.isOn === prev.isOn &&
      next.pending === prev.pending &&
      next.deviceId === prev.deviceId &&
      next.mediaTrack === prev.mediaTrack &&
      next.localTrack === prev.localTrack &&
      next.interruption === prev.interruption &&
      next.lostToDevice === prev.lostToDevice
    ) {
      return;
    }
    this.snapshot = next;
    this.callbacks.onSnapshot?.();
  }
}
