import { afterEach, describe, expect, it, vi } from "vitest";
import { sendLeaveKeepalive } from "./leave-keepalive";

describe("sendLeaveKeepalive", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("posts the connection ids to /api/meetings/leave with keepalive and same-origin credentials", () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);

    sendLeaveKeepalive("meeting_1", "connection_1");

    expect(fetchMock).toHaveBeenCalledWith("/api/meetings/leave", {
      method: "POST",
      credentials: "same-origin",
      keepalive: true,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ meetingId: "meeting_1", connectionId: "connection_1" }),
    });
  });
});
