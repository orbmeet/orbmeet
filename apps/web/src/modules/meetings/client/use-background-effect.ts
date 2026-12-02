import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useCommittedRef } from "@orbmeet/ui/react";
import {
  Track,
  RoomEvent,
  TrackEvent,
  type LocalTrackPublication,
  type LocalVideoTrack,
  type Participant,
  type Room,
  type TrackPublication,
} from "livekit-client";
import type { BackgroundProcessorWrapper } from "@livekit/track-processors";
import { logError, logInfo } from "@/lib/logger";
import { MEDIAPIPE_FILESET_PATH, SELFIE_SEGMENTER_MODEL_PATH } from "./mediapipe-assets";

function underlyingCameraTrack(track: LocalVideoTrack): MediaStreamTrack {
  return (track as unknown as { _mediaStreamTrack?: MediaStreamTrack })._mediaStreamTrack ?? track.mediaStreamTrack;
}

/** A camera capturing right now: on, with a live capture behind it. */
function isCapturing(track: LocalVideoTrack): boolean {
  return !track.isMuted && underlyingCameraTrack(track).readyState === "live";
}

/**
 * Calls `onLost` when the effect loses its GPU context: a driver reset, the
 * GPU process restarting, a laptop waking from sleep. Neither the processor
 * nor LiveKit notices, and the camera goes on sending black frames that read
 * as live, so the effect has to be rebuilt.
 *
 * The processor draws on a canvas it replaces each time LiveKit restarts it
 * (a camera switch, a camera turned back on), so the listener moves to each
 * new canvas. Returns a function that stops listening.
 */
function onContextLost(
  track: LocalVideoTrack,
  processor: BackgroundProcessorWrapper,
  onLost: () => void,
): () => void {
  let canvas: OffscreenCanvas | HTMLCanvasElement | undefined;
  const follow = () => {
    canvas?.removeEventListener("webglcontextlost", onLost);
    canvas = processor.canvas;
    canvas?.addEventListener("webglcontextlost", onLost);
  };
  follow();
  track.on(TrackEvent.Restarted, follow);
  return () => {
    track.off(TrackEvent.Restarted, follow);
    canvas?.removeEventListener("webglcontextlost", onLost);
  };
}

export type BackgroundMode = "none" | "blur" | "image";

interface BackgroundEffectState {
  mode: BackgroundMode;
  imagePath: string | null;
  isSupported: boolean;
  isProcessing: boolean;
  lastError: string | null;
}

const BG_STORAGE_KEY = "orbmeet.bg-effect.v1";

// MediaPipe is self-hosted (see ./mediapipe-assets): served from this origin, it
// cannot be blocked by CSP or an ad-blocker the way its CDN can.

const PRESET_BACKGROUNDS = [
  "/images/backgrounds/beach.svg",
  "/images/backgrounds/mountains.svg",
  "/images/backgrounds/office.svg",
  "/images/backgrounds/gradient.svg",
  "/images/backgrounds/library.svg",
  "/images/backgrounds/space.svg",
  "/images/backgrounds/cozy-room.svg",
  "/images/backgrounds/forest.svg",
  "/images/backgrounds/city-night.svg",
  "/images/backgrounds/cafe.svg",
  "/images/backgrounds/sunset.svg",
  "/images/backgrounds/abstract-wave.svg",
  "/images/backgrounds/conference.svg",
] as const;

export { PRESET_BACKGROUNDS };

export function loadBackgroundPreference(): { mode: BackgroundMode; imagePath: string | null } {
  if (typeof window === "undefined") return { mode: "none", imagePath: null };
  try {
    const raw = window.localStorage.getItem(BG_STORAGE_KEY);
    if (!raw) return { mode: "none", imagePath: null };
    const parsed = JSON.parse(raw);
    return {
      mode: parsed?.mode === "blur" || parsed?.mode === "image" ? parsed.mode : "none",
      imagePath: typeof parsed?.imagePath === "string" ? parsed.imagePath : null,
    };
  } catch {
    return { mode: "none", imagePath: null };
  }
}

export function saveBackgroundPreference(mode: BackgroundMode, imagePath: string | null) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(BG_STORAGE_KEY, JSON.stringify({ mode, imagePath }));
  } catch {
    // ignore
  }
}

export async function destroyBackgroundProcessor(processor: BackgroundProcessorWrapper | null) {
  if (!processor || typeof (processor as { destroy?: unknown }).destroy !== "function") return;
  try {
    await (processor as { destroy: () => Promise<void> | void }).destroy();
  } catch {
    // Best-effort cleanup only; track shutdown should continue.
  }
}

/**
 * Extracts a human-readable message from errors thrown during processor
 * initialisation. MediaPipe WASM / model load failures surface as plain DOM
 * Events rather than Error instances, so `String(err)` yields the useless
 * "[object Event]". This helper digs into the Event's target to find a URL
 * or falls back to a generic description.
 */
export function describeProcessorError(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "object" && err !== null) {
    const e = err as Record<string, unknown>;
    // DOM ErrorEvent carries a message directly
    if (typeof e.message === "string" && e.message) return e.message;
    // Generic Event from a failed <script> / fetch – target.src has the URL
    if (e.target && typeof e.target === "object") {
      const src = (e.target as Record<string, unknown>).src;
      if (typeof src === "string") return `Failed to load resource: ${src}`;
    }
    if (typeof e.type === "string") return `Load error (${e.type})`;
  }
  return String(err);
}

/**
 * Lazily imports @livekit/track-processors and caches the module.
 * This keeps the ~2MB MediaPipe WASM out of the main bundle.
 */
let trackProcessorsPromise: Promise<typeof import("@livekit/track-processors")> | null = null;
function getTrackProcessors() {
  if (!trackProcessorsPromise) {
    trackProcessorsPromise = import("@livekit/track-processors").catch((err) => {
      // Reset so retries can attempt the import again (don't cache failures permanently)
      trackProcessorsPromise = null;
      throw err;
    });
  }
  return trackProcessorsPromise;
}

/**
 * Hook to manage background blur / virtual background on the local camera track.
 *
 * Uses a single `BackgroundProcessor` instance and calls `switchTo()` to avoid
 * visual flicker when changing modes.
 *
 * `initialPreference` seeds the effect from the pre-join screen. The pre-join
 * preview track (and its processor) is released at join and LiveKit publishes a
 * fresh, unprocessed capture — without this seed the user's blur/virtual
 * background would silently drop the moment they enter the room.
 */
export function useBackgroundEffect(
  room: Room | undefined,
  initialPreference?: { mode: BackgroundMode; imagePath: string | null },
  /** The background the participant now has, whenever it changes. */
  onChoice?: (choice: { bgMode: BackgroundMode; bgImagePath: string | null }) => void,
) {
  const onChoiceRef = useCommittedRef(onChoice);
  const recordPreference = useCallback((mode: BackgroundMode, imagePath: string | null) => {
    saveBackgroundPreference(mode, imagePath);
    onChoiceRef.current?.({ bgMode: mode, bgImagePath: imagePath });
  }, [onChoiceRef]);
  const [mode, setModeState] = useState<BackgroundMode>(initialPreference?.mode ?? "none");
  const [imagePath, setImagePathState] = useState<string | null>(
    () => initialPreference?.imagePath ?? loadBackgroundPreference().imagePath,
  );
  const [isSupported, setIsSupported] = useState(true);
  const [isProcessing, setIsProcessing] = useState(false);
  const [lastError, setLastError] = useState<string | null>(null);

  // Refs that mirror state — read inside async callbacks and event handlers
  // to avoid stale-closure reads while the UI still drives from proper state.
  const modeRef = useRef<BackgroundMode>(mode);
  const imagePathRef = useRef<string | null>(imagePath);

  // Keep a stable ref to the processor instance
  const processorRef = useRef<BackgroundProcessorWrapper | null>(null);
  const stopWatchingContextRef = useRef<(() => void) | null>(null);
  /** Lets go of the processor, returning it for whoever disposes of it. */
  const dropProcessor = useCallback(() => {
    stopWatchingContextRef.current?.();
    stopWatchingContextRef.current = null;
    const processor = processorRef.current;
    processorRef.current = null;
    return processor;
  }, []);
  /**
   * Releases the processor via `cameraTrack.stopProcessor()` whenever it is
   * still attached to the live track so the track is never left pointing at an
   * ended `processedTrack`.
   */
  const releaseProcessor = useCallback((cameraTrack?: LocalVideoTrack) => {
    const processor = dropProcessor();
    const attached = cameraTrack?.getProcessor();
    if (cameraTrack && attached && (!processor || attached === processor)) {
      void cameraTrack.stopProcessor().catch(() => undefined);
      return;
    }
    void destroyBackgroundProcessor(processor);
  }, [dropProcessor]);
  // Store the timer ID so it can be cleared on unmount or track churn
  const reapplyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const unmountedRef = useRef(false);
  // Monotonically increasing ID — each applyEffect call captures the current
  // value.  When the async work finishes, if the ID has moved on it means a
  // newer call superseded this one and the result should be discarded.
  const applyIdRef = useRef(0);

  // Helpers that update state + ref together
  const setMode = useCallback((m: BackgroundMode) => {
    modeRef.current = m;
    setModeState(m);
  }, []);
  const setImagePath = useCallback((p: string | null) => {
    imagePathRef.current = p;
    setImagePathState(p);
  }, []);

  // Helper to get the local camera track
  const getCameraTrack = useCallback((): LocalVideoTrack | undefined => {
    if (!room) return undefined;
    const pub = room.localParticipant.getTrackPublication(Track.Source.Camera);
    if (!pub?.track || pub.track.kind !== Track.Kind.Video) return undefined;
    return pub.track as LocalVideoTrack;
  }, [room]);

  const getCameraTrackRef = useCommittedRef(getCameraTrack);
  const releaseCurrentProcessor = useCallback(() => {
    releaseProcessor(getCameraTrackRef.current());
  }, [releaseProcessor, getCameraTrackRef]);

  /** The latest context-loss recovery handler, for a processor's canvas listener to call. */
  const recoverFromContextLossRef = useRef<
    ((cameraTrack: LocalVideoTrack, deadProcessor: BackgroundProcessorWrapper) => Promise<void>) | null
  >(null);

  /** The camera track's tail of processor changes; each waits for the one before. */
  const trackWorkRef = useRef<Promise<void>>(Promise.resolve());

  /**
   * Puts `newMode` on the camera track: one step of the queue `applyEffect`
   * runs, never two at once. On return the track's processor and
   * `processorRef` agree. Only an unmount undoes what it did.
   */
  const applyToTrack = useCallback(
    async (cameraTrack: LocalVideoTrack, newMode: BackgroundMode, newImagePath: string | null): Promise<void> => {
      if (newMode === "none") {
        if (processorRef.current || cameraTrack.getProcessor()) {
          logInfo("[BackgroundEffect] Removing processor");
          await cameraTrack.stopProcessor();
          dropProcessor();
        }
        return;
      }
      const mod = await getTrackProcessors();
      if (unmountedRef.current) return;
      if (
        typeof mod.supportsBackgroundProcessors === "function" &&
        !mod.supportsBackgroundProcessors()
      ) {
        setIsSupported(false);
        throw new Error("Background effects are not supported in this browser.");
      }

      const processorOptions = newMode === "blur"
        ? { mode: "background-blur" as const, blurRadius: 12 }
        : { mode: "virtual-background" as const, imagePath: newImagePath as string };

      if (processorRef.current) {
        logInfo(`[BackgroundEffect] Switching to: ${newMode}`);
        await processorRef.current.switchTo(processorOptions);
        return;
      }

      logInfo(`[BackgroundEffect] Creating processor: ${newMode}`);
      const processor = mod.BackgroundProcessor({
        ...processorOptions,
        assetPaths: { tasksVisionFileSet: MEDIAPIPE_FILESET_PATH, modelAssetPath: SELFIE_SEGMENTER_MODEL_PATH },
      });
      try {
        await cameraTrack.setProcessor(processor);
      } catch (err) {
        if (cameraTrack.getProcessor() === processor) {
          await cameraTrack.stopProcessor().catch(() => undefined);
        } else {
          await destroyBackgroundProcessor(processor);
        }
        throw err;
      }
      // Unmounted meanwhile: nothing will ever take it off the track.
      if (unmountedRef.current) {
        await cameraTrack.stopProcessor().catch(() => undefined);
        return;
      }
      processorRef.current = processor;
      stopWatchingContextRef.current = onContextLost(cameraTrack, processor, () => {
        void recoverFromContextLossRef.current?.(cameraTrack, processor);
      });
    },
    [dropProcessor],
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

      const work = trackWorkRef.current.then(async () => {
        // Privacy first: never detach a dead processor onto a live unmuted camera
        // track, because LiveKit immediately falls back to publishing raw video.
        if (superseded() || desiredMode === "none") {
          if (isCapturing(cameraTrack)) {
            await room?.localParticipant.setCameraEnabled?.(false).catch(() => undefined);
            if (!cameraTrack.isMuted) await cameraTrack.mute?.().catch(() => undefined);
          }
          if (cameraTrack.getProcessor() === deadProcessor) {
            await cameraTrack.stopProcessor().catch(() => undefined);
          } else {
            await destroyBackgroundProcessor(deadProcessor);
          }
          return;
        }
        if (!isCapturing(cameraTrack)) {
          if (cameraTrack.getProcessor() === deadProcessor) {
            await cameraTrack.stopProcessor().catch(() => undefined);
          } else {
            await destroyBackgroundProcessor(deadProcessor);
          }
          logInfo("[BackgroundEffect] Camera muted during GPU context loss, deferring rebuild until unmute");
          return;
        }
        try {
          // LiveKit's `setProcessor` replaces the dead processor directly without
          // falling back to raw camera frames in between.
          await applyToTrack(cameraTrack, desiredMode, desiredImagePath);
        } catch (rebuildError) {
          // Replacement failed: pause the camera BEFORE detaching the dead
          // processor so the user's unfiltered background is never broadcast.
          await room?.localParticipant.setCameraEnabled?.(false).catch(() => undefined);
          if (!cameraTrack.isMuted) await cameraTrack.mute?.().catch(() => undefined);
          if (cameraTrack.getProcessor() === deadProcessor) {
            await cameraTrack.stopProcessor().catch(() => undefined);
          } else {
            await destroyBackgroundProcessor(deadProcessor);
          }
          throw rebuildError;
        }
      });
      trackWorkRef.current = work.catch(() => undefined);
      setIsProcessing(true);
      try {
        await work;
      } catch (err) {
        if (superseded()) return;
        logError("[BackgroundEffect] Failed to rebuild effect after GPU context loss:", err);
        setLastError(describeProcessorError(err));
        setMode("none");
      } finally {
        if (!superseded()) setIsProcessing(false);
      }
    },
    [applyToTrack, dropProcessor, room, setMode],
  );
  useLayoutEffect(() => {
    recoverFromContextLossRef.current = recoverFromContextLoss;
  }, [recoverFromContextLoss]);
  // Core apply function — stable across mode/imagePath changes thanks to refs.
  const applyEffect = useCallback(
    async function applyEffect(newMode: BackgroundMode, newImagePath: string | null): Promise<void> {
      if (!room) {
        logInfo("[BackgroundEffect] No room, saving preference only");
        setMode(newMode);
        setImagePath(newImagePath);
        recordPreference(newMode, newImagePath);
        return;
      }

      const cameraTrack = getCameraTrack();

      // A camera that is off keeps its publication, but LiveKit has stopped
      // the capture behind it, and a processor cannot be built on a stopped
      // track. Until a processor exists, an off camera is no camera: keep the
      // choice and apply it when the camera comes back on. (An attached
      // processor follows the camera through off and on by itself.)
      if (!cameraTrack || (!processorRef.current && !cameraTrack.getProcessor() && !isCapturing(cameraTrack))) {
        logInfo("[BackgroundEffect] No live camera, saving preference for later");
        setMode(newMode);
        setImagePath(newImagePath);
        recordPreference(newMode, newImagePath);
        return;
      }

      // Bump the call ID: a call whose ID has moved on was overtaken by a
      // newer choice, which decides what the user sees.
      const callId = ++applyIdRef.current;
      const superseded = () => callId !== applyIdRef.current || unmountedRef.current;

      // Capture rollback snapshot from refs (always current).
      const prevMode = modeRef.current;
      const prevImagePath = imagePathRef.current;

      if (newMode === "image" && !newImagePath) {
        setLastError("Choose an image before enabling a virtual background.");
        return;
      }

      // Update state optimistically so the picker reflects the selection immediately,
      // even while the self-hosted MediaPipe assets initialize. We'll revert on failure.
      setMode(newMode);
      setImagePath(newImagePath);
      recordPreference(newMode, newImagePath);
      setLastError(null);
      setIsProcessing(true);

      // The track's processor is changed by one choice at a time, in order. A
      // choice overtaken while it waits is skipped; one overtaken midway
      // finishes, leaving the track and `processorRef` agreeing, and the newer
      // choice behind it starts from there. Undoing midway instead is what
      // stripped the effect off a camera a newer choice had just switched.
      const work = trackWorkRef.current.then(async () => {
        if (superseded()) return;
        await applyToTrack(cameraTrack, newMode, newImagePath);
      });
      trackWorkRef.current = work.catch(() => undefined);
      try {
        await work;
        if (superseded()) return;
        logInfo(`[BackgroundEffect] Applied: ${newMode}`);
      } catch (err) {
        // Only revert user-visible state if this is still the latest call.
        if (superseded()) return;
        logError("[BackgroundEffect] Failed to apply effect:", err);
        const message = describeProcessorError(err);
        setLastError(message);
        // Revert optimistic update on failure
        setMode(prevMode);
        setImagePath(prevImagePath);
        recordPreference(prevMode, prevImagePath);
      } finally {
        if (!superseded()) setIsProcessing(false);
      }
    },
    [room, getCameraTrack, setMode, setImagePath, recordPreference, applyToTrack],
  );

  // When camera is toggled on, re-apply the saved background effect.
  // Reads mode/imagePath from refs so the handler stays fresh without
  // re-subscribing on every mode change.
  useEffect(() => {
    if (!room) return;

    const scheduleReapply = () => {
      // The old processor is tied to the old track; release its worker/WASM
      // resources before constructing one for the replacement capture.
      const previous = dropProcessor();
      if (previous) {
        const currentTrack = getCameraTrackRef.current();
        if (currentTrack?.getProcessor() === previous) {
          void currentTrack.stopProcessor().catch(() => undefined);
        } else {
          void destroyBackgroundProcessor(previous);
        }
      }
      // Clear any pending re-apply timer before scheduling a new one
      if (reapplyTimerRef.current !== null) {
        clearTimeout(reapplyTimerRef.current);
      }
      // Delay to ensure track is fully ready; store ID so it can be cleared on unmount
      reapplyTimerRef.current = setTimeout(() => {
        reapplyTimerRef.current = null;
        void applyEffect(modeRef.current, imagePathRef.current);
      }, 300);
    };

    const handleTrackPublished = (pub: LocalTrackPublication) => {
      if (pub.source !== Track.Source.Camera) return;
      if (modeRef.current === "none") return;
      // After a full reconnect LiveKit publishes the same track again, effect
      // and all: replacing it would only freeze the picture while a new one loads.
      if ((pub.track as LocalVideoTrack | undefined)?.getProcessor()) return;

      logInfo("[BackgroundEffect] Camera published, applying effect");
      scheduleReapply();
    };

    // A camera turned back on is the same publication, so no publish event:
    // an effect chosen while it was off is applied here.
    const handleTrackUnmuted = (pub: TrackPublication, participant: Participant) => {
      if (participant !== room.localParticipant || pub.source !== Track.Source.Camera) return;
      if (modeRef.current === "none" || processorRef.current) return;

      logInfo("[BackgroundEffect] Camera back on, applying pending effect");
      scheduleReapply();
    };

    room.on(RoomEvent.LocalTrackPublished, handleTrackPublished);
    room.on(RoomEvent.TrackUnmuted, handleTrackUnmuted);

    // The initial camera publish races the meeting UI mount (it starts on
    // SignalConnected; this hook only sees the room after Connected), so a
    // pending effect — e.g. the pre-join selection — must also be applied to a
    // track that was already live before this subscription attached.
    const existingCameraPub = room.localParticipant.getTrackPublication(Track.Source.Camera);
    if (
      existingCameraPub?.track &&
      isCapturing(existingCameraPub.track as LocalVideoTrack) &&
      modeRef.current !== "none" &&
      !processorRef.current &&
      !(existingCameraPub.track as LocalVideoTrack).getProcessor()
    ) {
      logInfo("[BackgroundEffect] Camera already live, applying pending effect");
      scheduleReapply();
    }

    return () => {
      room.off(RoomEvent.LocalTrackPublished, handleTrackPublished);
      room.off(RoomEvent.TrackUnmuted, handleTrackUnmuted);
      // Clear any pending re-apply timer when the effect re-runs or unmounts
      if (reapplyTimerRef.current !== null) {
        clearTimeout(reapplyTimerRef.current);
        reapplyTimerRef.current = null;
      }
    };
  }, [room, applyEffect, dropProcessor, getCameraTrackRef]);

  const invalidateApplyWork = useCallback(() => {
    applyIdRef.current++;
  }, []);

  // Cleanup on unmount
  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      // Bump the live generation counter to invalidate in-flight apply work;
      // reading the current ref at teardown is intentional, not a stale capture.
      invalidateApplyWork();
      releaseCurrentProcessor();
      if (reapplyTimerRef.current !== null) {
        clearTimeout(reapplyTimerRef.current);
        reapplyTimerRef.current = null;
      }
    };
  }, [invalidateApplyWork, releaseCurrentProcessor]);

  const setBlur = useCallback(() => applyEffect("blur", imagePathRef.current), [applyEffect]);
  const setImage = useCallback(
    (path: string) => applyEffect("image", path),
    [applyEffect],
  );
  const clearEffect = useCallback(() => applyEffect("none", null), [applyEffect]);

  const state: BackgroundEffectState = { mode, imagePath, isSupported, isProcessing, lastError };

  return { ...state, setBlur, setImage, clearEffect, applyEffect };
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
  if (mode === "none") {
    if (processorRef.current || track.getProcessor()) {
      await track.stopProcessor();
      processorRef.current = null;
    }
    saveBackgroundPreference(mode, imagePath);
    return;
  }

  if (mode === "image" && !imagePath) {
    throw new Error("Choose an image before enabling a virtual background.");
  }

  const mod = await getTrackProcessors();
  const opts = mode === "blur"
    ? { mode: "background-blur" as const, blurRadius: 12 }
    : { mode: "virtual-background" as const, imagePath: imagePath as string };

  if (processorRef.current) {
    await processorRef.current.switchTo(opts);
  } else {
    const processor = mod.BackgroundProcessor({
      ...opts,
      assetPaths: { tasksVisionFileSet: MEDIAPIPE_FILESET_PATH, modelAssetPath: SELFIE_SEGMENTER_MODEL_PATH },
    });
    processorRef.current = processor;
    try {
      await track.setProcessor(processor);
    } catch (error) {
      if (processorRef.current === processor) processorRef.current = null;
      if (track.getProcessor() === processor) {
        await track.stopProcessor().catch(() => undefined);
      } else {
        await destroyBackgroundProcessor(processor);
      }
      throw error;
    }
  }
  saveBackgroundPreference(mode, imagePath);
}
