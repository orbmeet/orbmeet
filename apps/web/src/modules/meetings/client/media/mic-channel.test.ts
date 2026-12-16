// @vitest-environment jsdom
import { deferred } from "@/test/deferred";
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectionState, RoomEvent, Track, type LocalAudioTrack, type Room } from "livekit-client";
import { MicChannel } from "./mic-channel";

function makeRawAudioTrack(id = "raw-audio-1", settings: MediaTrackSettings = {}) {
  const track = Object.assign(new EventTarget(), {
    kind: "audio",
    id,
    readyState: "live",
    enabled: true,
    muted: false,
    contentHint: "",
    getConstraints: () => ({}),
    getSettings: () => settings,
    stop: vi.fn(function (this: { readyState: string }) {
      this.readyState = "ended";
    }),
  });
  return track as unknown as MediaStreamTrack & {
    readyState: MediaStreamTrackState;
    muted: boolean;
    stop: ReturnType<typeof vi.fn>;
  };
}

function makeStream(track: MediaStreamTrack): MediaStream {
  return {
    getAudioTracks: () => [track],
    getTracks: () => [track],
  } as unknown as MediaStream;
}

function makeFakeRoom() {
  const room = Object.assign(new EventEmitter(), {
    state: ConnectionState.Connected,
    localParticipant: {
      publications: new Map<Track.Source, { track: LocalAudioTrack }>(),
      getTrackPublication(source: Track.Source) {
        return this.publications.get(source);
      },
      publishTrack: vi.fn(async (track: LocalAudioTrack) => {
        room.localParticipant.publications.set(Track.Source.Microphone, { track });
        return { track };
      }),
      unpublishTrack: vi.fn(async () => {
        room.localParticipant.publications.delete(Track.Source.Microphone);
      }),
    },
  });
  return room as unknown as Room &
    EventEmitter & {
      localParticipant: {
        publications: Map<Track.Source, { track: LocalAudioTrack }>;
        publishTrack: ReturnType<typeof vi.fn>;
        unpublishTrack: ReturnType<typeof vi.fn>;
      };
    };
}

describe("MicChannel", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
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

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("stops raw track on pre-join mute and keeps raw track live on in-call mute (userProvidedTrack: true)", async () => {
    const raw1 = makeRawAudioTrack("mic-1");
    const raw2 = makeRawAudioTrack("mic-2");
    const getUserMedia = vi.fn().mockResolvedValueOnce(makeStream(raw1)).mockResolvedValueOnce(makeStream(raw2));
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia },
    });

    const mic = new MicChannel();
    await mic.setEnabled(true);
    expect(raw1.contentHint).toBe("speech");
    expect(mic.getSnapshot().mediaTrack).toBe(raw1);

    // Pre-join mute turns hardware off immediately.
    await mic.setEnabled(false);
    expect(raw1.stop).toHaveBeenCalled();
    expect(mic.getSnapshot().mediaTrack).toBeNull();

    // Join room muted → nothing published.
    const room = makeFakeRoom();
    await mic.attachRoom(room);
    expect(room.localParticipant.publishTrack).not.toHaveBeenCalled();

    // Unmute in call → synchronously captures, sets speech hint, publishes userProvidedTrack.
    await mic.setEnabled(true, { fromUserGesture: true });
    expect(raw2.contentHint).toBe("speech");
    expect(mic.getSnapshot().localTrack?.isUserProvided).toBe(true);
    expect(room.localParticipant.publishTrack).toHaveBeenCalledTimes(1);

    // Mute in call → flips enabled = false without stopping hardware.
    await mic.setEnabled(false);
    expect(raw2.stop).not.toHaveBeenCalled();
    expect(raw2.enabled).toBe(false);
    expect(mic.getSnapshot().isOn).toBe(false);

    // Unmute again → 0ms, zero new getUserMedia calls.
    await mic.setEnabled(true);
    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect(raw2.enabled).toBe(true);
    mic.dispose();
  });

  it("discards a superseded gesture capture stream without leaking or leaving unhandled rejections", async () => {
    let resolveSlow!: (stream: MediaStream) => void;
    const slowRaw = makeRawAudioTrack("slow-mic");
    const getUserMedia = vi.fn(
      () =>
        new Promise<MediaStream>((resolve) => {
          resolveSlow = resolve;
        }),
    );
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia },
    });

    const mic = new MicChannel();
    mic.setDesiredWithoutCapture(false);
    const enablePromise = mic.setEnabled(true, { fromUserGesture: true });
    // User immediately clicks Mute while getUserMedia is still pending.
    const disablePromise = mic.setEnabled(false);

    resolveSlow(makeStream(slowRaw));
    await Promise.all([enablePromise, disablePromise]);

    expect(slowRaw.stop).toHaveBeenCalledTimes(1);
    expect(mic.getSnapshot().isOn).toBe(false);
    mic.dispose();
  });

  it("rolls desiredEnabled back to false on failed unmute so replacement rooms stay muted", async () => {
    const onFailure = vi.fn();
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: vi.fn().mockRejectedValue(new DOMException("denied", "NotAllowedError")),
      },
    });

    const mic = new MicChannel({ onFailure });
    mic.setDesiredWithoutCapture(false);
    const room1 = makeFakeRoom();
    await mic.attachRoom(room1);

    await mic.setEnabled(true, { fromUserGesture: true });
    expect(mic.getSnapshot().desiredEnabled).toBe(false);
    expect(onFailure).toHaveBeenCalledWith("enable", expect.any(DOMException));

    // Replacement room must not auto-open the mic.
    const room2 = makeFakeRoom();
    await mic.attachRoom(room2);
    expect(room2.localParticipant.publishTrack).not.toHaveBeenCalled();
    mic.dispose();
  });

  it("republishes a missing microphone on reconnect without reopening a live device", async () => {
    const raw = makeRawAudioTrack();
    const getUserMedia = vi.fn().mockResolvedValue(makeStream(raw));
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia } });
    const room = makeFakeRoom();
    const mic = new MicChannel();
    try {
      await mic.attachRoom(room);
      const track = mic.getSnapshot().localTrack;
      room.localParticipant.publications.clear();
      room.emit(RoomEvent.Reconnected);
      await vi.waitFor(() => expect(room.localParticipant.getTrackPublication(Track.Source.Microphone)?.track).toBe(track));
      expect(getUserMedia).toHaveBeenCalledTimes(1);
      expect(mic.getSnapshot().isOn).toBe(true);

      await mic.setEnabled(false);
      room.localParticipant.publications.clear();
      room.emit(RoomEvent.Reconnected);
      expect(mic.getSnapshot()).toMatchObject({ isOn: false, pending: false });
      expect(room.localParticipant.publishTrack).toHaveBeenCalledTimes(2);
    } finally {
      mic.dispose();
    }
  });

  it("reports the mic as off if publishing again fails after reconnect", async () => {
    const raw = makeRawAudioTrack();
    const getUserMedia = vi.fn().mockResolvedValue(makeStream(raw));
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia } });
    const room = makeFakeRoom();
    const onFailure = vi.fn();
    const mic = new MicChannel({ onFailure });
    try {
      await mic.attachRoom(room);
      room.localParticipant.publications.clear();
      const error = new Error("Publish failed");
      room.localParticipant.publishTrack.mockRejectedValueOnce(error);
      room.emit(RoomEvent.Reconnected);
      await vi.waitFor(() => expect(mic.getSnapshot()).toMatchObject({ isOn: false, pending: false }));
      expect(onFailure).toHaveBeenCalledWith("enable", error);
      expect(raw.stop).toHaveBeenCalled();
    } finally {
      mic.dispose();
    }
  });

  it("adopts external server mute even while an operation is queued", async () => {
    const raw = makeRawAudioTrack("mic-1");
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia: vi.fn().mockResolvedValue(makeStream(raw)) },
    });

    const mic = new MicChannel();
    const room = makeFakeRoom();
    await mic.attachRoom(room);
    expect(mic.getSnapshot().isOn).toBe(true);

    room.emit(RoomEvent.TrackMuted, { source: Track.Source.Microphone }, room.localParticipant);
    expect(mic.getSnapshot().isOn).toBe(false);
    expect(mic.getSnapshot().desiredEnabled).toBe(false);
    mic.dispose();
  });

  it("republishes cleanly on resume() when replaceTrack fails and applies speech contentHint", async () => {
    const raw1 = makeRawAudioTrack("mic-1");
    const raw2 = makeRawAudioTrack("mic-2");
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: vi.fn().mockResolvedValueOnce(makeStream(raw1)).mockResolvedValueOnce(makeStream(raw2)),
      },
    });

    const mic = new MicChannel();
    const room = makeFakeRoom();
    await mic.attachRoom(room);

    const localTrack = mic.getSnapshot().localTrack!;
    vi.spyOn(localTrack, "replaceTrack").mockRejectedValue(new Error("sender wedged"));

    await mic.resume();
    expect(raw2.contentHint).toBe("speech");
    expect(room.localParticipant.unpublishTrack).toHaveBeenCalledWith(localTrack, false);
    expect(room.localParticipant.publishTrack).toHaveBeenCalledTimes(2);
    expect(mic.getSnapshot().mediaTrack).toBe(raw2);
    mic.dispose();
  });

  it("tracks hardware loss and restores automatically when a microphone returns", async () => {
    const raw1 = makeRawAudioTrack("mic-1");
    const raw2 = makeRawAudioTrack("mic-2");
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: vi.fn().mockResolvedValueOnce(makeStream(raw1)).mockResolvedValueOnce(makeStream(raw2)),
      },
    });

    const onDeviceLost = vi.fn();
    const onDeviceRestored = vi.fn();
    const mic = new MicChannel({ onDeviceLost, onDeviceRestored });
    const room = makeFakeRoom();
    await mic.attachRoom(room);

    raw1.readyState = "ended";
    raw1.dispatchEvent(new Event("ended"));
    expect(mic.getSnapshot().lostToDevice).toBe(true);
    expect(mic.getSnapshot().isOn).toBe(false);
    expect(onDeviceLost).toHaveBeenCalledTimes(1);

    mic.reconcileInventory(
      [{ deviceId: "usb-mic", kind: "audioinput", label: "USB Mic", groupId: "g1" } as MediaDeviceInfo],
      false,
    );
    await vi.waitFor(() => expect(mic.getSnapshot().isOn).toBe(true));
    expect(onDeviceRestored).toHaveBeenCalledTimes(1);
    mic.dispose();
  });

  it("cleans up a started gesture capture if disposed before queue runs", async () => {
    const first = makeRawAudioTrack();
    const pending = deferred<MediaStream>();
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia: vi.fn().mockReturnValueOnce(pending.promise) },
    });
    const mic = new MicChannel();
    mic.setDesiredWithoutCapture(false);
    const op = mic.toggle();
    mic.dispose();
    pending.resolve(makeStream(first));
    await op;

    expect(first.readyState).toBe("ended");
  });
  it("stops a gesture capture queued when leaving", async () => {
    const first = makeRawAudioTrack("first"),
      second = makeRawAudioTrack("second");
    const pending = deferred<MediaStream>();
    const getUserMedia = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValueOnce(makeStream(second));
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia } });
    const mic = new MicChannel();
    const attaching = mic.attachRoom(makeFakeRoom());
    await Promise.resolve();
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    const resuming = mic.resume();
    await Promise.resolve();
    mic.dispose();
    pending.resolve(makeStream(first));
    await Promise.all([attaching, resuming]);
    expect(first.readyState).toBe("ended");
    expect(second.readyState).toBe("ended");
  });
  it("publishes a live microphone after muting during a sender swap", async () => {
    const first = makeRawAudioTrack("first");
    const second = makeRawAudioTrack("second");
    const fresh = makeRawAudioTrack("fresh");
    const getUserMedia = vi.fn()
      .mockResolvedValueOnce(makeStream(first))
      .mockResolvedValueOnce(makeStream(second))
      .mockResolvedValueOnce(makeStream(fresh));
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia } });
    const room = makeFakeRoom();
    const mic = new MicChannel();
    const swap = deferred<void>();
    const started = deferred<void>();
    try {
      await mic.attachRoom(room);
      // LiveKit commits the new track only once the WebRTC sender resolves.
      const sender: Pick<RTCRtpSender, "replaceTrack"> = {
        replaceTrack: async () => {
          started.resolve();
          await swap.promise;
        },
      };
      mic.getSnapshot().localTrack!.sender = sender as RTCRtpSender;
      const switching = mic.selectDevice("second");
      await started.promise;
      const muting = mic.setEnabled(false);
      expect(second.readyState).toBe("ended");
      swap.resolve();
      await Promise.all([switching, muting]);
      await mic.setEnabled(true);
      const published = room.localParticipant.publications.get(Track.Source.Microphone)?.track;
      expect(published?.mediaStreamTrack.readyState).toBe("live");
      expect(published?.mediaStreamTrack).toBe(mic.getSnapshot().mediaTrack);
      expect(published?.isMuted).toBe(false);
    } finally {
      swap.resolve();
      mic.dispose();
    }
  });

  it("does not retain a mic after disposal during replacement", async () => {
    const first = makeRawAudioTrack("first"),
      second = makeRawAudioTrack("second");
    const getUserMedia = vi
      .fn()
      .mockResolvedValueOnce(makeStream(first))
      .mockResolvedValueOnce(makeStream(second));
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia } });
    const mic = new MicChannel();
    await mic.attachRoom(makeFakeRoom());
    const swap = deferred<void>(),
      started = deferred<void>();
    const local = mic.getSnapshot().localTrack!;
    vi.spyOn(local, "replaceTrack").mockImplementation(async () => {
      started.resolve();
      await swap.promise;
      return local;
    });
    const switching = mic.selectDevice("second");
    await started.promise;
    mic.dispose();
    swap.resolve();
    await switching;
    expect(first.readyState).toBe("ended");
    expect(second.readyState).toBe("ended");
  });

  it("reacquires the newly selected microphone on unmute if muted mid-switch", async () => {
    const first = makeRawAudioTrack("first", { deviceId: "first" });
    const second = makeRawAudioTrack("second", { deviceId: "second" });
    const captureSecond = deferred<MediaStream>();
    const getUserMedia = vi
      .fn()
      .mockResolvedValueOnce(makeStream(first))
      .mockReturnValueOnce(captureSecond.promise)
      .mockResolvedValueOnce(makeStream(second));
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia } });

    const room = makeFakeRoom();
    const mic = new MicChannel();
    await mic.attachRoom(room);
    expect(mic.getSnapshot().mediaTrack?.getSettings().deviceId).toBe("first");

    // Start switching to "second", then mute before capture resolves
    const switching = mic.selectDevice("second");
    await Promise.resolve();
    const muting = mic.setEnabled(false);
    captureSecond.resolve(makeStream(makeRawAudioTrack("aborted-second", { deviceId: "second" })));
    await Promise.all([switching, muting]);

    // Unmuting must NOT transmit from "first" while UI says "second" is selected
    await mic.setEnabled(true);
    expect(mic.getSnapshot().deviceId).toBe("second");
    expect(mic.getSnapshot().mediaTrack?.getSettings().deviceId).toBe("second");
    mic.dispose();
  });

  it("keeps lostToDevice when track.ended beats devicechange on a single-mic setup and restores on replug", async () => {
    const usb = makeRawAudioTrack("usb-1", { deviceId: "usb-1" });
    const replugged = makeRawAudioTrack("usb-1-replugged", { deviceId: "usb-1" });
    const getUserMedia = vi
      .fn()
      .mockResolvedValueOnce(makeStream(usb))
      .mockResolvedValueOnce(makeStream(replugged));
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia } });

    const room = makeFakeRoom();
    const onLost = vi.fn();
    const onRestored = vi.fn();
    const mic = new MicChannel({ onDeviceLost: onLost, onDeviceRestored: onRestored });
    const usbDevice = { deviceId: "usb-1", kind: "audioinput", label: "USB Mic", groupId: "g1" } as MediaDeviceInfo;
    mic.reconcileInventory([usbDevice], false);
    await mic.attachRoom(room);

    // Unplug: track.ended arrives while lastKnownDevices still holds [usbDevice]
    usb.readyState = "ended";
    usb.dispatchEvent(new Event("ended"));
    expect(mic.getSnapshot().lostToDevice).toBe(true);
    expect(onLost).toHaveBeenCalledTimes(1);

    // OS fires devicechange with empty list, then user replugs USB mic
    mic.reconcileInventory([], false);
    expect(mic.getSnapshot().lostToDevice).toBe(true);
    mic.reconcileInventory([usbDevice], false);
    await vi.waitFor(() => {
      expect(mic.getSnapshot().desiredEnabled).toBe(true);
      expect(mic.getSnapshot().mediaTrack).toBe(replugged);
    });
    expect(onRestored).toHaveBeenCalledTimes(1);
    mic.dispose();
  });
});
