import * as React from "react";
import {
  ConnectionState,
  MediaDeviceFailure,
  RoomEvent,
  Track,
  TrackEvent,
  type LocalAudioTrack,
  type Participant,
  type Room,
  type TrackPublication,
} from "livekit-client";
import type { useToast } from "@orbmeet/ui/react";
import { logWarn } from "@/lib/logger";
import {
  MicrophoneController,
  type GestureAudioCapture,
  type MicrophoneFailure,
} from "@/modules/meetings/client/audio/microphone-controller";
import {
  MicrophoneInterruption,
  type AudioSessionState,
} from "@/modules/meetings/client/audio/microphone-interruption";
import { emitMeetingEntryDiagnostic } from "@/modules/meetings/client/entry/diagnostics";
import { useCommittedRef } from "@orbmeet/ui/react";
import { watchLocalDeviceLoss } from "@/modules/meetings/client/local-device-loss";
import {
  InitialMeetingMediaContext,
  type InitialMeetingMediaResult,
} from "@/modules/meetings/client/initial-meeting-media";
import { getAudioCaptureOptions } from "@/modules/meetings/client/media-quality";
import type { MediaOperationQueue } from "@/modules/meetings/client/media-operation-queue";
import { isPageVisible, whenPageVisible } from "@/modules/meetings/client/page-visibility";

interface UseMeetingMicrophoneParams {
  roomInstance: Room | undefined;
  code: string;
  addToast: ReturnType<typeof useToast>["add"];
  /** Shared audio queue so mic toggles and mic device switches never interleave. */
  operationQueue?: MediaOperationQueue;
  /** The participant chose to mute or unmute. */
  onChoice?: (choice: { audioEnabled: boolean }) => void;
}

function errorName(error: unknown): string | undefined {
  return error instanceof Error ? error.name : undefined;
}

function errorMessage(error: unknown): string | undefined {
  return error instanceof Error ? error.message : undefined;
}

function getDeviceFailure(error: Error): MediaDeviceFailure | undefined {
  return MediaDeviceFailure.getFailure(error);
}

/** WebKit's Audio Session API: where the platform's interruptions show. */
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

const FAILURE_TOASTS: Record<
  MicrophoneFailure,
  { title: string; fallback: string }
> = {
  enable: {
    title: "Could not unmute",
    fallback: "The microphone state could not be updated.",
  },
  disable: {
    title: "Could not mute",
    fallback: "The microphone state could not be updated.",
  },
};

const initialMicrophoneOutcomes = new WeakMap<Promise<InitialMeetingMediaResult>, "answered" | "retry-owed">();

function reportInitialMicrophoneFailure(
  error: Error,
  callbacks: Pick<UseMeetingMicrophoneParams, "addToast" | "code">,
  wasHidden: boolean,
): "answered" | "retry-owed" {
  const failure = getDeviceFailure(error);
  emitMeetingEntryDiagnostic("initial_microphone_publish_failed", {
    code: callbacks.code,
    failure,
    errorName: error.name,
    errorMessage: error.message,
    pageVisible: !wasHidden,
  });

  if (failure === MediaDeviceFailure.PermissionDenied && wasHidden) return "retry-owed";

  callbacks.addToast({
    title: "Joined with microphone off",
    description:
      "The selected microphone could not start. Choose another microphone, then unmute.",
    data: { variant: "error" },
  });
  return "answered";
}

/**
 * Initiates `getUserMedia` synchronously inside a user click handler when no
 * live published microphone track exists yet, preserving WebKit's
 * `UserGestureIndicator::currentUserGesture()` (`isUserGesturePriviledged`).
 */
function startGestureAudioCaptureIfNeeded(room: Room): GestureAudioCapture | undefined {
  const existingTrack = room.localParticipant.getTrackPublication(Track.Source.Microphone)?.track;
  if (existingTrack && existingTrack.mediaStreamTrack?.readyState === "live") {
    return undefined;
  }
  if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
    return undefined;
  }
  const activeDeviceId = room.getActiveDevice("audioinput");
  const deviceId = activeDeviceId && activeDeviceId !== "default" ? activeDeviceId : undefined;
  const constraints = getAudioCaptureOptions(deviceId);
  const audioConstraints: MediaTrackConstraints = {
    ...(constraints.autoGainControl !== undefined ? { autoGainControl: constraints.autoGainControl } : {}),
    ...(constraints.channelCount !== undefined ? { channelCount: constraints.channelCount } : {}),
    ...(constraints.echoCancellation !== undefined ? { echoCancellation: constraints.echoCancellation } : {}),
    ...(constraints.noiseSuppression !== undefined ? { noiseSuppression: constraints.noiseSuppression } : {}),
    ...(deviceId ? { deviceId: { ideal: deviceId } } : {}),
  };
  return {
    stream: navigator.mediaDevices.getUserMedia({ audio: audioConstraints }),
    constraints,
  };
}

/**
 * Binds `MicrophoneController` and `MicrophoneInterruption` to React and LiveKit.
 */
export function useMeetingMicrophone({
  roomInstance,
  code,
  addToast,
  operationQueue,
  onChoice,
}: UseMeetingMicrophoneParams) {
  const [, bumpRenderVersion] = React.useReducer((version: number) => version + 1, 0);
  const [controller, setController] = React.useState<MicrophoneController | null>(null);
  const [interruption, setInterruption] = React.useState<MicrophoneInterruption | null>(null);
  const initialMedia = React.useContext(InitialMeetingMediaContext);
  const initialMediaRef = useCommittedRef(initialMedia);

  const callbacksRef = useCommittedRef({ addToast, code, onChoice });

  React.useEffect(() => {
    if (!roomInstance) {
      setController(null);
      return;
    }

    const participant = roomInstance.localParticipant;
    const waitForInitialMedia = async () => {
      const pending = initialMediaRef.current;
      if (!pending) return;
      await Promise.race([
        pending.catch(() => undefined),
        new Promise<void>((resolve) => setTimeout(resolve, 5_000)),
      ]);
    };
    const next = new MicrophoneController(
      participant,
      participant.isMicrophoneEnabled ? "on" : "off",
      {
        queue: operationQueue,
        waitForInitialMedia,
        onStateChange: bumpRenderVersion,
        onFailure: (failure, error) => {
          logWarn(`[Meeting] Microphone ${failure} failed:`, error);
          emitMeetingEntryDiagnostic("local_mic_failure", {
            code: callbacksRef.current.code,
            failure,
            errorName: errorName(error),
            errorMessage: errorMessage(error),
          });
          const copy = FAILURE_TOASTS[failure];
          callbacksRef.current.addToast({
            title: copy.title,
            description: errorMessage(error) ?? copy.fallback,
            data: { variant: "error" },
          });
        },
        onDeviceLost: () => {
          emitMeetingEntryDiagnostic("local_mic_device_lost", { code: callbacksRef.current.code });
          callbacksRef.current.addToast({
            title: "Microphone disconnected",
            description: "You're muted. Your microphone turns back on when one is connected.",
            data: { variant: "error" },
          });
        },
      },
    );

    setController(next);
    return () => {
      next.dispose();
      setController(null);
    };
  }, [callbacksRef, initialMediaRef, operationQueue, roomInstance]);

  React.useEffect(() => {
    if (!roomInstance || !controller) return;
    const deviceLoss = watchLocalDeviceLoss(roomInstance, Track.Source.Microphone);

    const handleTrackMuteChanged = (
      publication: TrackPublication,
      participant: Participant,
    ) => {
      if (
        participant !== roomInstance.localParticipant ||
        publication.source !== Track.Source.Microphone
      ) {
        return;
      }
      controller.syncFromPort(deviceLoss.lost ? "device-lost" : undefined);
    };

    const handleLocalPublicationChanged = (publication: TrackPublication) => {
      handleTrackMuteChanged(publication, roomInstance.localParticipant);
    };

    let cancelReconnectDrive = () => {};
    const handleReconnected = () => {
      cancelReconnectDrive();
      cancelReconnectDrive = whenPageVisible(() => controller.driveToIntent());
    };

    roomInstance
      .on(RoomEvent.TrackMuted, handleTrackMuteChanged)
      .on(RoomEvent.TrackUnmuted, handleTrackMuteChanged)
      .on(RoomEvent.LocalTrackPublished, handleLocalPublicationChanged)
      .on(RoomEvent.Reconnected, handleReconnected);
    controller.syncFromPort();
    return () => {
      cancelReconnectDrive();
      roomInstance
        .off(RoomEvent.TrackMuted, handleTrackMuteChanged)
        .off(RoomEvent.TrackUnmuted, handleTrackMuteChanged)
        .off(RoomEvent.LocalTrackPublished, handleLocalPublicationChanged)
        .off(RoomEvent.Reconnected, handleReconnected);
      deviceLoss.dispose();
    };
  }, [roomInstance, controller]);

  React.useEffect(() => {
    if (!roomInstance || !controller) return;

    const handleMediaDevicesError = (error: Error, kind?: MediaDeviceKind) => {
      const microphoneError = roomInstance.localParticipant.lastMicrophoneError;
      const isLikelyMicrophone =
        kind === "audioinput" ||
        Boolean(microphoneError && microphoneError === error);

      emitMeetingEntryDiagnostic("media_devices_error", {
        code: callbacksRef.current.code,
        failure: getDeviceFailure(error),
        kind: isLikelyMicrophone ? "audioinput" : kind ?? "unknown",
        errorName: error.name,
        errorMessage: error.message,
      });
    };

    const handleLocalAudioSilence = () => {
      if (!controller.intentOn) return;
      emitMeetingEntryDiagnostic("local_audio_silence_detected", { code: callbacksRef.current.code });
    };

    roomInstance.on(RoomEvent.MediaDevicesError, handleMediaDevicesError);
    roomInstance.on(RoomEvent.LocalAudioSilenceDetected, handleLocalAudioSilence);
    return () => {
      roomInstance.off(RoomEvent.MediaDevicesError, handleMediaDevicesError);
      roomInstance.off(RoomEvent.LocalAudioSilenceDetected, handleLocalAudioSilence);
    };
  }, [callbacksRef, roomInstance, controller]);

  React.useEffect(() => {
    if (!roomInstance || !controller) return;

    const participant = roomInstance.localParticipant;
    const microphoneTrack = () => {
      const track = participant.getTrackPublication(Track.Source.Microphone)?.track;
      return track && track.kind === Track.Kind.Audio ? (track as LocalAudioTrack) : undefined;
    };

    const next = new MicrophoneInterruption(
      {
        intentOn: () => controller.intentOn,
        busy: () => controller.pending || roomInstance.state !== ConnectionState.Connected,
        observe: () => {
          const track = microphoneTrack();
          return {
            trackMuted: track ? track.mediaStreamTrack.muted : null,
            trackEnded: track ? track.mediaStreamTrack.readyState === "ended" : false,
            upstreamPaused: track?.isUpstreamPaused ?? false,
            audioSession: readAudioSessionState(),
          };
        },
        pageVisible: isPageVisible,
        restart: (trigger) => controller.restartCapture({ force: trigger === "explicit" }),
      },
      {
        onStateChange: bumpRenderVersion,
        onDiagnostic: (diagnostic) => {
          const currentCode = callbacksRef.current.code;
          switch (diagnostic.event) {
            case "interrupted":
              emitMeetingEntryDiagnostic("local_mic_interrupted", {
                code: currentCode,
                cause: diagnostic.cause,
                trackMuted: diagnostic.observation.trackMuted,
                trackEnded: diagnostic.observation.trackEnded,
                upstreamPaused: diagnostic.observation.upstreamPaused,
                audioSession: diagnostic.observation.audioSession ?? "unsupported",
              });
              return;
            case "resume_failed":
              emitMeetingEntryDiagnostic("local_mic_resume_failed", {
                code: currentCode,
                trigger: diagnostic.trigger,
                attempts: diagnostic.attempts,
                errorName: errorName(diagnostic.error),
                errorMessage: errorMessage(diagnostic.error),
              });
              return;
            case "resumed":
              emitMeetingEntryDiagnostic("local_mic_resumed", {
                code: currentCode,
                via: diagnostic.via,
                cause: diagnostic.cause,
                trigger: diagnostic.trigger ?? undefined,
                attempts: diagnostic.attempts,
                interruptedForMs: diagnostic.interruptedForMs,
              });
              return;
          }
        },
      },
    );

    let boundLocalTrack: LocalAudioTrack | null = null;
    let boundMediaTrack: MediaStreamTrack | null = null;
    const unbindMediaTrack = () => {
      if (!boundMediaTrack) return;
      boundMediaTrack.removeEventListener("mute", check);
      boundMediaTrack.removeEventListener("unmute", check);
      boundMediaTrack.removeEventListener("ended", check);
      boundMediaTrack = null;
    };
    const unbindLocalTrack = () => {
      if (!boundLocalTrack) return;
      boundLocalTrack.off(TrackEvent.Restarted, check);
      boundLocalTrack.off(TrackEvent.UpstreamPaused, check);
      boundLocalTrack.off(TrackEvent.UpstreamResumed, check);
      boundLocalTrack = null;
    };
    const bindTracks = () => {
      const local = microphoneTrack() ?? null;
      if (local !== boundLocalTrack) {
        unbindLocalTrack();
        boundLocalTrack = local;
        if (boundLocalTrack) {
          boundLocalTrack.on(TrackEvent.Restarted, check);
          boundLocalTrack.on(TrackEvent.UpstreamPaused, check);
          boundLocalTrack.on(TrackEvent.UpstreamResumed, check);
        }
      }
      const current = local?.mediaStreamTrack ?? null;
      if (current === boundMediaTrack) return;
      unbindMediaTrack();
      boundMediaTrack = current;
      if (boundMediaTrack) {
        boundMediaTrack.addEventListener("mute", check);
        boundMediaTrack.addEventListener("unmute", check);
        boundMediaTrack.addEventListener("ended", check);
      }
    };

    const check = () => {
      bindTracks();
      next.check();
    };
    const handleLocalTrackChanged = (publication: TrackPublication, owner?: Participant) => {
      if (owner && owner !== participant) return;
      if (publication.source === Track.Source.Microphone) check();
    };
    const handleLocalPublication = (publication: TrackPublication) => {
      handleLocalTrackChanged(publication, participant);
    };
    const handleActiveDeviceChanged = (kind: MediaDeviceKind) => {
      if (kind === "audioinput") check();
    };
    const audioSession = getAudioSession();

    audioSession?.addEventListener("statechange", check);
    document.addEventListener("visibilitychange", check);
    roomInstance
      .on(RoomEvent.TrackMuted, handleLocalTrackChanged)
      .on(RoomEvent.TrackUnmuted, handleLocalTrackChanged)
      .on(RoomEvent.LocalTrackPublished, handleLocalPublication)
      .on(RoomEvent.LocalTrackUnpublished, handleLocalPublication)
      .on(RoomEvent.ActiveDeviceChanged, handleActiveDeviceChanged)
      .on(RoomEvent.Reconnected, check);
    setInterruption(next);
    check();

    return () => {
      unbindLocalTrack();
      unbindMediaTrack();
      audioSession?.removeEventListener("statechange", check);
      document.removeEventListener("visibilitychange", check);
      roomInstance
        .off(RoomEvent.TrackMuted, handleLocalTrackChanged)
        .off(RoomEvent.TrackUnmuted, handleLocalTrackChanged)
        .off(RoomEvent.LocalTrackPublished, handleLocalPublication)
        .off(RoomEvent.LocalTrackUnpublished, handleLocalPublication)
        .off(RoomEvent.ActiveDeviceChanged, handleActiveDeviceChanged)
        .off(RoomEvent.Reconnected, check);
      next.dispose();
      setInterruption(null);
    };
  }, [callbacksRef, controller, roomInstance]);

  const intentOn = controller?.intentOn ?? false;
  const isMicPending = controller?.pending ?? false;
  React.useEffect(() => {
    interruption?.check();
  }, [interruption, intentOn, isMicPending]);

  React.useEffect(() => {
    if (!roomInstance || !controller || !initialMedia) return;
    let disposed = false;
    let cleanup = () => {};
    void initialMedia.then(({ audioError, wasHidden }) => {
      if (disposed) return;
      let outcome = initialMicrophoneOutcomes.get(initialMedia);
      if (outcome === undefined) {
        outcome =
          audioError instanceof Error && !roomInstance.localParticipant.isMicrophoneEnabled
            ? reportInitialMicrophoneFailure(audioError, callbacksRef.current, wasHidden ?? !isPageVisible())
            : "answered";
        initialMicrophoneOutcomes.set(initialMedia, outcome);
      }
      if (outcome !== "retry-owed") return;
      cleanup = whenPageVisible(() => {
        initialMicrophoneOutcomes.set(initialMedia, "answered");
        emitMeetingEntryDiagnostic("initial_microphone_retry", { code: callbacksRef.current.code });
        controller.setIntent("on");
      });
    });
    return () => {
      disposed = true;
      cleanup();
    };
  }, [callbacksRef, controller, initialMedia, roomInstance]);

  const resumeMicrophone = React.useCallback(() => {
    interruption?.resumeFromUserGesture();
  }, [interruption]);

  const checkInterruption = React.useCallback(() => {
    interruption?.check();
  }, [interruption]);

  const restoreMicAfterDeviceLoss = React.useCallback(() => {
    if (!controller?.restoreAfterDeviceLoss()) return;
    emitMeetingEntryDiagnostic("local_mic_device_restored", { code: callbacksRef.current.code });
    callbacksRef.current.addToast({
      title: "Microphone back on",
      description: "A microphone was connected, so you're unmuted again.",
      data: { variant: "info" },
    });
  }, [callbacksRef, controller]);

  const handleToggleMic = React.useCallback(() => {
    if (!controller || !roomInstance) return;
    const gestureCapture = controller.intentOn ? undefined : startGestureAudioCaptureIfNeeded(roomInstance);
    controller.toggle(gestureCapture);
    callbacksRef.current.onChoice?.({ audioEnabled: controller.intentOn });
  }, [callbacksRef, controller, roomInstance]);

  return {
    isMicOn: controller?.intentOn ?? false,
    isMicPending: controller?.pending ?? false,
    micInterruption: interruption?.interruptionCause ?? null,
    resumeMic: resumeMicrophone,
    checkInterruption,
    restoreMicAfterDeviceLoss,
    handleToggleMic,
  };
}
