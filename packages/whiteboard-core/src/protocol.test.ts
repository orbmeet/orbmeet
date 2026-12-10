import { describe, expect, it } from "vitest";
import {
  buildWhiteboardConnectUrl,
  reconcileEditAccessRequestPending,
  WHITEBOARD_SYNC_ROUTES,
  whiteboardSyncUrl,
} from "./protocol.ts";

describe("protocol", () => {
  it("builds websocket connect url with token in fragment", () => {
    const url = buildWhiteboardConnectUrl("https://wb.example.com", "jwt-token");
    expect(url).toBe("wss://wb.example.com/connect#token=jwt-token");
    expect(whiteboardSyncUrl("http://127.0.0.1:8787", WHITEBOARD_SYNC_ROUTES.health)).toBe(
      "http://127.0.0.1:8787/health",
    );
  });

  it("reconciles pending edit access requests", () => {
    expect(reconcileEditAccessRequestPending(false, true)).toBe(true);
    expect(reconcileEditAccessRequestPending(true, true)).toBe(false);
    expect(reconcileEditAccessRequestPending(false, false)).toBe(false);
  });
});
