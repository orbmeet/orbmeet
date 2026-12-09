import type { BackgroundProcessorWrapper, SwitchBackgroundProcessorOptions } from "@livekit/track-processors";
import { MEDIAPIPE_FILESET_PATH, SELFIE_SEGMENTER_MODEL_PATH } from "@/modules/meetings/client/mediapipe-assets";

export type BackgroundMode = "none" | "blur" | "image";

export interface BackgroundEffectSelection {
  mode: BackgroundMode;
  imagePath: string | null;
}

export type ActiveBackgroundEffect =
  | { mode: "blur"; imagePath: string | null }
  | { mode: "image"; imagePath: string };

const BG_STORAGE_KEY = "orbmeet.bg-effect.v1";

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
 * Thrown when an active background effect cannot be prepared or verified.
 * Callers fail closed (keep camera off / rollback) rather than broadcasting raw video.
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

export async function destroyBackgroundProcessor(
  processor: BackgroundProcessorWrapper | null | undefined,
): Promise<void> {
  if (!processor || typeof (processor as { destroy?: unknown }).destroy !== "function") return;
  try {
    await (processor as { destroy: () => Promise<void> | void }).destroy();
  } catch {
    // Best-effort cleanup only.
  }
}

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

/**
 * Verifies a background image loads and decodes cleanly *before* calling
 * `processor.switchTo(...)` so a broken URL never mutates `BackgroundTransformer`
 * options into raw-frame passthrough.
 */
async function verifyBackgroundImageLoads(imagePath: string): Promise<void> {
  if (typeof Image === "undefined") return;
  const img = new Image();
  await new Promise<void>((resolve, reject) => {
    img.crossOrigin = "Anonymous";
    img.onload = () => resolve();
    img.onerror = () => reject(new Error(`Failed to load background image: ${imagePath}`));
    img.src = imagePath;
  });
  if (typeof createImageBitmap === "function") {
    const bitmap = await createImageBitmap(img);
    bitmap.close();
  }
}

async function preloadOnTransformer(
  processor: BackgroundProcessorWrapper,
  imagePath: string,
): Promise<void> {
  const transformer = (
    processor as {
      transformer?: { loadAndSetBackground?: (path: string) => Promise<void> };
    }
  ).transformer;
  if (typeof transformer?.loadAndSetBackground !== "function") {
    throw new BackgroundProcessorError("Background processor image preload hook is unavailable.");
  }
  await transformer.loadAndSetBackground(imagePath);
}

/**
 * Creates a MediaPipe background processor ready for `track.setProcessor()`.
 *
 * Fails closed:
 * 1. Enforces `transformer.isFirstFrame = false` (throws `BackgroundProcessorError`
 *    if the field is missing instead of silently leaking frame 1 raw).
 * 2. Preloads virtual-background images before returning so `init()` cannot
 *    swallow a load error and composite raw video.
 */
export async function createBackgroundProcessor(
  effect: ActiveBackgroundEffect,
  onUnsupported?: () => void,
): Promise<BackgroundProcessorWrapper> {
  try {
    const mod = await getTrackProcessors();
    if (typeof mod.supportsBackgroundProcessors === "function" && !mod.supportsBackgroundProcessors()) {
      onUnsupported?.();
      throw new Error("Background effects are not supported in this browser.");
    }
    const hasModernApi =
      typeof (globalThis as { MediaStreamTrackProcessor?: unknown }).MediaStreamTrackProcessor === "function" &&
      typeof (globalThis as { MediaStreamTrackGenerator?: unknown }).MediaStreamTrackGenerator === "function";

    const processor = mod.BackgroundProcessor({
      ...toSwitchOptions(effect),
      ...(hasModernApi ? {} : { maxFps: 15 }),
      assetPaths: {
        tasksVisionFileSet: MEDIAPIPE_FILESET_PATH,
        modelAssetPath: SELFIE_SEGMENTER_MODEL_PATH,
      },
    });

    const transformer = (processor as { transformer?: { isFirstFrame?: unknown } }).transformer;
    if (!transformer || typeof transformer.isFirstFrame !== "boolean") {
      await destroyBackgroundProcessor(processor);
      throw new Error("Background processor first-frame guard is unavailable.");
    }
    transformer.isFirstFrame = false;

    if (effect.mode === "image") {
      try {
        await preloadOnTransformer(processor, effect.imagePath);
      } catch (err) {
        await destroyBackgroundProcessor(processor);
        throw err;
      }
    }
    return processor;
  } catch (err) {
    if (err instanceof BackgroundProcessorError) throw err;
    throw new BackgroundProcessorError(describeProcessorError(err), err);
  }
}

/**
 * Switches an active processor between blur and image effects. Pre-validates
 * image URLs before mutating the transformer, and reverts to `fallback` if
 * `switchTo` rejects.
 */
export async function switchBackgroundProcessor(
  processor: BackgroundProcessorWrapper,
  effect: ActiveBackgroundEffect,
  fallback: ActiveBackgroundEffect | null,
  onUnsupported?: () => void,
): Promise<void> {
  try {
    const mod = await getTrackProcessors();
    if (typeof mod.supportsBackgroundProcessors === "function" && !mod.supportsBackgroundProcessors()) {
      onUnsupported?.();
      throw new Error("Background effects are not supported in this browser.");
    }
    if (effect.mode === "image") {
      await verifyBackgroundImageLoads(effect.imagePath);
    }
    try {
      await processor.switchTo(toSwitchOptions(effect));
    } catch (err) {
      if (fallback) {
        await processor.switchTo(toSwitchOptions(fallback)).catch(() => undefined);
      }
      throw err;
    }
  } catch (err) {
    if (err instanceof BackgroundProcessorError) throw err;
    throw new BackgroundProcessorError(describeProcessorError(err), err);
  }
}

export function watchProcessorContextLoss(
  processor: BackgroundProcessorWrapper,
  onLost: () => void,
): () => void {
  const canvas = processor.canvas;
  canvas?.addEventListener("webglcontextlost", onLost);
  return () => {
    canvas?.removeEventListener("webglcontextlost", onLost);
  };
}
