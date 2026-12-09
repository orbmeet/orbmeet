// @vitest-environment jsdom
import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { LocalVideoTrack, Track, type Room } from "livekit-client";

const processorHarness = vi.hoisted(() => ({
  created: [] as Array<{
    mode: string;
    canvas: EventTarget;
    transformer: { isFirstFrame: boolean | undefined; loadAndSetBackground: ReturnType<typeof vi.fn> };
    switchTo: ReturnType<typeof vi.fn>;
    destroy: ReturnType<typeof vi.fn>;
  }>,
  supported: true,
  isFirstFrameValid: true,
  preloadReject: null as Error | null,
}));

vi.mock("@livekit/track-processors", () => ({
  supportsBackgroundProcessors: () => processorHarness.supported,
  BackgroundProcessor: vi.fn((opts: { mode: string }) => {
    const proc = {
      name: "bg",
      mode: opts.mode,
      canvas: new EventTarget(),
      transformer: {
        isFirstFrame: processorHarness.isFirstFrameValid ? true : undefined,
        loadAndSetBackground: vi.fn(async () => {
          if (processorHarness.preloadReject) throw processorHarness.preloadReject;
        }),
      },
      switchTo: vi.fn(async () => undefined),
      destroy: vi.fn(async () => undefined),
    };
    processorHarness.created.push(proc);
    return proc;
  }),
}));

const { CameraChannel, shouldMirrorCameraTrack } = await import("./camera-channel");
const { BackgroundProcessorError } = await import("./background");

function makeRawVideoTrack(id = "raw-video-1", settings: MediaTrackSettings = { facingMode: "user" }) {
  const track = Object.assign(new EventTarget(), {
    kind: "video",
    id,
    readyState: "live",
    enabled: true,
    muted: false,
    getConstraints: () => ({}),
    getSettings: () => settings,
    stop: vi.fn(function (this: { readyState: string }) {
      this.readyState = "ended";
    }),
  });
  return track as unknown as MediaStreamTrack & {
    readyState: MediaStreamTrackState;
    stop: ReturnType<typeof vi.fn>;
  };
}

function makeStream(track: MediaStreamTrack): MediaStream {
  return {
    getVideoTracks: () => [track],
    getTracks: () => [track],
  } as unknown as MediaStream;
}

function makeFakeRoom() {
  const room = Object.assign(new EventEmitter(), {
    localParticipant: {
      publications: new Map<Track.Source, { track: LocalVideoTrack }>(),
      getTrackPublication(source: Track.Source) {
        return this.publications.get(source);
      },
      publishTrack: vi.fn(async (track: LocalVideoTrack) => {
        room.localParticipant.publications.set(Track.Source.Camera, { track });
        return { track };
      }),
      unpublishTrack: vi.fn(async () => {
        room.localParticipant.publications.delete(Track.Source.Camera);
      }),
    },
  });
  return room as unknown as Room & EventEmitter & {
    localParticipant: {
      publications: Map<Track.Source, { track: LocalVideoTrack }>;
      publishTrack: ReturnType<typeof vi.fn>;
      unpublishTrack: ReturnType<typeof vi.fn>;
    };
  };
}

describe("CameraChannel", () => {
  beforeEach(() => {
    vi.stubGlobal(
      "MediaStream",
      class FakeMediaStream {
        constructor(public readonly tracks: MediaStreamTrack[] = []) {}
        getTracks() {
          return this.tracks;
        }
      },
    );
    processorHarness.created.length = 0;
    processorHarness.supported = true;
    processorHarness.isFirstFrameValid = true;
    processorHarness.preloadReject = null;

    // Stub LocalVideoTrack.prototype.setProcessor / stopProcessor / getProcessor
    // because jsdom has no WebGL or MediaStreamTrackProcessor.
    const processors = new WeakMap<LocalVideoTrack, unknown>();
    vi.spyOn(LocalVideoTrack.prototype, "setProcessor").mockImplementation(async function (
      this: LocalVideoTrack,
      processor: unknown,
    ) {
      processors.set(this, processor);
    });
    vi.spyOn(LocalVideoTrack.prototype, "getProcessor").mockImplementation(function (
      this: LocalVideoTrack,
    ) {
      return processors.get(this) as ReturnType<LocalVideoTrack["getProcessor"]>;
    });
    vi.spyOn(LocalVideoTrack.prototype, "stopProcessor").mockImplementation(async function (
      this: LocalVideoTrack,
    ) {
      const proc = processors.get(this) as { destroy?: () => Promise<void> } | undefined;
      processors.delete(this);
      await proc?.destroy?.();
    });
  });

  it("fails closed if isFirstFrame guard is missing and never publishes raw frames", async () => {
    processorHarness.isFirstFrameValid = false;
    const raw = makeRawVideoTrack();
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia: vi.fn().mockResolvedValue(makeStream(raw)) },
    });

    const onFailure = vi.fn();
    const cam = new CameraChannel({ onFailure });
    cam.setDesiredWithoutCapture(false);
    await cam.setBackground("blur", null);
    const room = makeFakeRoom();
    await cam.attachRoom(room);

    await cam.setEnabled(true);
    expect(cam.getSnapshot().isOn).toBe(false);
    expect(room.localParticipant.publishTrack).not.toHaveBeenCalled();
    expect(onFailure).toHaveBeenCalledWith("toggle", expect.any(BackgroundProcessorError));
    cam.dispose();
  });

  it("attaches a fresh processor after camera off -> none -> camera on -> blur (no stale processorRef)", async () => {
    const raw1 = makeRawVideoTrack("v1");
    const raw2 = makeRawVideoTrack("v2");
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: vi
          .fn()
          .mockResolvedValueOnce(makeStream(raw1))
          .mockResolvedValueOnce(makeStream(raw2)),
      },
    });

    const cam = new CameraChannel();
    const room = makeFakeRoom();
    await cam.attachRoom(room);
    await cam.setBackground("blur", null);
    expect(processorHarness.created).toHaveLength(1);
    const proc1 = processorHarness.created[0];
    expect(proc1?.transformer.isFirstFrame).toBe(false);

    // Turn camera off, clear background while off, turn camera back on.
    await cam.setEnabled(false);
    expect(raw1.stop).toHaveBeenCalled();
    await cam.setBackground("none", null);
    await cam.setEnabled(true);
    expect(cam.getSnapshot().localTrack?.getProcessor()).toBeUndefined();

    // Re-enabling blur must create and attach a brand-new processor to track2 (never switchTo on dead proc1).
    await cam.setBackground("blur", null);
    expect(processorHarness.created).toHaveLength(2);
    expect(proc1?.switchTo).not.toHaveBeenCalled();
    expect(cam.getSnapshot().localTrack?.getProcessor()).toBe(processorHarness.created[1]);
    cam.dispose();
  });

  it("rebuilds a fresh preloaded processor on camera switch with virtual background active", async () => {
    const raw1 = makeRawVideoTrack("front", { facingMode: "user" });
    const raw2 = makeRawVideoTrack("rear", { facingMode: "environment" });
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: vi
          .fn()
          .mockResolvedValueOnce(makeStream(raw1))
          .mockResolvedValueOnce(makeStream(raw2)),
      },
    });

    const cam = new CameraChannel();
    cam.setDesiredWithoutCapture(false);
    await cam.setBackground("image", "/images/backgrounds/office.svg");
    const room = makeFakeRoom();
    await cam.attachRoom(room);
    await cam.setEnabled(true);

    expect(cam.getSnapshot().isMirrored).toBe(true);
    expect(shouldMirrorCameraTrack(cam.getSnapshot().localTrack)).toBe(true);
    expect(processorHarness.created).toHaveLength(1);
    expect(processorHarness.created[0]?.transformer.loadAndSetBackground).toHaveBeenCalledWith(
      "/images/backgrounds/office.svg",
    );

    // Switch to rear camera: must preload image on a fresh processor and disable mirror.
    await cam.selectDevice("rear-cam-id");
    expect(processorHarness.created).toHaveLength(2);
    expect(processorHarness.created[1]?.transformer.loadAndSetBackground).toHaveBeenCalledWith(
      "/images/backgrounds/office.svg",
    );
    expect(cam.getSnapshot().isMirrored).toBe(false);
    expect(shouldMirrorCameraTrack(cam.getSnapshot().localTrack)).toBe(false);
    cam.dispose();
  });

  it("pauses camera immediately and rebuilds effect on GPU webglcontextlost", async () => {
    const raw1 = makeRawVideoTrack("v1");
    const raw2 = makeRawVideoTrack("v2");
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: vi
          .fn()
          .mockResolvedValueOnce(makeStream(raw1))
          .mockResolvedValueOnce(makeStream(raw2)),
      },
    });

    const cam = new CameraChannel();
    const room = makeFakeRoom();
    await cam.attachRoom(room);
    await cam.setBackground("blur", null);

    const proc1 = processorHarness.created[0];
    proc1?.canvas.dispatchEvent(new Event("webglcontextlost"));

    await vi.waitFor(() => expect(processorHarness.created).toHaveLength(2));
    expect(cam.getSnapshot().isOn).toBe(true);
    expect(cam.getSnapshot().localTrack?.getProcessor()).toBe(processorHarness.created[1]);
    cam.dispose();
  });

  it("rolls back cleanly and clears bgError when switching effect while camera is off", async () => {
    const cam = new CameraChannel();
    cam.setDesiredWithoutCapture(false);
    await cam.setBackground("image", null);
    expect(cam.getSnapshot().bgError).toContain("Choose an image");

    await cam.setBackground("none", null);
    expect(cam.getSnapshot().bgError).toBeNull();
    expect(cam.getSnapshot().bgMode).toBe("none");
    cam.dispose();
  });
});
