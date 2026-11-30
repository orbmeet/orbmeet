import { useCallback, useEffect, useRef } from "react";

export function useAbortableImport() {
  const activeControllerRef = useRef<AbortController | null>(null);

  useEffect(() => () => {
    activeControllerRef.current?.abort();
    activeControllerRef.current = null;
  }, []);

  return useCallback(async <T,>(operation: (signal: AbortSignal) => Promise<T>) => {
    activeControllerRef.current?.abort();
    const controller = new AbortController();
    activeControllerRef.current = controller;
    try {
      return await operation(controller.signal);
    } finally {
      if (activeControllerRef.current === controller) {
        activeControllerRef.current = null;
      }
    }
  }, []);
}
