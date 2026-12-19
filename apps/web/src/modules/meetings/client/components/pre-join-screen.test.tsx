// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/modules/meetings/client/client-meeting-hints.queries", () => ({
  clientMeetingHintsQueryOptions: () => ({
    queryKey: ["client-meeting-hints"],
    queryFn: async () => ({ country: null }),
  }),
}));

vi.mock("@/modules/meetings/client/media/use-meeting-media", () => ({
  usePreJoinMedia: () => ({
    isLoadingDevices: false,
    videoAvailable: false,
    audioAvailable: false,
    videoEnabled: false,
    audioEnabled: false,
    localVideoTrack: null,
    isCameraMirrored: false,
    effectiveVideoDeviceId: undefined,
    effectiveAudioDeviceId: undefined,
    selectedAudioOutputDevice: undefined,
    cameraStatus: "unavailable",
    microphoneStatus: "unavailable",
    audioDevices: [],
    videoDevices: [],
    audioOutputDevices: [],
    bgMode: "none",
    bgImagePath: null,
    bgSupported: false,
    bgProcessing: false,
    bgError: null,
    showBgPicker: false,
    joinsSilent: false,
    deviceNotice: null,
    deviceNote: null,
    previewVideo: () => {},
    bgPicker: { current: null },
    onAudioToggle: () => {},
    onVideoToggle: () => {},
    onBgPickerToggle: () => {},
    onBgNone: () => {},
    onBgBlur: () => {},
    onBgImage: () => {},
    onVideoDeviceChange: () => {},
    onAudioDeviceChange: () => {},
    onAudioOutputDeviceChange: () => {},
    onRetryDevices: () => {},
  }),
}));

const { PreJoinScreen } = await import("./pre-join-screen");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLElement;
let root: Root;
let queryClient: QueryClient;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-06-01T12:00:00.000Z"));
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  queryClient.clear();
  container.remove();
  vi.useRealTimers();
});

describe("PreJoinScreen lobby status & server-anchored countdown", () => {
  it("shows 'In progress' instead of 'Not started yet' when waiting for approval even if initial lookup saw noOpenMeeting (r3 #13)", () => {
    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <PreJoinScreen
            meetingCode="abc-defg-hij"
            noOpenMeeting
            waitingForHost
            waitingReason="approval"
            waitingRequestId="adm_1"
            waitingExpiresAtMs={Date.now() + 180_000}
            onJoin={() => {}}
          />
        </QueryClientProvider>,
      );
    });

    expect(container.textContent).toContain("In progress");
    expect(container.textContent).not.toContain("Not started yet");
    expect(container.textContent).toContain("Waiting for approval");
  });

  it("counts down to server-anchored waitingExpiresAtMs so reloading does not reset the TTL to 5:00 (r3 #14)", () => {
    const expiresAtMs = Date.now() + 125_000; // 2:05 remaining on server
    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <PreJoinScreen
            meetingCode="abc-defg-hij"
            waitingForHost
            waitingReason="approval"
            waitingRequestId="adm_reloaded"
            waitingExpiresAtMs={expiresAtMs}
            onJoin={() => {}}
          />
        </QueryClientProvider>,
      );
    });

    expect(container.textContent).toContain("(2:05)");
    expect(container.textContent).not.toContain("(5:00)");

    act(() => {
      vi.advanceTimersByTime(5_000);
    });
    expect(container.textContent).toContain("(2:00)");
  });
});
