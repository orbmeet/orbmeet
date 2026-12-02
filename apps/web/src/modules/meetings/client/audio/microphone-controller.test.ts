import { describe, expect, it, vi } from "vitest";
import { Track } from "livekit-client";
import { MicrophoneController, type MicrophoneControllerPort } from "./microphone-controller";
import type { MicrophoneRecoveryResult } from "@/modules/meetings/client/microphone-recovery";

/**
 * Models livekit-client's derived state rather than a plain flag: a fake that
 * stores `isMicrophoneEnabled` independently cannot reproduce the bugs this
 * controller exists to prevent.
 */
function createPort({ startOn = false }: { startOn?: boolean } = {}) {
  let publicationMuted = !startOn;
  let failNextEnable: Error | null = null;

  const port: MicrophoneControllerPort = {
    get isMicrophoneEnabled() {
      return !publicationMuted;
    },
    getTrackPublication: () => ({
      get isMuted() {
        return publicationMuted;
      },
      track: {
        kind: Track.Kind.Audio,
        mediaStreamTrack: {
          get enabled() {
            return !publicationMuted;
          },
          muted: false,
          readyState: "live",
        },
      },
    }),
    setMicrophoneEnabled: vi.fn(async (enabled: boolean) => {
      if (enabled && failNextEnable) {
        const error = failNextEnable;
        failNextEnable = null;
        throw error;
      }
      publicationMuted = !enabled;
    }),
  };

  return {
    port,
    failNextEnableWith: (error: Error) => {
      failNextEnable = error;
    },
  };
}

const healthy = async (): Promise<MicrophoneRecoveryResult> => "ok";

describe("MicrophoneController", () => {
  it("publishes the microphone when intent turns on, then verifies health once", async () => {
    const { port } = createPort();
    const recover = vi.fn(healthy);
    const controller = new MicrophoneController(port, "off", { recover });

    controller.setIntent("on");
    expect(controller.intentOn).toBe(true); // optimistic: the UI flips immediately
    expect(controller.pending).toBe(true);

    await vi.waitFor(() => expect(controller.pending).toBe(false));
    expect(port.isMicrophoneEnabled).toBe(true);
    expect(recover).toHaveBeenCalledTimes(1);
  });

  it("does not repair a microphone nobody has touched", async () => {
    const { port } = createPort({ startOn: true });
    const recover = vi.fn(healthy);
    const controller = new MicrophoneController(port, "on", { recover });

    await Promise.resolve();
    expect(controller.pending).toBe(false);
    expect(recover).not.toHaveBeenCalled();
    expect(port.setMicrophoneEnabled).not.toHaveBeenCalled();
  });

  it("honours a mute that arrives while an unmute is still in flight", async () => {
    const { port } = createPort();
    let releaseRecover: (() => void) | undefined;
    const recover = vi.fn(
      () =>
        new Promise<MicrophoneRecoveryResult>((resolve) => {
          releaseRecover = () => resolve("ok");
        }),
    );
    const controller = new MicrophoneController(port, "off", { recover });

    controller.setIntent("on");
    await vi.waitFor(() => expect(releaseRecover).toBeDefined());

    // The click that the old busy-latch dropped on the floor.
    controller.setIntent("off");
    releaseRecover?.();

    await vi.waitFor(() => expect(controller.pending).toBe(false));
    expect(controller.intentOn).toBe(false);
    expect(port.isMicrophoneEnabled).toBe(false);
  });

  it("coalesces rapid toggling to the final intent", async () => {
    const { port } = createPort();
    const controller = new MicrophoneController(port, "off", { recover: healthy });

    controller.setIntent("on");
    controller.setIntent("off");
    controller.setIntent("on");

    await vi.waitFor(() => expect(controller.pending).toBe(false));
    expect(controller.intentOn).toBe(true);
    expect(port.isMicrophoneEnabled).toBe(true);
  });

  it("falls back to muted when the microphone cannot be enabled", async () => {
    const { port, failNextEnableWith } = createPort();
    const onFailure = vi.fn();
    const controller = new MicrophoneController(port, "off", { recover: healthy, onFailure });

    failNextEnableWith(new Error("NotReadableError"));
    controller.setIntent("on");

    await vi.waitFor(() => expect(controller.pending).toBe(false));
    expect(onFailure).toHaveBeenCalledWith("enable", expect.any(Error));
    expect(controller.intentOn).toBe(false);
    expect(port.isMicrophoneEnabled).toBe(false);
  });

  it("shows a mute that cannot be applied as still live, without retrying it on its own", async () => {
    const { port } = createPort({ startOn: true });
    const onFailure = vi.fn();
    const controller = new MicrophoneController(port, "on", { recover: healthy, onFailure });
    const setEnabled = vi.mocked(port.setMicrophoneEnabled);
    const apply = setEnabled.getMockImplementation()!;
    setEnabled.mockRejectedValue(new Error("mute refused"));

    controller.setIntent("off");
    // A retry loop on microtasks would never let this timer run.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(controller.pending).toBe(false);
    expect(setEnabled).toHaveBeenCalledTimes(1);
    expect(onFailure).toHaveBeenCalledWith("disable", expect.any(Error));
    // The button follows the track, which is still publishing.
    expect(controller.intentOn).toBe(true);
    expect(port.isMicrophoneEnabled).toBe(true);

    // Pressing mute again tries again; this time the mute lands.
    setEnabled.mockImplementation(apply);
    controller.toggle();
    await vi.waitFor(() => expect(controller.pending).toBe(false));
    expect(setEnabled).toHaveBeenCalledTimes(2);
    expect(controller.intentOn).toBe(false);
    expect(port.isMicrophoneEnabled).toBe(false);
  });

  it("ignores a stale setPortEnabled failure when a newer user intent arrived in flight (S2-9)", async () => {
    // Scenario 1: Mute starts (gen 1) -> user clicks Unmute (gen 2) -> user clicks Mute (gen 3);
    // stale disable #1 rejects, must NOT adoptLiveMicrophone() and override Mute (gen 3).
    const { port } = createPort({ startOn: true });
    const onFailure = vi.fn();
    const controller = new MicrophoneController(port, "on", { recover: healthy, onFailure });
    const setEnabled = vi.mocked(port.setMicrophoneEnabled);
    const apply = setEnabled.getMockImplementation()!;

    let rejectFirstDisable!: (err: Error) => void;
    setEnabled.mockImplementationOnce(
      () => new Promise((_resolve, reject) => {
        rejectFirstDisable = reject;
      }),
    );

    controller.setIntent("off");
    controller.setIntent("on");
    controller.setIntent("off");

    setEnabled.mockImplementation(apply);
    rejectFirstDisable(new Error("transient mute error"));

    await vi.waitFor(() => expect(controller.pending).toBe(false));
    expect(onFailure).not.toHaveBeenCalled();
    expect(controller.intentOn).toBe(false);
    expect(port.isMicrophoneEnabled).toBe(false);

    // Scenario 2: Unmute starts (gen 4) -> user clicks Mute (gen 5) -> user clicks Unmute (gen 6);
    // stale enable #1 rejects, must NOT forceOff() and override Unmute (gen 6).
    let rejectFirstEnable!: (err: Error) => void;
    setEnabled.mockImplementationOnce(
      () => new Promise((_resolve, reject) => {
        rejectFirstEnable = reject;
      }),
    );

    controller.setIntent("on");
    controller.setIntent("off");
    controller.setIntent("on");

    setEnabled.mockImplementation(apply);
    rejectFirstEnable(new Error("transient enable error"));

    await vi.waitFor(() => expect(controller.pending).toBe(false));
    expect(onFailure).not.toHaveBeenCalled();
    expect(controller.intentOn).toBe(true);
    expect(port.isMicrophoneEnabled).toBe(true);
  });

  it("falls back to muted when the repair ladder gives up", async () => {
    const { port } = createPort();
    const onFailure = vi.fn();
    const recover = vi.fn(async () => {
      throw new Error("did not recover");
    });
    const controller = new MicrophoneController(port, "off", { recover, onFailure });

    controller.setIntent("on");

    await vi.waitFor(() => expect(controller.pending).toBe(false));
    expect(onFailure).toHaveBeenCalledWith("heal", expect.any(Error));
    expect(controller.intentOn).toBe(false);
    expect(port.isMicrophoneEnabled).toBe(false);
  });

  it("does not report a stale heal failure when the user muted or controller was disposed in flight (N4-7)", async () => {
    const { port } = createPort();
    const onFailure = vi.fn();
    let rejectRecover!: (error: Error) => void;
    const recover = vi.fn(
      () => new Promise<MicrophoneRecoveryResult>((_resolve, reject) => {
        rejectRecover = reject;
      }),
    );
    const controller = new MicrophoneController(port, "off", { recover, onFailure });

    controller.setIntent("on");
    await vi.waitFor(() => expect(rejectRecover).toBeDefined());

    // User mutes while recover() is still running, then recover() throws.
    controller.setIntent("off");
    rejectRecover(new Error("aborted by mute"));

    await vi.waitFor(() => expect(controller.pending).toBe(false));
    expect(onFailure).not.toHaveBeenCalled();
    expect(controller.intentOn).toBe(false);
    expect(port.isMicrophoneEnabled).toBe(false);
  });

  it("re-runs the repair ladder when health is invalidated, without touching intent", async () => {
    const { port } = createPort({ startOn: true });
    const recover = vi.fn(healthy);
    const controller = new MicrophoneController(port, "on", { recover });

    controller.invalidateHealth();
    await vi.waitFor(() => expect(controller.pending).toBe(false));

    expect(recover).toHaveBeenCalledTimes(1);
    expect(controller.intentOn).toBe(true);
    expect(port.isMicrophoneEnabled).toBe(true);
  });

  it("re-publishes when the repair ladder leaves the track muted", async () => {
    // The exact shape of the original bug: recovery ends with the microphone
    // off while intent is still on. Reconciliation must notice and fix it
    // rather than stranding the user muted.
    const { port } = createPort();
    const recover = vi.fn(async () => {
      await port.setMicrophoneEnabled(false);
      return "cancelled" as const;
    });
    const controller = new MicrophoneController(port, "off", { recover });

    controller.setIntent("on");
    await vi.waitFor(() => expect(controller.pending).toBe(false));

    expect(controller.intentOn).toBe(true);
    expect(port.isMicrophoneEnabled).toBe(true);
  });

  it("adopts an external mute instead of fighting it", async () => {
    // Meeting teardown mutes the track directly (stopAllLocalTracks). Without
    // adoption, reconciliation would helpfully switch the microphone back on
    // while the user is leaving the meeting.
    const { port } = createPort({ startOn: true });
    const controller = new MicrophoneController(port, "on", { recover: healthy });

    await port.setMicrophoneEnabled(false);
    controller.syncFromPort();

    expect(controller.intentOn).toBe(false);
    await vi.waitFor(() => expect(controller.pending).toBe(false));
    expect(port.isMicrophoneEnabled).toBe(false);
  });

  it("ignores port events raised by its own reconciliation", async () => {
    const { port } = createPort();
    let releaseRecover: (() => void) | undefined;
    const recover = vi.fn(
      () =>
        new Promise<MicrophoneRecoveryResult>((resolve) => {
          releaseRecover = () => resolve("ok");
        }),
    );
    const controller = new MicrophoneController(port, "off", { recover });

    controller.setIntent("on");
    await vi.waitFor(() => expect(releaseRecover).toBeDefined());
    controller.syncFromPort(); // the TrackUnmuted our own publish just raised

    releaseRecover?.();
    await vi.waitFor(() => expect(controller.pending).toBe(false));
    expect(controller.intentOn).toBe(true);
  });

  it("adopts an external mute while health recovery is in flight", async () => {
    const { port } = createPort({ startOn: true });
    let releaseRecover: (() => void) | undefined;
    const recover = vi.fn(
      () => new Promise<MicrophoneRecoveryResult>((resolve) => {
        releaseRecover = () => resolve("cancelled");
      }),
    );
    const controller = new MicrophoneController(port, "on", { recover });

    controller.invalidateHealth();
    await vi.waitFor(() => expect(releaseRecover).toBeDefined());

    await port.setMicrophoneEnabled(false);
    controller.syncFromPort();
    releaseRecover?.();

    await vi.waitFor(() => expect(controller.pending).toBe(false));
    expect(controller.intentOn).toBe(false);
    expect(port.isMicrophoneEnabled).toBe(false);
  });

  it("stops reconciling once disposed", async () => {
    const { port } = createPort();
    const controller = new MicrophoneController(port, "off", { recover: healthy });

    controller.dispose();
    controller.setIntent("on");

    await Promise.resolve();
    expect(port.setMicrophoneEnabled).not.toHaveBeenCalled();
  });

  describe("restartCapture", () => {
    /** A port whose microphone track can be restarted, as LiveKit's can. */
    function restartablePort(startOn: boolean) {
      const { port } = createPort({ startOn });
      let release: (() => void) | null = null;
      const restartTrack = vi.fn(
        () => new Promise<void>((resolve) => {
          release = resolve;
        }),
      );
      const getTrackPublication = port.getTrackPublication;
      port.getTrackPublication = (source) => {
        const publication = getTrackPublication(source);
        return publication && { ...publication, track: publication.track && { ...publication.track, restartTrack } };
      };
      return { port, restartTrack, release: () => release?.() };
    }

    it("re-acquires the capture of a microphone that is on, without touching intent", async () => {
      const { port, restartTrack, release } = restartablePort(true);
      const controller = new MicrophoneController(port, "on", { recover: healthy });

      const restarted = controller.restartCapture();
      expect(controller.pending).toBe(true);
      // Free as soon as the restart settles: what looks at the new capture
      // next (the interruption's first sample) must not find it busy.
      const pendingOnSettle = restarted.then(() => controller.pending);
      release();

      await expect(restarted).resolves.toBe(true);
      await expect(pendingOnSettle).resolves.toBe(false);
      expect(restartTrack).toHaveBeenCalledTimes(1);
      expect(controller.intentOn).toBe(true);
      expect(port.setMicrophoneEnabled).not.toHaveBeenCalled();
    });

    it("leaves a muted microphone alone", async () => {
      const { port, restartTrack } = restartablePort(false);
      const controller = new MicrophoneController(port, "off", { recover: healthy });

      await expect(controller.restartCapture()).resolves.toBe(false);
      expect(restartTrack).not.toHaveBeenCalled();
    });

    it("holds the slot, so a mute during the restart waits for it", async () => {
      const { port, release } = restartablePort(true);
      const controller = new MicrophoneController(port, "on", { recover: healthy });

      const restarted = controller.restartCapture();
      controller.setIntent("off");
      expect(port.setMicrophoneEnabled).not.toHaveBeenCalled();
      await expect(controller.restartCapture()).resolves.toBe(false);

      release();
      await restarted;
      await vi.waitFor(() => expect(port.setMicrophoneEnabled).toHaveBeenCalledWith(false));
      await vi.waitFor(() => expect(controller.pending).toBe(false));
      expect(port.isMicrophoneEnabled).toBe(false);
    });
  });
});
