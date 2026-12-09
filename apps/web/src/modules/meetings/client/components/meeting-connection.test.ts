// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";

const trackProcessors = vi.hoisted(() => ({
  destroy: vi.fn(async () => undefined),
  processor: null as Record<string, unknown> | null,
  BackgroundProcessor: vi.fn(),
}));
trackProcessors.processor = { name: "bg-processor", destroy: trackProcessors.destroy };
trackProcessors.BackgroundProcessor.mockImplementation(() => trackProcessors.processor);

vi.mock("@livekit/track-processors", () => ({
  supportsBackgroundProcessors: () => true,
  BackgroundProcessor: trackProcessors.BackgroundProcessor,
}));

const { leaveRoomOnPageHide, publishInitialMeetingMedia } = await import("./meeting-connection");
const { BackgroundProcessorError } = await import("@/modules/meetings/client/camera-background");

describe("publishInitialMeetingMedia", () => {
  it("turns on what the participant joined with, on the room's chosen devices", async () => {
    // The device is the room's capture default, not a constraint of this call.
    const setMicrophoneEnabled = vi.fn(async () => undefined);
    const setCameraEnabled = vi.fn(async () => undefined);

    await publishInitialMeetingMedia(
      { setMicrophoneEnabled, setCameraEnabled },
      { audioEnabled: true, videoEnabled: false },
    );

    expect(setMicrophoneEnabled).toHaveBeenCalledWith(true);
    expect(setCameraEnabled).toHaveBeenCalledWith(false);
  });

  it("settles microphone and camera independently so either device can recover in-room", async () => {
    const microphoneError = new DOMException("microphone unavailable", "NotReadableError");
    const setMicrophoneEnabled = vi.fn(async () => {
      throw microphoneError;
    });
    const setCameraEnabled = vi.fn(async () => undefined);

    const result = await publishInitialMeetingMedia(
      { setMicrophoneEnabled, setCameraEnabled },
      { audioEnabled: true, videoEnabled: true },
    );

    expect(setCameraEnabled).toHaveBeenCalledOnce();
    expect(result).toEqual({ audioError: microphoneError, videoError: null, wasHidden: false });
  });

  it("keeps microphone publication when initial camera capture fails", async () => {
    const cameraError = new DOMException("camera unavailable", "NotReadableError");
    const setMicrophoneEnabled = vi.fn(async () => undefined);
    const setCameraEnabled = vi.fn(async () => {
      throw cameraError;
    });

    const result = await publishInitialMeetingMedia(
      { setMicrophoneEnabled, setCameraEnabled },
      { audioEnabled: true, videoEnabled: true },
    );

    expect(setMicrophoneEnabled).toHaveBeenCalledOnce();
    expect(result).toEqual({ audioError: null, videoError: cameraError, wasHidden: false });
  });

  it("attaches a background processor before publishing camera when an effect is active", async () => {
    trackProcessors.BackgroundProcessor.mockClear();
    trackProcessors.destroy.mockClear();
    const setMicrophoneEnabled = vi.fn(async () => undefined);
    const setCameraEnabled = vi.fn(async () => undefined);

    const result = await publishInitialMeetingMedia(
      { setMicrophoneEnabled, setCameraEnabled },
      { audioEnabled: false, videoEnabled: true, backgroundEffect: { mode: "blur", imagePath: null } },
    );

    expect(result).toEqual({ audioError: null, videoError: null, wasHidden: false });
    expect(trackProcessors.BackgroundProcessor).toHaveBeenCalledOnce();
    expect(setCameraEnabled).toHaveBeenCalledWith(true, { processor: trackProcessors.processor });
    expect(trackProcessors.destroy).not.toHaveBeenCalled();

    // If camera publication fails, the pre-built processor is destroyed so WebGL resources do not leak.
    const cameraError = new DOMException("camera busy", "NotReadableError");
    const failingCamera = vi.fn(async () => {
      throw cameraError;
    });
    const failed = await publishInitialMeetingMedia(
      { setMicrophoneEnabled, setCameraEnabled: failingCamera },
      { audioEnabled: false, videoEnabled: true, backgroundEffect: { mode: "blur", imagePath: null } },
    );
    expect(failed.videoError).toBe(cameraError);
    expect(trackProcessors.destroy).toHaveBeenCalledOnce();
  });

  it("keeps the camera off and reports an error when the background processor fails to load at join", async () => {
    trackProcessors.BackgroundProcessor.mockImplementationOnce(() => {
      throw new Error("WebGL unsupported");
    });
    const setMicrophoneEnabled = vi.fn(async () => undefined);
    const setCameraEnabled = vi.fn(async () => undefined);

    const result = await publishInitialMeetingMedia(
      { setMicrophoneEnabled, setCameraEnabled },
      { audioEnabled: true, videoEnabled: true, backgroundEffect: { mode: "blur", imagePath: null } },
    );

    expect(result.videoError).toBeInstanceOf(BackgroundProcessorError);
    expect((result.videoError as Error).message).toBe("WebGL unsupported");
    expect(setCameraEnabled).not.toHaveBeenCalled();
    expect(setMicrophoneEnabled).toHaveBeenCalledWith(true);
  });

  it("publishes handed-off live pre-join tracks directly when enabled without re-running getUserMedia", async () => {
    const audioTrack = {
      mediaStreamTrack: { readyState: "live" },
      isMuted: false,
      mute: vi.fn(async () => {
        audioTrack.isMuted = true;
      }),
      unmute: vi.fn(async () => {
        audioTrack.isMuted = false;
      }),
      stop: vi.fn(),
    };
    const videoTrack = {
      mediaStreamTrack: { readyState: "live" },
      isMuted: false,
      getProcessor: vi.fn(() => undefined),
      stopProcessor: vi.fn(async () => undefined),
      stop: vi.fn(),
    };
    const setMicrophoneEnabled = vi.fn(async () => undefined);
    const setCameraEnabled = vi.fn(async () => undefined);
    const publishTrack = vi.fn(async (_track: unknown) => ({}) as never);

    const result = await publishInitialMeetingMedia(
      { setMicrophoneEnabled, setCameraEnabled, publishTrack },
      {
        audioEnabled: true,
        videoEnabled: true,
        stagedMedia: {
          audioTrack: audioTrack as never,
          videoTrack: videoTrack as never,
        },
      },
    );

    expect(result).toEqual({ audioError: null, videoError: null, wasHidden: false });
    expect(setMicrophoneEnabled).not.toHaveBeenCalled();
    expect(setCameraEnabled).not.toHaveBeenCalled();
    expect(publishTrack).toHaveBeenCalledTimes(2);
    const publishedTracks = publishTrack.mock.calls.map((call) => call[0]);
    expect(publishedTracks).toContain(audioTrack);
    expect(publishedTracks).toContain(videoTrack);
  });

  it("stops any staged audio track instead of publishing it when the participant joins muted", async () => {
    const audioTrack = {
      mediaStreamTrack: { readyState: "live", stop: vi.fn() },
      isMuted: false,
      mute: vi.fn(async () => undefined),
      unmute: vi.fn(async () => undefined),
      stop: vi.fn(),
    };
    const setMicrophoneEnabled = vi.fn(async () => undefined);
    const setCameraEnabled = vi.fn(async () => undefined);
    const publishTrack = vi.fn(async (_track: unknown) => ({}) as never);

    const result = await publishInitialMeetingMedia(
      { setMicrophoneEnabled, setCameraEnabled, publishTrack },
      {
        audioEnabled: false,
        videoEnabled: false,
        stagedMedia: { audioTrack: audioTrack as never, videoTrack: null },
      },
    );

    expect(result).toEqual({ audioError: null, videoError: null, wasHidden: false });
    expect(audioTrack.stop).toHaveBeenCalledTimes(1);
    expect(publishTrack).not.toHaveBeenCalled();
    expect(setMicrophoneEnabled).toHaveBeenCalledWith(false);
  });

  it("skips initial capture when signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const setMicrophoneEnabled = vi.fn(async () => undefined);
    const setCameraEnabled = vi.fn(async () => undefined);

    const result = await publishInitialMeetingMedia(
      { setMicrophoneEnabled, setCameraEnabled },
      { audioEnabled: true, videoEnabled: true, signal: controller.signal },
    );

    expect(result).toEqual({ audioError: null, videoError: null, wasHidden: false });
    expect(setMicrophoneEnabled).not.toHaveBeenCalled();
    expect(setCameraEnabled).not.toHaveBeenCalled();
  });
});

describe("leaveRoomOnPageHide", () => {
  function pageHide(persisted: boolean) {
    const event = new Event("pagehide");
    Object.defineProperty(event, "persisted", { value: persisted });
    window.dispatchEvent(event);
  }

  function setup() {
    const order: string[] = [];
    const room = { disconnect: vi.fn(async () => { order.push("disconnect"); }) };
    const onPageUnload = vi.fn(() => { order.push("unload"); });
    const dispose = leaveRoomOnPageHide(room, onPageUnload);
    return { room, onPageUnload, order, dispose };
  }

  it("tells the session the page is going before leaving the room", () => {
    const { order, dispose } = setup();
    pageHide(false);
    expect(order).toEqual(["unload", "disconnect"]);
    dispose();
  });

  it("leaves the room for a page entering the back/forward cache, without ending the stay", () => {
    const { room, onPageUnload, dispose } = setup();
    pageHide(true);
    expect(room.disconnect).toHaveBeenCalledTimes(1);
    expect(onPageUnload).not.toHaveBeenCalled();
    dispose();
  });

  it("leaves nothing on beforeunload, which a page can survive", () => {
    const { room, onPageUnload, dispose } = setup();
    window.dispatchEvent(new Event("beforeunload"));
    expect(room.disconnect).not.toHaveBeenCalled();
    expect(onPageUnload).not.toHaveBeenCalled();
    dispose();
    pageHide(false);
    expect(room.disconnect).not.toHaveBeenCalled();
  });
});
