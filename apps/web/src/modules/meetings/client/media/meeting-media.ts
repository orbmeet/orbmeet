import { RoomEvent, type LocalVideoTrack, type Room } from "livekit-client";
import type { useToast } from "@orbmeet/ui/react";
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
import { probeDevices, type ProbeKind } from "./device-probe";
import { MeetingAudioSession } from "./audio-session";
import { BackgroundProcessorError, type BackgroundMode } from "./background";
import { CameraChannel, type CameraFailureKind } from "./camera-channel";
import { buildInteractiveRoomOptions } from "./constraints";
import {
  DeviceInventory,
  isConcreteMediaDeviceId,
  type DeviceInventorySnapshot,
} from "./devices";
import {
  MicChannel,
  type MicrophoneFailure,
  type MicrophoneInterruptionCause,
} from "./mic-channel";

export type MediaToastAdd = ReturnType<typeof useToast>["add"];

export interface MeetingMediaSnapshot {
  // ── Probe & availability ──
  isLoadingDevices: boolean;
  cameraStatus: MediaKindStatus;
  microphoneStatus: MediaKindStatus;
  videoAvailable: boolean;
  audioAvailable: boolean;
  deviceNotice: DeviceNotice | null;
  deviceNote: string | null;
  joinsSilent: boolean;

  // ── Device lists & selections ──
  videoDevices: MediaDeviceInfo[];
  audioDevices: MediaDeviceInfo[];
  audioOutputDevices: MediaDeviceInfo[];
  selectedVideoDevice: string | undefined;
  selectedAudioDevice: string | undefined;
  selectedAudioOutputDevice: string | undefined;
  effectiveVideoDeviceId: string | undefined;
  effectiveAudioDeviceId: string | undefined;

  // ── Microphone state ──
  audioEnabled: boolean;
  isMicOn: boolean;
  isMicPending: boolean;
  micMediaTrack: MediaStreamTrack | null;
  micInterruption: MicrophoneInterruptionCause | null;

  // ── Camera & background state ──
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
 * Unified, route-scoped owner of all local meeting media across Pre-Join,
 * Joining, Lobby, Connected, LiveKit reconnects, and replacement `Room`s.
 *
 * Because this single instance outlives both `PreJoinScreen` and individual
 * `MeetingConnection` mounts:
 * - There is no pre-join → live-call track handoff box or cold-start gap.
 * - Toggling mic/camera during `joining` or lobby takes effect immediately and
 *   cannot be overwritten by a stale Join-click snapshot.
 * - Failed unmutes, camera errors, and device unplugs update the one source of
 *   truth, so replacement rooms never reopen a muted mic or dead device.
 */
export class MeetingMedia {
  readonly audioSession = new MeetingAudioSession();
  readonly inventory: DeviceInventory;
  readonly mic: MicChannel;
  readonly camera: CameraChannel;

  private readonly listeners = new Set<() => void>();
  private toastHandler: MediaToastAdd | null = null;
  private code = "";

  // Probe / availability state
  private isLoadingDevices = true;
  private cameraStatus: MediaKindStatus = { state: "pending" };
  private microphoneStatus: MediaKindStatus = { state: "pending" };
  private deviceNote: string | null = null;
  private probedVideoDeviceId: string | undefined = undefined;
  private readonly probes = new Map<ProbeKind, AbortController>();
  private initialProbeStarted = false;

  // Speaker output state
  private audioOutputDeviceId: string | undefined = undefined;
  private room: Room | null = null;
  private unbindRoomError: (() => void) | null = null;
  private unsubInventory: (() => void) | null = null;

  private disposed = false;
  private snapshot: MeetingMediaSnapshot;

  constructor(options: { code?: string; enumerateTimeoutMs?: number } = {}) {
    this.code = options.code ?? "";
    this.inventory = new DeviceInventory(options.enumerateTimeoutMs);
    this.mic = new MicChannel({
      onSnapshot: () => this.notify(),
      onFailure: (failure, error, ctx) => this.handleMicFailure(failure, error, ctx),
      onDeviceLost: () => this.toast({
        title: "Microphone disconnected",
        description: "You're muted. Your microphone turns back on when one is connected.",
        data: { variant: "error" },
      }),
      onDeviceRestored: () => this.toast({
        title: "Microphone back on",
        description: "A microphone was connected, so you're unmuted again.",
        data: { variant: "info" },
      }),
      code: () => this.code,
    });
    this.camera = new CameraChannel({
      onSnapshot: () => this.notify(),
      onFailure: (kind, error, ctx) => this.handleCameraFailure(kind, error, ctx),
      onDeviceLost: () => this.toast({
        title: "Camera disconnected",
        description: "Your video is off. It turns back on when a camera is connected.",
        data: { variant: "error" },
      }),
      onDeviceRestored: () => {
        if (!this.room && this.cameraStatus.state !== "ready") {
          this.cameraStatus = { state: "ready" };
          this.notify();
        }
        this.toast({
          title: "Camera back on",
          description: "A camera was connected, so your video is on again.",
          data: { variant: "info" },
        });
      },
    });

    this.unsubInventory = this.inventory.subscribe((inv) => this.onInventoryChanged(inv));
    this.snapshot = this.buildSnapshot();
  }

  // ── External store subscription ──────────────────────────────────────────

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): MeetingMediaSnapshot => this.snapshot;

  setCode(code: string): void {
    this.code = code;
  }

  setToastHandler(addToast: MediaToastAdd | null): void {
    this.toastHandler = addToast;
  }

  // ── Join tap & Room lifecycle ────────────────────────────────────────────

  /** Call synchronously inside the Join button click handler to unlock WebKit audio. */
  prepareForJoin(): void {
    // Stop any still-pending pre-join probe so it cannot resolve into an
    // active call later and flip camera/mic state behind the user's back.
    this.cancelProbes();
    if (this.initialProbeStarted) {
      if (this.cameraStatus.state !== "ready") {
        void this.camera.setEnabled(false).catch(() => undefined);
      }
      if (this.microphoneStatus.state !== "ready") {
        void this.mic.setEnabled(false).catch(() => undefined);
      }
    }
    this.audioSession.prepareForJoin(buildInteractiveRoomOptions(this.audioOutputDeviceId));
  }

  buildRoomOptions() {
    return buildInteractiveRoomOptions(this.audioOutputDeviceId);
  }

  /**
   * Attaches a LiveKit `Room` on `SignalConnected`. Publishes microphone and
   * camera independently (a stalled mic never delays camera recovery or vice
   * versa) and verifies the selected speaker output.
   */
  attachRoom(room: Room): void {
    if (this.disposed) return;
    if (this.room === room) return;
    this.activate();
    this.cancelProbes();
    this.detachRoom(this.room);
    this.room = room;
    this.inventory.startListening();

    const handleMediaDevicesError = (error: Error, kind?: MediaDeviceKind) => {
      emitMeetingEntryDiagnostic("media_devices_error", {
        code: this.code,
        kind: kind ?? "unknown",
        errorName: error.name,
        errorMessage: error.message,
      });
    };
    room.on(RoomEvent.MediaDevicesError, handleMediaDevicesError);
    this.unbindRoomError = () => room.off(RoomEvent.MediaDevicesError, handleMediaDevicesError);

    void this.mic.attachRoom(room);
    void this.camera.attachRoom(room);
    void this.applySpeakerToRoom(room);
    void this.inventory.refresh();
  }

  /**
   * Detaches a disconnected/unmounted `Room` while keeping local tracks warm
   * for any replacement `Room` during failover recovery.
   */
  detachRoom(room: Room | null): void {
    if (!room || this.room !== room) return;
    this.unbindRoomError?.();
    this.unbindRoomError = null;
    this.room = null;
    this.mic.detachRoom(room);
    this.camera.detachRoom(room);
  }

  /** Immediately stops local mic/camera hardware and releases the audio session. */
  stopAllHardware(): void {
    this.cancelProbes();
    this.initialProbeStarted = false;
    this.mic.stopHardwareNow();
    this.camera.stopHardwareNow();
    this.audioSession.release();
  }

  /**
   * Immediately stops hardware tracks (camera LED & mic indicator off in 0ms)
   * and disconnects the room without waiting on LiveKit capture locks.
   */
  async disconnectAndStopAll(): Promise<void> {
    const activeRoom = this.room;
    this.cancelProbes();
    this.initialProbeStarted = false;
    this.mic.stopHardwareNow();
    this.camera.stopHardwareNow();
    this.detachRoom(activeRoom);
    if (activeRoom) {
      await activeRoom.disconnect(true).catch(() => undefined);
    }
    this.audioSession.release();
  }

  /**
   * Reversible lifecycle counterparts for React effects (including StrictMode
   * mount → cleanup → remount): `deactivate()` immediately releases hardware,
   * probes, and global listeners without tombstoning the instance, and
   * `activate()` re-arms listeners on remount.
   */
  activate(): void {
    if (this.disposed) return;
    if (!this.unsubInventory) {
      this.unsubInventory = this.inventory.subscribe((inv) => this.onInventoryChanged(inv));
    }
    this.mic.activate();
    this.camera.activate();
  }

  deactivate(): void {
    this.cancelProbes();
    this.initialProbeStarted = false;
    this.unbindRoomError?.();
    this.unbindRoomError = null;
    this.room = null;
    this.mic.deactivate();
    this.camera.deactivate();
    this.inventory.stopListening();
    this.audioSession.release();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.deactivate();
    this.unsubInventory?.();
    this.unsubInventory = null;
    this.mic.dispose();
    this.camera.dispose();
    this.inventory.dispose();
    this.listeners.clear();
  }

  // ── Pre-join probing (initial + single-kind retry) ───────────────────────

  startPreJoin(): void {
    if (this.disposed || this.initialProbeStarted) return;
    this.activate();
    this.initialProbeStarted = true;
    this.inventory.startListening();
    void this.probe("audio_video");
  }

  /** Re-probes only the kind(s) currently unavailable — never tears down a working preview. */
  retryDevices = (): void => {
    if (this.disposed) return;
    const videoDown = this.cameraStatus.state !== "ready";
    const audioDown = this.microphoneStatus.state !== "ready";
    if (videoDown && audioDown) {
      void this.probe("audio_video");
    } else if (videoDown) {
      void this.probe("video");
    } else if (audioDown) {
      void this.probe("audio");
    } else {
      void this.inventory.refresh();
    }
  };

  private cancelProbes(): void {
    for (const probe of this.probes.values()) probe.abort();
    this.probes.clear();
  }

  private async probe(kind: ProbeKind, answered = false): Promise<void> {
    if (this.disposed || this.room) return;
    if (kind === "audio_video") {
      this.cancelProbes();
    } else {
      // A joint prompt already covers this request. Independent retries can overlap.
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
        if (!answered && kind === "audio_video") void this.probe(kind, true);
      });
      if (signal.aborted) return;
      if (video) {
        this.cameraStatus = result.camera;
        this.probedVideoDeviceId = result.inventory?.videoInputs.some(d => d.deviceId === result.videoId)
          ? result.videoId
          : undefined;
      }
      if (audio) this.microphoneStatus = result.microphone;
      this.updateDeviceNote(this.cameraStatus.state === "ready", this.microphoneStatus.state === "ready", result.inventory);
      if (video && result.camera.state === "ready" && this.camera.getSnapshot().desiredEnabled) {
        void this.camera.setEnabled(true);
      }
      if (audio && result.microphone.state === "ready" && this.mic.getSnapshot().desiredEnabled) {
        void this.mic.setEnabled(true);
      }
    } catch (error) {
      if (signal.aborted) return;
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

  private updateDeviceNote(
    videoReady: boolean,
    audioReady: boolean,
    inv: DeviceInventorySnapshot | null,
  ): void {
    if (!inv) {
      this.deviceNote =
        videoReady || audioReady
          ? "Device discovery is taking longer than expected. Your available camera and microphone will keep using the system defaults."
          : null;
      return;
    }
    const unlisted: string[] = [];
    if (videoReady && inv.videoInputs.length === 0) unlisted.push("camera");
    if (audioReady && inv.audioInputs.length === 0) unlisted.push("microphone");
    this.deviceNote =
      unlisted.length === 2
        ? "Your camera and microphone are available, but this browser could not list them. The system defaults will be used."
        : unlisted.length === 1
          ? `Your ${unlisted[0]} is available, but this browser could not list it. The system default will be used.`
          : null;
  }

  // ── User actions (shared by pre-join and live meeting) ───────────────────

  toggleMic = (): void => {
    if (this.disposed) return;
    if (!this.room && this.microphoneStatus.state !== "ready") {
      this.mic.setDesiredWithoutCapture(true);
      void this.probe("audio");
      return;
    }
    void this.mic.toggle();
  };

  toggleCamera = (): void => {
    if (this.disposed) return;
    if (!this.room && this.cameraStatus.state !== "ready") {
      this.camera.setDesiredWithoutCapture(true);
      void this.probe("video");
      return;
    }
    void this.camera.toggle();
  };

  resumeMic = (): void => {
    void this.mic.resume();
  };

  selectAudioDevice = (deviceId: string | undefined): Promise<void> => {
    return this.mic.selectDevice(deviceId);
  };

  selectVideoDevice = (deviceId: string | undefined): Promise<void> => {
    return this.camera.selectDevice(deviceId);
  };

  selectAudioOutputDevice = async (deviceId: string | undefined): Promise<void> => {
    if (this.disposed) return;
    const normalized = isConcreteMediaDeviceId(deviceId) ? deviceId : undefined;
    if (normalized === this.audioOutputDeviceId) return;

    if (!this.room) {
      this.audioOutputDeviceId = normalized;
      this.notify();
      return;
    }

    try {
      await this.room.switchActiveDevice("audiooutput", normalized ?? "");
      if (this.disposed) return;
      this.audioOutputDeviceId = normalized;
      this.notify();
    } catch (err) {
      logError("[MeetingMedia] Failed to switch speaker:", err);
      this.toast({
        title: "Speaker switch failed",
        description: "Could not switch to the selected speaker. Please try again.",
        data: { variant: "error" },
      });
    }
  };

  setBackground = (mode: BackgroundMode, imagePath: string | null): Promise<void> => {
    return this.camera.setBackground(mode, imagePath);
  };

  setBlur = (): void => {
    void this.camera.setBackground("blur", this.camera.getSnapshot().bgImagePath);
  };

  setImage = (path: string): void => {
    void this.camera.setBackground("image", path);
  };

  clearBackground = (): void => {
    void this.camera.setBackground("none", null);
  };

  refreshDevices = (): Promise<void> => {
    return this.inventory.refresh().then(() => undefined);
  };

  // ── Device inventory & speaker reconciliation ────────────────────────────

  private onInventoryChanged(inv: DeviceInventorySnapshot): void {
    if (this.disposed) return;

    // Update pre-join availability statuses (never clobbering unlisted-but-ready devices).
    if (!this.isLoadingDevices) {
      const prevInvVideoEmpty = this.snapshot.videoDevices.length === 0;
      const prevInvAudioEmpty = this.snapshot.audioDevices.length === 0;
      const camUnlistedReady =
        this.cameraStatus.state === "ready" && prevInvVideoEmpty && inv.videoInputs.length === 0;
      const micUnlistedReady =
        this.microphoneStatus.state === "ready" && prevInvAudioEmpty && inv.audioInputs.length === 0;

      const nextCamStatus = camUnlistedReady
        ? this.cameraStatus
        : applyDeviceChangeToStatus(this.cameraStatus, inv.videoInputs.length > 0);
      const nextMicStatus = micUnlistedReady
        ? this.microphoneStatus
        : applyDeviceChangeToStatus(this.microphoneStatus, inv.audioInputs.length > 0);

      const camBecameReady =
        this.cameraStatus.state !== "ready" && nextCamStatus.state === "ready";
      const micBecameReady =
        this.microphoneStatus.state !== "ready" && nextMicStatus.state === "ready";

      this.cameraStatus = nextCamStatus;
      this.microphoneStatus = nextMicStatus;

      if (inv.videoInputs.length > 0 && inv.audioInputs.length > 0) {
        this.deviceNote = null;
      }

      if (!this.room && camBecameReady && this.camera.getSnapshot().desiredEnabled) {
        void this.camera.setEnabled(true).catch(() => undefined);
      }
      if (!this.room && micBecameReady && this.mic.getSnapshot().desiredEnabled) {
        void this.mic.setEnabled(true).catch(() => undefined);
      }
    }

    // Reconcile selected speaker (even when 0 concrete outputs remain).
    if (
      this.audioOutputDeviceId &&
      !inv.audioOutputs.some((d) => d.deviceId === this.audioOutputDeviceId)
    ) {
      this.audioOutputDeviceId = undefined;
      if (this.room) {
        void this.room.switchActiveDevice("audiooutput", "").catch(() => undefined);
      }
    }

    // Reconcile mic & camera channels against the new inventory.
    this.mic.reconcileInventory(inv.audioInputs, inv.hasUnexposedAudio);
    this.camera.reconcileInventory(inv.videoInputs, inv.hasUnexposedVideo);

    // On pre-join with System default mic, follow OS default microphone changes (e.g. AirPods).
    if (!this.room) {
      this.mic.reacquireDefaultIfGroupChanged(inv.defaultAudioInputGroupId);
    }

    this.notify();
  }

  private async applySpeakerToRoom(room: Room): Promise<void> {
    const selected = this.audioOutputDeviceId;
    if (!selected || !canSelectAudioOutput()) return;
    try {
      const inv = await this.inventory.refresh();
      if (this.disposed || this.room !== room) return;
      if (inv && inv.audioOutputs.length > 0 && !inv.audioOutputs.some((d) => d.deviceId === selected)) {
        throw new Error("The selected speaker is no longer connected.");
      }
      await room.switchActiveDevice("audiooutput", selected, true);
    } catch (err) {
      if (this.disposed || this.room !== room) return;
      logError("[MeetingMedia] Failed to apply pre-join speaker:", err);
      this.audioOutputDeviceId = undefined;
      await room.switchActiveDevice("audiooutput", "").catch(() => undefined);
      this.toast({
        title: "Using system speaker",
        description: "The selected speaker is no longer available.",
        data: { variant: "info" },
      });
      this.notify();
    }
  }

  // ── Error reporting ──────────────────────────────────────────────────────

  private handleMicFailure(
    failure: MicrophoneFailure,
    error: unknown,
    ctx?: { restored?: boolean },
  ): void {
    if (!this.room) {
      if (failure === "switch" && ctx?.restored) return;
      this.microphoneStatus = {
        state: "unavailable",
        reason: classifyDeviceFailure({ error, enumeratedCount: this.inventory.getSnapshot().rawAudioCount }),
      };
      this.notify();
      return;
    }

    const message = error instanceof Error ? error.message : undefined;
    switch (failure) {
      case "initial":
        this.toast({
          title: "Joined with microphone off",
          description: "The selected microphone could not start. Choose another microphone, then unmute.",
          data: { variant: "error" },
        });
        return;
      case "enable":
        this.toast({
          title: "Could not unmute",
          description: message ?? "The microphone state could not be updated.",
          data: { variant: "error" },
        });
        return;
      case "disable":
        this.toast({
          title: "Could not mute",
          description: message ?? "The microphone state could not be updated.",
          data: { variant: "error" },
        });
        return;
      case "switch":
        this.toast({
          title: "Microphone switch failed",
          description: ctx?.restored
            ? "Could not switch to the selected microphone, so you're still on the previous one."
            : "Could not switch to the selected microphone. Choose another one.",
          data: { variant: "error" },
        });
        return;
    }
  }

  private handleCameraFailure(
    kind: CameraFailureKind,
    error: unknown,
    ctx?: { restored?: boolean; reason?: "rotation" | "foreground" | "reconnect" },
  ): void {
    if (!this.room) {
      if (kind === "switch" && ctx?.restored) return;
      if (error instanceof BackgroundProcessorError) return;
      this.cameraStatus = {
        state: "unavailable",
        reason: classifyDeviceFailure({ error, enumeratedCount: this.inventory.getSnapshot().rawVideoCount }),
      };
      this.notify();
      return;
    }

    if (error instanceof BackgroundProcessorError) {
      if (kind === "background") {
        this.toast({
          title: "Background effect failed",
          description: error.message,
          data: { variant: "error" },
        });
        return;
      }
      this.toast({
        title: kind === "initial" ? "Joined with camera off" : "Camera stayed off",
        description: `Your camera stayed off because the background effect could not start (${error.message}). Turn off background effects to use your camera.`,
        data: { variant: "error" },
      });
      return;
    }

    switch (kind) {
      case "initial":
        this.toast({
          title: "Joined with camera off",
          description: "The selected camera could not start. Choose another camera, then turn video on.",
          data: { variant: "error" },
        });
        return;
      case "toggle":
        this.toast({
          title: "Camera toggle failed",
          description: "Could not update your camera. Please try again.",
          data: { variant: "error" },
        });
        return;
      case "switch":
        this.toast({
          title: "Camera switch failed",
          description: ctx?.restored
            ? "Could not switch to the selected camera, so you're still on the previous one."
            : "Could not switch to the selected camera, and the previous one stopped. Turn your camera on to try again.",
          data: { variant: "error" },
        });
        return;
      case "restore":
        emitMeetingEntryDiagnostic("local_camera_restart_failed", {
          reason: ctx?.reason ?? "reconnect",
          errorName: error instanceof Error ? error.name : undefined,
        });
        this.toast({
          title: "Camera stopped",
          description: "Your camera could not be reopened. Turn it on to try again.",
          data: { variant: "error" },
        });
        return;
      case "background":
        this.toast({
          title: "Background effect failed",
          description: error instanceof Error ? error.message : "Could not update background effect.",
          data: { variant: "error" },
        });
        return;
    }
  }

  private toast(payload: Parameters<MediaToastAdd>[0]): void {
    this.toastHandler?.(payload);
  }

  // ── Snapshot assembly ────────────────────────────────────────────────────

  private buildSnapshot(): MeetingMediaSnapshot {
    const inv = this.inventory.getSnapshot();
    const mic = this.mic.getSnapshot();
    const cam = this.camera.getSnapshot();

    const videoAvailable = this.cameraStatus.state === "ready";
    const audioAvailable = this.microphoneStatus.state === "ready";
    const statuses = { camera: this.cameraStatus, microphone: this.microphoneStatus };

    const effectiveVideoDeviceId =
      cam.deviceId && inv.videoInputs.some((d) => d.deviceId === cam.deviceId)
        ? cam.deviceId
        : cam.activeDeviceId && inv.videoInputs.some((d) => d.deviceId === cam.activeDeviceId)
          ? cam.activeDeviceId
          : this.probedVideoDeviceId && inv.videoInputs.some((d) => d.deviceId === this.probedVideoDeviceId)
            ? this.probedVideoDeviceId
            : undefined;

    const effectiveAudioDeviceId =
      mic.deviceId && inv.audioInputs.some((d) => d.deviceId === mic.deviceId)
        ? mic.deviceId
        : undefined;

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
      selectedVideoDevice: cam.deviceId,
      selectedAudioDevice: mic.deviceId,
      selectedAudioOutputDevice: this.audioOutputDeviceId,
      effectiveVideoDeviceId,
      effectiveAudioDeviceId,

      audioEnabled: mic.desiredEnabled && audioAvailable,
      isMicOn: mic.isOn,
      isMicPending: mic.pending,
      micMediaTrack: mic.mediaTrack,
      micInterruption: mic.interruption,

      videoEnabled: cam.desiredEnabled && videoAvailable,
      isCameraOn: cam.isOn,
      localVideoTrack: cam.localTrack,
      isCameraMirrored: cam.isMirrored,
      bgMode: cam.bgMode,
      bgImagePath: cam.bgImagePath,
      bgSupported: cam.bgSupported,
      bgProcessing: cam.bgProcessing,
      bgError: cam.bgError,
    };
  }

  private notify(): void {
    this.snapshot = this.buildSnapshot();
    for (const listener of this.listeners) listener();
  }
}
