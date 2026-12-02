import { useCallback, useEffect, useRef, useState } from "react";
import type React from "react";
import { FileText, Loader2 } from "lucide-react";
import { neutral } from "@orbmeet/ui/tokens/colors.stylex";
import { boardZIndex } from "@orbmeet/ui/tokens/layers.stylex";
import { env } from "@orbmeet/ui/tokens/media.stylex";
import { radii } from "@orbmeet/ui/tokens/radii.stylex";
import { shadows } from "@orbmeet/ui/tokens/shadows.stylex";
import { space } from "@orbmeet/ui/tokens/space.stylex";
import { leading, text } from "@orbmeet/ui/tokens/typography.stylex";
import { glass } from "@orbmeet/ui/tokens/wash.stylex";
import { progress } from "@orbmeet/ui/styles/animations";
import { Input } from "@orbmeet/ui/react";
import * as stylex from "@stylexjs/stylex";
import { PDF_MAX_RENDER_PAGES } from "@orbmeet/whiteboard-core/pdf-geometry";
import { boardAction, boardActionRow } from "../styles/board";
import { useWhiteboardToolbarContext } from "./whiteboard-toolbar-context";
import type { PdfLibraryFile } from "../synced-whiteboard";
import { WhiteboardModal } from "../chrome/whiteboard-modal";
import { useWhiteboardToast } from "../chrome/use-whiteboard-toast";
import { isAbortError } from "../editor/abort-signals";
import { PdfImportPartialError } from "../assets/import-pdf";
import { countPdfPages } from "../assets/pdf-page-count";
import { useAbortableImport } from "./use-abortable-import";

const styles = stylex.create({
  hiddenInput: { display: "none" },

  /** Import progress, riding the foot of the board. */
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
  importLabel: { fontFamily: "inherit", fontSize: text.xs, lineHeight: leading.xs, color: neutral.n600 },
  importCancel: {
    marginLeft: space.s1,
    borderWidth: 0,
    borderRadius: radii.control,
    paddingInline: space.s1_5,
    paddingBlock: space.s0_5,
    backgroundColor: { default: "transparent", [env.hoverable]: { default: "transparent", ":hover": neutral.n200 } },
    fontFamily: "inherit",
    fontSize: text.xs,
    lineHeight: leading.xs,
    color: neutral.n700,
    cursor: "pointer",
  },

  /** The Space's PDF list. */
  libraryScroll: { marginTop: space.s4, maxHeight: "16rem", overflowY: "auto" },
  libraryLoading: {
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    paddingBlock: space.s8,
    color: neutral.n400,
  },
  libraryEmpty: {
    paddingBlock: space.s6,
    textAlign: "center",
    fontSize: text.sm,
    lineHeight: leading.sm,
    color: neutral.n500,
  },
  libraryList: { display: "flex", flexDirection: "column", gap: space.s1, listStyle: "none", margin: 0, padding: 0 },
  libraryRow: {
    display: "flex",
    width: "100%",
    alignItems: "center",
    gap: space.s3,
    borderRadius: radii.control,
    paddingInline: space.s3,
    paddingBlock: space.s2,
    borderWidth: 0,
    backgroundColor: { default: "transparent", [env.hoverable]: { default: "transparent", ":hover": neutral.n100 } },
    textAlign: "left",
    cursor: "pointer",
  },
  libraryFileIcon: { color: neutral.n400, flexShrink: 0 },
  libraryFileNameWrap: { minWidth: 0, flexGrow: 1, flexShrink: 1, flexBasis: "0%" },
  libraryFileName: {
    display: "block",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    fontSize: text.sm,
    lineHeight: leading.sm,
    color: neutral.n800,
  },
  libraryFileSize: { display: "block", fontSize: text.xs, lineHeight: leading.xs, color: neutral.n500 },

  /** Events must reach the dialogs even where tldraw's canvas has parked
      pointer events — the old markup said so on the dialog itself. */
  dialogSurface: { pointerEvents: "auto" },
  rangeSection: { marginTop: space.s4 },
  rangeFields: { display: "grid", gridTemplateColumns: "1fr 1fr", gap: space.s3 },
  rangeHint: {
    marginTop: space.s2,
    fontSize: text.xs,
    lineHeight: leading.xs,
    color: neutral.n500,
  },
});

/**
 * PDF import: file input + placement dialog + progress.
 */
type PendingPdfSource =
  | { type: "upload"; file: File }
  | { type: "library"; fileId: string; filename: string }
  /** Being filed in the Space while the range is chosen; resolves to its id. */
  | { type: "saving"; file: File; fileId: Promise<string> };

class PdfSaveError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : "Could not save the PDF", { cause });
    this.name = "PdfSaveError";
  }
}

function awaitWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(new DOMException("Aborted", "AbortError"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export function WhiteboardPdfImport() {
  const addToast = useWhiteboardToast();
  const {
    pageManager,
    onPagesChanged,
    currentPage,
    onPageChange,
    whiteboardUrl,
    whiteboardToken,
    canEditWhiteboard,
    editAccess,
    canManagePages,
    pdfLibrary,
    overlayActionsRef,
  } = useWhiteboardToolbarContext();
  /** Allowed to import, but the board is not reachable this moment: wait, keep what was chosen. */
  const reconnecting = editAccess && !canEditWhiteboard;
  const pdfInputRef = useRef<HTMLInputElement>(null);
  const [isImporting, setIsImporting] = useState(false);
  const [importProgress, setImportProgress] = useState("");
  const [pendingPdfSource, setPendingPdfSource] = useState<PendingPdfSource | null>(null);
  const [showPlacementDialog, setShowPlacementDialog] = useState(false);
  const [showSourceDialog, setShowSourceDialog] = useState(false);
  const [pageRangeStart, setPageRangeStart] = useState("");
  const [pageRangeEnd, setPageRangeEnd] = useState("");
  /** The chosen file's page count, once known; a library file has none. */
  const [pdfPageCount, setPdfPageCount] = useState<number | null>(null);
  const countedFileRef = useRef<File | null>(null);
  const [libraryFiles, setLibraryFiles] = useState<PdfLibraryFile[] | null>(null);
  // Someone who can draw is not always someone who can read the Space's files
  // (a signed-in visitor from outside it, say). For them the library is not an
  // error to show: their PDF goes straight onto the board, unfiled.
  const [libraryUnreadable, setLibraryUnreadable] = useState(false);
  const libraryRequestGenerationRef = useRef(0);
  const tokenRef = useRef<string | undefined>(whiteboardToken);
  useEffect(() => {
    tokenRef.current = whiteboardToken;
  }, [whiteboardToken]);
  const { run: runImport, abort: abortImport } = useAbortableImport();

  // A response belongs to the exact permission/library generation that issued
  // it. Replacing the context or losing edit access invalidates both list and
  // save work; late promises must not reopen dialogs or install a file from the
  // previous Space. A moment offline is neither: the dialog and its file stay.
  useEffect(() => {
    const requestGeneration = libraryRequestGenerationRef;
    libraryRequestGenerationRef.current++;
    if (!editAccess) abortImport();
    setShowSourceDialog(false);
    setShowPlacementDialog(false);
    setPendingPdfSource(null);
    setPageRangeStart("");
    setPageRangeEnd("");
    setLibraryFiles(null);
    setLibraryUnreadable(false);
    return () => {
      requestGeneration.current++;
    };
  }, [abortImport, editAccess, pdfLibrary]);

  // The hidden input is the only entry point the toolbar knows about. With a
  // Space library wired up, opening it first would skip straight to the disk
  // picker and lose the "insert the file you already have" case, so the click
  // is intercepted into the source dialog instead.
  const formatFileSize = (bytes: number) =>
    bytes >= 1024 * 1024
      ? `${(bytes / (1024 * 1024)).toFixed(1)} MB`
      : `${Math.max(1, Math.round(bytes / 1024))} KB`;

  const openPdfSource = useCallback(() => {
    if (!pageManager || !canEditWhiteboard || isImporting) return;
    if (!pdfLibrary) {
      pdfInputRef.current?.click();
      return;
    }
    setLibraryFiles(null);
    setLibraryUnreadable(false);
    setShowSourceDialog(true);
    const generation = ++libraryRequestGenerationRef.current;
    void pdfLibrary
      .list()
      .then((files) => {
        if (generation === libraryRequestGenerationRef.current) setLibraryFiles(files);
      })
      .catch(() => {
        if (generation !== libraryRequestGenerationRef.current) return;
        setLibraryFiles([]);
        setLibraryUnreadable(true);
      });
  }, [canEditWhiteboard, isImporting, pageManager, pdfLibrary]);

  useEffect(() => {
    if (!overlayActionsRef) return;
    const actions = overlayActionsRef.current;
    actions.openPdfPicker = openPdfSource;
    return () => {
      if (actions.openPdfPicker === openPdfSource) {
        actions.openPdfPicker = undefined;
      }
    };
  }, [overlayActionsRef, openPdfSource]);

  const handlePdfFileSelected = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      e.target.value = "";
      if (!file || !pageManager || !canEditWhiteboard) return;
      setShowSourceDialog(false);
      // Counted while the file is filed and the dialog opens; a late answer
      // for a file since replaced is dropped.
      countedFileRef.current = file;
      setPdfPageCount(null);
      void countPdfPages(file).then((count) => {
        if (countedFileRef.current === file) setPdfPageCount(count);
      });
      if (!pdfLibrary || libraryUnreadable) {
        setPendingPdfSource({ type: "upload", file });
        setShowPlacementDialog(true);
        return;
      }
      // File it in the Space before inserting it. That is what makes the source
      // document reusable next week rather than surviving only as rasters. The
      // filing runs while the range is chosen rather than before the question
      // is asked: the two waits used to come one after the other.
      const fileId = pdfLibrary.save(file).then((saved) => saved.fileId);
      // Read when the import starts; until then a failure has nobody to tell.
      fileId.catch(() => {});
      setPendingPdfSource({ type: "saving", file, fileId });
      setShowPlacementDialog(true);
    },
    [canEditWhiteboard, libraryUnreadable, pageManager, pdfLibrary]
  );

  const handleLibraryFileChosen = useCallback(
    (file: PdfLibraryFile) => {
      setShowSourceDialog(false);
      countedFileRef.current = null;
      setPdfPageCount(null);
      setPendingPdfSource({
        type: "library",
        fileId: file.id,
        filename: file.filename,
      });
      setShowPlacementDialog(true);
    },
    []
  );

  const handlePdfImportWithPlacement = useCallback(
    async (placement: "on" | "after") => {
      const startText = pageRangeStart.trim();
      const endText = pageRangeEnd.trim();
      let pageRange: { start: number; end: number } | undefined;
      if (startText || endText) {
        const start = Number(startText);
        const end = Number(endText);
        if (
          !startText ||
          !endText ||
          !Number.isSafeInteger(start) ||
          !Number.isSafeInteger(end) ||
          start < 1 ||
          end < start
        ) {
          addToast({
            variant: "error",
            title: "Invalid page range",
            description: "Enter both a starting and ending PDF page.",
          });
          return;
        }
        if (pdfPageCount !== null && end > pdfPageCount) {
          addToast({
            variant: "error",
            title: "Invalid page range",
            description: `This PDF has ${pdfPageCount} page${pdfPageCount === 1 ? "" : "s"}.`,
          });
          return;
        }
        if (end - start + 1 > PDF_MAX_RENDER_PAGES) {
          addToast({
            variant: "error",
            title: "Page range is too large",
            description: `Select at most ${PDF_MAX_RENDER_PAGES} pages at a time.`,
          });
          return;
        }
        pageRange = { start, end };
      }

      // Offline, the choice is kept and the dialog stays open (its buttons
      // wait for the connection); nothing is taken until the import can start.
      if (!canEditWhiteboard) return;
      setShowPlacementDialog(false);
      const source = pendingPdfSource;
      setPendingPdfSource(null);
      setPageRangeStart("");
      setPageRangeEnd("");
      if (!source || !pageManager || !whiteboardUrl || !whiteboardToken) return;

      setIsImporting(true);
      const importGeneration = libraryRequestGenerationRef.current;

      try {
        const result = await runImport(async (signal) => {
          let importSource:
            | { file: File; sourceFileId?: never }
            | { sourceFileId: string; file?: never };
          if (source.type === "saving") {
            setImportProgress("Adding to this Space's files…");
            try {
              importSource = { sourceFileId: await awaitWithAbort(source.fileId, signal) };
            } catch (error) {
              if (isAbortError(error) || signal.aborted) {
                throw new DOMException("Aborted", "AbortError");
              }
              throw new PdfSaveError(error);
            }
            if (importGeneration !== libraryRequestGenerationRef.current) {
              throw new DOMException("Aborted", "AbortError");
            }
          } else {
            importSource = source.type === "upload"
              ? { file: source.file }
              : { sourceFileId: source.fileId };
          }
          signal.throwIfAborted();
          setImportProgress("Preparing PDF…");

          const { importPdfToWhiteboard } = await import("../assets/import-pdf");
          signal.throwIfAborted();
          return importPdfToWhiteboard({
            ...importSource,
            pageManager,
            whiteboardUrl,
            token: () => tokenRef.current ?? whiteboardToken,
            onProgress: (current, total) => {
              setImportProgress(`Importing page ${current}/${total}…`);
            },
            insertPosition: { type: placement, page: currentPage },
            pageRange,
            signal,
          });
        });
        onPagesChanged?.();

        const targetPage =
          placement === "on" ? currentPage : currentPage + 1;
        onPageChange?.(targetPage);

        const filename = source.type === "library" ? source.filename : source.file.name;
        const description =
          result.pagesFailed > 0
            ? `Imported ${result.pagesImported} page${result.pagesImported === 1 ? "" : "s"} from ${filename} (${result.pagesFailed} failed)`
            : `Imported ${result.pagesImported} page${result.pagesImported === 1 ? "" : "s"} from ${filename}`;
        addToast({
          variant: result.pagesFailed > 0 ? "warning" : "success",
          title: result.pagesFailed > 0 ? "PDF partially imported" : "PDF imported",
          description,
        });
      } catch (err) {
        if (isAbortError(err)) return;
        if (err instanceof PdfSaveError) {
          addToast({
            variant: "error",
            title: "Could not save the PDF",
            description: err.cause instanceof Error ? err.cause.message : "Please try again.",
          });
          return;
        }
        if (err instanceof PdfImportPartialError) {
          onPagesChanged?.();
          // Cancelling keeps the pages already placed; say so without calling
          // the user's own cancel a failure.
          if (isAbortError(err.cause)) {
            const { pagesImported } = err;
            addToast({
              variant: "info",
              title: "PDF import cancelled",
              description: `${pagesImported} page${pagesImported === 1 ? " was" : "s were"} already added to the whiteboard.`,
            });
            return;
          }
        }
        addToast({
          variant: "error",
          title: "Import failed",
          description:
            err instanceof Error ? err.message : "Failed to import PDF",
        });
      } finally {
        setIsImporting(false);
        setImportProgress("");
      }
    },
    [
      pageManager,
      onPagesChanged,
      onPageChange,
      addToast,
      pendingPdfSource,
      currentPage,
      whiteboardUrl,
      whiteboardToken,
      canEditWhiteboard,
      runImport,
      pageRangeStart,
      pageRangeEnd,
      pdfPageCount,
    ]
  );

  if (!pageManager || !editAccess) return null;

  return (
    <>
      <input
        type="file"
        ref={pdfInputRef}
        onChange={handlePdfFileSelected}
        accept="application/pdf"
        {...stylex.props(styles.hiddenInput)}
      />

      {isImporting && (
        <div {...stylex.props(styles.importChip)}>
          <Loader2 size={12} {...stylex.props(progress.spin, styles.importSpinner)} />
          <span {...stylex.props(styles.importLabel)}>{importProgress}</span>
          <button
            type="button"
            onClick={abortImport}
            {...stylex.props(styles.importCancel)}
          >
            Cancel
          </button>
        </div>
      )}

      {showSourceDialog && (
        <WhiteboardModal
          title="Add a PDF"
          description="Choose one you’ve used before, or upload a new one."
          onDismiss={() => setShowSourceDialog(false)}
          sx={styles.dialogSurface}
        >
          <div {...stylex.props(styles.libraryScroll)}>
            {libraryFiles === null ? (
              <div {...stylex.props(styles.libraryLoading)}>
                <Loader2 size={16} {...stylex.props(progress.spin)} />
              </div>
            ) : libraryFiles.length === 0 ? (
              <p {...stylex.props(styles.libraryEmpty)}>
                {libraryUnreadable
                  ? "This Space's files aren't open to you. Upload a PDF from this device instead."
                  : "No PDFs in this Space yet."}
              </p>
            ) : (
              <ul {...stylex.props(styles.libraryList)}>
                {libraryFiles.map((file) => (
                  <li key={file.id}>
                    <button
                      type="button"
                      onClick={() => handleLibraryFileChosen(file)}
                      {...stylex.props(styles.libraryRow)}
                    >
                      <FileText size={16} {...stylex.props(styles.libraryFileIcon)} />
                      <span {...stylex.props(styles.libraryFileNameWrap)}>
                        <span {...stylex.props(styles.libraryFileName)}>
                          {file.filename}
                        </span>
                        <span {...stylex.props(styles.libraryFileSize)}>
                          {formatFileSize(file.size)}
                        </span>
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div {...stylex.props(boardActionRow.base, boardActionRow.split, boardActionRow.ruled)}>
            <button
              type="button"
              onClick={() => pdfInputRef.current?.click()}
              {...stylex.props(boardAction.base, boardAction.outline)}
            >
              Upload new…
            </button>
            <button
              type="button"
              onClick={() => setShowSourceDialog(false)}
              {...stylex.props(boardAction.base, boardAction.ghost)}
            >
              Cancel
            </button>
          </div>
        </WhiteboardModal>
      )}

      {showPlacementDialog && (
        <WhiteboardModal
          title="Add PDF pages"
          description={
            <>
              Each PDF page becomes a board page everyone can draw on. You&rsquo;re on page{" "}
              {currentPage}.
            </>
          }
          onDismiss={() => {
            setShowPlacementDialog(false);
            setPendingPdfSource(null);
            setPageRangeStart("");
            setPageRangeEnd("");
          }}
          sx={styles.dialogSurface}
        >
          <div {...stylex.props(styles.rangeSection)}>
            <div {...stylex.props(styles.rangeFields)}>
              <Input
                label="From page"
                type="number"
                min={1}
                max={pdfPageCount ?? undefined}
                step={1}
                inputMode="numeric"
                placeholder="1"
                value={pageRangeStart}
                onChange={(event) => setPageRangeStart(event.target.value)}
              />
              <Input
                label="To page"
                type="number"
                min={1}
                max={pdfPageCount ?? undefined}
                step={1}
                inputMode="numeric"
                placeholder={pdfPageCount === null ? "Last" : String(pdfPageCount)}
                value={pageRangeEnd}
                onChange={(event) => setPageRangeEnd(event.target.value)}
              />
            </div>
            <p {...stylex.props(styles.rangeHint)}>
              {pdfPageCount === null
                ? "Leave both blank for the whole PDF."
                : `This PDF has ${pdfPageCount} page${pdfPageCount === 1 ? "" : "s"}. Leave both blank for all of them.`}{" "}
              Select up to {PDF_MAX_RENDER_PAGES} pages per import.
            </p>
          </div>
          <div {...stylex.props(boardActionRow.base)}>
            <button
              type="button"
              onClick={() => {
                setShowPlacementDialog(false);
                setPendingPdfSource(null);
                setPageRangeStart("");
                setPageRangeEnd("");
              }}
              {...stylex.props(boardAction.base, boardAction.outline)}
            >
              Cancel
            </button>
            {/* Placing "on" the current page reuses its frame, a structural
                page-frame mutation the server reserves for managers. Editors can
                still append pages, so only offer the reuse option to managers. */}
            {canManagePages && (
              <button
                type="button"
                disabled={reconnecting}
                onClick={() => {
                  void handlePdfImportWithPlacement("on");
                }}
                {...stylex.props(boardAction.base, boardAction.outline)}
              >
                Start on this page
              </button>
            )}
            <button
              type="button"
              disabled={reconnecting}
              onClick={() => {
                void handlePdfImportWithPlacement("after");
              }}
              {...stylex.props(boardAction.base, boardAction.confirm)}
            >
              {/* Not "Next page": that is the pager's button beside it, and
                  this one adds pages rather than going anywhere. */}
              {reconnecting ? "Reconnecting…" : `Add after page ${currentPage}`}
            </button>
          </div>
        </WhiteboardModal>
      )}
    </>
  );
}
