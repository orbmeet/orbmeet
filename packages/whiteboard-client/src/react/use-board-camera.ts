import { useCallback, useEffect, useRef, useState } from "react";
import type { CameraState } from "../camera/camera.ts";

/**
 * Manages the board camera state, synchronous ref mirror, fit-zoom tracking,
 * and reduced-motion-aware cubic ease-out transitions.
 */
export function useBoardCamera(initial: CameraState = { panX: 40, panY: 56, zoom: 1 }) {
  const [camera, setCamera] = useState<CameraState>(initial);
  const cameraRef = useRef<CameraState>(camera);
  const cameraTargetRef = useRef<CameraState>(camera);
  const cameraAnimRafRef = useRef<number | null>(null);
  const isFitZoomRef = useRef(true);

  const cancelCameraAnimation = useCallback(() => {
    if (cameraAnimRafRef.current !== null) {
      cancelAnimationFrame(cameraAnimRafRef.current);
      cameraAnimRafRef.current = null;
    }
  }, []);

  const setCameraImmediate = useCallback(
    (next: CameraState | ((curr: CameraState) => CameraState)) => {
      cancelCameraAnimation();
      // Update refs synchronously so multiple wheel/pinch events arriving before
      // the next React render accumulate against the latest camera state.
      const resolved = typeof next === "function" ? next(cameraRef.current) : next;
      cameraRef.current = resolved;
      cameraTargetRef.current = resolved;
      setCamera(resolved);
    },
    [cancelCameraAnimation],
  );

  const animateCameraTo = useCallback(
    (computeTarget: (from: CameraState) => CameraState) => {
      const target = computeTarget(cameraTargetRef.current);
      cameraTargetRef.current = target;
      const start = cameraRef.current;
      const dx = target.panX - start.panX;
      const dy = target.panY - start.panY;
      const dz = target.zoom - start.zoom;
      const reducedMotion = typeof window !== "undefined"
        && typeof window.matchMedia === "function"
        && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      if (
        reducedMotion
        || typeof requestAnimationFrame !== "function"
        || (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5 && Math.abs(dz) < 0.001)
      ) {
        cancelCameraAnimation();
        cameraRef.current = target;
        setCamera(target);
        return;
      }
      cancelCameraAnimation();
      const durationMs = 220;
      const startedAt = performance.now();
      const step = (now: number) => {
        const progress = Math.min(1, (now - startedAt) / durationMs);
        const eased = 1 - (1 - progress) ** 3;
        const next: CameraState = progress >= 1
          ? target
          : {
            panX: start.panX + dx * eased,
            panY: start.panY + dy * eased,
            zoom: start.zoom + dz * eased,
          };
        cameraRef.current = next;
        setCamera(next);
        if (progress < 1) {
          cameraAnimRafRef.current = requestAnimationFrame(step);
        } else {
          cameraAnimRafRef.current = null;
        }
      };
      cameraAnimRafRef.current = requestAnimationFrame(step);
    },
    [cancelCameraAnimation],
  );

  useEffect(() => {
    cameraRef.current = camera;
  }, [camera]);

  useEffect(() => () => {
    cancelCameraAnimation();
  }, [cancelCameraAnimation]);

  return {
    camera,
    cameraRef,
    isFitZoomRef,
    setCameraImmediate,
    animateCameraTo,
  };
}
