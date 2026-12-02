import { useEffect, useMemo, useState } from "react";
import type { Editor, TLShapeId } from "tldraw";
import type { WhiteboardPage } from "../pages/page-manager";
import {
  getBoardMathaticContext,
  getPageMathaticProblems,
  isPageFrameEmpty,
  type ActiveMathaticPaper,
  type MathaticShapeMeta,
} from "./mathatic-board-state";

export interface MathaticBoardState {
  currentPageFrameId: TLShapeId | null;
  currentPageProblems: MathaticShapeMeta[];
  isCurrentPageEmpty: boolean;
  placedProblemIds: ReadonlySet<string>;
  activePaper: ActiveMathaticPaper | null;
}

const EMPTY_SET: ReadonlySet<string> = new Set();

const EMPTY_STATE: MathaticBoardState = {
  currentPageFrameId: null,
  currentPageProblems: [],
  isCurrentPageEmpty: false,
  placedProblemIds: EMPTY_SET,
  activePaper: null,
};

/**
 * Tracks Mathatic problems placed on the whiteboard in real time (reacting to
 * local and synced remote shape changes).
 */
export function useMathaticBoardState(
  editor: Editor | null,
  pages: WhiteboardPage[],
  currentPage: number,
  enabled: boolean,
): MathaticBoardState {
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    if (!editor || !enabled) return;
    const unsubscribe = editor.store.listen(
      () => {
        setRevision((r) => r + 1);
      },
      { source: "all", scope: "document" },
    );
    return unsubscribe;
  }, [editor, enabled]);

  return useMemo(() => {
    if (!editor || !enabled || pages.length === 0) return EMPTY_STATE;
    // Reference revision so React recomputes when shapes change.
    void revision;

    const clampedIdx = Math.min(Math.max(0, currentPage - 1), pages.length - 1);
    const currentFrame = pages[clampedIdx];
    const currentPageProblems = getPageMathaticProblems(editor, currentFrame.id);
    const isCurrentPageEmpty = isPageFrameEmpty(editor, currentFrame.id);
    const { placedProblemIds, activePaper } = getBoardMathaticContext(editor, pages, currentPage);

    return {
      currentPageFrameId: currentFrame.id,
      currentPageProblems,
      isCurrentPageEmpty,
      placedProblemIds,
      activePaper,
    };
  }, [editor, enabled, pages, currentPage, revision]);
}
