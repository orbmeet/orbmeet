import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useCommittedRef } from "@orbmeet/ui/react";
import {
  ConnectionState,
  RoomEvent,
  Track,
  type LocalTrackPublication,
  type LocalVideoTrack,
  type Participant,
  type Room,
  type TrackPublication,
} from "livekit-client";
import type { BackgroundProcessorWrapper } from "@livekit/track-processors";
import { logError, logInfo } from "@/lib/logger";
import { MediaOperationQueue } from "./media-operation-queue";
import {
  PRESET_BACKGROUNDS,
  applyProcessorToTrack,
  describeProcessorError,
  destroyBackgroundProcessor,
  isBackgroundEffectActive,
  isCameraCapturing,
  loadBackgroundPreference,
  processorMatchesEffect,
  rawCameraTrack,
  readProcessorEffect,
  saveBackgroundPreference,
  watchProcessorContextLoss,
  type BackgroundEffectSelection,
  type BackgroundMode,
} from "./camera-background";

export {
  PRESET_BACKGROUNDS,
  describeProcessorError,
  destroyBackgroundProcessor,
  loadBackgroundPreference,
  saveBackgroundPreference,
  type BackgroundEffectSelection,
  type BackgroundMode,
};

interface BackgroundEffectState {
  mode: BackgroundMode;
  imagePath: string | null;
  isSupported: boolean;
  isProcessing: boolean;
  lastError: string | null;
}

/**
 * Manages background blur / virtual background on the local camera track.
 *
 * Camera-open paths (`publishInitialMeetingMedia`, `useMeetingCamera`) build
 * and attach the processor *before* publishing via `enableCameraWithBackground`
 * so unfiltered frames are never broadcast; this hook adopts that processor
 * (wiring up GPU context-loss recovery) and handles live mode switches.
 */
export function useBackgroundEffect(
  room: Room | undefined,
  initialPreference?: BackgroundEffectSelection,
  /** The background or camera choice whenever it changes (including privacy pause on context loss). */
  onChoice?: (choice: { bgMode?: BackgroundMode; bgImagePath?: string | null; videoEnabled?: boolean }) => void,
) {
  const onChoiceRef = useCommittedRef(onChoice);
  const recordPreference = useCallback(
    (mode: BackgroundMode, imagePath: string | null) => {
      saveBackgroundPreference(mode, imagePath);
      onChoiceRef.current?.({ bgMode: mode, bgImagePath: imagePath });
    },
    [onChoiceRef],
  );

  const [mode, setModeState] = useState<BackgroundMode>(initialPreference?.mode ?? "none");
  const [imagePath, setImagePathState] = useState<string | null>(
    () => initialPreference?.imagePath ?? loadBackgroundPreference().imagePath,
  );
  const [isSupported, setIsSupported] = useState(true);
  const [isProcessing, setIsProcessing] = useState(false);
  const [lastError, setLastError] = useState<string | null>(null);

  const modeRef = useRef<BackgroundMode>(mode);
  const imagePathRef = useRef<string | null>(imagePath);
  // Last effect confirmed on the track (or saved while camera was off).
  // Failed changes roll back here rather than to an overtaken optimistic click.
  const appliedRef = useRef<BackgroundEffectSelection>({ mode: "none", imagePath: null });

  const processorRef = useRef<BackgroundProcessorWrapper | null>(null);
  const stopWatchingContextRef = useRef<(() => void) | null>(null);
  const unmountedRef = useRef(false);
  const applyIdRef = useRef(0);
  const trackQueueRef = useRef(new MediaOperationQueue());
  const roomRef = useCommittedRef(room);

  const setMode = useCallback((next: BackgroundMode) => {
    modeRef.current = next;
    setModeState(next);
  }, []);

  const setImagePath = useCallback((next: string | null) => {
    imagePathRef.current = next;
    setImagePathState(next);
  }, []);

  const markUnsupported = useCallback(() => {
    setIsSupported(false);
  }, []);

  const getSelection = useCallback(
    (): BackgroundEffectSelection => ({ mode: modeRef.current, imagePath: imagePathRef.current }),
    [],
  );

  const dropProcessor = useCallback(() => {
    stopWatchingContextRef.current?.();
    stopWatchingContextRef.current = null;
    const processor = processorRef.current;
    processorRef.current = null;
    return processor;
  }, []);

  const getCameraTrack = useCallback((): LocalVideoTrack | undefined => {
    const activeRoom = roomRef.current;
    if (!activeRoom) return undefined;
    const pub = activeRoom.localParticipant.getTrackPublication(Track.Source.Camera);
    if (!pub?.track || pub.track.kind !== Track.Kind.Video) return undefined;
    return pub.track as LocalVideoTrack;
  }, [roomRef]);

  const recoverFromContextLossRef = useRef<
    ((cameraTrack: LocalVideoTrack, deadProcessor: BackgroundProcessorWrapper) => Promise<void>) | null
  >(null);

  const attachContextWatcher = useCallback(
    (cameraTrack: LocalVideoTrack, processor: BackgroundProcessorWrapper) => {
      stopWatchingContextRef.current?.();
      processorRef.current = processor;
      stopWatchingContextRef.current = watchProcessorContextLoss(cameraTrack, processor, () => {
        void recoverFromContextLossRef.current?.(cameraTrack, processor);
      });
    },
    [],
  );

  const applyToTrack = useCallback(
    async (cameraTrack: LocalVideoTrack, newMode: BackgroundMode, newImagePath: string | null): Promise<void> => {
      const previous = processorRef.current;
      logInfo(
        `[BackgroundEffect] ${
          newMode === "none" ? "Removing processor" : previous ? `Switching to: ${newMode}` : `Creating processor: ${newMode}`
        }`,
      );
      const next = await applyProcessorToTrack({
        track: cameraTrack,
        mode: newMode,
        imagePath: newImagePath,
        currentProcessor: previous,
        // Match unmount cleanup: keep the processor attached while the room stays
        // connected (e.g. MeetingViewBoundary recovery) so raw video never leaks.
        isAborted: () =>
          unmountedRef.current && (!roomRef.current || roomRef.current.state === ConnectionState.Disconnected),
        onUnsupported: markUnsupported,
      });
      if (newMode === "none") {
        dropProcessor();
        return;
      }
      if (!next || next === previous) return;
      attachContextWatcher(cameraTrack, next);
    },
    [attachContextWatcher, dropProcessor, markUnsupported, roomRef],
  );

  const pauseCameraForPrivacy = useCallback(
    async (cameraTrack: LocalVideoTrack) => {
      await roomRef.current?.localParticipant.setCameraEnabled?.(false).catch(() => undefined);
      if (!cameraTrack.isMuted) await cameraTrack.mute?.().catch(() => undefined);
      onChoiceRef.current?.({ videoEnabled: false });
    },
    [onChoiceRef, roomRef],
  );

  const recoverFromContextLoss = useCallback(
    async (cameraTrack: LocalVideoTrack, deadProcessor: BackgroundProcessorWrapper): Promise<void> => {
      if (processorRef.current !== deadProcessor) return;
      logInfo("[BackgroundEffect] GPU context lost, detaching dead processor");
      dropProcessor();
      const callId = ++applyIdRef.current;
      const superseded = () => callId !== applyIdRef.current || unmountedRef.current;
      const desiredMode = modeRef.current;
      const desiredImagePath = imagePathRef.current;

      const work = trackQueueRef.current.enqueue(async () => {
        const detachDeadProcessor = async () => {
          if (cameraTrack.getProcessor() === deadProcessor) {
            await cameraTrack.stopProcessor().catch(() => undefined);
          } else {
            await destroyBackgroundProcessor(deadProcessor);
          }
        };

        if (modeRef.current === "none" || desiredMode === "none") {
          await detachDeadProcessor();
          return;
        }
        if (callId !== applyIdRef.current && !unmountedRef.current) {
          if (cameraTrack.getProcessor() !== deadProcessor) {
            await destroyBackgroundProcessor(deadProcessor);
          }
          return;
        }
        if (unmountedRef.current) {
          if (cameraTrack.getProcessor() === deadProcessor && isCameraCapturing(cameraTrack)) {
            await pauseCameraForPrivacy(cameraTrack);
          }
          await detachDeadProcessor();
          return;
        }
        if (!isCameraCapturing(cameraTrack)) {
          await detachDeadProcessor();
          logInfo("[BackgroundEffect] Camera muted during GPU context loss, deferring rebuild until unmute");
          return;
        }

        // LiveKit's `setProcessor` stops the old processor before attaching the
        // new one, temporarily pointing the sender at `_mediaStreamTrack`.
        // Disable the raw source track across the swap so only black frames can
        // be sent until the replacement processor is live.
        const rawTrack = cameraTrack.mediaStream?.getVideoTracks?.()[0] ?? rawCameraTrack(cameraTrack);
        const wasEnabled = rawTrack?.enabled;
        if (rawTrack && typeof rawTrack.enabled === "boolean") {
          rawTrack.enabled = false;
        }
        try {
          await applyToTrack(cameraTrack, desiredMode, desiredImagePath);
          if (rawTrack && typeof wasEnabled === "boolean") {
            rawTrack.enabled = wasEnabled;
          }
        } catch (rebuildError) {
          await pauseCameraForPrivacy(cameraTrack);
          await detachDeadProcessor();
          throw rebuildError;
        }
      });

      setIsProcessing(true);
      try {
        await work;
      } catch (err) {
        if (superseded()) return;
        logError("[BackgroundEffect] Failed to rebuild effect after GPU context loss:", err);
        setLastError(describeProcessorError(err));
        // Keep the user's selected effect intact while the camera stays paused:
        // clearing it to "none" would cause the next camera toggle to broadcast
        // raw video without the participant ever choosing to remove the effect.
      } finally {
        if (!superseded()) setIsProcessing(false);
      }
    },
    [applyToTrack, dropProcessor, pauseCameraForPrivacy],
  );

  useLayoutEffect(() => {
    recoverFromContextLossRef.current = recoverFromContextLoss;
  }, [recoverFromContextLoss]);

  const applyEffect = useCallback(
    async (newMode: BackgroundMode, newImagePath: string | null): Promise<void> => {
      const cameraTrack = getCameraTrack();
      if (!room || !cameraTrack || (!processorRef.current && !cameraTrack.getProcessor() && !isCameraCapturing(cameraTrack))) {
        logInfo(`[BackgroundEffect] ${room ? "No live camera" : "No room"}, saving preference for later`);
        setMode(newMode);
        setImagePath(newImagePath);
        appliedRef.current = { mode: newMode, imagePath: newImagePath };
        recordPreference(newMode, newImagePath);
        return;
      }

      if (newMode === "image" && !newImagePath) {
        setLastError("Choose an image before enabling a virtual background.");
        return;
      }

      const callId = ++applyIdRef.current;
      const superseded = () => callId !== applyIdRef.current || unmountedRef.current;

      setMode(newMode);
      setImagePath(newImagePath);
      recordPreference(newMode, newImagePath);
      setLastError(null);
      setIsProcessing(true);

      const work = trackQueueRef.current.enqueue(async () => {
        if (superseded()) return;
        const currentTrack = getCameraTrack() ?? cameraTrack;
        await applyToTrack(currentTrack, newMode, newImagePath);
        appliedRef.current = { mode: newMode, imagePath: newImagePath };
      });

      try {
        await work;
        if (superseded()) return;
        logInfo(`[BackgroundEffect] Applied: ${newMode}`);
      } catch (err) {
        if (superseded()) return;
        logError("[BackgroundEffect] Failed to apply effect:", err);
        setLastError(describeProcessorError(err));
        setMode(appliedRef.current.mode);
        setImagePath(appliedRef.current.imagePath);
        recordPreference(appliedRef.current.mode, appliedRef.current.imagePath);
      } finally {
        if (!superseded()) setIsProcessing(false);
      }
    },
    [applyToTrack, getCameraTrack, recordPreference, room, setImagePath, setMode],
  );

  // Adopt processors attached before publish (`enableCameraWithBackground`,
  // `MeetingViewBoundary` remount) and wire up GPU context-loss watching.
  useEffect(() => {
    if (!room) return;

    const adoptProcessor = (track: LocalVideoTrack, processor: BackgroundProcessorWrapper) => {
      if (processorRef.current === processor) return;
      const actualEffect = readProcessorEffect(processor);
      appliedRef.current = actualEffect ?? { mode: modeRef.current, imagePath: imagePathRef.current };
      attachContextWatcher(track, processor);

      // Reconcile if the user changed their selection while this track was
      // being published (e.g. switched blur -> image or turned effects off).
      const desired = getSelection();
      if (!isBackgroundEffectActive(desired)) {
        void applyEffect("none", null);
        return;
      }
      if (!processorMatchesEffect(processor, desired)) {
        void applyEffect(desired.mode, desired.imagePath);
      }
    };

    const reapplyPending = () => {
      void trackQueueRef.current.enqueue(async () => {
        const previous = processorRef.current;
        if (!previous) return;
        if (getCameraTrack()?.getProcessor() === previous) return;
        dropProcessor();
        await destroyBackgroundProcessor(previous);
      });
      void applyEffect(modeRef.current, imagePathRef.current);
    };

    const syncTrack = (track: LocalVideoTrack | undefined, reason: string) => {
      if (!track) return;
      const existing = track.getProcessor() as BackgroundProcessorWrapper | undefined;
      if (existing) {
        adoptProcessor(track, existing);
        return;
      }
      if (modeRef.current === "none" || !isCameraCapturing(track)) return;
      logInfo(`[BackgroundEffect] ${reason}, applying pending effect`);
      reapplyPending();
    };

    const handleTrackPublished = (pub: LocalTrackPublication) => {
      if (pub.source !== Track.Source.Camera) return;
      syncTrack(pub.track as LocalVideoTrack | undefined, "Camera published");
    };

    const handleTrackUnmuted = (pub: TrackPublication, participant: Participant) => {
      if (participant !== room.localParticipant || pub.source !== Track.Source.Camera) return;
      if (processorRef.current) return;
      syncTrack(pub.track as LocalVideoTrack | undefined, "Camera back on");
    };

    room.on(RoomEvent.LocalTrackPublished, handleTrackPublished);
    room.on(RoomEvent.TrackUnmuted, handleTrackUnmuted);

    const existingTrack = getCameraTrack();
    if (existingTrack && !processorRef.current) {
      syncTrack(existingTrack, "Camera already live");
    }

    return () => {
      room.off(RoomEvent.LocalTrackPublished, handleTrackPublished);
      room.off(RoomEvent.TrackUnmuted, handleTrackUnmuted);
    };
  }, [applyEffect, attachContextWatcher, dropProcessor, getCameraTrack, getSelection, room]);

  const invalidateApplyWork = useCallback(() => {
    applyIdRef.current++;
  }, []);

  const cleanupOnUnmount = useCallback(() => {
    const activeRoom = roomRef.current;
    if (activeRoom && activeRoom.state !== ConnectionState.Disconnected) {
      dropProcessor();
      return;
    }
    const processor = dropProcessor();
    const cameraTrack = getCameraTrack();
    const attached = cameraTrack?.getProcessor();
    if (cameraTrack && attached && (!processor || attached === processor)) {
      void cameraTrack.stopProcessor().catch(() => undefined);
    } else {
      void destroyBackgroundProcessor(processor);
    }
  }, [dropProcessor, getCameraTrack, roomRef]);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      invalidateApplyWork();
      cleanupOnUnmount();
    };
  }, [cleanupOnUnmount, invalidateApplyWork]);

  const setBlur = useCallback(() => applyEffect("blur", imagePathRef.current), [applyEffect]);
  const setImage = useCallback((path: string) => applyEffect("image", path), [applyEffect]);
  const clearEffect = useCallback(() => applyEffect("none", null), [applyEffect]);

  const state: BackgroundEffectState = { mode, imagePath, isSupported, isProcessing, lastError };

  return {
    ...state,
    setBlur,
    setImage,
    clearEffect,
    applyEffect,
    getSelection,
    markUnsupported,
  };
}

/**
 * Standalone function to apply a background effect to a raw LocalVideoTrack
 * (used in PreJoinScreen before LiveKit connects).
 */
export async function applyBackgroundToTrack(
  track: LocalVideoTrack,
  mode: BackgroundMode,
  imagePath: string | null,
  processorRef: React.MutableRefObject<BackgroundProcessorWrapper | null>,
) {
  processorRef.current = await applyProcessorToTrack({
    track,
    mode,
    imagePath,
    currentProcessor: processorRef.current,
  });
  saveBackgroundPreference(mode, imagePath);
}
