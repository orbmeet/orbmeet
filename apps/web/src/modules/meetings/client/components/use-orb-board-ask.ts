import * as React from "react";
import { useCommittedRef } from "@orbmeet/ui/react";
import { ORB_NAME } from "@/modules/meetings/client/orb";

/** How long a question waits for the board, and Orb with it, to come up. */
const BOARD_OPEN_WAIT_MS = 20_000;

export interface PendingBoardAsk<TPayload> {
  state: "offered" | "opening";
  payload: TPayload;
}

/**
 * Coordinates asking Orb when the board is closed: captures the exact queued
 * Orb payload (including its originating thread), waits for Orb to become
 * reachable, then submits that saved payload once ready.
 */
export function useOrbBoardAsk<TPayload>({
  orbReady,
  onSubmitPayload,
  onTimeout,
}: {
  orbReady: boolean;
  onSubmitPayload: (payload: TPayload) => Promise<void>;
  onTimeout: (message: string, payload: TPayload) => void;
}) {
  const [pending, setPending] = React.useState<PendingBoardAsk<TPayload> | null>(null);
  const pendingRef = React.useRef<PendingBoardAsk<TPayload> | null>(null);
  const submitRef = useCommittedRef(onSubmitPayload);
  const timeoutRef = useCommittedRef(onTimeout);

  const offerBoardFor = React.useCallback((payload: TPayload) => {
    const next: PendingBoardAsk<TPayload> = { state: "offered", payload };
    pendingRef.current = next;
    setPending(next);
  }, []);

  const startOpeningBoard = React.useCallback(() => {
    setPending((current) => {
      if (!current) return null;
      const next: PendingBoardAsk<TPayload> = { ...current, state: "opening" };
      pendingRef.current = next;
      return next;
    });
  }, []);

  const clearBoardAsk = React.useCallback((predicate?: (payload: TPayload) => boolean) => {
    const current = pendingRef.current;
    if (!current) return;
    if (predicate && !predicate(current.payload)) return;
    pendingRef.current = null;
    setPending(null);
  }, []);

  const pendingState = pending?.state ?? null;
  React.useEffect(() => {
    if (pendingState !== "opening") return;
    if (orbReady) {
      const current = pendingRef.current;
      pendingRef.current = null;
      setPending(null);
      if (current !== null) {
        void submitRef.current(current.payload);
      }
      return;
    }
    const timer = setTimeout(() => {
      const current = pendingRef.current;
      pendingRef.current = null;
      setPending(null);
      if (current !== null) {
        timeoutRef.current(`${ORB_NAME} can't be reached right now. Try again in a moment.`, current.payload);
      }
    }, BOARD_OPEN_WAIT_MS);
    return () => clearTimeout(timer);
  }, [pendingState, orbReady, submitRef, timeoutRef]);

  return {
    pendingBoardAsk: pending,
    offerBoardFor,
    startOpeningBoard,
    clearBoardAsk,
  };
}
