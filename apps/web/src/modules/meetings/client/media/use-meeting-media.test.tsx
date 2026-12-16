// @vitest-environment jsdom
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useOwnedMeetingMedia, usePreJoinMedia } from "./use-meeting-media";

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

describe("useOwnedMeetingMedia under React.StrictMode", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.restoreAllMocks();
    Object.defineProperty(window, "isSecureContext", { configurable: true, value: true });
    vi.stubGlobal(
      "MediaStream",
      class FakeMediaStream {
        private readonly tracks: MediaStreamTrack[];
        constructor(tracks: MediaStreamTrack[] = []) {
          this.tracks = tracks;
        }
        getTracks() {
          return this.tracks;
        }
        getAudioTracks() {
          return this.tracks.filter((t) => t.kind === "audio");
        }
        getVideoTracks() {
          return this.tracks.filter((t) => t.kind === "video");
        }
      },
    );
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    container.remove();
  });

  it("completes pre-join device probing across StrictMode double-mount and stops hardware on real unmount", async () => {
    const createdTracks: Array<ReturnType<typeof makeTrack>> = [];
    const getUserMedia = vi.fn(async (constraints: MediaStreamConstraints) => {
      const tracks: MediaStreamTrack[] = [];
      if (constraints.audio) {
        const t = makeTrack("audio", "mic-1");
        createdTracks.push(t);
        tracks.push(t);
      }
      if (constraints.video) {
        const t = makeTrack("video", "cam-1");
        createdTracks.push(t);
        tracks.push(t);
      }
      return new MediaStream(tracks);
    });
    const enumerateDevices = vi.fn(async () => [
      { kind: "audioinput", deviceId: "mic-1", label: "Studio Mic", groupId: "g1" },
      { kind: "videoinput", deviceId: "cam-1", label: "FaceTime HD", groupId: "g2" },
    ] as MediaDeviceInfo[]);

    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: Object.assign(new EventTarget(), { getUserMedia, enumerateDevices }),
    });

    function Child({ media }: { media: ReturnType<typeof useOwnedMeetingMedia> }) {
      const view = usePreJoinMedia(media);
      return (
        <div data-testid="state">
          {view.isLoadingDevices ? "loading" : `${view.cameraStatus.state}:${view.microphoneStatus.state}`}
        </div>
      );
    }

    function Harness() {
      const media = useOwnedMeetingMedia({ code: "strict-room" });
      return <Child media={media} />;
    }

    const root = createRoot(container);
    await act(async () => {
      root.render(
        <React.StrictMode>
          <Harness />
        </React.StrictMode>,
      );
    });

    // Wait for async probe + enumerateDevices microtasks to settle.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });

    expect(container.textContent).toBe("ready:ready");

    // Real unmount immediately stops live tracks.
    await act(async () => {
      root.unmount();
    });

    expect(createdTracks.length).toBeGreaterThan(0);
    for (const track of createdTracks) {
      expect(track.stop).toHaveBeenCalled();
    }
  });
});
