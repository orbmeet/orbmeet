// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { EventEmitter } from "events";
import { ConnectionState, RoomEvent, Track, TrackEvent, type Room } from "livekit-client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { useBackgroundEffect, loadBackgroundPreference } from "./use-background-effect";
import { BackgroundProcessorError, enableCameraWithBackground } from "./camera-background";

class FakeProcessor {
  mode: string;
  transformer: {
    options: { imagePath?: string };
    loadAndSetBackground?: (path: string) => Promise<void>;
  };
  canvas = new EventTarget();
  switchTo = vi.fn(async (opts?: { mode?: string; imagePath?: string }) => {
    if (opts?.mode) this.mode = opts.mode;
    this.transformer.options.imagePath = opts?.imagePath;
  });
  destroy = vi.fn(async () => {});

  constructor(opts?: { mode?: string; imagePath?: string }) {
    this.mode = opts?.mode ?? "background-blur";
    this.transformer = { options: { imagePath: opts?.imagePath } };
  }
}
const created: FakeProcessor[] = [];
let nextLoadAndSetBackground: ((path: string) => Promise<void>) | undefined;

vi.mock("@livekit/track-processors", () => ({
  supportsBackgroundProcessors: () => true,
  BackgroundProcessor: (opts?: { mode?: string; imagePath?: string }) => {
    const processor = new FakeProcessor(opts);
    if (nextLoadAndSetBackground) {
      processor.transformer.loadAndSetBackground = nextLoadAndSetBackground;
      nextLoadAndSetBackground = undefined;
    }
    created.push(processor);
    return processor;
  },
}));

/** A live camera track whose processor slot behaves like LiveKit's. */
class FakeCameraTrack extends EventEmitter {
  kind = Track.Kind.Video;
  isMuted = false;
  mediaStreamTrack = { readyState: "live" };
  processor: FakeProcessor | undefined;
  mute = vi.fn(async () => {
    this.isMuted = true;
  });
  setProcessor = vi.fn(async (processor: FakeProcessor) => {
    await this.processor?.destroy();
    this.processor = processor;
  });
  getProcessor = () => this.processor;
  stopProcessor = vi.fn(async () => {
    await this.processor?.destroy();
    this.processor = undefined;
  });
}

function fakeRoom(track: FakeCameraTrack, state: ConnectionState = ConnectionState.Connected): Room {
  const room = new EventEmitter() as EventEmitter & { localParticipant: unknown; state: ConnectionState };
  room.state = state;
  room.localParticipant = {
    setCameraEnabled: vi.fn(async (enabled: boolean) => {
      track.isMuted = !enabled;
    }),
    getTrackPublication: (source: Track.Source) =>
      source === Track.Source.Camera ? { source, track } : undefined,
  };
  return room as unknown as Room;
}

let root: Root | null = null;
beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  created.length = 0;
  nextLoadAndSetBackground = undefined;
  window.localStorage.clear();
});

async function mountWithBlur() {
  const track = new FakeCameraTrack();
  let effect: ReturnType<typeof useBackgroundEffect> | null = null;
  function Probe() {
    effect = useBackgroundEffect(fakeRoom(track), { mode: "none", imagePath: null });
    return null;
  }
  root = createRoot(document.createElement("div"));
  await act(async () => root!.render(<Probe />));
  await act(async () => {
    await effect!.setBlur();
  });
  return track;
}

const loseContext = (processor: FakeProcessor) => processor.canvas.dispatchEvent(new Event("webglcontextlost"));

describe("useBackgroundEffect when the GPU context is lost", () => {
  it("puts a new processor on the camera in place of the dead one", async () => {
    const track = await mountWithBlur();
    const [first] = created;
    expect(track.processor).toBe(first);

    await act(async () => {
      loseContext(first);
    });

    expect(created).toHaveLength(2);
    expect(track.processor).toBe(created[1]);
    expect(first.destroy).toHaveBeenCalled();
  });

  it("follows the processor onto the canvas a LiveKit restart gives it", async () => {
    const track = await mountWithBlur();
    const [first] = created;
    const before = first.canvas;
    first.canvas = new EventTarget();
    track.emit(TrackEvent.Restarted, track);

    await act(async () => {
      before.dispatchEvent(new Event("webglcontextlost"));
    });
    expect(created).toHaveLength(1);

    await act(async () => {
      loseContext(first);
    });
    expect(created).toHaveLength(2);
    expect(track.processor).toBe(created[1]);
  });
});

describe("useBackgroundEffect when the choice changes while an effect is starting", () => {
  it("keeps the newer effect on the camera rather than stripping it", async () => {
    // The processor takes a while to start (MediaPipe loading): a second
    // choice made meanwhile must end on the camera, not only in the picker.
    const track = new FakeCameraTrack();
    let started!: () => void;
    track.setProcessor = vi.fn(async (processor: FakeProcessor) => {
      await new Promise<void>((resolve) => void (started = resolve));
      track.processor = processor;
    });
    let effect: ReturnType<typeof useBackgroundEffect> | null = null;
    function Probe() {
      effect = useBackgroundEffect(fakeRoom(track), { mode: "none", imagePath: null });
      return null;
    }
    root = createRoot(document.createElement("div"));
    await act(async () => root!.render(<Probe />));

    let blur!: Promise<void>;
    let image!: Promise<void>;
    await act(async () => {
      blur = effect!.setBlur();
      await vi.waitFor(() => expect(track.setProcessor).toHaveBeenCalled());
    });
    await act(async () => {
      image = effect!.setImage("/backgrounds/office.jpg");
    });
    await act(async () => {
      started();
      await Promise.all([blur, image]);
    });

    expect(effect!.mode).toBe("image");
    expect(effect!.lastError).toBeNull();
    expect(track.processor).toBe(created[0]);
    expect(created[0].switchTo).toHaveBeenLastCalledWith(
      expect.objectContaining({ mode: "virtual-background", imagePath: "/backgrounds/office.jpg" }),
    );
  });
});

describe("useBackgroundEffect teardown and context-loss recovery (N1-10)", () => {
  it("keeps the processor attached on unmount while the room stays connected (MeetingViewBoundary privacy)", async () => {
    const track = await mountWithBlur();
    const [processor] = created;
    expect(track.processor).toBe(processor);

    await act(async () => {
      root!.unmount();
    });
    root = null;

    expect(track.stopProcessor).not.toHaveBeenCalled();
    expect(track.processor).toBe(processor);
    expect(processor.destroy).not.toHaveBeenCalled();
  });

  it("detaches the processor via cameraTrack.stopProcessor() on unmount once the room is disconnected", async () => {
    const track = new FakeCameraTrack();
    const room = fakeRoom(track, ConnectionState.Connected);
    let effect: ReturnType<typeof useBackgroundEffect> | null = null;
    function Probe() {
      effect = useBackgroundEffect(room, { mode: "none", imagePath: null });
      return null;
    }
    root = createRoot(document.createElement("div"));
    await act(async () => root!.render(<Probe />));
    await act(async () => {
      await effect!.setBlur();
    });
    const [processor] = created;
    expect(track.processor).toBe(processor);

    (room as unknown as { state: ConnectionState }).state = ConnectionState.Disconnected;
    await act(async () => {
      root!.unmount();
    });
    root = null;

    expect(track.stopProcessor).toHaveBeenCalledTimes(1);
    expect(track.processor).toBeUndefined();
    expect(processor.destroy).toHaveBeenCalledTimes(1);
  });

  it("pauses the camera before detaching the dead processor on GPU context loss if rebuilding fails", async () => {
    const track = new FakeCameraTrack();
    let effect: ReturnType<typeof useBackgroundEffect> | null = null;
    const room = fakeRoom(track);
    const events: string[] = [];
    (room.localParticipant.setCameraEnabled as unknown as ReturnType<typeof vi.fn<(enabled: boolean) => Promise<void>>>).mockImplementation(async (enabled: boolean) => {
      events.push(`camera:${enabled}`);
      track.isMuted = !enabled;
    });
    const originalStop = track.stopProcessor;
    track.stopProcessor = vi.fn(async () => {
      events.push("stopProcessor");
      await originalStop();
    });
    function Probe() {
      effect = useBackgroundEffect(room, { mode: "none", imagePath: null });
      return null;
    }
    root = createRoot(document.createElement("div"));
    await act(async () => root!.render(<Probe />));
    await act(async () => {
      await effect!.setBlur();
    });
    const [first] = created;
    expect(track.processor).toBe(first);

    // GPU is not ready yet so creating/attaching the replacement fails:
    // the camera MUST be muted before stopProcessor() so raw video never leaks.
    track.setProcessor.mockRejectedValueOnce(new Error("WebGL context still lost"));
    await act(async () => {
      loseContext(first);
    });

    expect(events).toEqual(["camera:false", "stopProcessor"]);
    expect(track.isMuted).toBe(true);
    expect(track.processor).toBeUndefined();
    expect(first.destroy).toHaveBeenCalledTimes(1);
    expect(effect!.mode).toBe("blur");
    expect(effect!.getSelection()).toEqual({ mode: "blur", imagePath: null });
    expect(loadBackgroundPreference()).toEqual({ mode: "blur", imagePath: null });
    expect(effect!.lastError).toBe("WebGL context still lost");
  });

  it("defers rebuilding after GPU context loss while camera is muted, then reapplies on unmute (N3-2)", async () => {
    vi.useFakeTimers();
    try {
      const track = new FakeCameraTrack();
      let effect: ReturnType<typeof useBackgroundEffect> | null = null;
      const room = fakeRoom(track);
      function Probe() {
        effect = useBackgroundEffect(room, { mode: "none", imagePath: null });
        return null;
      }
      root = createRoot(document.createElement("div"));
      await act(async () => root!.render(<Probe />));
      await act(async () => {
        await effect!.setBlur();
      });
      const [first] = created;
      expect(track.processor).toBe(first);
      expect(track.setProcessor).toHaveBeenCalledTimes(1);

      // Camera is muted when GPU context is lost: stop dead processor, do NOT call setProcessor() on stopped track.
      track.isMuted = true;
      await act(async () => {
        loseContext(first);
      });

      expect(track.stopProcessor).toHaveBeenCalledTimes(1);
      expect(track.processor).toBeUndefined();
      expect(track.setProcessor).toHaveBeenCalledTimes(1);
      expect(effect!.mode).toBe("blur");

      // Camera unmutes: pending blur effect is rebuilt on the live capture.
      track.isMuted = false;
      await act(async () => {
        room.emit(RoomEvent.TrackUnmuted, { source: Track.Source.Camera, track } as never, room.localParticipant);
        await vi.advanceTimersByTimeAsync(350);
      });

      expect(created).toHaveLength(2);
      expect(track.processor).toBe(created[1]);
      expect(effect!.mode).toBe("blur");
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops an attached processor on clearEffect even if processorRef was not tracking it (N1-10)", async () => {
    const track = new FakeCameraTrack();
    const externalProcessor = new FakeProcessor();
    track.processor = externalProcessor;
    let effect: ReturnType<typeof useBackgroundEffect> | null = null;
    const room = fakeRoom(track);
    function Probe() {
      effect = useBackgroundEffect(room, { mode: "none", imagePath: null });
      return null;
    }
    root = createRoot(document.createElement("div"));
    await act(async () => root!.render(<Probe />));

    await act(async () => {
      await effect!.clearEffect();
    });

    expect(track.stopProcessor).toHaveBeenCalledTimes(1);
    expect(track.processor).toBeUndefined();
    expect(effect!.mode).toBe("none");
  });

  it("disables the raw MediaStreamTrack across setProcessor during GPU context-loss recovery", async () => {
    const rawTrack = { readyState: "live", enabled: true };
    const track = new FakeCameraTrack();
    (track as unknown as { mediaStream: { getVideoTracks: () => unknown[] } }).mediaStream = {
      getVideoTracks: () => [rawTrack],
    };
    const enabledDuringSwap: boolean[] = [];
    const originalSetProcessor = track.setProcessor;
    track.setProcessor = vi.fn(async (processor: FakeProcessor) => {
      enabledDuringSwap.push(rawTrack.enabled);
      await originalSetProcessor(processor);
    });

    let effect: ReturnType<typeof useBackgroundEffect> | null = null;
    const room = fakeRoom(track);
    function Probe() {
      effect = useBackgroundEffect(room, { mode: "none", imagePath: null });
      return null;
    }
    root = createRoot(document.createElement("div"));
    await act(async () => root!.render(<Probe />));
    await act(async () => {
      await effect!.setBlur();
    });

    enabledDuringSwap.length = 0;
    const [first] = created;
    await act(async () => {
      loseContext(first);
    });

    expect(enabledDuringSwap).toEqual([false]);
    expect(rawTrack.enabled).toBe(true);
    expect(track.processor).toBe(created[1]);
  });

  it("does not strip a newly attached processor if unmounted mid-apply while room stays connected", async () => {
    const track = new FakeCameraTrack();
    let finishSetProcessor!: () => void;
    track.setProcessor = vi.fn(async (processor: FakeProcessor) => {
      await new Promise<void>((resolve) => void (finishSetProcessor = resolve));
      track.processor = processor;
    });

    let effect: ReturnType<typeof useBackgroundEffect> | null = null;
    const room = fakeRoom(track, ConnectionState.Connected);
    function Probe() {
      effect = useBackgroundEffect(room, { mode: "none", imagePath: null });
      return null;
    }
    root = createRoot(document.createElement("div"));
    await act(async () => root!.render(<Probe />));

    let blur!: Promise<void>;
    await act(async () => {
      blur = effect!.setBlur();
      await vi.waitFor(() => expect(track.setProcessor).toHaveBeenCalledTimes(1));
    });

    act(() => root!.unmount());
    root = null;

    await act(async () => {
      finishSetProcessor();
      await blur;
    });

    expect(track.stopProcessor).not.toHaveBeenCalled();
    expect(track.processor).toBe(created[0]);
  });

  it("reconciles an adopted processor when the user picks an image while camera publication is pending", async () => {
    const track = new FakeCameraTrack();
    const room = fakeRoom(track);
    let publication: { source: Track.Source; track: FakeCameraTrack } | undefined;
    room.localParticipant.getTrackPublication = (() => publication) as never;

    let effect: ReturnType<typeof useBackgroundEffect> | null = null;
    function Probe() {
      effect = useBackgroundEffect(room, { mode: "blur", imagePath: null });
      return null;
    }
    root = createRoot(document.createElement("div"));
    await act(async () => root!.render(<Probe />));

    // User switches to an image before the blurred track finishes publishing.
    await act(async () => {
      await effect!.setImage("/images/backgrounds/office.svg");
    });

    const blurProcessor = new FakeProcessor({ mode: "background-blur" });
    track.processor = blurProcessor;
    publication = { source: Track.Source.Camera, track };
    await act(async () => {
      room.emit(RoomEvent.LocalTrackPublished, publication as never, room.localParticipant);
    });

    expect(blurProcessor.switchTo).toHaveBeenCalledWith(
      expect.objectContaining({ mode: "virtual-background", imagePath: "/images/backgrounds/office.svg" }),
    );
    expect(effect!.mode).toBe("image");
    expect(effect!.imagePath).toBe("/images/backgrounds/office.svg");
  });

  it("stops an adopted processor when the user clears effects while camera publication is pending", async () => {
    const track = new FakeCameraTrack();
    const room = fakeRoom(track);
    let publication: { source: Track.Source; track: FakeCameraTrack } | undefined;
    room.localParticipant.getTrackPublication = (() => publication) as never;

    let effect: ReturnType<typeof useBackgroundEffect> | null = null;
    function Probe() {
      effect = useBackgroundEffect(room, { mode: "blur", imagePath: null });
      return null;
    }
    root = createRoot(document.createElement("div"));
    await act(async () => root!.render(<Probe />));

    await act(async () => {
      await effect!.clearEffect();
    });

    const blurProcessor = new FakeProcessor({ mode: "background-blur" });
    track.processor = blurProcessor;
    publication = { source: Track.Source.Camera, track };
    await act(async () => {
      room.emit(RoomEvent.LocalTrackPublished, publication as never, room.localParticipant);
    });

    expect(track.stopProcessor).toHaveBeenCalledTimes(1);
    expect(track.processor).toBeUndefined();
    expect(effect!.mode).toBe("none");
  });

  it("fails closed before enabling the camera when a virtual background image cannot be loaded", async () => {
    const track = new FakeCameraTrack();
    const room = fakeRoom(track);
    nextLoadAndSetBackground = vi.fn(async () => {
      throw new Error("Failed to load background image from /images/backgrounds/missing.svg");
    });

    await expect(
      enableCameraWithBackground(room.localParticipant, {
        backgroundEffect: { mode: "image", imagePath: "/images/backgrounds/missing.svg" },
      }),
    ).rejects.toBeInstanceOf(BackgroundProcessorError);

    expect(room.localParticipant.setCameraEnabled).not.toHaveBeenCalled();
    expect(created).toHaveLength(1);
    expect(created[0].destroy).toHaveBeenCalledTimes(1);
  });

  it("unpublishes the dead track and republishes with a fresh processor on GPU context loss when unpublishTrack exists", async () => {
    const firstTrack = new FakeCameraTrack();
    const rebuiltTrack = new FakeCameraTrack();
    const room = fakeRoom(firstTrack);
    const events: string[] = [];
    let activeTrack: FakeCameraTrack | undefined = firstTrack;

    (room.localParticipant as unknown as {
      getTrackPublication: (source: Track.Source) => unknown;
      unpublishTrack: ReturnType<typeof vi.fn>;
      setCameraEnabled: ReturnType<typeof vi.fn>;
    }).getTrackPublication = (source: Track.Source) =>
      source === Track.Source.Camera && activeTrack ? { source, track: activeTrack } : undefined;

    (room.localParticipant as unknown as { unpublishTrack: ReturnType<typeof vi.fn> }).unpublishTrack = vi.fn(
      async (t: FakeCameraTrack) => {
        events.push(`unpublish:${t === firstTrack ? "first" : "rebuilt"}`);
        if (activeTrack === t) activeTrack = undefined;
      },
    );
    (
      room.localParticipant.setCameraEnabled as unknown as ReturnType<
        typeof vi.fn<(enabled: boolean, captureOptions?: { processor?: FakeProcessor }) => Promise<unknown>>
      >
    ).mockImplementation(async (enabled: boolean, captureOptions?: { processor?: FakeProcessor }) => {
      events.push(`setCameraEnabled:${enabled}:hasProcessor=${Boolean(captureOptions?.processor)}`);
      if (enabled && captureOptions?.processor) {
        rebuiltTrack.processor = captureOptions.processor;
        activeTrack = rebuiltTrack;
        return { source: Track.Source.Camera, track: rebuiltTrack };
      }
      return undefined;
    });

    let effect: ReturnType<typeof useBackgroundEffect> | null = null;
    function Probe() {
      effect = useBackgroundEffect(room, { mode: "none", imagePath: null });
      return null;
    }
    root = createRoot(document.createElement("div"));
    await act(async () => root!.render(<Probe />));
    await act(async () => {
      await effect!.setBlur();
    });
    const [first] = created;
    firstTrack.setProcessor.mockClear();

    await act(async () => {
      loseContext(first);
    });

    // Dead track is unpublished first (never calling setProcessor on the live
    // published track), then a fresh processor is passed into setCameraEnabled.
    expect(firstTrack.setProcessor).not.toHaveBeenCalled();
    expect(events).toEqual(["unpublish:first", "setCameraEnabled:true:hasProcessor=true"]);
    expect(first.destroy).toHaveBeenCalledTimes(1);
    expect(created).toHaveLength(2);
    expect(rebuiltTrack.processor).toBe(created[1]);
  });

  it("still unpublishes a context-lost track when a user changes background before recovery runs", async () => {
    const firstTrack = new FakeCameraTrack();
    const rebuiltTrack = new FakeCameraTrack();
    const room = fakeRoom(firstTrack);
    const events: string[] = [];
    let activeTrack: FakeCameraTrack | undefined = firstTrack;

    (room.localParticipant as unknown as {
      getTrackPublication: (source: Track.Source) => unknown;
      unpublishTrack: ReturnType<typeof vi.fn>;
    }).getTrackPublication = (source: Track.Source) =>
      source === Track.Source.Camera && activeTrack ? { source, track: activeTrack } : undefined;

    (room.localParticipant as unknown as { unpublishTrack: ReturnType<typeof vi.fn> }).unpublishTrack = vi.fn(
      async (t: FakeCameraTrack) => {
        events.push(`unpublish:${t === firstTrack ? "first" : "rebuilt"}`);
        if (activeTrack === t) activeTrack = undefined;
      },
    );
    (
      room.localParticipant.setCameraEnabled as unknown as ReturnType<
        typeof vi.fn<(enabled: boolean, captureOptions?: { processor?: FakeProcessor }) => Promise<unknown>>
      >
    ).mockImplementation(async (enabled: boolean, captureOptions?: { processor?: FakeProcessor }) => {
      events.push(`setCameraEnabled:${enabled}:mode=${captureOptions?.processor?.mode ?? "none"}`);
      if (enabled && captureOptions?.processor) {
        rebuiltTrack.processor = captureOptions.processor;
        activeTrack = rebuiltTrack;
        return { source: Track.Source.Camera, track: rebuiltTrack };
      }
      return undefined;
    });

    let effect: ReturnType<typeof useBackgroundEffect> | null = null;
    function Probe() {
      effect = useBackgroundEffect(room, { mode: "none", imagePath: null });
      return null;
    }
    root = createRoot(document.createElement("div"));
    await act(async () => root!.render(<Probe />));
    await act(async () => {
      await effect!.setBlur();
    });
    const [first] = created;
    firstTrack.setProcessor.mockClear();

    // Context is lost, and immediately before recovery runs the user picks an image.
    await act(async () => {
      loseContext(first);
      await effect!.setImage("/images/backgrounds/office.svg");
    });

    // Must NEVER call setProcessor on the dead live track; must unpublish and republish with the new image.
    expect(firstTrack.setProcessor).not.toHaveBeenCalled();
    expect(events).toEqual(["unpublish:first", "setCameraEnabled:true:mode=virtual-background"]);
    expect(rebuiltTrack.processor?.mode).toBe("virtual-background");
  });
});
