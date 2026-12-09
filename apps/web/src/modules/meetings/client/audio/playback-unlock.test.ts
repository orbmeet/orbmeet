import { describe, expect, it, vi } from "vitest";
import { PlaybackUnlock, type PlaybackUnlockPort } from "./playback-unlock";

function createPort({ unlockedFrom }: { unlockedFrom: "start" | "gesture" | "never" }) {
  let canPlay = unlockedFrom === "start";
  let pendingGesture: (() => void) | null = null;

  const port: PlaybackUnlockPort = {
    canPlay: () => canPlay,
    play: vi.fn(async () => {
      // Autoplay policy: without a gesture in hand the browser refuses.
      if (unlockedFrom === "never") throw new Error("NotAllowedError");
      if (unlockedFrom === "gesture" && !insideGesture) throw new Error("NotAllowedError");
      canPlay = true;
    }),
    onNextUserGesture: vi.fn((handler: () => void) => {
      pendingGesture = handler;
      return () => {
        if (pendingGesture === handler) pendingGesture = null;
      };
    }),
  };

  let insideGesture = false;

  return {
    port,
    get armed() {
      return pendingGesture !== null;
    },
    fireGesture: () => {
      const handler = pendingGesture;
      pendingGesture = null;
      insideGesture = true;
      handler?.();
      insideGesture = false;
    },
    runInGesture: (fn: () => void) => {
      insideGesture = true;
      fn();
      insideGesture = false;
    },
  };
}

describe("PlaybackUnlock", () => {
  it("does nothing when media is already playable", async () => {
    const harness = createPort({ unlockedFrom: "start" });
    const unlock = new PlaybackUnlock(harness.port);

    unlock.start();
    await vi.waitFor(() => expect(unlock.blocked).toBe(false));

    expect(harness.port.play).not.toHaveBeenCalled();
    expect(harness.armed).toBe(false);
  });

  it("arms the next user gesture when the ungestured attempt is refused", async () => {
    const harness = createPort({ unlockedFrom: "gesture" });
    const onDiagnostic = vi.fn();
    const unlock = new PlaybackUnlock(harness.port, { onDiagnostic });

    unlock.start();
    await vi.waitFor(() => expect(harness.armed).toBe(true));
    expect(onDiagnostic).toHaveBeenCalledWith(
      "blocked",
      expect.objectContaining({ trigger: "auto" }),
    );
    expect(unlock.blocked).toBe(true);

    // The user taps anything at all — a tile, a control, the chat button.
    harness.fireGesture();
    await vi.waitFor(() => expect(unlock.blocked).toBe(false));
    expect(onDiagnostic).toHaveBeenCalledWith(
      "unlocked",
      expect.objectContaining({ trigger: "gesture" }),
    );
    expect(harness.armed).toBe(false);
  });

  it("re-arms when a gesture attempt still fails", async () => {
    const harness = createPort({ unlockedFrom: "never" });
    const unlock = new PlaybackUnlock(harness.port);

    unlock.start();
    await vi.waitFor(() => expect(harness.armed).toBe(true));

    harness.fireGesture();
    await vi.waitFor(() => expect(harness.armed).toBe(true));
    expect(unlock.blocked).toBe(true);
  });

  it("unlocks from the explicit affordance and disarms the gesture listener", async () => {
    const harness = createPort({ unlockedFrom: "gesture" });
    const onDiagnostic = vi.fn();
    const unlock = new PlaybackUnlock(harness.port, { onDiagnostic });

    unlock.start();
    await vi.waitFor(() => expect(harness.armed).toBe(true));

    // The banner button: the click handler is already a gesture.
    harness.runInGesture(() => unlock.unlockFromUserGesture());

    await vi.waitFor(() => expect(unlock.blocked).toBe(false));
    expect(onDiagnostic).toHaveBeenCalledWith(
      "unlocked",
      expect.objectContaining({ trigger: "explicit" }),
    );
    expect(harness.armed).toBe(false);
  });

  it("stays armed when an attempt settles but playback is still refused", async () => {
    // LiveKit's startVideo resolves whether or not the browser played.
    const harness = createPort({ unlockedFrom: "never" });
    harness.port.play = vi.fn(async () => {});
    const unlock = new PlaybackUnlock(harness.port);

    unlock.start();
    await vi.waitFor(() => expect(harness.armed).toBe(true));
    expect(unlock.blocked).toBe(true);
  });

  it("stops listening once disposed", async () => {
    const harness = createPort({ unlockedFrom: "gesture" });
    const unlock = new PlaybackUnlock(harness.port);

    unlock.start();
    await vi.waitFor(() => expect(harness.armed).toBe(true));

    unlock.dispose();
    expect(harness.armed).toBe(false);
  });

  it("lets an explicit user click preempt an in-flight ungestured auto attempt", async () => {
    let releaseAuto!: () => void;
    let call = 0;
    let canPlay = false;
    const port: PlaybackUnlockPort = {
      canPlay: () => canPlay,
      play: vi.fn(async () => {
        call += 1;
        if (call === 1) {
          await new Promise<void>((resolve) => {
            releaseAuto = resolve;
          });
          throw new Error("NotAllowedError");
        }
        canPlay = true;
      }),
      onNextUserGesture: vi.fn(() => () => {}),
    };

    const onDiagnostic = vi.fn();
    const unlock = new PlaybackUnlock(port, { onDiagnostic });

    // Ungestured start() is still hanging when the user taps the banner.
    unlock.start();
    expect(port.play).toHaveBeenCalledTimes(1);

    unlock.unlockFromUserGesture();
    await vi.waitFor(() => expect(unlock.blocked).toBe(false));
    expect(port.play).toHaveBeenCalledTimes(2);
    expect(onDiagnostic).toHaveBeenCalledWith(
      "unlocked",
      expect.objectContaining({ trigger: "explicit" }),
    );
    releaseAuto();
  });
});
