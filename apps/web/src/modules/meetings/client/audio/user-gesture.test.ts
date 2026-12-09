// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { onNextUserGesture } from "./user-gesture";

/**
 * jsdom makes `Event.isTrusted` non-configurable and always `false` for
 * `dispatchEvent`, so we capture the window listeners to deliver trusted
 * events while also verifying real untrusted `window.dispatchEvent` calls are
 * ignored.
 */
function captureWindowListeners() {
  const listeners = new Map<string, Set<EventListener>>();
  const addSpy = vi.spyOn(window, "addEventListener").mockImplementation((type, listener) => {
    if (typeof listener !== "function") return;
    const bucket = listeners.get(type) ?? new Set();
    bucket.add(listener);
    listeners.set(type, bucket);
  });
  const removeSpy = vi.spyOn(window, "removeEventListener").mockImplementation((type, listener) => {
    if (typeof listener !== "function") return;
    listeners.get(type)?.delete(listener);
  });

  const emitTrusted = (event: Partial<Event> & { type: string; pointerType?: string; key?: string }) => {
    const payload = { isTrusted: true, ...event } as unknown as Event;
    for (const listener of Array.from(listeners.get(event.type) ?? [])) {
      listener(payload);
    }
  };

  const restore = () => {
    addSpy.mockRestore();
    removeSpy.mockRestore();
  };

  return { emitTrusted, listeners, restore };
}

describe("onNextUserGesture", () => {
  let dispose: () => void = () => {};
  let restore: () => void = () => {};
  afterEach(() => {
    dispose();
    dispose = () => {};
    restore();
    restore = () => {};
  });

  it("waits for the end of a tap, where touch carries activation", () => {
    const harness = captureWindowListeners();
    restore = harness.restore;
    const handler = vi.fn();
    dispose = onNextUserGesture(handler);

    harness.emitTrusted({ type: "pointerdown", pointerType: "touch" });
    expect(handler).not.toHaveBeenCalled();

    harness.emitTrusted({ type: "pointerup", pointerType: "touch" });
    expect(handler).toHaveBeenCalledTimes(1);

    harness.emitTrusted({ type: "touchend" });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("takes a mouse press at once", () => {
    const harness = captureWindowListeners();
    restore = harness.restore;
    const handler = vi.fn();
    dispose = onNextUserGesture(handler);

    harness.emitTrusted({ type: "pointerdown", pointerType: "mouse" });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("passes over Escape and modifier-only keys, which carry no activation", () => {
    const harness = captureWindowListeners();
    restore = harness.restore;
    const handler = vi.fn();
    dispose = onNextUserGesture(handler);

    for (const key of ["Escape", "Shift", "Control", "Alt", "Meta", "CapsLock", "Tab"]) {
      harness.emitTrusted({ type: "keydown", key });
    }
    expect(handler).not.toHaveBeenCalled();

    harness.emitTrusted({ type: "keydown", key: "a" });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("ignores untrusted synthetic events so they do not waste the one-shot listener", () => {
    const handler = vi.fn();
    dispose = onNextUserGesture(handler);

    window.dispatchEvent(Object.assign(new Event("pointerdown"), { pointerType: "mouse" }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    window.dispatchEvent(new Event("click"));
    expect(handler).not.toHaveBeenCalled();
    dispose();

    const harness = captureWindowListeners();
    restore = harness.restore;
    dispose = onNextUserGesture(handler);
    harness.emitTrusted({ type: "click" });
    expect(handler).toHaveBeenCalledTimes(1);
  });
});
