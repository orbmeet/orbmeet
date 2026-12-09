/**
 * Keeps meeting media playable, treating "can the browser play it" as owned
 * state rather than a banner that only reacts to an SDK event.
 *
 * Explicit user gestures ("Enable audio" button or passive tap-anywhere)
 * always issue `port.play()` synchronously inside the gesture — never dropped
 * behind an in-flight un-gestured `"auto"` attempt.
 */

export type PlaybackUnlockTrigger = "auto" | "gesture" | "explicit";

export interface PlaybackUnlockPort {
  canPlay: () => boolean;
  /**
   * Must synchronously issue the underlying `play()` calls to stay inside the
   * gesture. Settling says nothing about the outcome — LiveKit swallows a
   * refused video — so `canPlay` is checked afterwards.
   */
  play: () => Promise<void>;
  /** Registers a one-shot user-gesture listener and returns a disposer. */
  onNextUserGesture: (handler: () => void) => () => void;
}

export interface PlaybackUnlockOptions {
  onStateChange?: () => void;
  onDiagnostic?: (
    event: "unlocked" | "blocked" | "failed",
    data: { trigger: PlaybackUnlockTrigger; attempts: number; error?: unknown },
  ) => void;
}

export class PlaybackUnlock {
  private disposed = false;
  private disarmGesture: (() => void) | null = null;
  private attempts = 0;
  private inFlightTrigger: PlaybackUnlockTrigger | null = null;
  private attemptSeq = 0;

  constructor(
    private readonly port: PlaybackUnlockPort,
    private readonly options: PlaybackUnlockOptions = {},
  ) {}

  get blocked(): boolean {
    return !this.port.canPlay();
  }

  /**
   * Attempts playback without a gesture — succeeds wherever the page is already
   * unlocked — and otherwise arms the next gesture.
   */
  start(): void {
    void this.attempt("auto");
  }

  /** Explicit "Enable audio" click: always runs synchronously inside the gesture. */
  unlockFromUserGesture(): void {
    void this.attempt("explicit");
  }

  dispose(): void {
    this.disposed = true;
    this.disarm();
  }

  private async attempt(trigger: PlaybackUnlockTrigger): Promise<void> {
    if (this.disposed) return;
    // Never pile up duplicate auto attempts or duplicate gestured attempts,
    // but ALWAYS allow a real user gesture ("explicit"/"gesture") to preempt
    // an un-gestured "auto" attempt so the activation window is never wasted.
    if (this.inFlightTrigger !== null) {
      if (trigger === "auto" || this.inFlightTrigger !== "auto") return;
    }
    if (this.port.canPlay()) {
      this.disarm();
      return;
    }

    const seq = ++this.attemptSeq;
    this.inFlightTrigger = trigger;
    this.attempts += 1;
    const attempts = this.attempts;
    let error: unknown;
    try {
      await this.port.play();
    } catch (caught) {
      error = caught;
    } finally {
      if (this.attemptSeq === seq) {
        this.inFlightTrigger = null;
      }
    }
    if (this.disposed || this.attemptSeq !== seq) return;
    if (this.port.canPlay()) {
      this.disarm();
      this.options.onDiagnostic?.("unlocked", { trigger, attempts });
    } else {
      this.options.onDiagnostic?.(trigger === "auto" ? "blocked" : "failed", { trigger, attempts, error });
      this.arm();
    }
    this.options.onStateChange?.();
  }

  private arm(): void {
    if (this.disposed || this.disarmGesture) return;
    this.disarmGesture = this.port.onNextUserGesture(() => {
      this.disarmGesture = null;
      void this.attempt("gesture");
    });
  }

  private disarm(): void {
    this.disarmGesture?.();
    this.disarmGesture = null;
  }
}
