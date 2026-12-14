import { describe, expect, it } from "vitest";
import {
  buildWhiteboardConnectUrl,
  reconcileEditAccessRequestPending,
} from "./protocol.ts";

describe("protocol", () => {
  it("builds websocket connect url with token in fragment and preserves wss://", () => {
    const url = buildWhiteboardConnectUrl("https://app.example.com", "jwt-token");
    expect(url).toBe("wss://app.example.com/api/whiteboard/connect#token=jwt-token");
    const wssUrl = buildWhiteboardConnectUrl("wss://sync.example.com", "jwt-token");
    expect(wssUrl).toBe("wss://sync.example.com/api/whiteboard/connect#token=jwt-token");
  });

  it("reconciles pending edit access requests", () => {
    expect(reconcileEditAccessRequestPending(false, true)).toBe(true);
    expect(reconcileEditAccessRequestPending(true, true)).toBe(false);
    expect(reconcileEditAccessRequestPending(false, false)).toBe(false);
  });
});
