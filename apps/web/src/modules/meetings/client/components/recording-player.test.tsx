// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { RecordingPlayer } from "./recording-player";

const getRecordingPlaybackUrl = vi.fn();

vi.mock("@/modules/meetings/server/history/output-downloads.functions", () => ({
  getRecordingPlaybackUrl: (...args: unknown[]) => getRecordingPlaybackUrl(...args),
  getMeetingArtifactDownloadUrl: vi.fn(async () => ({ url: "https://r2.example/download" })),
}));

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  getRecordingPlaybackUrl.mockReset();
});

async function renderPlayer(artifactId = "art_1") {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <QueryClientProvider client={queryClient}>
        <RecordingPlayer artifactId={artifactId} seek={null} />
      </QueryClientProvider>,
    );
  });
  await vi.waitFor(() => {
    expect(container!.querySelector("video")).not.toBeNull();
  });
  return { container, queryClient };
}

describe("RecordingPlayer media error recovery", () => {
  it("refreshes the signed URL and restores playback position after a media error", async () => {
    getRecordingPlaybackUrl
      .mockResolvedValueOnce({ url: "https://r2.example/clip.mp4?sig=1" })
      .mockResolvedValueOnce({ url: "https://r2.example/clip.mp4?sig=2" });

    const { container } = await renderPlayer();
    const firstVideo = container.querySelector("video")!;
    expect(firstVideo.getAttribute("src")).toBe("https://r2.example/clip.mp4?sig=1");

    // Simulate playback reaching 125 seconds before the signed URL expires.
    Object.defineProperty(firstVideo, "currentTime", { value: 125, writable: true, configurable: true });
    await act(async () => {
      firstVideo.dispatchEvent(new Event("timeupdate"));
      firstVideo.dispatchEvent(new Event("error"));
    });

    await vi.waitFor(() => {
      expect(container.querySelector("video")?.getAttribute("src")).toBe("https://r2.example/clip.mp4?sig=2");
    });
    const refreshedVideo = container.querySelector("video")!;

    let restoredTime = 0;
    Object.defineProperty(refreshedVideo, "currentTime", {
      get: () => restoredTime,
      set: (value: number) => {
        restoredTime = value;
      },
      configurable: true,
    });
    await act(async () => {
      refreshedVideo.dispatchEvent(new Event("loadedmetadata"));
    });
    expect(restoredTime).toBe(125);
  });

  it("shows the download fallback when the refreshed URL also fails to play", async () => {
    getRecordingPlaybackUrl
      .mockResolvedValueOnce({ url: "https://r2.example/clip.mp4?sig=1" })
      .mockResolvedValueOnce({ url: "https://r2.example/clip.mp4?sig=2" });

    const { container } = await renderPlayer();
    const firstVideo = container.querySelector("video")!;
    await act(async () => {
      firstVideo.dispatchEvent(new Event("error"));
    });

    await vi.waitFor(() => {
      expect(container.querySelector("video")?.getAttribute("src")).toBe("https://r2.example/clip.mp4?sig=2");
    });
    await act(async () => {
      container.querySelector("video")!.dispatchEvent(new Event("error"));
    });

    expect(container.querySelector("video")).toBeNull();
    expect(container.textContent).toContain("This recording couldn't be played here.");
    expect(container.textContent).toContain("Download it instead");
  });

  it("allows another URL refresh after a recovered playback loads successfully", async () => {
    getRecordingPlaybackUrl
      .mockResolvedValueOnce({ url: "https://r2.example/clip.mp4?sig=1" })
      .mockResolvedValueOnce({ url: "https://r2.example/clip.mp4?sig=2" })
      .mockResolvedValueOnce({ url: "https://r2.example/clip.mp4?sig=3" });

    const { container } = await renderPlayer();
    await act(async () => {
      container.querySelector("video")!.dispatchEvent(new Event("error"));
    });
    await vi.waitFor(() => {
      expect(container.querySelector("video")?.getAttribute("src")).toBe("https://r2.example/clip.mp4?sig=2");
    });

    await act(async () => {
      container.querySelector("video")!.dispatchEvent(new Event("loadeddata"));
      container.querySelector("video")!.dispatchEvent(new Event("error"));
    });
    await vi.waitFor(() => {
      expect(container.querySelector("video")?.getAttribute("src")).toBe("https://r2.example/clip.mp4?sig=3");
    });
  });

  it("does not jump back to an already-consumed seek timestamp when the signed URL refreshes", async () => {
    getRecordingPlaybackUrl
      .mockResolvedValueOnce({ url: "https://r2.example/clip.mp4?sig=1" })
      .mockResolvedValueOnce({ url: "https://r2.example/clip.mp4?sig=2" });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    const seek = { seconds: 30, key: 1 };
    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <RecordingPlayer artifactId="art_seek" seek={seek} />
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(container!.querySelector("video")).not.toBeNull();
    });

    const firstVideo = container.querySelector("video")!;
    let currentTime = 0;
    Object.defineProperty(firstVideo, "currentTime", {
      get: () => currentTime,
      set: (value: number) => {
        currentTime = value;
      },
      configurable: true,
    });
    Object.defineProperty(firstVideo, "readyState", { value: 1, configurable: true });
    vi.spyOn(firstVideo, "play").mockResolvedValue();

    // Re-render with same seek prop? First mount already applied seek=30 on loadedmetadata.
    await act(async () => {
      firstVideo.dispatchEvent(new Event("loadedmetadata"));
    });
    // Advance playback to 120s and save position before the signed URL expires.
    currentTime = 120;
    await act(async () => {
      firstVideo.dispatchEvent(new Event("timeupdate"));
      firstVideo.dispatchEvent(new Event("error"));
    });

    await vi.waitFor(() => {
      expect(container!.querySelector("video")?.getAttribute("src")).toBe("https://r2.example/clip.mp4?sig=2");
    });
    const refreshedVideo = container.querySelector("video")!;
    let restoredTime = 0;
    Object.defineProperty(refreshedVideo, "currentTime", {
      get: () => restoredTime,
      set: (value: number) => {
        restoredTime = value;
      },
      configurable: true,
    });
    await act(async () => {
      refreshedVideo.dispatchEvent(new Event("loadedmetadata"));
    });
    expect(restoredTime).toBe(120);
  });
});
