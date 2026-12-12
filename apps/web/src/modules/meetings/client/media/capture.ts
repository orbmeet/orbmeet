import { Track, type LocalTrack, type Room, type TrackPublishOptions } from "livekit-client";
import { MediaOperationQueue } from "../media-operation-queue";

export function stopTrack(track: MediaStreamTrack): void {
  if (track.readyState === "ended") return;
  try {
    track.stop();
  } catch {
    // A device can disappear between the readyState check and stop().
  }
}

export async function withTimeout<T>(promise: Promise<T>, ms: number, message: string, signal?: AbortSignal): Promise<T> {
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

export function published(room: Room, track: LocalTrack): boolean {
  const source = track.kind === Track.Kind.Video ? Track.Source.Camera : Track.Source.Microphone;
  return room.localParticipant.getTrackPublication(source)?.track === track;
}

export async function unpublish(room: Room | null, track: LocalTrack): Promise<void> {
  if (room && published(room, track)) await room.localParticipant.unpublishTrack(track, false);
}

type Input = { audio: MediaTrackConstraints } | { video: MediaTrackConstraints };

/**
 * One asynchronous mutation owns its candidate until the channel takes it.
 * Cancellation closes the candidate even inside a stalled SDK call. The
 * getUserMedia continuation also handles devices granted after cancellation.
 */
export class CaptureOperation {
  private readonly controller = new AbortController();
  private candidate: MediaStreamTrack | null = null;

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  cancel(): void {
    this.controller.abort();
    if (this.candidate) stopTrack(this.candidate);
    this.candidate = null;
  }

  take(track: MediaStreamTrack): void {
    this.signal.throwIfAborted();
    if (this.candidate !== track || track.readyState !== "live") throw new Error("Capture ended before installation");
    this.candidate = null;
  }

  async capture(input: Input, timeout: number): Promise<MediaStreamTrack> {
    this.signal.throwIfAborted();
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
      throw new Error("Media capture is unavailable in this browser.");
    }
    const pending = navigator.mediaDevices.getUserMedia(input);
    let stream: MediaStream;
    try {
      stream = await withTimeout(pending, timeout, "Media capture timed out", this.signal);
    } catch (error) {
      // A browser permission request can outlive both the deadline and the queue.
      void pending.then(late => late.getTracks().forEach(stopTrack), () => undefined);
      throw error;
    }
    const track = "video" in input ? stream.getVideoTracks()[0] : stream.getAudioTracks()[0];
    for (const other of stream.getTracks()) {
      if (other !== track || this.signal.aborted) stopTrack(other);
    }
    this.signal.throwIfAborted();
    if (!track) throw new Error("No track returned by the selected device");
    this.candidate = track;
    return track;
  }

  /** Swap publications while retaining the old capture for rollback. */
  async publish(
    room: Room,
    next: LocalTrack,
    options: TrackPublishOptions & { source: Track.Source },
    previous?: LocalTrack | null,
  ): Promise<void> {
    this.signal.throwIfAborted();
    if (published(room, next)) return;
    const participant = room.localParticipant;
    const existing = participant.getTrackPublication(options.source)?.track;
    if (existing) await participant.unpublishTrack(existing, false);
    this.signal.throwIfAborted();
    try {
      await participant.publishTrack(next, options);
    } catch (error) {
      await unpublish(room, next).catch(() => undefined);
      if (previous && previous === existing && !this.signal.aborted && previous.mediaStreamTrack.readyState === "live") {
        await participant.publishTrack(previous, options).catch(() => undefined);
        if (this.signal.aborted) await unpublish(room, previous).catch(() => undefined);
      }
      throw error;
    }
    if (this.signal.aborted) await unpublish(room, next).catch(() => undefined);
    this.signal.throwIfAborted();
  }
}

/** Serializes SDK mutations. Microphone gestures can start capture before their turn. */
export class CaptureQueue {
  private readonly queue = new MediaOperationQueue();
  private readonly operations = new Set<CaptureOperation>();

  get pending(): boolean {
    return this.operations.size > 0;
  }

  cancel(): void {
    for (const op of this.operations) op.cancel();
    this.operations.clear();
  }

  run(
    work: (op: CaptureOperation, started?: Promise<MediaStreamTrack>) => Promise<void>,
    gesture?: { input: Input; timeout: number },
  ): Promise<void> {
    const op = new CaptureOperation();
    this.operations.add(op);
    const started = gesture && op.capture(gesture.input, gesture.timeout);
    // The browser can reject while an earlier operation is still using the sender.
    started?.catch(() => undefined);
    return this.queue.enqueue(async () => {
      if (!op.signal.aborted) await work(op, started);
    }).finally(() => {
      op.cancel();
      this.operations.delete(op);
    });
  }
}
