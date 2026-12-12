import {
  LocalVideoTrack,
  MediaDeviceFailure,
  RoomEvent,
  Track,
  type Room,
} from "livekit-client";
import type { BackgroundProcessorWrapper } from "@livekit/track-processors";
import { getPlatformEnvironment, needsForegroundCameraReacquire } from "@/lib/browser-capabilities";

import { shouldRestartCameraAfterRotation } from "@/modules/meetings/client/camera-rotation-recovery";
import { emitMeetingEntryDiagnostic } from "@/modules/meetings/client/entry/diagnostics";
import { CaptureQueue, published, stopTrack, unpublish, withTimeout, type CaptureOperation } from "./capture";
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

interface Camera {
  raw: MediaStreamTrack;
  local: LocalVideoTrack;
  processor: BackgroundProcessorWrapper | null;
  effect: BackgroundEffectSelection;
}

function hasLiveCamera(camera: Camera): boolean {
  return camera.raw.readyState === "live" && (camera.processor !== null || camera.local.mediaStreamTrack === camera.raw);
}

const cameraOptions = () => ({ ...getCameraPublishOptions(), source: Track.Source.Camera });

async function releaseCamera(camera: Camera): Promise<void> {
  stopTrack(camera.raw);
  const teardown = camera.local.getProcessor()
    ? camera.local.stopProcessor()
    : destroyBackgroundProcessor(camera.processor);
  await withTimeout(teardown, PROCESSOR_STOP_TIMEOUT_MS, "Processor stop timed out").catch(() => undefined);
  camera.local.stop();
}

export class CameraChannel {
  private readonly queue = new CaptureQueue();
  private active: Camera | null = null;
  private room: Room | null = null;
  private desiredEnabled = true;
  private deviceId: string | undefined;
  private lostToDevice = false;
  private disposed = false;
  private preference: BackgroundEffectSelection = { mode: "none", imagePath: loadBackgroundPreference().imagePath };
  private bgSupported = true;
  private bgProcessing = false;
  private bgError: string | null = null;
  private unbindCamera: (() => void) | null = null;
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

  private run(work: (op: CaptureOperation) => Promise<void>): Promise<void> {
    const pending = this.queue.run(work);
    this.emit();
    return pending.finally(() => {
      if (!this.disposed) this.emit();
    });
  }

  setEnabled(enabled: boolean): Promise<void> {
    if (this.disposed) return Promise.resolve();
    this.cancelHiddenRetry?.();
    this.cancelHiddenRetry = null;
    this.lostToDevice = false;
    this.desiredEnabled = enabled;
    return enabled ? this.open("toggle") : this.close();
  }

  toggle(): Promise<void> {
    return this.setEnabled(!this.desiredEnabled || this.lostToDevice);
  }

  setDesiredWithoutCapture(enabled: boolean): void {
    if (this.disposed) return;
    this.desiredEnabled = enabled;
    if (!enabled) void this.close();
    else this.emit();
  }

  attachRoom(room: Room): Promise<void> {
    if (this.disposed || this.room === room) return Promise.resolve();
    this.detachRoom(this.room);
    this.room = room;
    const reconnect = () => {
      if (!this.desiredEnabled || (this.active && hasLiveCamera(this.active) && published(room, this.active.local))) return;
      this.cancelHiddenRetry?.();
      this.cancelHiddenRetry = whenPageVisible(() => {
        if (this.room === room) this.recoverActiveCamera("reconnect");
      });
    };
    room.on(RoomEvent.Reconnected, reconnect);
    this.unbindRoom = () => room.off(RoomEvent.Reconnected, reconnect);
    return this.desiredEnabled ? this.open("initial") : Promise.resolve();
  }

  detachRoom(room: Room | null): void {
    if (!room || room !== this.room) return;
    this.cancelHiddenRetry?.();
    this.unbindRoom?.();
    this.unbindRoom = null;
    this.room = null;
    this.queue.cancel();
    this.bgProcessing = false;
    this.emit();
  }

  /** Stop active and candidate tracks synchronously, before any SDK cleanup. */
  private close(): Promise<void> {
    this.cancelHiddenRetry?.();
    this.cancelHiddenRetry = null;
    this.queue.cancel();
    this.unbindCamera?.();
    this.unbindCamera = null;
    const old = this.active;
    this.active = null;
    this.bgProcessing = false;
    const release = old && releaseCamera(old);
    const remove = old && unpublish(this.room, old.local);
    this.emit();
    return Promise.allSettled([release, remove]).then(() => undefined);
  }

  stopHardwareNow(): void {
    void this.close();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stopHardwareNow();
    this.detachRoom(this.room);
    this.unbindPlatform?.();
    this.unbindPlatform = null;
  }

  private open(kind: "initial" | "toggle" | "restore", reason?: "rotation" | "foreground" | "reconnect"): Promise<void> {
    const hidden = !isPageVisible();
    return this.run(async op => {
      if (!this.desiredEnabled) return;
      try {
        if (kind !== "restore" && this.active && hasLiveCamera(this.active)) {
          if (this.room) await op.publish(this.room, this.active.local, cameraOptions());
        } else {
          await this.replace(op, this.deviceId, false);
        }
        if (op.signal.aborted) return;
        this.lostToDevice = false;
        if (reason === "reconnect") {
          emitMeetingEntryDiagnostic("local_camera_device_restored");
          this.callbacks.onDeviceRestored?.();
        }
      } catch (error) {
        if (op.signal.aborted) return;
        const retry = kind === "initial" && (hidden || !isPageVisible()) &&
          error instanceof Error && MediaDeviceFailure.getFailure(error) === MediaDeviceFailure.PermissionDenied;
        this.desiredEnabled = retry;
        if (error instanceof BackgroundProcessorError) this.bgError = describeProcessorError(error);
        void this.close();
        if (retry) {
          this.cancelHiddenRetry = whenPageVisible(() => {
            if (!this.room || !this.desiredEnabled || this.disposed) return;
            emitMeetingEntryDiagnostic("initial_camera_retry");
            void this.open("toggle");
          });
        } else if (reason) {
          this.callbacks.onFailure?.(kind, error, { reason });
        } else {
          this.callbacks.onFailure?.(kind, error);
        }
      }
    });
  }

  selectDevice(deviceId: string | undefined, options: { silent?: boolean } = {}): Promise<void> {
    if (this.disposed) return Promise.resolve();
    const next = isConcreteMediaDeviceId(deviceId) ? deviceId : undefined;
    return this.run(async op => {
      if (next === this.deviceId) return;
      try {
        if (this.active && this.desiredEnabled) await this.replace(op, next, Boolean(next));
        if (!op.signal.aborted) this.deviceId = next;
      } catch (error) {
        if (op.signal.aborted) return;
        const restored = !!this.active && hasLiveCamera(this.active)
          && (!this.room || published(this.room, this.active.local));
        if (!restored) {
          this.desiredEnabled = false;
          void this.close();
        }
        if (!options.silent) this.callbacks.onFailure?.("switch", error, { restored });
      }
    });
  }

  /** One installation path for the first camera, recovery and a device change. */
  private async replace(op: CaptureOperation, deviceId: string | undefined, exact: boolean): Promise<void> {
    const effect = this.preference;
    const constraints = buildCameraTrackConstraints(deviceId, exact);
    const previous = this.active;
    const room = this.room;
    let processor: BackgroundProcessorWrapper | null = null;
    let candidate: Camera | undefined;
    try {
      if (isBackgroundEffectActive(effect)) {
        this.bgProcessing = true;
        this.emit();
        processor = await createBackgroundProcessor(effect, this.markUnsupported);
      }
      const raw = await op.capture({ video: constraints }, this.captureTimeoutMs);
      op.signal.throwIfAborted();
      if (previous && !previous.processor && !processor && room && published(room, previous.local)) {
        await previous.local.replaceTrack(raw, true);
        op.take(raw);
        this.install({ ...previous, raw });
        stopTrack(previous.raw);
        return;
      }
      const local = new LocalVideoTrack(raw, constraints, true);
      candidate = { raw, local, processor, effect };
      if (processor) {
        try {
          await local.setProcessor(processor);
        } catch (error) {
          throw new BackgroundProcessorError(describeProcessorError(error), error);
        }
      }
      if (room) await op.publish(room, local, cameraOptions(), previous?.local);
      op.take(raw);
      this.install(candidate);
      candidate = undefined;
      processor = null;
      if (previous) void releaseCamera(previous);
      this.bgError = null;
    } finally {
      if (candidate) await releaseCamera(candidate);
      else if (processor) await destroyBackgroundProcessor(processor);
      if (!op.signal.aborted) this.bgProcessing = false;
    }
  }

  private install(camera: Camera): void {
    this.unbindCamera?.();
    this.active = camera;
    rawTracksByLocalVideo.set(camera.local, camera.raw);
    const ended = () => {
      if (this.active !== camera || !this.desiredEnabled) return;
      this.lostToDevice = Boolean(this.room);
      void this.close();
      if (!this.room) void this.open("toggle");
      else {
        emitMeetingEntryDiagnostic("local_camera_device_lost");
        this.callbacks.onDeviceLost?.();
      }
    };
    camera.raw.addEventListener("ended", ended);
    const unwatch = camera.processor && watchProcessorContextLoss(camera.processor, () => {
      if (this.active !== camera) return;
      void camera.local.mute().catch(() => undefined);
      this.recoverActiveCamera("foreground");
    });
    this.unbindCamera = () => {
      camera.raw.removeEventListener("ended", ended);
      unwatch?.();
    };
  }

  setBackground(mode: BackgroundMode, imagePath: string | null): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (mode === "image" && !imagePath) {
      this.bgError = "Choose an image before enabling a virtual background.";
      this.emit();
      return Promise.resolve();
    }
    const effect = { mode, imagePath };
    this.preference = effect;
    this.bgError = null;
    saveBackgroundPreference(mode, imagePath);
    if (!this.desiredEnabled || (!this.active && !this.queue.pending)) {
      this.emit();
      return Promise.resolve();
    }
    return this.run(async op => {
      const camera = this.active;
      if (!camera || this.preference !== effect || camera.effect === effect) return;
      this.bgProcessing = true;
      this.emit();
      try {
        let processor = camera.processor;
        if (!isBackgroundEffectActive(effect)) {
          if (processor) await camera.local.stopProcessor();
          processor = null;
        } else if (processor) {
          const fallback = isBackgroundEffectActive(camera.effect) ? camera.effect : null;
          await switchBackgroundProcessor(processor, effect, fallback, this.markUnsupported);
        } else {
          processor = await createBackgroundProcessor(effect, this.markUnsupported);
          try {
            op.signal.throwIfAborted();
            await camera.local.setProcessor(processor);
            op.signal.throwIfAborted();
          } catch (error) {
            if (camera.local.getProcessor() === processor) await camera.local.stopProcessor().catch(() => undefined);
            else await destroyBackgroundProcessor(processor);
            throw error;
          }
        }
        if (!op.signal.aborted) this.install({ ...camera, processor, effect });
      } catch (error) {
        if (op.signal.aborted || this.preference !== effect) return;
        this.preference = camera.effect;
        saveBackgroundPreference(camera.effect.mode, camera.effect.imagePath);
        this.bgError = describeProcessorError(error);
        this.callbacks.onFailure?.("background", error);
      } finally {
        if (!op.signal.aborted) this.bgProcessing = false;
      }
    });
  }

  reconcileInventory(videoInputs: readonly MediaDeviceInfo[], hasUnexposedVideo: boolean): void {
    if (this.disposed) return;
    if (this.deviceId && (videoInputs.length || !hasUnexposedVideo) && !videoInputs.some(d => d.deviceId === this.deviceId)) {
      void this.selectDevice(undefined, { silent: true });
    }
    if (this.lostToDevice && videoInputs.length) {
      this.lostToDevice = false;
      this.recoverActiveCamera("reconnect");
    }
  }

  private recoverActiveCamera(reason: "rotation" | "foreground" | "reconnect"): void {
    if (!this.disposed && this.desiredEnabled) void this.open("restore", reason);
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
          if (!this.room || !this.desiredEnabled || !this.active?.raw) {
            lastViewportPortrait = viewportPortrait;
            return;
          }
          const settings = this.active?.raw.getSettings?.();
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
          this.active?.raw &&
          (this.active?.raw.readyState === "ended" || this.active?.raw.muted)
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

  private buildSnapshot(): CameraChannelSnapshot {
    const raw = this.active?.raw;
    return {
      desiredEnabled: this.desiredEnabled,
      isOn: this.desiredEnabled && !this.lostToDevice && raw?.readyState === "live",
      pending: this.queue.pending,
      deviceId: this.deviceId,
      activeDeviceId: raw ? getConcreteTrackDeviceId(raw) ?? this.deviceId : undefined,
      localTrack: this.active?.local ?? null,
      isMirrored: raw?.getSettings?.()?.facingMode !== "environment",
      lostToDevice: this.lostToDevice,
      bgMode: this.preference.mode,
      bgImagePath: this.preference.imagePath,
      bgSupported: this.bgSupported,
      bgProcessing: this.bgProcessing,
      bgError: this.bgError,
    };
  }

  private emit(): void {
    this.snapshot = this.buildSnapshot();
    if (!this.disposed) this.callbacks.onSnapshot?.();
  }
}
