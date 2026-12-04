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
import { logError } from "@/lib/logger";
import type { useToast } from "@orbmeet/ui/react";
import {
  getCameraCaptureOptions,
  getCameraPublishOptions,
  isWebKit,
} from "./media-quality";
import { shouldRestartCameraAfterRotation } from "./camera-rotation-recovery";
import {
  getConcreteMediaDevices,
  hasUnexposedMediaDevices,
  resolveRefreshedMediaDeviceSelection,
} from "./device-selection";
import { useCommittedRef } from "@orbmeet/ui/react";
import { MediaOperationQueue } from "./media-operation-queue";
import { watchLocalDeviceLoss } from "./local-device-loss";
import { emitMeetingEntryDiagnostic } from "./entry/diagnostics";
import { getPlatformEnvironment, needsForegroundCameraReacquire } from "@/lib/browser-capabilities";
import { InitialMeetingMediaContext, type InitialMeetingMediaResult } from "./initial-meeting-media";
import { isPageVisible, whenPageVisible } from "./page-visibility";

/**
 * What each join's first camera still owes the joiner, kept across rebuilds of
 * the view: a failure is reported once, by the first view to see it; a camera
 * refused to a hidden page is asked for again once the page shows, by
 * whichever view is mounted then. Owed until that retry runs, so a view
 * rebuilt while the page is hidden takes the retry over rather than dropping it.
 */
const initialCameraOutcomes = new WeakMap<Promise<InitialMeetingMediaResult>, "answered" | "retry-owed">();

// iOS rotates an active camera capture lazily — and some WebKit versions not
// at all — so after a device rotation the published frames can stay in the old
// orientation. Give the OS this long to catch up on its own before checking.
const ROTATION_SETTLE_MS = 1500;

/**
 * Point the camera at a device, or at the system's choice (`undefined`).
 *
 * LiveKit owns the camera constraint: `switchActiveDevice` stores it in the
 * room's capture defaults, which every later capture merges in, and restarts
 * the published track on it. A camera that is off keeps the change pending
 * until it is turned on, so choosing a device never turns the camera on. The
 * system's choice is LiveKit's own default constraint, a non-exact
 * `"default"`, which replaces the exact device stored by an earlier choice.
 *
 * Resolves whether a chosen device is the one now capturing; the system's
 * choice has no device to compare, so it resolves true once applied.
 */
/**
 * Underlying camera capture behind `track`. When a background processor is
 * active, `track.mediaStreamTrack` is the processor's canvas output (which
 * stays `"live"` and unmuted), while `_mediaStreamTrack` is the real capture.
 */
function rawCameraTrack(track: LocalVideoTrack): MediaStreamTrack {
  return (track as unknown as { _mediaStreamTrack?: MediaStreamTrack })._mediaStreamTrack ?? track.mediaStreamTrack;
}

async function switchCamera(room: Room, deviceId: string | undefined): Promise<boolean> {
  const switched = await room.switchActiveDevice("videoinput", deviceId ?? "default", Boolean(deviceId));
  return deviceId === undefined || switched;
}

export function useMeetingCamera({
  roomInstance,
  isCameraOn,
  initialVideoDeviceId,
  addToast,
  onChoice,
}: {
  roomInstance: Room | undefined;
  isCameraOn: boolean;
  initialVideoDeviceId: string | undefined;
  addToast: ReturnType<typeof useToast>["add"];
  /** A camera choice the participant made and LiveKit applied. */
  onChoice?: (choice: { videoEnabled: boolean } | { videoDeviceId: string | undefined }) => void;
}) {
  const [videoDevices, setVideoDevices] = React.useState<MediaDeviceInfo[]>([]);
  const [currentVideoDeviceId, setCurrentVideoDeviceId] = React.useState<string | undefined>(initialVideoDeviceId);
  // Ref keeps the latest device ID available inside refreshVideoDevices without
  // making it a dep — preventing spurious re-creations on every device switch.
  const currentVideoDeviceIdRef = React.useRef<string | undefined>(initialVideoDeviceId);
  const userActionQueueRef = React.useRef(new MediaOperationQueue());
  const refreshGenerationRef = React.useRef(0);
  const onChoiceRef = useCommittedRef(onChoice);
  /** Off only because its device went away; nobody chose it. */
  const cameraLostRef = React.useRef(false);
  /** Desired camera state across LiveKit full reconnects (`LocalTrackUnpublished` does not clear it). */
  const cameraIntentOnRef = React.useRef(isCameraOn);
  /** Suppresses the generic "Joined with camera off" toast while an explicit camera action owns its own error toast. */
  const explicitCameraActionsRef = React.useRef(0);
  const initialMedia = React.useContext(InitialMeetingMediaContext);

  // Device capture mutations are serialized. A second click or selection is
  // intent, not noise: queueing it means rapid toggle/toggle and switch/toggle
  // sequences settle in the order the user requested instead of silently
  // disappearing behind an in-flight browser permission or track restart.
  const enqueueUserAction = React.useCallback((action: () => Promise<void>) => {
    return userActionQueueRef.current.enqueue(action);
  }, []);

  const refreshVideoDevices = React.useCallback(() => enqueueUserAction(async () => {
    const generation = ++refreshGenerationRef.current;
    try {
      if (!navigator.mediaDevices?.enumerateDevices) return;
      const devices = await navigator.mediaDevices.enumerateDevices();
      if (generation !== refreshGenerationRef.current) return;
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

      // Also while the camera is off: the stored constraint still names the
      // device that is gone, and turning the camera on would ask for it.
      if (roomInstance && refreshedSelection.shouldSwitchToDefault) {
        try {
          await switchCamera(roomInstance, undefined);
        } catch (err) {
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

      // A camera is available again: bring back one that went off only with
      // its device. A camera anyone turned off stays off.
      if (roomInstance && cameraLostRef.current && uniqueDevices.length > 0) {
        cameraLostRef.current = false;
        explicitCameraActionsRef.current += 1;
        try {
          await roomInstance.localParticipant.setCameraEnabled(
            true,
            getCameraCaptureOptions(currentVideoDeviceIdRef.current),
            getCameraPublishOptions(),
          );
          emitMeetingEntryDiagnostic("local_camera_device_restored");
          addToast({
            title: "Camera back on",
            description: "A camera was connected, so your video is on again.",
            data: { variant: "info" },
          });
        } catch (err) {
          cameraIntentOnRef.current = false;
          logError("[Meeting] Failed to restore camera after device change:", err);
        } finally {
          explicitCameraActionsRef.current -= 1;
        }
      }
    } catch (err) {
      logError("[Meeting] Failed to enumerate video devices:", err);
    }
  }), [addToast, enqueueUserAction, roomInstance]);

  // LiveKit mutes a camera whose device ended and could not be replaced, and
  // that mute looks like anyone else's. Remember it as a loss, so the camera
  // comes back with a device, and say so now rather than leave a dark tile.
  // Also track desired camera intent across full reconnects: `LocalTrackUnpublished`
  // during `republishAllTracks` does not mean the user turned video off, so if
  // republishing failed (e.g. while backgrounded), restore the camera once the
  // page is visible on any platform.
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
      cancelReconnectRestore = whenPageVisible(() => void enqueueUserAction(async () => {
        if (!cameraIntentOnRef.current || roomInstance.localParticipant.isCameraEnabled) return;
        explicitCameraActionsRef.current += 1;
        try {
          await roomInstance.localParticipant.setCameraEnabled(
            true,
            getCameraCaptureOptions(currentVideoDeviceIdRef.current),
            getCameraPublishOptions(),
          );
          cameraLostRef.current = false;
          emitMeetingEntryDiagnostic("local_camera_device_restored");
        } catch (err) {
          logError("[Meeting] Failed to restore camera after reconnect:", err);
          cameraIntentOnRef.current = false;
          emitMeetingEntryDiagnostic("local_camera_restart_failed", {
            reason: "reconnect",
            errorName: err instanceof Error ? err.name : undefined,
          });
          addToast({
            title: "Camera stopped",
            description: "Your camera could not be reopened. Turn it on to try again.",
            data: { variant: "error" },
          });
        } finally {
          explicitCameraActionsRef.current -= 1;
        }
      }));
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
  }, [addToast, enqueueUserAction, roomInstance]);

  /**
   * Re-opens the camera behind a track that is on. LiveKit stops the old
   * capture before asking for the new one, so a refusal leaves a camera that
   * reads as on and sends nothing: turn it off instead, and say so.
   */
  const restartCameraOrTurnOff = React.useCallback(
    async (track: LocalVideoTrack, reason: "rotation" | "foreground") => {
      try {
        await track.restartTrack();
      } catch (err) {
        logError(`[Meeting] Failed to restart camera (${reason}):`, err);
        emitMeetingEntryDiagnostic("local_camera_restart_failed", {
          reason,
          errorName: err instanceof Error ? err.name : undefined,
        });
        cameraIntentOnRef.current = false;
        await roomInstance?.localParticipant.setCameraEnabled(false).catch(() => undefined);
        onChoiceRef.current?.({ videoEnabled: false });
        addToast({
          title: "Camera stopped",
          description: "Your camera could not be reopened. Turn it on to try again.",
          data: { variant: "error" },
        });
      }
    },
    [addToast, onChoiceRef, roomInstance],
  );

  React.useEffect(() => {
    if (!roomInstance) return;

    const reportedErrors = new WeakSet<Error>();
    const reportCameraFailure = (error: Error) => {
      if (reportedErrors.has(error)) return;
      reportedErrors.add(error);
      addToast({
        title: "Joined with camera off",
        description:
          "The selected camera could not start. Choose another camera, then turn video on.",
        data: { variant: "error" },
      });
    };

    // The join's own publish usually settles after this view mounted. Until
    // it has, a camera error is that publish's, and is answered from its
    // result: a camera refused to a page in the background (a rejoin while
    // the phone was locked) is asked for again when the page shows, as the
    // microphone is.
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
          if (MediaDeviceFailure.getFailure(videoError) === MediaDeviceFailure.PermissionDenied && (wasHidden ?? !isPageVisible())) {
            outcome = "retry-owed";
          } else {
            reportCameraFailure(videoError);
          }
        }
        initialCameraOutcomes.set(initialMedia, outcome);
      }
      if (outcome !== "retry-owed" || !(videoError instanceof Error)) return;
      cancelRetry = whenPageVisible(() => void enqueueUserAction(async () => {
        initialCameraOutcomes.set(initialMedia, "answered");
        if (participant.isCameraEnabled) return;
        emitMeetingEntryDiagnostic("initial_camera_retry");
        try {
          await participant.setCameraEnabled(
            true,
            getCameraCaptureOptions(currentVideoDeviceIdRef.current),
            getCameraPublishOptions(),
          );
        } catch (err) {
          reportCameraFailure(err instanceof Error ? err : videoError);
        }
      }));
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
  }, [addToast, enqueueUserAction, initialMedia, roomInstance]);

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

  // Refresh devices when camera is turned on
  React.useEffect(() => {
    if (isCameraOn) {
      const timeout = setTimeout(() => {
        void refreshVideoDevices();
      }, 500);
      return () => clearTimeout(timeout);
    }
  }, [isCameraOn, refreshVideoDevices]);

  // After a rotation settles, restart the capture only when the viewport
  // actually rotated and the track's orientation failed to follow it — see
  // `shouldRestartCameraAfterRotation` for the rotation-lock rationale. Modern
  // iOS usually rotates the pipeline itself, and restarting on top of that
  // would double the blink.
  React.useEffect(() => {
    if (!roomInstance) return;
    if (typeof window === "undefined" || !isWebKit()) return;

    let timer: ReturnType<typeof setTimeout> | undefined;
    let lastViewportPortrait = window.innerHeight > window.innerWidth;

    const recoverIfStuck = () => enqueueUserAction(async () => {
      const pub = roomInstance.localParticipant.getTrackPublication(Track.Source.Camera);
      const track = pub?.track as LocalVideoTrack | undefined;
      if (!track || track.isMuted) return;

      const viewportPortrait = window.innerHeight > window.innerWidth;

      const { width, height } = rawCameraTrack(track)?.getSettings() ?? {};
      const decision = shouldRestartCameraAfterRotation({
        lastViewportPortrait,
        viewportPortrait,
        trackWidth: width,
        trackHeight: height,
      });
      lastViewportPortrait = decision.nextViewportPortrait;
      if (!decision.restart) return;

      await restartCameraOrTurnOff(track, "rotation");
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

  // The system stops the camera of a page in the background. Returning to it,
  // re-open a camera that is meant to be on — where LiveKit will not.
  React.useEffect(() => {
    if (!roomInstance || !needsForegroundCameraReacquire(getPlatformEnvironment())) return;
    const handleVisibilityChange = () => {
      if (document.visibilityState !== "visible") return;
      void enqueueUserAction(async () => {
        if (cameraLostRef.current) {
          cameraLostRef.current = false;
          explicitCameraActionsRef.current += 1;
          try {
            await roomInstance.localParticipant.setCameraEnabled(
              true,
              getCameraCaptureOptions(currentVideoDeviceIdRef.current),
              getCameraPublishOptions(),
            );
            emitMeetingEntryDiagnostic("local_camera_device_restored");
          } catch (err) {
            cameraIntentOnRef.current = false;
            logError("[Meeting] Failed to restore camera on foreground:", err);
            emitMeetingEntryDiagnostic("local_camera_restart_failed", {
              reason: "foreground",
              errorName: err instanceof Error ? err.name : undefined,
            });
            addToast({
              title: "Camera stopped",
              description: "Your camera could not be reopened. Turn it on to try again.",
              data: { variant: "error" },
            });
          } finally {
            explicitCameraActionsRef.current -= 1;
          }
          return;
        }
        const track = roomInstance.localParticipant.getTrackPublication(Track.Source.Camera)?.track as
          | LocalVideoTrack
          | undefined;
        if (!track || track.isMuted) return;
        const raw = rawCameraTrack(track);
        if (raw.readyState !== "ended" && !raw.muted) return;
        await restartCameraOrTurnOff(track, "foreground");
      });
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => document.removeEventListener("visibilitychange", handleVisibilityChange);
  }, [addToast, enqueueUserAction, restartCameraOrTurnOff, roomInstance]);

  const handleSelectVideoDevice = React.useCallback(
    (deviceId: string | undefined) => enqueueUserAction(async () => {
      if (!roomInstance) return;
      if (deviceId === currentVideoDeviceIdRef.current) return;
      explicitCameraActionsRef.current += 1;
      try {
        if (!(await switchCamera(roomInstance, deviceId))) {
          throw new Error("The browser did not activate the requested camera.");
        }
        currentVideoDeviceIdRef.current = deviceId;
        setCurrentVideoDeviceId(deviceId);
        onChoiceRef.current?.({ videoDeviceId: deviceId });
      } catch (err) {
        logError("[Meeting] Failed to switch camera:", err);
        // LiveKit stops the working camera before opening the new one, so a
        // switch that fails (the camera is held by another app, which Windows
        // enforces, or was unplugged) leaves the track ended and still aimed
        // at the failed device. Point it back; if that fails too, the camera
        // is gone, and is shown off rather than as a frozen picture.
        const restored = await switchCamera(roomInstance, currentVideoDeviceIdRef.current).catch(() => false);
        if (!restored) {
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
    [roomInstance, addToast, enqueueUserAction, onChoiceRef],
  );

  const handleToggleCamera = React.useCallback(
    () => enqueueUserAction(async () => {
      if (!roomInstance) return;
      const lp = roomInstance.localParticipant;
      const nextEnabled = !lp.isCameraEnabled;
      // Turning it off is a choice: a camera plugged in later stays off. A
      // try to turn it on that fails changes nothing — the person still
      // wants video, so a camera plugged in later still brings it back.
      if (!nextEnabled) {
        cameraLostRef.current = false;
        cameraIntentOnRef.current = false;
      }

      explicitCameraActionsRef.current += 1;
      try {
        if (!nextEnabled) {
          await lp.setCameraEnabled(false);
        } else {
          await lp.setCameraEnabled(
            true,
            getCameraCaptureOptions(currentVideoDeviceIdRef.current),
            getCameraPublishOptions(),
          );
          cameraLostRef.current = false;
          cameraIntentOnRef.current = true;
        }
        onChoiceRef.current?.({ videoEnabled: nextEnabled });
      } catch (err) {
        logError("[Meeting] Failed to toggle camera:", err);
        addToast({
          title: "Camera toggle failed",
          description: "Could not update your camera. Please try again.",
          data: { variant: "error" },
        });
      } finally {
        explicitCameraActionsRef.current -= 1;
      }
    }),
    [roomInstance, addToast, enqueueUserAction, onChoiceRef],
  );

  return {
    videoDevices,
    currentVideoDeviceId,
    handleToggleCamera,
    handleSelectVideoDevice,
    refreshVideoDevices,
  };
}
