import { useEffect, useRef, useState } from "react";
import type { ViewportBox } from "../camera/camera.ts";

export function useBoardViewport(initial: ViewportBox) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [viewport, setViewport] = useState(initial);
  const viewportRef = useRef(viewport);

  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const update = () => {
      const { width, height } = el.getBoundingClientRect();
      if (width <= 0 || height <= 0) return;
      if (width === viewportRef.current.width && height === viewportRef.current.height) return;
      viewportRef.current = { width, height };
      setViewport(viewportRef.current);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  return { rootRef, viewport, viewportRef };
}
