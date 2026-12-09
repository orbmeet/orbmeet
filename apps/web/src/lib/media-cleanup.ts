import type { LocalTrack, Room } from "livekit-client";

function stopMediaStream(stream: MediaStream) {
  stream.getTracks().forEach((track) => track.stop());
}

export function stopMediaElementsInScope(scope: HTMLElement | null) {
  // The meeting subtree may already be unmounted when deferred cleanup runs.
  // Falling back to `document` would stop unrelated remote media elsewhere in
  // the application; local publications are cleaned up separately above.
  if (typeof document === "undefined" || !scope) return;
  scope
    .querySelectorAll<HTMLVideoElement | HTMLAudioElement>("video, audio")
    .forEach((element) => {
      if (element.srcObject && element.srcObject instanceof MediaStream) {
        stopMediaStream(element.srcObject);
        element.srcObject = null;
      }
    });
}

function disableLocalMedia(room: Room): Promise<unknown> {
  const localParticipant = room.localParticipant;
  return Promise.all([
    localParticipant.setCameraEnabled(false).catch(() => undefined),
    localParticipant.setMicrophoneEnabled(false).catch(() => undefined),
    localParticipant.setScreenShareEnabled(false).catch(() => undefined),
  ]);
}

const PROCESSOR_CLEANUP_TIMEOUT_MS = 500;

async function stopTrack(track: LocalTrack): Promise<void> {
  // Capture both the active (possibly processed) track and underlying raw
  // hardware tracks, and stop capture immediately so camera/mic hardware LEDs
  // turn off even if LiveKit's `trackChangeLock` is wedged in a restart.
  const activeMediaTrack = track.mediaStreamTrack;
  const rawTracks = (track as { mediaStream?: MediaStream }).mediaStream?.getTracks?.() ?? [];
  for (const raw of rawTracks) {
    try {
      raw.stop();
    } catch {
      // Ignore already-stopped track errors.
    }
  }
  try {
    activeMediaTrack?.stop();
  } catch {
    // Ignore already-stopped track errors.
  }

  const hasProcessor = Boolean(track.getProcessor?.());
  if (hasProcessor && typeof track.stopProcessor === "function") {
    // Bound processor teardown so a stalled `trackChangeLock` (e.g. hung
    // `restartTrack` waiting on `getUserMedia`) never hangs leaving the call.
    await Promise.race([
      track.stopProcessor().catch(() => undefined),
      new Promise<void>((resolve) => setTimeout(resolve, PROCESSOR_CLEANUP_TIMEOUT_MS)),
    ]);
  }
  track.stop();
  activeMediaTrack?.stop();
}

/** Stop every published local track. */
async function stopPublishedTracks(room: Room): Promise<void> {
  const stops: Promise<void>[] = [];
  room.localParticipant.trackPublications.forEach((publication) => {
    if (!publication.track) return;
    stops.push(stopTrack(publication.track).catch(() => undefined));
  });
  await Promise.all(stops);
}

export async function stopAllLocalTracks(room: Room): Promise<void> {
  await disableLocalMedia(room);
  await stopPublishedTracks(room);
}
