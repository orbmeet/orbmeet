// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { useMeetingEntry } from "./use-meeting-entry";

vi.mock("@/app/rpc/meeting-join.functions", () => ({
  joinMeeting: vi.fn(),
}));
vi.mock("@/modules/meetings/server/runtime/live.functions", () => ({
  releaseMeetingAccess: vi.fn(async () => undefined),
}));

let root: Root | null = null;
beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
});

describe("useMeetingEntry bfcache pageshow listener (N2-6/C5)", () => {
  it("calls session.pageRestoredFromBfcache() on persisted pageshow and ignores non-persisted pageshow", () => {
    let latest: ReturnType<typeof useMeetingEntry> | null = null;
    function Probe() {
      latest = useMeetingEntry({ code: "abc-defg-hij", authenticatedUserName: "Ada" });
      return null;
    }

    root = createRoot(document.createElement("div"));
    act(() => root!.render(<Probe />));

    const spy = vi.spyOn(latest!.session, "pageRestoredFromBfcache");

    // Normal initial load pageshow (persisted: false) must not trigger bfcache recovery.
    const normalShow = new Event("pageshow");
    Object.defineProperty(normalShow, "persisted", { value: false });
    act(() => {
      window.dispatchEvent(normalShow);
    });
    expect(spy).not.toHaveBeenCalled();

    // Returning from bfcache (persisted: true) must invoke pageRestoredFromBfcache().
    const bfcacheShow = new Event("pageshow");
    Object.defineProperty(bfcacheShow, "persisted", { value: true });
    act(() => {
      window.dispatchEvent(bfcacheShow);
    });
    expect(spy).toHaveBeenCalledTimes(1);
  });
});
