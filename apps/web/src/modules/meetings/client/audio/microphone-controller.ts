import {
  LocalAudioTrack,
  Track,
  type AudioCaptureOptions,
  type TrackPublishOptions,
} from "livekit-client";
import { AUDIO_PUBLISH_OPTIONS } from "@/modules/meetings/client/media-quality";
import type { MediaOperationQueue } from "@/modules/meetings/client/media-operation-queue";

/**
 * Owns the local microphone as *intent* reconciled against *observed* state.
 *
 * With `stopMicTrackOnMute: false`, muting and unmuting an existing live track
 * simply flips `track.enabled` (0ms, zero `getUserMedia()`, zero WebKit
 * permission re-prompts). When no live track exists yet (e.g., joined without
 * mic permission or hardware), callers can initiate `getUserMedia()`
 * synchronously inside the click handler and pass the resulting stream promise
 * via `setIntent("on", { stream, constraints })` so WebKit preserves
 * `UserGestureIndicator::currentUserGesture()`.
 */

export type MicrophoneIntent = "on" | "off";
export type MicrophoneFailure = "enable" | "disable";

interface MicrophoneTrackLike {
  kind: Track.Kind;
  mediaStreamTrack: Pick<MediaStreamTrack, "enabled" | "muted" | "readyState">;
  restartTrack?: () => Promise<void>;
  replaceTrack?: (track: MediaStreamTrack, userProvidedTrack?: boolean) => Promise<unknown>;
}

interface MicrophonePublicationLike {
  track?: MicrophoneTrackLike;
  isMuted?: boolean;
}

export interface MicrophoneControllerPort {
  isMicrophoneEnabled: boolean;
  getTrackPublication: (source: Track.Source) => MicrophonePublicationLike | undefined;
  setMicrophoneEnabled: (enabled: boolean) => Promise<unknown>;
  publishTrack?: (
    track: LocalAudioTrack,
    options?: TrackPublishOptions,
  ) => Promise<unknown>;
}

export interface GestureAudioCapture {
  stream: Promise<MediaStream>;
  constraints?: AudioCaptureOptions;
}

export interface MicrophoneControllerOptions {
  /** Fires whenever `intentOn` or `pending` changes, to drive a re-render. */
  onStateChange?: () => void;
  onFailure?: (failure: MicrophoneFailure, error: unknown) => void;
  /** The microphone was muted because its device went away, not by anyone's choice. */
  onDeviceLost?: () => void;
  /** Shared audio queue so device switches and mic toggles never race. */
  queue?: MediaOperationQueue;
  /**
   * Optional bounded barrier waiting for initial meeting media publication so
   * an early Unmute click never races `publishInitialMeetingMedia` into
   * creating two microphone publications.
   */
  waitForInitialMedia?: () => Promise<void>;
  /** Upper bound for `restartTrack()` so a hung OS capture cannot wedge the audio queue. */
  restartTimeoutMs?: number;
}

const DEFAULT_RESTART_TIMEOUT_MS = 10_000;

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return new Promise<T>((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(label)), timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function getLiveMicrophoneTrack(port: MicrophoneControllerPort): MicrophoneTrackLike | null {
  const track = port.getTrackPublication(Track.Source.Microphone)?.track;
  if (!track || track.kind !== Track.Kind.Audio) return null;
  return track;
}

function stopMediaStream(stream: MediaStream): void {
  stream.getTracks().forEach((track) => track.stop());
}

export class MicrophoneController {
  private intent: MicrophoneIntent;
  private generation = 0;
  private stalledGeneration = -1;
  private loop: Promise<void> | null = null;
  private restarting = false;
  private disposed = false;
  /** The next track event expected from a mutation owned by this controller. */
  private expectedPortState: MicrophoneIntent | null = null;
  /** Off only because its device went away while on; nobody chose it. */
  private lost = false;
  /** Optional synchronously-initiated getUserMedia capture from the latest user click. */
  private pendingGestureCapture: { generation: number; capture: GestureAudioCapture } | null = null;

  constructor(
    private readonly port: MicrophoneControllerPort,
    initialIntent: MicrophoneIntent,
    private readonly options: MicrophoneControllerOptions = {},
  ) {
    this.intent = initialIntent;
  }

  get intentOn(): boolean {
    return this.intent === "on";
  }

  get lostToDevice(): boolean {
    return this.lost;
  }

  get pending(): boolean {
    return this.loop !== null;
  }

  setIntent(next: MicrophoneIntent, gestureCapture?: GestureAudioCapture): void {
    if (this.disposed) {
      if (gestureCapture) void gestureCapture.stream.then(stopMediaStream, () => undefined);
      return;
    }
    this.lost = false;
    if (next === this.intent) {
      if (gestureCapture) void gestureCapture.stream.then(stopMediaStream, () => undefined);
      return;
    }
    this.discardPendingGestureCapture();
    this.intent = next;
    this.generation += 1;
    if (next === "on" && gestureCapture) {
      this.pendingGestureCapture = { generation: this.generation, capture: gestureCapture };
    }
    this.options.onStateChange?.();
    this.kick();
  }

  toggle(gestureCapture?: GestureAudioCapture): void {
    const next: MicrophoneIntent = this.intent === "on" ? "off" : "on";
    this.setIntent(next, next === "on" ? gestureCapture : undefined);
  }

  /**
   * Adopts an externally applied mute/unmute (server mute, teardown, device loss)
   * as intent so reconciliation never fights LiveKit or moderation.
   */
  syncFromPort(cause?: "device-lost"): void {
    if (this.disposed) return;
    const actual: MicrophoneIntent = this.port.isMicrophoneEnabled ? "on" : "off";
    if (actual === this.expectedPortState) {
      this.expectedPortState = null;
      return;
    }
    // While reconciling a user click (or waiting on initial media before our
    // own toggle runs), do not let an arriving startup publication overwrite
    // the user's chosen intent unless hardware was actually lost.
    if (this.loop !== null && cause !== "device-lost") return;
    if (actual === this.intent) return;
    const lostNow = cause === "device-lost" && actual === "off";
    this.lost = lostNow;
    this.discardPendingGestureCapture();
    this.intent = actual;
    this.generation += 1;
    this.options.onStateChange?.();
    if (lostNow) this.options.onDeviceLost?.();
  }

  /** Turns back on a microphone that went off only because its device went away. */
  restoreAfterDeviceLoss(): boolean {
    if (this.disposed || !this.lost) return false;
    this.setIntent("on");
    return true;
  }

  /**
   * Re-acquires capture behind a microphone that is on (e.g. after an iPadOS
   * CallKit interruption or a failed switch left the track ended).
   *
   * When `force` is true (explicit Resume click) and an automatic restart is
   * already stuck in flight, invokes `restartTrack()` directly instead of
   * returning `false` behind the hung attempt.
   */
  restartCapture(options?: { force?: boolean }): Promise<boolean> {
    if (this.disposed || this.intent !== "on") return Promise.resolve(false);
    const track = getLiveMicrophoneTrack(this.port);
    const restartTrack = track?.restartTrack;
    if (!restartTrack) return Promise.resolve(false);
    const timeoutMs = this.options.restartTimeoutMs ?? DEFAULT_RESTART_TIMEOUT_MS;

    if (this.loop) {
      if (!options?.force || !this.restarting) return Promise.resolve(false);
      return withTimeout(
        Promise.resolve(restartTrack.call(track)),
        timeoutMs,
        "Microphone restart timed out",
      ).then(() => !this.disposed && this.intent === "on");
    }

    if (this.options.queue?.isDisposed) return Promise.resolve(false);
    const work = async () => {
      if (this.disposed || this.intent !== "on") return false;
      this.restarting = true;
      try {
        await withTimeout(
          Promise.resolve(restartTrack.call(track)),
          timeoutMs,
          "Microphone restart timed out",
        );
        return true;
      } finally {
        this.restarting = false;
      }
    };
    let result = false;
    let error: unknown;
    let threw = false;
    const run = async () => {
      try {
        result = await work();
      } catch (err) {
        threw = true;
        error = err;
      }
    };
    const released = this.occupy(this.runSerialized(run));
    return released.then(() => {
      if (threw) throw error;
      return result;
    });
  }

  /** Drives the track toward intent after a full reconnect where publish drifted. */
  driveToIntent(): void {
    this.stalledGeneration = -1;
    this.kick();
  }

  dispose(): void {
    this.disposed = true;
    this.discardPendingGestureCapture();
  }

  private discardPendingGestureCapture(): void {
    const stale = this.pendingGestureCapture;
    this.pendingGestureCapture = null;
    if (stale) {
      void stale.capture.stream.then(stopMediaStream, () => undefined);
    }
  }

  private needsWork(): boolean {
    if (this.stalledGeneration === this.generation) return false;
    const desiredOn = this.intent === "on";
    return desiredOn !== this.port.isMicrophoneEnabled;
  }

  private runSerialized(work: () => Promise<void>): Promise<void> {
    return this.options.queue ? this.options.queue.enqueue(work) : work();
  }

  private kick(): void {
    if (this.disposed || this.options.queue?.isDisposed || this.loop || !this.needsWork()) return;
    void this.occupy(this.runSerialized(() => this.reconcile()));
  }

  private occupy(work: Promise<void>): Promise<void> {
    const loop = work.finally(() => {
      this.loop = null;
      if (!this.disposed && !this.options.queue?.isDisposed && this.needsWork()) this.kick();
      else if (!this.disposed) this.options.onStateChange?.();
    });
    this.loop = loop;
    this.options.onStateChange?.();
    return loop;
  }

  private async reconcile(): Promise<void> {
    if (this.options.waitForInitialMedia) {
      await this.options.waitForInitialMedia().catch(() => undefined);
    }

    let unchangedPasses = 0;
    for (;;) {
      if (this.disposed) return;

      const desiredOn = this.intent === "on";
      const actualOn = this.port.isMicrophoneEnabled;
      if (desiredOn === actualOn) return;

      const generation = this.generation;
      try {
        if (desiredOn && this.pendingGestureCapture?.generation === generation) {
          const { capture } = this.pendingGestureCapture;
          this.pendingGestureCapture = null;
          await this.enableFromGestureCapture(capture, generation);
        } else {
          await this.setPortEnabled(desiredOn);
        }
        if (this.generation === generation && this.port.isMicrophoneEnabled === actualOn) {
          unchangedPasses += 1;
          if (unchangedPasses >= 1) {
            this.stalledGeneration = generation;
            return;
          }
        } else {
          unchangedPasses = 0;
        }
      } catch (error) {
        if (this.disposed) return;
        if (this.generation !== generation) continue;
        this.options.onFailure?.(desiredOn ? "enable" : "disable", error);
        if (desiredOn) {
          this.forceOff();
        } else {
          this.adoptLiveMicrophone();
          return;
        }
      }
    }
  }

  private async enableFromGestureCapture(
    capture: GestureAudioCapture,
    generation: number,
  ): Promise<void> {
    const stream = await capture.stream;
    if (this.disposed || this.generation !== generation) {
      stopMediaStream(stream);
      return;
    }

    const mediaTrack = stream.getAudioTracks()[0];
    if (!mediaTrack) {
      stopMediaStream(stream);
      await this.setPortEnabled(true);
      return;
    }

    const existingPub = this.port.getTrackPublication(Track.Source.Microphone);
    if (existingPub?.track) {
      // If the existing publication's track ended, swap in our gesture-captured
      // MediaStreamTrack directly so WebKit does not run a second un-gestured
      // getUserMedia inside LiveKit's unmute/restart path.
      if (
        existingPub.track.mediaStreamTrack.readyState !== "live" &&
        typeof existingPub.track.replaceTrack === "function"
      ) {
        for (const track of stream.getTracks()) {
          if (track !== mediaTrack) track.stop();
        }
        try {
          await existingPub.track.replaceTrack(mediaTrack, false);
        } catch (error) {
          mediaTrack.stop();
          throw error;
        }
        if (!this.port.isMicrophoneEnabled) {
          await this.setPortEnabled(true);
        }
        return;
      }
      stopMediaStream(stream);
      await this.setPortEnabled(true);
      return;
    }

    if (typeof this.port.publishTrack !== "function") {
      stopMediaStream(stream);
      await this.setPortEnabled(true);
      return;
    }

    // Stop any extra tracks on the stream.
    for (const track of stream.getTracks()) {
      if (track !== mediaTrack) track.stop();
    }

    const localTrack = new LocalAudioTrack(
      mediaTrack,
      capture.constraints,
      false,
    );
    const expected: MicrophoneIntent = "on";
    this.expectedPortState = expected;
    try {
      await this.port.publishTrack(localTrack, {
        ...AUDIO_PUBLISH_OPTIONS,
        source: Track.Source.Microphone,
      });
    } catch (error) {
      localTrack.stop();
      throw error;
    } finally {
      queueMicrotask(() => {
        if (this.expectedPortState === expected) this.expectedPortState = null;
      });
    }
  }

  private forceOff(): void {
    this.discardPendingGestureCapture();
    this.intent = "off";
    this.generation += 1;
    this.options.onStateChange?.();
  }

  private adoptLiveMicrophone(): void {
    this.intent = "on";
    this.generation += 1;
    this.options.onStateChange?.();
  }

  private async setPortEnabled(enabled: boolean): Promise<unknown> {
    if (this.disposed) return;
    const expected: MicrophoneIntent = enabled ? "on" : "off";
    this.expectedPortState = expected;
    try {
      return await this.port.setMicrophoneEnabled(enabled);
    } finally {
      queueMicrotask(() => {
        if (this.expectedPortState === expected) this.expectedPortState = null;
      });
    }
  }
}
