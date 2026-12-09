import { describe, expect, it, vi } from "vitest";
import {
  MicrophoneInterruption,
  type AudioSessionState,
  type MicrophoneInterruptionDiagnostic,
  type MicrophoneInterruptionPort,
} from "./microphone-interruption";

function createHarness(overrides: Partial<{
  intentOn: boolean;
  busy: boolean;
  trackMuted: boolean | null;
  upstreamPaused: boolean;
  audioSession: AudioSessionState | null;
  pageVisible: boolean;
  restart: () => Promise<boolean>;
}> = {}) {
  const state: {
    intentOn: boolean;
    busy: boolean;
    trackMuted: boolean | null;
    upstreamPaused: boolean;
    audioSession: AudioSessionState | null;
    pageVisible: boolean;
  } = {
    intentOn: overrides.intentOn ?? true,
    busy: overrides.busy ?? false,
    trackMuted: overrides.trackMuted ?? false,
    upstreamPaused: overrides.upstreamPaused ?? false,
    audioSession: overrides.audioSession ?? "active",
    pageVisible: overrides.pageVisible ?? true,
  };
  const diagnostics: MicrophoneInterruptionDiagnostic[] = [];
  let stateChanges = 0;

  const restart = vi.fn(
    overrides.restart ??
      (async () => {
        state.trackMuted = false;
        state.upstreamPaused = false;
        return true;
      }),
  );

  const port: MicrophoneInterruptionPort = {
    intentOn: () => state.intentOn,
    busy: () => state.busy,
    observe: () => ({
      trackMuted: state.trackMuted,
      upstreamPaused: state.upstreamPaused,
      audioSession: state.audioSession,
    }),
    pageVisible: () => state.pageVisible,
    restart,
  };

  let clock = 1_000;
  const interruption = new MicrophoneInterruption(port, {
    onStateChange: () => {
      stateChanges += 1;
    },
    onDiagnostic: (d) => diagnostics.push(d),
    now: () => clock,
  });

  return {
    state,
    interruption,
    restart,
    diagnostics,
    getStateChanges: () => stateChanges,
    advanceClock: (ms: number) => {
      clock += ms;
    },
  };
}

describe("MicrophoneInterruption", () => {
  it("stays quiet when the microphone is healthy or muted by the user", () => {
    const { state, interruption } = createHarness();
    interruption.check();
    expect(interruption.interrupted).toBe(false);

    state.intentOn = false;
    state.trackMuted = true;
    interruption.check();
    expect(interruption.interrupted).toBe(false);
  });

  it("auto-restarts once when an audioSession interruption clears while visible", async () => {
    const { state, interruption, restart, diagnostics, advanceClock } = createHarness();

    state.audioSession = "interrupted";
    state.trackMuted = true;
    interruption.check();
    expect(interruption.interruptionCause).toBe("session");
    expect(restart).not.toHaveBeenCalled();

    // Call ends and audioSession returns to active while track is still muted.
    advanceClock(4_000);
    state.audioSession = "active";
    interruption.check();
    await Promise.resolve();
    await Promise.resolve();

    expect(restart).toHaveBeenCalledTimes(1);
    expect(interruption.interrupted).toBe(false);
    expect(diagnostics.at(-1)).toMatchObject({
      event: "resumed",
      via: "restart",
      cause: "session",
      trigger: "auto",
      attempts: 1,
    });
  });

  it("waits for explicit Resume on bare track/device mutes and clears once restored", async () => {
    const { state, interruption, restart, diagnostics } = createHarness();

    state.trackMuted = true;
    interruption.check();
    expect(interruption.interruptionCause).toBe("device");
    expect(restart).not.toHaveBeenCalled();

    interruption.resumeFromUserGesture();
    await Promise.resolve();
    await Promise.resolve();

    expect(restart).toHaveBeenCalledTimes(1);
    expect(interruption.interrupted).toBe(false);
    expect(diagnostics.at(-1)).toMatchObject({
      event: "resumed",
      via: "restart",
      cause: "device",
      trigger: "explicit",
    });
  });

  it("clears via system when the track unmutes on its own, or via muted when the user mutes", () => {
    const { state, interruption, diagnostics } = createHarness();

    state.upstreamPaused = true;
    interruption.check();
    expect(interruption.interruptionCause).toBe("device");

    state.upstreamPaused = false;
    interruption.check();
    expect(interruption.interrupted).toBe(false);
    expect(diagnostics.at(-1)).toMatchObject({ event: "resumed", via: "system" });

    state.trackMuted = true;
    interruption.check();
    expect(interruption.interrupted).toBe(true);
    state.intentOn = false;
    interruption.check();
    expect(interruption.interrupted).toBe(false);
    expect(diagnostics.at(-1)).toMatchObject({ event: "resumed", via: "muted" });
  });

  it("records resume_failed and stays interrupted if restart throws", async () => {
    const { state, interruption, diagnostics } = createHarness({
      restart: async () => {
        throw new Error("NotAllowedError");
      },
    });
    state.trackMuted = true;
    interruption.check();

    interruption.resumeFromUserGesture();
    await Promise.resolve();
    await Promise.resolve();

    expect(interruption.interrupted).toBe(true);
    expect(diagnostics.at(-1)).toMatchObject({
      event: "resume_failed",
      trigger: "explicit",
      attempts: 1,
    });
  });

  it("treats trackEnded as a device interruption even when muted is false", () => {
    const state = {
      intentOn: true,
      busy: false,
      trackMuted: false as boolean | null,
      trackEnded: true,
      upstreamPaused: false,
      audioSession: "active" as AudioSessionState | null,
      pageVisible: true,
    };
    const restart = vi.fn(async () => true);
    const interruption = new MicrophoneInterruption({
      intentOn: () => state.intentOn,
      busy: () => state.busy,
      observe: () => ({
        trackMuted: state.trackMuted,
        trackEnded: state.trackEnded,
        upstreamPaused: state.upstreamPaused,
        audioSession: state.audioSession,
      }),
      pageVisible: () => state.pageVisible,
      restart,
    });

    interruption.check();
    expect(interruption.interrupted).toBe(true);
    expect(interruption.interruptionCause).toBe("device");
  });

  it("preserves the auto-restart edge while busy (e.g. returning from CallKit mid-reconnect)", async () => {
    const { state, interruption, restart } = createHarness();

    state.audioSession = "interrupted";
    state.trackMuted = true;
    interruption.check();
    expect(interruption.interruptionCause).toBe("session");

    // Session becomes active while LiveKit is still busy reconnecting.
    state.audioSession = "active";
    state.busy = true;
    interruption.check();
    expect(restart).not.toHaveBeenCalled();

    // Once reconnect finishes, the next check must still auto-restart once.
    state.busy = false;
    interruption.check();
    await Promise.resolve();
    await Promise.resolve();
    expect(restart).toHaveBeenCalledTimes(1);
    expect(interruption.interrupted).toBe(false);
  });

  it("lets an explicit Resume preempt an in-flight auto restart", async () => {
    let releaseFirst!: () => void;
    let call = 0;
    const { state, interruption, restart } = createHarness({
      restart: async () => {
        call += 1;
        if (call === 1) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
          return false;
        }
        state.trackMuted = false;
        return true;
      },
    });

    state.audioSession = "interrupted";
    state.trackMuted = true;
    interruption.check();

    state.audioSession = "active";
    interruption.check();
    expect(restart).toHaveBeenCalledTimes(1);

    // Explicit click while the auto restart is still hung preempts immediately.
    interruption.resumeFromUserGesture();
    await Promise.resolve();
    await Promise.resolve();
    expect(restart).toHaveBeenCalledTimes(2);
    expect(interruption.interrupted).toBe(false);
    releaseFirst();
  });
});
