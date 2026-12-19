import { useEffect, useMemo, useRef } from "react";
import {
  pageElements,
  type BoardDocument,
  type PageRecord,
  type Rect,
  type TableElement,
  type TextElement,
} from "@orbmeet/whiteboard-core/document";
import { plainTextToRichText, richTextToPlainText } from "@orbmeet/whiteboard-core/math";
import type { EphemeralEvent } from "@orbmeet/whiteboard-core/wire";
import * as stylex from "@stylexjs/stylex";
import type { BoardController } from "../engine/controller.ts";
import { InlineShapeLabelEditor } from "./inline-shape-label-editor.tsx";
import { RichTextBlock } from "./rich-text-block.tsx";
import { TableBlock } from "./table-block.tsx";
import { canMutateFromUi, useBoardUi } from "./use-board-store.ts";
import { usePageCanvasPaint } from "./use-page-canvas-paint.ts";
import { usePageGestures } from "./use-page-gestures.ts";

const styles = stylex.create({
  staticCanvas: {
    display: "block",
    width: "100%",
    height: "100%",
    pointerEvents: "none",
  },
  activeCanvas: (cursor: string) => ({
    position: "absolute",
    inset: 0,
    display: "block",
    width: "100%",
    height: "100%",
    cursor,
    touchAction: "none",
  }),
  domOverlay: {
    position: "absolute",
    inset: 0,
    pointerEvents: "none",
    overflow: "hidden",
  },
  emptySlot: {
    position: "absolute",
    inset: 0,
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    pointerEvents: "none",
  },
  decorationSlot: {
    position: "absolute",
    inset: 0,
    pointerEvents: "none",
  },
});

export interface PageSurfaceNodes {
  canvas: HTMLCanvasElement | null;
  domOverlay: HTMLDivElement | null;
}

interface PageViewProps {
  doc: BoardDocument;
  page: PageRecord;
  stackX: number;
  stackY: number;
  zoom: number;
  controller: BoardController;
  resolveImage: (src: string) => HTMLImageElement | null;
  onEphemeral?: (event: EphemeralEvent) => void;
  onPresenterFocus?: (pageId: string, point: { x: number; y: number }) => void;
  onSnipCapture?: (page: PageRecord, rect: Rect, nodes: PageSurfaceNodes) => void;
  registerSurface?: (pageId: string, nodes: PageSurfaceNodes | null) => void;
  isMultiTouchActive?: () => boolean;
  onGestureActiveChange?: (active: boolean) => void;
  spacePanActive?: boolean;
  readOnly?: boolean;
}

/**
 * One virtualized whiteboard page with dual-layer Canvas2D:
 * - Static canvas caches paper background + PDF + committed ink/shapes/images.
 * - Active canvas paints 60/120fps live strokes, gesture previews, selection
 *   handles, lasers, eraser cursor, and remote presence without dirtying the static layer.
 * - Aligned DOM overlay renders unified rich-text + KaTeX math blocks, truth tables,
 *   inline shape label editors, and plugin decorations.
 */
export function PageView({
  doc,
  page,
  stackX,
  stackY,
  zoom,
  controller,
  resolveImage,
  onEphemeral,
  onPresenterFocus,
  onSnipCapture,
  registerSurface,
  isMultiTouchActive,
  onGestureActiveChange,
  spacePanActive = false,
  readOnly = false,
}: PageViewProps) {
  const staticCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const activeCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const domOverlayRef = useRef<HTMLDivElement | null>(null);

  const ui = useBoardUi(controller);
  const canEdit = !readOnly && canMutateFromUi(ui);
  const inkActive = canEdit
    && !spacePanActive
    && (ui.tool === "pen" || ui.tool === "highlighter" || ui.tool === "eraser");
  const canvasPointerGuard = canEdit
    && !spacePanActive
    && !ui.editingElementId
    && (inkActive
      || ui.tool === "select"
      || ui.tool === "shape"
      || ui.tool === "laser"
      || ui.tool === "snip");

  // Safari can turn repeated strokes or drags into native text selection / callouts.
  // React's touch listeners are passive, so cancel native selection on the canvas
  // across all interactive tools while keeping text/table editing gestures native.
  useEffect(() => {
    const canvas = activeCanvasRef.current;
    if (!canvas || !canvasPointerGuard) return;
    const preventSelection = (event: Event) => {
      if (event.cancelable) event.preventDefault();
    };
    canvas.addEventListener("touchstart", preventSelection, { passive: false });
    canvas.addEventListener("selectstart", preventSelection);
    canvas.addEventListener("contextmenu", preventSelection);
    return () => {
      canvas.removeEventListener("touchstart", preventSelection);
      canvas.removeEventListener("selectstart", preventSelection);
      canvas.removeEventListener("contextmenu", preventSelection);
    };
  }, [canvasPointerGuard]);

  useEffect(() => {
    registerSurface?.(page.id, {
      canvas: staticCanvasRef.current,
      domOverlay: domOverlayRef.current,
    });
    return () => registerSurface?.(page.id, null);
  }, [page.id, registerSurface]);

  const elements = useMemo(() => pageElements(doc, page.id), [doc, page.id]);

  const {
    hoverMoveCursor,
    marqueeRect,
    snipRect,
    handlePointerDown,
    handlePointerMove,
    handlePointerUp,
    handlePointerCancel,
    handlePointerLeave,
    handleMouseDown,
    handleDoubleClick,
  } = usePageGestures({
    doc,
    page,
    elements,
    zoom,
    controller,
    ui,
    canEdit,
    inkActive,
    canvasPointerGuard,
    readOnly,
    spacePanActive,
    isMultiTouchActive,
    onGestureActiveChange,
    onEphemeral,
    onPresenterFocus,
    onSnipCapture,
    staticCanvasRef,
    activeCanvasRef,
    domOverlayRef,
  });

  const domPreviewTick = usePageCanvasPaint({
    doc,
    page,
    elements,
    zoom,
    controller,
    ui,
    resolveImage,
    canEdit,
    marqueeRect,
    snipRect,
    staticCanvasRef,
    activeCanvasRef,
  });

  const domPreviewOverrides = useMemo(() => {
    void domPreviewTick;
    return controller.getPreviewOverridesForPage(page.id);
  }, [controller, page.id, domPreviewTick]);

  const textElements = elements
    .filter((el): el is TextElement => el.type === "text")
    .map((el) => (domPreviewOverrides.get(el.id) as TextElement | undefined) ?? el);
  const tableElements = elements
    .filter((el): el is TableElement => el.type === "table")
    .map((el) => (domPreviewOverrides.get(el.id) as TableElement | undefined) ?? el);
  const editingShape = useMemo(() => {
    if (!ui.editingElementId || ui.tool !== "select") return null;
    const el = doc.elements[ui.editingElementId];
    if (el && el.pageId === page.id && el.type === "shape" && el.kind !== "line" && el.kind !== "arrow") {
      return el;
    }
    return null;
  }, [doc.elements, page.id, ui.editingElementId, ui.tool]);

  const isPageEmpty = useMemo(
    () => elements.every((el) => el.type === "image" && el.isPageBackground),
    [elements],
  );

  const plugins = controller.getPlugins();
  const canvasCursor = spacePanActive || ui.tool === "hand"
    ? "grab"
    : ui.tool === "select"
      ? (hoverMoveCursor ? "move" : "default")
      : ui.tool === "eraser"
        ? "none"
        : "crosshair";

  return (
    <div
      className="om-wb-page-shell"
      data-whiteboard-page-id={page.id}
      style={{
        width: page.width,
        height: page.height,
        transform: `translate3d(${stackX}px, ${stackY}px, 0)`,
      }}
    >
      <canvas ref={staticCanvasRef} {...stylex.props(styles.staticCanvas)} />

      <canvas
        ref={activeCanvasRef}
        data-wb-ink={inkActive || undefined}
        data-wb-pen-surface={canvasPointerGuard || undefined}
        {...stylex.props(styles.activeCanvas(canvasCursor))}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerCancel}
        onPointerLeave={handlePointerLeave}
        onMouseDown={handleMouseDown}
        onDoubleClick={handleDoubleClick}
      />

      <div ref={domOverlayRef} {...stylex.props(styles.domOverlay)}>
        {textElements.map((el) => (
          <RichTextBlock
            key={el.id}
            element={el}
            isEditing={ui.editingElementId === el.id}
            canEdit={canEdit}
            onCommit={(content, nextH) => {
              if (!richTextToPlainText(content).trim()) {
                controller.deleteElements([el.id]);
                return;
              }
              controller.dispatchOp({
                op: "element.patch",
                elementId: el.id,
                patch: nextH ? { content, h: nextH } : { content },
              });
            }}
            onExitEdit={() => {
              const latest = controller.store.document.elements[el.id];
              if (latest?.type === "text" && !richTextToPlainText(latest.content).trim()) {
                controller.discardUntouchedElement(el.id);
              }
              controller.patchUi({ editingElementId: null });
            }}
            subscribeReset={(listener) => controller.subscribeReset(listener)}
          />
        ))}

        {tableElements.map((el) => {
          const isEditingTable = ui.tool === "select" && ui.editingElementId === el.id;
          const isSingleSelected = ui.tool === "select" && ui.selectedIds.size === 1 && ui.selectedIds.has(el.id);
          return (
            <TableBlock
              key={el.id}
              element={el}
              showToolbar={canEdit && (isEditingTable || isSingleSelected)}
              isEditing={isEditingTable}
              canEdit={canEdit}
              onEdit={(op) => controller.dispatchOp(op)}
              onExitEdit={() => controller.patchUi({ editingElementId: null })}
              subscribeReset={(listener) => controller.subscribeReset(listener)}
            />
          );
        })}

        {editingShape && canEdit && (
          <InlineShapeLabelEditor
            element={editingShape}
            onCommit={(text) => {
              controller.dispatchOp({
                op: "element.patch",
                elementId: editingShape.id,
                patch: { label: text.trim() ? plainTextToRichText(text) : null },
              });
            }}
            onExit={() => controller.patchUi({ editingElementId: null })}
            subscribeReset={(listener) => controller.subscribeReset(listener)}
          />
        )}

        {plugins.map((plugin) =>
          plugin.pageDecorations?.map((dec) => (
            <div key={`${plugin.id}:${dec.id}`} {...stylex.props(styles.decorationSlot)}>
              {dec.render(page, elements)}
            </div>
          )),
        )}

        {isPageEmpty && canEdit && plugins.some((p) => p.emptyPageSlot) && (
          <div {...stylex.props(styles.emptySlot)}>
            {plugins.map((plugin) =>
              plugin.emptyPageSlot ? (
                <div key={plugin.id} style={{ pointerEvents: "auto" }}>
                  {plugin.emptyPageSlot(page, controller)}
                </div>
              ) : null,
            )}
          </div>
        )}
      </div>
    </div>
  );
}
