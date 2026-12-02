import { useRef, useState, useEffect, useCallback } from "react";
import type React from "react";
import type { ImageImportPhase } from "../assets/import-image";
import { screenshotBrushAtom } from "./screenshot-tool";
import { useEditor, useValue, track } from "tldraw";
import { Loader2, PencilOff } from "lucide-react";
import { accent, neutral, warning } from "@orbmeet/ui/tokens/colors.stylex";
import { boardZIndex } from "@orbmeet/ui/tokens/layers.stylex";
import { env } from "@orbmeet/ui/tokens/media.stylex";
import { duration, easing } from "@orbmeet/ui/tokens/motion.stylex";
import { radii } from "@orbmeet/ui/tokens/radii.stylex";
import { shadows } from "@orbmeet/ui/tokens/shadows.stylex";
import { space } from "@orbmeet/ui/tokens/space.stylex";
import { leading, text, weight } from "@orbmeet/ui/tokens/typography.stylex";
import { progress } from "@orbmeet/ui/styles/animations";
import { glass } from "@orbmeet/ui/tokens/wash.stylex";
import * as stylex from "@stylexjs/stylex";
import { WHITEBOARD_IMAGE_ACCEPT_ATTR } from "../assets/whiteboard-image";
import {
  WHITEBOARD_ERROR_EVENT,
  type WhiteboardErrorDetail,
} from "../chrome/whiteboard-error-event";
import { useWhiteboardToolbarContext } from "./whiteboard-toolbar-context";
import { WhiteboardSelectionActions } from "../shapes/math/mathink-selection-action";
import { useWhiteboardToast } from "../chrome/use-whiteboard-toast";
import { isAbortError } from "../editor/abort-signals";
import { useAbortableImport } from "./use-abortable-import";
import { WhiteboardPdfImport } from "./whiteboard-pdf-import";
import { WhiteboardMathaticImport } from "../mathatic/whiteboard-mathatic-import";

const styles = stylex.create({
  /** The screenshot tool's per-frame brush rectangle. */
  brush: {
    position: "absolute",
    zIndex: 300,
    pointerEvents: "none",
    borderWidth: 2,
    borderStyle: "dashed",
    borderColor: accent.a500,
    borderRadius: 2,
    backgroundColor: `color-mix(in oklab, ${accent.a500} 8%, transparent)`,
  },
  brushRect: (left: number, top: number, width: number, height: number) => ({
    left,
    top,
    width,
    height,
  }),

  /** The pencil-only pill, warning-coloured because it blocks touch input. */
  penMode: {
    position: "absolute",
    left: "50%",
    zIndex: boardZIndex.chrome,
    pointerEvents: "auto",
    display: "flex",
    alignItems: "center",
    gap: space.s1_5,
    borderRadius: radii.pill,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: warning.w300,
    backgroundColor: `color-mix(in oklab, ${warning.w50} 90%, transparent)`,
    backdropFilter: "blur(4px)",
    paddingInline: space.s3,
    paddingBlock: space.s1_5,
    fontFamily: "inherit",
    fontSize: text.xs,
    lineHeight: leading.xs,
    fontWeight: weight.medium,
    color: warning.w700,
    boxShadow: shadows.hairline,
    cursor: "pointer",
    transform: { default: "translateX(-50%)", ":active": "translateX(-50%) scale(0.95)" },
    transitionProperty: "transform",
    transitionDuration: { default: duration.fast, [env.reducedMotion]: "0s" },
    transitionTimingFunction: easing.stiff,
  },
  penModeCompact: { top: space.s4 },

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
});

/**
 * Renders a dashed selection rectangle while the screenshot tool is active.
 * Converts page-space brush coordinates to viewport space so the rect tracks
 * correctly at any zoom level.
 */
const ScreenshotBrushOverlay = track(function ScreenshotBrushOverlay() {
  const editor = useEditor();
  const brush = useValue("screenshot brush", () => screenshotBrushAtom.get(), []);

  if (!brush || brush.w < 1 || brush.h < 1) return null;

  const tl = editor.pageToViewport({ x: brush.x, y: brush.y });
  const br = editor.pageToViewport({ x: brush.x + brush.w, y: brush.y + brush.h });

  return (
    <div
      {...stylex.props(
        styles.brush,
        styles.brushRect(tl.x, tl.y, br.x - tl.x, br.y - tl.y),
      )}
    />
  );
});

const PenModeIndicator = track(function PenModeIndicator() {
  const editor = useEditor();
  const { isCompactChrome } = useWhiteboardToolbarContext();
  const isPenMode = useValue("isPenMode", () => editor.getInstanceState().isPenMode, [editor]);

  // A regular board shows it in the palette (see `PenModeToggle`).
  if (!isPenMode || !isCompactChrome) return null;

  return (
    <button
      type="button"
      onClick={() => editor.updateInstanceState({ isPenMode: false })}
      {...stylex.props(styles.penMode, styles.penModeCompact)}
      title="Pencil-only mode active — tap to allow finger input"
      aria-label="Exit pencil-only mode"
    >
      <PencilOff size={14} />
      <span>Pencil Only — tap to use fingers</span>
    </button>
  );
});

export function WhiteboardCanvasOverlays() {
  return (
    <>
      <PenModeIndicator />
      <ScreenshotBrushOverlay />
      <WhiteboardSelectionActions />
      <WhiteboardClipboardPaste />
      <WhiteboardImageImport />
      <WhiteboardPdfImport />
      <WhiteboardMathaticImport />
    </>
  );
}

/** Surfaces global whiteboard error events through the host toaster. */
export function WhiteboardErrorListener() {
  const addToast = useWhiteboardToast();

  useEffect(() => {
    const handleWhiteboardError = (event: Event) => {
      const detail =
        event instanceof CustomEvent &&
        event.detail &&
        typeof event.detail === "object" &&
        typeof (event.detail as { message?: unknown }).message === "string"
          ? (event.detail as WhiteboardErrorDetail)
          : null;

      addToast({
        title: detail?.title ?? "Whiteboard error",
        description: detail?.message ?? "Something went wrong.",
        variant: "error",
      });
    };

    window.addEventListener(WHITEBOARD_ERROR_EVENT, handleWhiteboardError);
    return () => {
      window.removeEventListener(WHITEBOARD_ERROR_EVENT, handleWhiteboardError);
    };
  }, [addToast]);

  return null;
}

/**
 * Clipboard paste: reads image from clipboard and imports to current page.
 */
function WhiteboardClipboardPaste() {
  const editor = useEditor();
  const addToast = useWhiteboardToast();
  const { pageManager, onPagesChanged, currentPage, uploadFile, overlayActionsRef } =
    useWhiteboardToolbarContext();
  const { run: runImport } = useAbortableImport();

  const handlePaste = useCallback(async () => {
    if (!pageManager || !uploadFile) return;

    try {
      if (!navigator.clipboard?.read) {
        addToast({
          variant: "warning",
          title: "Clipboard not available",
          description:
            "Your browser doesn't support clipboard access. Try Ctrl+V / Cmd+V instead.",
        });
        return;
      }

      await runImport(async (signal) => {
        const items = await navigator.clipboard.read();
        signal.throwIfAborted();
        let imageFile: File | null = null;

        for (const item of items) {
          const imageType = item.types.find((t) => t.startsWith("image/"));
          if (imageType) {
            const blob = await item.getType(imageType);
            const ext = imageType.split("/")[1]?.split("+")[0] || "png";
            imageFile = new File([blob], `pasted-image.${ext}`, {
              type: imageType,
            });
            break;
          }
        }

        if (!imageFile) {
          addToast({
            title: "No image in clipboard",
            description: "Copy an image first, then tap the paste button.",
            variant: "info",
          });
          return;
        }

        const { importImageToWhiteboard } = await import("../assets/import-image");
        signal.throwIfAborted();
        await importImageToWhiteboard(
          editor,
          imageFile,
          pageManager,
          currentPage,
          { uploadFile, signal },
        );

        signal.throwIfAborted();
        onPagesChanged?.();
        addToast({
          title: "Image pasted",
          description: "Added clipboard image to whiteboard",
          variant: "success",
        });
      });
    } catch (err) {
      if (isAbortError(err)) return;
      const isDenied =
        err instanceof DOMException && err.name === "NotAllowedError";
      addToast({
        variant: "error",
        title: isDenied ? "Clipboard permission denied" : "Paste failed",
        description: isDenied
          ? "Allow clipboard access when prompted, then try again."
          : err instanceof Error
            ? err.message
            : "Could not read image from clipboard.",
      });
    }
  }, [editor, pageManager, onPagesChanged, runImport, addToast, currentPage, uploadFile]);

  useEffect(() => {
    if (!overlayActionsRef) return;
    const actions = overlayActionsRef.current;
    const paste = () => {
      void handlePaste();
    };
    actions.paste = paste;
    return () => {
      if (actions.paste === paste) {
        actions.paste = undefined;
      }
    };
  }, [overlayActionsRef, handlePaste]);

  return null;
}

/**
 * Image import: file input + insert on current page.
 */
function WhiteboardImageImport() {
  const editor = useEditor();
  const addToast = useWhiteboardToast();
  const { pageManager, onPagesChanged, currentPage, uploadFile, overlayActionsRef } =
    useWhiteboardToolbarContext();
  const imageInputRef = useRef<HTMLInputElement>(null);
  const [isImporting, setIsImporting] = useState(false);
  const [importPhase, setImportPhase] = useState<ImageImportPhase>("preparing");
  const { run: runImport } = useAbortableImport();

  useEffect(() => {
    if (!overlayActionsRef) return;
    const actions = overlayActionsRef.current;
    const openImagePicker = () => {
      imageInputRef.current?.click();
    };
    actions.openImagePicker = openImagePicker;
    return () => {
      if (actions.openImagePicker === openImagePicker) {
        actions.openImagePicker = undefined;
      }
    };
  }, [overlayActionsRef]);

  const handleImageFileSelected = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      e.target.value = "";
      if (!file || !pageManager) return;

      setIsImporting(true);
      setImportPhase("preparing");
      try {
        await runImport(async (signal) => {
          const { importImageToWhiteboard } = await import("../assets/import-image");
          signal.throwIfAborted();
          await importImageToWhiteboard(
            editor,
            file,
            pageManager,
            currentPage,
            { onPhaseChange: setImportPhase, uploadFile, signal }
          );

          signal.throwIfAborted();
          onPagesChanged?.();
          addToast({
            title: "Image imported",
            description: `Added ${file.name} to whiteboard`,
            variant: "success",
          });
        });
      } catch (err) {
        if (isAbortError(err)) return;
        addToast({
          variant: "error",
          title: "Import failed",
          description:
            err instanceof Error ? err.message : "Failed to import image",
        });
      } finally {
        setIsImporting(false);
      }
    },
    [currentPage, editor, onPagesChanged, pageManager, runImport, addToast, uploadFile]
  );

  if (!pageManager) return null;

  return (
    <>
      <input
        type="file"
        ref={imageInputRef}
        onChange={(event) => {
          void handleImageFileSelected(event);
        }}
        accept={WHITEBOARD_IMAGE_ACCEPT_ATTR}
        {...stylex.props(styles.hiddenInput)}
      />
      {isImporting && importPhase !== "uploading" && (
        <div {...stylex.props(styles.importChip)}>
          <Loader2 size={12} {...stylex.props(progress.spin, styles.importSpinner)} />
          <span {...stylex.props(styles.importLabel)}>
            {importPhase === "placing"
                ? "Placing image..."
                : "Preparing image..."}
          </span>
        </div>
      )}
    </>
  );
}
