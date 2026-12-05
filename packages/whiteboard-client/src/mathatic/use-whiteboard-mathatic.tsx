import { lazy, Suspense, useCallback, useEffect, useMemo, useState, type MutableRefObject, type ReactNode } from "react";
import type { Editor } from "tldraw";
import { Loader2 } from "lucide-react";
import {
  formatMathaticProblemHeader,
  type MathaticLocale,
  type MathaticPaper,
  type MathaticProblemDetail,
  type MathaticProblemSummary,
} from "@orbmeet/whiteboard-core/mathatic-contract";
import type { PageTarget } from "@orbmeet/whiteboard-core/sync-commands";
import { neutral } from "@orbmeet/ui/tokens/colors.stylex";
import { boardZIndex } from "@orbmeet/ui/tokens/layers.stylex";
import { radii } from "@orbmeet/ui/tokens/radii.stylex";
import { shadows } from "@orbmeet/ui/tokens/shadows.stylex";
import { space } from "@orbmeet/ui/tokens/space.stylex";
import { leading, text } from "@orbmeet/ui/tokens/typography.stylex";
import { glass } from "@orbmeet/ui/tokens/wash.stylex";
import { progress } from "@orbmeet/ui/styles/animations";
import * as stylex from "@stylexjs/stylex";
import type { UploadFileFn } from "../assets/use-whiteboard-asset-store";
import type { WhiteboardToast } from "../chrome/whiteboard-toast";
import { isAbortError } from "../editor/abort-signals";
import type { PageManager, WhiteboardPage } from "../pages/page-manager";
import { useAbortableImport } from "../toolbar/use-abortable-import";
import type { WhiteboardOverlayActions } from "../toolbar/whiteboard-toolbar-context";
import type { MathaticInitialPaper } from "./mathatic-picker-modal";
import type { MathaticProblemSource } from "./mathatic-source";
import type { MathaticInsertPart, MathaticPlacementMode } from "./place-mathatic-problem";
import { useMathaticBoardState } from "./use-mathatic-board-state";

const MathaticEmptyPageSuggest = lazy(() =>
  import("./mathatic-empty-page-suggest").then((m) => ({ default: m.MathaticEmptyPageSuggest })),
);
const MathaticPagePill = lazy(() =>
  import("./mathatic-page-pill").then((m) => ({ default: m.MathaticPagePill })),
);
const MathaticPickerModal = lazy(() =>
  import("./mathatic-picker-modal").then((m) => ({ default: m.MathaticPickerModal })),
);

const styles = stylex.create({
  importChip: {
    position: "absolute",
    bottom: space.s6,
    left: "50%",
    transform: "translateX(-50%)",
    zIndex: boardZIndex.panel,
    pointerEvents: "auto",
    display: "flex",
    alignItems: "center",
    gap: space.s2,
    borderRadius: radii.control,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: `color-mix(in oklab, ${neutral.n900} 10%, transparent)`,
    backgroundColor: glass.panel,
    backdropFilter: "blur(4px)",
    paddingInline: space.s3,
    paddingBlock: space.s2,
    boxShadow: shadows.hairline,
  },
  importSpinner: { color: neutral.n500 },
  importLabel: {
    fontFamily: "inherit",
    fontSize: text.xs,
    lineHeight: leading.xs,
    color: neutral.n600,
  },
});

export interface UseWhiteboardMathaticOptions {
  editor: Editor | null;
  pageManager: PageManager | null;
  pages: WhiteboardPage[];
  currentPage: number;
  onPagesChanged: () => void;
  onPageChange: (pageNumber: number) => void;
  canEditWhiteboard: boolean;
  editAccess: boolean;
  canAddPages: boolean;
  addPageAfter?: (afterPageNumber: number) => Promise<PageTarget | null>;
  uploadFile?: UploadFileFn;
  mathaticSource?: MathaticProblemSource;
  overlayActionsRef: MutableRefObject<WhiteboardOverlayActions>;
  onToast?: (toast: WhiteboardToast) => void;
  isCompactChrome: boolean;
}

export interface WhiteboardMathaticUi {
  /** Top-bar Page Pill for post-import Answer / Solution access on the current page. */
  mathaticPill: ReactNode;
  /** Board-level overlays: empty-page auto-suggest strip, progress chip, and viewport-portaled picker modal. */
  mathaticOverlays: ReactNode;
}

/**
 * Coordinates all Mathatic whiteboard interactions outside tldraw's `canvasSlot`
 * so the Page Pill sits inside the top controls band, the empty-page suggestion
 * clears the controls band & page rail, and the picker modal portals above all chrome.
 */
export function useWhiteboardMathatic({
  editor,
  pageManager,
  pages,
  currentPage,
  onPagesChanged,
  onPageChange,
  canEditWhiteboard,
  editAccess,
  canAddPages,
  addPageAfter,
  uploadFile,
  mathaticSource,
  overlayActionsRef,
  onToast,
  isCompactChrome,
}: UseWhiteboardMathaticOptions): WhiteboardMathaticUi {
  const [isOpen, setIsOpen] = useState(false);
  const [isInserting, setIsInserting] = useState(false);
  const [insertLabel, setInsertLabel] = useState("Placing problem…");
  const [dismissedPages, setDismissedPages] = useState<ReadonlySet<string>>(() => new Set());
  const { run: runImport, abort: abortImport } = useAbortableImport();

  const enabled = Boolean(editor && pageManager && editAccess && mathaticSource);
  const reconnecting = editAccess && !canEditWhiteboard;
  const boardState = useMathaticBoardState(editor, pages, currentPage, enabled);

  useEffect(() => {
    if (!editAccess || !mathaticSource) {
      abortImport();
      setIsOpen(false);
    }
  }, [abortImport, mathaticSource, editAccess]);

  const openPicker = useCallback(() => {
    if (!editor || !pageManager || !canEditWhiteboard || !mathaticSource || isInserting) return;
    setIsOpen(true);
  }, [editor, mathaticSource, canEditWhiteboard, isInserting, pageManager]);

  useEffect(() => {
    const actions = overlayActionsRef.current;
    actions.openMathaticPicker = openPicker;
    return () => {
      if (actions.openMathaticPicker === openPicker) {
        actions.openMathaticPicker = undefined;
      }
    };
  }, [overlayActionsRef, openPicker]);

  const handleInsertProblem = useCallback(
    (
      problem: MathaticProblemDetail,
      options: {
        locale: MathaticLocale;
        placement: MathaticPlacementMode;
        part: MathaticInsertPart;
        preserveTool?: boolean;
      },
    ) => {
      if (!editor || !pageManager || !canEditWhiteboard || !mathaticSource) return;
      setIsOpen(false);
      setIsInserting(true);
      setInsertLabel(
        options.part === "answer"
          ? "Placing answer…"
          : options.part === "solution"
            ? "Placing solution…"
            : "Placing problem…",
      );

      void runImport(async (signal) => {
        const { placeMathaticProblemOnWhiteboard } = await import("./place-mathatic-problem");
        signal.throwIfAborted();
        const result = await placeMathaticProblemOnWhiteboard({
          editor,
          pageManager,
          currentPage,
          problem,
          placement: options.placement,
          part: options.part,
          source: mathaticSource,
          uploadFile,
          addPageAfter,
          onPagesChanged,
          onPageChange,
          preserveTool: options.preserveTool,
          signal,
        });
        signal.throwIfAborted();
        const header = formatMathaticProblemHeader(problem.paper, problem.number, problem.lang);
        const partLabel =
          options.part === "answer"
            ? "Answer"
            : options.part === "solution"
              ? "Solution"
              : "Problem";
        const figureNote =
          result.figuresFailed > 0
            ? ` (${result.figuresFailed} diagram${result.figuresFailed === 1 ? "" : "s"} could not be loaded)`
            : "";
        onToast?.({
          variant: result.figuresFailed > 0 ? "warning" : "success",
          title: `${partLabel} added to page ${result.pageNumber}`,
          description: `${header}${figureNote}`,
        });
      })
        .catch((error: unknown) => {
          if (isAbortError(error)) return;
          onToast?.({
            variant: "error",
            title: "Could not place problem",
            description: error instanceof Error ? error.message : "Please try again.",
          });
        })
        .finally(() => {
          setIsInserting(false);
        });
    },
    [
      addPageAfter,
      canEditWhiteboard,
      currentPage,
      editor,
      mathaticSource,
      onPageChange,
      onPagesChanged,
      onToast,
      pageManager,
      runImport,
      uploadFile,
    ],
  );

  const handleQuickInsertSummary = useCallback(
    (summary: MathaticProblemSummary, locale: MathaticLocale) => {
      if (!editor || !pageManager || !canEditWhiteboard || !mathaticSource || isInserting) return;
      const initialPages = pageManager.getPages();
      const targetFrameId = initialPages[currentPage - 1]?.id ?? null;
      setIsInserting(true);
      setInsertLabel(`Placing #${summary.number}…`);

      void runImport(async (signal) => {
        const detail = await mathaticSource.getProblem(
          {
            id: summary.problemId,
            paper: summary.paper.id,
            number: summary.number,
            lang: locale,
            includeAnswer: false,
            includeSolution: false,
          },
          signal,
        );
        signal.throwIfAborted();

        const currentPages = pageManager.getPages();
        const targetIndex = targetFrameId
          ? currentPages.findIndex((page) => page.id === targetFrameId)
          : -1;
        const resolvedPage = targetIndex >= 0 ? targetIndex + 1 : currentPage;

        const { placeMathaticProblemOnWhiteboard } = await import("./place-mathatic-problem");
        signal.throwIfAborted();
        const result = await placeMathaticProblemOnWhiteboard({
          editor,
          pageManager,
          currentPage: resolvedPage,
          problem: detail,
          placement: "current",
          part: "statement",
          source: mathaticSource,
          uploadFile,
          addPageAfter,
          onPagesChanged,
          onPageChange,
          preserveTool: true,
          signal,
        });
        signal.throwIfAborted();
        if (result.pageNumber !== currentPage) {
          onPageChange?.(result.pageNumber);
        }

        const header = formatMathaticProblemHeader(detail.paper, detail.number, detail.lang);
        const figureNote =
          result.figuresFailed > 0
            ? ` (${result.figuresFailed} diagram${result.figuresFailed === 1 ? "" : "s"} could not be loaded)`
            : "";
        onToast?.({
          variant: result.figuresFailed > 0 ? "warning" : "success",
          title: `Problem #${summary.number} added to page ${result.pageNumber}`,
          description: `${header}${figureNote}`,
        });
      })
        .catch((error: unknown) => {
          if (isAbortError(error)) return;
          onToast?.({
            variant: "error",
            title: "Could not place problem",
            description: error instanceof Error ? error.message : "Please try again.",
          });
        })
        .finally(() => {
          setIsInserting(false);
        });
    },
    [
      addPageAfter,
      canEditWhiteboard,
      currentPage,
      editor,
      isInserting,
      mathaticSource,
      onPageChange,
      onPagesChanged,
      onToast,
      pageManager,
      runImport,
      uploadFile,
    ],
  );

  const handleInsertPaper = useCallback(
    (paper: MathaticPaper, problems: MathaticProblemSummary[], locale: MathaticLocale) => {
      if (!editor || !pageManager || !canEditWhiteboard || !mathaticSource) return;
      setIsOpen(false);
      setIsInserting(true);
      setInsertLabel(`Placing problem 1 of ${problems.length}…`);

      void runImport(async (signal) => {
        const { placeMathaticPaperOnWhiteboard } = await import("./place-mathatic-problem");
        signal.throwIfAborted();
        const result = await placeMathaticPaperOnWhiteboard({
          editor,
          pageManager,
          currentPage,
          paper,
          problems,
          locale,
          source: mathaticSource,
          uploadFile,
          addPageAfter,
          onPagesChanged,
          onPageChange,
          onProgress: (placed, total) => {
            setInsertLabel(`Placing problem ${placed} of ${total}…`);
          },
          signal,
        });
        signal.throwIfAborted();

        const paperTitle = formatMathaticProblemHeader(paper, null, locale);
        const figureNote =
          result.figuresFailed > 0
            ? ` (${result.figuresFailed} diagram${result.figuresFailed === 1 ? "" : "s"} could not be loaded)`
            : "";
        onToast?.({
          variant: result.figuresFailed > 0 ? "warning" : "success",
          title: `Imported ${result.problemsPlaced} questions (pages ${result.firstPageNumber}–${result.lastPageNumber})`,
          description: `${paperTitle}${figureNote}`,
        });
      })
        .catch((error: unknown) => {
          if (isAbortError(error)) return;
          onToast?.({
            variant: "error",
            title: "Could not import paper",
            description: error instanceof Error ? error.message : "Please try again.",
          });
        })
        .finally(() => {
          setIsInserting(false);
        });
    },
    [
      addPageAfter,
      canEditWhiteboard,
      currentPage,
      editor,
      mathaticSource,
      onPageChange,
      onPagesChanged,
      onToast,
      pageManager,
      runImport,
      uploadFile,
    ],
  );

  const initialPaper = useMemo<MathaticInitialPaper | null>(() => {
    const active = boardState.activePaper;
    if (!active || !active.paperId || active.year <= 0) return null;
    return {
      category: active.category,
      year: active.year,
      paperId: active.paperId,
      locale: active.lang,
    };
  }, [boardState.activePaper]);

  const handleDismissSuggest = useCallback(() => {
    const frameId = boardState.currentPageFrameId;
    if (!frameId) return;
    setDismissedPages((prev) => {
      const next = new Set(prev);
      next.add(frameId);
      return next;
    });
  }, [boardState.currentPageFrameId]);

  if (!enabled || !mathaticSource) {
    return { mathaticPill: null, mathaticOverlays: null };
  }

  const mathaticPill =
    boardState.currentPageProblems.length > 0 ? (
      <Suspense fallback={null}>
        <MathaticPagePill
          problems={boardState.currentPageProblems}
          source={mathaticSource}
          currentPage={currentPage}
          canAddPage={canAddPages}
          canEdit={canEditWhiteboard}
          isInserting={isInserting}
          compact={isCompactChrome}
          onPlace={(problem, opts) =>
            handleInsertProblem(problem, { ...opts, preserveTool: true })
          }
        />
      </Suspense>
    ) : null;

  const showEmptySuggest = Boolean(
    boardState.isCurrentPageEmpty &&
      boardState.activePaper &&
      boardState.currentPageFrameId &&
      !dismissedPages.has(boardState.currentPageFrameId) &&
      canEditWhiteboard &&
      !isOpen,
  );

  const mathaticOverlays = (
    <>
      {showEmptySuggest && boardState.activePaper && (
        <Suspense fallback={null}>
          <MathaticEmptyPageSuggest
            activePaper={boardState.activePaper}
            placedProblemIds={boardState.placedProblemIds}
            source={mathaticSource}
            canEdit={canEditWhiteboard}
            isInserting={isInserting}
            compact={isCompactChrome}
            onQuickInsert={handleQuickInsertSummary}
            onOpenPicker={openPicker}
            onDismiss={handleDismissSuggest}
          />
        </Suspense>
      )}

      {isInserting && (
        <div {...stylex.props(styles.importChip)}>
          <Loader2 size={12} {...stylex.props(progress.spin, styles.importSpinner)} />
          <span {...stylex.props(styles.importLabel)}>{insertLabel}</span>
        </div>
      )}

      {isOpen && (
        <Suspense fallback={null}>
          <MathaticPickerModal
            source={mathaticSource}
            currentPage={currentPage}
            canAddPage={canAddPages}
            reconnecting={reconnecting}
            isInserting={isInserting}
            placedProblemIds={boardState.placedProblemIds}
            initialPaper={initialPaper}
            onDismiss={() => setIsOpen(false)}
            onInsert={handleInsertProblem}
            onInsertPaper={handleInsertPaper}
          />
        </Suspense>
      )}
    </>
  );

  return { mathaticPill, mathaticOverlays };
}
