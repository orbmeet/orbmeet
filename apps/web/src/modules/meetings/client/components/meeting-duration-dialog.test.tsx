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
    const onExtend = vi.fn();
    const onDismiss = vi.fn();
    const { rerender } = mountDialog({
      open: true,
      remainingSeconds: 60,
      remainingFraction: 1,
      pending: false,
      onExtend,
      onDismiss,
    });

    const timer = document.body.querySelector('[role="timer"]');
    expect(timer?.getAttribute("aria-label")).toBe("60 seconds");
    expect(document.body.textContent).toContain("The call ends in");
    expect(document.body.textContent).toContain("60s");

    // Tick down to 59s -> both outgoing 60s (aria-hidden) and incoming 59s render for the roll transition.
    rerender({
      open: true,
      remainingSeconds: 59,
      remainingFraction: 59 / 60,
      pending: false,
      onExtend,
      onDismiss,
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
  });

  it("disables actions and shows Extending… while pending", () => {
    mountDialog({
      open: true,
      remainingSeconds: 8,
      remainingFraction: 8 / 60,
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
});
