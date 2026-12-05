import { useEffect, useLayoutEffect, useState } from "react";

const useIsomorphicLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

/**
 * Returns a `Date.now()` value that updates on an interval, so components that
 * render relative timestamps ("12s ago", "5 min") stay accurate instead of
 * freezing at the value captured on first render. Pass `enabled={false}` to
 * stop the ticker when there's nothing time-sensitive on screen.
 */
export function useNow(intervalMs = 1000, enabled = true): number {
  const [now, setNow] = useState(() => Date.now());

  // Sync before paint when enabled turns on after a long idle period so the
  // user never sees a frame computed from a stale mount-time timestamp.
  useIsomorphicLayoutEffect(() => {
    if (!enabled) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(id);
  }, [intervalMs, enabled]);

  return now;
}
