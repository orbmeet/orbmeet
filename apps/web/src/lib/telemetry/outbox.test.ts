// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { postTelemetry, telemetryTabId } from "./outbox";

afterEach(() => {
  sessionStorage.clear();
  vi.restoreAllMocks();
});

describe("telemetryTabId", () => {
  it("persists one id across calls in sessionStorage", () => {
    const first = telemetryTabId();
    const second = telemetryTabId();

    expect(first).toBeTruthy();
    expect(second).toBe(first);
    expect(sessionStorage.getItem("orbmeet:telemetry-tab")).toBe(first);
  });

  it("falls back to a stable in-memory id when sessionStorage throws", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });

    const first = telemetryTabId();
    const second = telemetryTabId();

    expect(first).toBeTruthy();
    expect(second).toBe(first);
  });
});

describe("postTelemetry", () => {
  it("sends JSON with keepalive and swallows network failures", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("offline"));

    expect(() => postTelemetry("/api/telemetry", { kind: "test", count: 1 })).not.toThrow();
    expect(fetchSpy).toHaveBeenCalledWith("/api/telemetry", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "test", count: 1 }),
      keepalive: true,
    });
  });
});
