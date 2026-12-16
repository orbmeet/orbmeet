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
import { CaptureQueue, published, stopTrack, unpublish, withTimeout, type CaptureOperation } from "./capture";
import { isPageVisible, whenPageVisible } from "@/modules/meetings/client/page-visibility";
import { AUDIO_PUBLISH_OPTIONS, buildAudioTrackConstraints } from "./constraints";
import { getConcreteTrackDeviceId, isConcreteMediaDeviceId } from "./devices";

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
const micOptions = { ...AUDIO_PUBLISH_OPTIONS, source: Track.Source.Microphone };

/**
 * Single owner of local microphone capture, mute/unmute, device switching,
 * hardware loss, interruption recovery, and LiveKit publication.
 *
 * Uses `userProvidedTrack: true` so LiveKit acts purely as WebRTC transport:
 * `mute()`/`unmute()` only flips `track.enabled` (0ms, zero `getUserMedia`,
 * zero `trackChangeLock`/`muteLock` deadlocks, zero Bluetooth HFP flaps).
 */
export class MicChannel {
  private readonly queue = new CaptureQueue();
  private desiredEnabled = true;
  private deviceId: string | undefined = undefined;
  private localTrack: LocalAudioTrack | null = null;
  private rawTrack: MediaStreamTrack | null = null;
  private room: Room | null = null;
  private lostToDevice = false;
  private lostDeviceId: string | undefined = undefined;
  private lastKnownDevices: readonly MediaDeviceInfo[] = [];
  private lastHasUnexposed = false;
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

  private run(
    work: (op: CaptureOperation, started?: Promise<MediaStreamTrack>) => Promise<void>,
    audio?: MediaTrackConstraints,
  ): Promise<void> {
    const pending = this.queue.run(work, audio && { input: { audio }, timeout: this.captureTimeoutMs });
    this.emit();
    return pending.finally(() => {
      if (this.disposed) return;
      this.emit();
      this.checkInterruption();
    });
  }

  setEnabled(enabled: boolean, options: { fromUserGesture?: boolean } = {}): Promise<void> {
    if (this.disposed) return Promise.resolve();
    this.cancelHiddenRetry?.();
    this.cancelHiddenRetry = null;
    this.lostToDevice = false;
    this.lostDeviceId = undefined;
    this.desiredEnabled = enabled;
    if (enabled) return this.enable("enable", options.fromUserGesture);

    this.queue.cancel();
    this.clearInterruption("muted", null);
    if (!this.room || !this.localTrack) {
      this.teardownOwnedTracks();
      this.emit();
      return Promise.resolve();
    }
    // In a call keep the device warm, but silence it before waiting for any SDK work.
    if (this.rawTrack) this.rawTrack.enabled = false;
    return this.run(async op => {
      if (!this.localTrack) return;
      try {
        await this.setMuted(this.localTrack, true);
      } catch (error) {
        if (op.signal.aborted) return;
        this.teardownOwnedTracks();
        this.callbacks.onFailure?.("disable", error);
      }
    });
  }

  toggle(): Promise<void> {
    return this.setEnabled(!this.desiredEnabled, { fromUserGesture: true });
  }

  setDesiredWithoutCapture(enabled: boolean): void {
    if (this.disposed) return;
    if (!enabled) {
      void this.setEnabled(false);
      return;
    }
    this.desiredEnabled = true;
    this.emit();
  }

  selectDevice(deviceId: string | undefined, options: { silent?: boolean } = {}): Promise<void> {
    if (this.disposed) return Promise.resolve();
    const next = isConcreteMediaDeviceId(deviceId) ? deviceId : undefined;
    if (next === this.deviceId && !this.queue.pending) return Promise.resolve();
    const previousDeviceId = this.deviceId;
    const needsInput =
      this.rawTrack?.readyState === "live"
      || (this.desiredEnabled && (Boolean(this.room) || this.queue.pending));
    const constraints = buildAudioTrackConstraints(next, Boolean(next));
    // Persist the user's device choice immediately so muting mid-switch
    // preserves it; roll back only on a real capture/publish failure.
    this.deviceId = next;
    this.emit();
    return this.run(async (op, started) => {
      try {
        if (started) await this.install(op, await started, constraints);
      } catch (error) {
        if (op.signal.aborted) return;
        if (this.deviceId === next) this.deviceId = previousDeviceId;
        const restored = this.rawTrack?.readyState === "live" && (!this.desiredEnabled || this.isPublishedAndUnmuted());
        if (!restored) {
          this.desiredEnabled = false;
          this.teardownOwnedTracks();
        }
        if (!options.silent) this.callbacks.onFailure?.("switch", error, { restored });
      }
    }, needsInput ? constraints : undefined);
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
    this.lastKnownDevices = audioInputs;
    this.lastHasUnexposed = hasUnexposedAudio;

    // If the user explicitly selected a device that disappeared, fall back to System default.
    const concreteOnly = audioInputs.length > 0 || !hasUnexposedAudio;
    if (
      this.deviceId &&
      concreteOnly &&
      !audioInputs.some((device) => device.deviceId === this.deviceId)
    ) {
      void this.selectDevice(undefined, { silent: true });
    }

    // If the mic went off only because its hardware disappeared and a usable mic
    // is now available, restore it. While `lostDeviceId` is still present in a
    // stale inventory snapshot (track.ended beat devicechange), wait until it
    // disappears before restoring or fall back only when another device exists.
    if (this.lostToDevice) {
      if (this.lostDeviceId && !audioInputs.some((device) => device.deviceId === this.lostDeviceId)) {
        this.lostDeviceId = undefined;
      }
      const usableInputs = this.lostDeviceId
        ? audioInputs.filter((device) => device.deviceId !== this.lostDeviceId)
        : audioInputs;
      if (usableInputs.length > 0) {
        this.lostToDevice = false;
        this.lostDeviceId = undefined;
        emitMeetingEntryDiagnostic("local_mic_device_restored", { code: this.callbacks.code?.() });
        this.callbacks.onDeviceRestored?.();
        void this.setEnabled(true);
      }
    }
  }

  resume(): Promise<void> {
    return this.reacquireActive("explicit");
  }

  attachRoom(room: Room): Promise<void> {
    if (this.disposed || this.room === room) return Promise.resolve();
    this.detachRoom(this.room);
    this.room = room;
    this.bindRoomListeners(room);
    return this.desiredEnabled ? this.enable("initial") : Promise.resolve();
  }

  private enable(kind: "initial" | "enable", gesture = false): Promise<void> {
    const hidden = !isPageVisible();
    const currentDeviceId = getConcreteTrackDeviceId(this.rawTrack);
    const matchesSelectedDevice =
      !this.deviceId || (currentDeviceId !== undefined && currentDeviceId === this.deviceId);
    const startNow = gesture && (this.rawTrack?.readyState !== "live" || !matchesSelectedDevice);
    return this.run(async (op, started) => {
      if (!this.desiredEnabled) return;
      try {
        const liveDeviceId = getConcreteTrackDeviceId(this.rawTrack);
        const liveMatchesSelection =
          !this.deviceId || (liveDeviceId !== undefined && liveDeviceId === this.deviceId);
        if (this.rawTrack?.readyState === "live" && this.localTrack && liveMatchesSelection) {
          await this.setMuted(this.localTrack, false);
          if (this.room && this.localTrack) await op.publish(this.room, this.localTrack, micOptions);
        } else {
          const audio = buildAudioTrackConstraints(this.deviceId, Boolean(this.deviceId));
          const raw = await (started ?? op.capture({ audio }, this.captureTimeoutMs));
          await this.install(op, raw, audio);
        }
      } catch (error) {
        if (op.signal.aborted) return;
        this.teardownOwnedTracks();
        const failure = error instanceof Error ? MediaDeviceFailure.getFailure(error) : undefined;
        const wasHidden = hidden || !isPageVisible();
        emitMeetingEntryDiagnostic(kind === "initial" ? "initial_microphone_publish_failed" : "local_mic_failure", {
          code: this.callbacks.code?.(),
          failure,
          errorName: error instanceof Error ? error.name : undefined,
          errorMessage: error instanceof Error ? error.message : undefined,
          pageVisible: !wasHidden,
        });
        if (kind === "initial" && wasHidden && failure === MediaDeviceFailure.PermissionDenied) {
          this.cancelHiddenRetry = whenPageVisible(() => {
            if (!this.room || !this.desiredEnabled || this.disposed) return;
            emitMeetingEntryDiagnostic("initial_microphone_retry", { code: this.callbacks.code?.() });
            void this.setEnabled(true);
          });
          return;
        }
        this.desiredEnabled = false;
        this.callbacks.onFailure?.(kind, error);
      }
    }, startNow ? buildAudioTrackConstraints(this.deviceId) : undefined);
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
    this.queue.cancel();
    this.emit();
  }

  /**
   * Synchronously stops hardware capture (mic indicator off in 0ms) without
   * waiting on any LiveKit lock or queued operation.
   */
  stopHardwareNow(): void {
    this.queue.cancel();
    this.cancelHiddenRetry?.();
    this.cancelHiddenRetry = null;
    this.teardownOwnedTracks();
    this.clearInterruption("muted", null);
    this.emit();
  }

  activate(): void {
    if (this.disposed || this.unbindGlobal) return;
    this.bindGlobalListeners();
  }

  deactivate(): void {
    this.stopHardwareNow();
    this.detachRoom(this.room);
    this.unbindGlobal?.();
    this.unbindGlobal = null;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.deactivate();
  }

  private async setMuted(track: LocalAudioTrack, muted: boolean): Promise<void> {
    this.expectedRoomMute = muted;
    try {
      if (muted) await track.mute();
      else await track.unmute();
    } finally {
      queueMicrotask(() => {
        if (this.expectedRoomMute === muted) this.expectedRoomMute = null;
      });
    }
  }

  private isPublishedAndUnmuted(): boolean {
    return Boolean(this.localTrack && !this.localTrack.isMuted && (!this.room || published(this.room, this.localTrack)));
  }

  private async install(op: CaptureOperation, raw: MediaStreamTrack, constraints: MediaTrackConstraints): Promise<void> {
    op.signal.throwIfAborted();
    applySpeechContentHint(raw);
    const muted = !this.desiredEnabled;
    raw.enabled = !muted;
    const oldRaw = this.rawTrack;
    const previous = this.localTrack;
    const room = this.room;
    if (previous && room && published(room, previous)) {
      try {
        await withTimeout(previous.replaceTrack(raw, true), REPLACE_TIMEOUT_MS, "Microphone swap timed out");
        op.signal.throwIfAborted();
        if (previous.isMuted !== muted) await this.setMuted(previous, muted);
        op.take(raw);
        this.bindRawTrack(raw);
        if (oldRaw && oldRaw !== raw) stopTrack(oldRaw);
        return;
      } catch (error) {
        // LiveKit can finish changing the sender after cancellation has
        // stopped its candidate. That wrapper can no longer be kept warm.
        if (this.localTrack === previous && previous.mediaStreamTrack !== oldRaw) {
          this.teardownOwnedTracks();
          await unpublish(room, previous).catch(() => undefined);
        }
        op.signal.throwIfAborted();
        logWarn("[Meeting] Microphone swap failed, republishing", error);
      }
    }

    const local = new LocalAudioTrack(raw, constraints, true);
    try {
      if (muted) {
        await this.setMuted(local, true);
        if (previous) await unpublish(room, previous);
      } else if (room) {
        await op.publish(room, local, micOptions, previous);
      }
      op.take(raw);
    } catch (error) {
      if (room) await unpublish(room, local).catch(() => undefined);
      local.stop();
      throw error;
    }
    this.unbindLocalTrack?.();
    this.localTrack = local;
    this.bindLocalTrack(local);
    this.bindRawTrack(raw);
    if (oldRaw && oldRaw !== raw) stopTrack(oldRaw);
    previous?.stop();
  }

  private reacquireActive(reason: "explicit" | "auto-session" | "system-default-changed" | "reconnected"): Promise<void> {
    if (this.disposed || !this.desiredEnabled) return Promise.resolve();
    const trigger = reason === "explicit" ? "explicit" : "auto";
    const audio = buildAudioTrackConstraints(this.deviceId);
    return this.run(async (op, started) => {
      if (reason === "auto-session") this.autoResuming = true;
      this.resumeAttempts += 1;
      try {
        const raw = await (started ?? op.capture({ audio }, this.captureTimeoutMs));
        await this.install(op, raw, audio);
        if (!op.signal.aborted) this.clearInterruption("restart", trigger);
      } catch (error) {
        if (op.signal.aborted) return;
        if (!this.isPublishedAndUnmuted()) {
          this.desiredEnabled = false;
          this.teardownOwnedTracks();
        }
        emitMeetingEntryDiagnostic("local_mic_resume_failed", {
          code: this.callbacks.code?.(),
          trigger,
          attempts: this.resumeAttempts,
          errorName: error instanceof Error ? error.name : undefined,
          errorMessage: error instanceof Error ? error.message : undefined,
        });
      } finally {
        if (reason === "auto-session") this.autoResuming = false;
      }
    }, reason === "explicit" ? audio : undefined);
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
        const endedDeviceId = getConcreteTrackDeviceId(track);
        this.lostToDevice = true;
        this.lostDeviceId = endedDeviceId;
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
        const hasConfirmedFallback =
          this.lastKnownDevices.length > 0
          && endedDeviceId !== undefined
          && !this.lastKnownDevices.some((device) => device.deviceId === endedDeviceId);
        if (hasConfirmedFallback) {
          // A fallback mic is already confirmed present (devicechange arrived
          // before track.ended and removed the dead device): reconcile now.
          this.reconcileInventory(this.lastKnownDevices, this.lastHasUnexposed);
          this.emit();
          return;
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
        this.queue.cancel();
        if (this.rawTrack) this.rawTrack.enabled = false;
        this.desiredEnabled = false;
        this.clearInterruption("muted", null);
        this.emit();
      }
    };

    const handleReconnected = () => {
      this.checkInterruption();
      if (!this.desiredEnabled || this.disposed) return;
      // LiveKit can reconnect successfully even if republishing the track failed.
      if (this.rawTrack?.readyState === "live" && this.localTrack) {
        if (!this.localTrack.isMuted && !published(room, this.localTrack)) void this.enable("enable");
        return;
      }
      this.cancelHiddenRetry?.();
      this.cancelHiddenRetry = whenPageVisible(() => {
        if (!this.disposed && this.room === room && this.desiredEnabled) {
          void this.reacquireActive("reconnected");
        }
      });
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
      this.queue.pending ||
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
      stopTrack(this.rawTrack);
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

  private buildSnapshot(): MicChannelSnapshot {
    const raw = this.rawTrack;
    const liveTrack = raw && raw.readyState === "live" ? raw : null;
    return {
      desiredEnabled: this.desiredEnabled,
      isOn: this.desiredEnabled && (this.queue.pending || (liveTrack !== null && this.isPublishedAndUnmuted())),
      pending: this.queue.pending,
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
