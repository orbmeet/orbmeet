import {
  Track,
  TrackEvent,
  type LocalTrackPublication,
  type LocalVideoTrack,
  type Room,
  type TrackPublishOptions,
  type VideoCaptureOptions,
} from "livekit-client";
import type { BackgroundProcessorWrapper, SwitchBackgroundProcessorOptions } from "@livekit/track-processors";
import { MEDIAPIPE_FILESET_PATH, SELFIE_SEGMENTER_MODEL_PATH } from "./mediapipe-assets";

export type BackgroundMode = "none" | "blur" | "image";

export interface BackgroundEffectSelection {
  mode: BackgroundMode;
  imagePath: string | null;
}

export type ActiveBackgroundEffect =
  | { mode: "blur"; imagePath: string | null }
  | { mode: "image"; imagePath: string };

const BG_STORAGE_KEY = "orbmeet.bg-effect.v1";

// MediaPipe is self-hosted (see ./mediapipe-assets): served from this origin, it
// cannot be blocked by CSP or an ad-blocker the way its CDN can.
export const PRESET_BACKGROUNDS = [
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

export function isBackgroundEffectActive(
  effect: BackgroundEffectSelection | null | undefined,
): effect is ActiveBackgroundEffect {
  if (!effect || effect.mode === "none") return false;
  return effect.mode === "blur" || Boolean(effect.imagePath);
}

/**
 * Thrown when an active background effect cannot be prepared before enabling
 * the camera. Callers keep the camera off rather than broadcasting raw video.
 */
export class BackgroundProcessorError extends Error {
  override readonly name = "BackgroundProcessorError";
  readonly causeError: unknown;

  constructor(message: string, cause?: unknown) {
    super(message);
    this.causeError = cause;
  }
}

export function loadBackgroundPreference(): BackgroundEffectSelection {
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

export function saveBackgroundPreference(mode: BackgroundMode, imagePath: string | null): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(BG_STORAGE_KEY, JSON.stringify({ mode, imagePath }));
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

/**
 * Underlying camera capture behind `track`. When a background processor is
 * active, `track.mediaStreamTrack` is the processor's processed output track
 * (which stays `"live"` and unmuted), while `_mediaStreamTrack` is the real
 * camera capture.
 */
export function rawCameraTrack(track: LocalVideoTrack): MediaStreamTrack {
  return (track as unknown as { _mediaStreamTrack?: MediaStreamTrack })._mediaStreamTrack ?? track.mediaStreamTrack;
}

/** A camera capturing right now: unmuted, with a live capture behind it. */
export function isCameraCapturing(track: LocalVideoTrack): boolean {
  return !track.isMuted && rawCameraTrack(track).readyState === "live";
}

/**
 * Whether a local camera track should be horizontally mirrored in self-view.
 * Front-facing and desktop webcams mirror like a real mirror; rear cameras
 * (`facingMode === "environment"`) must NOT be mirrored so text/whiteboards
 * remain readable. Reads `rawCameraTrack` because a background processor's
 * processed output track does not report `facingMode`.
 */
export function shouldMirrorCameraTrack(track: LocalVideoTrack | null | undefined): boolean {
  if (!track) return true;
  const settings = rawCameraTrack(track).getSettings?.();
  return settings?.facingMode !== "environment";
}

export async function destroyBackgroundProcessor(processor: BackgroundProcessorWrapper | null | undefined): Promise<void> {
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
 * Events rather than Error instances, so `String(err)` yields "[object Event]".
 */
export function describeProcessorError(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "object" && err !== null) {
    const e = err as Record<string, unknown>;
    if (typeof e.message === "string" && e.message) return e.message;
    if (e.target && typeof e.target === "object") {
      const src = (e.target as Record<string, unknown>).src;
      if (typeof src === "string") return `Failed to load resource: ${src}`;
    }
    if (typeof e.type === "string") return `Load error (${e.type})`;
  }
  return String(err);
}

/**
 * Lazily imports @livekit/track-processors and caches the module so the ~2MB
 * MediaPipe WASM stays out of the main bundle.
 */
let trackProcessorsPromise: Promise<typeof import("@livekit/track-processors")> | null = null;
async function getTrackProcessors(): Promise<typeof import("@livekit/track-processors")> {
  if (!trackProcessorsPromise) {
    trackProcessorsPromise = import("@livekit/track-processors").catch((err) => {
      trackProcessorsPromise = null;
      throw err;
    });
  }
  return trackProcessorsPromise;
}

function toSwitchOptions(effect: ActiveBackgroundEffect): SwitchBackgroundProcessorOptions {
  return effect.mode === "blur"
    ? { mode: "background-blur", blurRadius: 12 }
    : { mode: "virtual-background", imagePath: effect.imagePath };
}

export function readProcessorEffect(
  processor: BackgroundProcessorWrapper,
): BackgroundEffectSelection | null {
  const mode = (processor as { mode?: string }).mode;
  if (mode === "background-blur") return { mode: "blur", imagePath: null };
  if (mode === "disabled") return { mode: "none", imagePath: null };
  const imagePath = (processor as { transformer?: { options?: { imagePath?: string } } }).transformer?.options?.imagePath;
  if (mode === "virtual-background" && typeof imagePath === "string") {
    return { mode: "image", imagePath };
  }
  return null;
}

export function processorMatchesEffect(
  processor: BackgroundProcessorWrapper,
  effect: ActiveBackgroundEffect,
): boolean {
  const active = readProcessorEffect(processor);
  if (!active || active.mode !== effect.mode) return false;
  return effect.mode === "blur" || active.imagePath === effect.imagePath;
}

/**
 * LiveKit's BackgroundTransformer.init() catches and logs image-load errors
 * instead of rejecting, which leaves the WebGL composite passing raw camera
 * frames through as the background. Pre-loading the image directly on the
 * transformer surfaces load/decode failures before any frames are published,
 * and caches the ImageBitmap so init() reuses it without a second fetch.
 */
async function preloadBackgroundImage(
  processor: BackgroundProcessorWrapper,
  imagePath: string,
): Promise<void> {
  const transformer = (
    processor as {
      transformer?: {
        loadAndSetBackground?: (path: string) => Promise<void>;
      };
    }
  ).transformer;
  if (typeof transformer?.loadAndSetBackground !== "function") return;
  await transformer.loadAndSetBackground(imagePath);
}

/**
 * Build a MediaPipe background processor ready to pass into
 * `localParticipant.setCameraEnabled(true, { processor })` so LiveKit attaches
 * and initializes the effect before publishing any frames to the SFU.
 */
async function createBackgroundProcessor(
  mode: Exclude<BackgroundMode, "none">,
  imagePath: string | null,
  onUnsupported?: () => void,
): Promise<BackgroundProcessorWrapper> {
  if (mode === "image" && !imagePath) {
    throw new Error("Choose an image before enabling a virtual background.");
  }
  const mod = await getTrackProcessors();
  if (typeof mod.supportsBackgroundProcessors === "function" && !mod.supportsBackgroundProcessors()) {
    onUnsupported?.();
    throw new Error("Background effects are not supported in this browser.");
  }
  const processorOptions = toSwitchOptions(
    mode === "blur" ? { mode: "blur", imagePath: null } : { mode: "image", imagePath: imagePath as string },
  );
  // Without Insertable Streams / Breakout Box (both Processor AND Generator),
  // LiveKit's ProcessorWrapper falls back to a main-thread 2D canvas timer
  // polling at 2× maxFps. Capping to 15 fps there cuts main-thread contention.
  const hasModernApi =
    typeof (globalThis as { MediaStreamTrackProcessor?: unknown }).MediaStreamTrackProcessor === "function" &&
    typeof (globalThis as { MediaStreamTrackGenerator?: unknown }).MediaStreamTrackGenerator === "function";
  const processor = mod.BackgroundProcessor({
    ...processorOptions,
    ...(hasModernApi ? {} : { maxFps: 15 }),
    assetPaths: {
      tasksVisionFileSet: MEDIAPIPE_FILESET_PATH,
      modelAssetPath: SELFIE_SEGMENTER_MODEL_PATH,
    },
  });
  // @livekit/track-processors@0.9.0 starts with `isFirstFrame = true`, which
  // enqueues frame 1 raw/unblurred (the initial WebRTC keyframe) and awaits
  // `requestVideoFrameCallback` with no timeout (freezing hidden-tab init).
  // Clearing `isFirstFrame` segments frame 1 before broadcast and avoids hangs.
  const transformer = (processor as { transformer?: { isFirstFrame?: boolean } }).transformer;
  if (transformer && typeof transformer.isFirstFrame === "boolean") {
    transformer.isFirstFrame = false;
  }
  if (mode === "image") {
    try {
      await preloadBackgroundImage(processor, imagePath as string);
    } catch (error) {
      await destroyBackgroundProcessor(processor);
      throw error;
    }
  }
  return processor;
}

async function switchBackgroundProcessor(
  processor: BackgroundProcessorWrapper,
  effect: ActiveBackgroundEffect,
  onUnsupported?: () => void,
): Promise<void> {
  const mod = await getTrackProcessors();
  if (typeof mod.supportsBackgroundProcessors === "function" && !mod.supportsBackgroundProcessors()) {
    onUnsupported?.();
    throw new Error("Background effects are not supported in this browser.");
  }
  await processor.switchTo(toSwitchOptions(effect));
}

/**
 * Shared processor transition for an existing video track (both live-room and
 * pre-join preview): removes, switches in place, or creates and attaches a
 * MediaPipe processor. Returns the active processor (or `null` when cleared /
 * aborted).
 */
export async function applyProcessorToTrack(options: {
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
  const activeEffect: ActiveBackgroundEffect =
    mode === "blur" ? { mode: "blur", imagePath: null } : { mode: "image", imagePath: imagePath as string };

  if (currentProcessor) {
    const mod = await getTrackProcessors();
    if (isAborted?.()) return currentProcessor;
    if (typeof mod.supportsBackgroundProcessors === "function" && !mod.supportsBackgroundProcessors()) {
      onUnsupported?.();
      throw new Error("Background effects are not supported in this browser.");
    }
    await currentProcessor.switchTo(toSwitchOptions(activeEffect));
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
 * Calls `onLost` when the effect loses its GPU context (driver reset, GPU
 * process restart, laptop wake). LiveKit restarts the processor on camera
 * switches and unmutes, replacing its canvas, so the listener follows each
 * `TrackEvent.Restarted`.
 */
export function watchProcessorContextLoss(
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

export type CameraEnableParticipant = Pick<Room["localParticipant"], "setCameraEnabled"> &
  Partial<Pick<Room["localParticipant"], "getTrackPublication" | "unpublishTrack">>;

function callSetCameraEnabled(
  participant: CameraEnableParticipant,
  captureOptions: VideoCaptureOptions | undefined,
  publishOptions: TrackPublishOptions | undefined,
): Promise<LocalTrackPublication | undefined> {
  if (publishOptions !== undefined) {
    return participant.setCameraEnabled(true, captureOptions, publishOptions);
  }
  if (captureOptions !== undefined) {
    return participant.setCameraEnabled(true, captureOptions);
  }
  return participant.setCameraEnabled(true);
}

/**
 * Enables the local camera while enforcing the background-effect privacy
 * invariant: when blur or a virtual background is active, the processor MUST
 * be attached and initialized before LiveKit publishes or unmutes any frames.
 *
 * Why this cannot just call `setCameraEnabled(true, { processor })`:
 * LiveKit's `LocalParticipant.setTrackEnabled` ignores `captureOptions` when a
 * muted camera publication already exists and simply calls `track.unmute()`.
 * If that muted track has no processor attached (e.g. the user picked blur
 * while the camera was off, or a dead processor was detached while muted),
 * unmuting it would broadcast raw frames until the background hook caught up.
 * Unpublishing the stale processor-less muted track first forces LiveKit to
 * create and process the new track before a single frame reaches the SFU.
 */
export async function enableCameraWithBackground(
  participant: CameraEnableParticipant,
  options: {
    captureOptions?: VideoCaptureOptions;
    publishOptions?: TrackPublishOptions;
    backgroundEffect?: BackgroundEffectSelection | null;
    onUnsupported?: () => void;
    signal?: AbortSignal;
  } = {},
): Promise<LocalTrackPublication | undefined> {
  const { captureOptions, publishOptions, backgroundEffect, onUnsupported, signal } = options;
  if (signal?.aborted) return undefined;
  const existingPub = participant.getTrackPublication?.(Track.Source.Camera);
  const existingTrack = existingPub?.track as LocalVideoTrack | undefined;
  const existingProcessor = existingTrack?.getProcessor?.() as BackgroundProcessorWrapper | undefined;

  if (!isBackgroundEffectActive(backgroundEffect)) {
    // Drop a stale processor from a muted track when the user turned effects
    // off while muted, so unmuting does not pay to restart an unwanted pipeline.
    if (existingTrack && existingProcessor && existingTrack.isMuted && participant.unpublishTrack) {
      await participant.unpublishTrack(existingTrack, true);
      if (signal?.aborted) return undefined;
    }
    return callSetCameraEnabled(participant, captureOptions, publishOptions);
  }

  // An existing camera track with an attached processor keeps its processor
  // across `track.unmute()` (LiveKit restarts the processor BEFORE replacing
  // the sender's track). Ensure its mode matches before unmuting.
  if (existingTrack && existingProcessor) {
    if (!processorMatchesEffect(existingProcessor, backgroundEffect) && typeof existingProcessor.switchTo === "function") {
      try {
        await switchBackgroundProcessor(existingProcessor, backgroundEffect, onUnsupported);
      } catch (error) {
        throw new BackgroundProcessorError(describeProcessorError(error), error);
      }
      if (signal?.aborted) return undefined;
    }
    return callSetCameraEnabled(participant, captureOptions, publishOptions);
  }

  // Fail closed: prepare the processor before touching the camera or
  // unpublishing an existing muted track. If processor setup fails, leave the
  // camera off rather than broadcasting an unfiltered background.
  let processor: BackgroundProcessorWrapper;
  try {
    processor = await createBackgroundProcessor(backgroundEffect.mode, backgroundEffect.imagePath, onUnsupported);
  } catch (error) {
    throw new BackgroundProcessorError(describeProcessorError(error), error);
  }

  if (signal?.aborted) {
    await destroyBackgroundProcessor(processor);
    return undefined;
  }

  if (existingTrack && participant.unpublishTrack) {
    try {
      await participant.unpublishTrack(existingTrack, true);
    } catch (error) {
      await destroyBackgroundProcessor(processor);
      throw error;
    }
    if (signal?.aborted) {
      await destroyBackgroundProcessor(processor);
      return undefined;
    }
  }

  const captureWithProcessor: VideoCaptureOptions = {
    ...captureOptions,
    processor,
  };
  try {
    return await callSetCameraEnabled(participant, captureWithProcessor, publishOptions);
  } catch (error) {
    await destroyBackgroundProcessor(processor);
    throw error;
  }
}
