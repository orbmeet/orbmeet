import * as React from "react";
import type { LocalVideoTrack } from "livekit-client";
import { logError } from "@/lib/logger";
import { MediaOperationQueue } from "./media-operation-queue";
import {
  type BackgroundMode,
  applyBackgroundToTrack,
  describeProcessorError,
  destroyBackgroundProcessor,
  loadBackgroundPreference,
  saveBackgroundPreference,
} from "@/modules/meetings/client/use-background-effect";

export interface PreJoinBackground {
  bgMode: BackgroundMode;
  bgImagePath: string | null;
  bgProcessing: boolean;
  bgError: string | null;
  showBgPicker: boolean;
  /** Callback ref for the picker's container; a click outside it closes the picker. */
  bgPicker: (element: HTMLDivElement | null) => void;
  onBgPickerToggle: () => void;
  onBgNone: () => void;
  onBgBlur: () => void;
  onBgImage: (path: string) => void;
  /** Apply the chosen background to a preview track that just opened. */
  applyToPreview: (track: LocalVideoTrack, isCurrent: () => boolean) => Promise<void>;
  /** Release the processor on a preview track that is closing. */
  releasePreview: (track: LocalVideoTrack | null) => Promise<void>;
  /** Transfer processor ownership with the handed-off video track without destroying it. */
  detachPreview: () => void;
  /** True only when no background change is in flight and the track matches the active choice. */
  isReadyForHandoff: (track: LocalVideoTrack | null) => boolean;
}

/**
 * Blur or a virtual background on the pre-join camera preview.
 *
 * The background starts off on every visit; only the chosen image is
 * remembered, so the picker offers it again.
 */
export function usePreJoinBackground(
  previewTrackRef: React.RefObject<LocalVideoTrack | null>,
): PreJoinBackground {
  const processorRef = React.useRef<import("@livekit/track-processors").BackgroundProcessorWrapper | null>(null);
  const processorTrackRef = React.useRef<LocalVideoTrack | null>(null);
  const initialImagePath = React.useMemo(() => loadBackgroundPreference().imagePath, []);
  const [bgMode, setBgModeState] = React.useState<BackgroundMode>("none");
  const [bgImagePath, setBgImagePathState] = React.useState<string | null>(initialImagePath);
  const [bgProcessing, setBgProcessing] = React.useState(false);
  const [bgError, setBgError] = React.useState<string | null>(null);
  const [showBgPicker, setShowBgPicker] = React.useState(false);
  const [bgPickerElement, setBgPickerElement] = React.useState<HTMLDivElement | null>(null);
  const modeRef = React.useRef<BackgroundMode>("none");
  const imagePathRef = React.useRef<string | null>(initialImagePath);
  const processingRef = React.useRef(false);
  const readyTrackRef = React.useRef<LocalVideoTrack | null>(null);
  const readySelectionRef = React.useRef<{ mode: BackgroundMode; imagePath: string | null }>({
    mode: "none",
    imagePath: null,
  });
  const applyIdRef = React.useRef(0);
  const unmountedRef = React.useRef(false);
  const operations = React.useMemo(() => new MediaOperationQueue(), []);

  React.useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      applyIdRef.current += 1;
    };
  }, []);

  const setBgMode = React.useCallback((mode: BackgroundMode) => {
    modeRef.current = mode;
    setBgModeState(mode);
  }, []);

  const setBgImagePath = React.useCallback((path: string | null) => {
    imagePathRef.current = path;
    setBgImagePathState(path);
  }, []);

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

  const appliedRef = React.useRef<{ mode: BackgroundMode; imagePath: string | null }>({
    mode: "none",
    imagePath: null,
  });

  const choose = React.useCallback(async (newMode: BackgroundMode, newImage: string | null) => {
    setShowBgPicker(false);
    const callId = ++applyIdRef.current;

    setBgMode(newMode);
    setBgImagePath(newImage);
    saveBackgroundPreference(newMode, newImage);
    setBgError(null);

    if (!previewTrackRef.current) {
      appliedRef.current = { mode: newMode, imagePath: newImage };
      return;
    }
    processingRef.current = true;
    readyTrackRef.current = null;
    setBgProcessing(true);
    try {
      await operations.enqueue(async () => {
        if (callId !== applyIdRef.current || unmountedRef.current) return;
        const currentTrack = previewTrackRef.current;
        if (!currentTrack) return;
        processorTrackRef.current = currentTrack;
        await applyBackgroundToTrack(
          currentTrack,
          newMode,
          newImage,
          processorRef,
          () => callId !== applyIdRef.current || unmountedRef.current || previewTrackRef.current !== currentTrack,
        );
        if (callId === applyIdRef.current && !unmountedRef.current) {
          appliedRef.current = { mode: newMode, imagePath: newImage };
          readyTrackRef.current = currentTrack;
          readySelectionRef.current = { mode: newMode, imagePath: newImage };
        }
      });
      if (callId !== applyIdRef.current || unmountedRef.current) return;
      if (newMode === "none") processorTrackRef.current = null;
    } catch (err) {
      if (callId !== applyIdRef.current || unmountedRef.current) return;
      logError("Failed to apply background effect:", err);
      setBgError(describeProcessorError(err));
      const fallback = appliedRef.current;
      setBgMode(fallback.mode);
      setBgImagePath(fallback.imagePath);
      processorTrackRef.current = fallback.mode === "none" ? null : previewTrackRef.current;
      saveBackgroundPreference(fallback.mode, fallback.imagePath);
    } finally {
      if (callId === applyIdRef.current) {
        processingRef.current = false;
        if (!unmountedRef.current) setBgProcessing(false);
      }
    }
  }, [operations, previewTrackRef, setBgImagePath, setBgMode]);

  const applyToPreview = React.useCallback(async (track: LocalVideoTrack, isCurrent: () => boolean) => {
    const mode = modeRef.current;
    const image = imagePathRef.current;
    if (mode === "none") {
      appliedRef.current = { mode: "none", imagePath: null };
      readyTrackRef.current = track;
      readySelectionRef.current = { mode: "none", imagePath: null };
      return;
    }
    const callId = ++applyIdRef.current;
    processingRef.current = true;
    readyTrackRef.current = null;
    setBgProcessing(true);
    try {
      await operations.enqueue(async () => {
        if (!isCurrent() || callId !== applyIdRef.current || unmountedRef.current) return;
        processorTrackRef.current = track;
        await applyBackgroundToTrack(
          track,
          mode,
          image,
          processorRef,
          () => !isCurrent() || callId !== applyIdRef.current || unmountedRef.current,
        );
        if (isCurrent() && callId === applyIdRef.current && !unmountedRef.current) {
          appliedRef.current = { mode, imagePath: image };
          readyTrackRef.current = track;
          readySelectionRef.current = { mode, imagePath: image };
        }
      });
      if (callId === applyIdRef.current && !unmountedRef.current) setBgError(null);
    } catch (error) {
      if (callId !== applyIdRef.current || unmountedRef.current) return;
      logError("Failed to apply background effect to preview:", error);
      setBgError(describeProcessorError(error));
      // Roll back so the UI and submitted Join intent stay honest when processor setup fails.
      const fallback = appliedRef.current;
      setBgMode(fallback.mode);
      setBgImagePath(fallback.imagePath);
      saveBackgroundPreference(fallback.mode, fallback.imagePath);
    } finally {
      if (callId === applyIdRef.current) {
        processingRef.current = false;
        if (!unmountedRef.current) setBgProcessing(false);
      }
    }
  }, [operations, setBgImagePath, setBgMode]);

  const releasePreview = React.useCallback(
    (track: LocalVideoTrack | null) => {
      applyIdRef.current += 1;
      processingRef.current = false;
      readyTrackRef.current = null;
      if (!unmountedRef.current) setBgProcessing(false);
      return operations.enqueue(async () => {
        if (track && processorTrackRef.current && processorTrackRef.current !== track) return;
        const processor = processorRef.current;
        processorRef.current = null;
        processorTrackRef.current = null;
        if (track) {
          try {
            await track.stopProcessor();
          } catch {
            // Track may already be stopped or may not have a processor.
          }
        }
        await destroyBackgroundProcessor(processor);
      });
    },
    [operations],
  );

  const detachPreview = React.useCallback(() => {
    applyIdRef.current += 1;
    processingRef.current = false;
    readyTrackRef.current = null;
    processorRef.current = null;
    processorTrackRef.current = null;
  }, []);

  const isReadyForHandoff = React.useCallback((track: LocalVideoTrack | null): boolean => {
    if (!track || processingRef.current) return false;
    const desiredMode = modeRef.current;
    if (desiredMode === "none") {
      return !track.getProcessor();
    }
    const ready = readySelectionRef.current;
    return (
      readyTrackRef.current === track &&
      ready.mode === desiredMode &&
      (desiredMode === "blur" || ready.imagePath === imagePathRef.current)
    );
  }, []);

  return {
    bgMode,
    bgImagePath,
    bgProcessing,
    bgError,
    showBgPicker,
    bgPicker: setBgPickerElement,
    onBgPickerToggle: React.useCallback(() => setShowBgPicker((v) => !v), []),
    onBgNone: React.useCallback(() => { void choose("none", null); }, [choose]),
    onBgBlur: React.useCallback(() => { void choose("blur", null); }, [choose]),
    onBgImage: React.useCallback((path: string) => { void choose("image", path); }, [choose]),
    applyToPreview,
    releasePreview,
    detachPreview,
    isReadyForHandoff,
  };
}
