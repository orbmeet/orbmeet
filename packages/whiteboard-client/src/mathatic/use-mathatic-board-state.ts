import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Editor, RecordsDiff, TLRecord, TLShapeId } from "tldraw";
import { changeTouchesPageFrames } from "@orbmeet/whiteboard-core/page-frame-model";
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
const EMPTY_PROBLEMS: MathaticShapeMeta[] = [];

const EMPTY_STATE: MathaticBoardState = {
  currentPageFrameId: null,
  currentPageProblems: EMPTY_PROBLEMS,
  isCurrentPageEmpty: false,
  placedProblemIds: EMPTY_SET,
  activePaper: null,
};

function hasMathaticMeta(record: TLRecord): boolean {
  if (record.typeName !== "shape") return false;
  const meta = record.meta as Record<string, unknown> | undefined;
  return Boolean(meta && typeof meta === "object" && meta.mathatic != null);
}

function areMathaticShapeMetasEqual(a: MathaticShapeMeta, b: MathaticShapeMeta): boolean {
  if (a === b) return true;
  return (
    a.v === b.v &&
    a.problemId === b.problemId &&
    a.paperId === b.paperId &&
    a.paperTitleEn === b.paperTitleEn &&
    a.paperTitleBn === b.paperTitleBn &&
    a.sittingEn === b.sittingEn &&
    a.sittingBn === b.sittingBn &&
    a.year === b.year &&
    a.round === b.round &&
    a.category === b.category &&
    a.number === b.number &&
    a.lang === b.lang &&
    a.part === b.part &&
    a.hasAnswer === b.hasAnswer &&
    a.hasSolution === b.hasSolution &&
    a.url === b.url
  );
}

function areActivePapersEqual(
  a: ActiveMathaticPaper | null,
  b: ActiveMathaticPaper | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.paperId === b.paperId &&
    a.paperTitleEn === b.paperTitleEn &&
    a.paperTitleBn === b.paperTitleBn &&
    a.sittingEn === b.sittingEn &&
    a.sittingBn === b.sittingBn &&
    a.year === b.year &&
    a.round === b.round &&
    a.category === b.category &&
    a.lang === b.lang &&
    a.lastNumber === b.lastNumber
  );
}

function reconcileStringSet(
  prev: ReadonlySet<string>,
  next: ReadonlySet<string>,
): ReadonlySet<string> {
  if (prev === next) return prev;
  if (next.size === 0) return EMPTY_SET;
  if (prev.size !== next.size) return next;
  for (const id of next) {
    if (!prev.has(id)) return next;
  }
  return prev;
}

function reconcileProblems(
  prev: MathaticShapeMeta[],
  next: MathaticShapeMeta[],
): MathaticShapeMeta[] {
  if (next.length === 0) return EMPTY_PROBLEMS;
  if (
    prev.length === next.length &&
    prev.every((item, idx) => areMathaticShapeMetasEqual(item, next[idx]))
  ) {
    return prev;
  }
  const prevById = new Map<string, MathaticShapeMeta>();
  for (const item of prev) {
    prevById.set(item.problemId, item);
  }
  return next.map((item) => {
    const existing = prevById.get(item.problemId);
    return existing && areMathaticShapeMetasEqual(existing, item) ? existing : item;
  });
}

function reconcileMathaticBoardState(
  prev: MathaticBoardState,
  next: MathaticBoardState,
): MathaticBoardState {
  if (prev === next) return prev;
  const placedProblemIds = reconcileStringSet(prev.placedProblemIds, next.placedProblemIds);
  const currentPageProblems = reconcileProblems(prev.currentPageProblems, next.currentPageProblems);
  const activePaper = areActivePapersEqual(prev.activePaper, next.activePaper)
    ? prev.activePaper
    : next.activePaper;

  if (
    prev.currentPageFrameId === next.currentPageFrameId &&
    prev.isCurrentPageEmpty === next.isCurrentPageEmpty &&
    placedProblemIds === prev.placedProblemIds &&
    currentPageProblems === prev.currentPageProblems &&
    activePaper === prev.activePaper
  ) {
    return prev;
  }

  return {
    currentPageFrameId: next.currentPageFrameId,
    currentPageProblems,
    isCurrentPageEmpty: next.isCurrentPageEmpty,
    placedProblemIds,
    activePaper,
  };
}

function computeMathaticBoardState(
  editor: Editor | null,
  pages: WhiteboardPage[],
  currentPage: number,
  enabled: boolean,
): MathaticBoardState {
  if (!editor || !enabled || pages.length === 0) return EMPTY_STATE;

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
}

/**
 * Fast-path document diff check: skips unrelated high-frequency traffic
 * (e.g., 60–120Hz pen stroke updates) without walking the board or re-rendering.
 */
function mightAffectMathaticBoardState(
  changes: RecordsDiff<TLRecord>,
  current: MathaticBoardState,
): boolean {
  if (changeTouchesPageFrames(changes)) return true;

  const frameId = current.currentPageFrameId;

  for (const record of Object.values(changes.added)) {
    if (record.typeName !== "shape") continue;
    if (hasMathaticMeta(record)) return true;
    // Adding a non-Mathatic shape can only flip emptiness when the current page was empty.
    if (current.isCurrentPageEmpty && frameId !== null && record.parentId === frameId) {
      return true;
    }
  }

  for (const record of Object.values(changes.removed)) {
    if (record.typeName !== "shape") continue;
    if (hasMathaticMeta(record)) return true;
    // Removing a non-Mathatic shape can only flip emptiness when the current page was non-empty.
    if (!current.isCurrentPageEmpty && frameId !== null && record.parentId === frameId) {
      return true;
    }
  }

  for (const [prev, next] of Object.values(changes.updated)) {
    if (prev.typeName !== "shape" || next.typeName !== "shape") continue;
    const prevMathatic = hasMathaticMeta(prev);
    const nextMathatic = hasMathaticMeta(next);
    if (prevMathatic || nextMathatic) {
      if (
        prevMathatic !== nextMathatic ||
        prev.parentId !== next.parentId ||
        prev.index !== next.index ||
        prev.meta !== next.meta
      ) {
        return true;
      }
      continue;
    }
    if (prev.parentId !== next.parentId && frameId !== null) {
      if (prev.parentId === frameId && !current.isCurrentPageEmpty) return true;
      if (next.parentId === frameId && current.isCurrentPageEmpty) return true;
    }
  }

  return false;
}

/**
 * Tracks Mathatic problems placed on the whiteboard in real time (reacting to
 * local and synced remote shape changes) while keeping referential stability
 * and avoiding root re-renders on unrelated drawing traffic.
 */
export function useMathaticBoardState(
  editor: Editor | null,
  pages: WhiteboardPage[],
  currentPage: number,
  enabled: boolean,
): MathaticBoardState {
  const [state, setState] = useState<MathaticBoardState>(() =>
    reconcileMathaticBoardState(
      EMPTY_STATE,
      computeMathaticBoardState(editor, pages, currentPage, enabled),
    ),
  );
  const snapshotRef = useRef<MathaticBoardState>(state);
  const paramsRef = useRef({ editor, pages, currentPage, enabled });

  useLayoutEffect(() => {
    paramsRef.current = { editor, pages, currentPage, enabled };
    const next = computeMathaticBoardState(editor, pages, currentPage, enabled);
    const reconciled = reconcileMathaticBoardState(snapshotRef.current, next);
    if (reconciled === snapshotRef.current) return;
    snapshotRef.current = reconciled;
    setState(reconciled);
  }, [editor, enabled, pages, currentPage]);

  useEffect(() => {
    if (!editor || !enabled) return;

    const syncFromStore = () => {
      const { editor: ed, pages: currentPages, currentPage: pageNum, enabled: isEnabled } =
        paramsRef.current;
      const next = computeMathaticBoardState(ed, currentPages, pageNum, isEnabled);
      const reconciled = reconcileMathaticBoardState(snapshotRef.current, next);
      if (reconciled === snapshotRef.current) return;
      snapshotRef.current = reconciled;
      setState((prev) => reconcileMathaticBoardState(prev, reconciled));
    };

    // Reconcile once on subscription in case the store mutated before the effect ran.
    syncFromStore();

    const unsubscribe = editor.store.listen(
      (entry) => {
        if (entry?.changes && !mightAffectMathaticBoardState(entry.changes, snapshotRef.current)) {
          return;
        }
        syncFromStore();
      },
      { source: "all", scope: "document" },
    );
    return unsubscribe;
  }, [editor, enabled]);

  return state;
}
