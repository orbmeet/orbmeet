// @vitest-environment jsdom
import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectionState, Track, type Room } from "livekit-client";
import { deferred } from "@/test/deferred";
import { MeetingMedia, shouldMirrorCameraTrack } from "./meeting-media";
import { DeviceInventory } from "./devices";

function makeTrack(kind: "audio" | "video", id: string) {
  const track = Object.assign(new EventTarget(), {
    kind,
    id,
    readyState: "live",
    enabled: true,
    muted: false,
    contentHint: "",
    getConstraints: () => ({}),
    getSettings: () => ({ deviceId: id, facingMode: "user" }),
    stop: vi.fn(function (this: { readyState: string }) {
      this.readyState = "ended";
    }),
  });
  return track as unknown as MediaStreamTrack & {
    readyState: MediaStreamTrackState;
    stop: ReturnType<typeof vi.fn>;
  };
}

function makeRoom() {
  const room = Object.assign(new EventEmitter(), {
    state: ConnectionState.Connected,
    disconnect: vi.fn(async () => undefined),
    switchActiveDevice: vi.fn(async () => true),
    localParticipant: {
      publications: new Map<Track.Source, { track: unknown }>(),
      getTrackPublication(source: Track.Source) {
        return this.publications.get(source);
      },
      publishTrack: vi.fn(async (track: unknown, opts: { source: Track.Source }) => {
        room.localParticipant.publications.set(opts.source, { track });
        return { track };
      }),
      unpublishTrack: vi.fn(async () => undefined),
    },
  });
  return room as unknown as Room & {
    disconnect: ReturnType<typeof vi.fn<() => Promise<void>>>;
    switchActiveDevice: ReturnType<typeof vi.fn>;
    localParticipant: {
      publishTrack: ReturnType<typeof vi.fn>;
      unpublishTrack: ReturnType<typeof vi.fn>;
    };
  };
}

describe("MeetingMedia", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    Object.defineProperty(window, "isSecureContext", { configurable: true, value: true });
    vi.stubGlobal(
      "MediaStream",
      class FakeMediaStream {
        constructor(public readonly tracks: MediaStreamTrack[] = []) {}
        getTracks() {
          return this.tracks;
        }
      },
    );
  });

  it("single-kind mic retry does not tear down camera preview or open an off camera", async () => {
    const getUserMedia = vi.fn(async (constraints: MediaStreamConstraints) => {
      if (constraints.audio && constraints.video) {
        throw new DOMException("no mic", "NotFoundError");
      }
      if (constraints.video) {
        const camTrack1 = makeTrack("video", "cam-1");
        return { getVideoTracks: () => [camTrack1], getAudioTracks: () => [], getTracks: () => [camTrack1] };
      }
      // First separate audio probe fails; retry succeeds!
      if (getUserMedia.mock.calls.filter((c) => c[0]?.audio && !c[0]?.video).length === 1) {
        throw new DOMException("no mic", "NotFoundError");
      }
      const micTrack1 = makeTrack("audio", "mic-1");
      return { getAudioTracks: () => [micTrack1], getVideoTracks: () => [], getTracks: () => [micTrack1] };
    });

    const enumerateDevices = vi.fn(async () => [
      { deviceId: "cam-1", kind: "videoinput", label: "FaceTime HD", groupId: "g1" } as MediaDeviceInfo,
    ]);

    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia,
        enumerateDevices,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    });

    const media = new MeetingMedia();
    media.startPreJoin();
    await vi.waitFor(() => expect(media.getSnapshot().isLoadingDevices).toBe(false));

    expect(media.getSnapshot().cameraStatus).toEqual({ state: "ready" });
    expect(media.getSnapshot().microphoneStatus).toEqual({ state: "unavailable", reason: "not-found" });

    // User turns camera off before retrying mic.
    void media.toggleCamera();
    await vi.waitFor(() => expect(media.getSnapshot().videoEnabled).toBe(false));
    const videoCallsBeforeRetry = getUserMedia.mock.calls.filter((c) => Boolean(c[0]?.video)).length;

    // Retrying mic probes ONLY audio, leaves isLoadingDevices false, and never activates camera.
    media.retryDevices();
    expect(media.getSnapshot().isLoadingDevices).toBe(false);
    await vi.waitFor(() => expect(media.getSnapshot().microphoneStatus).toEqual({ state: "ready" }));

    const videoCallsAfterRetry = getUserMedia.mock.calls.filter((c) => Boolean(c[0]?.video)).length;
    expect(videoCallsAfterRetry).toBe(videoCallsBeforeRetry);
    media.dispose();
  });

  it("keeps independent camera and microphone retries alive together", async () => {
    const mic = deferred<void>();
    const getUserMedia = vi.fn(async (input: MediaStreamConstraints) => {
      if (input.audio && input.video) throw Object.assign(new Error("denied"), { name: "NotAllowedError" });
      if (input.audio) await mic.promise;
      const track = input.audio ? makeTrack("audio", "mic") : makeTrack("video", "cam");
      return {
        getAudioTracks: () => input.audio ? [track] : [],
        getVideoTracks: () => input.video ? [track] : [],
        getTracks: () => [track],
      };
    });
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia, enumerateDevices: async () => [], addEventListener: vi.fn(), removeEventListener: vi.fn() },
    });
    const media = new MeetingMedia();
    try {
      media.startPreJoin();
      await vi.waitFor(() => expect(media.getSnapshot().isLoadingDevices).toBe(false));
      void media.toggleMic();
      void media.toggleCamera();
      await vi.waitFor(() => expect(media.getSnapshot().cameraStatus.state).toBe("ready"));
      mic.resolve();
      await vi.waitFor(() => expect(media.getSnapshot().microphoneStatus.state).toBe("ready"));
      expect(media.getSnapshot().cameraStatus.state).toBe("ready");
    } finally {
      mic.resolve();
      media.dispose();
    }
  });

  it("joins with the working microphone after a failed pre-join switch", async () => {
    const getUserMedia = vi.fn(async (input: MediaStreamConstraints) => {
      const audio = input.audio ? [makeTrack("audio", "mic")] : [];
      const video = input.video ? [makeTrack("video", "cam")] : [];
      return {
        getAudioTracks: () => audio,
        getVideoTracks: () => video,
        getTracks: () => [...audio, ...video],
      };
    });
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia, enumerateDevices: async () => [], addEventListener: vi.fn(), removeEventListener: vi.fn() },
    });
    const media = new MeetingMedia();
    vi.spyOn(media.audioSession, "prepareForJoin").mockImplementation(() => {});
    try {
      media.startPreJoin();
      await vi.waitFor(() => expect(media.getSnapshot().micMediaTrack?.readyState).toBe("live"));
      const originalRaw = media.getSnapshot().micMediaTrack;
      // Failing switch rejects once on the target device, then recovers the previous mic.
      getUserMedia.mockRejectedValueOnce(new DOMException("Device busy", "NotReadableError"));
      await media.selectAudioDevice("busy");
      expect(media.getSnapshot().microphoneStatus.state).toBe("ready");
      expect(media.getSnapshot().micMediaTrack?.readyState).toBe("live");
      expect(originalRaw).toBeTruthy();
      media.prepareForJoin();
      const room = makeRoom();
      media.attachRoom(room);
      await vi.waitFor(() =>
        expect(room.localParticipant.getTrackPublication(Track.Source.Microphone)?.track).toBeDefined(),
      );
    } finally {
      media.dispose();
    }
  });

  it("toggling mic/camera off while joining prevents attachRoom from reopening them", async () => {
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: vi.fn(async (c: MediaStreamConstraints) => {
          // Each browser capture returns new tracks. Preview cannot reuse the stopped probe.
          const camTrack = makeTrack("video", "cam-1");
          const micTrack = makeTrack("audio", "mic-1");
          const tracks = [
            ...(c.video ? [camTrack] : []),
            ...(c.audio ? [micTrack] : []),
          ];
          return {
            getVideoTracks: () => (c.video ? [camTrack] : []),
            getAudioTracks: () => (c.audio ? [micTrack] : []),
            getTracks: () => tracks,
          };
        }),
        enumerateDevices: vi.fn(async () => [
          { deviceId: "cam-1", kind: "videoinput", label: "Cam", groupId: "g1" } as MediaDeviceInfo,
          { deviceId: "mic-1", kind: "audioinput", label: "Mic", groupId: "g2" } as MediaDeviceInfo,
        ]),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    });

    const media = new MeetingMedia();
    media.startPreJoin();
    await vi.waitFor(() => expect(media.getSnapshot().isLoadingDevices).toBe(false));

    // User clicks Join (prepareForJoin), then immediately mutes both mic & camera while joining!
    void media.toggleMic();
    void media.toggleCamera();
    await vi.waitFor(() => {
      expect(media.getSnapshot().audioEnabled).toBe(false);
      expect(media.getSnapshot().videoEnabled).toBe(false);
    });

    const room = makeRoom();
    media.attachRoom(room);
    await new Promise((r) => setTimeout(r, 10));

    expect(room.localParticipant.publishTrack).not.toHaveBeenCalled();
    media.dispose();
  });

  it("a stalled enumerateDevices() never blocks mute or camera-off actions", async () => {
    const micTrack = makeTrack("audio", "mic-1");
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: vi.fn(async ({ audio }: MediaStreamConstraints) => ({
          getAudioTracks: () => audio ? [micTrack] : [],
          getVideoTracks: () => [],
          getTracks: () => audio ? [micTrack] : [],
        })),
        // Never-resolving device scan!
        enumerateDevices: vi.fn(() => new Promise(() => {})),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    });

    const media = new MeetingMedia();
    const room = makeRoom();
    media.attachRoom(room);
    await vi.waitFor(() => expect(room.localParticipant.publishTrack).toHaveBeenCalledTimes(1));

    // Kick off a stalled refresh, then immediately mute.
    void media.refreshDevices();
    await media.setMicEnabled(false);

    expect(media.getSnapshot().isMicOn).toBe(false);
    expect(micTrack.enabled).toBe(false);
    media.dispose();
  });

  it("disconnectAndStopAll stops raw tracks immediately before disconnecting the room", async () => {
    const micTrack = makeTrack("audio", "mic-1");
    const camTrack = makeTrack("video", "cam-1");
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: vi.fn(async (c: MediaStreamConstraints) => ({
          getAudioTracks: () => (c.audio ? [micTrack] : []),
          getVideoTracks: () => (c.video ? [camTrack] : []),
          getTracks: () => [...(c.audio ? [micTrack] : []), ...(c.video ? [camTrack] : [])],
        })),
        enumerateDevices: vi.fn(async () => []),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    });

    const media = new MeetingMedia();
    const room = makeRoom();
    media.attachRoom(room);
    await vi.waitFor(() => expect(room.localParticipant.publishTrack).toHaveBeenCalledTimes(2));

    const order: string[] = [];
    micTrack.stop.mockImplementation(() => {
      order.push("mic-stop");
    });
    camTrack.stop.mockImplementation(() => {
      order.push("cam-stop");
    });
    room.disconnect.mockImplementation(() => {
      order.push("room-disconnect");
      return Promise.resolve();
    });

    await media.disconnectAndStopAll();
    const disconnectIdx = order.indexOf("room-disconnect");
    expect(disconnectIdx).toBeGreaterThan(0);
    expect(order.indexOf("mic-stop")).toBeLessThan(disconnectIdx);
    expect(order.indexOf("cam-stop")).toBeLessThan(disconnectIdx);
    media.dispose();
  });

  it("joining while pre-join probe is still pending aborts the probe and keeps camera/mic off", async () => {
    const camTrack = makeTrack("video", "cam-1");
    const micTrack = makeTrack("audio", "mic-1");
    let resolveProbe!: (stream: unknown) => void;
    const getUserMedia = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveProbe = resolve;
        }),
    );

    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia,
        enumerateDevices: vi.fn(async () => []),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    });

    const media = new MeetingMedia();
    media.startPreJoin();
    expect(media.getSnapshot().cameraStatus.state).toBe("pending");

    // User clicks Join while devices are still checking ("join with audio and video off").
    media.prepareForJoin();
    const room = makeRoom();
    media.attachRoom(room);

    // The stale pre-join probe resolves after the user is already in the room.
    resolveProbe({
      getVideoTracks: () => [camTrack],
      getAudioTracks: () => [micTrack],
      getTracks: () => [camTrack, micTrack],
    });
    await new Promise((r) => setTimeout(r, 20));

    expect(room.localParticipant.publishTrack).not.toHaveBeenCalled();
    expect(media.getSnapshot().isCameraOn).toBe(false);
    expect(media.getSnapshot().isMicOn).toBe(false);
    expect(camTrack.stop).toHaveBeenCalled();
    expect(micTrack.stop).toHaveBeenCalled();
    media.dispose();
  });

  it("releases an active probe immediately even when device enumeration stalls", async () => {
    const track = makeTrack("video", "cam");
    const enumerating = deferred<void>();
    const discovery = deferred<MediaDeviceInfo[]>();
    const enumerateDevices = vi.fn(() => {
      enumerating.resolve();
      return discovery.promise;
    });
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: vi.fn(async () => ({
          getVideoTracks: () => [track], getAudioTracks: () => [], getTracks: () => [track],
        })),
        enumerateDevices, addEventListener: vi.fn(), removeEventListener: vi.fn(),
      },
    });
    const media = new MeetingMedia();
    media.startPreJoin();
    await enumerating.promise;
    media.prepareForJoin();
    expect(track.readyState).toBe("ended");
    discovery.resolve([]);
    media.dispose();
  });

  it("re-probes and restores camera preview on startPreJoin after stopAllHardware (failed join retry)", async () => {
    const getUserMedia = vi.fn(async (constraints?: MediaStreamConstraints) => {
      const tracks: MediaStreamTrack[] = [];
      if (constraints?.video) tracks.push(makeTrack("video", "cam"));
      if (constraints?.audio) tracks.push(makeTrack("audio", "mic"));
      return {
        getVideoTracks: () => tracks.filter((t) => t.kind === "video"),
        getAudioTracks: () => tracks.filter((t) => t.kind === "audio"),
        getTracks: () => tracks,
      };
    });
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia,
        enumerateDevices: vi.fn(async () => [
          { deviceId: "cam-1", kind: "videoinput", label: "Camera", groupId: "g1" },
          { deviceId: "mic-1", kind: "audioinput", label: "Mic", groupId: "g2" },
        ]),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    });

    const media = new MeetingMedia();
    media.startPreJoin();
    await new Promise((r) => setTimeout(r, 20));
    const initialCalls = getUserMedia.mock.calls.length;
    expect(initialCalls).toBeGreaterThan(0);

    // Failed join stops all hardware
    media.stopAllHardware();

    // Retrying returns to pre-join and calls startPreJoin again -> MUST re-probe!
    media.startPreJoin();
    await new Promise((r) => setTimeout(r, 20));
    expect(getUserMedia.mock.calls.length).toBeGreaterThan(initialCalls);
    expect(media.getSnapshot().cameraStatus.state).toBe("ready");
    media.dispose();
  });

  it("stopAllHardware enters suspended mode, detaches devicechange, and prevents hardware restart", async () => {
    const mediaDevices = Object.assign(new EventTarget(), {
      getUserMedia: vi.fn(async (c?: MediaStreamConstraints) => {
        const tracks: MediaStreamTrack[] = [];
        if (c?.video) tracks.push(makeTrack("video", "cam"));
        if (c?.audio) tracks.push(makeTrack("audio", "mic"));
        return {
          getVideoTracks: () => tracks.filter((t) => t.kind === "video"),
          getAudioTracks: () => tracks.filter((t) => t.kind === "audio"),
          getTracks: () => tracks,
        };
      }),
      enumerateDevices: vi.fn(async () => [
        { deviceId: "cam-1", kind: "videoinput", label: "Camera", groupId: "g1" } as MediaDeviceInfo,
        { deviceId: "mic-1", kind: "audioinput", label: "Mic", groupId: "g2" } as MediaDeviceInfo,
      ]),
    });
    const removeSpy = vi.spyOn(mediaDevices, "removeEventListener");
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: mediaDevices });

    const media = new MeetingMedia();
    media.startPreJoin();
    await vi.waitFor(() => expect(media.getSnapshot().isCameraOn).toBe(true));

    media.stopAllHardware();
    expect(media.getMode()).toBe("suspended");
    expect(removeSpy).toHaveBeenCalledWith("devicechange", expect.any(Function));

    const callsAfterStop = mediaDevices.getUserMedia.mock.calls.length;
    // Device hotplug while suspended (e.g. error screen) MUST NOT restart hardware.
    mediaDevices.dispatchEvent(new Event("devicechange"));
    await new Promise((r) => setTimeout(r, 20));
    expect(mediaDevices.getUserMedia.mock.calls.length).toBe(callsAfterStop);
    expect(media.getSnapshot().isCameraOn).toBe(false);
    expect(media.getSnapshot().isMicOn).toBe(false);
    media.dispose();
  });

  it("creates LiveKit-managed tracks (userProvidedTrack: false) and re-acquires cleanly on failover room", async () => {
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: vi.fn(async (c?: MediaStreamConstraints) => {
          const tracks: MediaStreamTrack[] = [];
          if (c?.video) tracks.push(makeTrack("video", "cam-1"));
          if (c?.audio) tracks.push(makeTrack("audio", "mic-1"));
          return {
            getVideoTracks: () => tracks.filter((t) => t.kind === "video"),
            getAudioTracks: () => tracks.filter((t) => t.kind === "audio"),
            getTracks: () => tracks,
          };
        }),
        enumerateDevices: vi.fn(async () => []),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    });

    const media = new MeetingMedia();
    const room1 = makeRoom();
    media.attachRoom(room1);
    await vi.waitFor(() => expect(room1.localParticipant.publishTrack).toHaveBeenCalledTimes(2));

    const micPub1 = room1.localParticipant.getTrackPublication(Track.Source.Microphone)?.track as { isUserProvided?: boolean };
    const camPub1 = room1.localParticipant.getTrackPublication(Track.Source.Camera)?.track as { isUserProvided?: boolean };
    expect(micPub1.isUserProvided).toBe(false);
    expect(camPub1.isUserProvided).toBe(false);

    // Full-node failover: room1 detaches, room2 attaches -> re-acquires cleanly from desired intent.
    media.detachRoom(room1);
    const room2 = makeRoom();
    media.attachRoom(room2);
    await vi.waitFor(() => expect(room2.localParticipant.publishTrack).toHaveBeenCalledTimes(2));
    expect(media.getSnapshot().isMicOn).toBe(true);
    expect(media.getSnapshot().isCameraOn).toBe(true);
    media.dispose();
  });

  it("serializes speaker switches so delayed applySpeakerToRoom never overrides a newer user choice", async () => {
    Object.defineProperty(HTMLMediaElement.prototype, "setSinkId", {
      configurable: true,
      value: vi.fn(async () => undefined),
    });
    const scan = deferred<MediaDeviceInfo[]>();
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: vi.fn(async (c?: MediaStreamConstraints) => ({
          getVideoTracks: () => (c?.video ? [makeTrack("video", "cam")] : []),
          getAudioTracks: () => (c?.audio ? [makeTrack("audio", "mic")] : []),
          getTracks: () => [],
        })),
        enumerateDevices: vi.fn(() => scan.promise),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    });

    const media = new MeetingMedia();
    await media.selectAudioOutputDevice("speaker-old");
    const room = makeRoom();
    media.attachRoom(room);

    // User switches to speaker-new while attachRoom's inventory refresh is still pending.
    await media.selectAudioOutputDevice("speaker-new");
    expect(media.getSnapshot().selectedAudioOutputDevice).toBe("speaker-new");

    // Delayed scan resolves WITHOUT speaker-new (stale relative to selection); must NOT overwrite!
    scan.resolve([
      { deviceId: "speaker-old", kind: "audiooutput", label: "Old Speaker", groupId: "g1" } as MediaDeviceInfo,
    ]);
    await new Promise((r) => setTimeout(r, 20));

    expect(media.getSnapshot().selectedAudioOutputDevice).toBe("speaker-new");
    expect(room.switchActiveDevice).toHaveBeenLastCalledWith("audiooutput", "speaker-new");
    media.dispose();
  });

  it("detects Safari/Firefox devices[0] as default audio input when no literal 'default' entry exists", async () => {
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        enumerateDevices: vi.fn(async () => [
          { deviceId: "airpods-id", kind: "audioinput", label: "AirPods Pro", groupId: "g-airpods" } as MediaDeviceInfo,
          { deviceId: "mac-mic-id", kind: "audioinput", label: "MacBook Pro Mic", groupId: "g-mac" } as MediaDeviceInfo,
        ]),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    });
    const inv = new DeviceInventory();
    const snap = await inv.refresh();
    expect(snap?.defaultAudioInputDeviceId).toBe("airpods-id");
    expect(snap?.defaultAudioInputGroupId).toBe("g-airpods");
    inv.dispose();
  });

  it("shouldMirrorCameraTrack reads getSourceTrackSettings() for front vs rear cameras", () => {
    expect(shouldMirrorCameraTrack(null)).toBe(true);
    expect(
      shouldMirrorCameraTrack({ getSourceTrackSettings: () => ({ facingMode: "user" }) } as never),
    ).toBe(true);
    expect(
      shouldMirrorCameraTrack({ getSourceTrackSettings: () => ({ facingMode: "environment" }) } as never),
    ).toBe(false);
  });
});
