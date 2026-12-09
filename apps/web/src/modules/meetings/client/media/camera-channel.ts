import {
  LocalVideoTrack,
  MediaDeviceFailure,
  RoomEvent,
  Track,
  type Room,
} from "livekit-client";
import type { BackgroundProcessorWrapper } from "@livekit/track-processors";
import { getPlatformEnvironment, needsForegroundCameraReacquire } from "@/lib/browser-capabilities";
import { logError, logInfo } from "@/lib/logger";
import { shouldRestartCameraAfterRotation } from "@/modules/meetings/client/camera-rotation-recovery";
import { emitMeetingEntryDiagnostic } from "@/modules/meetings/client/entry/diagnostics";
import { MediaOperationQueue } from "@/modules/meetings/client/media-operation-queue";
import { isPageVisible, whenPageVisible } from "@/modules/meetings/client/page-visibility";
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
  buildCameraTrackConstraints,
  getCameraPublishOptions,
  isWebKit,
} from "./constraints";
import { getConcreteTrackDeviceId, isConcreteMediaDeviceId } from "./devices";

const ROTATION_SETTLE_MS = 1_500;
const PROCESSOR_STOP_TIMEOUT_MS = 500;
const CAPTURE_TIMEOUT_MS = 10_000;

/**
 * Maps every `LocalVideoTrack` created by `CameraChannel` back to its raw
 * hardware `MediaStreamTrack` so `shouldMirrorCameraTrack` never relies on
 * LiveKit's private `_mediaStreamTrack` property.
 */
const rawTracksByLocalVideo = new WeakMap<LocalVideoTrack, MediaStreamTrack>();

function getRawVideoTrack(track: LocalVideoTrack): MediaStreamTrack {
  return rawTracksByLocalVideo.get(track) ?? track.mediaStreamTrack;
}

export function shouldMirrorCameraTrack(track: LocalVideoTrack | null | undefined): boolean {
  if (!track) return true;
  return getRawVideoTrack(track).getSettings?.()?.facingMode !== "environment";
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

export type CameraFailureKind =
  | "toggle"
  | "switch"
  | "initial"
  | "restore"
  | "background";

export interface CameraChannelSnapshot {
  desiredEnabled: boolean;
  isOn: boolean;
  pending: boolean;
  deviceId: string | undefined;
  activeDeviceId: string | undefined;
  localTrack: LocalVideoTrack | null;
  isMirrored: boolean;
  lostToDevice: boolean;
  bgMode: BackgroundMode;
  bgImagePath: string | null;
  bgSupported: boolean;
  bgProcessing: boolean;
  bgError: string | null;
}

export interface CameraChannelCallbacks {
  onSnapshot?: () => void;
  onFailure?: (
    kind: CameraFailureKind,
    error: unknown,
    context?: { restored?: boolean; reason?: "rotation" | "foreground" | "reconnect" },
  ) => void;
  onDeviceLost?: () => void;
  onDeviceRestored?: () => void;
}

/**
 * Single owner of local camera capture, fail-closed background effects,
 * device switching, WebKit rotation recovery, desktop-mode iPadOS foreground
 * reacquire, GPU context-loss rebuild, and LiveKit publication.
 *
 * Uses `userProvidedTrack: true` so LiveKit never calls `restartTrack()` or
 * `processor.restart()` behind our back (preventing silent background-image
 * reload failures and `muteLock` deadlocks).
 */
export class CameraChannel {
  private readonly queue = new MediaOperationQueue();
  private desiredEnabled = true;
  private deviceId: string | undefined = undefined;
  private activeDeviceId: string | undefined = undefined;
  private localTrack: LocalVideoTrack | null = null;
  private rawTrack: MediaStreamTrack | null = null;
  private processor: BackgroundProcessorWrapper | null = null;
  private room: Room | null = null;

  // Background effect state (starts off on every visit; image path remembered for the picker).
  private bgMode: BackgroundMode = "none";
  private bgImagePath: string | null = loadBackgroundPreference().imagePath;
  private appliedBg: BackgroundEffectSelection = { mode: "none", imagePath: null };
  private bgSupported = true;
  private bgProcessing = false;
  private bgError: string | null = null;

  private pendingCount = 0;
  private generation = 0;
  private lostToDevice = false;
  private disposed = false;

  private unbindRawTrack: (() => void) | null = null;
  private unbindContextLoss: (() => void) | null = null;
  private unbindRoom: (() => void) | null = null;
  private unbindPlatform: (() => void) | null = null;
  private cancelHiddenRetry: (() => void) | null = null;

  private snapshot: CameraChannelSnapshot;

  constructor(
    private readonly callbacks: CameraChannelCallbacks = {},
    private readonly captureTimeoutMs = CAPTURE_TIMEOUT_MS,
  ) {
    this.snapshot = this.buildSnapshot();
    this.bindPlatformListeners();
  }

  getSnapshot = (): CameraChannelSnapshot => this.snapshot;

  setEnabled(enabled: boolean): Promise<void> {
    if (this.disposed) return Promise.resolve();
    this.lostToDevice = false;
    this.cancelHiddenRetry?.();
    this.cancelHiddenRetry = null;

    const gen = ++this.generation;
    const prevDesired = this.desiredEnabled;
    this.desiredEnabled = enabled;
    this.emit();

    return this.runQueued(async () => {
      if (this.disposed || gen !== this.generation) return;

      if (!enabled) {
        await this.closeCamera();
        return;
      }

      try {
        await this.openCamera(gen);
      } catch (error) {
        if (this.disposed || gen !== this.generation) return;
        this.desiredEnabled = prevDesired && Boolean(this.localTrack);
        this.emit();
        this.callbacks.onFailure?.("toggle", error);
      }
    });
  }

  toggle(): Promise<void> {
    return this.setEnabled(!this.desiredEnabled);
  }

  /** Sets desired state without capturing yet (used while pre-join probe is pending). */
  setDesiredWithoutCapture(enabled: boolean): void {
    if (this.disposed || this.desiredEnabled === enabled) return;
    this.desiredEnabled = enabled;
    if (!enabled && !this.room) {
      this.generation += 1;
      void this.closeCamera();
    }
    this.emit();
  }

  selectDevice(deviceId: string | undefined, options: { silent?: boolean } = {}): Promise<void> {
    if (this.disposed) return Promise.resolve();
    const normalized = isConcreteMediaDeviceId(deviceId) ? deviceId : undefined;
    const previousDeviceId = this.deviceId;
    if (normalized === previousDeviceId) return Promise.resolve();

    const gen = ++this.generation;
    return this.runQueued(async () => {
      if (this.disposed || gen !== this.generation) return;

      if (!this.desiredEnabled || !this.localTrack) {
        this.deviceId = normalized;
        this.emit();
        return;
      }

      try {
        await this.rebuildCamera(gen, normalized, Boolean(normalized));
        this.deviceId = normalized;
        this.emit();
      } catch (error) {
        if (this.disposed || gen !== this.generation) return;
        this.deviceId = previousDeviceId;
        const stillLive = Boolean(this.rawTrack && this.rawTrack.readyState === "live" && this.localTrack);
        if (!stillLive) {
          this.desiredEnabled = false;
          await this.closeCamera();
        }
        this.emit();
        if (!options.silent) {
          this.callbacks.onFailure?.("switch", error, { restored: stillLive });
        }
      }
    });
  }

  setBackground(mode: BackgroundMode, imagePath: string | null): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (mode === "image" && !imagePath) {
      this.bgError = "Choose an image before enabling a virtual background.";
      this.emit();
      return Promise.resolve();
    }

    const gen = ++this.generation;
    this.bgMode = mode;
    this.bgImagePath = imagePath;
    this.bgError = null;
    saveBackgroundPreference(mode, imagePath);

    // Camera is off: record preference immediately and supersede any in-flight effect work.
    if (!this.desiredEnabled || !this.localTrack || !this.rawTrack || this.rawTrack.readyState !== "live") {
      this.bgProcessing = false;
      this.appliedBg = { mode: "none", imagePath: null };
      this.emit();
      return Promise.resolve();
    }

    this.bgProcessing = true;
    this.emit();

    return this.runQueued(async () => {
      if (this.disposed || gen !== this.generation) return;
      const track = this.localTrack;
      const raw = this.rawTrack;
      if (!track || !raw || raw.readyState !== "live") {
        this.bgProcessing = false;
        this.appliedBg = { mode: "none", imagePath: null };
        this.emit();
        return;
      }

      try {
        await this.applyBackgroundToLiveTrack(gen, track, { mode, imagePath });
        if (this.disposed || gen !== this.generation) return;
        this.appliedBg = { mode, imagePath };
        this.bgError = null;
      } catch (error) {
        if (this.disposed || gen !== this.generation) return;
        logError("[CameraChannel] Failed to apply background effect:", error);
        const fallback = this.appliedBg;
        this.bgMode = fallback.mode;
        this.bgImagePath = fallback.imagePath;
        this.bgError = describeProcessorError(error);
        saveBackgroundPreference(fallback.mode, fallback.imagePath);
        this.callbacks.onFailure?.("background", error);
      } finally {
        if (!this.disposed && gen === this.generation) {
          this.bgProcessing = false;
          this.emit();
        }
      }
    });
  }

  reconcileInventory(
    videoInputs: readonly MediaDeviceInfo[],
    hasUnexposedVideo: boolean,
  ): void {
    if (this.disposed) return;

    const concreteOnly = videoInputs.length > 0 || !hasUnexposedVideo;
    if (
      this.deviceId &&
      concreteOnly &&
      !videoInputs.some((device) => device.deviceId === this.deviceId)
    ) {
      void this.selectDevice(undefined, { silent: true });
    }

    if (this.lostToDevice && videoInputs.length > 0) {
      this.lostToDevice = false;
      void this.restoreAfterDeviceLoss();
    }
  }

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
        await this.openCamera(gen);
      } catch (error) {
        if (this.disposed || this.room !== room || gen !== this.generation) return;
        const wasHidden = hiddenAtStart || !isPageVisible();
        const isHiddenRefusal =
          !(error instanceof BackgroundProcessorError) &&
          error instanceof Error &&
          MediaDeviceFailure.getFailure(error) === MediaDeviceFailure.PermissionDenied &&
          wasHidden;

        if (isHiddenRefusal) {
          this.cancelHiddenRetry?.();
          this.cancelHiddenRetry = whenPageVisible(() => {
            this.cancelHiddenRetry = null;
            if (this.disposed || this.room !== room || !this.desiredEnabled) return;
            emitMeetingEntryDiagnostic("initial_camera_retry");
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

  detachRoom(room: Room | null): void {
    if (!room || this.room !== room) return;
    this.cancelHiddenRetry?.();
    this.cancelHiddenRetry = null;
    this.unbindRoom?.();
    this.unbindRoom = null;
    this.room = null;
    this.emit();
  }

  /** Synchronously kills raw camera capture (LED off in 0ms) and tears down processor with 500ms cap. */
  stopHardwareNow(): void {
    this.generation += 1;
    this.cancelHiddenRetry?.();
    this.cancelHiddenRetry = null;
    this.unbindRawTrack?.();
    this.unbindRawTrack = null;
    this.unbindContextLoss?.();
    this.unbindContextLoss = null;

    const raw = this.rawTrack;
    const local = this.localTrack;
    const processor = this.processor;
    this.rawTrack = null;
    this.localTrack = null;
    this.processor = null;
    this.activeDeviceId = undefined;
    this.appliedBg = { mode: "none", imagePath: null };
    this.bgProcessing = false;

    if (raw) {
      try {
        raw.stop();
      } catch {
        // Ignore already-stopped track errors.
      }
    }
    if (local) {
      void this.stopTrackAndProcessor(local, processor);
    } else if (processor) {
      void destroyBackgroundProcessor(processor);
    }
    this.emit();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.queue.dispose();
    this.stopHardwareNow();
    this.detachRoom(this.room);
    this.unbindPlatform?.();
    this.unbindPlatform = null;
  }

  // ── Core fail-closed camera pipeline ─────────────────────────────────────

  private async openCamera(gen: number): Promise<void> {
    const desiredEffect: BackgroundEffectSelection = {
      mode: this.bgMode,
      imagePath: this.bgImagePath,
    };

    // Reuse an already-live pre-join or failover track if its processor already matches!
    if (
      this.localTrack &&
      this.rawTrack &&
      this.rawTrack.readyState === "live" &&
      this.appliedMatches(desiredEffect)
    ) {
      if (this.room && !this.isPublishedInRoom(this.room, this.localTrack)) {
        await this.publishToRoom(this.room, this.localTrack);
      }
      this.emit();
      return;
    }

    // Fail closed: prepare processor BEFORE opening hardware or publishing frames.
    const activeEffect = isBackgroundEffectActive(desiredEffect) ? desiredEffect : null;
    let processor: BackgroundProcessorWrapper | null = null;
    if (activeEffect) {
      this.bgProcessing = true;
      this.emit();
      try {
        processor = await createBackgroundProcessor(activeEffect, this.markUnsupported);
      } catch (err) {
        this.bgProcessing = false;
        this.bgError = describeProcessorError(err);
        this.emit();
        throw err;
      }
      if (this.disposed || gen !== this.generation || !this.desiredEnabled) {
        await destroyBackgroundProcessor(processor);
        this.bgProcessing = false;
        this.emit();
        return;
      }
    }

    let nextRaw: MediaStreamTrack;
    try {
      nextRaw = await this.acquireRawCamera(this.deviceId, false);
    } catch (err) {
      if (processor) await destroyBackgroundProcessor(processor);
      this.bgProcessing = false;
      this.emit();
      throw err;
    }

    if (this.disposed || gen !== this.generation || !this.desiredEnabled) {
      this.stopMediaTrack(nextRaw);
      if (processor) await destroyBackgroundProcessor(processor);
      this.bgProcessing = false;
      this.emit();
      return;
    }

    const nextLocal = new LocalVideoTrack(
      nextRaw,
      buildCameraTrackConstraints(this.deviceId, false),
      true,
    );
    rawTracksByLocalVideo.set(nextLocal, nextRaw);

    if (processor) {
      try {
        await nextLocal.setProcessor(processor);
      } catch (err) {
        this.stopMediaTrack(nextRaw);
        await this.stopTrackAndProcessor(nextLocal, processor);
        this.bgProcessing = false;
        const wrapped =
          err instanceof BackgroundProcessorError
            ? err
            : new BackgroundProcessorError(describeProcessorError(err), err);
        this.bgError = wrapped.message;
        this.emit();
        throw wrapped;
      }
      if (this.disposed || gen !== this.generation || !this.desiredEnabled) {
        this.stopMediaTrack(nextRaw);
        await this.stopTrackAndProcessor(nextLocal, processor);
        this.bgProcessing = false;
        this.emit();
        return;
      }
    }

    await this.commitNewCameraTrack(nextLocal, nextRaw, processor, desiredEffect);
    this.bgProcessing = false;
    this.bgError = null;
    this.emit();
  }

  /**
   * Acquires a replacement raw camera track and (if background effects are
   * active) a freshly initialized, image-preloaded processor BEFORE swapping
   * in the room — eliminating both `BackgroundTransformer.destroy()` image
   * loss on restart and raw-frame flashes.
   */
  private async rebuildCamera(
    gen: number,
    targetDeviceId: string | undefined,
    exact: boolean,
  ): Promise<void> {
    const desiredEffect: BackgroundEffectSelection = {
      mode: this.bgMode,
      imagePath: this.bgImagePath,
    };
    const activeEffect = isBackgroundEffectActive(desiredEffect) ? desiredEffect : null;

    // Fast path when no background effect is active and we have a published track:
    // acquire new raw track first, swap via replaceTrack(newRaw, true), stop old raw track.
    if (!activeEffect && this.localTrack) {
      const nextRaw = await this.acquireRawCamera(targetDeviceId, exact);
      if (this.disposed || gen !== this.generation || !this.desiredEnabled) {
        this.stopMediaTrack(nextRaw);
        return;
      }
      const oldRaw = this.rawTrack;
      if (this.room && this.isPublishedInRoom(this.room, this.localTrack)) {
        await this.localTrack.replaceTrack(nextRaw, true);
        rawTracksByLocalVideo.set(this.localTrack, nextRaw);
        this.bindRawTrack(nextRaw);
        this.activeDeviceId = getConcreteTrackDeviceId(nextRaw) ?? targetDeviceId;
        if (oldRaw && oldRaw !== nextRaw) this.stopMediaTrack(oldRaw);
        this.emit();
        return;
      }
      const nextLocal = new LocalVideoTrack(
        nextRaw,
        buildCameraTrackConstraints(targetDeviceId, exact),
        true,
      );
      rawTracksByLocalVideo.set(nextLocal, nextRaw);
      await this.commitNewCameraTrack(nextLocal, nextRaw, null, desiredEffect);
      return;
    }

    // Background effect active: prepare fresh verified processor + new raw track atomically.
    let processor: BackgroundProcessorWrapper | null = null;
    if (activeEffect) {
      processor = await createBackgroundProcessor(activeEffect, this.markUnsupported);
      if (this.disposed || gen !== this.generation || !this.desiredEnabled) {
        await destroyBackgroundProcessor(processor);
        return;
      }
    }

    let nextRaw: MediaStreamTrack;
    try {
      nextRaw = await this.acquireRawCamera(targetDeviceId, exact);
    } catch (err) {
      if (processor) await destroyBackgroundProcessor(processor);
      throw err;
    }
    if (this.disposed || gen !== this.generation || !this.desiredEnabled) {
      this.stopMediaTrack(nextRaw);
      if (processor) await destroyBackgroundProcessor(processor);
      return;
    }

    const nextLocal = new LocalVideoTrack(
      nextRaw,
      buildCameraTrackConstraints(targetDeviceId, exact),
      true,
    );
    rawTracksByLocalVideo.set(nextLocal, nextRaw);

    if (processor) {
      try {
        await nextLocal.setProcessor(processor);
      } catch (err) {
        this.stopMediaTrack(nextRaw);
        await this.stopTrackAndProcessor(nextLocal, processor);
        throw err instanceof BackgroundProcessorError
          ? err
          : new BackgroundProcessorError(describeProcessorError(err), err);
      }
    }

    await this.commitNewCameraTrack(nextLocal, nextRaw, processor, desiredEffect);
  }

  private async applyBackgroundToLiveTrack(
    gen: number,
    track: LocalVideoTrack,
    nextEffect: BackgroundEffectSelection,
  ): Promise<void> {
    if (!isBackgroundEffectActive(nextEffect)) {
      this.unbindContextLoss?.();
      this.unbindContextLoss = null;
      const oldProcessor = this.processor;
      this.processor = null;
      if (track.getProcessor()) {
        await track.stopProcessor();
      } else if (oldProcessor) {
        await destroyBackgroundProcessor(oldProcessor);
      }
      return;
    }

    // In-place switch when the live track already owns a healthy processor.
    if (this.processor && track.getProcessor() === this.processor) {
      const fallback = isBackgroundEffectActive(this.appliedBg) ? this.appliedBg : null;
      await switchBackgroundProcessor(this.processor, nextEffect, fallback, this.markUnsupported);
      return;
    }

    // Transition from raw ("none") -> processed: create verified processor, attach directly.
    const processor = await createBackgroundProcessor(nextEffect, this.markUnsupported);
    if (this.disposed || gen !== this.generation || this.localTrack !== track) {
      await destroyBackgroundProcessor(processor);
      return;
    }
    try {
      await track.setProcessor(processor);
    } catch (err) {
      if (track.getProcessor() === processor) {
        await track.stopProcessor().catch(() => undefined);
      } else {
        await destroyBackgroundProcessor(processor);
      }
      throw err instanceof BackgroundProcessorError
        ? err
        : new BackgroundProcessorError(describeProcessorError(err), err);
    }
    if (this.disposed || gen !== this.generation || this.localTrack !== track) {
      await track.stopProcessor().catch(() => undefined);
      return;
    }
    this.processor = processor;
    this.bindContextLossWatcher(track, processor);
  }

  private async commitNewCameraTrack(
    nextLocal: LocalVideoTrack,
    nextRaw: MediaStreamTrack,
    nextProcessor: BackgroundProcessorWrapper | null,
    effect: BackgroundEffectSelection,
  ): Promise<void> {
    const oldLocal = this.localTrack;
    const oldRaw = this.rawTrack;
    const oldProcessor = this.processor;

    this.unbindRawTrack?.();
    this.unbindRawTrack = null;
    this.unbindContextLoss?.();
    this.unbindContextLoss = null;

    const room = this.room;
    if (room) {
      if (oldLocal && this.isPublishedInRoom(room, oldLocal)) {
        await room.localParticipant.unpublishTrack(oldLocal, false).catch(() => undefined);
      }
      await this.publishToRoom(room, nextLocal);
    }

    this.localTrack = nextLocal;
    this.processor = nextProcessor;
    this.appliedBg = isBackgroundEffectActive(effect) ? effect : { mode: "none", imagePath: null };
    this.activeDeviceId = getConcreteTrackDeviceId(nextRaw) ?? this.deviceId;
    this.bindRawTrack(nextRaw);
    if (nextProcessor) this.bindContextLossWatcher(nextLocal, nextProcessor);

    // Tear down superseded track/processor after the new track is live.
    if (oldRaw && oldRaw !== nextRaw) this.stopMediaTrack(oldRaw);
    if (oldLocal && oldLocal !== nextLocal) {
      await this.stopTrackAndProcessor(oldLocal, oldProcessor);
    } else if (oldProcessor && oldProcessor !== nextProcessor) {
      await destroyBackgroundProcessor(oldProcessor);
    }
  }

  private async closeCamera(): Promise<void> {
    this.unbindRawTrack?.();
    this.unbindRawTrack = null;
    this.unbindContextLoss?.();
    this.unbindContextLoss = null;

    const oldLocal = this.localTrack;
    const oldRaw = this.rawTrack;
    const oldProcessor = this.processor;

    this.localTrack = null;
    this.rawTrack = null;
    this.processor = null;
    this.activeDeviceId = undefined;
    this.appliedBg = { mode: "none", imagePath: null };
    this.bgProcessing = false;

    // Stop hardware immediately so the camera LED goes off before async unpublish/teardown.
    if (oldRaw) this.stopMediaTrack(oldRaw);
    if (this.room && oldLocal && this.isPublishedInRoom(this.room, oldLocal)) {
      await this.room.localParticipant.unpublishTrack(oldLocal, false).catch(() => undefined);
    }
    if (oldLocal) {
      await this.stopTrackAndProcessor(oldLocal, oldProcessor);
    } else if (oldProcessor) {
      await destroyBackgroundProcessor(oldProcessor);
    }
    this.emit();
  }

  private async acquireRawCamera(
    deviceId: string | undefined,
    exact: boolean,
  ): Promise<MediaStreamTrack> {
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
      throw new Error("Camera capture is unavailable in this browser.");
    }
    const stream = await withTimeout(
      navigator.mediaDevices.getUserMedia({
        video: buildCameraTrackConstraints(deviceId, exact),
        audio: false,
      }),
      this.captureTimeoutMs,
      "Camera capture timed out",
    );
    const primary = stream.getVideoTracks()[0];
    for (const track of stream.getTracks()) {
      if (track !== primary) this.stopMediaTrack(track);
    }
    if (!primary) {
      throw new Error("Camera stream returned no video track.");
    }
    return primary;
  }

  private async publishToRoom(room: Room, track: LocalVideoTrack): Promise<void> {
    const existingPub = room.localParticipant.getTrackPublication(Track.Source.Camera);
    if (existingPub?.track && existingPub.track !== track) {
      await room.localParticipant.unpublishTrack(existingPub.track, false).catch(() => undefined);
    }
    await room.localParticipant.publishTrack(track, {
      ...getCameraPublishOptions(),
      source: Track.Source.Camera,
    });
  }

  private isPublishedInRoom(room: Room, track: LocalVideoTrack): boolean {
    return room.localParticipant.getTrackPublication(Track.Source.Camera)?.track === track;
  }

  private appliedMatches(desired: BackgroundEffectSelection): boolean {
    const desiredActive = isBackgroundEffectActive(desired);
    const appliedActive = isBackgroundEffectActive(this.appliedBg);
    if (!desiredActive && !appliedActive) return !this.processor;
    if (!desiredActive || !appliedActive || !this.processor) return false;
    return (
      this.appliedBg.mode === desired.mode &&
      (desired.mode === "blur" || this.appliedBg.imagePath === desired.imagePath)
    );
  }

  // ── Recovery & Listeners ─────────────────────────────────────────────────

  private bindRawTrack(track: MediaStreamTrack): void {
    this.unbindRawTrack?.();
    this.rawTrack = track;

    const handleEnded = () => {
      if (this.disposed || this.rawTrack !== track) return;
      if (!this.room) {
        // Pre-join hardware unplug: try reopening if still desired.
        this.rawTrack = null;
        this.localTrack = null;
        this.processor = null;
        this.appliedBg = { mode: "none", imagePath: null };
        this.emit();
        if (this.desiredEnabled) void this.setEnabled(true);
        return;
      }
      if (this.desiredEnabled && !this.lostToDevice) {
        this.lostToDevice = true;
        emitMeetingEntryDiagnostic("local_camera_device_lost");
        this.callbacks.onDeviceLost?.();
        void this.runQueued(() => this.closeCamera());
      }
    };

    track.addEventListener("ended", handleEnded);
    this.unbindRawTrack = () => {
      track.removeEventListener("ended", handleEnded);
    };
  }

  private bindContextLossWatcher(
    track: LocalVideoTrack,
    processor: BackgroundProcessorWrapper,
  ): void {
    this.unbindContextLoss?.();
    this.unbindContextLoss = watchProcessorContextLoss(processor, () => {
      void this.handleGpuContextLost(track, processor);
    });
  }

  private handleGpuContextLost(
    track: LocalVideoTrack,
    deadProcessor: BackgroundProcessorWrapper,
  ): Promise<void> {
    if (this.disposed || this.processor !== deadProcessor) return Promise.resolve();
    logInfo("[CameraChannel] GPU context lost, pausing camera and rebuilding effect");

    // 0ms privacy pause before async rebuild.
    if (!track.isMuted) void track.mute().catch(() => undefined);
    this.unbindContextLoss?.();
    this.unbindContextLoss = null;

    const gen = ++this.generation;
    this.bgProcessing = true;
    this.emit();

    return this.runQueued(async () => {
      if (this.disposed || gen !== this.generation || !this.desiredEnabled) {
        await destroyBackgroundProcessor(deadProcessor);
        return;
      }
      try {
        await this.rebuildCamera(gen, this.deviceId, false);
        this.bgError = null;
      } catch (error) {
        if (this.disposed || gen !== this.generation) return;
        logError("[CameraChannel] Failed to rebuild effect after GPU context loss:", error);
        // Keep user's selected bgMode intact while turning camera off so next toggle stays fail-closed.
        this.desiredEnabled = false;
        this.bgError = describeProcessorError(error);
        await this.closeCamera();
        this.callbacks.onFailure?.("background", error);
      } finally {
        if (!this.disposed && gen === this.generation) {
          this.bgProcessing = false;
          this.emit();
        }
      }
    });
  }

  private async restoreAfterDeviceLoss(): Promise<void> {
    const gen = ++this.generation;
    await this.runQueued(async () => {
      if (this.disposed || gen !== this.generation || !this.desiredEnabled) return;
      try {
        await this.openCamera(gen);
        emitMeetingEntryDiagnostic("local_camera_device_restored");
        this.callbacks.onDeviceRestored?.();
      } catch (error) {
        if (this.disposed || gen !== this.generation) return;
        this.desiredEnabled = false;
        this.emit();
        this.callbacks.onFailure?.("restore", error, { reason: "reconnect" });
      }
    });
  }

  private recoverActiveCamera(reason: "rotation" | "foreground" | "reconnect"): void {
    if (this.disposed || !this.desiredEnabled) return;
    const gen = ++this.generation;
    void this.runQueued(async () => {
      if (this.disposed || gen !== this.generation || !this.desiredEnabled) return;
      try {
        await this.rebuildCamera(gen, this.deviceId, false);
        this.lostToDevice = false;
        if (reason === "reconnect") {
          emitMeetingEntryDiagnostic("local_camera_device_restored");
        }
      } catch (error) {
        if (this.disposed || gen !== this.generation) return;
        this.desiredEnabled = false;
        await this.closeCamera();
        this.callbacks.onFailure?.("restore", error, { reason });
      }
    });
  }

  private bindRoomListeners(room: Room): void {
    const handleReconnected = () => {
      if (!this.desiredEnabled || this.disposed) return;
      const needsReopen =
        !this.localTrack ||
        !this.rawTrack ||
        this.rawTrack.readyState !== "live" ||
        !this.isPublishedInRoom(room, this.localTrack);
      if (!needsReopen) return;
      whenPageVisible(() => {
        if (!this.disposed && this.room === room && this.desiredEnabled) {
          this.recoverActiveCamera("reconnect");
        }
      });
    };

    room.on(RoomEvent.Reconnected, handleReconnected);
    this.unbindRoom = () => {
      room.off(RoomEvent.Reconnected, handleReconnected);
    };
  }

  private bindPlatformListeners(): void {
    if (typeof window === "undefined" || typeof document === "undefined") return;
    const cleanups: Array<() => void> = [];

    if (isWebKit()) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let lastViewportPortrait = window.innerHeight > window.innerWidth;

      const handleOrientation = () => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          if (this.disposed) return;
          const viewportPortrait = window.innerHeight > window.innerWidth;
          if (!this.room || !this.desiredEnabled || !this.rawTrack) {
            lastViewportPortrait = viewportPortrait;
            return;
          }
          const settings = this.rawTrack.getSettings?.();
          const decision = shouldRestartCameraAfterRotation({
            lastViewportPortrait,
            viewportPortrait,
            trackWidth: settings?.width,
            trackHeight: settings?.height,
          });
          lastViewportPortrait = decision.nextViewportPortrait;
          if (decision.restart) {
            this.recoverActiveCamera("rotation");
          }
        }, ROTATION_SETTLE_MS);
      };

      window.addEventListener("orientationchange", handleOrientation);
      window.screen?.orientation?.addEventListener?.("change", handleOrientation);
      cleanups.push(() => {
        clearTimeout(timer);
        window.removeEventListener("orientationchange", handleOrientation);
        window.screen?.orientation?.removeEventListener?.("change", handleOrientation);
      });
    }

    if (needsForegroundCameraReacquire(getPlatformEnvironment())) {
      const handleVisibility = () => {
        if (this.disposed || document.visibilityState !== "visible" || !this.room) return;
        if (this.lostToDevice) {
          this.lostToDevice = false;
          this.recoverActiveCamera("foreground");
          return;
        }
        if (
          this.desiredEnabled &&
          this.rawTrack &&
          (this.rawTrack.readyState === "ended" || this.rawTrack.muted)
        ) {
          this.recoverActiveCamera("foreground");
        }
      };
      document.addEventListener("visibilitychange", handleVisibility);
      cleanups.push(() => document.removeEventListener("visibilitychange", handleVisibility));
    }

    this.unbindPlatform = () => {
      for (const cleanup of cleanups) cleanup();
    };
  }

  private markUnsupported = (): void => {
    this.bgSupported = false;
    this.emit();
  };

  private async stopTrackAndProcessor(
    track: LocalVideoTrack,
    processor: BackgroundProcessorWrapper | null,
  ): Promise<void> {
    if (track.getProcessor?.()) {
      await Promise.race([
        track.stopProcessor().catch(() => undefined),
        new Promise<void>((resolve) => setTimeout(resolve, PROCESSOR_STOP_TIMEOUT_MS)),
      ]);
    } else if (processor) {
      await Promise.race([
        destroyBackgroundProcessor(processor),
        new Promise<void>((resolve) => setTimeout(resolve, PROCESSOR_STOP_TIMEOUT_MS)),
      ]);
    }
    try {
      track.stop();
    } catch {
      // Ignore already-stopped track errors.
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
        if (!this.disposed) this.emit();
      });
  }

  private buildSnapshot(): CameraChannelSnapshot {
    const raw = this.rawTrack;
    const isMirrored = raw ? raw.getSettings?.()?.facingMode !== "environment" : true;
    return {
      desiredEnabled: this.desiredEnabled,
      isOn: this.desiredEnabled && !this.lostToDevice,
      pending: this.pendingCount > 0,
      deviceId: this.deviceId,
      activeDeviceId: this.activeDeviceId,
      localTrack: this.localTrack,
      isMirrored,
      lostToDevice: this.lostToDevice,
      bgMode: this.bgMode,
      bgImagePath: this.bgImagePath,
      bgSupported: this.bgSupported,
      bgProcessing: this.bgProcessing,
      bgError: this.bgError,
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
      next.activeDeviceId === prev.activeDeviceId &&
      next.localTrack === prev.localTrack &&
      next.isMirrored === prev.isMirrored &&
      next.lostToDevice === prev.lostToDevice &&
      next.bgMode === prev.bgMode &&
      next.bgImagePath === prev.bgImagePath &&
      next.bgSupported === prev.bgSupported &&
      next.bgProcessing === prev.bgProcessing &&
      next.bgError === prev.bgError
    ) {
      return;
    }
    this.snapshot = next;
    this.callbacks.onSnapshot?.();
  }
}
