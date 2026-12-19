import {
  ConnectionState,
  LocalAudioTrack,
  LocalVideoTrack,
  RoomEvent,
  Track,
  TrackEvent,
  type Room,
} from "livekit-client";
import type { BackgroundProcessorWrapper } from "@livekit/track-processors";
import type { useToast } from "@orbmeet/ui/react";
import { getPlatformEnvironment, isAppleTouchDevice, needsForegroundCameraReacquire } from "@/lib/browser-capabilities";
import { logError } from "@/lib/logger";
import { emitMeetingEntryDiagnostic } from "@/modules/meetings/client/entry/diagnostics";
import { MediaOperationQueue } from "@/modules/meetings/client/media-operation-queue";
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
  type ActiveBackgroundEffect,
  type BackgroundEffectSelection,
  type BackgroundMode,
} from "./background";
import {
  AUDIO_PUBLISH_OPTIONS,
  buildAudioCaptureOptions,
  buildAudioTrackConstraints,
  buildCameraTrackConstraints,
  buildInteractiveRoomOptions,
  buildVideoCaptureOptions,
  getCameraPublishOptions,
} from "./constraints";
import { probeDevices, type ProbeKind } from "./device-probe";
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
const PROCESSOR_STOP_TIMEOUT_MS = 500;
const MIC_PUBLISH_OPTIONS = { ...AUDIO_PUBLISH_OPTIONS, source: Track.Source.Microphone };
const NONE_BG: BackgroundEffectSelection = { mode: "none", imagePath: null };

interface AudioSessionLike extends EventTarget {
  state?: string;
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
  typeof navigator === "undefined"
    ? null
    : ((navigator as Navigator & { audioSession?: AudioSessionLike }).audioSession ?? null);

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

function errorDiag(err: unknown): { errorName?: string; errorMessage?: string } {
  return err instanceof Error ? { errorName: err.name, errorMessage: err.message } : {};
}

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
 * Delegates track lifecycle to `livekit-client` (`userProvidedTrack: false`,
 * `stopLocalTrackOnUnpublish: true`, `stopMicTrackOnMute: false`).
 */
export class MeetingMedia {
  readonly audioSession = new MeetingAudioSession();
  readonly inventory: DeviceInventory;

  private readonly listeners = new Set<() => void>();
  private readonly micQueue = new MediaOperationQueue();
  private readonly cameraQueue = new MediaOperationQueue();
  private readonly speakerQueue = new MediaOperationQueue();
  private readonly probes = new Map<ProbeKind, AbortController>();

  private mode: MediaLifecycleMode = "suspended";
  private toastHandler: MediaToastAdd | null = null;
  private code = "";
  private room: Room | null = null;
  private disposed = false;

  private isLoadingDevices = true;
  private cameraStatus: MediaKindStatus = { state: "pending" };
  private microphoneStatus: MediaKindStatus = { state: "pending" };
  private deviceNote: string | null = null;
  private probedVideoDeviceId: string | undefined;
  private initialProbeStarted = false;

  private audioDesired = true;
  private videoDesired = true;
  private audioDeviceId: string | undefined;
  private videoDeviceId: string | undefined;
  private audioOutputDeviceId: string | undefined;

  private micTrack: LocalAudioTrack | null = null;
  private micPendingCount = 0;
  private micGen = 0;
  private micInterruption: MicrophoneInterruptionCause | null = null;

  private cameraTrack: LocalVideoTrack | null = null;
  private cameraProcessor: BackgroundProcessorWrapper | null = null;
  private appliedBgEffect: BackgroundEffectSelection = NONE_BG;
  private bgPreference: BackgroundEffectSelection = { mode: "none", imagePath: loadBackgroundPreference().imagePath };
  private bgSupported = true;
  private bgProcessing = false;
  private bgError: string | null = null;
  private cameraGen = 0;

  private speakerSeq = 0;
  private speakerMinInventoryGen = 0;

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
    this.inventory.startListening();
    this.bindRoomListeners(room);
    if (this.audioDesired) void this.enableMic("initial");
    else if (this.micTrack) this.stopMicTrackNow();
    if (this.videoDesired) void this.enableCamera("initial");
    else if (this.cameraTrack) this.stopCameraTrackNow();
    void this.applySpeakerToRoom(room);
    void this.inventory.refresh();
    this.notify();
  }

  detachRoom(room: Room | null): void {
    if (!room || this.room !== room) return;
    this.unbindRoom?.();
    this.unbindRoom = null;
    this.room = null;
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
    this.micGen += 1;
    this.cameraGen += 1;
    this.stopMicTrackNow();
    this.stopCameraTrackNow();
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
    const videoDown = this.cameraStatus.state !== "ready";
    const audioDown = this.microphoneStatus.state !== "ready";
    if (videoDown && audioDown) void this.probe("audio_video");
    else if (videoDown) void this.probe("video");
    else if (audioDown) void this.probe("audio");
    else void this.inventory.refresh();
  };

  private cancelProbes(): void {
    for (const probe of this.probes.values()) probe.abort();
    this.probes.clear();
  }

  private async probe(kind: ProbeKind, answered = false): Promise<void> {
    if (this.disposed || this.mode !== "prejoin") return;
    if (kind === "audio_video") {
      this.cancelProbes();
    } else {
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
      const result = await probeDevices(kind, this.inventory, signal, () => {
        if (!answered && kind === "audio_video" && this.mode === "prejoin") void this.probe(kind, true);
      });
      if (signal.aborted || this.mode !== "prejoin") return;
      if (video) {
        this.cameraStatus = result.camera;
        this.probedVideoDeviceId = result.inventory?.videoInputs.some((d) => d.deviceId === result.videoId)
          ? result.videoId
          : undefined;
      }
      if (audio) this.microphoneStatus = result.microphone;
      this.updateDeviceNote(this.cameraStatus.state === "ready", this.microphoneStatus.state === "ready", result.inventory);
      if (video && result.camera.state === "ready" && this.videoDesired) void this.enableCamera("toggle");
      if (audio && result.microphone.state === "ready" && this.audioDesired) void this.enableMic("enable");
    } catch (error) {
      if (signal.aborted || this.mode !== "prejoin") return;
      logError("[MeetingMedia] Device probe failed", error);
      emitMeetingEntryDiagnostic("device_probe_failed");
      if (video) this.cameraStatus = { state: "unavailable", reason: "unknown" };
      if (audio) this.microphoneStatus = { state: "unavailable", reason: "unknown" };
    } finally {
      if (!signal.aborted) {
        this.isLoadingDevices = false;
        this.notify();
      }
    }
  }

  private updateDeviceNote(videoReady: boolean, audioReady: boolean, inv: DeviceInventorySnapshot | null): void {
    if (!inv) {
      this.deviceNote = videoReady || audioReady
        ? "Device discovery is taking longer than expected. Your available camera and microphone will keep using the system defaults."
        : null;
      return;
    }
    const unlisted = [
      ...(videoReady && inv.videoInputs.length === 0 ? ["camera"] : []),
      ...(audioReady && inv.audioInputs.length === 0 ? ["microphone"] : []),
    ];
    this.deviceNote = unlisted.length === 2
      ? "Your camera and microphone are available, but this browser could not list them. The system defaults will be used."
      : unlisted.length === 1
        ? `Your ${unlisted[0]} is available, but this browser could not list it. The system default will be used.`
        : null;
  }

  // ── Microphone ───────────────────────────────────────────────────────────

  toggleMic = (): Promise<void> => {
    if (this.disposed || this.mode === "suspended") return Promise.resolve();
    if (this.mode === "prejoin" && this.microphoneStatus.state !== "ready") {
      this.audioDesired = true;
      this.notify();
      void this.probe("audio");
      return Promise.resolve();
    }
    return this.setMicEnabled(!this.audioDesired);
  };

  setMicEnabled(enabled: boolean): Promise<void> {
    if (this.disposed || this.mode === "suspended") return Promise.resolve();
    this.audioDesired = enabled;
    if (enabled) return this.enableMic("enable");

    this.micInterruption = null;
    if (!this.room || !this.micTrack) {
      this.micGen += 1;
      this.stopMicTrackNow();
      this.notify();
      return Promise.resolve();
    }
    this.micTrack.mediaStreamTrack.enabled = false;
    this.notify();
    const gen = ++this.micGen;
    return this.runMicOp(async () => {
      if (gen !== this.micGen || !this.micTrack || this.audioDesired) return;
      try {
        await this.micTrack.mute();
      } catch (err) {
        if (gen !== this.micGen) return;
        this.stopMicTrackNow();
        this.reportMicFailure("disable", err);
      }
    });
  }

  private enableMic(kind: "initial" | "enable"): Promise<void> {
    const gen = ++this.micGen;
    return this.runMicOp(async () => {
      if (this.disposed || this.mode === "suspended" || gen !== this.micGen || !this.audioDesired) return;
      const room = this.room;
      try {
        const existing = this.micTrack;
        const raw = existing?.mediaStreamTrack;
        if (existing && raw?.readyState === "live" && (!this.audioDeviceId || getConcreteTrackDeviceId(raw) === this.audioDeviceId)) {
          if (existing.isMuted) await existing.unmute();
          if (gen === this.micGen && this.audioDesired && room && !isPublished(room, existing)) {
            await room.localParticipant.publishTrack(existing, MIC_PUBLISH_OPTIONS);
          }
          return;
        }
        if (existing && room && isPublished(room, existing)) {
          await existing.restartTrack(buildAudioCaptureOptions(this.audioDeviceId, Boolean(this.audioDeviceId)));
          if (gen !== this.micGen || !this.audioDesired) return;
          if (existing.isMuted) await existing.unmute();
          this.afterMicRestart(existing);
          return;
        }
        const constraints = buildAudioTrackConstraints(this.audioDeviceId, Boolean(this.audioDeviceId));
        const freshRaw = await this.acquireRawTrack({ audio: constraints }, "audio", () => gen !== this.micGen);
        if (!freshRaw) return;
        setSpeechHint(freshRaw);
        const track = new LocalAudioTrack(freshRaw, constraints, false);
        track.source = Track.Source.Microphone;
        if (room) {
          try { await room.localParticipant.publishTrack(track, MIC_PUBLISH_OPTIONS); }
          catch (err) { track.stop(); throw err; }
        }
        if (gen !== this.micGen || !this.audioDesired || this.room !== room) {
          await unpublishQuietly(room, track);
          track.stop();
          return;
        }
        this.stopMicTrackNow();
        this.bindMicTrack(track);
      } catch (err) {
        if (gen !== this.micGen || this.disposed) return;
        this.stopMicTrackNow();
        this.audioDesired = false;
        emitMeetingEntryDiagnostic(
          kind === "initial" ? "initial_microphone_publish_failed" : "local_mic_failure",
          { code: this.code, ...errorDiag(err) },
        );
        this.reportMicFailure(kind, err);
      }
    });
  }

  resumeMic = (): void => {
    if (this.disposed || !this.audioDesired || this.mode !== "live") return;
    if (!this.micTrack) { void this.enableMic("enable"); return; }
    const gen = ++this.micGen;
    void this.runMicOp(async () => {
      if (gen !== this.micGen || !this.audioDesired || this.mode !== "live" || !this.micTrack) return;
      try {
        await this.micTrack.restartTrack(buildAudioCaptureOptions(this.audioDeviceId));
        if (gen !== this.micGen) return;
        this.afterMicRestart(this.micTrack);
        if (this.micTrack.isMuted) await this.micTrack.unmute();
        this.updateMicInterruption();
      } catch (err) {
        if (gen === this.micGen) emitMeetingEntryDiagnostic("local_mic_resume_failed", { code: this.code, ...errorDiag(err) });
      }
    });
  };

  selectAudioDevice = (deviceId: string | undefined, options: { silent?: boolean } = {}): Promise<void> => {
    if (this.disposed || this.mode === "suspended") return Promise.resolve();
    const next = isConcreteMediaDeviceId(deviceId) ? deviceId : undefined;
    if (next === this.audioDeviceId && this.micPendingCount === 0) return Promise.resolve();
    const prev = this.audioDeviceId;
    this.audioDeviceId = next;
    this.notify();

    const gen = ++this.micGen;
    return this.runMicOp(async () => {
      if (gen !== this.micGen || this.mode === "suspended" || !this.micTrack) return;
      if (!this.audioDesired) {
        await this.micTrack.setDeviceId(next ? { exact: next } : { ideal: "default" }).catch(() => undefined);
        return;
      }
      try {
        await this.micTrack.restartTrack(buildAudioCaptureOptions(next, Boolean(next)));
        if (gen === this.micGen) this.afterMicRestart(this.micTrack);
      } catch (err) {
        if (gen !== this.micGen || this.disposed) return;
        if (this.audioDeviceId === next) this.audioDeviceId = prev;
        const restored = await this.tryRestoreTrack(
          this.micTrack,
          () => this.micTrack!.restartTrack(buildAudioCaptureOptions(prev)),
          () => this.afterMicRestart(this.micTrack!),
        );
        if (!restored) {
          this.audioDesired = false;
          await unpublishQuietly(this.room, this.micTrack);
          this.stopMicTrackNow();
        }
        if (!options.silent) this.reportMicFailure("switch", err, restored);
      }
    });
  };

  // ── Camera & background ──────────────────────────────────────────────────

  toggleCamera = (): Promise<void> => {
    if (this.disposed || this.mode === "suspended") return Promise.resolve();
    if (this.mode === "prejoin" && this.cameraStatus.state !== "ready") {
      this.videoDesired = true;
      this.notify();
      void this.probe("video");
      return Promise.resolve();
    }
    return this.setCameraEnabled(!this.videoDesired);
  };

  setCameraEnabled(enabled: boolean): Promise<void> {
    if (this.disposed || this.mode === "suspended") return Promise.resolve();
    this.videoDesired = enabled;
    if (enabled) return this.enableCamera("toggle");
    this.cameraGen += 1;
    const oldTrack = this.cameraTrack;
    const room = this.room;
    this.stopCameraTrackNow();
    this.notify();
    return unpublishQuietly(room, oldTrack);
  }

  private enableCamera(kind: "initial" | "toggle"): Promise<void> {
    const gen = ++this.cameraGen;
    return this.cameraQueue.enqueue(async () => {
      if (this.disposed || this.mode === "suspended" || gen !== this.cameraGen || !this.videoDesired) return;
      const room = this.room;
      const effect = this.bgPreference;
      let processor: BackgroundProcessorWrapper | null = null;
      let candidate: LocalVideoTrack | null = null;
      try {
        if (this.cameraTrack?.mediaStreamTrack.readyState === "live" && sameBg(this.appliedBgEffect, effect)) {
          if (room && !isPublished(room, this.cameraTrack)) {
            await room.localParticipant.publishTrack(this.cameraTrack, { ...getCameraPublishOptions(), source: Track.Source.Camera });
          }
          return;
        }
        if (isBackgroundEffectActive(effect)) {
          this.bgProcessing = true;
          this.notify();
          processor = await createBackgroundProcessor(effect, this.markBgUnsupported);
          if (gen !== this.cameraGen || !this.videoDesired) { await destroyBackgroundProcessor(processor); return; }
        }
        const constraints = buildCameraTrackConstraints(this.videoDeviceId, Boolean(this.videoDeviceId));
        const raw = await this.acquireRawTrack({ video: constraints }, "video", () => gen !== this.cameraGen);
        if (!raw) { if (processor) await destroyBackgroundProcessor(processor); return; }
        candidate = new LocalVideoTrack(raw, constraints, false);
        candidate.source = Track.Source.Camera;
        if (processor) {
          try { await candidate.setProcessor(processor); }
          catch (err) { throw new BackgroundProcessorError(describeProcessorError(err), err); }
        }
        if (gen !== this.cameraGen || !this.videoDesired || this.room !== room) {
          await this.releaseCameraTrack(candidate, processor);
          return;
        }
        if (room) {
          await unpublishQuietly(room, this.cameraTrack);
          await room.localParticipant.publishTrack(candidate, { ...getCameraPublishOptions(), source: Track.Source.Camera });
          if (gen !== this.cameraGen || !this.videoDesired || this.room !== room) {
            await unpublishQuietly(room, candidate);
            await this.releaseCameraTrack(candidate, processor);
            return;
          }
        }
        this.stopCameraTrackNow();
        this.appliedBgEffect = effect;
        this.cameraProcessor = processor;
        this.bgError = null;
        this.bindCameraTrack(candidate);
        candidate = null;
        processor = null;
      } catch (err) {
        if (candidate) await this.releaseCameraTrack(candidate, processor);
        else if (processor) await destroyBackgroundProcessor(processor);
        if (gen !== this.cameraGen || this.disposed) return;
        this.videoDesired = false;
        if (err instanceof BackgroundProcessorError) this.bgError = describeProcessorError(err);
        this.stopCameraTrackNow();
        this.reportCameraFailure(kind, err);
      } finally {
        this.bgProcessing = false;
        if (!this.disposed) this.notify();
      }
    });
  }

  selectVideoDevice = (deviceId: string | undefined, options: { silent?: boolean } = {}): Promise<void> => {
    if (this.disposed || this.mode === "suspended") return Promise.resolve();
    const next = isConcreteMediaDeviceId(deviceId) ? deviceId : undefined;
    if (next === this.videoDeviceId) return Promise.resolve();
    const prev = this.videoDeviceId;
    this.videoDeviceId = next;
    this.notify();

    const gen = ++this.cameraGen;
    return this.cameraQueue.enqueue(async () => {
      if (gen !== this.cameraGen || this.mode === "suspended" || !this.videoDesired || !this.cameraTrack) return;
      try {
        await this.cameraTrack.restartTrack(buildVideoCaptureOptions(next, Boolean(next)));
        if (gen === this.cameraGen) this.watchCameraProcessorContextLoss();
      } catch (err) {
        if (gen !== this.cameraGen || this.disposed) return;
        if (this.videoDeviceId === next) this.videoDeviceId = prev;
        const restored = await this.tryRestoreTrack(
          this.cameraTrack,
          () => this.cameraTrack!.restartTrack(buildVideoCaptureOptions(prev)),
          () => this.watchCameraProcessorContextLoss(),
        );
        if (!restored) {
          this.videoDesired = false;
          await unpublishQuietly(this.room, this.cameraTrack);
          this.stopCameraTrackNow();
        }
        if (!options.silent) this.reportCameraFailure("switch", err, restored);
      } finally {
        if (!this.disposed) this.notify();
      }
    });
  };

  setBackground = (mode: BackgroundMode, imagePath: string | null): Promise<void> => {
    if (this.disposed) return Promise.resolve();
    if (mode === "image" && !imagePath) {
      this.bgError = "Choose an image before enabling a virtual background.";
      this.notify();
      return Promise.resolve();
    }
    const effect: BackgroundEffectSelection = { mode, imagePath };
    this.bgPreference = effect;
    this.bgError = null;
    saveBackgroundPreference(mode, imagePath);
    this.notify();

    if (!this.videoDesired || !this.cameraTrack) return Promise.resolve();
    const gen = ++this.cameraGen;
    return this.cameraQueue.enqueue(async () => {
      const track = this.cameraTrack;
      if (this.disposed || gen !== this.cameraGen || !track || !sameBg(this.bgPreference, effect) || sameBg(this.appliedBgEffect, effect)) return;
      this.bgProcessing = true;
      this.notify();
      try {
        if (!isBackgroundEffectActive(effect)) {
          this.unbindProcessorWatch?.();
          this.unbindProcessorWatch = null;
          if (this.cameraProcessor) await track.stopProcessor();
          this.cameraProcessor = null;
        } else if (this.cameraProcessor) {
          const fallback = isBackgroundEffectActive(this.appliedBgEffect) ? this.appliedBgEffect : null;
          await switchBackgroundProcessor(this.cameraProcessor, effect, fallback, this.markBgUnsupported);
        } else {
          await this.attachFreshProcessor(track, effect, gen);
        }
        this.appliedBgEffect = effect;
      } catch (err) {
        if (gen !== this.cameraGen || !sameBg(this.bgPreference, effect)) return;
        this.bgPreference = this.appliedBgEffect;
        saveBackgroundPreference(this.appliedBgEffect.mode, this.appliedBgEffect.imagePath);
        this.bgError = describeProcessorError(err);
        this.reportCameraFailure("background", err);
      } finally {
        this.bgProcessing = false;
        if (!this.disposed) this.notify();
      }
    });
  };

  setBlur = (): void => { void this.setBackground("blur", this.bgPreference.imagePath); };
  setImage = (path: string): void => { void this.setBackground("image", path); };
  clearBackground = (): void => { void this.setBackground("none", null); };

  private async attachFreshProcessor(track: LocalVideoTrack, effect: ActiveBackgroundEffect, gen: number): Promise<boolean> {
    const processor = await createBackgroundProcessor(effect, this.markBgUnsupported);
    if (gen !== this.cameraGen || this.cameraTrack !== track) {
      await destroyBackgroundProcessor(processor);
      return false;
    }
    try {
      if (track.getProcessor()) await track.stopProcessor().catch(() => undefined);
      await track.setProcessor(processor);
    } catch (err) {
      if (track.getProcessor() === processor) await track.stopProcessor().catch(() => undefined);
      else await destroyBackgroundProcessor(processor);
      throw err;
    }
    this.cameraProcessor = processor;
    this.watchCameraProcessorContextLoss();
    return true;
  }

  // ── Speaker (serialized) ─────────────────────────────────────────────────

  selectAudioOutputDevice = (deviceId: string | undefined): Promise<void> => {
    if (this.disposed) return Promise.resolve();
    const next = isConcreteMediaDeviceId(deviceId) ? deviceId : undefined;
    const prev = this.audioOutputDeviceId;
    const seq = ++this.speakerSeq;
    this.speakerMinInventoryGen = this.inventory.getGeneration();
    this.audioOutputDeviceId = next;
    this.notify();

    const room = this.room;
    if (!room) return Promise.resolve();
    return this.speakerQueue.enqueue(async () => {
      if (this.disposed || this.room !== room || seq !== this.speakerSeq) return;
      try {
        await room.switchActiveDevice("audiooutput", next ?? "");
      } catch (err) {
        if (this.disposed || seq !== this.speakerSeq) return;
        this.audioOutputDeviceId = prev;
        this.notify();
        logError("[MeetingMedia] Failed to switch speaker:", err);
        this.toastError("Speaker switch failed", "Could not switch to the selected speaker. Please try again.");
      }
    });
  };

  private async applySpeakerToRoom(room: Room): Promise<void> {
    const seq = this.speakerSeq;
    const selected = this.audioOutputDeviceId;
    if (!selected || !canSelectAudioOutput()) return;
    const inv = await this.inventory.refresh();
    if (this.disposed || this.room !== room || seq !== this.speakerSeq) return;

    await this.speakerQueue.enqueue(async () => {
      if (this.disposed || this.room !== room || seq !== this.speakerSeq) return;
      try {
        if (inv && inv.audioOutputs.length > 0 && !inv.audioOutputs.some((d) => d.deviceId === selected)) {
          throw new Error("The selected speaker is no longer connected.");
        }
        await room.switchActiveDevice("audiooutput", selected, true);
      } catch (err) {
        if (this.disposed || this.room !== room || seq !== this.speakerSeq) return;
        logError("[MeetingMedia] Failed to apply pre-join speaker:", err);
        this.audioOutputDeviceId = undefined;
        await room.switchActiveDevice("audiooutput", "").catch(() => undefined);
        this.toastHandler?.({
          title: "Using system speaker",
          description: "The selected speaker is no longer available.",
          data: { variant: "info" },
        });
        this.notify();
      }
    });
  }

  // ── Device inventory reconciliation ──────────────────────────────────────

  private onInventoryChanged(inv: DeviceInventorySnapshot): void {
    if (this.disposed || this.mode === "suspended") return;

    if (this.mode === "prejoin" && !this.isLoadingDevices) {
      const camUnlisted = this.cameraStatus.state === "ready" && this.snapshot.videoDevices.length === 0 && inv.videoInputs.length === 0;
      const micUnlisted = this.microphoneStatus.state === "ready" && this.snapshot.audioDevices.length === 0 && inv.audioInputs.length === 0;
      const nextCam = camUnlisted ? this.cameraStatus : applyDeviceChangeToStatus(this.cameraStatus, inv.videoInputs.length > 0);
      const nextMic = micUnlisted ? this.microphoneStatus : applyDeviceChangeToStatus(this.microphoneStatus, inv.audioInputs.length > 0);
      const camReadyNow = this.cameraStatus.state !== "ready" && nextCam.state === "ready";
      const micReadyNow = this.microphoneStatus.state !== "ready" && nextMic.state === "ready";
      this.cameraStatus = nextCam;
      this.microphoneStatus = nextMic;
      if (inv.videoInputs.length > 0 && inv.audioInputs.length > 0) this.deviceNote = null;
      if (camReadyNow && this.videoDesired) void this.enableCamera("toggle");
      if (micReadyNow && this.audioDesired) void this.enableMic("enable");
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
      const seq = ++this.speakerSeq;
      this.audioOutputDeviceId = undefined;
      const room = this.room;
      if (room) {
        void this.speakerQueue.enqueue(async () => {
          if (this.disposed || this.room !== room || seq !== this.speakerSeq) return;
          await room.switchActiveDevice("audiooutput", "").catch(() => undefined);
        });
      }
    }

    // Pre-join OS default-mic tracking (Chromium `"default"` groupId + Safari/Firefox `devices[0]`).
    if (this.mode === "prejoin" && !this.audioDeviceId && this.micTrack && this.audioDesired) {
      const settings = this.micTrack.mediaStreamTrack.getSettings?.();
      const changed =
        (Boolean(inv.defaultAudioInputGroupId) && Boolean(settings?.groupId) && settings?.groupId !== inv.defaultAudioInputGroupId) ||
        (Boolean(inv.defaultAudioInputDeviceId) && Boolean(settings?.deviceId) && settings?.deviceId !== inv.defaultAudioInputDeviceId);
      if (changed) {
        const track = this.micTrack;
        void this.runMicOp(async () => {
          if (this.mode !== "prejoin" || this.micTrack !== track || !this.audioDesired) return;
          await track.restartTrack(buildAudioCaptureOptions(undefined)).catch(() => undefined);
          this.afterMicRestart(track);
        });
      }
    }

    this.notify();
  }

  // ── Track, Room & Apple-touch visibility listeners ───────────────────────

  private bindMicTrack(track: LocalAudioTrack): void {
    this.unbindMicTrack?.();
    this.micTrack = track;
    const sync = () => { if (this.micTrack === track) { this.updateMicInterruption(); this.notify(); } };
    this.unbindMicTrack = bindEmitter(track, [
      [TrackEvent.Muted, () => {
        if (this.micTrack !== track) return;
        if (this.room && this.audioDesired && this.micPendingCount === 0) {
          this.audioDesired = false;
          this.micInterruption = null;
        }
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
          void this.enableMic("enable");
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
        if (this.room && this.videoDesired) { this.videoDesired = false; this.stopCameraTrackNow(); }
        this.notify();
      }],
      [TrackEvent.Ended, () => {
        if (this.mode === "prejoin" && this.videoDesired && this.cameraTrack === track) {
          this.stopCameraTrackNow();
          void this.enableCamera("toggle");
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
    const processor = this.cameraProcessor;
    if (!track || !processor) return;

    this.unbindProcessorWatch = watchProcessorContextLoss(processor, () => {
      if (this.cameraTrack !== track || this.disposed) return;
      void track.mute().catch(() => undefined);
      const gen = ++this.cameraGen;
      void this.cameraQueue.enqueue(async () => {
        if (this.disposed || gen !== this.cameraGen || !this.videoDesired || this.cameraTrack !== track) return;
        try {
          if (!isBackgroundEffectActive(this.bgPreference)) return;
          if (await this.attachFreshProcessor(track, this.bgPreference, gen) && track.isMuted) await track.unmute();
        } catch (err) {
          this.videoDesired = false;
          this.stopCameraTrackNow();
          this.reportCameraFailure("background", err);
        } finally {
          if (!this.disposed) this.notify();
        }
      });
    });
  }

  private bindRoomListeners(room: Room): void {
    const sync = () => { this.updateMicInterruption(); this.notify(); };
    const onMediaDevicesError = (error: Error, kind?: MediaDeviceKind) => {
      emitMeetingEntryDiagnostic("media_devices_error", { code: this.code, kind: kind ?? "unknown", ...errorDiag(error) });
    };
    room.on(RoomEvent.MediaDevicesError, onMediaDevicesError);
    const unbindRest = bindEmitter(room, [
      [RoomEvent.ActiveDeviceChanged, sync],
      [RoomEvent.LocalTrackPublished, sync],
      [RoomEvent.LocalTrackUnpublished, sync],
      [RoomEvent.Reconnected, sync],
      [RoomEvent.LocalAudioSilenceDetected, () => {
        if (this.audioDesired) emitMeetingEntryDiagnostic("local_audio_silence_detected", { code: this.code });
      }],
    ]);
    this.unbindRoom = () => { room.off(RoomEvent.MediaDevicesError, onMediaDevicesError); unbindRest(); };
  }

  private bindPlatformListeners(): void {
    if (typeof document === "undefined") return;
    const env = getPlatformEnvironment();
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

    if (isAppleTouchDevice(env)) {
      const needsIpadCam = needsForegroundCameraReacquire(env);
      cleanups.push(bindDomEvents(document, [["visibilitychange", () => {
        if (this.disposed || document.visibilityState !== "visible" || this.mode !== "live") return;
        if (this.audioDesired && this.micTrack && !this.micTrack.isMuted) {
          const raw = this.micTrack.mediaStreamTrack;
          if (raw.muted || raw.readyState === "ended" || this.micTrack.isUpstreamPaused) this.resumeMic();
        }
        if (needsIpadCam && this.videoDesired && this.cameraTrack && !this.cameraTrack.isMuted) {
          const raw = this.cameraTrack.mediaStreamTrack;
          if (raw.readyState === "ended" || raw.muted) {
            const track = this.cameraTrack;
            void this.cameraQueue.enqueue(async () => {
              if (this.disposed || this.cameraTrack !== track || !this.videoDesired) return;
              await track.restartTrack(buildVideoCaptureOptions(this.videoDeviceId)).catch((err) => this.reportCameraFailure("restore", err));
              this.watchCameraProcessorContextLoss();
              this.notify();
            });
          }
        }
      }]]));
    }

    this.unbindPlatform = () => cleanups.forEach((fn) => fn());
  }

  private updateMicInterruption(): void {
    if (
      this.mode !== "live" ||
      !this.audioDesired ||
      this.room?.state !== ConnectionState.Connected ||
      this.micPendingCount > 0 ||
      !this.micTrack ||
      this.micTrack.isMuted
    ) {
      this.micInterruption = null;
      return;
    }
    if (getAudioSession()?.state === "interrupted") {
      this.micInterruption = "session";
      return;
    }
    const raw = this.micTrack.mediaStreamTrack;
    this.micInterruption =
      raw.readyState === "ended" || raw.muted || this.micTrack.isUpstreamPaused ? "device" : null;
  }

  // ── Internal helpers & teardown ──────────────────────────────────────────

  private runMicOp(work: () => Promise<void>): Promise<void> {
    this.micPendingCount += 1;
    this.notify();
    return this.micQueue.enqueue(work).finally(() => {
      this.micPendingCount = Math.max(0, this.micPendingCount - 1);
      if (!this.disposed) { this.updateMicInterruption(); this.notify(); }
    });
  }

  private async tryRestoreTrack(
    track: LocalAudioTrack | LocalVideoTrack | null,
    restart: () => Promise<void>,
    after: () => void,
  ): Promise<boolean> {
    if (!track) return false;
    try {
      await restart();
      after();
      return track.mediaStreamTrack.readyState === "live";
    } catch {
      return false;
    }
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
    const stale = this.disposed || this.mode === "suspended" || isStale();
    for (const t of stream.getTracks()) if (stale || t !== track) stopTrack(t);
    if (stale) return null;
    if (!track) throw new Error("No track returned by the selected device");
    return track;
  }

  private stopMicTrackNow(): void {
    this.unbindMicRaw?.();
    this.unbindMicRaw = null;
    this.unbindMicTrack?.();
    this.unbindMicTrack = null;
    const track = this.micTrack;
    this.micTrack = null;
    if (track) {
      stopTrack(track.mediaStreamTrack);
      try { track.stop(); } catch { /* already stopped */ }
    }
  }

  private stopCameraTrackNow(): void {
    this.unbindProcessorWatch?.();
    this.unbindProcessorWatch = null;
    this.unbindCameraTrack?.();
    this.unbindCameraTrack = null;
    const track = this.cameraTrack;
    const processor = this.cameraProcessor;
    this.cameraTrack = null;
    this.cameraProcessor = null;
    this.appliedBgEffect = NONE_BG;
    if (track) void this.releaseCameraTrack(track, processor);
    else if (processor) void destroyBackgroundProcessor(processor);
  }

  private async releaseCameraTrack(track: LocalVideoTrack, processor: BackgroundProcessorWrapper | null): Promise<void> {
    stopTrack(track.mediaStreamTrack);
    try { track.stop(); } catch { /* already stopped */ }
    const teardown = track.getProcessor() ? track.stopProcessor() : destroyBackgroundProcessor(processor);
    await withTimeout(teardown, PROCESSOR_STOP_TIMEOUT_MS, "Processor stop timed out").catch(() => undefined);
  }

  private markBgUnsupported = (): void => {
    this.bgSupported = false;
    this.notify();
  };

  // ── Error reporting ──────────────────────────────────────────────────────

  private reportMicFailure(failure: "initial" | "enable" | "disable" | "switch", error: unknown, restored = false): void {
    if (!this.room) {
      if (failure === "switch" && restored) return;
      this.microphoneStatus = {
        state: "unavailable",
        reason: classifyDeviceFailure({ error, enumeratedCount: this.inventory.getSnapshot().rawAudioCount }),
      };
      this.notify();
      return;
    }
    const msg = error instanceof Error ? error.message : "The microphone state could not be updated.";
    const copy: Record<typeof failure, [string, string]> = {
      initial: ["Joined with microphone off", "The selected microphone could not start. Choose another microphone, then unmute."],
      enable: ["Could not unmute", msg],
      disable: ["Could not mute", msg],
      switch: [
        "Microphone switch failed",
        restored
          ? "Could not switch to the selected microphone, so you're still on the previous one."
          : "Could not switch to the selected microphone. Choose another one.",
      ],
    };
    this.toastError(...copy[failure]);
  }

  private reportCameraFailure(kind: "initial" | "toggle" | "switch" | "restore" | "background", error: unknown, restored = false): void {
    if (!this.room) {
      if ((kind === "switch" && restored) || error instanceof BackgroundProcessorError) return;
      this.cameraStatus = {
        state: "unavailable",
        reason: classifyDeviceFailure({ error, enumeratedCount: this.inventory.getSnapshot().rawVideoCount }),
      };
      this.notify();
      return;
    }
    if (error instanceof BackgroundProcessorError) {
      this.toastError(
        kind === "background" ? "Background effect failed" : kind === "initial" ? "Joined with camera off" : "Camera stayed off",
        kind === "background"
          ? error.message
          : `Your camera stayed off because the background effect could not start (${error.message}). Turn off background effects to use your camera.`,
      );
      return;
    }
    if (kind === "restore") {
      emitMeetingEntryDiagnostic("local_camera_restart_failed", { reason: "foreground", errorName: error instanceof Error ? error.name : undefined });
    }
    const copy: Record<typeof kind, [string, string]> = {
      initial: ["Joined with camera off", "The selected camera could not start. Choose another camera, then turn video on."],
      toggle: ["Camera toggle failed", "Could not update your camera. Please try again."],
      switch: [
        "Camera switch failed",
        restored
          ? "Could not switch to the selected camera, so you're still on the previous one."
          : "Could not switch to the selected camera, and the previous one stopped. Turn your camera on to try again.",
      ],
      restore: ["Camera stopped", "Your camera could not be reopened. Turn it on to try again."],
      background: ["Background effect failed", error instanceof Error ? error.message : "Could not update background effect."],
    };
    this.toastError(...copy[kind]);
  }

  private toastError(title: string, description: string): void {
    this.toastHandler?.({ title, description, data: { variant: "error" } });
  }

  // ── Snapshot ─────────────────────────────────────────────────────────────

  private buildSnapshot(): MeetingMediaSnapshot {
    const inv = this.inventory.getSnapshot();
    const videoAvailable = this.cameraStatus.state === "ready";
    const audioAvailable = this.microphoneStatus.state === "ready";
    const statuses = { camera: this.cameraStatus, microphone: this.microphoneStatus };

    const micRaw = this.micTrack?.mediaStreamTrack ?? null;
    const liveMicRaw = micRaw?.readyState === "live" ? micRaw : null;
    const isMicOn =
      this.audioDesired &&
      (this.micPendingCount > 0 || Boolean(liveMicRaw && this.micTrack && !this.micTrack.isMuted && (!this.room || isPublished(this.room, this.micTrack))));

    const camRaw = this.cameraTrack?.mediaStreamTrack ?? null;
    const activeCamId = this.cameraTrack
      ? getConcreteTrackDeviceId({ getSettings: () => this.cameraTrack!.getSourceTrackSettings?.() ?? camRaw!.getSettings() })
      : undefined;
    const hasVideo = (id: string | undefined): id is string => Boolean(id && inv.videoInputs.some((d) => d.deviceId === id));
    const effectiveVideoDeviceId = [this.videoDeviceId, activeCamId, this.probedVideoDeviceId].find(hasVideo);
    const effectiveAudioDeviceId =
      this.audioDeviceId && inv.audioInputs.some((d) => d.deviceId === this.audioDeviceId) ? this.audioDeviceId : undefined;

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
      effectiveVideoDeviceId,
      effectiveAudioDeviceId,
      audioEnabled: this.audioDesired && audioAvailable,
      isMicOn,
      isMicPending: this.micPendingCount > 0,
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
