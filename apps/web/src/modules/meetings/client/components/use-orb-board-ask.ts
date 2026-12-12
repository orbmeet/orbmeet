import * as React from "react";
import { useCommittedRef } from "@orbmeet/ui/react";
import { ORB_NAME } from "@/modules/meetings/client/orb";

/** How long a question waits for the board, and Orb with it, to come up. */
const BOARD_OPEN_WAIT_MS = 20_000;

export type BoardAskState = "offered" | "opening" | null;

/**
 * Coordinates asking Orb when the board is closed: captures the exact queued
 * Orb payload (never reading the live composer draft later), waits for Orb to
 * become reachable, then submits that saved payload once ready.
 */
export function useOrbBoardAsk<TPayload>({
  orbReady,
  onSubmitPayload,
  onTimeout,
}: {
  orbReady: boolean;
  onSubmitPayload: (payload: TPayload) => Promise<void>;
  onTimeout: (message: string) => void;
}) {
  const [boardAsk, setBoardAsk] = React.useState<BoardAskState>(null);
  const pendingPayloadRef = React.useRef<TPayload | null>(null);
  const submitRef = useCommittedRef(onSubmitPayload);
  const timeoutRef = useCommittedRef(onTimeout);

  const offerBoardFor = React.useCallback((payload: TPayload) => {
    pendingPayloadRef.current = payload;
    setBoardAsk("offered");
  }, []);

  const clearBoardAsk = React.useCallback(() => {
    pendingPayloadRef.current = null;
    setBoardAsk(null);
  }, []);

  React.useEffect(() => {
    if (boardAsk !== "opening") return;
    if (orbReady) {
      const payload = pendingPayloadRef.current;
      pendingPayloadRef.current = null;
      setBoardAsk(null);
      if (payload !== null) {
        void submitRef.current(payload);
      }
      return;
    }
    const timer = setTimeout(() => {
      pendingPayloadRef.current = null;
      setBoardAsk(null);
      timeoutRef.current(`${ORB_NAME} can't be reached right now. Try again in a moment.`);
    }, BOARD_OPEN_WAIT_MS);
    return () => clearTimeout(timer);
  }, [boardAsk, orbReady, submitRef, timeoutRef]);

  return { boardAsk, setBoardAsk, offerBoardFor, clearBoardAsk };
}
