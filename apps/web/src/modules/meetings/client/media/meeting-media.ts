import {
  ConnectionState,
  LocalAudioTrack,
  LocalVideoTrack,
  RoomEvent,
  Track,
  TrackEvent,
  type Room,
  type TrackPublishOptions,
} from "livekit-client";
import type { BackgroundProcessorWrapper } from "@livekit/track-processors";
import type { useToast } from "@orbmeet/ui/react";
import { getPlatformEnvironment, needsForegroundCameraReacquire } from "@/lib/browser-capabilities";
import { logError } from "@/lib/logger";
import { emitMeetingEntryDiagnostic } from "@/modules/meetings/client/entry/diagnostics";
import {
  applyDeviceChangeToStatus,
  classifyDeviceFailure,
  getDeviceNotice,
  willJoinSilent,
  type DeviceNotice,
  type MediaKindStatus,
} from "@/modules/meetings/client/pre-join-device-status";
import { canSelectAudioOutput } from "@/modules/meetings/client/speaker-test";
import { MeetingAudioSession } from "./audio-session";
import {
  BackgroundProcessorError,
  createBackgroundProcessor,
  describeProcessorError,
  destroyBackgroundProcessor,
  isBackgroundEffectActive,
  loadBackgroundPreference,
  saveBackgroundPreference,
  switchBackgroundProcessor,
  watchProcessorContextLoss,
  type BackgroundEffectSelection,
  type BackgroundMode,
} from "./background";
import {
  AUDIO_PUBLISH_OPTIONS,
  buildAudioCaptureOptions,
  buildInteractiveRoomOptions,
  buildVideoCaptureOptions,
  getCameraPublishOptions,
  videoCaptureOptionsToConstraints,
} from "./constraints";
import { buildDeviceNote, probeDevices, type ProbeKind } from "./device-probe";
import {
  DeviceInventory,
  getConcreteTrackDeviceId,
  isConcreteMediaDeviceId,
  stopTrack,
  withTimeout,
  type DeviceInventorySnapshot,
} from "./devices";

export type MediaToastAdd = ReturnType<typeof useToast>["add"];
export type MicrophoneInterruptionCause = "session" | "device";
export type MediaLifecycleMode = "prejoin" | "live" | "suspended";

const CAPTURE_TIMEOUT_MS = 10_000;
const MIC_PUBLISH_OPTIONS: TrackPublishOptions = { ...AUDIO_PUBLISH_OPTIONS, source: Track.Source.Microphone };
const NONE_BG: BackgroundEffectSelection = { mode: "none", imagePath: null };

interface AudioSessionLike extends EventTarget {
  state?: string;
}
interface SwitchRollback {
  prev: string | undefined;
  silent: boolean;
}

/** Single-flight coalesced reconciler: at most one pass runs, re-running while dirty. */
class Reconciler {
  private running = false;
  private dirty = false;
  private waiters: Array<() => void> = [];

  constructor(private readonly step: () => Promise<void>, private readonly onActive?: () => void) {}
  get active(): boolean { return this.running; }

  schedule(): Promise<void> {
    this.dirty = true;
    const p = new Promise<void>((r) => { this.waiters.push(r); });
    if (!this.running) void this.drain();
    return p;
  }

  private async drain(): Promise<void> {
    this.running = true;
    this.onActive?.();
    try {
      while (this.dirty) { this.dirty = false; await this.step(); }
    } finally {
      this.running = false;
      const done = this.waiters;
      this.waiters = [];
      this.onActive?.();
      for (const r of done) r();
    }
  }
}

/** Reads `getSourceTrackSettings()` so background processors don't hide hardware `facingMode`. */
export function shouldMirrorCameraTrack(track: LocalVideoTrack | null | undefined): boolean {
  if (!track) return true;
  const settings =
    typeof track.getSourceTrackSettings === "function"
      ? track.getSourceTrackSettings()
      : track.mediaStreamTrack?.getSettings?.();
  return settings?.facingMode !== "environment";
}

const sameBg = (a: BackgroundEffectSelection, b: BackgroundEffectSelection): boolean =>
  a.mode === b.mode && (a.mode !== "image" || a.imagePath === b.imagePath);

const getAudioSession = (): AudioSessionLike | null =>
  typeof navigator === "undefined" ? null : ((navigator as Navigator & { audioSession?: AudioSessionLike }).audioSession ?? null);

const errorDiag = (err: unknown) => (err instanceof Error ? { errorName: err.name, errorMessage: err.message } : {});

function setSpeechHint(track: MediaStreamTrack): void {
  if ("contentHint" in track) {
    try { track.contentHint = "speech"; } catch { /* best-effort */ }
  }
}

function isPublished(room: Room | null, track: LocalAudioTrack | LocalVideoTrack | null): boolean {
  if (!room || !track) return false;
  const source = track.kind === Track.Kind.Video ? Track.Source.Camera : Track.Source.Microphone;
  return room.localParticipant.getTrackPublication(source)?.track === track;
}

function unpublishQuietly(room: Room | null, track: LocalAudioTrack | LocalVideoTrack | null): Promise<void> {
  return room && track
    ? room.localParticipant.unpublishTrack(track, true).then(() => undefined).catch(() => undefined)
    : Promise.resolve();
}

function stopLocalTrack(track: LocalAudioTrack | LocalVideoTrack | null): void {
  if (!track) return;
  stopTrack(track.mediaStreamTrack);
  // `LocalTrack.stop()` stops the source `_mediaStreamTrack` and destroys any attached processor.
  try { track.stop(); } catch { /* already stopped */ }
}

function bindEmitter<E extends string>(
  emitter: { on: (e: E, fn: () => void) => unknown; off: (e: E, fn: () => void) => unknown },
  entries: Array<[E, () => void]>,
): () => void {
  for (const [ev, fn] of entries) emitter.on(ev, fn);
  return () => { for (const [ev, fn] of entries) emitter.off(ev, fn); };
}

function bindDomEvents(target: EventTarget, entries: Array<[string, () => void]>): () => void {
  for (const [ev, fn] of entries) target.addEventListener(ev, fn);
  return () => { for (const [ev, fn] of entries) target.removeEventListener(ev, fn); };
}

const CAMERA_ERROR_COPY: Record<"initial" | "toggle" | "restore", [string, string]> = {
  initial: ["Joined with camera off", "The selected camera could not start. Choose another camera, then turn video on."],
  toggle: ["Camera toggle failed", "Could not update your camera. Please try again."],
  restore: ["Camera stopped", "Your camera could not be reopened. Turn it on to try again."],
};

export interface MeetingMediaSnapshot {
  isLoadingDevices: boolean;
  cameraStatus: MediaKindStatus;
  microphoneStatus: MediaKindStatus;
  videoAvailable: boolean;
  audioAvailable: boolean;
  deviceNotice: DeviceNotice | null;
  deviceNote: string | null;
  joinsSilent: boolean;
  videoDevices: MediaDeviceInfo[];
  audioDevices: MediaDeviceInfo[];
  audioOutputDevices: MediaDeviceInfo[];
  selectedVideoDevice: string | undefined;
  selectedAudioDevice: string | undefined;
  selectedAudioOutputDevice: string | undefined;
  effectiveVideoDeviceId: string | undefined;
  effectiveAudioDeviceId: string | undefined;
  audioEnabled: boolean;
  isMicOn: boolean;
  isMicPending: boolean;
  micMediaTrack: MediaStreamTrack | null;
  micInterruption: MicrophoneInterruptionCause | null;
  videoEnabled: boolean;
  isCameraOn: boolean;
  localVideoTrack: LocalVideoTrack | null;
  isCameraMirrored: boolean;
  bgMode: BackgroundMode;
  bgImagePath: string | null;
  bgSupported: boolean;
  bgProcessing: boolean;
  bgError: string | null;
}

/**
 * Route-scoped owner of local meeting media across Pre-Join and Live rooms.
 * Drives mic, camera, and speaker via three desired-state reconcilers aligned
 * with `livekit-client` (`userProvidedTrack: false`, `stopLocalTrackOnUnpublish: true`,
 * `stopMicTrackOnMute: false`).
 */
export class MeetingMedia {
  readonly audioSession = new MeetingAudioSession();
  readonly inventory: DeviceInventory;

  private readonly listeners = new Set<() => void>();
  private readonly probes = new Map<ProbeKind, AbortController>();
  private readonly micReconciler: Reconciler;
  private readonly cameraReconciler: Reconciler;
  private readonly speakerReconciler: Reconciler;

  private mode: MediaLifecycleMode = "suspended";
  private toastHandler: MediaToastAdd | null = null;
  private code = "";
  private room: Room | null = null;
  private disposed = false;

  // Pre-join probe state
  private isLoadingDevices = true;
  private cameraStatus: MediaKindStatus = { state: "pending" };
  private microphoneStatus: MediaKindStatus = { state: "pending" };
  private deviceNote: string | null = null;
  private probedVideoDeviceId: string | undefined;
  private initialProbeStarted = false;

  // Desired state
  private audioDesired = true;
  private videoDesired = true;
  private audioDeviceId: string | undefined;
  private videoDeviceId: string | undefined;
  private audioOutputDeviceId: string | undefined;
  private bgPreference: BackgroundEffectSelection = { mode: "none", imagePath: loadBackgroundPreference().imagePath };

  // Mic runtime
  private micTrack: LocalAudioTrack | null = null;
  private inFlightMicTrack: LocalAudioTrack | null = null;
  private appliedAudioDeviceId: string | undefined;
  private micInterruption: MicrophoneInterruptionCause | null = null;
  private micFailureKind: "initial" | "enable" | "resume" = "enable";
  private micRollback: SwitchRollback | null = null;
  private micForceRestart = false;

  // Camera runtime
  private cameraTrack: LocalVideoTrack | null = null;
  private inFlightCameraTrack: LocalVideoTrack | null = null;
  private cameraProcessor: BackgroundProcessorWrapper | null = null;
  private appliedVideoDeviceId: string | undefined;
  private appliedBgEffect: BackgroundEffectSelection = NONE_BG;
  private bgSupported = true;
  private bgProcessing = false;
  private bgError: string | null = null;
  private cameraFailureKind: "initial" | "toggle" = "toggle";
  private cameraRollback: SwitchRollback | null = null;
  private cameraForceRestart = false;
  private cameraProcessorLost = false;

  // Speaker runtime
  private appliedSpeakerRoom: Room | null = null;
  private appliedSpeakerId: string | undefined;
  private speakerFromPreJoin = false;
  private speakerMinInventoryGen = 0;

  // Subscriptions
  private unsubInventory: (() => void) | null = null;
  private unbindRoom: (() => void) | null = null;
  private unbindMicTrack: (() => void) | null = null;
  private unbindMicRaw: (() => void) | null = null;
  private unbindCameraTrack: (() => void) | null = null;
  private unbindProcessorWatch: (() => void) | null = null;
  private unbindPlatform: (() => void) | null = null;

  private snapshot: MeetingMediaSnapshot;

  constructor(options: { code?: string; enumerateTimeoutMs?: number } = {}) {
    this.code = options.code ?? "";
    this.inventory = new DeviceInventory(options.enumerateTimeoutMs);
    this.micReconciler = new Reconciler(
      () => this.reconcileMic(),
      () => { if (!this.disposed) { this.updateMicInterruption(); this.notify(); } },
    );
    this.cameraReconciler = new Reconciler(() => this.reconcileCamera(), () => { if (!this.disposed) this.notify(); });
    this.speakerReconciler = new Reconciler(() => this.reconcileSpeaker());
    this.unsubInventory = this.inventory.subscribe((inv) => this.onInventoryChanged(inv));
    this.bindPlatformListeners();
    this.snapshot = this.buildSnapshot();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  getSnapshot = (): MeetingMediaSnapshot => this.snapshot;
  getMode(): MediaLifecycleMode { return this.mode; }
  setCode(code: string): void { this.code = code; }
  setToastHandler(addToast: MediaToastAdd | null): void { this.toastHandler = addToast; }
  buildRoomOptions() { return buildInteractiveRoomOptions(this.audioOutputDeviceId); }
  refreshDevices = (): Promise<void> => this.inventory.refresh().then(() => undefined);

  private isInactive(): boolean { return this.disposed || this.mode === "suspended"; }

  // ── Lifecycle ────────────────────────────────────────────────────────────

  prepareForJoin(): void {
    this.cancelProbes();
    if (this.initialProbeStarted) {
      if (this.cameraStatus.state !== "ready") void this.setCameraEnabled(false);
      if (this.microphoneStatus.state !== "ready") void this.setMicEnabled(false);
    }
    this.audioSession.prepareForJoin(buildInteractiveRoomOptions(this.audioOutputDeviceId));
  }

  attachRoom(room: Room): void {
    if (this.disposed || this.room === room) return;
    this.activate();
    this.cancelProbes();
    this.detachRoom(this.room);
    this.mode = "live";
    this.room = room;
    this.appliedSpeakerRoom = null;
    this.speakerFromPreJoin = Boolean(this.audioOutputDeviceId);
    this.micFailureKind = "initial";
    this.cameraFailureKind = "initial";
    this.inventory.startListening();
    this.bindRoomListeners(room);
    void this.micReconciler.schedule();
    void this.cameraReconciler.schedule();
    if (this.speakerFromPreJoin) void this.speakerReconciler.schedule();
    else void this.inventory.refresh();
    this.notify();
  }

  detachRoom(room: Room | null): void {
    if (!room || this.room !== room) return;
    this.unbindRoom?.();
    this.unbindRoom = null;
    this.room = null;
    this.appliedSpeakerRoom = null;
    this.appliedSpeakerId = undefined;
    this.resetLocalTracks();
    this.notify();
  }

  stopAllHardware(): void {
    this.mode = "suspended";
    this.cancelProbes();
    this.initialProbeStarted = false;
    this.inventory.stopListening();
    this.resetLocalTracks();
    this.audioSession.release();
    this.notify();
  }

  async disconnectAndStopAll(): Promise<void> {
    const activeRoom = this.room;
    this.stopAllHardware();
    this.detachRoom(activeRoom);
    if (activeRoom) await activeRoom.disconnect(true).catch(() => undefined);
  }

  activate(): void {
    if (this.disposed) return;
    this.unsubInventory ??= this.inventory.subscribe((inv) => this.onInventoryChanged(inv));
    if (!this.unbindPlatform) this.bindPlatformListeners();
  }

  deactivate(): void {
    this.stopAllHardware();
    this.detachRoom(this.room);
    this.unbindPlatform?.();
    this.unbindPlatform = null;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.deactivate();
    this.unsubInventory?.();
    this.unsubInventory = null;
    this.inventory.dispose();
    this.listeners.clear();
  }

  private resetLocalTracks(): void {
    this.micForceRestart = false;
    this.micRollback = null;
    this.cameraForceRestart = false;
    this.cameraRollback = null;
    this.cameraProcessorLost = false;
    this.stopMicTrackNow();
    this.stopCameraTrackNow();
    stopLocalTrack(this.inFlightMicTrack);
    stopLocalTrack(this.inFlightCameraTrack);
    this.inFlightMicTrack = null;
    this.inFlightCameraTrack = null;
    this.micInterruption = null;
    this.bgProcessing = false;
  }

  // ── Pre-join probing ─────────────────────────────────────────────────────

  startPreJoin(): void {
    if (this.disposed || this.mode === "live" || (this.mode === "prejoin" && this.initialProbeStarted)) return;
    this.activate();
    this.mode = "prejoin";
    this.initialProbeStarted = true;
    this.inventory.startListening();
    void this.probe("audio_video");
  }

  retryDevices = (): void => {
    if (this.disposed || this.mode !== "prejoin") return;
    const vDown = this.cameraStatus.state !== "ready";
    const aDown = this.microphoneStatus.state !== "ready";
    if (vDown || aDown) void this.probe(vDown && aDown ? "audio_video" : vDown ? "video" : "audio");
    else void this.inventory.refresh();
  };

  private cancelProbes(): void {
    for (const p of this.probes.values()) p.abort();
    this.probes.clear();
  }

  private async probe(kind: ProbeKind, answered = false): Promise<void> {
    if (this.disposed || this.mode !== "prejoin") return;
    if (kind === "audio_video") this.cancelProbes();
    else {
      if (this.isLoadingDevices && this.probes.has("audio_video")) return;
      this.probes.get("audio_video")?.abort();
      this.probes.get(kind)?.abort();
    }
    const abort = new AbortController();
    this.probes.set(kind, abort);
    const { signal } = abort;
    const video = kind !== "audio";
    const audio = kind !== "video";
    this.isLoadingDevices = video && audio;
    if (video) this.cameraStatus = { state: "pending" };
    if (audio) this.microphoneStatus = { state: "pending" };
    this.deviceNote = null;
    this.notify();

    try {
      const res = await probeDevices(kind, this.inventory, signal, () => {
        if (!answered && kind === "audio_video" && this.mode === "prejoin") void this.probe(kind, true);
      });
      if (signal.aborted || this.mode !== "prejoin") return;
      if (video) {
        this.cameraStatus = res.camera;
        this.probedVideoDeviceId = res.inventory?.videoInputs.some((d) => d.deviceId === res.videoId) ? res.videoId : undefined;
      }
      if (audio) this.microphoneStatus = res.microphone;
      this.deviceNote = buildDeviceNote(this.cameraStatus.state === "ready", this.microphoneStatus.state === "ready", res.inventory);
      if (video && res.camera.state === "ready" && this.videoDesired) { this.cameraFailureKind = "toggle"; void this.cameraReconciler.schedule(); }
      if (audio && res.microphone.state === "ready" && this.audioDesired) { this.micFailureKind = "enable"; void this.micReconciler.schedule(); }
    } catch (error) {
      if (signal.aborted || this.mode !== "prejoin") return;
      logError("[MeetingMedia] Device probe failed", error);
      emitMeetingEntryDiagnostic("device_probe_failed");
      if (video) this.cameraStatus = { state: "unavailable", reason: "unknown" };
      if (audio) this.microphoneStatus = { state: "unavailable", reason: "unknown" };
    } finally {
      if (!signal.aborted) { this.isLoadingDevices = false; this.notify(); }
    }
  }

  // ── Desired-state setters ────────────────────────────────────────────────

  toggleMic = (): Promise<void> => {
    if (this.isInactive()) return Promise.resolve();
    if (this.mode === "prejoin" && this.microphoneStatus.state !== "ready") {
      this.audioDesired = true;
      this.notify();
      void this.probe("audio");
      return Promise.resolve();
    }
    return this.setMicEnabled(!this.audioDesired);
  };

  setMicEnabled(enabled: boolean): Promise<void> {
    if (this.isInactive()) return Promise.resolve();
    this.audioDesired = enabled;
    if (enabled) {
      this.micFailureKind = "enable";
      if (this.inFlightMicTrack && !this.inFlightMicTrack.isMuted) this.inFlightMicTrack.mediaStreamTrack.enabled = true;
    } else {
      this.micInterruption = null;
      if (this.inFlightMicTrack) this.inFlightMicTrack.mediaStreamTrack.enabled = false;
    }
    this.notify();
    return this.micReconciler.schedule();
  }

  resumeMic = (): void => {
    if (this.disposed || !this.audioDesired || this.mode !== "live") return;
    this.micFailureKind = this.micTrack ? "resume" : "enable";
    this.micForceRestart = Boolean(this.micTrack);
    void this.micReconciler.schedule();
  };

  selectAudioDevice = (deviceId: string | undefined, options: { silent?: boolean } = {}): Promise<void> => {
    if (this.isInactive()) return Promise.resolve();
    const next = isConcreteMediaDeviceId(deviceId) ? deviceId : undefined;
    if (next === this.audioDeviceId && !this.micReconciler.active) return Promise.resolve();
    this.micRollback = { prev: this.micRollback ? this.micRollback.prev : this.audioDeviceId, silent: Boolean(options.silent) };
    this.audioDeviceId = next;
    this.notify();
    return this.micReconciler.schedule();
  };

  toggleCamera = (): Promise<void> => {
    if (this.isInactive()) return Promise.resolve();
    if (this.mode === "prejoin" && this.cameraStatus.state !== "ready") {
      this.videoDesired = true;
      this.notify();
      void this.probe("video");
      return Promise.resolve();
    }
    return this.setCameraEnabled(!this.videoDesired);
  };

  setCameraEnabled(enabled: boolean): Promise<void> {
    if (this.isInactive()) return Promise.resolve();
    this.videoDesired = enabled;
    if (enabled) this.cameraFailureKind = "toggle";
    else stopLocalTrack(this.inFlightCameraTrack);
    this.notify();
    return this.cameraReconciler.schedule();
  }

  selectVideoDevice = (deviceId: string | undefined, options: { silent?: boolean } = {}): Promise<void> => {
    if (this.isInactive()) return Promise.resolve();
    const next = isConcreteMediaDeviceId(deviceId) ? deviceId : undefined;
    if (next === this.videoDeviceId && !this.cameraReconciler.active) return Promise.resolve();
    this.cameraRollback = { prev: this.cameraRollback ? this.cameraRollback.prev : this.videoDeviceId, silent: Boolean(options.silent) };
    this.videoDeviceId = next;
    this.notify();
    return this.cameraReconciler.schedule();
  };

  setBackground = (mode: BackgroundMode, imagePath: string | null): Promise<void> => {
    if (this.disposed) return Promise.resolve();
    if (mode === "image" && !imagePath) {
      this.bgError = "Choose an image before enabling a virtual background.";
      this.notify();
      return Promise.resolve();
    }
    this.bgPreference = { mode, imagePath };
    this.bgError = null;
    saveBackgroundPreference(mode, imagePath);
    this.notify();
    if (this.mode === "suspended" || (!this.videoDesired && !this.cameraTrack)) return Promise.resolve();
    return this.cameraReconciler.schedule();
  };

  setBlur = (): void => { void this.setBackground("blur", this.bgPreference.imagePath); };
  setImage = (path: string): void => { void this.setBackground("image", path); };
  clearBackground = (): void => { void this.setBackground("none", null); };

  selectAudioOutputDevice = (deviceId: string | undefined): Promise<void> => {
    if (this.disposed) return Promise.resolve();
    this.audioOutputDeviceId = isConcreteMediaDeviceId(deviceId) ? deviceId : undefined;
    this.speakerFromPreJoin = false;
    this.speakerMinInventoryGen = this.inventory.getGeneration();
    this.notify();
    return this.room ? this.speakerReconciler.schedule() : Promise.resolve();
  };

  // ── Mic Reconciler ───────────────────────────────────────────────────────

  private async reconcileMic(): Promise<void> {
    if (this.isInactive()) { this.stopMicTrackNow(); return; }

    if (!this.audioDesired) {
      this.micForceRestart = false;
      this.micRollback = null;
      const track = this.micTrack;
      if (!this.room || !track) { this.stopMicTrackNow(); return; }
      if (!track.isMuted) {
        try { await track.mute(); }
        catch (err) {
          if (!this.disposed && !this.audioDesired && this.micTrack === track) {
            this.stopMicTrackNow();
            this.reportMicFailure("disable", err);
          }
          return;
        }
      }
      if (this.isInactive() || this.audioDesired || this.micTrack !== track) return;
      if (this.appliedAudioDeviceId !== this.audioDeviceId) {
        const target = this.audioDeviceId;
        await track.setDeviceId(target ? { exact: target } : { ideal: "default" }).catch(() => undefined);
        if (this.micTrack === track) this.appliedAudioDeviceId = target;
      }
      return;
    }

    const room = this.room;
    const targetId = this.audioDeviceId;
    const failureKind = this.micFailureKind;
    const rollback = this.micRollback;
    this.micRollback = null;
    const forceRestart = this.micForceRestart;
    this.micForceRestart = false;
    const stale = () => this.isInactive() || !this.audioDesired || this.audioDeviceId !== targetId || this.room !== room;

    try {
      const existing = this.micTrack;
      if (existing) {
        const raw = existing.mediaStreamTrack;
        const deviceMatches =
          this.appliedAudioDeviceId === targetId &&
          (!targetId || existing.isMuted || getConcreteTrackDeviceId(raw) === targetId);
        if (existing.isMuted) {
          if (!deviceMatches) {
            await existing.setDeviceId(targetId ? { exact: targetId } : { ideal: "default" });
            this.appliedAudioDeviceId = targetId;
          }
          await existing.unmute();
          if (this.micTrack === existing) this.afterMicRestart(existing);
          if (forceRestart && this.micTrack === existing && !existing.isMuted && this.audioDesired) {
            await existing.restartTrack(buildAudioCaptureOptions(targetId, Boolean(targetId)));
            this.afterMicRestart(existing);
          }
        } else if (forceRestart || !deviceMatches || raw.readyState !== "live") {
          await existing.restartTrack(buildAudioCaptureOptions(targetId, Boolean(targetId)));
          this.appliedAudioDeviceId = targetId;
          if (this.micTrack === existing) this.afterMicRestart(existing);
        }
        if (this.isInactive() || !this.audioDesired || this.room !== room || this.micTrack !== existing) return;
        if (!existing.isMuted && !existing.mediaStreamTrack.enabled) existing.mediaStreamTrack.enabled = true;
        if (room && !isPublished(room, existing)) await this.publishTracked("audio", room, existing, MIC_PUBLISH_OPTIONS);
        return;
      }

      const opts = buildAudioCaptureOptions(targetId, Boolean(targetId));
      const freshRaw = await this.acquireRawTrack({ audio: opts }, "audio", stale);
      if (!freshRaw) return;
      setSpeechHint(freshRaw);
      const track = new LocalAudioTrack(freshRaw, opts, false);
      track.source = Track.Source.Microphone;
      if (stale()) { stopLocalTrack(track); return; }
      if (room) {
        try { await this.publishTracked("audio", room, track, MIC_PUBLISH_OPTIONS); }
        catch (err) { stopLocalTrack(track); throw err; }
        if (this.isInactive() || !this.audioDesired || this.room !== room) {
          await unpublishQuietly(room, track);
          stopLocalTrack(track);
          return;
        }
        if (!track.isMuted && !track.mediaStreamTrack.enabled) track.mediaStreamTrack.enabled = true;
      }
      this.stopMicTrackNow();
      this.appliedAudioDeviceId = targetId;
      this.bindMicTrack(track);
    } catch (err) {
      if (stale()) return;
      if (rollback) {
        this.audioDeviceId = rollback.prev;
        const restored = await this.tryRestoreTrack(
          this.micTrack,
          () => this.micTrack!.restartTrack(buildAudioCaptureOptions(rollback.prev)),
          () => { this.appliedAudioDeviceId = rollback.prev; this.afterMicRestart(this.micTrack!); },
        );
        if (!restored) {
          this.audioDesired = false;
          await unpublishQuietly(this.room, this.micTrack);
          this.stopMicTrackNow();
        }
        if (!rollback.silent) this.reportMicFailure("switch", err, restored);
        return;
      }
      if (failureKind === "resume") {
        emitMeetingEntryDiagnostic("local_mic_resume_failed", { code: this.code, ...errorDiag(err) });
        return;
      }
      this.stopMicTrackNow();
      this.audioDesired = false;
      emitMeetingEntryDiagnostic(
        failureKind === "initial" ? "initial_microphone_publish_failed" : "local_mic_failure",
        { code: this.code, ...errorDiag(err) },
      );
      this.reportMicFailure(failureKind, err);
    }
  }

  // ── Camera Reconciler ────────────────────────────────────────────────────

  private async reconcileCamera(): Promise<void> {
    if (this.isInactive() || !this.videoDesired) {
      this.cameraForceRestart = false;
      this.cameraProcessorLost = false;
      this.cameraRollback = null;
      const oldTrack = this.cameraTrack;
      const room = this.room;
      this.unbindCamera();
      this.notify();
      if (oldTrack) { await unpublishQuietly(room, oldTrack); stopLocalTrack(oldTrack); }
      return;
    }

    const room = this.room;
    const targetId = this.videoDeviceId;
    const failureKind = this.cameraFailureKind;
    const rollback = this.cameraRollback;
    this.cameraRollback = null;
    const forceRestart = this.cameraForceRestart;
    this.cameraForceRestart = false;
    const existing = this.cameraTrack;

    if (existing && this.cameraProcessorLost) {
      // `LocalTrack.setProcessor()` calls `internalStopProcessor()`, which briefly swaps
      // the raw camera track onto the RTP sender. Unpublishing and recreating guarantees zero leak.
      this.cameraProcessorLost = false;
      this.unbindCamera();
      await unpublishQuietly(room, existing);
      stopLocalTrack(existing);
      if (this.isInactive() || !this.videoDesired || this.room !== room) return;
    } else if (existing && existing.mediaStreamTrack.readyState === "live") {
      if (forceRestart || this.appliedVideoDeviceId !== targetId) {
        try {
          await existing.restartTrack(buildVideoCaptureOptions(targetId, Boolean(targetId)));
          this.appliedVideoDeviceId = targetId;
          if (this.cameraTrack === existing) this.watchCameraProcessorContextLoss();
        } catch (err) {
          if (this.isInactive() || !this.videoDesired || this.videoDeviceId !== targetId) return;
          if (!rollback) { this.reportCameraFailure("restore", err); return; }
          this.videoDeviceId = rollback.prev;
          const restored = await this.tryRestoreTrack(
            existing,
            () => existing.restartTrack(buildVideoCaptureOptions(rollback.prev)),
            () => { this.appliedVideoDeviceId = rollback.prev; this.watchCameraProcessorContextLoss(); },
          );
          if (!restored) {
            this.videoDesired = false;
            this.unbindCamera();
            await unpublishQuietly(room, existing);
            stopLocalTrack(existing);
          }
          if (!rollback.silent) this.reportCameraFailure("switch", err, restored);
          return;
        }
        if (this.isInactive() || !this.videoDesired || this.cameraTrack !== existing) return;
      }
      if (!sameBg(this.appliedBgEffect, this.bgPreference) && !(await this.reconcileCameraBackground(existing))) return;
      if (this.isInactive() || !this.videoDesired || this.cameraTrack !== existing || !sameBg(this.appliedBgEffect, this.bgPreference) || this.cameraProcessorLost) return;
      if (room && this.room === room && !isPublished(room, existing)) {
        try { await this.publishTracked("video", room, existing, { ...getCameraPublishOptions(), source: Track.Source.Camera }); }
        catch (err) {
          if (!this.disposed && this.videoDesired && this.room === room) {
            this.videoDesired = false;
            this.stopCameraTrackNow();
            this.reportCameraFailure(failureKind, err);
          }
        }
      }
      return;
    }

    // Acquire fresh camera track, then apply latest requested background fail-closed before publishing.
    let candidate: LocalVideoTrack | null = null;
    let processor: BackgroundProcessorWrapper | null = null;
    const stale = () => this.isInactive() || !this.videoDesired || this.videoDeviceId !== targetId || this.room !== room;
    try {
      const constraints = videoCaptureOptionsToConstraints(buildVideoCaptureOptions(targetId, Boolean(targetId)));
      const raw = await this.acquireRawTrack({ video: constraints }, "video", stale);
      if (!raw) return;
      candidate = new LocalVideoTrack(raw, constraints, false);
      candidate.source = Track.Source.Camera;
      this.inFlightCameraTrack = candidate;

      const effect = this.bgPreference;
      if (isBackgroundEffectActive(effect)) {
        this.bgProcessing = true;
        this.notify();
        processor = await createBackgroundProcessor(effect, this.markBgUnsupported);
        if (stale() || !sameBg(this.bgPreference, effect) || candidate.mediaStreamTrack.readyState !== "live") {
          stopLocalTrack(candidate);
          await destroyBackgroundProcessor(processor);
          return;
        }
        try { await candidate.setProcessor(processor); }
        catch (err) { throw new BackgroundProcessorError(describeProcessorError(err), err); }
      }
      if (stale() || !sameBg(this.bgPreference, effect) || candidate.mediaStreamTrack.readyState !== "live") {
        stopLocalTrack(candidate);
        return;
      }
      if (room) {
        if (this.cameraTrack) await unpublishQuietly(room, this.cameraTrack);
        await this.publishTracked("video", room, candidate, { ...getCameraPublishOptions(), source: Track.Source.Camera });
        if (this.isInactive() || !this.videoDesired || this.room !== room || candidate.mediaStreamTrack.readyState !== "live") {
          await unpublishQuietly(room, candidate);
          stopLocalTrack(candidate);
          return;
        }
      }
      this.stopCameraTrackNow();
      this.appliedVideoDeviceId = targetId;
      this.appliedBgEffect = effect;
      this.cameraProcessor = processor;
      this.cameraProcessorLost = false;
      this.bgError = null;
      this.bindCameraTrack(candidate);
      candidate = null;
      processor = null;
    } catch (err) {
      if (candidate) stopLocalTrack(candidate);
      else await destroyBackgroundProcessor(processor);
      if (stale()) return;
      if (rollback) {
        this.videoDeviceId = rollback.prev;
        if (!rollback.silent) this.reportCameraFailure("switch", err, false);
      } else {
        if (err instanceof BackgroundProcessorError) this.bgError = describeProcessorError(err);
        this.reportCameraFailure(failureKind, err);
      }
      this.videoDesired = false;
      this.stopCameraTrackNow();
    } finally {
      this.inFlightCameraTrack = null;
      this.bgProcessing = false;
      if (!this.disposed) this.notify();
    }
  }

  private async reconcileCameraBackground(track: LocalVideoTrack): Promise<boolean> {
    const effect = this.bgPreference;
    this.bgProcessing = true;
    this.notify();
    let fresh: BackgroundProcessorWrapper | null = null;
    try {
      if (!isBackgroundEffectActive(effect)) {
        this.unbindProcessorWatch?.();
        this.unbindProcessorWatch = null;
        if (this.cameraProcessor || track.getProcessor()) await track.stopProcessor();
        this.cameraProcessor = null;
      } else if (this.cameraProcessor) {
        const fallback = isBackgroundEffectActive(this.appliedBgEffect) ? this.appliedBgEffect : null;
        await switchBackgroundProcessor(this.cameraProcessor, effect, fallback, this.markBgUnsupported);
      } else {
        fresh = await createBackgroundProcessor(effect, this.markBgUnsupported);
        if (this.isInactive() || !this.videoDesired || this.cameraTrack !== track || !sameBg(this.bgPreference, effect)) {
          await destroyBackgroundProcessor(fresh);
          return false;
        }
        await track.setProcessor(fresh);
        this.cameraProcessor = fresh;
        fresh = null;
        this.watchCameraProcessorContextLoss();
      }
      this.appliedBgEffect = effect;
      this.bgError = null;
      return true;
    } catch (err) {
      await destroyBackgroundProcessor(fresh);
      if (this.disposed || this.cameraTrack !== track || !sameBg(this.bgPreference, effect)) return false;
      this.bgPreference = this.appliedBgEffect;
      saveBackgroundPreference(this.appliedBgEffect.mode, this.appliedBgEffect.imagePath);
      this.bgError = describeProcessorError(err);
      this.reportCameraFailure("background", err);
      return false;
    } finally {
      this.bgProcessing = false;
      if (!this.disposed) this.notify();
    }
  }

  // ── Speaker Reconciler ───────────────────────────────────────────────────

  private async reconcileSpeaker(): Promise<void> {
    const room = this.room;
    if (this.disposed || !room) return;
    const target = this.audioOutputDeviceId;
    const fromPreJoin = this.speakerFromPreJoin;
    if (this.appliedSpeakerRoom === room && this.appliedSpeakerId === target) return;

    const fallbackToSystem = async () => {
      this.audioOutputDeviceId = undefined;
      await room.switchActiveDevice("audiooutput", "").catch(() => undefined);
      this.appliedSpeakerRoom = room;
      this.appliedSpeakerId = undefined;
      this.toastHandler?.({
        title: "Using system speaker",
        description: "The selected speaker is no longer available.",
        data: { variant: "info" },
      });
      this.notify();
    };

    if (fromPreJoin) {
      this.speakerFromPreJoin = false;
      if (!target || !canSelectAudioOutput()) { this.appliedSpeakerRoom = room; this.appliedSpeakerId = undefined; return; }
      const inv = await this.inventory.refresh();
      if (this.disposed || this.room !== room || this.audioOutputDeviceId !== target) return;
      if (inv && inv.audioOutputs.length > 0 && !inv.audioOutputs.some((d) => d.deviceId === target)) {
        await fallbackToSystem();
        return;
      }
    }

    const prev = this.appliedSpeakerRoom === room ? this.appliedSpeakerId : undefined;
    try {
      if (fromPreJoin && target) await room.switchActiveDevice("audiooutput", target, true);
      else await room.switchActiveDevice("audiooutput", target ?? "");
      this.appliedSpeakerRoom = room;
      this.appliedSpeakerId = target;
    } catch (err) {
      if (this.disposed || this.room !== room || this.audioOutputDeviceId !== target) return;
      logError("[MeetingMedia] Failed to switch speaker:", err);
      if (fromPreJoin) { await fallbackToSystem(); return; }
      this.audioOutputDeviceId = prev;
      this.toastError("Speaker switch failed", "Could not switch to the selected speaker. Please try again.");
      this.notify();
    }
  }

  // ── Inventory & Listeners ────────────────────────────────────────────────

  private onInventoryChanged(inv: DeviceInventorySnapshot): void {
    if (this.isInactive()) return;

    if (this.mode === "prejoin" && !this.isLoadingDevices) {
      const nextCam =
        this.cameraStatus.state === "ready" && this.snapshot.videoDevices.length === 0 && inv.videoInputs.length === 0
          ? this.cameraStatus
          : applyDeviceChangeToStatus(this.cameraStatus, inv.videoInputs.length > 0);
      const nextMic =
        this.microphoneStatus.state === "ready" && this.snapshot.audioDevices.length === 0 && inv.audioInputs.length === 0
          ? this.microphoneStatus
          : applyDeviceChangeToStatus(this.microphoneStatus, inv.audioInputs.length > 0);
      const camReady = this.cameraStatus.state !== "ready" && nextCam.state === "ready";
      const micReady = this.microphoneStatus.state !== "ready" && nextMic.state === "ready";
      this.cameraStatus = nextCam;
      this.microphoneStatus = nextMic;
      if (inv.videoInputs.length > 0 && inv.audioInputs.length > 0) this.deviceNote = null;
      if (camReady && this.videoDesired) { this.cameraFailureKind = "toggle"; void this.cameraReconciler.schedule(); }
      if (micReady && this.audioDesired) { this.micFailureKind = "enable"; void this.micReconciler.schedule(); }
    }

    if (this.audioDeviceId && (inv.audioInputs.length > 0 || !inv.hasUnexposedAudio) && !inv.audioInputs.some((d) => d.deviceId === this.audioDeviceId)) {
      void this.selectAudioDevice(undefined, { silent: true });
    }
    if (this.videoDeviceId && (inv.videoInputs.length > 0 || !inv.hasUnexposedVideo) && !inv.videoInputs.some((d) => d.deviceId === this.videoDeviceId)) {
      void this.selectVideoDevice(undefined, { silent: true });
    }
    if (
      this.audioOutputDeviceId &&
      canSelectAudioOutput() &&
      inv.generation > this.speakerMinInventoryGen &&
      !inv.audioOutputs.some((d) => d.deviceId === this.audioOutputDeviceId)
    ) {
      this.audioOutputDeviceId = undefined;
      this.speakerFromPreJoin = false;
      if (this.room) void this.speakerReconciler.schedule();
    }

    if (this.mode === "prejoin" && !this.audioDeviceId && this.micTrack && this.audioDesired) {
      const s = this.micTrack.mediaStreamTrack.getSettings?.();
      if (
        (inv.defaultAudioInputGroupId && s?.groupId && s.groupId !== inv.defaultAudioInputGroupId) ||
        (inv.defaultAudioInputDeviceId && s?.deviceId && s.deviceId !== inv.defaultAudioInputDeviceId)
      ) {
        this.micForceRestart = true;
        void this.micReconciler.schedule();
      }
    }
    this.notify();
  }

  private bindMicTrack(track: LocalAudioTrack): void {
    this.unbindMicTrack?.();
    this.micTrack = track;
    const sync = () => { if (this.micTrack === track) { this.updateMicInterruption(); this.notify(); } };
    this.unbindMicTrack = bindEmitter(track, [
      [TrackEvent.Muted, () => {
        if (this.micTrack !== track) return;
        if (this.room && this.audioDesired && !this.micReconciler.active) { this.audioDesired = false; this.micInterruption = null; }
        this.notify();
      }],
      [TrackEvent.Unmuted, sync],
      [TrackEvent.UpstreamPaused, sync],
      [TrackEvent.UpstreamResumed, sync],
      [TrackEvent.Restarted, () => { if (this.micTrack === track) { this.afterMicRestart(track); sync(); } }],
    ]);
    this.bindMicRawListeners(track.mediaStreamTrack);
    this.notify();
  }

  private afterMicRestart(track: LocalAudioTrack): void {
    setSpeechHint(track.mediaStreamTrack);
    this.bindMicRawListeners(track.mediaStreamTrack);
  }

  private bindMicRawListeners(raw: MediaStreamTrack): void {
    this.unbindMicRaw?.();
    const sync = () => { this.updateMicInterruption(); this.notify(); };
    this.unbindMicRaw = bindDomEvents(raw, [
      ["mute", sync],
      ["unmute", sync],
      ["ended", () => {
        if (this.mode === "prejoin" && this.audioDesired && this.micTrack?.mediaStreamTrack === raw) {
          this.stopMicTrackNow();
          this.micFailureKind = "enable";
          void this.micReconciler.schedule();
          return;
        }
        sync();
      }],
    ]);
  }

  private bindCameraTrack(track: LocalVideoTrack): void {
    this.unbindCameraTrack?.();
    this.cameraTrack = track;
    this.unbindCameraTrack = bindEmitter(track, [
      [TrackEvent.Restarted, () => { if (this.cameraTrack === track) { this.watchCameraProcessorContextLoss(); this.notify(); } }],
      [TrackEvent.Muted, () => {
        if (this.cameraTrack !== track) return;
        if (this.room && this.videoDesired) { this.videoDesired = false; void this.cameraReconciler.schedule(); }
        this.notify();
      }],
      [TrackEvent.Ended, () => {
        if (this.mode === "prejoin" && this.videoDesired && this.cameraTrack === track) {
          this.stopCameraTrackNow();
          this.cameraFailureKind = "toggle";
          void this.cameraReconciler.schedule();
        }
      }],
    ]);
    this.watchCameraProcessorContextLoss();
    this.notify();
  }

  private watchCameraProcessorContextLoss(): void {
    this.unbindProcessorWatch?.();
    this.unbindProcessorWatch = null;
    const track = this.cameraTrack;
    if (!track || !this.cameraProcessor) return;
    this.unbindProcessorWatch = watchProcessorContextLoss(this.cameraProcessor, () => {
      if (this.cameraTrack !== track || this.disposed) return;
      void track.pauseUpstream().catch(() => undefined);
      this.cameraProcessorLost = true;
      void this.cameraReconciler.schedule();
    });
  }

  private bindRoomListeners(room: Room): void {
    const sync = () => { this.updateMicInterruption(); this.notify(); };
    const onActiveDevice = (kind: MediaDeviceKind, deviceId: string) => {
      const id = isConcreteMediaDeviceId(deviceId) ? deviceId : undefined;
      const inv = this.inventory.getSnapshot();
      if (kind === "audioinput" && this.micTrack && !this.micReconciler.active) {
        this.appliedAudioDeviceId = id;
        if (this.audioDeviceId && !inv.audioInputs.some((d) => d.deviceId === this.audioDeviceId)) this.audioDeviceId = id;
      } else if (kind === "videoinput" && this.cameraTrack && !this.cameraReconciler.active) {
        this.appliedVideoDeviceId = id;
        if (this.videoDeviceId && !inv.videoInputs.some((d) => d.deviceId === this.videoDeviceId)) this.videoDeviceId = id;
      }
      sync();
    };
    const onError = (error: Error, kind?: MediaDeviceKind) => {
      emitMeetingEntryDiagnostic("media_devices_error", { code: this.code, kind: kind ?? "unknown", ...errorDiag(error) });
    };
    room.on(RoomEvent.ActiveDeviceChanged, onActiveDevice);
    room.on(RoomEvent.MediaDevicesError, onError);
    const unbindRest = bindEmitter(room, [
      [RoomEvent.LocalTrackPublished, sync],
      [RoomEvent.LocalTrackUnpublished, sync],
      [RoomEvent.Reconnected, sync],
      [RoomEvent.LocalAudioSilenceDetected, () => {
        if (this.audioDesired) emitMeetingEntryDiagnostic("local_audio_silence_detected", { code: this.code });
      }],
    ]);
    this.unbindRoom = () => {
      room.off(RoomEvent.ActiveDeviceChanged, onActiveDevice);
      room.off(RoomEvent.MediaDevicesError, onError);
      unbindRest();
    };
  }

  private bindPlatformListeners(): void {
    if (typeof document === "undefined") return;
    const cleanups: Array<() => void> = [];
    const audioSession = getAudioSession();
    if (audioSession) {
      cleanups.push(bindDomEvents(audioSession, [["statechange", () => {
        if (this.disposed) return;
        const wasInterrupted = this.micInterruption === "session";
        this.updateMicInterruption();
        if (wasInterrupted && audioSession.state !== "interrupted" && this.micInterruption) this.resumeMic();
        this.notify();
      }]]));
    }
    // LiveKit's `LocalTrack.handleAppVisibilityChanged` misses desktop-mode iPadOS (`Macintosh` UA).
    if (needsForegroundCameraReacquire(getPlatformEnvironment())) {
      cleanups.push(bindDomEvents(document, [["visibilitychange", () => {
        if (this.disposed || document.visibilityState !== "visible" || this.mode !== "live") return;
        if (this.audioDesired && this.micTrack && !this.micTrack.isMuted) {
          const raw = this.micTrack.mediaStreamTrack;
          if (raw.muted || raw.readyState === "ended" || this.micTrack.isUpstreamPaused) this.resumeMic();
        }
        if (this.videoDesired && this.cameraTrack && !this.cameraTrack.isMuted) {
          const raw = this.cameraTrack.mediaStreamTrack;
          if (raw.readyState === "ended" || raw.muted) { this.cameraForceRestart = true; void this.cameraReconciler.schedule(); }
        }
      }]]));
    }
    this.unbindPlatform = () => cleanups.forEach((fn) => fn());
  }

  private updateMicInterruption(): void {
    if (
      this.mode !== "live" || !this.audioDesired || this.room?.state !== ConnectionState.Connected ||
      this.micReconciler.active || !this.micTrack || this.micTrack.isMuted
    ) {
      this.micInterruption = null;
      return;
    }
    if (getAudioSession()?.state === "interrupted") { this.micInterruption = "session"; return; }
    const raw = this.micTrack.mediaStreamTrack;
    this.micInterruption = raw.readyState === "ended" || raw.muted || this.micTrack.isUpstreamPaused ? "device" : null;
  }

  // ── Internal helpers ─────────────────────────────────────────────────────

  private async publishTracked(
    kind: "audio" | "video",
    room: Room,
    track: LocalAudioTrack | LocalVideoTrack,
    opts: TrackPublishOptions,
  ): Promise<void> {
    if (kind === "audio") this.inFlightMicTrack = track as LocalAudioTrack;
    else this.inFlightCameraTrack = track as LocalVideoTrack;
    try {
      await room.localParticipant.publishTrack(track, opts);
    } finally {
      if (kind === "audio" && this.inFlightMicTrack === track) this.inFlightMicTrack = null;
      if (kind === "video" && this.inFlightCameraTrack === track) this.inFlightCameraTrack = null;
    }
  }

  private async tryRestoreTrack(track: LocalAudioTrack | LocalVideoTrack | null, restart: () => Promise<void>, after: () => void): Promise<boolean> {
    if (!track) return false;
    try { await restart(); after(); return track.mediaStreamTrack.readyState === "live"; }
    catch { return false; }
  }

  private async acquireRawTrack(
    input: { audio: MediaTrackConstraints } | { video: MediaTrackConstraints },
    kind: "audio" | "video",
    isStale: () => boolean,
  ): Promise<MediaStreamTrack | null> {
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
      throw new Error("Media capture is unavailable in this browser.");
    }
    const pending = navigator.mediaDevices.getUserMedia(input);
    let stream: MediaStream;
    try {
      stream = await withTimeout(pending, CAPTURE_TIMEOUT_MS, "Media capture timed out");
    } catch (err) {
      void pending.then((late) => late.getTracks().forEach(stopTrack), () => undefined);
      throw err;
    }
    const track = kind === "video" ? stream.getVideoTracks()[0] : stream.getAudioTracks()[0];
    const stale = this.isInactive() || isStale();
    for (const t of stream.getTracks()) if (stale || t !== track) stopTrack(t);
    if (stale) { if (track) stopTrack(track); return null; }
    if (!track) throw new Error("No track returned by the selected device");
    return track;
  }

  private stopMicTrackNow(): void {
    this.unbindMicRaw?.(); this.unbindMicRaw = null;
    this.unbindMicTrack?.(); this.unbindMicTrack = null;
    const track = this.micTrack;
    this.micTrack = null;
    this.appliedAudioDeviceId = undefined;
    stopLocalTrack(track);
  }

  private unbindCamera(): void {
    this.unbindProcessorWatch?.(); this.unbindProcessorWatch = null;
    this.unbindCameraTrack?.(); this.unbindCameraTrack = null;
    this.cameraTrack = null;
    this.cameraProcessor = null;
    this.appliedVideoDeviceId = undefined;
    this.appliedBgEffect = NONE_BG;
  }

  private stopCameraTrackNow(): void {
    const track = this.cameraTrack;
    const processor = this.cameraProcessor;
    this.unbindCamera();
    if (track) stopLocalTrack(track);
    else void destroyBackgroundProcessor(processor);
  }

  private markBgUnsupported = (): void => { this.bgSupported = false; this.notify(); };

  // ── Error reporting & Snapshot ───────────────────────────────────────────

  private reportMicFailure(failure: "initial" | "enable" | "disable" | "switch", error: unknown, restored = false): void {
    if (!this.room) {
      if (failure === "switch" && restored) return;
      this.microphoneStatus = { state: "unavailable", reason: classifyDeviceFailure({ error, enumeratedCount: this.inventory.getSnapshot().rawAudioCount }) };
      this.notify();
      return;
    }
    const msg = error instanceof Error ? error.message : "The microphone state could not be updated.";
    if (failure === "initial") this.toastError("Joined with microphone off", "The selected microphone could not start. Choose another microphone, then unmute.");
    else if (failure === "switch") this.toastError("Microphone switch failed", restored ? "Could not switch to the selected microphone, so you're still on the previous one." : "Could not switch to the selected microphone. Choose another one.");
    else this.toastError(failure === "enable" ? "Could not unmute" : "Could not mute", msg);
  }

  private reportCameraFailure(kind: "initial" | "toggle" | "switch" | "restore" | "background", error: unknown, restored = false): void {
    if (!this.room) {
      if ((kind === "switch" && restored) || error instanceof BackgroundProcessorError) return;
      this.cameraStatus = { state: "unavailable", reason: classifyDeviceFailure({ error, enumeratedCount: this.inventory.getSnapshot().rawVideoCount }) };
      this.notify();
      return;
    }
    if (error instanceof BackgroundProcessorError) {
      this.toastError(
        kind === "background" ? "Background effect failed" : kind === "initial" ? "Joined with camera off" : "Camera stayed off",
        kind === "background" ? error.message : `Your camera stayed off because the background effect could not start (${error.message}). Turn off background effects to use your camera.`,
      );
      return;
    }
    if (kind === "restore") emitMeetingEntryDiagnostic("local_camera_restart_failed", { reason: "foreground", errorName: error instanceof Error ? error.name : undefined });
    if (kind === "switch") this.toastError("Camera switch failed", restored ? "Could not switch to the selected camera, so you're still on the previous one." : "Could not switch to the selected camera, and the previous one stopped. Turn your camera on to try again.");
    else if (kind === "background") this.toastError("Background effect failed", error instanceof Error ? error.message : "Could not update background effect.");
    else this.toastError(...CAMERA_ERROR_COPY[kind]);
  }

  private toastError(title: string, description: string): void {
    this.toastHandler?.({ title, description, data: { variant: "error" } });
  }

  private buildSnapshot(): MeetingMediaSnapshot {
    const inv = this.inventory.getSnapshot();
    const videoAvailable = this.cameraStatus.state === "ready";
    const audioAvailable = this.microphoneStatus.state === "ready";
    const statuses = { camera: this.cameraStatus, microphone: this.microphoneStatus };
    const liveMicRaw = this.micTrack?.mediaStreamTrack.readyState === "live" ? this.micTrack.mediaStreamTrack : null;
    const camRaw = this.cameraTrack?.mediaStreamTrack ?? null;
    const activeCamId = this.cameraTrack
      ? getConcreteTrackDeviceId({ getSettings: () => this.cameraTrack!.getSourceTrackSettings?.() ?? camRaw!.getSettings() })
      : undefined;
    const hasVideo = (id: string | undefined): id is string => Boolean(id && inv.videoInputs.some((d) => d.deviceId === id));

    return {
      isLoadingDevices: this.isLoadingDevices,
      cameraStatus: this.cameraStatus,
      microphoneStatus: this.microphoneStatus,
      videoAvailable,
      audioAvailable,
      deviceNotice: getDeviceNotice(statuses),
      deviceNote: this.deviceNote,
      joinsSilent: willJoinSilent(statuses),
      videoDevices: inv.videoInputs,
      audioDevices: inv.audioInputs,
      audioOutputDevices: inv.audioOutputs,
      selectedVideoDevice: this.videoDeviceId,
      selectedAudioDevice: this.audioDeviceId,
      selectedAudioOutputDevice: this.audioOutputDeviceId,
      effectiveVideoDeviceId: [this.videoDeviceId, activeCamId, this.probedVideoDeviceId].find(hasVideo),
      effectiveAudioDeviceId: this.audioDeviceId && inv.audioInputs.some((d) => d.deviceId === this.audioDeviceId) ? this.audioDeviceId : undefined,
      audioEnabled: this.audioDesired && audioAvailable,
      isMicOn: this.audioDesired && (this.micReconciler.active || Boolean(liveMicRaw && this.micTrack && !this.micTrack.isMuted && (!this.room || isPublished(this.room, this.micTrack)))),
      isMicPending: this.micReconciler.active,
      micMediaTrack: this.audioDesired ? liveMicRaw : null,
      micInterruption: this.micInterruption,
      videoEnabled: this.videoDesired && videoAvailable,
      isCameraOn: this.videoDesired && camRaw?.readyState === "live",
      localVideoTrack: this.cameraTrack,
      isCameraMirrored: shouldMirrorCameraTrack(this.cameraTrack),
      bgMode: this.bgPreference.mode,
      bgImagePath: this.bgPreference.imagePath,
      bgSupported: this.bgSupported,
      bgProcessing: this.bgProcessing,
      bgError: this.bgError,
    };
  }

  private notify(): void {
    this.snapshot = this.buildSnapshot();
    for (const listener of this.listeners) listener();
  }
}
