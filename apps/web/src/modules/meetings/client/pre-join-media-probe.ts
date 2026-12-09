export function isMediaPermissionFailure(error: unknown): boolean {
  return error instanceof Error && error.name === "NotAllowedError";
}

/**
 * Chromium's messages when the operating system, not the person, refused: the
 * browser has no camera, microphone or screen-recording access in macOS's or
 * Windows's privacy settings. The error is the same `NotAllowedError` a
 * refused prompt gives, and the message is the only difference
 * (third_party/blink/renderer/modules/mediastream/user_media_processor.cc).
 * Firefox and Safari do not tell the two apart.
 */
const SYSTEM_DENIAL_MESSAGES = new Set([
  "Permission denied by system",
  "System Permissions prevented access to audio capture device",
]);

/** The operating system refused the browser access; nothing in the page or the browser can grant it. */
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
  if (name === "NotAllowedError" || name === "SecurityError") {
    return "permission-denied";
  }
  if (name === "NotFoundError") return "not-found";
  if (name === "NotReadableError") return "device-in-use";
  if (name === "OverconstrainedError") return "constraints";
  return "unknown";
}

/**
 * A permission rejection must not immediately trigger a second browser prompt.
 * Hardware/constraint failures can be retried per kind to salvage the working
 * camera or microphone.
 */
export function shouldRetryMediaKindsSeparately(error: unknown): boolean {
  return !isMediaPermissionFailure(error);
}

export type PreJoinMediaProbeKind = "audio_video" | "audio" | "video";

export interface PreJoinMediaAcquisition {
  streams: MediaStream[];
  audioStream: MediaStream | null;
  videoStream: MediaStream | null;
  audioError: unknown | null;
  videoError: unknown | null;
  usedSeparateProbes: boolean;
}

/** What the browser has stored for a kind; null where it cannot say. */
export type MediaPermissionQuery = (name: "camera" | "microphone") => Promise<PermissionState | null>;

/** `navigator.permissions` for the camera or microphone; null where unsupported (Firefox before 131). */
export async function queryMediaPermission(name: "camera" | "microphone"): Promise<PermissionState | null> {
  try {
    const status = await navigator.permissions?.query({ name });
    return status?.state ?? null;
  } catch {
    return null;
  }
}

/**
 * Which kinds may still open after the combined request was refused.
 *
 * `getUserMedia` is all or nothing: a camera the browser may not use refuses
 * the microphone asked for with it. Two refusals are about one kind only, and
 * neither puts up another prompt when the other kind is asked for alone:
 *
 * - The operating system blocks one kind for the browser (macOS or Windows
 *   privacy settings with the camera off and the microphone on — a managed
 *   Mac often ships that way). Chromium says so, not which kind.
 * - The site has one kind blocked and the other not: the camera set to Block
 *   in an earlier visit. That is what a stored `denied` on only one says.
 *
 * Any other refusal — the person answering this prompt with Block, or a
 * browser that cannot say what is stored — is left alone, so nobody is
 * prompted twice.
 */
async function bothKindsGranted(queryPermission: MediaPermissionQuery | undefined): Promise<boolean> {
  if (!queryPermission) return false;
  const [camera, microphone] = await Promise.all([queryPermission("camera"), queryPermission("microphone")]);
  return camera === "granted" && microphone === "granted";
}

async function kindsWorthRetrying(
  error: unknown,
  queryPermission: MediaPermissionQuery | undefined,
): Promise<{ video: boolean; audio: boolean }> {
  if (isSystemPermissionDenial(error)) return { video: true, audio: true };
  if (!queryPermission) return { video: false, audio: false };
  const [camera, microphone] = await Promise.all([queryPermission("camera"), queryPermission("microphone")]);
  if ((camera === "denied") === (microphone === "denied")) return { video: false, audio: false };
  return { video: camera !== "denied", audio: microphone !== "denied" };
}

export async function acquirePreJoinMedia(
  request: (
    constraints: MediaStreamConstraints,
    kind: PreJoinMediaProbeKind,
  ) => Promise<MediaStream | null>,
  queryPermission?: MediaPermissionQuery,
  signal?: AbortSignal,
): Promise<PreJoinMediaAcquisition> {
  const abortedResult = (): PreJoinMediaAcquisition => ({
    streams: [],
    audioStream: null,
    videoStream: null,
    audioError: null,
    videoError: null,
    usedSeparateProbes: false,
  });

  if (signal?.aborted) return abortedResult();

  let retry = { video: true, audio: true };
  let refusal: unknown = null;
  try {
    const combined = await request(
      { audio: true, video: true },
      "audio_video",
    );
    if (combined) {
      if (signal?.aborted) {
        combined.getTracks().forEach((track) => track.stop());
        return abortedResult();
      }
      return {
        streams: [combined],
        audioStream: combined,
        videoStream: combined,
        audioError: null,
        videoError: null,
        usedSeparateProbes: false,
      };
    }
    if (signal?.aborted) return abortedResult();
    // No answer in time. With both kinds already granted no prompt is open,
    // so a device hung (a wedged camera holds the microphone asked for with
    // it): ask for each alone. Otherwise the person may still be answering
    // the prompt, and a second request would only queue behind it; their
    // answer arrives late and is handled there.
    if (!(await bothKindsGranted(queryPermission)) || signal?.aborted) {
      return abortedResult();
    }
  } catch (error) {
    if (signal?.aborted) return abortedResult();
    if (!shouldRetryMediaKindsSeparately(error)) {
      retry = await kindsWorthRetrying(error, queryPermission);
      if (signal?.aborted) return abortedResult();
      refusal = error;
      if (!retry.video && !retry.audio) {
        return {
          streams: [],
          audioStream: null,
          videoStream: null,
          audioError: error,
          videoError: error,
          usedSeparateProbes: false,
        };
      }
    }
  }

  if (signal?.aborted) return abortedResult();

  const [video, audio] = await Promise.allSettled([
    retry.video ? request({ video: true }, "video") : Promise.reject(refusal),
    retry.audio ? request({ audio: true }, "audio") : Promise.reject(refusal),
  ]);
  const videoStream = video.status === "fulfilled" ? video.value : null;
  const audioStream = audio.status === "fulfilled" ? audio.value : null;

  if (signal?.aborted) {
    videoStream?.getTracks().forEach((track) => track.stop());
    audioStream?.getTracks().forEach((track) => track.stop());
    return abortedResult();
  }

  return {
    streams: [...new Set([videoStream, audioStream].filter((stream) => stream !== null))],
    audioStream,
    videoStream,
    audioError: audio.status === "rejected" ? audio.reason : null,
    videoError: video.status === "rejected" ? video.reason : null,
    usedSeparateProbes: true,
  };
}

/**
 * Wait at most `timeoutMs` for a browser media call; null once it gives up.
 *
 * Not `withTimeout`: `getUserMedia` and `enumerateDevices` cannot be
 * cancelled, so the call still settles after the deadline — often because a
 * person took their time over the permission prompt. `onLate` receives how it
 * settled: a stream to stop rather than leak with the camera light on, a
 * device list to reconcile, or an answer to the prompt that should count.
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
