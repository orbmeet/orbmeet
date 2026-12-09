// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MeetingAudioSession } from "./audio-session";
import { PlaybackUnlock } from "./playback-unlock";
import { onNextUserGesture } from "./user-gesture";

const fakeAudioContexts: Array<{
  state: string;
  resume: ReturnType<typeof vi.fn>;
  suspend: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
}> = [];

vi.mock("livekit-client", async (original) => {
  const actual = await original<typeof import("livekit-client")>();
  class FakeRoom {
    state = actual.ConnectionState.Disconnected;
    startAudio = vi.fn(async () => undefined);
    disconnect = vi.fn(async () => undefined);
    releaseDummyAudioElement = vi.fn();
    releaseAudioContext = vi.fn(async () => undefined);
    constructor(public readonly options: unknown) {}
  }
  return { ...actual, Room: FakeRoom };
});

describe("MeetingAudioSession", () => {
  const originalAudioContext = window.AudioContext;

  beforeEach(() => {
    fakeAudioContexts.length = 0;
    Object.defineProperty(navigator, "userAgent", {
      configurable: true,
      value: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15",
    });
    Object.defineProperty(navigator, "maxTouchPoints", { configurable: true, value: 5 });
    Object.defineProperty(navigator, "audioSession", {
      configurable: true,
      value: { type: "auto" },
    });

    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);

    class MockAudioContext {
      state = "running";
      resume = vi.fn(async () => {
        this.state = "running";
      });
      suspend = vi.fn(async () => {
        this.state = "suspended";
      });
      close = vi.fn(async () => {
        this.state = "closed";
      });
      createMediaStreamDestination = () => ({
        stream: { getTracks: () => [{ stop: vi.fn() }] },
      });
      createOscillator = () => ({
        connect: () => ({ connect: () => undefined }),
        start: vi.fn(),
        stop: vi.fn(),
        disconnect: vi.fn(),
      });
      createGain = () => ({ gain: { value: 0 }, connect: () => undefined, disconnect: vi.fn() });
      constructor() {
        fakeAudioContexts.push(this);
      }
    }
    window.AudioContext = MockAudioContext as unknown as typeof AudioContext;
  });

  afterEach(() => {
    window.AudioContext = originalAudioContext;
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    vi.restoreAllMocks();
  });

  it("applies play-and-record, suspends silent anchor AudioContext when hidden, and releases on teardown", () => {
    const session = new MeetingAudioSession();
    session.prepareForJoin({});

    expect((navigator as unknown as { audioSession: { type: string } }).audioSession.type).toBe(
      "play-and-record",
    );
    expect(fakeAudioContexts).toHaveLength(1);

    // Hide page → anchor suspends AudioContext so audio thread idles in background.
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
    expect(fakeAudioContexts[0]?.suspend).toHaveBeenCalledTimes(1);

    // Claiming link 1 reuses pre-unlocked Room; claiming link 2 creates a fresh Room and drops link 1 ref.
    const room1 = session.claimRoomForLink(1, {});
    const room1Again = session.claimRoomForLink(1, {});
    expect(room1Again).toBe(room1);
    const room2 = session.claimRoomForLink(2, {});
    expect(room2).not.toBe(room1);

    // Release restores audioSession.type to "auto" and closes anchor AudioContext.
    session.release();
    expect((navigator as unknown as { audioSession: { type: string } }).audioSession.type).toBe("auto");
    expect(fakeAudioContexts[0]?.close).toHaveBeenCalledTimes(1);
  });
});

describe("PlaybackUnlock & onNextUserGesture", () => {
  it("allows an explicit user gesture to preempt an in-flight auto attempt", async () => {
    let resolveAuto!: () => void;
    let canPlay = false;
    const play = vi
      .fn()
      .mockImplementationOnce(() => new Promise<void>((r) => {
        resolveAuto = r;
      }))
      .mockImplementationOnce(async () => {
        canPlay = true;
      });

    const unlock = new PlaybackUnlock({
      canPlay: () => canPlay,
      play,
      onNextUserGesture: () => () => {},
    });

    unlock.start();
    unlock.unlockFromUserGesture();
    expect(play).toHaveBeenCalledTimes(2);

    resolveAuto();
    await Promise.resolve();
    expect(unlock.blocked).toBe(false);
    unlock.dispose();
  });

  it("ignores untrusted events and non-activating keys like Escape and Meta", () => {
    const listeners = new Map<string, EventListener>();
    const addSpy = vi.spyOn(window, "addEventListener").mockImplementation((type, fn) => {
      listeners.set(String(type), fn as EventListener);
    });
    const removeSpy = vi.spyOn(window, "removeEventListener").mockImplementation(() => undefined);

    const handler = vi.fn();
    const dispose = onNextUserGesture(handler);

    listeners.get("keydown")?.({ type: "keydown", key: "Escape", isTrusted: true } as unknown as Event);
    listeners.get("keydown")?.({ type: "keydown", key: "Meta", isTrusted: true } as unknown as Event);
    listeners.get("click")?.({ type: "click", isTrusted: false } as unknown as Event);
    expect(handler).not.toHaveBeenCalled();

    listeners.get("click")?.({ type: "click", isTrusted: true } as unknown as Event);
    expect(handler).toHaveBeenCalledTimes(1);

    dispose();
    addSpy.mockRestore();
    removeSpy.mockRestore();
  });
});
