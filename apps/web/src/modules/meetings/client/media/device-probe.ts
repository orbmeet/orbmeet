import { emitMeetingEntryDiagnostic } from "../entry/diagnostics";
import { classifyDeviceFailure, type MediaKindStatus } from "../pre-join-device-status";
import {
  getConcreteTrackDeviceId,
  isMediaPermissionFailure,
  isSystemPermissionDenial,
  queryMediaPermission,
  stopTrack,
  withProbeTimeout,
  type DeviceInventory,
  type DeviceInventorySnapshot,
} from "./devices";

const TIMEOUT_MS = 8_000;
export type ProbeKind = "audio" | "video" | "audio_video";

interface ProbeResult {
  camera: MediaKindStatus;
  microphone: MediaKindStatus;
  videoId?: string;
  inventory: DeviceInventorySnapshot | null;
}

interface Attempt {
  stream?: MediaStream;
  error?: unknown;
  timedOut?: boolean;
}

function status(attempt: Attempt, granted: boolean, count: number | null): MediaKindStatus {
  if (granted) return { state: "ready" };
  return {
    state: "unavailable",
    reason: classifyDeviceFailure({ error: attempt.error, enumeratedCount: count, timedOut: attempt.timedOut }),
  };
}

// Never repeat a joint permission prompt after a refusal. If one kind was
// denied individually, the other can still provide a working preview.
async function fallback(combined: Attempt): Promise<{ video: boolean; audio: boolean }> {
  const { error, timedOut } = combined;
  if (!timedOut && (!isMediaPermissionFailure(error) || isSystemPermissionDenial(error))) {
    return { video: true, audio: true };
  }
  const [video, audio] = await Promise.all([queryMediaPermission("camera"), queryMediaPermission("microphone")]);
  if (timedOut) {
    const granted = video === "granted" && audio === "granted";
    return { video: granted, audio: granted };
  }
  return { video: audio === "denied" && video !== "denied", audio: video === "denied" && audio !== "denied" };
}

/** Own all probe streams until enumeration completes or the user leaves pre-join. */
export async function probeDevices(
  kind: ProbeKind,
  inventory: DeviceInventory,
  signal: AbortSignal,
  onLate: () => void,
): Promise<ProbeResult> {
  const unsupported = typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia ||
    !navigator.mediaDevices?.enumerateDevices;
  const insecure = typeof window !== "undefined" && !window.isSecureContext;
  if (unsupported || insecure) {
    const unavailable: MediaKindStatus = { state: "unavailable", reason: insecure ? "insecure-context" : "unsupported" };
    return { camera: unavailable, microphone: unavailable, inventory: null };
  }

  const tracks = new Set<MediaStreamTrack>();
  const release = () => {
    for (const track of tracks) stopTrack(track);
    tracks.clear();
  };
  signal.addEventListener("abort", release, { once: true });

  const request = async (source: ProbeKind): Promise<Attempt> => {
    signal.throwIfAborted();
    try {
      const stream = await withProbeTimeout(
        navigator.mediaDevices.getUserMedia({ audio: source !== "video", video: source !== "audio" }),
        TIMEOUT_MS,
        () => emitMeetingEntryDiagnostic("device_probe_timeout", { kind: source, timeoutMs: TIMEOUT_MS }),
        late => {
          if (late.status === "fulfilled") late.value.getTracks().forEach(stopTrack);
          if (!signal.aborted) onLate();
        },
      );
      if (!stream) return { timedOut: true };
      for (const track of stream.getTracks()) {
        if (signal.aborted) stopTrack(track);
        else tracks.add(track);
      }
      return { stream };
    } catch (error) {
      return { error };
    }
  };

  try {
    const first = await request(kind);
    signal.throwIfAborted();
    let video = first;
    let audio = first;
    let usedSeparateProbes = false;
    if (kind === "audio_video" && !first.stream) {
      const retry = await fallback(first);
      signal.throwIfAborted();
      usedSeparateProbes = retry.video || retry.audio;
      [video, audio] = await Promise.all([
        retry.video ? request("video") : first,
        retry.audio ? request("audio") : first,
      ]);
    }
    signal.throwIfAborted();
    const camera = video.stream?.getVideoTracks()[0];
    const microphone = audio.stream?.getAudioTracks()[0];
    const inv = await inventory.refresh({
      onTimeout: () => emitMeetingEntryDiagnostic("device_probe_timeout", { kind: "enumerate", timeoutMs: TIMEOUT_MS }),
    });
    signal.throwIfAborted();
    if (kind === "audio_video") {
      emitMeetingEntryDiagnostic("device_probe_completed", {
        videoDevices: inv?.videoInputs.length,
        audioDevices: inv?.audioInputs.length,
        rawVideoCount: inv?.rawVideoCount,
        rawAudioCount: inv?.rawAudioCount,
        videoGranted: Boolean(camera),
        audioGranted: Boolean(microphone),
        videoErrorName: video.error instanceof Error ? video.error.name : null,
        audioErrorName: audio.error instanceof Error ? audio.error.name : null,
        usedSeparateProbes,
        videoProbeTimedOut: Boolean(video.timedOut),
        audioProbeTimedOut: Boolean(audio.timedOut),
        enumerateTimedOut: !inv,
      });
    }
    return {
      camera: status(video, Boolean(camera), inv?.rawVideoCount ?? null),
      microphone: status(audio, Boolean(microphone), inv?.rawAudioCount ?? null),
      videoId: getConcreteTrackDeviceId(camera),
      inventory: inv,
    };
  } finally {
    signal.removeEventListener("abort", release);
    release();
  }
}

export function buildDeviceNote(
  videoReady: boolean,
  audioReady: boolean,
  inv: DeviceInventorySnapshot | null,
): string | null {
  if (!inv) {
    return videoReady || audioReady
      ? "Device discovery is taking longer than expected. Your available camera and microphone will keep using the system defaults."
      : null;
  }
  const unlisted = [
    ...(videoReady && inv.videoInputs.length === 0 ? ["camera"] : []),
    ...(audioReady && inv.audioInputs.length === 0 ? ["microphone"] : []),
  ];
  if (unlisted.length === 2) {
    return "Your camera and microphone are available, but this browser could not list them. The system defaults will be used.";
  }
  if (unlisted.length === 1) {
    return `Your ${unlisted[0]} is available, but this browser could not list it. The system default will be used.`;
  }
  return null;
}
