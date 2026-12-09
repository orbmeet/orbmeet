import * as React from "react";
import {
  MediaDeviceFailure,
  RoomEvent,
  Track,
  type LocalVideoTrack,
  type Participant,
  type Room,
  type TrackPublication,
} from "livekit-client";
import { useCommittedRef, type useToast } from "@orbmeet/ui/react";
import { logError } from "@/lib/logger";
import { getPlatformEnvironment, needsForegroundCameraReacquire } from "@/lib/browser-capabilities";
import {
  BackgroundProcessorError,
  enableCameraWithBackground,
  isBackgroundEffectActive,
  rawCameraTrack,
  type BackgroundEffectSelection,
} from "./camera-background";
import { shouldRestartCameraAfterRotation } from "./camera-rotation-recovery";
import {
  getConcreteMediaDevices,
  hasUnexposedMediaDevices,
  resolveRefreshedMediaDeviceSelection,
} from "./device-selection";
import { emitMeetingEntryDiagnostic } from "./entry/diagnostics";
import { InitialMeetingMediaContext, type InitialMeetingMediaResult } from "./initial-meeting-media";
import { watchLocalDeviceLoss } from "./local-device-loss";
import { getCameraCaptureOptions, getCameraPublishOptions, isWebKit } from "./media-quality";
import { MediaOperationQueue } from "./media-operation-queue";
import { isPageVisible, whenPageVisible } from "./page-visibility";

/**
 * What each join's first camera still owes the joiner, kept across rebuilds of
 * the view: a failure is reported once, by the first view to see it; a camera
 * refused to a hidden page is asked for again once the page shows, by
 * whichever view is mounted then.
 */
const initialCameraOutcomes = new WeakMap<Promise<InitialMeetingMediaResult>, "answered" | "retry-owed">();

// iOS rotates an active camera capture lazily — and some WebKit versions not
// at all — so after a device rotation give the OS this long to catch up on its
// own before checking whether the track is stuck.
const ROTATION_SETTLE_MS = 1500;

export interface CameraBackgroundBinding {
  /** Reads the currently selected background effect synchronously. */
  getSelection: () => BackgroundEffectSelection;
  /** Called if the browser does not support background processors. */
  markUnsupported?: () => void;
}

async function switchCamera(room: Room, deviceId: string | undefined): Promise<boolean> {
  const switched = await room.switchActiveDevice("videoinput", deviceId ?? "default", Boolean(deviceId));
  return deviceId === undefined || switched;
}

function getLocalCameraTrack(room: Room): LocalVideoTrack | undefined {
  return room.localParticipant.getTrackPublication(Track.Source.Camera)?.track as LocalVideoTrack | undefined;
}

export function useMeetingCamera({
  roomInstance,
  isCameraOn,
  initialVideoDeviceId,
  operationQueue,
  background,
  addToast,
  onChoice,
}: {
  roomInstance: Room | undefined;
  isCameraOn: boolean;
  initialVideoDeviceId: string | undefined;
  /** Shared camera queue so camera toggles/switches and background effects never race. */
  operationQueue?: MediaOperationQueue;
  background?: CameraBackgroundBinding;
  addToast: ReturnType<typeof useToast>["add"];
  /** A camera choice the participant made and LiveKit applied. */
  onChoice?: (choice: { videoEnabled: boolean } | { videoDeviceId: string | undefined }) => void;
}) {
  const [videoDevices, setVideoDevices] = React.useState<MediaDeviceInfo[]>([]);
  const [currentVideoDeviceId, setCurrentVideoDeviceId] = React.useState<string | undefined>(initialVideoDeviceId);
  const currentVideoDeviceIdRef = React.useRef<string | undefined>(initialVideoDeviceId);
  const [fallbackQueue] = React.useState(() => new MediaOperationQueue());
  const cameraQueue = operationQueue ?? fallbackQueue;
  const unmountedRef = React.useRef(false);
  const onChoiceRef = useCommittedRef(onChoice);
  const backgroundRef = useCommittedRef(background);

  React.useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      if (!operationQueue) fallbackQueue.dispose();
    };
  }, [fallbackQueue, operationQueue]);

  /** Off only because its device went away; nobody chose it. */
  const cameraLostRef = React.useRef(false);
  /** Desired camera state across LiveKit full reconnects (`LocalTrackUnpublished` does not clear it). */
  const cameraIntentOnRef = React.useRef(isCameraOn);
  /** Suppresses the generic "Joined with camera off" toast while an explicit camera action owns its own error toast. */
  const explicitCameraActionsRef = React.useRef(0);
  const initialMedia = React.useContext(InitialMeetingMediaContext);

  // Serialize all camera mutations so rapid toggle/switch/recovery actions
  // settle in order instead of racing browser permissions or track restarts.
  const enqueueUserAction = React.useCallback(
    (action: () => Promise<void>) =>
      cameraQueue.enqueue(async () => {
        if (unmountedRef.current) return;
        await action();
      }),
    [cameraQueue],
  );

  const notifyBackgroundBlockedCamera = React.useCallback(
    (error: BackgroundProcessorError, title: "Joined with camera off" | "Camera stayed off" = "Camera stayed off") => {
      addToast({
        title,
        description: `Your camera stayed off because the background effect could not start (${error.message}). Turn off background effects to use your camera.`,
        data: { variant: "error" },
      });
    },
    [addToast],
  );

  /**
   * Single gateway for every path that turns on or restores the local camera
   * (toggle, reconnect, device restore, hidden-page retry, foreground recovery).
   * Always attaches the active background processor before publishing frames.
   */
  const enableCamera = React.useCallback(async () => {
    if (!roomInstance) return;
    explicitCameraActionsRef.current += 1;
    try {
      await enableCameraWithBackground(roomInstance.localParticipant, {
        captureOptions: getCameraCaptureOptions(currentVideoDeviceIdRef.current),
        publishOptions: getCameraPublishOptions(),
        backgroundEffect: backgroundRef.current?.getSelection(),
        onUnsupported: backgroundRef.current?.markUnsupported,
      });
    } finally {
      explicitCameraActionsRef.current -= 1;
    }
  }, [backgroundRef, roomInstance]);

  const disableCameraAfterFailure = React.useCallback(
    async (
      reason: "rotation" | "foreground" | "reconnect",
      error: unknown,
    ) => {
      cameraIntentOnRef.current = false;
      await roomInstance?.localParticipant.setCameraEnabled(false).catch(() => undefined);
      onChoiceRef.current?.({ videoEnabled: false });
      if (error instanceof BackgroundProcessorError) {
        notifyBackgroundBlockedCamera(error);
        return;
      }
      logError(`[Meeting] Failed to restore camera (${reason}):`, error);
      emitMeetingEntryDiagnostic("local_camera_restart_failed", {
        reason,
        errorName: error instanceof Error ? error.name : undefined,
      });
      addToast({
        title: "Camera stopped",
        description: "Your camera could not be reopened. Turn it on to try again.",
        data: { variant: "error" },
      });
    },
    [addToast, notifyBackgroundBlockedCamera, onChoiceRef, roomInstance],
  );

  /**
   * Re-opens the camera behind a track that is on. If a background effect is
   * active and the track somehow lost its processor, republish through
   * `enableCamera` rather than calling bare `restartTrack()`.
   */
  const restartCameraOrTurnOff = React.useCallback(
    async (track: LocalVideoTrack, reason: "rotation" | "foreground") => {
      try {
        const effectActive = isBackgroundEffectActive(backgroundRef.current?.getSelection());
        if (effectActive && !track.getProcessor?.()) {
          await enableCamera();
        } else {
          await track.restartTrack();
        }
      } catch (err) {
        await disableCameraAfterFailure(reason, err);
      }
    },
    [backgroundRef, disableCameraAfterFailure, enableCamera],
  );

  const refreshVideoDevices = React.useCallback(
    () =>
      enqueueUserAction(async () => {
        try {
          if (!navigator.mediaDevices?.enumerateDevices) return;
          const devices = await navigator.mediaDevices.enumerateDevices();
          const uniqueDevices = getConcreteMediaDevices(devices, "videoinput");
          setVideoDevices(uniqueDevices);

          const refreshedSelection = resolveRefreshedMediaDeviceSelection({
            selectedDeviceId: currentVideoDeviceIdRef.current,
            activeDeviceId: roomInstance?.getActiveDevice("videoinput"),
            devices: uniqueDevices,
            hasUnexposedDevices: hasUnexposedMediaDevices(devices, "videoinput"),
          });
          if (refreshedSelection.selectedDeviceId !== currentVideoDeviceIdRef.current) {
            currentVideoDeviceIdRef.current = refreshedSelection.selectedDeviceId;
            setCurrentVideoDeviceId(refreshedSelection.selectedDeviceId);
          }

          // Also while the camera is off: clear a stored constraint naming a
          // device that was unplugged so turning the camera on does not fail.
          // Skip live device switching when 0 cameras remain so we don't fire a
          // guaranteed NotFoundError + duplicate "Camera disconnected" toast.
          if (
            roomInstance &&
            refreshedSelection.shouldSwitchToDefault &&
            (uniqueDevices.length > 0 || !roomInstance.localParticipant.isCameraEnabled)
          ) {
            try {
              await switchCamera(roomInstance, undefined);
            } catch (err) {
              if (unmountedRef.current) return;
              logError("[Meeting] Failed to recover camera after device change:", err);
              addToast({
                title: "Camera disconnected",
                description:
                  "Could not switch to the system camera. Reconnect a camera and try again.",
                data: { variant: "error" },
              });
              return;
            }
          }

          // Restore a camera that went off only because its device went away.
          if (roomInstance && cameraLostRef.current && uniqueDevices.length > 0) {
            cameraLostRef.current = false;
            try {
              await enableCamera();
              emitMeetingEntryDiagnostic("local_camera_device_restored");
              addToast({
                title: "Camera back on",
                description: "A camera was connected, so your video is on again.",
                data: { variant: "info" },
              });
            } catch (err) {
              cameraIntentOnRef.current = false;
              if (err instanceof BackgroundProcessorError) {
                onChoiceRef.current?.({ videoEnabled: false });
                notifyBackgroundBlockedCamera(err);
              } else {
                logError("[Meeting] Failed to restore camera after device change:", err);
              }
            }
          }
        } catch (err) {
          logError("[Meeting] Failed to enumerate video devices:", err);
        }
      }),
    [addToast, enableCamera, enqueueUserAction, notifyBackgroundBlockedCamera, onChoiceRef, roomInstance],
  );

  // Track hardware unplug vs user mute, and restore desired camera intent
  // after full LiveKit reconnects once the page is visible.
  React.useEffect(() => {
    if (!roomInstance) return;
    if (roomInstance.localParticipant.isCameraEnabled) {
      cameraIntentOnRef.current = true;
    }
    const deviceLoss = watchLocalDeviceLoss(roomInstance, Track.Source.Camera);
    let cancelReconnectRestore = () => {};

    const handleLocalTrackPublished = (publication: TrackPublication) => {
      if (publication.source !== Track.Source.Camera) return;
      if (!publication.isMuted) cameraIntentOnRef.current = true;
    };

    const handleTrackUnmuted = (publication: TrackPublication, participant: Participant) => {
      if (participant !== roomInstance.localParticipant || publication.source !== Track.Source.Camera) return;
      cameraIntentOnRef.current = true;
    };

    const handleTrackMuted = (publication: TrackPublication, participant: Participant) => {
      if (participant !== roomInstance.localParticipant || publication.source !== Track.Source.Camera) return;
      if (!deviceLoss.lost) {
        cameraIntentOnRef.current = false;
        return;
      }
      if (cameraLostRef.current) return;
      cameraLostRef.current = true;
      emitMeetingEntryDiagnostic("local_camera_device_lost");
      addToast({
        title: "Camera disconnected",
        description: "Your video is off. It turns back on when a camera is connected.",
        data: { variant: "error" },
      });
    };

    const handleReconnected = () => {
      if (!cameraIntentOnRef.current || roomInstance.localParticipant.isCameraEnabled) return;
      cancelReconnectRestore();
      cancelReconnectRestore = whenPageVisible(
        () =>
          void enqueueUserAction(async () => {
            if (!cameraIntentOnRef.current || roomInstance.localParticipant.isCameraEnabled) return;
            try {
              await enableCamera();
              cameraLostRef.current = false;
              emitMeetingEntryDiagnostic("local_camera_device_restored");
            } catch (err) {
              await disableCameraAfterFailure("reconnect", err);
            }
          }),
      );
    };

    roomInstance
      .on(RoomEvent.LocalTrackPublished, handleLocalTrackPublished)
      .on(RoomEvent.TrackUnmuted, handleTrackUnmuted)
      .on(RoomEvent.TrackMuted, handleTrackMuted)
      .on(RoomEvent.Reconnected, handleReconnected);
    return () => {
      cancelReconnectRestore();
      roomInstance
        .off(RoomEvent.LocalTrackPublished, handleLocalTrackPublished)
        .off(RoomEvent.TrackUnmuted, handleTrackUnmuted)
        .off(RoomEvent.TrackMuted, handleTrackMuted)
        .off(RoomEvent.Reconnected, handleReconnected);
      deviceLoss.dispose();
    };
  }, [addToast, disableCameraAfterFailure, enableCamera, enqueueUserAction, roomInstance]);

  // Answer the join's initial camera publish outcome, retrying hidden-page
  // permission refusals once the page becomes visible.
  React.useEffect(() => {
    if (!roomInstance) return;

    const reportedErrors = new WeakSet<Error>();
    const reportCameraFailure = (error: Error) => {
      if (reportedErrors.has(error)) return;
      reportedErrors.add(error);
      if (error instanceof BackgroundProcessorError) {
        cameraIntentOnRef.current = false;
        notifyBackgroundBlockedCamera(error, "Joined with camera off");
        return;
      }
      addToast({
        title: "Joined with camera off",
        description:
          "The selected camera could not start. Choose another camera, then turn video on.",
        data: { variant: "error" },
      });
    };

    let initialSettled = !initialMedia;
    let disposed = false;
    let cancelRetry = () => {};
    void initialMedia?.then(({ videoError, wasHidden }) => {
      if (disposed) return;
      initialSettled = true;
      const participant = roomInstance.localParticipant;
      let outcome = initialCameraOutcomes.get(initialMedia);
      if (outcome === undefined) {
        outcome = "answered";
        if (videoError instanceof Error && !participant.isCameraEnabled) {
          const isHiddenPermissionRefusal =
            !(videoError instanceof BackgroundProcessorError) &&
            MediaDeviceFailure.getFailure(videoError) === MediaDeviceFailure.PermissionDenied &&
            (wasHidden ?? !isPageVisible());
          if (isHiddenPermissionRefusal) {
            outcome = "retry-owed";
          } else {
            reportCameraFailure(videoError);
          }
        }
        initialCameraOutcomes.set(initialMedia, outcome);
      }
      if (outcome !== "retry-owed" || !(videoError instanceof Error)) return;
      cancelRetry = whenPageVisible(
        () =>
          void enqueueUserAction(async () => {
            initialCameraOutcomes.set(initialMedia, "answered");
            if (participant.isCameraEnabled) return;
            emitMeetingEntryDiagnostic("initial_camera_retry");
            try {
              await enableCamera();
            } catch (err) {
              reportCameraFailure(err instanceof Error ? err : videoError);
            }
          }),
      );
    });

    const handleMediaDevicesError = (error: Error, kind?: MediaDeviceKind) => {
      if (!initialSettled || explicitCameraActionsRef.current > 0) return;
      if (kind === "videoinput" || roomInstance.localParticipant.lastCameraError === error) {
        reportCameraFailure(error);
      }
    };

    const handleActiveDeviceChanged = (kind: MediaDeviceKind, deviceId: string) => {
      if (kind !== "videoinput") return;
      const nextDeviceId = deviceId === "default" ? undefined : deviceId;
      currentVideoDeviceIdRef.current = nextDeviceId;
      setCurrentVideoDeviceId(nextDeviceId);
    };

    roomInstance.on(RoomEvent.MediaDevicesError, handleMediaDevicesError);
    roomInstance.on(RoomEvent.ActiveDeviceChanged, handleActiveDeviceChanged);
    return () => {
      disposed = true;
      cancelRetry();
      roomInstance.off(RoomEvent.MediaDevicesError, handleMediaDevicesError);
      roomInstance.off(RoomEvent.ActiveDeviceChanged, handleActiveDeviceChanged);
    };
  }, [addToast, enableCamera, enqueueUserAction, initialMedia, notifyBackgroundBlockedCamera, roomInstance]);

  React.useEffect(() => {
    void refreshVideoDevices();
  }, [refreshVideoDevices]);

  React.useEffect(() => {
    if (!navigator.mediaDevices?.addEventListener) return;
    const handleDeviceChange = () => {
      void refreshVideoDevices();
    };
    navigator.mediaDevices.addEventListener("devicechange", handleDeviceChange);
    return () => {
      navigator.mediaDevices.removeEventListener("devicechange", handleDeviceChange);
    };
  }, [refreshVideoDevices]);

  React.useEffect(() => {
    if (!isCameraOn) return;
    const timeout = setTimeout(() => {
      void refreshVideoDevices();
    }, 500);
    return () => clearTimeout(timeout);
  }, [isCameraOn, refreshVideoDevices]);

  // Recover a WebKit camera track whose orientation failed to follow rotation.
  React.useEffect(() => {
    if (!roomInstance || typeof window === "undefined" || !isWebKit()) return;

    let timer: ReturnType<typeof setTimeout> | undefined;
    let lastViewportPortrait = window.innerHeight > window.innerWidth;

    const recoverIfStuck = () =>
      enqueueUserAction(async () => {
        const viewportPortrait = window.innerHeight > window.innerWidth;
        const track = getLocalCameraTrack(roomInstance);
        if (!track || track.isMuted) {
          // Always track viewport orientation even while muted so rotating back
          // after unmuting is still recognized as an orientation change.
          lastViewportPortrait = viewportPortrait;
          return;
        }

        const { width, height } = track.dimensions ?? rawCameraTrack(track)?.getSettings() ?? {};
        const decision = shouldRestartCameraAfterRotation({
          lastViewportPortrait,
          viewportPortrait,
          trackWidth: width,
          trackHeight: height,
        });
        lastViewportPortrait = decision.nextViewportPortrait;
        if (decision.restart) {
          await restartCameraOrTurnOff(track, "rotation");
        }
      });

    const handleOrientationChange = () => {
      clearTimeout(timer);
      timer = setTimeout(() => void recoverIfStuck(), ROTATION_SETTLE_MS);
    };

    window.addEventListener("orientationchange", handleOrientationChange);
    window.screen?.orientation?.addEventListener?.("change", handleOrientationChange);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("orientationchange", handleOrientationChange);
      window.screen?.orientation?.removeEventListener?.("change", handleOrientationChange);
    };
  }, [enqueueUserAction, restartCameraOrTurnOff, roomInstance]);

  // Re-open a camera the OS stopped while the page was backgrounded (e.g. iPadOS).
  React.useEffect(() => {
    if (!roomInstance || !needsForegroundCameraReacquire(getPlatformEnvironment())) return;
    const handleVisibilityChange = () => {
      if (document.visibilityState !== "visible") return;
      void enqueueUserAction(async () => {
        if (cameraLostRef.current) {
          cameraLostRef.current = false;
          try {
            await enableCamera();
            emitMeetingEntryDiagnostic("local_camera_device_restored");
          } catch (err) {
            await disableCameraAfterFailure("foreground", err);
          }
          return;
        }
        const track = getLocalCameraTrack(roomInstance);
        if (!track || track.isMuted) return;
        const raw = rawCameraTrack(track);
        if (raw.readyState !== "ended" && !raw.muted) return;
        await restartCameraOrTurnOff(track, "foreground");
      });
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => document.removeEventListener("visibilitychange", handleVisibilityChange);
  }, [disableCameraAfterFailure, enableCamera, enqueueUserAction, restartCameraOrTurnOff, roomInstance]);

  const handleSelectVideoDevice = React.useCallback(
    (deviceId: string | undefined) =>
      enqueueUserAction(async () => {
        if (!roomInstance || unmountedRef.current) return;
        const previous = currentVideoDeviceIdRef.current;
        if (deviceId === previous) return;
        explicitCameraActionsRef.current += 1;
        try {
          if (!(await switchCamera(roomInstance, deviceId))) {
            throw new Error("The browser did not activate the requested camera.");
          }
          if (unmountedRef.current) return;
          currentVideoDeviceIdRef.current = deviceId;
          setCurrentVideoDeviceId(deviceId);
          onChoiceRef.current?.({ videoDeviceId: deviceId });
        } catch (err) {
          if (unmountedRef.current) return;
          logError("[Meeting] Failed to switch camera:", err);
          const restored = await switchCamera(roomInstance, previous).catch(() => false);
          if (unmountedRef.current) return;
          if (restored) {
            currentVideoDeviceIdRef.current = previous;
            setCurrentVideoDeviceId(previous);
          } else {
            cameraIntentOnRef.current = false;
            await roomInstance.localParticipant.setCameraEnabled(false).catch(() => undefined);
            onChoiceRef.current?.({ videoEnabled: false });
          }
          addToast({
            title: "Camera switch failed",
            description: restored
              ? "Could not switch to the selected camera, so you're still on the previous one."
              : "Could not switch to the selected camera, and the previous one stopped. Turn your camera on to try again.",
            data: { variant: "error" },
          });
        } finally {
          explicitCameraActionsRef.current -= 1;
        }
      }),
    [addToast, enqueueUserAction, onChoiceRef, roomInstance],
  );

  const handleToggleCamera = React.useCallback(
    () =>
      enqueueUserAction(async () => {
        if (!roomInstance || unmountedRef.current) return;
        const lp = roomInstance.localParticipant;
        const nextEnabled = !lp.isCameraEnabled;
        if (!nextEnabled) {
          cameraLostRef.current = false;
          cameraIntentOnRef.current = false;
        } else if (initialMedia) {
          // Wait briefly for any in-flight initial camera publish (bounded so a
          // slow MediaPipe download never wedges toggling the camera).
          await Promise.race([
            initialMedia.catch(() => undefined),
            new Promise<void>((resolve) => setTimeout(resolve, 5_000)),
          ]);
          if (unmountedRef.current) return;
          if (lp.isCameraEnabled) {
            cameraIntentOnRef.current = true;
            onChoiceRef.current?.({ videoEnabled: true });
            return;
          }
        }

        try {
          if (!nextEnabled) {
            explicitCameraActionsRef.current += 1;
            try {
              await lp.setCameraEnabled(false);
            } finally {
              explicitCameraActionsRef.current -= 1;
            }
          } else {
            await enableCamera();
            cameraLostRef.current = false;
            cameraIntentOnRef.current = true;
          }
          onChoiceRef.current?.({ videoEnabled: nextEnabled });
        } catch (err) {
          if (unmountedRef.current) return;
          if (err instanceof BackgroundProcessorError) {
            notifyBackgroundBlockedCamera(err);
            return;
          }
          logError("[Meeting] Failed to toggle camera:", err);
          addToast({
            title: "Camera toggle failed",
            description: "Could not update your camera. Please try again.",
            data: { variant: "error" },
          });
        }
      }),
    [addToast, enableCamera, enqueueUserAction, initialMedia, notifyBackgroundBlockedCamera, onChoiceRef, roomInstance],
  );

  return {
    videoDevices,
    currentVideoDeviceId,
    refreshVideoDevices,
    handleSelectVideoDevice,
    handleToggleCamera,
  };
}
