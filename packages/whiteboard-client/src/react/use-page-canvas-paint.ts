import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import type {
  BoardDocument,
  BoardElement,
  ElementId,
  PageRecord,
  Rect,
} from "@orbmeet/whiteboard-core/document";
import type { BoardController, BoardUiState } from "../engine/controller.ts";
import { renderActivePageCanvas, renderStaticPageCanvas } from "../engine/renderer.ts";

export interface UsePageCanvasPaintOptions {
  doc: BoardDocument;
  page: PageRecord;
  elements: readonly BoardElement[];
  zoom: number;
  controller: BoardController;
  ui: BoardUiState;
  resolveImage: (src: string) => HTMLImageElement | null;
  canEdit: boolean;
  marqueeRect: Rect | null;
  snipRect: Rect | null;
  staticCanvasRef: RefObject<HTMLCanvasElement | null>;
  activeCanvasRef: RefObject<HTMLCanvasElement | null>;
}

/**
 * Drives the dual-layer Canvas2D pipeline for one page:
 * - Static canvas caches paper, PDFs, and committed elements and repaints only
 *   when its dirty signature changes.
 * - Active canvas paints 60/120fps ephemeral strokes, previews, and selection
 *   via coalesced requestAnimationFrame without triggering React re-renders.
 */
export function usePageCanvasPaint({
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
}: UsePageCanvasPaintOptions): number {
  const rafRef = useRef<number | null>(null);
  const hadDomPreviewRef = useRef(false);
  const lastStaticSigRef = useRef<{
    doc: BoardDocument | null;
    page: PageRecord | null;
    resolveImage: ((src: string) => HTMLImageElement | null) | null;
    settledZoom: number;
    editingElementId: ElementId | null;
    hiddenKey: string;
    boundArrowSig: string;
  }>({
    doc: null,
    page: null,
    resolveImage: null,
    settledZoom: 0,
    editingElementId: null,
    hiddenKey: "",
    boundArrowSig: "",
  });

  const [domPreviewTick, setDomPreviewTick] = useState(0);
  const [settledZoom, setSettledZoom] = useState(zoom);

  // Debounce backing-buffer re-rasterization while zooming smoothly
  useEffect(() => {
    const ratio = zoom / Math.max(0.01, settledZoom);
    if (ratio > 1.4 || ratio < 0.7) {
      setSettledZoom(zoom);
      return;
    }
    const timer = setTimeout(() => setSettledZoom(zoom), 120);
    return () => clearTimeout(timer);
  }, [zoom, settledZoom]);

  // Keep latest render inputs in a ref (updated inside effects) so the direct-rAF
  // canvas renderer always paints live strokes, erases, and drags without React
  // reconciliation or React Compiler stale-closure memoization on mutable controller state.
  const paintInputsRef = useRef({
    doc,
    page,
    elements,
    resolveImage,
    settledZoom,
    zoom,
    selectedIds: ui.selectedIds,
    editingElementId: ui.editingElementId,
    tool: ui.tool,
    canEdit,
    marqueeRect,
    snipRect,
  });

  const paintCanvases = useCallback(() => {
    const inp = paintInputsRef.current;
    const hiddenIds = controller.getHiddenStaticIdsForPage(inp.page.id);
    const previewOverrides = controller.getPreviewOverridesForPage(inp.page.id);
    const hiddenKey = hiddenIds.size === 0 ? "" : [...hiddenIds].sort().join(",");

    // Compute a bound-arrow signature ONLY when a static line/arrow on this page
    // is bound to an element currently in `previewOverrides`. This avoids
    // repainting the full static canvas at 120Hz during unbound drags or erases.
    let boundArrowSig = "";
    if (previewOverrides.size > 0) {
      for (const el of inp.elements) {
        if (el.type !== "shape" || (el.kind !== "line" && el.kind !== "arrow") || hiddenIds.has(el.id)) {
          continue;
        }
        const s = el.startBinding ? previewOverrides.get(el.startBinding.elementId) : undefined;
        const e = el.endBinding ? previewOverrides.get(el.endBinding.elementId) : undefined;
        if (s) boundArrowSig += `${s.id}:${s.x},${s.y},${s.w},${s.h},${s.rotation ?? 0};`;
        if (e) boundArrowSig += `${e.id}:${e.x},${e.y},${e.w},${e.h},${e.rotation ?? 0};`;
      }
    }

    const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    const scale = Math.max(1, Math.min(dpr * Math.max(1, inp.settledZoom), 3));
    const pixelW = Math.round(inp.page.width * scale);
    const pixelH = Math.round(inp.page.height * scale);

    // Layer 1: Static page canvas (repainted only when committed doc, zoom,
    // hidden static IDs, editing label, or bound-arrow targets actually change).
    const prevStatic = lastStaticSigRef.current;
    const staticNeedsPaint =
      prevStatic.doc !== inp.doc
      || prevStatic.page !== inp.page
      || prevStatic.resolveImage !== inp.resolveImage
      || prevStatic.settledZoom !== inp.settledZoom
      || prevStatic.editingElementId !== inp.editingElementId
      || prevStatic.hiddenKey !== hiddenKey
      || prevStatic.boundArrowSig !== boundArrowSig;

    if (staticNeedsPaint) {
      const staticCanvas = staticCanvasRef.current;
      if (staticCanvas) {
        if (staticCanvas.width !== pixelW || staticCanvas.height !== pixelH) {
          staticCanvas.width = pixelW;
          staticCanvas.height = pixelH;
        }
        const ctx = staticCanvas.getContext("2d");
        if (ctx) {
          ctx.setTransform(scale, 0, 0, scale, 0, 0);
          renderStaticPageCanvas(ctx, {
            doc: inp.doc,
            page: inp.page,
            resolveImage: inp.resolveImage,
            hiddenIds,
            previewOverrides,
            editingElementId: inp.editingElementId,
          });
          lastStaticSigRef.current = {
            doc: inp.doc,
            page: inp.page,
            resolveImage: inp.resolveImage,
            settledZoom: inp.settledZoom,
            editingElementId: inp.editingElementId,
            hiddenKey,
            boundArrowSig,
          };
        }
      }
    }

    // Layer 2: Active 60/120fps overlay canvas (direct imperative draw).
    const activeCanvas = activeCanvasRef.current;
    if (activeCanvas) {
      if (activeCanvas.width !== pixelW || activeCanvas.height !== pixelH) {
        activeCanvas.width = pixelW;
        activeCanvas.height = pixelH;
      }
      const ctx = activeCanvas.getContext("2d");
      if (ctx) {
        ctx.setTransform(scale, 0, 0, scale, 0, 0);
        renderActivePageCanvas(ctx, {
          doc: inp.doc,
          page: inp.page,
          resolveImage: inp.resolveImage,
          previewElements: [...previewOverrides.values()],
          previewOverrides,
          liveStrokes: controller.getLiveStrokesForPage(inp.page.id),
          liveLasers: controller.getLiveLasersForPage(inp.page.id),
          remoteCursors: controller.getRemoteCursorsForPage(inp.page.id),
          eraserCursor: inp.tool === "eraser" ? controller.getEraserCursor() : null,
          bindingHighlight: controller.getBindingHighlight(),
          selectedIds: inp.selectedIds,
          editingElementId: inp.editingElementId,
          marqueeRect: inp.marqueeRect,
          snipRect: inp.snipRect,
          zoom: inp.zoom,
          isReadonly: !inp.canEdit,
          showSelection: inp.tool === "select",
        });
      }
    }

    // Only trigger a React update for DOM overlays when a text or table element
    // on this page is actively being previewed (or just finished previewing).
    let hasDomPreview = false;
    for (const el of previewOverrides.values()) {
      if (el.type === "text" || el.type === "table") {
        hasDomPreview = true;
        break;
      }
    }
    if (hasDomPreview || hadDomPreviewRef.current) {
      hadDomPreviewRef.current = hasDomPreview;
      setDomPreviewTick((t) => t + 1);
    }
  }, [controller, staticCanvasRef, activeCanvasRef]);

  // Coalesce ephemeral notifications onto requestAnimationFrame (no React re-render per ink/drag frame!)
  useEffect(() => {
    return controller.subscribeEphemeral(() => {
      if (rafRef.current !== null) return;
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = null;
        paintCanvases();
      });
    });
  }, [controller, paintCanvases]);

  // Sync latest paint inputs and repaint canvases whenever React-managed props or selection/zoom change.
  useEffect(() => {
    paintInputsRef.current = {
      doc,
      page,
      elements,
      resolveImage,
      settledZoom,
      zoom,
      selectedIds: ui.selectedIds,
      editingElementId: ui.editingElementId,
      tool: ui.tool,
      canEdit,
      marqueeRect,
      snipRect,
    };
    paintCanvases();
  }, [
    paintCanvases,
    doc,
    page,
    elements,
    resolveImage,
    settledZoom,
    zoom,
    ui.selectedIds,
    ui.editingElementId,
    ui.tool,
    canEdit,
    marqueeRect,
    snipRect,
  ]);

  useEffect(() => () => {
    if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
  }, []);

  return domPreviewTick;
}
