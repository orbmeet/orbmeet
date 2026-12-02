// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const roomCalls = vi.hoisted(() => ({
  connect: vi.fn(),
  disconnect: vi.fn(),
}));

vi.mock("livekit-client", async (original) => {
  const [{ EventEmitter }, actual] = await Promise.all([
    import("node:events"),
    original<typeof import("livekit-client")>(),
  ]);
  class FakeRoom extends EventEmitter {
    state = "disconnected";
    localParticipant = {
      trackPublications: new Map(),
      setMicrophoneEnabled: vi.fn(async () => undefined),
      setCameraEnabled: vi.fn(async () => undefined),
      getTrackPublication: vi.fn(() => undefined),
    };
    connect = (...args: unknown[]) => roomCalls.connect(...args);
    disconnect = (...args: unknown[]) => roomCalls.disconnect(...args);
  }
  return { ...actual, Room: FakeRoom };
});

const { MeetingConnection } = await import("./meeting-connection");

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
  roomCalls.connect.mockReset();
  roomCalls.disconnect.mockReset();
});

describe("MeetingConnection connect/disconnect lifecycle (N1-12)", () => {
  it("calls room.disconnect() immediately on unmount even while room.connect() is still pending", async () => {
    // Never-resolving connect simulates a 20–80s stalled LiveKit connection attempt.
    roomCalls.connect.mockImplementation(() => new Promise(() => {}));
    roomCalls.disconnect.mockResolvedValue(undefined);

    const container = document.createElement("div");
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <MeetingConnection
          serverUrl="wss://media.example.test"
          token="tok"
          options={{}}
          audioEnabled={false}
          videoEnabled={false}
          fallback={null}
          onConnected={() => {}}
          onInitialMediaSettled={() => {}}
          onDisconnected={() => {}}
          onPageUnload={() => {}}
          onError={() => {}}
          onMediaDeviceFailure={() => {}}
        >
          {null}
        </MeetingConnection>,
      );
    });

    await vi.waitFor(() => expect(roomCalls.connect).toHaveBeenCalledTimes(1));
    expect(roomCalls.disconnect).not.toHaveBeenCalled();

    // Unmounting while connect() is still pending must immediately call room.disconnect().
    act(() => root.unmount());
    expect(roomCalls.disconnect).toHaveBeenCalledTimes(1);
  });
});
