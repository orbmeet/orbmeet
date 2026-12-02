import { useCallback, useEffect, useRef } from "react";

export function useAbortableImport() {
  const activeControllerRef = useRef<AbortController | null>(null);

  const abort = useCallback(() => {
    activeControllerRef.current?.abort();
    activeControllerRef.current = null;
  }, []);

  useEffect(() => abort, [abort]);

  const run = useCallback(async <T,>(operation: (signal: AbortSignal) => Promise<T>) => {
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

  return { run, abort };
}
