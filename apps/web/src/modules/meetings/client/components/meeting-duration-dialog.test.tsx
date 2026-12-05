// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { MeetingDurationDialog } from "./meeting-duration-dialog";

let root: Root | null = null;

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
});

function mountDialog(props: React.ComponentProps<typeof MeetingDurationDialog>) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root!.render(<MeetingDurationDialog {...props} />));
  return {
    rerender(next: React.ComponentProps<typeof MeetingDurationDialog>) {
      act(() => root!.render(<MeetingDurationDialog {...next} />));
    },
  };
}

describe("MeetingDurationDialog", () => {
  it("animates the countdown across ticks and invokes extend and dismiss", () => {
    vi.useFakeTimers();
    try {
      const start = 1_000_000;
      vi.setSystemTime(start);
      const onExtend = vi.fn();
      const onDismiss = vi.fn();
      mountDialog({
        open: true,
        endsAtMs: start + 60_000,
        serverClockOffsetMs: 0,
        pending: false,
        onExtend,
        onDismiss,
      });

      const timer = document.body.querySelector('[role="timer"]');
      expect(timer?.getAttribute("aria-label")).toBe("60 seconds");
      expect(document.body.textContent).toContain("The call ends in");
      expect(document.body.textContent).toContain("60s");

      // Tick down to 59s -> both outgoing 60s (aria-hidden) and incoming 59s render for the roll transition.
      act(() => {
        vi.advanceTimersByTime(1_000);
      });
      expect(document.body.querySelector('[role="timer"]')?.getAttribute("aria-label")).toBe("59 seconds");
      expect(document.body.querySelector('[role="timer"] [aria-hidden="true"]')?.textContent).toBe("60s");

      const buttons = [...document.body.querySelectorAll("button")];
      const extendButton = buttons.find((b) => b.textContent?.includes("Extend by 10 min"));
      const dismissButton = buttons.find((b) => b.textContent?.includes("Not now"));
      expect(extendButton).toBeDefined();
      expect(dismissButton).toBeDefined();

      act(() => {
        extendButton!.click();
      });
      expect(onExtend).toHaveBeenCalledTimes(1);

      act(() => {
        dismissButton!.click();
      });
      expect(onDismiss).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("disables actions and shows Extending… while pending", () => {
    const start = Date.now();
    mountDialog({
      open: true,
      endsAtMs: start + 8_000,
      serverClockOffsetMs: 0,
      pending: true,
      onExtend: vi.fn(),
      onDismiss: vi.fn(),
    });

    const buttons = [...document.body.querySelectorAll("button")];
    const extendButton = buttons.find((b) => b.textContent?.includes("Extending…"));
    const dismissButton = buttons.find((b) => b.textContent?.includes("Not now"));
    expect(extendButton?.disabled).toBe(true);
    expect(dismissButton?.disabled).toBe(true);
  });

  it("shows exact remaining seconds on first open render after mounting closed", () => {
    vi.useFakeTimers();
    try {
      const mountTime = 1_000_000;
      vi.setSystemTime(mountTime);
      const endsAtMs = mountTime + 90 * 60_000;
      const dialog = mountDialog({
        open: false,
        endsAtMs,
        serverClockOffsetMs: 0,
        pending: false,
        onExtend: vi.fn(),
        onDismiss: vi.fn(),
      });

      // Advance 89 minutes while closed so a stale mount-time `useNow` would show ~5400s.
      vi.setSystemTime(mountTime + 89 * 60_000);
      dialog.rerender({
        open: true,
        endsAtMs,
        serverClockOffsetMs: 0,
        pending: false,
        onExtend: vi.fn(),
        onDismiss: vi.fn(),
      });

      expect(document.body.querySelector('[role="timer"]')?.getAttribute("aria-label")).toBe("60 seconds");
      expect(document.body.textContent).toContain("60s");
    } finally {
      vi.useRealTimers();
    }
  });
});
