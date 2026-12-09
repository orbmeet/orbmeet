import * as React from "react";
import { useCommittedRef } from "@orbmeet/ui/react";
import {
  createLocalAudioTrack,
  createLocalTracks,
  type LocalAudioTrack,
  type LocalVideoTrack,
} from "livekit-client";
import { logError } from "@/lib/logger";
import { MediaResourceController } from "./media-resource-controller";
import { getConcreteTrackDeviceId } from "@/modules/meetings/client/device-selection";
import {
  getAudioCaptureOptions,
  getCameraPreviewTrackOptions,
} from "@/modules/meetings/client/media-quality";
import { rawCameraTrack } from "@/modules/meetings/client/camera-background";
import type { PreJoinMediaHandoff } from "@/modules/meetings/client/media-handoff";
import type { PreJoinDeviceAction } from "@/modules/meetings/client/pre-join-device-state";
import type { PreJoinBackground } from "@/modules/meetings/client/use-pre-join-background";

export function stopStream(stream: MediaStream) {
  stream.getTracks().forEach((track) => track.stop());
}

export interface PreJoinPreviewOptions {
  videoEnabled: boolean;
  audioEnabled: boolean;
  audioAvailable: boolean;
  isLoadingDevices: boolean;
  selectedVideoDevice: string | undefined;
  selectedAudioDevice: string | undefined;
  dispatch: React.Dispatch<PreJoinDeviceAction>;
  background: Pick<
    PreJoinBackground,
    "applyToPreview" | "releasePreview" | "detachPreview" | "isReadyForHandoff"
  >;
  /** Written with the current camera preview track, for the background picker. */
  previewTrackRef: React.RefObject<LocalVideoTrack | null>;
  /** Optional handoff container that carries live preview tracks into the live Room. */
  handoff?: PreJoinMediaHandoff;
  /** True only when PreJoinScreen is unmounting to enter `MeetingConnection`. */
  canHandoff?: () => boolean;
}

export interface PreJoinPreview {
  /** Callback ref for the `<video>` element the camera preview plays in. */
  previewVideo: (element: HTMLVideoElement | null) => void;
  localVideoTrack: LocalVideoTrack | null;
  audioPreviewTrack: MediaStreamTrack | null;
}

/**
 * Camera and microphone previews on the pre-join screen.
 *
 * - Keeps the preview `LocalAudioTrack` alive across pre-join mute toggles
 *   (muting in place via `track.mute()`/`track.unmute()`), so toggling mic on
 *   pre-join is instant and preserves WebKit's active-capture permission grant.
 * - Does not tear down the active camera or mic when an unrelated device is
 *   hot-plugged; only re-acquires when the selected device changes or the
 *   active track ends.
 * - On unmount into a live call (`canHandoff() === true`), detaches and stages
 *   the live tracks (including any active MediaPipe processor) into `handoff`
 *   so `MeetingConnection` publishes them directly with zero cold-start gap.
 */
export function usePreJoinPreview({
  videoEnabled,
  audioEnabled,
  audioAvailable,
  isLoadingDevices,
  selectedVideoDevice,
  selectedAudioDevice,
  dispatch,
  background,
  previewTrackRef,
  handoff,
  canHandoff,
}: PreJoinPreviewOptions): PreJoinPreview {
  const [videoElement, setVideoElement] = React.useState<HTMLVideoElement | null>(null);
  const [audioRecoveryKey, setAudioRecoveryKey] = React.useState(0);
  const [videoRecoveryKey, setVideoRecoveryKey] = React.useState(0);
  const { applyToPreview, releasePreview, detachPreview, isReadyForHandoff } = background;

  const handoffRef = useCommittedRef(handoff);
  const canHandoffRef = useCommittedRef(canHandoff);
  const audioEnabledRef = useCommittedRef(audioEnabled);
  const videoEnabledRef = useCommittedRef(videoEnabled);

  const shouldPreserveForHandoff = React.useCallback(
    () => Boolean(canHandoffRef.current?.() && handoffRef.current),
    [canHandoffRef, handoffRef],
  );

  // ── Audio preview track (LocalAudioTrack, only captured while mic is on) ──
  const audio = React.useMemo(
    () =>
      new MediaResourceController<LocalAudioTrack>(
        (track) => {
          track.stop();
          track.mediaStreamTrack?.stop();
        },
        (error) => logError("Audio cleanup failed:", error),
      ),
    [],
  );
  const audioState = React.useSyncExternalStore(audio.subscribe, audio.getSnapshot, audio.getSnapshot);
  const localAudioTrack = audioState.resource;

  React.useEffect(() => {
    if (!audioEnabled || !audioAvailable || isLoadingDevices) {
      audio.clear();
      return;
    }
    if (typeof window !== "undefined" && !window.isSecureContext) {
      dispatch({ type: "insecure-context", kind: "audio" });
      audio.clear();
      return;
    }

    void audio
      .acquire(() => createLocalAudioTrack(getAudioCaptureOptions(selectedAudioDevice)))
      .catch((error: unknown) => {
        if (audio.getSnapshot().phase !== "failed") return;
        logError("Failed to create audio preview track:", error);
        dispatch({ type: "capture-failed", kind: "audio", error });
      });

    return () => {
      if (shouldPreserveForHandoff()) return;
      audio.clear();
    };
  }, [
    audio,
    audioAvailable,
    audioEnabled,
    isLoadingDevices,
    selectedAudioDevice,
    audioRecoveryKey,
    dispatch,
    shouldPreserveForHandoff,
  ]);

  // If using system default mic and the OS default changes (e.g. AirPods
  // connected on pre-join), reopen the default track so we don't join on the
  // old built-in mic.
  React.useEffect(() => {
    if (selectedAudioDevice !== undefined || !localAudioTrack) return;
    if (!navigator.mediaDevices?.addEventListener || !navigator.mediaDevices?.enumerateDevices) return;
    const currentGroupId = localAudioTrack.mediaStreamTrack?.getSettings?.().groupId;
    const handleDeviceChange = () => {
      void navigator.mediaDevices
        .enumerateDevices()
        .then((devices) => {
          const defaultMic = devices.find((d) => d.kind === "audioinput" && d.deviceId === "default");
          if (defaultMic?.groupId && currentGroupId && defaultMic.groupId !== currentGroupId) {
            if (audio.getSnapshot().resource === localAudioTrack) {
              setAudioRecoveryKey((k) => k + 1);
            }
          }
        })
        .catch(() => undefined);
    };
    navigator.mediaDevices.addEventListener("devicechange", handleDeviceChange);
    return () => navigator.mediaDevices.removeEventListener("devicechange", handleDeviceChange);
  }, [audio, localAudioTrack, selectedAudioDevice]);

  // Re-acquire only if the active microphone hardware actually disappears/ends.
  React.useEffect(() => {
    const mediaTrack = localAudioTrack?.mediaStreamTrack;
    if (!mediaTrack) return;
    const handleEnded = () => {
      if (audio.getSnapshot().resource === localAudioTrack) {
        setAudioRecoveryKey((k) => k + 1);
      }
    };
    mediaTrack.addEventListener("ended", handleEnded, { once: true });
    return () => mediaTrack.removeEventListener("ended", handleEnded);
  }, [audio, localAudioTrack]);

  // ── Camera preview track (LocalVideoTrack) ──
  const camera = React.useMemo(
    () =>
      new MediaResourceController<LocalVideoTrack>(
        async (track) => {
          // Stop the raw hardware track immediately so exclusive-lock camera
          // drivers release before waiting on any queued MediaPipe teardown.
          try {
            rawCameraTrack(track)?.stop();
          } catch {
            // Ignore already-stopped track errors.
          }
          try {
            await releasePreview(track);
          } finally {
            const processedTrack = track.mediaStreamTrack;
            track.stop();
            processedTrack?.stop();
          }
        },
        (error) => logError("Camera cleanup failed:", error),
      ),
    [releasePreview],
  );
  const cameraState = React.useSyncExternalStore(camera.subscribe, camera.getSnapshot, camera.getSnapshot);
  const localVideoTrack = cameraState.resource;

  React.useLayoutEffect(() => {
    previewTrackRef.current = localVideoTrack;
  }, [localVideoTrack, previewTrackRef]);

  React.useEffect(() => {
    dispatch({ type: "preview-closed" });
    if (!videoEnabled || isLoadingDevices) {
      camera.clear();
      return;
    }
    if (typeof window !== "undefined" && !window.isSecureContext) {
      dispatch({ type: "insecure-context", kind: "video" });
      camera.clear();
      return;
    }

    void camera
      .acquire(async () => {
        const tracks = await createLocalTracks(getCameraPreviewTrackOptions(selectedVideoDevice));
        const track = tracks.find((candidate) => candidate.kind === "video") as LocalVideoTrack | undefined;
        for (const candidate of tracks) if (candidate !== track) candidate.stop();
        if (!track) throw new Error("Camera did not return a video track");
        return track;
      })
      .then((track) => {
        if (!track || camera.getSnapshot().resource !== track) return;
        dispatch({
          type: "preview-opened",
          deviceId: getConcreteTrackDeviceId(rawCameraTrack(track)) ?? selectedVideoDevice,
        });
        return applyToPreview(track, () => camera.getSnapshot().resource === track);
      })
      .catch((error: unknown) => {
        if (camera.getSnapshot().phase !== "failed") return;
        logError("Failed to create video track:", error);
        dispatch({ type: "capture-failed", kind: "video", error });
      });

    return () => {
      if (shouldPreserveForHandoff()) return;
      camera.clear();
    };
  }, [
    camera,
    videoEnabled,
    isLoadingDevices,
    selectedVideoDevice,
    videoRecoveryKey,
    applyToPreview,
    dispatch,
    shouldPreserveForHandoff,
  ]);

  // Re-acquire only if the active camera hardware actually ends.
  React.useEffect(() => {
    if (!localVideoTrack) return;
    const raw = rawCameraTrack(localVideoTrack);
    if (!raw) return;
    const handleEnded = () => {
      if (camera.getSnapshot().resource === localVideoTrack) {
        setVideoRecoveryKey((k) => k + 1);
      }
    };
    raw.addEventListener("ended", handleEnded, { once: true });
    return () => raw.removeEventListener("ended", handleEnded);
  }, [camera, localVideoTrack]);

  // Unmount handoff: transfer live tracks into `PreJoinMediaHandoff` when
  // entering `MeetingConnection`, or stop them cleanly otherwise.
  const handoffOrClearOnUnmount = React.useCallback(() => {
    const activeHandoff = handoffRef.current;
    if (canHandoffRef.current?.() && activeHandoff) {
      const handedAudio = audioEnabledRef.current ? audio.detach() : null;
      if (!handedAudio) audio.clear();
      const currentVideo = camera.getSnapshot().resource;
      // Only hand off video when camera is on AND any background effect has
      // completely finished applying. Otherwise drop the preview track and let
      // MeetingConnection initialize camera + effect cleanly (fail-closed).
      const handedVideo =
        videoEnabledRef.current && isReadyForHandoff(currentVideo) ? camera.detach() : null;
      if (handedVideo) detachPreview();
      else camera.clear();
      activeHandoff.stage({
        audioTrack: handedAudio,
        videoTrack: handedVideo,
      });
    } else {
      audio.clear();
      camera.clear();
    }
  }, [
    audio,
    audioEnabledRef,
    camera,
    canHandoffRef,
    detachPreview,
    handoffRef,
    isReadyForHandoff,
    videoEnabledRef,
  ]);

  React.useEffect(() => handoffOrClearOnUnmount, [handoffOrClearOnUnmount]);

  React.useEffect(() => {
    if (!localVideoTrack || !videoElement) return;
    localVideoTrack.attach(videoElement);
    return () => {
      localVideoTrack.detach(videoElement);
    };
  }, [localVideoTrack, videoElement]);

  const rawAudioTrack = localAudioTrack?.mediaStreamTrack ?? null;
  const audioPreviewTrack =
    audioEnabled && rawAudioTrack && rawAudioTrack.readyState === "live" ? rawAudioTrack : null;

  return { previewVideo: setVideoElement, localVideoTrack, audioPreviewTrack };
}
