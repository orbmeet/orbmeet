import * as React from "react";
import { useCommittedRef } from "@orbmeet/ui/react";
import { ORB_NAME } from "@/modules/meetings/client/orb";

/** How long a question waits for the board, and Orb with it, to come up. */
const BOARD_OPEN_WAIT_MS = 20_000;

export type BoardAskState = "offered" | "opening" | null;

/**
 * Coordinates asking Orb when the board is closed: offers to open it, waits
 * for Orb to become reachable, then submits the saved question once ready.
 */
export function useOrbBoardAsk({
  orbReady,
  onSubmit,
  onTimeout,
}: {
  orbReady: boolean;
  onSubmit: () => Promise<void>;
  onTimeout: (message: string) => void;
}) {
  const [boardAsk, setBoardAsk] = React.useState<BoardAskState>(null);
  const submitRef = useCommittedRef(onSubmit);
  const timeoutRef = useCommittedRef(onTimeout);

  React.useEffect(() => {
    if (boardAsk !== "opening") return;
    if (orbReady) {
      setBoardAsk(null);
      void submitRef.current();
      return;
    }
    const timer = setTimeout(() => {
      setBoardAsk(null);
      timeoutRef.current(`${ORB_NAME} can't be reached right now. Try again in a moment.`);
    }, BOARD_OPEN_WAIT_MS);
    return () => clearTimeout(timer);
  }, [boardAsk, orbReady, submitRef, timeoutRef]);

  return { boardAsk, setBoardAsk };
}
