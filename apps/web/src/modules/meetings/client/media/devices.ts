import { canSelectAudioOutput } from "@/modules/meetings/client/speaker-test";

const BROWSER_DEFAULT_DEVICE_ID = "default";

const SYSTEM_DENIAL_MESSAGES = new Set([
  "Permission denied by system",
  "System Permissions prevented access to audio capture device",
]);

export function isMediaPermissionFailure(error: unknown): boolean {
  return error instanceof Error && error.name === "NotAllowedError";
}

export function isSystemPermissionDenial(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.name === "NotAllowedError" &&
    SYSTEM_DENIAL_MESSAGES.has(error.message)
  );
}

export type MediaCaptureFailureKind =
  | "system-denied"
  | "permission-denied"
  | "not-found"
  | "device-in-use"
  | "constraints"
  | "unknown";

export function classifyMediaCaptureFailure(error: unknown): MediaCaptureFailureKind {
  const name = error instanceof Error ? error.name : "";
  if (isSystemPermissionDenial(error)) return "system-denied";
  if (name === "NotAllowedError" || name === "SecurityError") return "permission-denied";
  if (name === "NotFoundError") return "not-found";
  if (name === "NotReadableError") return "device-in-use";
  if (name === "OverconstrainedError") return "constraints";
  return "unknown";
}

export function isConcreteMediaDeviceId(
  deviceId: string | null | undefined,
): deviceId is string {
  return (
    typeof deviceId === "string" &&
    deviceId.length > 0 &&
    deviceId !== BROWSER_DEFAULT_DEVICE_ID
  );
}

export function getConcreteTrackDeviceId(
  track: Pick<MediaStreamTrack, "getSettings"> | null | undefined,
): string | undefined {
  const deviceId = track?.getSettings?.().deviceId;
  return isConcreteMediaDeviceId(deviceId) ? deviceId : undefined;
}

function getConcreteMediaDevices(
  devices: readonly MediaDeviceInfo[],
  kind: MediaDeviceKind,
): MediaDeviceInfo[] {
  const seen = new Set<string>();
  const out: MediaDeviceInfo[] = [];
  for (const device of devices) {
    if (device.kind !== kind || !isConcreteMediaDeviceId(device.deviceId)) continue;
    if (seen.has(device.deviceId)) continue;
    seen.add(device.deviceId);
    out.push(device);
  }
  return out;
}

function hasUnexposedMediaDevices(
  devices: readonly Pick<MediaDeviceInfo, "kind" | "deviceId">[],
  kind: MediaDeviceKind,
): boolean {
  return devices.some((device) => device.kind === kind && device.deviceId === "");
}

const TRAILING_HARDWARE_ID_RE = /\s*\([0-9a-fA-F]{4}:[0-9a-fA-F]{4}\)\s*$/;

/** Strips raw USB/PCI VID:PID hex suffixes (e.g. `(1C1C:B782)`) from browser device labels. */
export function cleanMediaDeviceLabel(label: string): string {
  return label.replace(TRAILING_HARDWARE_ID_RE, "").trim();
}

export function selectedDeviceLabel(
  devices: readonly Pick<MediaDeviceInfo, "deviceId" | "label">[],
  deviceId: string | undefined,
  kind: "microphone" | "camera",
): string {
  if (!deviceId) return `Default ${kind}`;
  const selected = devices.find((device) => device.deviceId === deviceId);
  const cleaned = selected?.label ? cleanMediaDeviceLabel(selected.label) : "";
  return cleaned || (kind === "microphone" ? "Microphone" : "Camera");
}

export async function queryMediaPermission(
  name: "camera" | "microphone",
): Promise<PermissionState | null> {
  try {
    const status = await navigator.permissions?.query({ name });
    return status?.state ?? null;
  } catch {
    return null;
  }
}

/**
 * Waits at most `timeoutMs` for a browser media call (`getUserMedia` /
 * `enumerateDevices`), returning `null` on timeout and forwarding any late
 * settlement to `onLate` so late streams are stopped rather than leaked.
 */
export function withProbeTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  onTimeout: () => void,
  onLate?: (result: PromiseSettledResult<T>) => void,
): Promise<T | null> {
  let timedOut = false;
  let timeoutId: ReturnType<typeof setTimeout> | null = null;

  const timeout = new Promise<null>((resolve) => {
    timeoutId = setTimeout(() => {
      timedOut = true;
      onTimeout();
      resolve(null);
    }, timeoutMs);
  });

  promise.then(
    (value) => {
      if (timedOut) onLate?.({ status: "fulfilled", value });
    },
    (reason: unknown) => {
      if (timedOut) onLate?.({ status: "rejected", reason });
    },
  );

  return Promise.race([promise, timeout]).finally(() => {
    if (timeoutId !== null) clearTimeout(timeoutId);
  });
}

export function stopTrack(track: MediaStreamTrack): void {
  if (track.readyState === "ended") return;
  try {
    track.stop();
  } catch {
    // A device can disappear between the readyState check and stop().
  }
}

export async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  message: string,
  signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
    if (signal) {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
    }
  });
  try {
    return await Promise.race([promise, deadline]);
  } finally {
    clearTimeout(timer);
    if (abort) signal?.removeEventListener("abort", abort);
  }
}

export interface DeviceInventorySnapshot {
  generation: number;
  videoInputs: MediaDeviceInfo[];
  audioInputs: MediaDeviceInfo[];
  audioOutputs: MediaDeviceInfo[];
  rawVideoCount: number | null;
  rawAudioCount: number | null;
  hasUnexposedVideo: boolean;
  hasUnexposedAudio: boolean;
  defaultAudioInputGroupId: string | undefined;
  defaultAudioInputDeviceId: string | undefined;
  timedOut: boolean;
}

const EMPTY_INVENTORY: DeviceInventorySnapshot = {
  generation: 0,
  videoInputs: [],
  audioInputs: [],
  audioOutputs: [],
  rawVideoCount: null,
  rawAudioCount: null,
  hasUnexposedVideo: false,
  hasUnexposedAudio: false,
  defaultAudioInputGroupId: undefined,
  defaultAudioInputDeviceId: undefined,
  timedOut: false,
};

function snapshotFromRawDevices(
  devices: readonly MediaDeviceInfo[],
  timedOut: boolean,
  generation: number,
): DeviceInventorySnapshot {
  const audioInputs = getConcreteMediaDevices(devices, "audioinput");
  // Chromium exposes a literal `"default"` audioinput entry; Safari and Firefox
  // omit it and put the OS default microphone first (`audioInputs[0]`).
  const defaultMic =
    devices.find((d) => d.kind === "audioinput" && d.deviceId === BROWSER_DEFAULT_DEVICE_ID) ??
    audioInputs[0];
  return {
    generation,
    videoInputs: getConcreteMediaDevices(devices, "videoinput"),
    audioInputs,
    audioOutputs: canSelectAudioOutput() ? getConcreteMediaDevices(devices, "audiooutput") : [],
    rawVideoCount: devices.filter((d) => d.kind === "videoinput").length,
    rawAudioCount: devices.filter((d) => d.kind === "audioinput").length,
    hasUnexposedVideo: hasUnexposedMediaDevices(devices, "videoinput"),
    hasUnexposedAudio: hasUnexposedMediaDevices(devices, "audioinput"),
    defaultAudioInputGroupId: defaultMic?.groupId || undefined,
    defaultAudioInputDeviceId: isConcreteMediaDeviceId(defaultMic?.deviceId)
      ? defaultMic.deviceId
      : undefined,
    timedOut,
  };
}

/**
 * Single route-scoped device enumerator. Runs completely outside mic/camera
 * mutation queues so a stalled `enumerateDevices()` never blocks mute or
 * camera-off, and uses a monotonic generation counter so late-resolving scans
 * never overwrite fresher `devicechange` results.
 */
export class DeviceInventory {
  private snapshot: DeviceInventorySnapshot = EMPTY_INVENTORY;
  private generation = 0;
  private listening = false;
  private disposed = false;
  private readonly listeners = new Set<(snapshot: DeviceInventorySnapshot) => void>();

  constructor(private readonly enumerateTimeoutMs = 8_000) {}

  getSnapshot = (): DeviceInventorySnapshot => this.snapshot;

  getGeneration(): number {
    return this.generation;
  }

  subscribe(listener: (snapshot: DeviceInventorySnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  startListening(): void {
    if (this.listening || this.disposed) return;
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.addEventListener) return;
    this.listening = true;
    navigator.mediaDevices.addEventListener("devicechange", this.handleDeviceChange);
  }

  stopListening(): void {
    this.generation += 1;
    if (this.listening && typeof navigator !== "undefined") {
      navigator.mediaDevices?.removeEventListener?.("devicechange", this.handleDeviceChange);
    }
    this.listening = false;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stopListening();
    this.listeners.clear();
  }

  async refresh(options: { onTimeout?: () => void } = {}): Promise<DeviceInventorySnapshot | null> {
    if (this.disposed || typeof navigator === "undefined" || !navigator.mediaDevices?.enumerateDevices) {
      return null;
    }
    const gen = ++this.generation;
    const raw = await withProbeTimeout(
      navigator.mediaDevices.enumerateDevices(),
      this.enumerateTimeoutMs,
      () => {
        if (!this.disposed && gen === this.generation) {
          this.publish({ ...this.snapshot, timedOut: true });
          options.onTimeout?.();
        }
      },
      (late) => {
        // Only apply a late enumeration if no newer scan or devicechange superseded it.
        if (!this.disposed && gen === this.generation && late.status === "fulfilled") {
          this.publish(snapshotFromRawDevices(late.value, false, gen));
        }
      },
    );
    if (this.disposed || gen !== this.generation || raw === null) return null;
    const next = snapshotFromRawDevices(raw, false, gen);
    this.publish(next);
    return next;
  }

  private handleDeviceChange = (): void => {
    void this.refresh().catch(() => undefined);
  };

  private publish(next: DeviceInventorySnapshot): void {
    this.snapshot = next;
    for (const listener of this.listeners) listener(next);
  }
}
