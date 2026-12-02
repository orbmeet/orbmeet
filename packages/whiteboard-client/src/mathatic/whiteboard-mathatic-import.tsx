import { useCallback, useEffect, useState } from "react";
import { useEditor } from "tldraw";
import { Loader2 } from "lucide-react";
import {
  formatMathaticProblemHeader,
  type MathaticLocale,
  type MathaticProblemDetail,
} from "@orbmeet/whiteboard-core/mathatic-contract";
import { neutral } from "@orbmeet/ui/tokens/colors.stylex";
import { boardZIndex } from "@orbmeet/ui/tokens/layers.stylex";
import { radii } from "@orbmeet/ui/tokens/radii.stylex";
import { shadows } from "@orbmeet/ui/tokens/shadows.stylex";
import { space } from "@orbmeet/ui/tokens/space.stylex";
import { leading, text } from "@orbmeet/ui/tokens/typography.stylex";
import { glass } from "@orbmeet/ui/tokens/wash.stylex";
import { progress } from "@orbmeet/ui/styles/animations";
import * as stylex from "@stylexjs/stylex";
import { useWhiteboardToolbarContext } from "../toolbar/whiteboard-toolbar-context";
import { useWhiteboardToast } from "../chrome/use-whiteboard-toast";
import { isAbortError } from "../editor/abort-signals";
import { useAbortableImport } from "../toolbar/use-abortable-import";
import { MathaticPickerModal } from "./mathatic-picker-modal";
import {
  placeMathaticProblemOnWhiteboard,
  type MathaticInsertPart,
  type MathaticPlacementMode,
} from "./place-mathatic-problem";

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

export function WhiteboardMathaticImport() {
  const editor = useEditor();
  const addToast = useWhiteboardToast();
  const {
    pageManager,
    onPagesChanged,
    currentPage,
    onPageChange,
    canEditWhiteboard,
    editAccess,
    canAddPages,
    addPageAfter,
    uploadFile,
    mathaticSource,
    overlayActionsRef,
  } = useWhiteboardToolbarContext();

  const [isOpen, setIsOpen] = useState(false);
  const [isInserting, setIsInserting] = useState(false);
  const { run: runImport, abort: abortImport } = useAbortableImport();
  const reconnecting = editAccess && !canEditWhiteboard;

  useEffect(() => {
    if (!editAccess || !mathaticSource) {
      abortImport();
      setIsOpen(false);
    }
  }, [abortImport, mathaticSource, editAccess]);

  const openPicker = useCallback(() => {
    if (!pageManager || !canEditWhiteboard || !mathaticSource || isInserting) return;
    setIsOpen(true);
  }, [mathaticSource, canEditWhiteboard, isInserting, pageManager]);

  useEffect(() => {
    if (!overlayActionsRef) return;
    const actions = overlayActionsRef.current;
    actions.openMathaticPicker = openPicker;
    return () => {
      if (actions.openMathaticPicker === openPicker) {
        actions.openMathaticPicker = undefined;
      }
    };
  }, [overlayActionsRef, openPicker]);

  const handleInsert = useCallback(
    (
      problem: MathaticProblemDetail,
      options: { locale: MathaticLocale; placement: MathaticPlacementMode; part: MathaticInsertPart },
    ) => {
      if (!pageManager || !canEditWhiteboard || !mathaticSource) return;
      setIsOpen(false);
      setIsInserting(true);

      void runImport(async (signal) => {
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
        addToast({
          variant: result.figuresFailed > 0 ? "warning" : "success",
          title: `${partLabel} added to page ${result.pageNumber}`,
          description: `${header}${figureNote}`,
        });
      })
        .catch((error: unknown) => {
          if (isAbortError(error)) return;
          addToast({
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
      addToast,
      mathaticSource,
      canEditWhiteboard,
      currentPage,
      editor,
      onPageChange,
      onPagesChanged,
      pageManager,
      runImport,
      uploadFile,
    ],
  );

  if (!pageManager || !editAccess || !mathaticSource) return null;

  return (
    <>
      {isInserting && (
        <div {...stylex.props(styles.importChip)}>
          <Loader2 size={12} {...stylex.props(progress.spin, styles.importSpinner)} />
          <span {...stylex.props(styles.importLabel)}>Placing problem…</span>
        </div>
      )}

      {isOpen && (
        <MathaticPickerModal
          source={mathaticSource}
          currentPage={currentPage}
          canAddPage={!!canAddPages}
          reconnecting={reconnecting}
          isInserting={isInserting}
          onDismiss={() => setIsOpen(false)}
          onInsert={handleInsert}
        />
      )}
    </>
  );
}
