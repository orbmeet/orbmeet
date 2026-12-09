// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RoomOptions } from "livekit-client";

interface FakeRoomInstance {
  state: string;
  options: RoomOptions;
  localParticipant: { activeDeviceMap: Map<MediaDeviceKind, string> };
  startAudio: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
  releaseAudioContext: ReturnType<typeof vi.fn>;
  releaseDummyAudioElement: ReturnType<typeof vi.fn>;
}

const fakeRooms = vi.hoisted(() => [] as FakeRoomInstance[]);

vi.mock("livekit-client", () => {
  class FakeRoom {
    state = "disconnected";
    options: RoomOptions;
    localParticipant = { activeDeviceMap: new Map<MediaDeviceKind, string>() };
    startAudio = vi.fn(async () => undefined);
    disconnect = vi.fn(async () => undefined);
    releaseAudioContext = vi.fn(async () => undefined);
    releaseDummyAudioElement = vi.fn();
    constructor(options: RoomOptions = {}) {
      this.options = {
        ...options,
        audioCaptureDefaults: { ...options.audioCaptureDefaults },
        videoCaptureDefaults: { ...options.videoCaptureDefaults },
        publishDefaults: { ...options.publishDefaults },
      };
      fakeRooms.push(this);
    }
  }
  return {
    Room: FakeRoom,
    ConnectionState: { Disconnected: "disconnected", Connected: "connected" },
  };
});

const { MeetingAudioSession } = await import("./audio-session");

const IPAD_DESKTOP_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15";

describe("MeetingAudioSession", () => {
  const originalUserAgent = navigator.userAgent;
  const originalMaxTouchPoints = navigator.maxTouchPoints;

  afterEach(() => {
    fakeRooms.length = 0;
    vi.restoreAllMocks();
    Reflect.deleteProperty(navigator, "audioSession");
    Object.defineProperty(navigator, "userAgent", { configurable: true, value: originalUserAgent });
    Object.defineProperty(navigator, "maxTouchPoints", { configurable: true, value: originalMaxTouchPoints });
  });

  it("declares play-and-record, pre-unlocks a Room, syncs lobby options idempotently, and restores auto on release", () => {
    Object.defineProperty(navigator, "userAgent", { configurable: true, value: IPAD_DESKTOP_UA });
    Object.defineProperty(navigator, "maxTouchPoints", { configurable: true, value: 5 });
    const audioSession = { type: "auto" };
    Object.defineProperty(navigator, "audioSession", {
      configurable: true,
      value: audioSession,
    });

    const session = new MeetingAudioSession();
    session.prepareForJoin({
      audioCaptureDefaults: { deviceId: "mic-old" },
      videoCaptureDefaults: { deviceId: "cam-old" },
      audioOutput: { deviceId: "spk-old" },
    });

    expect(audioSession.type).toBe("play-and-record");
    expect(fakeRooms).toHaveLength(1);
    expect(fakeRooms[0].startAudio).toHaveBeenCalledTimes(1);

    // Lobby changed mic & camera before admission; claiming for link-1 must sync them.
    const latestOptions: RoomOptions = {
      audioCaptureDefaults: { deviceId: "mic-lobby" },
      videoCaptureDefaults: { deviceId: undefined },
      audioOutput: { deviceId: "spk-lobby" },
    };
    const room = session.claimRoomForLink("link-1", latestOptions);
    expect(room).toBe(fakeRooms[0]);
    expect(fakeRooms[0].options.audioCaptureDefaults?.deviceId).toBe("mic-lobby");
    expect(fakeRooms[0].options.videoCaptureDefaults?.deviceId).toBeUndefined();
    expect(fakeRooms[0].options.audioOutput?.deviceId).toBe("spk-lobby");
    expect(fakeRooms[0].localParticipant.activeDeviceMap.get("audioinput")).toBe("mic-lobby");
    expect(fakeRooms[0].localParticipant.activeDeviceMap.has("videoinput")).toBe(false);

    // StrictMode / discarded-render idempotency: claiming again for the same link returns the same Room.
    expect(session.claimRoomForLink("link-1", latestOptions)).toBe(fakeRooms[0]);

    // A later reconnect link gets a fresh Room.
    const reconnectRoom = session.claimRoomForLink("link-2", latestOptions);
    expect(reconnectRoom).not.toBe(fakeRooms[0]);
    expect(fakeRooms).toHaveLength(2);

    session.release();
    expect(audioSession.type).toBe("auto");
    // Claimed room is owned by MeetingConnection, so release() does not tear it down.
    expect(fakeRooms[0].releaseAudioContext).not.toHaveBeenCalled();
  });

  it("releases the AudioContext and dummy iOS audio element of an unclaimed Room on retry or release", () => {
    const session = new MeetingAudioSession();
    session.prepareForJoin({});
    session.prepareForJoin({});
    expect(fakeRooms).toHaveLength(2);
    expect(fakeRooms[0].releaseAudioContext).toHaveBeenCalledTimes(1);
    expect(fakeRooms[0].releaseDummyAudioElement).toHaveBeenCalledTimes(1);
    expect(fakeRooms[1].releaseAudioContext).not.toHaveBeenCalled();

    session.release();
    expect(fakeRooms[1].releaseAudioContext).toHaveBeenCalledTimes(1);
    expect(fakeRooms[1].releaseDummyAudioElement).toHaveBeenCalledTimes(1);
  });
});
