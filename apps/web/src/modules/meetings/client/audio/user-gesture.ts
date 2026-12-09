/**
 * Events that carry real user activation, required by WebKit and Chromium for
 * audio/video playback unlock and privileged capture.
 *
 * - Mouse: `pointerdown` (mouse only) and `click` (covers assistive tech like
 *   VoiceOver / Switch Control that dispatch `click` without pointer events).
 * - Touch / pen: `pointerup` (non-mouse) and `touchend` — touch `pointerdown`
 *   carries no activation on WebKit.
 * - Keyboard: `keydown` excluding Escape and modifier-only keys (which do not
 *   grant activation in WebKit and would otherwise burn the one-shot listener
 *   on Cmd+Tab).
 * - Only `event.isTrusted` events count so synthetic script events never
 *   consume the listener.
 */
const GESTURE_EVENTS = ["pointerdown", "pointerup", "touchend", "click", "keydown"] as const;

const NON_ACTIVATING_KEYS = new Set([
  "Escape",
  "Shift",
  "Control",
  "Alt",
  "Meta",
  "CapsLock",
  "Tab",
]);

function isActivationTriggering(event: Event): boolean {
  if ("isTrusted" in event && event.isTrusted === false) return false;
  switch (event.type) {
    case "keydown":
      return !NON_ACTIVATING_KEYS.has((event as KeyboardEvent).key);
    case "pointerdown":
      return (event as PointerEvent).pointerType === "mouse";
    case "pointerup":
      return (event as PointerEvent).pointerType !== "mouse";
    case "touchend":
    case "click":
      return true;
    default:
      return false;
  }
}

/** Runs `handler` once, inside the next trusted user gesture anywhere on the page. */
export function onNextUserGesture(handler: () => void): () => void {
  if (typeof window === "undefined") return () => {};

  const fire = (event: Event) => {
    if (!isActivationTriggering(event)) return;
    dispose();
    handler();
  };
  const dispose = () => {
    for (const type of GESTURE_EVENTS) {
      window.removeEventListener(type, fire, { capture: true });
    }
  };

  for (const type of GESTURE_EVENTS) {
    window.addEventListener(type, fire, { capture: true, passive: true });
  }
  return dispose;
}
