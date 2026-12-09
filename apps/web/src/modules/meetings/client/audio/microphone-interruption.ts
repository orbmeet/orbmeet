/**
 * Notices when the OS or browser has paused or ended the microphone while the
 * user still wants it on (e.g. an iPadOS CallKit call taking the audio session,
 * a browser microphone pause, or a failed device switch leaving the track ended),
 * and recovers it.
 *
 * Two reactive signals:
 * - `session`: `navigator.audioSession.state === "interrupted"`. Attempts one
 *   automatic capture restart once the session leaves `"interrupted"`, the page
 *   is visible, and the room/controller is not busy.
 * - `device`: the capture track is muted by its source, ended, or LiveKit
 *   paused upstream. Waits for the user's explicit Resume click so we never
 *   fight a browser-level pause or spam permission prompts.
 */

export type MicrophoneInterruptionCause = "session" | "device";
export type MicrophoneResumeTrigger = "auto" | "explicit";
export type AudioSessionState = "active" | "inactive" | "interrupted";

interface MicrophoneCaptureObservation {
  /** The capture track's `muted`, or null with no published track. */
  trackMuted: boolean | null;
  /** The capture track's `readyState === "ended"` (e.g. OS kill or failed switch). */
  trackEnded?: boolean;
  /** LiveKit stopped sending because the track's source went quiet. */
  upstreamPaused: boolean;
  /** `navigator.audioSession.state`, or null where the engine has none. */
  audioSession: AudioSessionState | null;
}

export interface MicrophoneInterruptionPort {
  /** The user wants the microphone on. */
  intentOn: () => boolean;
  /** True while the mic is mid-change or the room is not connected. */
  busy: () => boolean;
  observe: () => MicrophoneCaptureObservation;
  pageVisible: () => boolean;
  /** Re-acquires capture; false when there was nothing to restart now. */
  restart: (trigger?: MicrophoneResumeTrigger) => Promise<boolean>;
}

export type MicrophoneInterruptionDiagnostic =
  | {
      event: "interrupted";
      cause: MicrophoneInterruptionCause;
      observation: MicrophoneCaptureObservation;
    }
  | {
      event: "resume_failed";
      trigger: MicrophoneResumeTrigger;
      attempts: number;
      error: unknown;
    }
  | {
      event: "resumed";
      via: "system" | "restart" | "muted";
      cause: MicrophoneInterruptionCause;
      trigger: MicrophoneResumeTrigger | null;
      attempts: number;
      interruptedForMs: number;
    };

export interface MicrophoneInterruptionOptions {
  onStateChange?: () => void;
  onDiagnostic?: (diagnostic: MicrophoneInterruptionDiagnostic) => void;
  now?: () => number;
}

export class MicrophoneInterruption {
  private disposed = false;
  private cause: MicrophoneInterruptionCause | null = null;
  private interruptedAt = 0;
  private attempts = 0;
  private lastTrigger: MicrophoneResumeTrigger | null = null;
  private inFlightTrigger: MicrophoneResumeTrigger | null = null;
  private attemptSeq = 0;
  private wasRestartAllowed = true;

  constructor(
    private readonly port: MicrophoneInterruptionPort,
    private readonly options: MicrophoneInterruptionOptions = {},
  ) {}

  get interrupted(): boolean {
    return this.cause !== null;
  }

  get interruptionCause(): MicrophoneInterruptionCause | null {
    return this.cause;
  }

  /** Re-evaluates capture state; restarts once automatically when a session interruption clears. */
  check(): void {
    if (this.disposed) return;
    if (!this.port.intentOn()) {
      this.wasRestartAllowed = this.restartAllowed();
      if (this.cause) this.end("muted");
      return;
    }
    // Never advance `wasRestartAllowed` or launch an auto-restart while the
    // controller is pending or the room is reconnecting — otherwise returning
    // from CallKit mid-reconnect would consume the `!wasAllowed` edge without
    // ever running auto-recovery.
    if (this.port.busy()) return;

    const wasAllowed = this.wasRestartAllowed;
    this.evaluate();
    if (
      this.cause === "session" &&
      !wasAllowed &&
      this.restartAllowed() &&
      this.observedCause() !== null
    ) {
      void this.attempt("auto");
    }
  }

  /** Explicit Resume button click: restarts capture directly, preempting any in-flight auto attempt. */
  resumeFromUserGesture(): void {
    void this.attempt("explicit");
  }

  dispose(): void {
    this.disposed = true;
  }

  private observedCause(): MicrophoneInterruptionCause | null {
    const observation = this.port.observe();
    if (observation.audioSession === "interrupted") return "session";
    if (observation.trackEnded === true || observation.trackMuted === true || observation.upstreamPaused) {
      return "device";
    }
    return null;
  }

  private restartAllowed(): boolean {
    return this.port.pageVisible() && this.port.observe().audioSession !== "interrupted";
  }

  private evaluate(): void {
    if (this.disposed) return;
    if (!this.port.intentOn()) {
      this.wasRestartAllowed = this.restartAllowed();
      if (this.cause) this.end("muted");
      return;
    }
    if (this.port.busy()) return;
    this.wasRestartAllowed = this.restartAllowed();

    const observed = this.observedCause();
    if (observed) {
      if (!this.cause) {
        this.cause = observed;
        this.interruptedAt = this.now();
        this.attempts = 0;
        this.lastTrigger = null;
        this.options.onDiagnostic?.({
          event: "interrupted",
          cause: observed,
          observation: this.port.observe(),
        });
        this.options.onStateChange?.();
      } else if (this.cause === "device" && observed === "session") {
        // On iOS CallKit interruptions, `track.mute` can fire before
        // `audioSession.statechange("interrupted")`; upgrade the cause so
        // auto-recovery still fires once the session interruption ends.
        this.cause = "session";
        this.options.onStateChange?.();
      }
      return;
    }
    if (this.cause) {
      this.end(this.attempts > 0 && this.lastTrigger !== null ? "restart" : "system");
    }
  }

  private end(via: "system" | "restart" | "muted"): void {
    const cause = this.cause;
    if (!cause) return;
    this.options.onDiagnostic?.({
      event: "resumed",
      via,
      cause,
      trigger: via === "restart" ? this.lastTrigger : null,
      attempts: this.attempts,
      interruptedForMs: Math.round(this.now() - this.interruptedAt),
    });
    this.cause = null;
    this.attempts = 0;
    this.lastTrigger = null;
    this.options.onStateChange?.();
  }

  private async attempt(trigger: MicrophoneResumeTrigger): Promise<void> {
    if (this.disposed || !this.cause) return;
    if (trigger === "auto" && (this.inFlightTrigger !== null || this.port.busy())) return;
    if (trigger === "explicit" && this.inFlightTrigger === "explicit") return;

    const seq = ++this.attemptSeq;
    this.inFlightTrigger = trigger;
    this.attempts += 1;
    const attempts = this.attempts;
    try {
      const restarted = await this.port.restart(trigger);
      if (this.disposed || this.attemptSeq !== seq) return;
      if (restarted) {
        this.lastTrigger = trigger;
        if (this.port.intentOn() && this.observedCause() === null) {
          this.end("restart");
        } else {
          this.evaluate();
        }
      }
    } catch (error) {
      if (this.disposed || this.attemptSeq !== seq) return;
      this.options.onDiagnostic?.({ event: "resume_failed", trigger, attempts, error });
    } finally {
      if (this.attemptSeq === seq) {
        this.inFlightTrigger = null;
      }
    }
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }
}
