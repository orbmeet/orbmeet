// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Room, RoomEvent } from "livekit-client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { useMeetingAudioDevice } from "./use-meeting-audio-device";

let root: Root | null = null;
beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  Reflect.deleteProperty(navigator, "mediaDevices");
});

const device = (kind: MediaDeviceKind, deviceId: string) =>
  ({ deviceId, kind, groupId: "g", label: deviceId, toJSON: () => ({}) }) as MediaDeviceInfo;

describe("useMeetingAudioDevice (N4-2)", () => {
  it("normalizes ActiveDeviceChanged 'default' to undefined so UI stays in sync with System default", async () => {
    const room = new Room();
    const addToast = vi.fn();
    const enumerateDevices = vi.fn(async () => [device("audioinput", "mic-1")]);
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { enumerateDevices, addEventListener: vi.fn(), removeEventListener: vi.fn() },
    });

    let latest: ReturnType<typeof useMeetingAudioDevice> | null = null;
    function Probe() {
      latest = useMeetingAudioDevice({
        roomInstance: room,
        initialAudioDeviceId: "mic-1",
        initialAudioOutputDeviceId: undefined,
        addToast,
      });
      return null;
    }

    root = createRoot(document.createElement("div"));
    await act(async () => {
      root!.render(<Probe />);
    });
    expect(latest!.currentAudioDeviceId).toBe("mic-1");

    act(() => {
      room.emit(RoomEvent.ActiveDeviceChanged, "audioinput", "default");
    });
    expect(latest!.currentAudioDeviceId).toBeUndefined();
  });

  it("does not wipe a pre-join selected microphone when enumerateDevices only returns empty placeholders", async () => {
    const room = new Room();
    const addToast = vi.fn();
    const switchActiveDevice = vi.spyOn(room, "switchActiveDevice").mockResolvedValue(true);
    const enumerateDevices = vi.fn(async () => [device("audioinput", "")]);
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { enumerateDevices, addEventListener: vi.fn(), removeEventListener: vi.fn() },
    });

    let latest: ReturnType<typeof useMeetingAudioDevice> | null = null;
    function Probe() {
      latest = useMeetingAudioDevice({
        roomInstance: room,
        initialAudioDeviceId: "mic-prejoin",
        initialAudioOutputDeviceId: undefined,
        addToast,
      });
      return null;
    }

    root = createRoot(document.createElement("div"));
    await act(async () => {
      root!.render(<Probe />);
    });

    expect(latest!.currentAudioDeviceId).toBe("mic-prejoin");
    expect(switchActiveDevice).not.toHaveBeenCalled();
  });

  it("rolls back to the real previous microphone even if ActiveDeviceChanged fired mid-switch", async () => {
    const room = new Room();
    const addToast = vi.fn();
    const enumerateDevices = vi.fn(async () => [
      device("audioinput", "mic-1"),
      device("audioinput", "mic-2"),
    ]);
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { enumerateDevices, addEventListener: vi.fn(), removeEventListener: vi.fn() },
    });

    const switchedTo: string[] = [];
    vi.spyOn(room, "switchActiveDevice").mockImplementation(async (_kind, deviceId) => {
      switchedTo.push(deviceId);
      if (deviceId === "mic-2") {
        // LiveKit can emit ActiveDeviceChanged with a fallback device before throwing.
        room.emit(RoomEvent.ActiveDeviceChanged, "audioinput", "default");
        throw new Error("NotReadableError");
      }
      return true;
    });

    let latest: ReturnType<typeof useMeetingAudioDevice> | null = null;
    function Probe() {
      latest = useMeetingAudioDevice({
        roomInstance: room,
        initialAudioDeviceId: "mic-1",
        initialAudioOutputDeviceId: undefined,
        addToast,
      });
      return null;
    }

    root = createRoot(document.createElement("div"));
    await act(async () => {
      root!.render(<Probe />);
    });
    expect(latest!.currentAudioDeviceId).toBe("mic-1");

    await act(async () => {
      await latest!.handleSelectAudioDevice("mic-2");
    });

    // Rollback must restore "mic-1", NOT "default" from the mid-switch event.
    expect(switchedTo).toEqual(["mic-2", "mic-1"]);
    expect(latest!.currentAudioDeviceId).toBe("mic-1");
  });
});
