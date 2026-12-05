// @vitest-environment jsdom
import { EventEmitter } from "node:events";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Room, RoomEvent, Track, TrackEvent } from "livekit-client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { BackgroundProcessorError, type BackgroundEffectSelection } from "./camera-background";
import { useMeetingCamera } from "./use-meeting-camera";
import { InitialMeetingMediaContext, type InitialMeetingMediaResult } from "./initial-meeting-media";

const trackProcessors = vi.hoisted(() => ({
  destroy: vi.fn(async () => undefined),
  switchTo: vi.fn(async () => undefined),
  BackgroundProcessor: vi.fn(),
}));
trackProcessors.BackgroundProcessor.mockImplementation(() => ({
  name: "bg-processor",
  mode: "background-blur",
  switchTo: trackProcessors.switchTo,
  destroy: trackProcessors.destroy,
}));

vi.mock("@livekit/track-processors", () => ({
  supportsBackgroundProcessors: () => true,
  BackgroundProcessor: trackProcessors.BackgroundProcessor,
}));

let root: Root | null = null;
beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  Reflect.deleteProperty(navigator, "mediaDevices");
});

/** A real LiveKit room, never connected: it owns the camera constraint either way. */
function mount(
  options: {
    initialVideoDeviceId?: string;
    devices?: MediaDeviceInfo[];
    background?: BackgroundEffectSelection;
  } = {},
) {
  const room = new Room();
  const setCameraEnabled = vi.spyOn(room.localParticipant, "setCameraEnabled");
  let latest: ReturnType<typeof useMeetingCamera> | null = null;
  // Stable, as the meeting's toast function is: a new one per render would
  // restart the device refresh every render.
  const addToast = vi.fn();
  const enumerateDevices = vi.fn(async () => options.devices ?? []);
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { enumerateDevices, addEventListener: vi.fn(), removeEventListener: vi.fn() },
  });
  const background = options.background
    ? { getSelection: () => options.background! }
    : undefined;
  function Probe() {
    latest = useMeetingCamera({
      roomInstance: room,
      isCameraOn: false,
      initialVideoDeviceId: options.initialVideoDeviceId,
      background,
      addToast,
    });
    return null;
  }
  const container = document.createElement("div");
  act(() => {
    root = createRoot(container);
    root.render(<Probe />);
  });
  return { room, setCameraEnabled, enumerateDevices, addToast, camera: () => latest! };
}

const camera = (deviceId: string) =>
  ({ deviceId, kind: "videoinput", groupId: "g", label: deviceId, toJSON: () => ({}) }) as MediaDeviceInfo;

describe("choosing the system camera", () => {
  it("replaces the device an earlier choice pinned, without turning the camera on", async () => {
    const { room, setCameraEnabled, camera: cameraHook } = mount({ devices: [camera("cam-1")] });
    await act(async () => cameraHook().handleSelectVideoDevice("cam-1"));
    expect(room.options.videoCaptureDefaults?.deviceId).toEqual({ exact: "cam-1" });

    await act(async () => cameraHook().handleSelectVideoDevice(undefined));
    // LiveKit merges this into every later capture: a non-exact "default",
    // its own system choice, not the camera chosen before.
    expect(room.options.videoCaptureDefaults?.deviceId).toBe("default");
    expect(cameraHook().currentVideoDeviceId).toBeUndefined();
    expect(setCameraEnabled).not.toHaveBeenCalled();
  });

  it("lets go of a chosen camera that was unplugged while the camera was off", async () => {
    const { room, setCameraEnabled, enumerateDevices, camera: cameraHook } =
      mount({ initialVideoDeviceId: "cam-1", devices: [camera("cam-1")] });
    await act(async () => cameraHook().handleSelectVideoDevice("cam-1"));
    // Unplugged: the next device refresh no longer lists it.
    enumerateDevices.mockResolvedValue([]);
    await act(async () => cameraHook().refreshVideoDevices());
    expect(room.options.videoCaptureDefaults?.deviceId).toBe("default");
    expect(setCameraEnabled).not.toHaveBeenCalled();
  });
});

/** A camera publication on the room, whose track can end the way an unplug ends it. */
function publishFakeCamera(
  room: Room,
  track: Partial<{
    isMuted: boolean;
    readyState: string;
    muted: boolean;
    rawReadyState: string;
    rawMuted: boolean;
    restartTrack: () => Promise<unknown>;
  }> = {},
) {
  const emitter = new EventEmitter();
  const fakeTrack = Object.assign(emitter, {
    isMuted: track.isMuted ?? false,
    mediaStreamTrack: { readyState: track.readyState ?? "live", muted: track.muted ?? false },
    ...(track.rawReadyState !== undefined || track.rawMuted !== undefined
      ? {
          _mediaStreamTrack: {
            readyState: track.rawReadyState ?? "live",
            muted: track.rawMuted ?? false,
          },
        }
      : {}),
    restartTrack: vi.fn(track.restartTrack ?? (async () => undefined)),
  });
  const publication = { source: Track.Source.Camera, track: fakeTrack };
  vi.spyOn(room.localParticipant, "getTrackPublication").mockImplementation((source) =>
    (source === Track.Source.Camera ? publication : undefined) as never);
  // Bind the watcher to the track, as a real publish would.
  act(() => {
    room.emit(RoomEvent.LocalTrackPublished, publication as never, room.localParticipant);
  });
  return {
    track: fakeTrack,
    /** LocalParticipant.handleTrackEnded: no camera to fall back to, so it mutes. */
    deviceLost() {
      fakeTrack.emit(TrackEvent.Ended, fakeTrack);
      fakeTrack.isMuted = true;
      room.emit(RoomEvent.TrackMuted, publication as never, room.localParticipant);
    },
    mutedByChoice() {
      fakeTrack.isMuted = true;
      room.emit(RoomEvent.TrackMuted, publication as never, room.localParticipant);
    },
  };
}

describe("a camera whose device went away", () => {
  it("says so, and turns the camera back on when one is connected", async () => {
    const { room, setCameraEnabled, enumerateDevices, camera: cameraHook, addToast } = mount();
    setCameraEnabled.mockResolvedValue(undefined);
    const published = publishFakeCamera(room);

    act(() => published.deviceLost());
    expect(addToast).toHaveBeenCalledWith(expect.objectContaining({ title: "Camera disconnected" }));

    enumerateDevices.mockResolvedValue([camera("cam-2")]);
    await act(async () => cameraHook().refreshVideoDevices());

    expect(setCameraEnabled).toHaveBeenCalledWith(true, expect.anything(), expect.anything());
    expect(addToast).toHaveBeenLastCalledWith(expect.objectContaining({ title: "Camera back on" }));
  });

  it("leaves a camera somebody turned off alone", async () => {
    const { room, setCameraEnabled, enumerateDevices, camera: cameraHook, addToast } = mount();
    const published = publishFakeCamera(room);

    act(() => published.mutedByChoice());
    enumerateDevices.mockResolvedValue([camera("cam-2")]);
    await act(async () => cameraHook().refreshVideoDevices());

    expect(setCameraEnabled).not.toHaveBeenCalled();
    expect(addToast).not.toHaveBeenCalled();
  });
});

describe("a camera the system stopped while the page was away", () => {
  const IPAD_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Safari/605.1.15";
  let visibility: DocumentVisibilityState = "visible";
  beforeAll(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
  });
  afterEach(() => {
    visibility = "visible";
    vi.unstubAllGlobals();
    Reflect.deleteProperty(navigator, "userAgent");
    Reflect.deleteProperty(navigator, "maxTouchPoints");
  });

  function asIpad() {
    Object.defineProperty(navigator, "userAgent", { configurable: true, get: () => IPAD_UA });
    Object.defineProperty(navigator, "maxTouchPoints", { configurable: true, get: () => 5 });
  }

  it("re-opens it on an iPad, which LiveKit takes for a Mac", async () => {
    asIpad();
    const { room } = mount();
    const published = publishFakeCamera(room, { readyState: "ended" });

    await act(async () => document.dispatchEvent(new Event("visibilitychange")));

    expect(published.track.restartTrack).toHaveBeenCalledTimes(1);
  });

  it("turns it off and says so when it cannot be re-opened", async () => {
    asIpad();
    const { room, setCameraEnabled, addToast } = mount();
    setCameraEnabled.mockResolvedValue(undefined);
    publishFakeCamera(room, {
      readyState: "ended",
      restartTrack: async () => {
        throw new DOMException("Could not start video source", "NotReadableError");
      },
    });

    await act(async () => document.dispatchEvent(new Event("visibilitychange")));

    expect(setCameraEnabled).toHaveBeenCalledWith(false);
    expect(addToast).toHaveBeenCalledWith(expect.objectContaining({ title: "Camera stopped" }));
  });

  it("leaves a live camera alone", async () => {
    asIpad();
    const { room } = mount();
    const published = publishFakeCamera(room, { readyState: "live" });

    await act(async () => document.dispatchEvent(new Event("visibilitychange")));

    expect(published.track.restartTrack).not.toHaveBeenCalled();
  });

  it("re-opens when a background processor's canvas track is live but the underlying _mediaStreamTrack ended (N1-11)", async () => {
    asIpad();
    const { room } = mount();
    const published = publishFakeCamera(room, { readyState: "live", rawReadyState: "ended" });

    await act(async () => document.dispatchEvent(new Event("visibilitychange")));

    expect(published.track.restartTrack).toHaveBeenCalledTimes(1);
  });

  it("re-opens a system-muted camera track whose readyState is still live (N1-11)", async () => {
    asIpad();
    const { room } = mount();
    const published = publishFakeCamera(room, { readyState: "live", muted: true });

    await act(async () => document.dispatchEvent(new Event("visibilitychange")));

    expect(published.track.restartTrack).toHaveBeenCalledTimes(1);
  });

  it("re-enables a camera that LiveKit muted after a background TrackEvent.Ended (N1-11)", async () => {
    asIpad();
    const { room, setCameraEnabled } = mount();
    setCameraEnabled.mockResolvedValue(undefined);
    const published = publishFakeCamera(room, { readyState: "live" });

    // Background ended -> LiveKit mutes -> cameraLostRef becomes true.
    act(() => published.deviceLost());
    expect(published.track.isMuted).toBe(true);

    // Returning to foreground re-enables the camera without waiting for devicechange.
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));

    expect(setCameraEnabled).toHaveBeenCalledWith(true, expect.anything(), expect.anything());
  });
});

describe("a first camera the browser refused to a hidden page", () => {
  let visibility: DocumentVisibilityState = "visible";
  beforeAll(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
  });
  afterEach(() => {
    visibility = "visible";
  });

  type AddToast = Parameters<typeof useMeetingCamera>[0]["addToast"];
  function mountWith(room: Room, initialMedia: Promise<InitialMeetingMediaResult>, addToast: AddToast) {
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { enumerateDevices: vi.fn(async () => []), addEventListener: vi.fn(), removeEventListener: vi.fn() },
    });
    function Probe() {
      useMeetingCamera({ roomInstance: room, isCameraOn: false, initialVideoDeviceId: undefined, addToast });
      return null;
    }
    act(() => {
      root = createRoot(document.createElement("div"));
      root.render(
        <InitialMeetingMediaContext.Provider value={initialMedia}>
          <Probe />
        </InitialMeetingMediaContext.Provider>,
      );
    });
  }

  it("still asks again when the view is rebuilt while the page is hidden", async () => {
    visibility = "hidden";
    const room = new Room();
    const setCameraEnabled = vi.spyOn(room.localParticipant, "setCameraEnabled").mockResolvedValue(undefined);
    const addToast = vi.fn<AddToast>();
    const denied = Object.assign(new Error("Permission denied"), { name: "NotAllowedError" });
    const initialMedia = Promise.resolve<InitialMeetingMediaResult>({ audioError: null, videoError: denied });
    mountWith(room, initialMedia, addToast);
    await act(async () => {});
    act(() => root?.unmount());
    mountWith(room, initialMedia, addToast);
    await act(async () => {});
    expect(setCameraEnabled).not.toHaveBeenCalled();

    visibility = "visible";
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });

    await vi.waitFor(() => expect(setCameraEnabled).toHaveBeenCalledWith(true, expect.anything(), expect.anything()));
    expect(addToast).not.toHaveBeenCalled();
  });
});

describe("camera lifecycle fixes (N2-7, N3-7, N4-7)", () => {
  let visibility: DocumentVisibilityState = "visible";
  beforeAll(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
  });
  afterEach(() => {
    visibility = "visible";
    Reflect.deleteProperty(navigator, "userAgent");
    Reflect.deleteProperty(navigator, "maxTouchPoints");
    vi.useRealTimers();
  });

  it("restores a dropped camera after a background full reconnect once visible on any platform (N2-7)", async () => {
    const { room, setCameraEnabled } = mount();
    setCameraEnabled.mockResolvedValue(undefined);
    publishFakeCamera(room, { readyState: "live" });

    // Background full reconnect drops the camera publication (`isCameraEnabled` is false).
    visibility = "hidden";
    act(() => {
      room.emit(RoomEvent.Reconnected);
    });
    expect(setCameraEnabled).not.toHaveBeenCalled();

    // Returning to foreground restores the camera cleanly.
    visibility = "visible";
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await vi.waitFor(() => expect(setCameraEnabled).toHaveBeenCalledWith(true, expect.anything(), expect.anything()));
  });

  it("does not turn the camera back on after reconnect when the user explicitly turned it off (N2-7)", async () => {
    const { room, setCameraEnabled } = mount();
    setCameraEnabled.mockResolvedValue(undefined);
    const published = publishFakeCamera(room, { readyState: "live" });

    act(() => published.mutedByChoice());
    act(() => {
      room.emit(RoomEvent.Reconnected);
    });
    await act(async () => {});
    expect(setCameraEnabled).not.toHaveBeenCalled();
  });

  it("reads raw camera track settings for iOS rotation recovery when a background processor is attached (N3-7)", async () => {
    vi.useFakeTimers();
    Object.defineProperty(navigator, "userAgent", {
      configurable: true,
      get: () => "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
    });
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 844 });
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 390 });

    const { room } = mount();
    const published = publishFakeCamera(room, { readyState: "live", rawReadyState: "live" });
    // Processor output canvas looks portrait (matching rotated viewport), while the raw camera is stuck landscape.
    Object.assign(published.track.mediaStreamTrack, {
      getSettings: () => ({ width: 720, height: 1280 }),
    });
    Object.assign((published.track as unknown as { _mediaStreamTrack: Record<string, unknown> })._mediaStreamTrack, {
      getSettings: () => ({ width: 1280, height: 720 }),
    });

    // Rotate viewport from landscape to portrait.
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 844 });
    await act(async () => {
      window.dispatchEvent(new Event("orientationchange"));
      await vi.advanceTimersByTimeAsync(1_600);
    });

    expect(published.track.restartTrack).toHaveBeenCalledTimes(1);
  });

  it("does not fire the spurious 'Joined with camera off' toast when an explicit mid-meeting toggle fails (N4-7)", async () => {
    const { room, setCameraEnabled, camera: cameraHook, addToast } = mount();
    const error = new DOMException("Camera busy", "NotReadableError");
    setCameraEnabled.mockImplementationOnce(async () => {
      room.emit(RoomEvent.MediaDevicesError, error, "videoinput");
      throw error;
    });

    await act(async () => {
      await cameraHook().handleToggleCamera();
    });

    expect(addToast).toHaveBeenCalledTimes(1);
    expect(addToast).toHaveBeenCalledWith(expect.objectContaining({ title: "Camera toggle failed" }));
  });
});

describe("background effect privacy across camera recovery and toggles", () => {
  afterEach(() => {
    trackProcessors.BackgroundProcessor.mockClear();
    trackProcessors.destroy.mockClear();
  });

  it("attaches a background processor before publishing on reconnect recovery", async () => {
    const { room, setCameraEnabled } = mount({ background: { mode: "blur", imagePath: null } });
    setCameraEnabled.mockResolvedValue(undefined);
    publishFakeCamera(room, { readyState: "live" });
    // Full reconnect dropped the publication so no camera publication exists now.
    vi.spyOn(room.localParticipant, "getTrackPublication").mockReturnValue(undefined);

    act(() => {
      room.emit(RoomEvent.Reconnected);
    });

    await vi.waitFor(() =>
      expect(setCameraEnabled).toHaveBeenCalledWith(
        true,
        expect.objectContaining({ processor: expect.objectContaining({ name: "bg-processor" }) }),
        expect.anything(),
      ),
    );
    expect(trackProcessors.BackgroundProcessor).toHaveBeenCalledOnce();
  });

  it("keeps the camera off on reconnect recovery if background processor setup fails", async () => {
    trackProcessors.BackgroundProcessor.mockImplementationOnce(() => {
      throw new Error("WebGL context lost");
    });
    const { room, setCameraEnabled, addToast } = mount({ background: { mode: "blur", imagePath: null } });
    setCameraEnabled.mockResolvedValue(undefined);
    publishFakeCamera(room, { readyState: "live" });
    vi.spyOn(room.localParticipant, "getTrackPublication").mockReturnValue(undefined);

    act(() => {
      room.emit(RoomEvent.Reconnected);
    });

    await vi.waitFor(() =>
      expect(addToast).toHaveBeenCalledWith(expect.objectContaining({ title: "Camera stayed off" })),
    );
    expect(setCameraEnabled).not.toHaveBeenCalledWith(true, expect.anything(), expect.anything());
    expect(setCameraEnabled).not.toHaveBeenCalledWith(true);
  });

  it("unpublishes a muted processor-less track before enabling camera with blur so raw frames never leak", async () => {
    const { room, setCameraEnabled, camera: cameraHook } = mount({ background: { mode: "blur", imagePath: null } });
    const published = publishFakeCamera(room, { isMuted: true, readyState: "ended" });
    const order: string[] = [];
    const unpublishTrack = vi
      .spyOn(room.localParticipant, "unpublishTrack")
      .mockImplementation(async () => {
        order.push("unpublish");
        return undefined;
      });
    setCameraEnabled.mockImplementation(async () => {
      order.push("setCameraEnabled");
      return undefined;
    });

    await act(async () => {
      await cameraHook().handleToggleCamera();
    });

    expect(unpublishTrack).toHaveBeenCalledWith(published.track, true);
    expect(order).toEqual(["unpublish", "setCameraEnabled"]);
    expect(setCameraEnabled).toHaveBeenCalledWith(
      true,
      expect.objectContaining({ processor: expect.objectContaining({ name: "bg-processor" }) }),
      expect.anything(),
    );
  });

  it("reports a background-processor join failure without retrying or enabling raw video", async () => {
    const room = new Room();
    const setCameraEnabled = vi.spyOn(room.localParticipant, "setCameraEnabled").mockResolvedValue(undefined);
    const addToast = vi.fn();
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { enumerateDevices: vi.fn(async () => []), addEventListener: vi.fn(), removeEventListener: vi.fn() },
    });
    const initialMedia = Promise.resolve<InitialMeetingMediaResult>({
      audioError: null,
      videoError: new BackgroundProcessorError("WebGL unavailable"),
      wasHidden: true,
    });
    function Probe() {
      useMeetingCamera({ roomInstance: room, isCameraOn: false, initialVideoDeviceId: undefined, addToast });
      return null;
    }
    act(() => {
      root = createRoot(document.createElement("div"));
      root.render(
        <InitialMeetingMediaContext.Provider value={initialMedia}>
          <Probe />
        </InitialMeetingMediaContext.Provider>,
      );
    });

    await vi.waitFor(() =>
      expect(addToast).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Joined with camera off",
          description: expect.stringContaining("WebGL unavailable"),
        }),
      ),
    );
    expect(setCameraEnabled).not.toHaveBeenCalled();
  });
});
