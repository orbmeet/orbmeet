// @vitest-environment jsdom
import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectionState, LocalAudioTrack, LocalVideoTrack, Track, TrackEvent, type Room } from "livekit-client";
import type { BackgroundProcessorWrapper } from "@livekit/track-processors";
import { deferred } from "@/test/deferred";

type DeferredVoid = ReturnType<typeof deferred<void>>;

interface FakeProcessor {
  id: number;
  mode: string;
  imagePath: string | null;
  canvas: EventTarget;
  processedTrack: MediaStreamTrack;
  destroyed: boolean;
  init: ReturnType<typeof vi.fn<() => Promise<void>>>;
  restart: ReturnType<typeof vi.fn<() => Promise<void>>>;
  destroy: ReturnType<typeof vi.fn<() => Promise<void>>>;
  switchTo: ReturnType<typeof vi.fn<(opts: { mode: string; imagePath?: string; blurRadius?: number }) => Promise<void>>>;
}

const processorControl = {
  nextId: 1,
  created: [] as FakeProcessor[],
  createGate: null as (() => Promise<void>) | null,
  switchGate: null as (() => Promise<void>) | null,
  failNextCreate: false,
  reset() {
    this.nextId = 1;
    this.created = [];
    this.createGate = null;
    this.switchGate = null;
    this.failNextCreate = false;
  },
};

function makeTrack(kind: "audio" | "video", id: string, registry?: Array<MediaStreamTrack & { readyState: MediaStreamTrackState; stop: ReturnType<typeof vi.fn> }>) {
  const track = Object.assign(new EventTarget(), {
    kind,
    id,
    readyState: "live",
    enabled: true,
    muted: false,
    contentHint: "",
    getConstraints: () => ({ deviceId: id }),
    getSettings: () => ({ deviceId: id, facingMode: "user" }),
    applyConstraints: vi.fn(async () => undefined),
    stop: vi.fn(function (this: { readyState: MediaStreamTrackState }) {
      this.readyState = "ended";
    }),
  }) as unknown as MediaStreamTrack & { readyState: MediaStreamTrackState; stop: ReturnType<typeof vi.fn> };
  registry?.push(track);
  return track;
}

vi.mock("./background", async (original) => {
  const actual = await original<typeof import("./background")>();
  return {
    ...actual,
    loadBackgroundPreference: () => ({ mode: "none", imagePath: null }),
    saveBackgroundPreference: () => undefined,
    createBackgroundProcessor: async (effect: { mode: string; imagePath: string | null }) => {
      if (processorControl.createGate) await processorControl.createGate();
      if (processorControl.failNextCreate) {
        processorControl.failNextCreate = false;
        throw new actual.BackgroundProcessorError("mock processor init failed");
      }
      const id = processorControl.nextId++;
      const processedTrack = makeTrack("video", `processed-${id}`);
      const proc: FakeProcessor = {
        id,
        mode: effect.mode,
        imagePath: effect.imagePath,
        canvas: new EventTarget(),
        processedTrack,
        destroyed: false,
        init: vi.fn(async () => undefined),
        restart: vi.fn(async () => undefined),
        destroy: vi.fn(async () => {
          proc.destroyed = true;
          processedTrack.stop();
        }),
        switchTo: vi.fn(async (opts: { mode: string; imagePath?: string }) => {
          if (processorControl.switchGate) await processorControl.switchGate();
          proc.mode = opts.mode === "background-blur" ? "blur" : opts.mode === "virtual-background" ? "image" : "none";
          proc.imagePath = opts.imagePath ?? null;
        }),
      };
      processorControl.created.push(proc);
      return proc as unknown as BackgroundProcessorWrapper;
    },
    switchBackgroundProcessor: async (proc: BackgroundProcessorWrapper, effect: { mode: string; imagePath: string | null }) => {
      const p = proc as unknown as FakeProcessor;
      await p.switchTo(
        effect.mode === "blur"
          ? { mode: "background-blur", blurRadius: 12 }
          : { mode: "virtual-background", imagePath: effect.imagePath ?? undefined },
      );
    },
    destroyBackgroundProcessor: async (proc: BackgroundProcessorWrapper | null | undefined) => {
      if (proc) await (proc as unknown as FakeProcessor).destroy();
    },
    watchProcessorContextLoss: (proc: BackgroundProcessorWrapper, onLost: () => void) => {
      const canvas = (proc as unknown as FakeProcessor).canvas;
      canvas.addEventListener("webglcontextlost", onLost);
      return () => canvas.removeEventListener("webglcontextlost", onLost);
    },
  };
});

import { MeetingMedia } from "./meeting-media";

function makeRoom(options: {
  publishGate?: (track: LocalAudioTrack | LocalVideoTrack, source: Track.Source) => Promise<void>;
  unpublishGate?: (track: LocalAudioTrack | LocalVideoTrack) => Promise<void>;
  onPublish?: (track: LocalAudioTrack | LocalVideoTrack, source: Track.Source) => void;
} = {}) {
  const publications = new Map<Track.Source, { track: LocalAudioTrack | LocalVideoTrack }>();
  const room = Object.assign(new EventEmitter(), {
    state: ConnectionState.Connected,
    disconnect: vi.fn(async () => undefined),
    switchActiveDevice: vi.fn(async () => true),
    localParticipant: {
      publications,
      getTrackPublication(source: Track.Source) {
        return publications.get(source);
      },
      publishTrack: vi.fn(async (track: LocalAudioTrack | LocalVideoTrack, opts: { source: Track.Source }) => {
        options.onPublish?.(track, opts.source);
        if (options.publishGate) await options.publishGate(track, opts.source);
        publications.set(opts.source, { track });
        return { track };
      }),
      unpublishTrack: vi.fn(async (track: LocalAudioTrack | LocalVideoTrack, stopOnUnpublish = true) => {
        if (options.unpublishGate) await options.unpublishGate(track);
        for (const [src, pub] of publications.entries()) {
          if (pub.track === track) publications.delete(src);
        }
        if (stopOnUnpublish) track.stop();
      }),
    },
  });
  return room as unknown as Room & {
    localParticipant: {
      publications: Map<Track.Source, { track: LocalAudioTrack | LocalVideoTrack }>;
      publishTrack: ReturnType<typeof vi.fn>;
      unpublishTrack: ReturnType<typeof vi.fn>;
    };
  };
}

function unwrapDeviceId(constraint: unknown): string {
  if (typeof constraint === "string") return constraint;
  if (constraint && typeof constraint === "object") {
    const c = constraint as { exact?: string; ideal?: string };
    if (typeof c.exact === "string") return c.exact;
    if (typeof c.ideal === "string") return c.ideal;
  }
  return "default";
}

function setupBrowserEnv() {
  Object.defineProperty(window, "isSecureContext", { configurable: true, value: true });
  vi.stubGlobal(
    "MediaStream",
    class FakeMediaStream {
      readonly tracks: MediaStreamTrack[];
      constructor(tracks: MediaStreamTrack[] = []) {
        this.tracks = [...tracks];
      }
      getTracks() { return [...this.tracks]; }
      getAudioTracks() { return this.tracks.filter((t) => t.kind === "audio"); }
      getVideoTracks() { return this.tracks.filter((t) => t.kind === "video"); }
      addTrack(t: MediaStreamTrack) { if (!this.tracks.includes(t)) this.tracks.push(t); }
      removeTrack(t: MediaStreamTrack) {
        const i = this.tracks.indexOf(t);
        if (i >= 0) this.tracks.splice(i, 1);
      }
    },
  );
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
}

describe("MeetingMedia concurrency regressions (r1–r3)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    processorControl.reset();
    setupBrowserEnv();
  });

  it("r1#1 & r2#1: switch -> mute -> switch keeps mic muted (no privacy leak)", async () => {
    const firstSwitch = deferred<void>();
    let audioCall = 0;
    const createdTracks: Array<ReturnType<typeof makeTrack>> = [];
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: vi.fn(async (c: MediaStreamConstraints) => {
          if (c.audio) {
            audioCall += 1;
            const id = unwrapDeviceId(typeof c.audio === "object" ? c.audio.deviceId : undefined);
            if (audioCall === 2) await firstSwitch.promise;
            const t = makeTrack("audio", id, createdTracks);
            return new MediaStream([t]);
          }
          return new MediaStream([makeTrack("video", "cam-1", createdTracks)]);
        }),
        enumerateDevices: vi.fn(async () => [
          { deviceId: "mic-1", kind: "audioinput", label: "Mic 1", groupId: "g1" },
          { deviceId: "mic-2", kind: "audioinput", label: "Mic 2", groupId: "g2" },
          { deviceId: "mic-3", kind: "audioinput", label: "Mic 3", groupId: "g3" },
        ]),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    });

    const media = new MeetingMedia();
    const room = makeRoom();
    media.attachRoom(room);
    await vi.waitFor(() => expect(room.localParticipant.publications.get(Track.Source.Microphone)).toBeDefined());

    // Switch mic-2 (blocks), then mute, then switch mic-3 before first switch settles.
    const p1 = media.selectAudioDevice("mic-2");
    const p2 = media.setMicEnabled(false);
    const p3 = media.selectAudioDevice("mic-3");
    firstSwitch.resolve();
    await Promise.all([p1, p2, p3]);

    const pub = room.localParticipant.publications.get(Track.Source.Microphone)?.track as LocalAudioTrack;
    expect(media.getSnapshot().isMicOn).toBe(false);
    expect(pub.isMuted).toBe(true);
    expect(pub.mediaStreamTrack.enabled).toBe(false);

    // Unmuting later acquires mic-3 cleanly and enables audio.
    await media.setMicEnabled(true);
    expect(media.getSnapshot().isMicOn).toBe(true);
    expect(pub.isMuted).toBe(false);
    expect(pub.mediaStreamTrack.enabled).toBe(true);
    expect(pub.mediaStreamTrack.getSettings().deviceId).toBe("mic-3");
    media.dispose();
  });

  it("r1#1 & r3#5: mute then immediate unmute keeps raw track enabled (no silent unmuted mic)", async () => {
    const createdTracks: Array<ReturnType<typeof makeTrack>> = [];
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: vi.fn(async (c: MediaStreamConstraints) =>
          new MediaStream([makeTrack(c.audio ? "audio" : "video", c.audio ? "mic-1" : "cam-1", createdTracks)]),
        ),
        enumerateDevices: vi.fn(async () => [
          { deviceId: "mic-1", kind: "audioinput", label: "Mic 1", groupId: "g1" },
          { deviceId: "mic-2", kind: "audioinput", label: "Mic 2", groupId: "g2" },
          { deviceId: "cam-1", kind: "videoinput", label: "Cam 1", groupId: "g3" },
          { deviceId: "cam-2", kind: "videoinput", label: "Cam 2", groupId: "g4" },
        ]),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    });

    const media = new MeetingMedia();
    const room = makeRoom();
    media.attachRoom(room);
    await vi.waitFor(() => expect(room.localParticipant.publications.get(Track.Source.Microphone)).toBeDefined());

    const pMute = media.setMicEnabled(false);
    const pUnmute = media.setMicEnabled(true);
    await Promise.all([pMute, pUnmute]);

    const pub = room.localParticipant.publications.get(Track.Source.Microphone)?.track as LocalAudioTrack;
    expect(media.getSnapshot().isMicOn).toBe(true);
    expect(pub.isMuted).toBe(false);
    expect(pub.mediaStreamTrack.enabled).toBe(true);
    media.dispose();
  });

  it("r2#3 & r3#2: muting mic or disabling camera while publishTrack is pending silences/stops capture immediately", async () => {
    const micPubGate = deferred<void>();
    const camPubGate = deferred<void>();
    let capturedMic: ReturnType<typeof makeTrack> | null = null;
    let capturedCam: ReturnType<typeof makeTrack> | null = null;

    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: vi.fn(async (c: MediaStreamConstraints) => {
          if (c.audio) {
            capturedMic = makeTrack("audio", "mic-1");
            return new MediaStream([capturedMic]);
          }
          capturedCam = makeTrack("video", "cam-1");
          return new MediaStream([capturedCam]);
        }),
        enumerateDevices: vi.fn(async () => [
          { deviceId: "mic-1", kind: "audioinput", label: "Mic 1", groupId: "g1" },
          { deviceId: "mic-2", kind: "audioinput", label: "Mic 2", groupId: "g2" },
          { deviceId: "cam-1", kind: "videoinput", label: "Cam 1", groupId: "g3" },
          { deviceId: "cam-2", kind: "videoinput", label: "Cam 2", groupId: "g4" },
        ]),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    });

    const room = makeRoom({
      publishGate: async (_track, source) => {
        if (source === Track.Source.Microphone) await micPubGate.promise;
        else await camPubGate.promise;
      },
    });

    const media = new MeetingMedia();
    media.attachRoom(room);
    await vi.waitFor(() => expect(capturedMic && capturedCam).toBeTruthy());
    // Wait a tick for publishTrack to be entered
    await vi.waitFor(() => expect(room.localParticipant.publishTrack).toHaveBeenCalledTimes(2));

    const pMicOff = media.setMicEnabled(false);
    const pCamOff = media.setCameraEnabled(false);

    // BEFORE publishTrack resolves: mic is already silenced and camera is already stopped!
    expect(capturedMic!.enabled).toBe(false);
    expect(capturedCam!.readyState).toBe("ended");

    micPubGate.resolve();
    camPubGate.resolve();
    await Promise.all([pMicOff, pCamOff]);

    expect(room.localParticipant.publications.size).toBe(0);
    expect(capturedMic!.readyState).toBe("ended");
    expect(capturedCam!.readyState).toBe("ended");
    media.dispose();
  });

  it("r1#3, r2#2 & r3#1: selecting blur while camera getUserMedia is pending never publishes an unprocessed camera", async () => {
    const gumGate = deferred<void>();
    const publishedProcessorAtPublish: Array<unknown> = [];

    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: vi.fn(async (c: MediaStreamConstraints) => {
          if (c.video) {
            await gumGate.promise;
            return new MediaStream([makeTrack("video", "cam-1")]);
          }
          return new MediaStream([makeTrack("audio", "mic-1")]);
        }),
        enumerateDevices: vi.fn(async () => [
          { deviceId: "mic-1", kind: "audioinput", label: "Mic 1", groupId: "g1" },
          { deviceId: "mic-2", kind: "audioinput", label: "Mic 2", groupId: "g2" },
          { deviceId: "cam-1", kind: "videoinput", label: "Cam 1", groupId: "g3" },
          { deviceId: "cam-2", kind: "videoinput", label: "Cam 2", groupId: "g4" },
        ]),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    });

    const room = makeRoom({
      onPublish: (track, source) => {
        if (source === Track.Source.Camera) {
          publishedProcessorAtPublish.push(track.getProcessor());
        }
      },
    });

    const media = new MeetingMedia();
    media.attachRoom(room);
    // Select blur BEFORE getUserMedia resolves!
    const pBg = media.setBackground("blur", null);
    gumGate.resolve();
    await pBg;

    await vi.waitFor(() => expect(room.localParticipant.publications.get(Track.Source.Camera)).toBeDefined());
    expect(publishedProcessorAtPublish).toHaveLength(1);
    expect(publishedProcessorAtPublish[0]).toBeTruthy();
    expect(media.getSnapshot().bgMode).toBe("blur");
    expect(media.getSnapshot().localVideoTrack?.getProcessor()).toBeTruthy();
    media.dispose();
  });

  it("r1#4, r2#4 & r3#6: switching mic or camera while opening starts the replacement device instead of leaving it off", async () => {
    const firstMicGate = deferred<void>();
    const firstCamGate = deferred<void>();
    let micCalls = 0;
    let camCalls = 0;

    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: vi.fn(async (c: MediaStreamConstraints) => {
          if (c.audio) {
            micCalls += 1;
            const id = unwrapDeviceId(typeof c.audio === "object" ? c.audio.deviceId : undefined);
            if (micCalls === 1) await firstMicGate.promise;
            return new MediaStream([makeTrack("audio", id)]);
          }
          camCalls += 1;
          const id = unwrapDeviceId(typeof c.video === "object" ? c.video.deviceId : undefined);
          if (camCalls === 1) await firstCamGate.promise;
          return new MediaStream([makeTrack("video", id)]);
        }),
        enumerateDevices: vi.fn(async () => [
          { deviceId: "mic-1", kind: "audioinput", label: "Mic 1", groupId: "g1" },
          { deviceId: "mic-2", kind: "audioinput", label: "Mic 2", groupId: "g2" },
          { deviceId: "cam-1", kind: "videoinput", label: "Cam 1", groupId: "g3" },
          { deviceId: "cam-2", kind: "videoinput", label: "Cam 2", groupId: "g4" },
        ]),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    });

    const media = new MeetingMedia();
    const room = makeRoom();
    media.attachRoom(room);

    // Switch both devices while initial opens are still blocked in getUserMedia.
    const pMic = media.selectAudioDevice("mic-2");
    const pCam = media.selectVideoDevice("cam-2");
    firstMicGate.resolve();
    firstCamGate.resolve();
    await Promise.all([pMic, pCam]);

    const micPub = room.localParticipant.publications.get(Track.Source.Microphone)?.track as LocalAudioTrack;
    const camPub = room.localParticipant.publications.get(Track.Source.Camera)?.track as LocalVideoTrack;
    expect(media.getSnapshot().isMicOn).toBe(true);
    expect(media.getSnapshot().isCameraOn).toBe(true);
    expect(micPub.mediaStreamTrack.getSettings().deviceId).toBe("mic-2");
    expect(camPub.mediaStreamTrack.getSettings().deviceId).toBe("cam-2");
    media.dispose();
  });

  it("r1#2: WebGL context loss in a live room pauses upstream and recovers blur fail-closed without exposing raw frames", async () => {
    const publishedProcessors: Array<unknown> = [];
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: vi.fn(async (c: MediaStreamConstraints) =>
          new MediaStream([makeTrack(c.audio ? "audio" : "video", c.audio ? "mic-1" : "cam-1")]),
        ),
        enumerateDevices: vi.fn(async () => [
          { deviceId: "mic-1", kind: "audioinput", label: "Mic 1", groupId: "g1" },
          { deviceId: "mic-2", kind: "audioinput", label: "Mic 2", groupId: "g2" },
          { deviceId: "cam-1", kind: "videoinput", label: "Cam 1", groupId: "g3" },
          { deviceId: "cam-2", kind: "videoinput", label: "Cam 2", groupId: "g4" },
        ]),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    });

    const media = new MeetingMedia();
    await media.setBackground("blur", null);
    const room = makeRoom({
      onPublish: (track, source) => {
        if (source === Track.Source.Camera) publishedProcessors.push(track.getProcessor());
      },
    });
    media.attachRoom(room);
    await vi.waitFor(() => expect(room.localParticipant.publications.get(Track.Source.Camera)).toBeDefined());

    const firstCamTrack = media.getSnapshot().localVideoTrack!;
    const pauseSpy = vi.spyOn(firstCamTrack, "pauseUpstream");
    const firstProc = processorControl.created[0];

    // Trigger WebGL context loss on processor canvas!
    firstProc.canvas.dispatchEvent(new Event("webglcontextlost"));

    await vi.waitFor(() => expect(processorControl.created.length).toBe(2));
    await vi.waitFor(() => expect(media.getSnapshot().localVideoTrack?.getProcessor()).toBe(processorControl.created[1]));

    expect(media.getSnapshot().isCameraOn).toBe(true);
    expect(media.getSnapshot().bgMode).toBe("blur");
    expect(pauseSpy).toHaveBeenCalledTimes(1);
    expect(firstProc.destroyed).toBe(true);
    expect(publishedProcessors).toEqual([processorControl.created[0], processorControl.created[1]]);
    media.dispose();
  });

  it("r2#5: external SDK camera mute cleanly unpublishes and stops the camera track", async () => {
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: vi.fn(async (c: MediaStreamConstraints) =>
          new MediaStream([makeTrack(c.audio ? "audio" : "video", c.audio ? "mic-1" : "cam-1")]),
        ),
        enumerateDevices: vi.fn(async () => [
          { deviceId: "mic-1", kind: "audioinput", label: "Mic 1", groupId: "g1" },
          { deviceId: "mic-2", kind: "audioinput", label: "Mic 2", groupId: "g2" },
          { deviceId: "cam-1", kind: "videoinput", label: "Cam 1", groupId: "g3" },
          { deviceId: "cam-2", kind: "videoinput", label: "Cam 2", groupId: "g4" },
        ]),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    });

    const media = new MeetingMedia();
    const room = makeRoom();
    media.attachRoom(room);
    await vi.waitFor(() => expect(room.localParticipant.publications.get(Track.Source.Camera)).toBeDefined());

    const camTrack = room.localParticipant.publications.get(Track.Source.Camera)!.track as LocalVideoTrack;
    camTrack.emit(TrackEvent.Muted, camTrack);

    await vi.waitFor(() => expect(room.localParticipant.publications.get(Track.Source.Camera)).toBeUndefined());
    expect(media.getSnapshot().isCameraOn).toBe(false);
    expect(room.localParticipant.unpublishTrack).toHaveBeenCalledWith(camTrack, true);
    media.dispose();
  });

  it("serializes camera disable unpublish before a subsequent enable publish", async () => {
    const unpubGate = deferred<void>();
    const order: string[] = [];
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: vi.fn(async (c: MediaStreamConstraints) =>
          new MediaStream([makeTrack(c.audio ? "audio" : "video", c.audio ? "mic-1" : "cam-1")]),
        ),
        enumerateDevices: vi.fn(async () => [
          { deviceId: "mic-1", kind: "audioinput", label: "Mic 1", groupId: "g1" },
          { deviceId: "mic-2", kind: "audioinput", label: "Mic 2", groupId: "g2" },
          { deviceId: "cam-1", kind: "videoinput", label: "Cam 1", groupId: "g3" },
          { deviceId: "cam-2", kind: "videoinput", label: "Cam 2", groupId: "g4" },
        ]),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    });

    const room = makeRoom({
      onPublish: (_track, source) => {
        if (source === Track.Source.Camera) order.push("publish");
      },
      unpublishGate: async () => {
        order.push("unpublish-start");
        await unpubGate.promise;
        order.push("unpublish-end");
      },
    });

    const media = new MeetingMedia();
    media.attachRoom(room);
    await vi.waitFor(() => expect(order).toEqual(["publish"]));

    const pOff = media.setCameraEnabled(false);
    const pOn = media.setCameraEnabled(true);
    await vi.waitFor(() => expect(order).toEqual(["publish", "unpublish-start"]));
    unpubGate.resolve();
    await Promise.all([pOff, pOn]);

    expect(order).toEqual(["publish", "unpublish-start", "unpublish-end", "publish"]);
    media.dispose();
  });
});

// ── Seeded Randomized Async-Interleaving Invariant Suite ───────────────────

function makeRng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    int: (n: number) => Math.floor(next() * n),
    pick: <T,>(arr: readonly T[]): T => arr[Math.floor(next() * arr.length)],
  };
}

function collectMediaViolations(
  seed: number,
  media: MeetingMedia,
  room: ReturnType<typeof makeRoom>,
  createdTracks: ReadonlyArray<ReturnType<typeof makeTrack>>,
): string[] {
  const violations: string[] = [];
  const snap = media.getSnapshot();
  if (snap.bgError !== null) violations.push(`seed ${seed}: unexpected bgError ${snap.bgError}`);
  const micPub = room.localParticipant.publications.get(Track.Source.Microphone)?.track as LocalAudioTrack | undefined;
  const camPub = room.localParticipant.publications.get(Track.Source.Camera)?.track as LocalVideoTrack | undefined;

  if (snap.isMicOn) {
    if (!micPub) violations.push(`seed ${seed}: micOn requires published mic`);
    else {
      if (micPub.isMuted) violations.push(`seed ${seed}: micOn requires !isMuted`);
      if (!micPub.mediaStreamTrack.enabled) violations.push(`seed ${seed}: micOn requires raw.enabled`);
      if (micPub.mediaStreamTrack.readyState !== "live") violations.push(`seed ${seed}: micOn requires live raw`);
    }
  } else if (micPub) {
    if (!micPub.isMuted) violations.push(`seed ${seed}: !micOn requires isMuted`);
    if (micPub.mediaStreamTrack.enabled) violations.push(`seed ${seed}: !micOn requires !raw.enabled`);
  }

  if (snap.isCameraOn) {
    if (!camPub) violations.push(`seed ${seed}: cameraOn requires published cam`);
    else {
      if (camPub.mediaStreamTrack.readyState !== "live") violations.push(`seed ${seed}: cameraOn requires live cam`);
      if (snap.bgMode !== "none" && !camPub.getProcessor()) violations.push(`seed ${seed}: active bg requires processor`);
      if (snap.bgMode === "none" && camPub.getProcessor()) violations.push(`seed ${seed}: bg=none requires no processor`);
    }
  } else {
    if (camPub) violations.push(`seed ${seed}: !cameraOn requires no published cam`);
    if (snap.localVideoTrack !== null) violations.push(`seed ${seed}: !cameraOn requires null localVideoTrack`);
  }

  const activeRawTracks = new Set<MediaStreamTrack>();
  if (micPub) activeRawTracks.add(micPub.mediaStreamTrack);
  if (camPub) {
    activeRawTracks.add(camPub.mediaStreamTrack);
    const rawSource = (camPub as unknown as { _mediaStreamTrack?: MediaStreamTrack })._mediaStreamTrack;
    if (rawSource) activeRawTracks.add(rawSource);
  }
  for (const t of createdTracks) {
    if (!activeRawTracks.has(t) && t.readyState !== "ended") {
      violations.push(`seed ${seed}: leaked live track ${t.kind}:${t.id}`);
    }
  }
  return violations;
}

describe("MeetingMedia randomized async-interleaving invariants", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    processorControl.reset();
    setupBrowserEnv();
  });

  it("preserves privacy, publication, and zero-leak invariants across 60 seeded async schedules", async () => {
    const MICS = [undefined, "mic-a", "mic-b"] as const;
    const CAMS = [undefined, "cam-a", "cam-b"] as const;
    const BGS: ReadonlyArray<["none" | "blur" | "image", string | null]> = [
      ["none", null],
      ["blur", null],
      ["image", "/images/backgrounds/office.svg"],
    ];

    for (let seed = 1; seed <= 60; seed++) {
      processorControl.reset();
      const rng = makeRng(seed);
      const pendingGates: Array<DeferredVoid> = [];
      const createdTracks: Array<ReturnType<typeof makeTrack>> = [];
      const gate = () => {
        const d = deferred<void>();
        pendingGates.push(d);
        return d.promise;
      };
      const flushOne = async () => {
        if (pendingGates.length === 0) return;
        const idx = rng.int(pendingGates.length);
        const [d] = pendingGates.splice(idx, 1);
        d.resolve();
        await Promise.resolve();
        await Promise.resolve();
      };

      processorControl.createGate = () => (rng.int(2) === 0 ? gate() : Promise.resolve());
      processorControl.switchGate = () => (rng.int(2) === 0 ? gate() : Promise.resolve());

      Object.defineProperty(navigator, "mediaDevices", {
        configurable: true,
        value: {
          getUserMedia: vi.fn(async (c: MediaStreamConstraints) => {
            if (rng.int(2) === 0) await gate();
            const tracks: MediaStreamTrack[] = [];
            if (c.audio) {
              const id = unwrapDeviceId(typeof c.audio === "object" ? c.audio.deviceId : undefined);
              tracks.push(makeTrack("audio", id, createdTracks));
            }
            if (c.video) {
              const id = unwrapDeviceId(typeof c.video === "object" ? c.video.deviceId : undefined);
              tracks.push(makeTrack("video", id, createdTracks));
            }
            return new MediaStream(tracks);
          }),
          enumerateDevices: vi.fn(async () => [
            { deviceId: "mic-a", kind: "audioinput", label: "Mic A", groupId: "ga" },
            { deviceId: "mic-b", kind: "audioinput", label: "Mic B", groupId: "gb" },
            { deviceId: "cam-a", kind: "videoinput", label: "Cam A", groupId: "gc" },
            { deviceId: "cam-b", kind: "videoinput", label: "Cam B", groupId: "gd" },
          ]),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        },
      });

      const media = new MeetingMedia();
      let room: ReturnType<typeof makeRoom> | null = makeRoom({
        publishGate: async () => {
          if (rng.int(2) === 0) await gate();
        },
        unpublishGate: async () => {
          if (rng.int(3) === 0) await gate();
        },
      });
      media.attachRoom(room);

      const ops: Array<Promise<void>> = [];
      for (let step = 0; step < 20; step++) {
        const action = rng.int(8);
        if (action === 0) ops.push(media.setMicEnabled(rng.int(2) === 0));
        else if (action === 1) ops.push(media.selectAudioDevice(rng.pick(MICS)));
        else if (action === 2) ops.push(media.setCameraEnabled(rng.int(2) === 0));
        else if (action === 3) ops.push(media.selectVideoDevice(rng.pick(CAMS)));
        else if (action === 4) {
          const [mode, path] = rng.pick(BGS);
          ops.push(media.setBackground(mode, path));
        } else if (action === 5) {
          const lastProc = processorControl.created.at(-1);
          if (lastProc && !lastProc.destroyed) lastProc.canvas.dispatchEvent(new Event("webglcontextlost"));
        } else if (action === 6 && room) {
          const camPub = room.localParticipant.publications.get(Track.Source.Camera)?.track;
          if (camPub && rng.int(4) === 0) camPub.emit(TrackEvent.Muted, camPub);
        } else {
          await flushOne();
        }
        if (rng.int(2) === 0) await flushOne();
      }

      // Drain all remaining deferred gates until all scheduled ops settle.
      let settled = false;
      const allDone = Promise.all(ops).then(() => { settled = true; });
      while (!settled || pendingGates.length > 0) {
        while (pendingGates.length > 0) {
          pendingGates.shift()!.resolve();
        }
        await Promise.resolve();
        await new Promise((r) => setTimeout(r, 0));
      }
      await allDone;

      expect(collectMediaViolations(seed, media, room, createdTracks)).toEqual([]);

      media.dispose();
      room = null;
    }
  });
});
