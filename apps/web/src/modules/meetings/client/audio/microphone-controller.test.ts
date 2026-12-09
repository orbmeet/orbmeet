import { describe, expect, it, vi } from "vitest";
import { LocalAudioTrack, Track } from "livekit-client";
import { MediaOperationQueue } from "@/modules/meetings/client/media-operation-queue";
import { MicrophoneController, type MicrophoneControllerPort } from "./microphone-controller";
import { MicrophoneInterruption } from "./microphone-interruption";

/**
 * Models livekit-client's derived state rather than a plain flag: a fake that
 * stores `isMicrophoneEnabled` independently cannot reproduce the bugs this
 * controller exists to prevent.
 */
function createPort({
  startOn = false,
  hasTrack = true,
}: { startOn?: boolean; hasTrack?: boolean } = {}) {
  let publicationMuted = !startOn;
  let trackPresent = hasTrack || startOn;
  let failNextEnable: Error | null = null;

  const publishTrack = vi.fn(async (track: LocalAudioTrack) => {
    if (failNextEnable) {
      const error = failNextEnable;
      failNextEnable = null;
      throw error;
    }
    trackPresent = true;
    publicationMuted = track.isMuted;
    return { track };
  });

  const port: MicrophoneControllerPort = {
    get isMicrophoneEnabled() {
      return trackPresent && !publicationMuted;
    },
    getTrackPublication: () =>
      trackPresent
        ? {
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
          }
        : undefined,
    setMicrophoneEnabled: vi.fn(async (enabled: boolean) => {
      if (enabled && failNextEnable) {
        const error = failNextEnable;
        failNextEnable = null;
        throw error;
      }
      if (enabled) trackPresent = true;
      publicationMuted = !enabled;
    }),
    publishTrack,
  };

  return {
    port,
    publishTrack,
    failNextEnableWith: (error: Error) => {
      failNextEnable = error;
    },
  };
}

function fakeMediaStream() {
  const audioTrack = {
    kind: "audio",
    enabled: true,
    muted: false,
    readyState: "live",
    stop: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    getSettings: () => ({}),
    getConstraints: () => ({}),
    applyConstraints: vi.fn(async () => {}),
  } as unknown as MediaStreamTrack;
  const stream = {
    getAudioTracks: () => [audioTrack],
    getTracks: () => [audioTrack],
  } as unknown as MediaStream;
  return { stream, audioTrack };
}

describe("MicrophoneController", () => {
  it("enables the microphone when intent turns on", async () => {
    const { port } = createPort();
    const controller = new MicrophoneController(port, "off");

    controller.setIntent("on");
    expect(controller.intentOn).toBe(true); // optimistic: the UI flips immediately
    expect(controller.pending).toBe(true);

    await vi.waitFor(() => expect(controller.pending).toBe(false));
    expect(port.isMicrophoneEnabled).toBe(true);
    expect(port.setMicrophoneEnabled).toHaveBeenCalledTimes(1);
    expect(port.setMicrophoneEnabled).toHaveBeenCalledWith(true);
  });

  it("does not touch a microphone nobody has toggled", async () => {
    const { port } = createPort({ startOn: true });
    const controller = new MicrophoneController(port, "on");

    await Promise.resolve();
    expect(controller.pending).toBe(false);
    expect(port.setMicrophoneEnabled).not.toHaveBeenCalled();
  });

  it("honours a mute that arrives while an unmute is still in flight", async () => {
    const { port } = createPort();
    const setEnabled = vi.mocked(port.setMicrophoneEnabled);
    const apply = setEnabled.getMockImplementation()!;
    let releaseEnable: (() => void) | undefined;
    setEnabled.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseEnable = () => {
            void apply(true);
            resolve();
          };
        }),
    );
    const controller = new MicrophoneController(port, "off");

    controller.setIntent("on");
    await vi.waitFor(() => expect(releaseEnable).toBeDefined());

    controller.setIntent("off");
    releaseEnable?.();

    await vi.waitFor(() => expect(controller.pending).toBe(false));
    expect(controller.intentOn).toBe(false);
    expect(port.isMicrophoneEnabled).toBe(false);
  });

  it("coalesces rapid toggling to the final intent", async () => {
    const { port } = createPort();
    const controller = new MicrophoneController(port, "off");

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
    const controller = new MicrophoneController(port, "off", { onFailure });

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
    const controller = new MicrophoneController(port, "on", { onFailure });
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
    const { port } = createPort({ startOn: true });
    const onFailure = vi.fn();
    const controller = new MicrophoneController(port, "on", { onFailure });
    const setEnabled = vi.mocked(port.setMicrophoneEnabled);
    const apply = setEnabled.getMockImplementation()!;

    let rejectFirstDisable!: (err: Error) => void;
    setEnabled.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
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

    let rejectFirstEnable!: (err: Error) => void;
    setEnabled.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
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

  it("publishes a gesture-captured stream directly when no microphone track exists yet", async () => {
    class FakeMediaStream {
      constructor(private readonly tracks: MediaStreamTrack[] = []) {}
      getTracks() {
        return this.tracks;
      }
      getAudioTracks() {
        return this.tracks.filter((t) => t.kind === "audio");
      }
    }
    vi.stubGlobal("MediaStream", FakeMediaStream);
    try {
      const { port, publishTrack } = createPort({ startOn: false, hasTrack: false });
      const { stream } = fakeMediaStream();
      const controller = new MicrophoneController(port, "off");

      controller.setIntent("on", { stream: Promise.resolve(stream) });
      await vi.waitFor(() => expect(controller.pending).toBe(false));

      expect(publishTrack).toHaveBeenCalledTimes(1);
      expect(publishTrack.mock.calls[0]?.[0]).toBeInstanceOf(LocalAudioTrack);
      expect(port.setMicrophoneEnabled).not.toHaveBeenCalled();
      expect(controller.intentOn).toBe(true);
      expect(port.isMicrophoneEnabled).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("stops a gesture-captured stream if the user mutes before getUserMedia resolves", async () => {
    const { port, publishTrack } = createPort({ startOn: false, hasTrack: false });
    const { stream, audioTrack } = fakeMediaStream();
    let resolveStream!: (s: MediaStream) => void;
    const streamPromise = new Promise<MediaStream>((resolve) => {
      resolveStream = resolve;
    });
    const controller = new MicrophoneController(port, "off");

    controller.setIntent("on", { stream: streamPromise });
    controller.setIntent("off");
    resolveStream(stream);

    await vi.waitFor(() => expect(controller.pending).toBe(false));
    expect(audioTrack.stop).toHaveBeenCalledTimes(1);
    expect(publishTrack).not.toHaveBeenCalled();
    expect(controller.intentOn).toBe(false);
  });

  it("serializes mic reconciliation through a shared MediaOperationQueue", async () => {
    const queue = new MediaOperationQueue();
    const { port } = createPort();
    const events: string[] = [];
    let releaseBlocker!: () => void;

    const blocker = queue.enqueue(async () => {
      events.push("blocker:start");
      await new Promise<void>((resolve) => {
        releaseBlocker = resolve;
      });
      events.push("blocker:end");
    });

    vi.mocked(port.setMicrophoneEnabled).mockImplementationOnce(async () => {
      events.push("mic:enable");
    });
    const controller = new MicrophoneController(port, "off", { queue });
    controller.setIntent("on");

    await Promise.resolve();
    expect(events).toEqual(["blocker:start"]);

    releaseBlocker();
    await blocker;
    await vi.waitFor(() => expect(controller.pending).toBe(false));
    expect(events).toEqual(["blocker:start", "blocker:end", "mic:enable"]);
  });

  it("adopts an external mute instead of fighting it", async () => {
    const { port } = createPort({ startOn: true });
    const controller = new MicrophoneController(port, "on");

    await port.setMicrophoneEnabled(false);
    controller.syncFromPort();

    expect(controller.intentOn).toBe(false);
    await vi.waitFor(() => expect(controller.pending).toBe(false));
    expect(port.isMicrophoneEnabled).toBe(false);
  });

  it("ignores port events raised by its own reconciliation", async () => {
    const { port } = createPort();
    const setEnabled = vi.mocked(port.setMicrophoneEnabled);
    const apply = setEnabled.getMockImplementation()!;
    let releaseEnable: (() => void) | undefined;
    setEnabled.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseEnable = () => {
            void apply(true);
            resolve();
          };
        }),
    );
    const controller = new MicrophoneController(port, "off");

    controller.setIntent("on");
    await vi.waitFor(() => expect(releaseEnable).toBeDefined());
    releaseEnable?.();
    controller.syncFromPort(); // the TrackUnmuted our own publish just raised

    await vi.waitFor(() => expect(controller.pending).toBe(false));
    expect(controller.intentOn).toBe(true);
  });

  it("stops reconciling once disposed", async () => {
    const { port } = createPort();
    const controller = new MicrophoneController(port, "off");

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
        () =>
          new Promise<void>((resolve) => {
            release = resolve;
          }),
      );
      const getTrackPublication = port.getTrackPublication;
      port.getTrackPublication = (source) => {
        const publication = getTrackPublication(source);
        return (
          publication && {
            ...publication,
            track: publication.track && { ...publication.track, restartTrack },
          }
        );
      };
      return { port, restartTrack, release: () => release?.() };
    }

    it("re-acquires the capture of a microphone that is on, without touching intent", async () => {
      const { port, restartTrack, release } = restartablePort(true);
      const controller = new MicrophoneController(port, "on");

      const restarted = controller.restartCapture();
      expect(controller.pending).toBe(true);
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
      const controller = new MicrophoneController(port, "off");

      await expect(controller.restartCapture()).resolves.toBe(false);
      expect(restartTrack).not.toHaveBeenCalled();
    });

    it("holds the slot, so a mute during the restart waits for it", async () => {
      const { port, release } = restartablePort(true);
      const controller = new MicrophoneController(port, "on");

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

    it("lets an explicit Resume preempt a hung automatic restart when wired with real MicrophoneInterruption", async () => {
      const { port } = createPort({ startOn: true });
      let trackMuted = true;
      let audioSession: "active" | "interrupted" = "interrupted";
      let releaseFirst!: () => void;
      let calls = 0;
      const restartTrack = vi.fn(async () => {
        calls += 1;
        if (calls === 1) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
          return;
        }
        trackMuted = false;
      });
      const baseGetPub = port.getTrackPublication;
      port.getTrackPublication = (source) => {
        const pub = baseGetPub(source);
        return pub && { ...pub, track: pub.track && { ...pub.track, restartTrack } };
      };

      const controller = new MicrophoneController(port, "on");
      const interruption = new MicrophoneInterruption({
        intentOn: () => controller.intentOn,
        busy: () => controller.pending,
        observe: () => ({
          trackMuted,
          trackEnded: false,
          upstreamPaused: false,
          audioSession,
        }),
        pageVisible: () => true,
        restart: (trigger) => controller.restartCapture({ force: trigger === "explicit" }),
      });

      interruption.check();
      expect(interruption.interruptionCause).toBe("session");

      // Session returns active -> auto restart starts and hangs.
      audioSession = "active";
      interruption.check();
      expect(restartTrack).toHaveBeenCalledTimes(1);
      expect(controller.pending).toBe(true);

      // User taps Resume while auto restart is hung -> must run restartTrack immediately and clear interruption!
      interruption.resumeFromUserGesture();
      await vi.waitFor(() => expect(interruption.interrupted).toBe(false));
      expect(restartTrack).toHaveBeenCalledTimes(2);
      releaseFirst();
      await vi.waitFor(() => expect(controller.pending).toBe(false));
    });
  });

  it("replaces an ended track in place using the gesture-captured MediaStreamTrack", async () => {
    let publicationMuted = true;
    const replaceTrack = vi.fn(async () => undefined);
    const port: MicrophoneControllerPort = {
      get isMicrophoneEnabled() {
        return !publicationMuted;
      },
      getTrackPublication: () => ({
        isMuted: publicationMuted,
        track: {
          kind: Track.Kind.Audio,
          mediaStreamTrack: { enabled: false, muted: false, readyState: "ended" },
          replaceTrack,
        },
      }),
      setMicrophoneEnabled: vi.fn(async (enabled: boolean) => {
        publicationMuted = !enabled;
      }),
      publishTrack: vi.fn(),
    };

    const { stream, audioTrack } = fakeMediaStream();
    const controller = new MicrophoneController(port, "off");
    controller.setIntent("on", { stream: Promise.resolve(stream) });
    await vi.waitFor(() => expect(controller.pending).toBe(false));

    expect(replaceTrack).toHaveBeenCalledTimes(1);
    expect(replaceTrack).toHaveBeenCalledWith(audioTrack, false);
    expect(audioTrack.stop).not.toHaveBeenCalled();
    expect(port.publishTrack).not.toHaveBeenCalled();
    expect(port.isMicrophoneEnabled).toBe(true);
  });

  it("waits for initialMedia before reconciling so an early Unmute cannot double-publish", async () => {
    class FakeMediaStream {
      constructor(private readonly tracks: MediaStreamTrack[] = []) {}
      getTracks() {
        return this.tracks;
      }
      getAudioTracks() {
        return this.tracks.filter((t) => t.kind === "audio");
      }
    }
    vi.stubGlobal("MediaStream", FakeMediaStream);
    try {
      let releaseInitial!: () => void;
      const initialBarrier = new Promise<void>((resolve) => {
        releaseInitial = resolve;
      });
      const { port, publishTrack } = createPort({ startOn: false, hasTrack: false });
      const { stream, audioTrack } = fakeMediaStream();
      const controller = new MicrophoneController(port, "off", {
        waitForInitialMedia: () => initialBarrier,
      });

      controller.setIntent("on", { stream: Promise.resolve(stream) });
      // Simulate initial publish landing muted before user reconciliation runs.
      await port.setMicrophoneEnabled(false);
      controller.syncFromPort();
      // User's intent must NOT be clobbered by the arriving initial publication.
      expect(controller.intentOn).toBe(true);

      releaseInitial();
      await vi.waitFor(() => expect(controller.pending).toBe(false));
      expect(publishTrack).toHaveBeenCalledTimes(1);
      expect(audioTrack.stop).not.toHaveBeenCalled();
      expect(port.isMicrophoneEnabled).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("does not spin infinitely when a shared MediaOperationQueue is disposed or port makes no progress", async () => {
    const queue = new MediaOperationQueue();
    queue.dispose();
    const onStateChange = vi.fn();
    const { port } = createPort({ startOn: false });
    const controller = new MicrophoneController(port, "off", { queue, onStateChange });

    controller.setIntent("on");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onStateChange).toHaveBeenCalledTimes(1);
    expect(port.setMicrophoneEnabled).not.toHaveBeenCalled();

    // Unchanging port resolves without flipping isMicrophoneEnabled -> loop stops after 1 pass.
    const stuckPort: MicrophoneControllerPort = {
      isMicrophoneEnabled: false,
      getTrackPublication: () => undefined,
      setMicrophoneEnabled: vi.fn(async () => undefined),
    };
    const stuckController = new MicrophoneController(stuckPort, "off");
    stuckController.setIntent("on");
    await vi.waitFor(() => expect(stuckController.pending).toBe(false));
    expect(stuckPort.setMicrophoneEnabled).toHaveBeenCalledTimes(1);
  });
});
