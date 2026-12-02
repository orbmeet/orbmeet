// @vitest-environment jsdom

import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { encodeBase64Url as base64urlEncode } from "@orbmeet/primitives";
import { RecorderWhiteboard } from "./recorder-whiteboard";

const connect = vi.hoisted(() => ({
  getWebSocketUri: null as ((attempt: { tokenRejected: boolean }) => Promise<string>) | null,
  onConnectionStatusChange: null as ((status: "online" | "offline") => void) | null,
}));

vi.mock("./synced-whiteboard", () => ({
  SyncedWhiteboard: ({
    token,
    getWebSocketUri,
    onConnectionStatusChange,
  }: {
    token: string;
    getWebSocketUri: (attempt: { tokenRejected: boolean }) => Promise<string>;
    onConnectionStatusChange?: (status: "online" | "offline") => void;
  }) => {
    connect.getWebSocketUri = getWebSocketUri;
    connect.onConnectionStatusChange = onConnectionStatusChange ?? null;
    return <div data-testid="recorder-whiteboard">{token}</div>;
  },
}));

function jwtExpiringAt(expiresAt: number, marker: string) {
  const payload = base64urlEncode(
    new TextEncoder().encode(JSON.stringify({ exp: expiresAt / 1000, marker })),
  );
  return `header.${payload}.signature`;
}

function authResponse(
  token: string,
  documentId = "wb_1",
  whiteboardUrl = "https://whiteboard.example.com",
) {
  return {
    ok: true,
    json: async () => ({
      token,
      whiteboardUrl,
      documentId,
    }),
  } as Response;
}

// The auth endpoint is host-supplied; nothing in the package may embed a
// default route, so the test uses a URL that only the host could provide.
const RECORDER_AUTH_URL = "https://api.example.test/whiteboard/recorder-auth";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("RecorderWhiteboard auth refresh", () => {
  it("keeps a valid recorder session mounted and retries a transient proactive refresh", async () => {
    const now = new Date("2026-08-23T10:00:00.000Z");
    vi.useFakeTimers({ now });
    const initialToken = jwtExpiringAt(now.getTime() + 120_000, "initial");
    const refreshedToken = jwtExpiringAt(now.getTime() + 300_000, "refreshed");
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(authResponse(initialToken))
      .mockRejectedValueOnce(new Error("temporary auth service failure"))
      .mockResolvedValueOnce(authResponse(refreshedToken));
    vi.stubGlobal("fetch", fetchMock);
    const onStatusChange = vi.fn();

    render(
      <RecorderWhiteboard
        capabilities={{
          reduceRasterMemory: false,
          disableCoalescedPointerEvents: false,
        }}
        whiteboardUrl="https://whiteboard.example.com"
        recorderToken="recorder-token"
        whiteboardId="wb_1"
        recorderAuthUrl={RECORDER_AUTH_URL}
        onStatusChange={onStatusChange}
      />,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fetchMock).toHaveBeenCalledWith(
      RECORDER_AUTH_URL,
      expect.objectContaining({ method: "POST" }),
    );
    expect(screen.getByTestId("recorder-whiteboard").textContent).toBe(initialToken);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId("recorder-whiteboard").textContent).toBe(initialToken);
    expect(onStatusChange).not.toHaveBeenCalledWith("error");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(screen.getByTestId("recorder-whiteboard").textContent).toBe(refreshedToken);
    expect(onStatusChange).not.toHaveBeenCalledWith("error");
  });

  it("reconnects with the token it holds, but mints a new one once the server rejected it", async () => {
    const now = new Date("2026-08-23T10:00:00.000Z");
    vi.useFakeTimers({ now });
    const held = jwtExpiringAt(now.getTime() + 3_600_000, "held");
    const reminted = jwtExpiringAt(now.getTime() + 3_600_000, "reminted");
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(authResponse(held))
      .mockResolvedValueOnce(authResponse(reminted));
    vi.stubGlobal("fetch", fetchMock);

    render(
      <RecorderWhiteboard
        capabilities={{ reduceRasterMemory: false, disableCoalescedPointerEvents: false }}
        whiteboardUrl="https://whiteboard.example.com"
        recorderToken="recorder-token"
        whiteboardId="wb_1"
        recorderAuthUrl={RECORDER_AUTH_URL}
      />,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    // A dropped connection reuses a token with an hour left.
    await expect(connect.getWebSocketUri!({ tokenRejected: false })).resolves.toContain(held);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // A rejected one is never resent.
    let uri = "";
    await act(async () => {
      uri = await connect.getWebSocketUri!({ tokenRejected: true });
    });
    expect(uri).toContain(reminted);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("follows the meeting to the board it presents now", async () => {
    const now = new Date("2026-08-23T10:00:00.000Z");
    vi.useFakeTimers({ now });
    const first = jwtExpiringAt(now.getTime() + 3_600_000, "first");
    const second = jwtExpiringAt(now.getTime() + 3_600_000, "second");
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(authResponse(first, "wb_1"))
      .mockResolvedValueOnce(authResponse(second, "wb_2"));
    vi.stubGlobal("fetch", fetchMock);
    const props = {
      capabilities: { reduceRasterMemory: false, disableCoalescedPointerEvents: false },
      whiteboardUrl: "https://whiteboard.example.com",
      recorderToken: "recorder-token",
      recorderAuthUrl: RECORDER_AUTH_URL,
    };

    const { rerender } = render(<RecorderWhiteboard {...props} whiteboardId="wb_1" />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByTestId("recorder-whiteboard").textContent).toBe(first);

    rerender(<RecorderWhiteboard {...props} whiteboardId="wb_2" />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId("recorder-whiteboard").textContent).toBe(second);
  });

  it("remints and switches whiteboardUrl on non-auth disconnect after coming online (failover)", async () => {
    const now = new Date("2026-08-23T10:00:00.000Z");
    vi.useFakeTimers({ now });
    const oldToken = jwtExpiringAt(now.getTime() + 3_600_000, "node-a");
    const newToken = jwtExpiringAt(now.getTime() + 3_600_000, "node-b");
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(authResponse(oldToken, "wb_1", "https://node-a.whiteboard.example"))
      .mockResolvedValueOnce(authResponse(newToken, "wb_1", "https://node-b.whiteboard.example"));
    vi.stubGlobal("fetch", fetchMock);

    render(
      <RecorderWhiteboard
        capabilities={{ reduceRasterMemory: false, disableCoalescedPointerEvents: false }}
        whiteboardUrl="https://node-a.whiteboard.example"
        recorderToken="recorder-token"
        whiteboardId="wb_1"
        recorderAuthUrl={RECORDER_AUTH_URL}
      />,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    // Socket comes online, then drops (e.g. TCP reset during node failover).
    connect.onConnectionStatusChange?.("online");
    connect.onConnectionStatusChange?.("offline");

    let uri = "";
    await act(async () => {
      uri = await connect.getWebSocketUri!({ tokenRejected: false });
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(uri).toContain("node-b.whiteboard.example");
    expect(uri).toContain(newToken);
  });

  it("retries with backoff after a transient 503 during a board switch", async () => {
    const now = new Date("2026-08-23T10:00:00.000Z");
    vi.useFakeTimers({ now });
    const first = jwtExpiringAt(now.getTime() + 3_600_000, "first");
    const second = jwtExpiringAt(now.getTime() + 3_600_000, "second");
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(authResponse(first, "wb_1"))
      .mockResolvedValueOnce({ ok: false, status: 503 })
      .mockResolvedValueOnce(authResponse(second, "wb_2"));
    vi.stubGlobal("fetch", fetchMock);
    const props = {
      capabilities: { reduceRasterMemory: false, disableCoalescedPointerEvents: false },
      whiteboardUrl: "https://whiteboard.example.com",
      recorderToken: "recorder-token",
      recorderAuthUrl: RECORDER_AUTH_URL,
    };

    const { rerender } = render(<RecorderWhiteboard {...props} whiteboardId="wb_1" />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    rerender(<RecorderWhiteboard {...props} whiteboardId="wb_2" />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    // First follow attempt failed with 503.
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId("recorder-whiteboard").textContent).toBe(first);

    // Retries after 500ms backoff and switches to wb_2.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(screen.getByTestId("recorder-whiteboard").textContent).toBe(second);
  });

  it("backs off instead of spinning at 0ms when refreshAuth returns a stale documentId", async () => {
    const now = new Date("2026-08-23T10:00:00.000Z");
    vi.useFakeTimers({ now });
    const stale1 = jwtExpiringAt(now.getTime() + 3_600_000, "stale1");
    const stale2 = jwtExpiringAt(now.getTime() + 3_600_000, "stale2");
    const stale3 = jwtExpiringAt(now.getTime() + 3_600_000, "stale3");
    const switched = jwtExpiringAt(now.getTime() + 3_600_000, "switched");
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(authResponse(stale1, "wb_1"))
      .mockResolvedValueOnce(authResponse(stale2, "wb_1"))
      .mockResolvedValueOnce(authResponse(stale3, "wb_1"))
      .mockResolvedValueOnce(authResponse(switched, "wb_2"));
    vi.stubGlobal("fetch", fetchMock);
    const props = {
      capabilities: { reduceRasterMemory: false, disableCoalescedPointerEvents: false },
      whiteboardUrl: "https://whiteboard.example.com",
      recorderToken: "recorder-token",
      recorderAuthUrl: RECORDER_AUTH_URL,
    };

    const { rerender } = render(<RecorderWhiteboard {...props} whiteboardId="wb_1" />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    rerender(<RecorderWhiteboard {...props} whiteboardId="wb_2" />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    // Only 1 follow attempt fired immediately (not all 3 at 0ms).
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // 499ms later: still waiting for 500ms backoff.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(499);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // At 500ms: second follow attempt fires (returns stale wb_1 again).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);

    // Next backoff is 1000ms.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(999);
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(screen.getByTestId("recorder-whiteboard").textContent).toBe(switched);
  });
});
