import * as React from "react";
import type { LocalVideoTrack } from "livekit-client";
import { markMeetingEntryMetric } from "@/modules/meetings/client/entry-metrics";
import { MeetingMedia, type MeetingMediaSnapshot } from "./meeting-media";

export interface PreJoinDevicesView {
  previewVideo: (element: HTMLVideoElement | null) => void;
  localVideoTrack: LocalVideoTrack | null;
  audioPreviewTrack: MediaStreamTrack | null;
  isCameraMirrored: boolean;
  videoEnabled: boolean;
  audioEnabled: boolean;
  videoAvailable: boolean;
  audioAvailable: boolean;
  videoDevices: MediaDeviceInfo[];
  audioDevices: MediaDeviceInfo[];
  audioOutputDevices: MediaDeviceInfo[];
  isLoadingDevices: boolean;
  cameraStatus: MeetingMediaSnapshot["cameraStatus"];
  microphoneStatus: MeetingMediaSnapshot["microphoneStatus"];
  deviceNotice: MeetingMediaSnapshot["deviceNotice"];
  deviceNote: string | null;
  joinsSilent: boolean;
  selectedVideoDevice: string | undefined;
  selectedAudioDevice: string | undefined;
  selectedAudioOutputDevice: string | undefined;
  effectiveVideoDeviceId: string | undefined;
  effectiveAudioDeviceId: string | undefined;
  bgMode: MeetingMediaSnapshot["bgMode"];
  bgImagePath: string | null;
  bgProcessing: boolean;
  bgError: string | null;
  showBgPicker: boolean;
  bgPicker: (element: HTMLDivElement | null) => void;
  onBgPickerToggle: () => void;
  onBgNone: () => void;
  onBgBlur: () => void;
  onBgImage: (path: string) => void;
  onVideoDeviceChange: (deviceId: string | undefined) => void;
  onAudioDeviceChange: (deviceId: string | undefined) => void;
  onAudioOutputDeviceChange: (deviceId: string | undefined) => void;
  onVideoToggle: () => void;
  onAudioToggle: () => void;
  retryDevices: () => void;
}

/** Subscribes a React component to a route-scoped `MeetingMedia` instance. */
export function useMeetingMediaSnapshot(media: MeetingMedia): MeetingMediaSnapshot {
  return React.useSyncExternalStore(media.subscribe, media.getSnapshot, media.getSnapshot);
}

/**
 * Route-scoped owner hook for `MeetingMedia`.
 *
 * Uses reversible `activate()` / `deactivate()` in its effect instead of a
 * one-way `dispose()`, so React StrictMode's mount → cleanup → remount cycle
 * releases hardware cleanly on unmount without permanently tombstoning the
 * `useState`-held controller.
 */
export function useOwnedMeetingMedia(
  options?: { code?: string },
  providedMedia?: MeetingMedia,
): MeetingMedia {
  const [ownedMedia] = React.useState(() => (providedMedia ? null : new MeetingMedia(options)));
  const media = providedMedia ?? (ownedMedia as MeetingMedia);

  React.useEffect(() => {
    if (!ownedMedia) return;
    ownedMedia.activate();
    return () => ownedMedia.deactivate();
  }, [ownedMedia]);

  return media;
}

/**
 * Thin pre-join view adapter over `MeetingMedia`.
 *
 * Keeps the `<video>` attachment and background-picker popover UI state local
 * to `PreJoinScreen` while delegating all capture, probing, device selection,
 * and background processing to the route-scoped `MeetingMedia` owner.
 */
export function usePreJoinMedia(providedMedia?: MeetingMedia): PreJoinDevicesView {
  const media = useOwnedMeetingMedia(undefined, providedMedia);
  const snapshot = useMeetingMediaSnapshot(media);

  const [videoElement, setVideoElement] = React.useState<HTMLVideoElement | null>(null);
  const [showBgPicker, setShowBgPicker] = React.useState(false);
  const [bgPickerElement, setBgPickerElement] = React.useState<HTMLDivElement | null>(null);

  React.useEffect(() => {
    media.startPreJoin();
    const frame = window.requestAnimationFrame(() => markMeetingEntryMetric("prejoinReadyAt"));
    return () => {
      window.cancelAnimationFrame(frame);
    };
  }, [media]);

  React.useEffect(() => {
    const track = snapshot.localVideoTrack;
    if (!track || !videoElement) return;
    track.attach(videoElement);
    return () => {
      track.detach(videoElement);
    };
  }, [snapshot.localVideoTrack, videoElement]);

  React.useEffect(() => {
    if (!showBgPicker) return;
    const handleClick = (e: MouseEvent) => {
      if (bgPickerElement && !bgPickerElement.contains(e.target as Node)) {
        setShowBgPicker(false);
      }
    };
    document.addEventListener("mousedown", handleClick);
    return () => document.removeEventListener("mousedown", handleClick);
  }, [showBgPicker, bgPickerElement]);

  const onBgPickerToggle = React.useCallback(() => setShowBgPicker((v) => !v), []);
  const onBgNone = React.useCallback(() => {
    setShowBgPicker(false);
    media.clearBackground();
  }, [media]);
  const onBgBlur = React.useCallback(() => {
    setShowBgPicker(false);
    media.setBlur();
  }, [media]);
  const onBgImage = React.useCallback(
    (path: string) => {
      setShowBgPicker(false);
      media.setImage(path);
    },
    [media],
  );
  const onVideoDeviceChange = React.useCallback(
    (deviceId: string | undefined) => {
      void media.selectVideoDevice(deviceId);
    },
    [media],
  );
  const onAudioDeviceChange = React.useCallback(
    (deviceId: string | undefined) => {
      void media.selectAudioDevice(deviceId);
    },
    [media],
  );
  const onAudioOutputDeviceChange = React.useCallback(
    (deviceId: string | undefined) => {
      void media.selectAudioOutputDevice(deviceId);
    },
    [media],
  );

  return {
    previewVideo: setVideoElement,
    localVideoTrack: snapshot.localVideoTrack,
    audioPreviewTrack: snapshot.micMediaTrack,
    isCameraMirrored: snapshot.isCameraMirrored,
    videoEnabled: snapshot.videoEnabled,
    audioEnabled: snapshot.audioEnabled,
    videoAvailable: snapshot.videoAvailable,
    audioAvailable: snapshot.audioAvailable,
    videoDevices: snapshot.videoDevices,
    audioDevices: snapshot.audioDevices,
    audioOutputDevices: snapshot.audioOutputDevices,
    isLoadingDevices: snapshot.isLoadingDevices,
    cameraStatus: snapshot.cameraStatus,
    microphoneStatus: snapshot.microphoneStatus,
    deviceNotice: snapshot.deviceNotice,
    deviceNote: snapshot.deviceNote,
    joinsSilent: snapshot.joinsSilent,
    selectedVideoDevice: snapshot.selectedVideoDevice,
    selectedAudioDevice: snapshot.selectedAudioDevice,
    selectedAudioOutputDevice: snapshot.selectedAudioOutputDevice,
    effectiveVideoDeviceId: snapshot.effectiveVideoDeviceId,
    effectiveAudioDeviceId: snapshot.effectiveAudioDeviceId,
    bgMode: snapshot.bgMode,
    bgImagePath: snapshot.bgImagePath,
    bgProcessing: snapshot.bgProcessing,
    bgError: snapshot.bgError,
    showBgPicker,
    bgPicker: setBgPickerElement,
    onBgPickerToggle,
    onBgNone,
    onBgBlur,
    onBgImage,
    onVideoDeviceChange,
    onAudioDeviceChange,
    onAudioOutputDeviceChange,
    onVideoToggle: () => {
      void media.toggleCamera();
    },
    onAudioToggle: () => {
      void media.toggleMic();
    },
    retryDevices: media.retryDevices,
  };
}
