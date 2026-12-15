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
  busy = false,
  onSubmitPayload,
  onTimeout,
}: {
  orbReady: boolean;
  /** True while another composer send is in flight; keeps the queued ask until idle. */
  busy?: boolean;
  onSubmitPayload: (payload: TPayload) => Promise<void>;
  onTimeout: (message: string, payload: TPayload) => void;
}) {
  const [pending, setPending] = React.useState<PendingBoardAsk<TPayload> | null>(null);
  const pendingRef = React.useRef<PendingBoardAsk<TPayload> | null>(null);
  const openingStartedAtRef = React.useRef<number | null>(null);
  const submitRef = useCommittedRef(onSubmitPayload);
  const timeoutRef = useCommittedRef(onTimeout);

  const offerBoardFor = React.useCallback((payload: TPayload) => {
    const next: PendingBoardAsk<TPayload> = { state: "offered", payload };
    pendingRef.current = next;
    openingStartedAtRef.current = null;
    setPending(next);
  }, []);

  const startOpeningBoard = React.useCallback(() => {
    setPending((current) => {
      if (!current) return null;
      const next: PendingBoardAsk<TPayload> = { ...current, state: "opening" };
      pendingRef.current = next;
      openingStartedAtRef.current = Date.now();
      return next;
    });
  }, []);

  const clearBoardAsk = React.useCallback((predicate?: (payload: TPayload) => boolean) => {
    const current = pendingRef.current;
    if (!current) return;
    if (predicate && !predicate(current.payload)) return;
    pendingRef.current = null;
    openingStartedAtRef.current = null;
    setPending(null);
  }, []);

  const pendingState = pending?.state ?? null;
  React.useEffect(() => {
    if (pendingState !== "opening") return;
    if (orbReady) {
      // Wait for any in-flight message send to finish before consuming the queued ask.
      if (busy) return;
      const current = pendingRef.current;
      pendingRef.current = null;
      openingStartedAtRef.current = null;
      setPending(null);
      if (current !== null) {
        void submitRef.current(current.payload);
      }
      return;
    }
    const startedAt = openingStartedAtRef.current ?? Date.now();
    openingStartedAtRef.current = startedAt;
    const remainingMs = Math.max(0, BOARD_OPEN_WAIT_MS - (Date.now() - startedAt));
    const timer = setTimeout(() => {
      const current = pendingRef.current;
      pendingRef.current = null;
      openingStartedAtRef.current = null;
      setPending(null);
      if (current !== null) {
        timeoutRef.current(`${ORB_NAME} can't be reached right now. Try again in a moment.`, current.payload);
      }
    }, remainingMs);
    return () => clearTimeout(timer);
  }, [pendingState, orbReady, busy, submitRef, timeoutRef]);

  return {
    pendingBoardAsk: pending,
    offerBoardFor,
    startOpeningBoard,
    clearBoardAsk,
  };
}
