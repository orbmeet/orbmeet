import { useLayoutEffect, useRef } from "react";

/**
 * Reports the controls' rendered height as it changes, and null while they are
 * not `measured`. Rounded, so subpixel layout noise does not move the camera.
 */
export function useControlsHeight(
  measured: boolean,
  onChange: ((heightPx: number | null) => void) | undefined,
) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!onChange) return;
    const element = ref.current;
    if (!measured || !element) {
      onChange(null);
      return;
    }
    const report = () => onChange(Math.round(element.getBoundingClientRect().height));
    report();
    if (typeof ResizeObserver === "undefined") return () => onChange(null);
    const observer = new ResizeObserver(report);
    observer.observe(element);
    return () => {
      observer.disconnect();
      onChange(null);
    };
  }, [measured, onChange]);
  return ref;
}
