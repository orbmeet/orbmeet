import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useCommittedRef } from "@orbmeet/ui/react";
import {
  ConnectionState,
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
 * Build a MediaPipe background processor ready to pass into
 * `localParticipant.setCameraEnabled(true, { processor })` so LiveKit attaches
 * and initializes the effect before publishing any frames to the SFU.
 */
export async function createBackgroundProcessor(
  mode: Exclude<BackgroundMode, "none">,
  imagePath: string | null,
  onUnsupported?: () => void,
): Promise<BackgroundProcessorWrapper> {
  if (mode === "image" && !imagePath) {
    throw new Error("Choose an image before enabling a virtual background.");
  }
  const mod = await getTrackProcessors();
  if (
    typeof mod.supportsBackgroundProcessors === "function" &&
    !mod.supportsBackgroundProcessors()
  ) {
    onUnsupported?.();
    throw new Error("Background effects are not supported in this browser.");
  }
  const processorOptions = mode === "blur"
    ? { mode: "background-blur" as const, blurRadius: 12 }
    : { mode: "virtual-background" as const, imagePath: imagePath as string };
  // Without Insertable Streams / Breakout Box (Safari, Firefox), LiveKit's
  // ProcessorWrapper falls back to a main-thread 2D canvas timer polling at
  // 2× maxFps. Capping to 15 fps there cuts main-thread contention in half.
  const hasTrackProcessor = typeof (globalThis as { MediaStreamTrackProcessor?: unknown }).MediaStreamTrackProcessor === "function";
  return mod.BackgroundProcessor({
    ...processorOptions,
    ...(hasTrackProcessor ? {} : { maxFps: 15 }),
    assetPaths: {
      tasksVisionFileSet: MEDIAPIPE_FILESET_PATH,
      modelAssetPath: SELFIE_SEGMENTER_MODEL_PATH,
    },
  });
}

/**
 * Shared processor transition for both live-room and pre-join video tracks:
 * removes, switches in place, or creates and attaches a MediaPipe processor.
 * Returns the active processor (or `null` when cleared / aborted).
 */
async function applyProcessorToTrack(options: {
  track: LocalVideoTrack;
  mode: BackgroundMode;
  imagePath: string | null;
  currentProcessor: BackgroundProcessorWrapper | null;
  isAborted?: () => boolean;
  onUnsupported?: () => void;
}): Promise<BackgroundProcessorWrapper | null> {
  const { track, mode, imagePath, currentProcessor, isAborted, onUnsupported } = options;

  if (mode === "none") {
    if (currentProcessor || track.getProcessor()) {
      await track.stopProcessor();
    }
    return null;
  }

  if (mode === "image" && !imagePath) {
    throw new Error("Choose an image before enabling a virtual background.");
  }

  const processorOptions = mode === "blur"
    ? { mode: "background-blur" as const, blurRadius: 12 }
    : { mode: "virtual-background" as const, imagePath: imagePath as string };

  if (currentProcessor) {
    const mod = await getTrackProcessors();
    if (isAborted?.()) return currentProcessor;
    if (
      typeof mod.supportsBackgroundProcessors === "function" &&
      !mod.supportsBackgroundProcessors()
    ) {
      onUnsupported?.();
      throw new Error("Background effects are not supported in this browser.");
    }
    await currentProcessor.switchTo(processorOptions);
    return currentProcessor;
  }

  const processor = await createBackgroundProcessor(mode, imagePath, onUnsupported);
  if (isAborted?.()) {
    await destroyBackgroundProcessor(processor);
    return currentProcessor;
  }
  try {
    await track.setProcessor(processor);
  } catch (err) {
    if (track.getProcessor() === processor) {
      await track.stopProcessor().catch(() => undefined);
    } else {
      await destroyBackgroundProcessor(processor);
    }
    throw err;
  }
  if (isAborted?.()) {
    await track.stopProcessor().catch(() => undefined);
    return null;
  }
  return processor;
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
  /** The background or camera choice whenever it changes (including privacy pause on context loss). */
  onChoice?: (choice: { bgMode?: BackgroundMode; bgImagePath?: string | null; videoEnabled?: boolean }) => void,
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
  // Last effect actually confirmed on the track (or persisted while camera was
  // off). On error we roll back here rather than to an optimistic, skipped click.
  const appliedRef = useRef<{ mode: BackgroundMode; imagePath: string | null }>({
    mode: "none",
    imagePath: null,
  });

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
  const roomRef = useCommittedRef(room);

  /**
   * Puts `newMode` on the camera track: one step of the queue `applyEffect`
   * runs, never two at once. On return the track's processor and
   * `processorRef` agree. Only an unmount while disconnected undoes what it did.
   */
  const applyToTrack = useCallback(
    async (cameraTrack: LocalVideoTrack, newMode: BackgroundMode, newImagePath: string | null): Promise<void> => {
      const previous = processorRef.current;
      logInfo(`[BackgroundEffect] ${newMode === "none" ? "Removing processor" : previous ? `Switching to: ${newMode}` : `Creating processor: ${newMode}`}`);
      const next = await applyProcessorToTrack({
        track: cameraTrack,
        mode: newMode,
        imagePath: newImagePath,
        currentProcessor: previous,
        // Match `cleanupOnUnmount`: keep the processor attached when the view
        // unmounts while the room is still connected (e.g. MeetingViewBoundary
        // recovery) so raw camera frames are never leaked.
        isAborted: () =>
          unmountedRef.current && (!roomRef.current || roomRef.current.state === ConnectionState.Disconnected),
        onUnsupported: () => setIsSupported(false),
      });
      if (newMode === "none") {
        dropProcessor();
        return;
      }
      if (!next || next === previous) return;
      processorRef.current = next;
      stopWatchingContextRef.current = onContextLost(cameraTrack, next, () => {
        void recoverFromContextLossRef.current?.(cameraTrack, next);
      });
    },
    [dropProcessor, roomRef],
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
        const detachDeadProcessor = async () => {
          if (cameraTrack.getProcessor() === deadProcessor) {
            await cameraTrack.stopProcessor().catch(() => undefined);
          } else {
            await destroyBackgroundProcessor(deadProcessor);
          }
        };

        // User explicitly turned effects off: detach the dead processor without
        // killing their camera.
        if (modeRef.current === "none" || desiredMode === "none") {
          await detachDeadProcessor();
          return;
        }

        // A newer `applyEffect` call superseded this recovery while still
        // mounted: let the queued `applyEffect` replace the processor without
        // pausing the camera out from under it.
        if (callId !== applyIdRef.current && !unmountedRef.current) {
          if (cameraTrack.getProcessor() !== deadProcessor) {
            await destroyBackgroundProcessor(deadProcessor);
          }
          return;
        }

        // Unmounted while an effect was still desired: pause the camera before
        // detaching `deadProcessor` if it is still attached, so raw video never leaks.
        if (unmountedRef.current) {
          if (cameraTrack.getProcessor() === deadProcessor && isCapturing(cameraTrack)) {
            await room?.localParticipant.setCameraEnabled?.(false).catch(() => undefined);
            if (!cameraTrack.isMuted) await cameraTrack.mute?.().catch(() => undefined);
            onChoiceRef.current?.({ videoEnabled: false });
          }
          await detachDeadProcessor();
          return;
        }

        if (!isCapturing(cameraTrack)) {
          await detachDeadProcessor();
          logInfo("[BackgroundEffect] Camera muted during GPU context loss, deferring rebuild until unmute");
          return;
        }

        // LiveKit's `LocalTrack.setProcessor` stops an existing processor via
        // `internalStopProcessor()`, which temporarily calls
        // `sender.replaceTrack(this._mediaStreamTrack)` before attaching the
        // replacement `processedTrack`. Disable the raw source MediaStreamTrack
        // across the swap so WebRTC can only send black frames (never raw
        // camera pixels) until the new processor's `processedTrack` is live.
        const rawTrack = cameraTrack.mediaStream?.getVideoTracks?.()[0] ?? cameraTrack.mediaStreamTrack;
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
          // Replacement failed: pause the camera BEFORE detaching the dead
          // processor so the user's unfiltered background is never broadcast.
          await room?.localParticipant.setCameraEnabled?.(false).catch(() => undefined);
          if (!cameraTrack.isMuted) await cameraTrack.mute?.().catch(() => undefined);
          onChoiceRef.current?.({ videoEnabled: false });
          await detachDeadProcessor();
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
        recordPreference("none", null);
      } finally {
        if (!superseded()) setIsProcessing(false);
      }
    },
    [applyToTrack, dropProcessor, onChoiceRef, recordPreference, room, setMode],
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
        appliedRef.current = { mode: newMode, imagePath: newImagePath };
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
        appliedRef.current = { mode: newMode, imagePath: newImagePath };
        recordPreference(newMode, newImagePath);
        return;
      }

      // Bump the call ID: a call whose ID has moved on was overtaken by a
      // newer choice, which decides what the user sees.
      const callId = ++applyIdRef.current;
      const superseded = () => callId !== applyIdRef.current || unmountedRef.current;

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
        // Re-read the active camera track inside the queue so a device switch
        // or republish while waiting does not mutate the replaced track.
        const currentTrack = getCameraTrackRef.current() ?? cameraTrack;
        await applyToTrack(currentTrack, newMode, newImagePath);
        appliedRef.current = { mode: newMode, imagePath: newImagePath };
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
        // Revert optimistic update to the last confirmed effect (never a skipped optimistic click).
        setMode(appliedRef.current.mode);
        setImagePath(appliedRef.current.imagePath);
        recordPreference(appliedRef.current.mode, appliedRef.current.imagePath);
      } finally {
        if (!superseded()) setIsProcessing(false);
      }
    },
    [room, getCameraTrack, getCameraTrackRef, setMode, setImagePath, recordPreference, applyToTrack],
  );

  // When camera is toggled on, re-apply the saved background effect.
  // Reads mode/imagePath from refs so the handler stays fresh without
  // re-subscribing on every mode change.
  useEffect(() => {
    if (!room) return;

    const reapplyImmediately = () => {
      // Release any detached processor inside the serialized track queue so we
      // never race an in-flight apply or context-loss recovery, and start
      // applying the desired effect immediately without a 300ms raw-video gap.
      trackWorkRef.current = trackWorkRef.current
        .then(async () => {
          const previous = processorRef.current;
          if (!previous) return;
          const currentTrack = getCameraTrackRef.current();
          if (currentTrack?.getProcessor() === previous) return;
          dropProcessor();
          await destroyBackgroundProcessor(previous);
        })
        .catch(() => undefined);
      void applyEffect(modeRef.current, imagePathRef.current);
    };

    const adoptProcessor = (track: LocalVideoTrack, processor: BackgroundProcessorWrapper) => {
      if (processorRef.current === processor) return;
      stopWatchingContextRef.current?.();
      processorRef.current = processor;
      appliedRef.current = { mode: modeRef.current, imagePath: imagePathRef.current };
      stopWatchingContextRef.current = onContextLost(track, processor, () => {
        void recoverFromContextLossRef.current?.(track, processor);
      });
    };

    const handleTrackPublished = (pub: LocalTrackPublication) => {
      if (pub.source !== Track.Source.Camera) return;
      if (modeRef.current === "none") return;
      // After a full reconnect or an initial join that attached the processor
      // before publishing, LiveKit publishes the track with its processor
      // already attached: adopt it so GPU context-loss recovery is wired up.
      const publishedTrack = pub.track as LocalVideoTrack | undefined;
      const existingProcessor = publishedTrack?.getProcessor() as BackgroundProcessorWrapper | undefined;
      if (publishedTrack && existingProcessor) {
        adoptProcessor(publishedTrack, existingProcessor);
        return;
      }

      logInfo("[BackgroundEffect] Camera published, applying effect");
      reapplyImmediately();
    };

    // A camera turned back on is the same publication, so no publish event:
    // an effect chosen while it was off is applied here.
    const handleTrackUnmuted = (pub: TrackPublication, participant: Participant) => {
      if (participant !== room.localParticipant || pub.source !== Track.Source.Camera) return;
      if (modeRef.current === "none" || processorRef.current) return;

      logInfo("[BackgroundEffect] Camera back on, applying pending effect");
      reapplyImmediately();
    };

    room.on(RoomEvent.LocalTrackPublished, handleTrackPublished);
    room.on(RoomEvent.TrackUnmuted, handleTrackUnmuted);

    const existingCameraPub = room.localParticipant.getTrackPublication(Track.Source.Camera);
    const existingTrack = existingCameraPub?.track as LocalVideoTrack | undefined;
    const attachedProcessor = existingTrack?.getProcessor() as BackgroundProcessorWrapper | undefined;
    if (existingTrack && attachedProcessor && !processorRef.current) {
      // View remounted (e.g. after MeetingViewBoundary recovery) or initial
      // publish already attached the processor before connecting: adopt it.
      adoptProcessor(existingTrack, attachedProcessor);
    } else if (
      existingTrack &&
      isCapturing(existingTrack) &&
      modeRef.current !== "none" &&
      !processorRef.current &&
      !attachedProcessor
    ) {
      // The initial camera publish races the meeting UI mount (it starts on
      // SignalConnected; this hook only sees the room after Connected).
      logInfo("[BackgroundEffect] Camera already live, applying pending effect");
      reapplyImmediately();
    }

    return () => {
      room.off(RoomEvent.LocalTrackPublished, handleTrackPublished);
      room.off(RoomEvent.TrackUnmuted, handleTrackUnmuted);
    };
  }, [room, applyEffect, dropProcessor, getCameraTrackRef]);

  const invalidateApplyWork = useCallback(() => {
    applyIdRef.current++;
  }, []);

  const cleanupOnUnmount = useCallback(() => {
    const activeRoom = roomRef.current;
    if (activeRoom && activeRoom.state !== ConnectionState.Disconnected) {
      dropProcessor();
    } else {
      releaseCurrentProcessor();
    }
  }, [dropProcessor, releaseCurrentProcessor, roomRef]);

  // Cleanup on unmount: if the room is still connected (e.g. MeetingViewBoundary
  // crash recovery), keep the processor attached to the live published camera so
  // unfiltered video is never leaked while the view rebuilds. Only detach/destroy
  // when leaving or when the room is already disconnected.
  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      invalidateApplyWork();
      cleanupOnUnmount();
    };
  }, [cleanupOnUnmount, invalidateApplyWork]);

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
  processorRef.current = await applyProcessorToTrack({
    track,
    mode,
    imagePath,
    currentProcessor: processorRef.current,
  });
  saveBackgroundPreference(mode, imagePath);
}
