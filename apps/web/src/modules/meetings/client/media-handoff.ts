import type { LocalAudioTrack, LocalVideoTrack } from "livekit-client";

export interface StagedPreJoinMedia {
  audioTrack: LocalAudioTrack | null;
  videoTrack: LocalVideoTrack | null;
}

function stopStagedTrack(track: LocalAudioTrack | LocalVideoTrack | null): void {
  if (!track) return;
  try {
    track.detach();
  } catch {
    // Ignore detach errors during cleanup.
  }
  const processedTrack = track.mediaStreamTrack;
  try {
    track.stop();
  } catch {
    // Ignore stop errors during cleanup.
  }
  try {
    processedTrack?.stop();
  } catch {
    // Ignore already-stopped track errors.
  }
}

/**
 * Single-owner transfer box for live pre-join tracks crossing the unmount of
 * `PreJoinScreen` into the mount of `MeetingConnection`.
 *
 * Eliminates the pre-join stop -> live-call cold-start gap:
 * - Preserves WebKit's `HasActiveAudioCaptureDevice` and `document.isCapturing()`
 *   so iOS/iPadOS never re-prompt on unmute or show "Enable audio".
 * - Preserves an already-initialized MediaPipe background processor on the
 *   preview camera track instead of cold-starting WASM/WebGL a second time.
 * - Eliminates the macOS Continuity Camera cold-start warmup hack entirely.
 */
export class PreJoinMediaHandoff {
  private staged: StagedPreJoinMedia = { audioTrack: null, videoTrack: null };

  stage(media: StagedPreJoinMedia): void {
    this.dispose();
    if (media.videoTrack) {
      try {
        media.videoTrack.detach();
      } catch {
        // Ignore detach errors.
      }
    }
    this.staged = {
      audioTrack: media.audioTrack,
      videoTrack: media.videoTrack,
    };
  }

  /** One-shot claim by `MeetingConnection`. */
  take(): StagedPreJoinMedia {
    const claimed = this.staged;
    this.staged = { audioTrack: null, videoTrack: null };
    return claimed;
  }

  /** Stop any unclaimed staged tracks (route unmount, failed join, etc.). */
  dispose(): void {
    const { audioTrack, videoTrack } = this.staged;
    this.staged = { audioTrack: null, videoTrack: null };
    stopStagedTrack(audioTrack);
    stopStagedTrack(videoTrack);
  }
}
