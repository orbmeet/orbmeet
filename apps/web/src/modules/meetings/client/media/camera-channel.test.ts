// @vitest-environment jsdom
import { deferred } from "@/test/deferred";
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

function makeFakeRoom(beforePublish?: () => Promise<void>) {
  const room = Object.assign(new EventEmitter(), {
    localParticipant: {
      publications: new Map<Track.Source, { track: LocalVideoTrack }>(),
      getTrackPublication(source: Track.Source) {
        return this.publications.get(source);
      },
      publishTrack: vi.fn(async (track: LocalVideoTrack) => {
        await beforePublish?.();
        room.localParticipant.publications.set(Track.Source.Camera, { track });
        return { track };
      }),
      unpublishTrack: vi.fn(async () => {
        room.localParticipant.publications.delete(Track.Source.Camera);
      }),
    },
  });
  return room as unknown as Room &
    EventEmitter & {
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
    vi.spyOn(LocalVideoTrack.prototype, "getProcessor").mockImplementation(function (this: LocalVideoTrack) {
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
        getUserMedia: vi.fn().mockResolvedValueOnce(makeStream(raw1)).mockResolvedValueOnce(makeStream(raw2)),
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
        getUserMedia: vi.fn().mockResolvedValueOnce(makeStream(raw1)).mockResolvedValueOnce(makeStream(raw2)),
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
        getUserMedia: vi.fn().mockResolvedValueOnce(makeStream(raw1)).mockResolvedValueOnce(makeStream(raw2)),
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

  function setup(beforePublish?: () => Promise<void>) {
    const first = makeRawVideoTrack("first"),
      second = makeRawVideoTrack("second");
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: vi.fn().mockResolvedValueOnce(makeStream(first)).mockResolvedValueOnce(makeStream(second)),
      },
    });
    const onFailure = vi.fn();
    return { cam: new CameraChannel({ onFailure }), room: makeFakeRoom(beforePublish), first, second, onFailure };
  }
  it("releases prejoin camera if joining fails to publish it", async () => {
    const { cam, room, first } = setup();
    try {
      await cam.setEnabled(true);
      room.localParticipant.publishTrack.mockRejectedValueOnce(new Error("publish"));
      await cam.attachRoom(room);
      expect(cam.getSnapshot().isOn).toBe(false);
      expect(first.readyState).toBe("ended");
    } finally {
      cam.dispose();
    }
  });
  it("releases replacement when replaceTrack rejects", async () => {
    const { cam, room, second, onFailure } = setup();
    try {
      await cam.attachRoom(room);
      vi.spyOn(cam.getSnapshot().localTrack!, "replaceTrack").mockRejectedValueOnce(new Error("replace"));
      await cam.selectDevice("rear-camera");
      expect(onFailure).toHaveBeenCalled();
      cam.dispose();
      expect(second.readyState).toBe("ended");
    } finally {
      cam.dispose();
    }
  });
  it("keeps the original camera published if a processed switch reports restored", async () => {
    const { cam, room, onFailure } = setup();
    try {
      await cam.attachRoom(room);
      await cam.setBackground("blur", null);
      const old = cam.getSnapshot().localTrack;
      room.localParticipant.publishTrack.mockRejectedValueOnce(new Error("publish"));
      await cam.selectDevice("rear-camera");
      expect(onFailure).toHaveBeenCalledWith("switch", expect.any(Error), { restored: true });
      expect(room.localParticipant.getTrackPublication(Track.Source.Camera)?.track === old).toBe(true);
    } finally {
      cam.dispose();
    }
  });
  it("does not bring camera back after disconnect while publish is pending", async () => {
    const pending = deferred<void>();
    const started = deferred<void>();
    const { cam, room, first } = setup(() => {
      started.resolve();
      return pending.promise;
    });
    try {
      const op = cam.attachRoom(room);
      await started.promise;
      cam.stopHardwareNow();
      expect(first.readyState).toBe("ended");
      cam.detachRoom(room);
      pending.resolve();
      await op;
      expect(room.localParticipant.publications.size).toBe(0);
      expect(first.readyState).toBe("ended");
    } finally {
      cam.dispose();
    }
  });

  it("turns off immediately during a device switch even when the user then changes blur", async () => {
    const { cam, room, first, second } = setup();
    await cam.attachRoom(room);
    const gate = deferred<MediaStream>();
    const started = deferred<void>();
    vi.mocked(navigator.mediaDevices.getUserMedia)
      .mockReset()
      .mockImplementation(() => {
        started.resolve();
        return gate.promise;
      });
    const switching = cam.selectDevice("rear-camera");
    await started.promise;
    const off = cam.toggle();
    expect(first.readyState).toBe("ended");
    await cam.setBackground("blur", null);
    gate.resolve(makeStream(second));
    await Promise.all([switching, off]);
    expect(cam.getSnapshot().isOn).toBe(false);
    expect(second.readyState).toBe("ended");
    expect(room.localParticipant.publications.size).toBe(0);
    cam.dispose();
  });

  it("can reopen before the cancelled device prompt resolves", async () => {
    const { cam, room, second } = setup();
    const prompt = deferred<MediaStream>();
    const started = deferred<void>();
    const current = makeRawVideoTrack("current");
    try {
      await cam.attachRoom(room);
      vi.mocked(navigator.mediaDevices.getUserMedia)
        .mockReset()
        .mockImplementationOnce(() => {
          started.resolve();
          return prompt.promise;
        })
        .mockResolvedValueOnce(makeStream(current));
      const switching = cam.selectDevice("rear-camera");
      await started.promise;
      await cam.setEnabled(false);
      await cam.setEnabled(true);
      await switching;
      expect(current.readyState).toBe("live");
      prompt.resolve(makeStream(second));
      await prompt.promise;
      expect(second.readyState).toBe("ended");
      expect(cam.getSnapshot().isOn).toBe(true);
    } finally {
      cam.dispose();
    }
  });

  it("closes both cameras if the replacement and rollback publications fail", async () => {
    const { cam, room, first, second, onFailure } = setup();
    await cam.attachRoom(room);
    await cam.setBackground("blur", null);
    room.localParticipant.publishTrack.mockRejectedValue(new Error("offline"));
    await cam.selectDevice("rear-camera");
    expect(onFailure).toHaveBeenCalledWith("switch", expect.any(Error), { restored: false });
    expect(cam.getSnapshot().isOn).toBe(false);
    expect([first.readyState, second.readyState]).toEqual(["ended", "ended"]);
    cam.dispose();
  });

  it("never publishes raw unblurred frames when detachRoom aborts setBackground('blur') before reconnect", async () => {
    const raw1 = makeRawVideoTrack("v1");
    const raw2 = makeRawVideoTrack("v2");
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: vi.fn().mockResolvedValueOnce(makeStream(raw1)).mockResolvedValueOnce(makeStream(raw2)),
      },
    });
    const gate = deferred<void>();
    vi.spyOn(LocalVideoTrack.prototype, "setProcessor").mockImplementationOnce(async () => {
      await gate.promise;
    });

    const cam = new CameraChannel();
    const room1 = makeFakeRoom();
    await cam.attachRoom(room1);
    // Start enabling blur, then detach room mid-setup so the raw track stays unblurred
    const enablingBlur = cam.setBackground("blur", null);
    await vi.waitFor(() => expect(processorHarness.created).toHaveLength(1));
    cam.detachRoom(room1);
    gate.resolve();
    await enablingBlur;

    // Reconnecting to room2 must NOT publish raw1 without blur; it must replace with a blurred track
    const room2 = makeFakeRoom();
    await cam.attachRoom(room2);
    expect(room2.localParticipant.publishTrack).toHaveBeenCalledTimes(1);
    const publishedTrack = room2.localParticipant.publishTrack.mock.calls[0]?.[0] as LocalVideoTrack;
    expect(publishedTrack.getProcessor()).toBeDefined();
    cam.dispose();
  });

  it("preserves desiredEnabled and auto-restores after pre-join camera unplug and replug", async () => {
    const raw1 = makeRawVideoTrack("v1");
    const raw2 = makeRawVideoTrack("v2");
    const notFound = Object.assign(new DOMException("Requested device not found", "NotFoundError"));
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: vi
          .fn()
          .mockResolvedValueOnce(makeStream(raw1))
          .mockRejectedValueOnce(notFound)
          .mockResolvedValueOnce(makeStream(raw2)),
      },
    });

    const cam = new CameraChannel();
    await cam.setEnabled(true);
    expect(cam.getSnapshot().isOn).toBe(true);

    // Hardware unplugged on pre-join -> track ends, immediate reacquire hits NotFoundError
    raw1.readyState = "ended";
    raw1.dispatchEvent(new Event("ended"));
    await vi.waitFor(() => expect(cam.getSnapshot().lostToDevice).toBe(true));
    expect(cam.getSnapshot().desiredEnabled).toBe(true);

    // Hardware plugged back in -> reconcileInventory restores the camera automatically
    cam.reconcileInventory([{ deviceId: "cam-2", kind: "videoinput", label: "USB Cam", groupId: "g2", toJSON: () => ({}) }], false);
    await vi.waitFor(() => expect(cam.getSnapshot().isOn).toBe(true));
    expect(cam.getSnapshot().lostToDevice).toBe(false);
    cam.dispose();
  });
});
