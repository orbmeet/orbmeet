import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  pageElements,
  type BoardDocument,
  type PageRecord,
  type Rect,
  type ShapeElement,
  type StrokePoint,
  type TableElement,
  type TextElement,
} from "@orbmeet/whiteboard-core/document";
import { createEmptyRichTextDoc } from "@orbmeet/whiteboard-core/math";
import type { AtomicBoardOp } from "@orbmeet/whiteboard-core/ops";
import type { EphemeralEvent } from "@orbmeet/whiteboard-core/wire";
import * as stylex from "@stylexjs/stylex";
import type { BoardController } from "../engine/controller.ts";
import {
  hitTestPageMarquee,
  hitTestPagePoint,
  hitTestResizeHandle,
  selectionBounds,
  type ResizeHandle,
} from "../engine/hit-test.ts";
import {
  hitTestStrokeSegment,
  normalizeStrokePoints,
  simplifyStrokePoints,
} from "../engine/ink.ts";
import { renderPageCanvas } from "../engine/renderer.ts";
import { RichTextBlock } from "./rich-text-block.tsx";
import { TableBlock } from "./table-block.tsx";

const styles = stylex.create({
  canvas: (cursor: string) => ({
    display: "block",
    width: "100%",
    height: "100%",
    cursor,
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

interface PageViewProps {
  doc: BoardDocument;
  page: PageRecord;
  stackX: number;
  stackY: number;
  zoom: number;
  controller: BoardController;
  resolveImage: (src: string) => HTMLImageElement | null;
  onEphemeral?: (event: EphemeralEvent) => void;
  onSnipCapture?: (page: PageRecord, rect: Rect, canvas: HTMLCanvasElement) => void;
  registerCanvas?: (pageId: string, canvas: HTMLCanvasElement | null) => void;
  readOnly?: boolean;
}

type ActiveGesture =
  | { kind: "stroke"; strokeId: string; points: StrokePoint[]; lastSentIdx: number; tool: "pen" | "highlighter"; color: string; size: number; opacity: number }
  | { kind: "eraser"; prevX: number; prevY: number; deleted: Set<string> }
  | { kind: "laser"; points: [number, number][] }
  | { kind: "shape"; id: string; startX: number; startY: number }
  | { kind: "drag"; startX: number; startY: number; originals: Map<string, { x: number; y: number }> }
  | { kind: "resize"; elementId: string; handle: ResizeHandle; startX: number; startY: number; orig: Rect }
  | { kind: "marquee"; startX: number; startY: number }
  | { kind: "snip"; startX: number; startY: number };

/**
 * One virtualized whiteboard page: crisp high-DPI Canvas2D for ink/shapes/PDF
 * backgrounds + aligned DOM overlay for unified text+KaTeX blocks, truth
 * tables, and plugin decorations.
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
  onSnipCapture,
  registerCanvas,
  readOnly = false,
}: PageViewProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const gestureRef = useRef<ActiveGesture | null>(null);
  const [marqueeRect, setMarqueeRect] = useState<Rect | null>(null);
  const [snipRect, setSnipRect] = useState<Rect | null>(null);
  const [ephemeralTick, setEphemeralTick] = useState(0);

  const ui = controller.ui;
  const canEdit = !readOnly && controller.canMutate;
  const elements = useMemo(() => pageElements(doc, page.id), [doc, page.id]);
  const textElements = useMemo(
    () => elements.filter((el): el is TextElement => el.type === "text"),
    [elements],
  );
  const tableElements = useMemo(
    () => elements.filter((el): el is TableElement => el.type === "table"),
    [elements],
  );
  const isPageEmpty = useMemo(
    () => elements.every((el) => el.type === "image" && el.isPageBackground),
    [elements],
  );

  useEffect(() => {
    registerCanvas?.(page.id, canvasRef.current);
    return () => registerCanvas?.(page.id, null);
  }, [page.id, registerCanvas]);

  useEffect(() => controller.subscribeEphemeral(() => setEphemeralTick((t) => t + 1)), [controller]);

  // Paint high-DPI Canvas2D surface
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    const scale = Math.max(1, Math.min(dpr * Math.max(1, zoom), 3));
    const pixelW = Math.round(page.width * scale);
    const pixelH = Math.round(page.height * scale);
    if (canvas.width !== pixelW || canvas.height !== pixelH) {
      canvas.width = pixelW;
      canvas.height = pixelH;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    renderPageCanvas(ctx, {
      doc,
      page,
      resolveImage,
      liveStrokes: controller.getLiveStrokesForPage(page.id),
      liveLasers: controller.getLiveLasersForPage(page.id),
      remoteCursors: controller.getRemoteCursorsForPage(page.id),
      selectedIds: ui.selectedIds,
      marqueeRect,
      snipRect,
      zoom,
      isReadonly: !canEdit,
    });
  }, [doc, page, resolveImage, controller, ui.selectedIds, marqueeRect, snipRect, zoom, canEdit, ephemeralTick]);

  const toPagePoint = useCallback((clientX: number, clientY: number): { x: number; y: number } => {
    const canvas = canvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    return {
      x: ((clientX - rect.left) / Math.max(1, rect.width)) * page.width,
      y: ((clientY - rect.top) / Math.max(1, rect.height)) * page.height,
    };
  }, [page.width, page.height]);

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.button === 1 || ui.tool === "hand" || readOnly) return;
    const pt = toPagePoint(e.clientX, e.clientY);
    controller.patchUi({ activePageId: page.id });

    // Laser works for any participant (even view-only presenters/teachers)
    if (ui.tool === "laser") {
      e.stopPropagation();
      e.currentTarget.setPointerCapture(e.pointerId);
      const points: [number, number][] = [[pt.x, pt.y]];
      gestureRef.current = { kind: "laser", points };
      controller.setLocalLaser({ sessionId: "local", pageId: page.id, color: "#ef4444", points });
      onEphemeral?.({ kind: "laser", pageId: page.id, points, color: "#ef4444", active: true });
      return;
    }

    if (!canEdit) return;

    if (ui.tool === "pen" || ui.tool === "highlighter") {
      e.stopPropagation();
      e.currentTarget.setPointerCapture(e.pointerId);
      controller.clearSelection();
      const pressure = e.pointerType === "pen" && e.pressure > 0 ? e.pressure : 0.5;
      const strokeId = `str_${crypto.randomUUID().slice(0, 12)}`;
      const tool = ui.tool;
      const color = tool === "highlighter" ? ui.highlighterColor : ui.strokeColor;
      const size = tool === "highlighter" ? ui.strokeSize * 2 : ui.strokeSize;
      const opacity = tool === "highlighter" ? 0.36 : 1;
      const startPt: StrokePoint = [pt.x, pt.y, pressure];
      gestureRef.current = {
        kind: "stroke",
        strokeId,
        points: [startPt],
        lastSentIdx: 0,
        tool,
        color,
        size,
        opacity,
      };
      controller.setLocalLiveStroke({ strokeId, pageId: page.id, tool, color, size, opacity, points: [startPt] });
      onEphemeral?.({
        kind: "stroke.start",
        strokeId,
        pageId: page.id,
        tool,
        color,
        size,
        opacity,
        point: startPt,
      });
      return;
    }

    if (ui.tool === "eraser") {
      e.stopPropagation();
      e.currentTarget.setPointerCapture(e.pointerId);
      gestureRef.current = { kind: "eraser", prevX: pt.x, prevY: pt.y, deleted: new Set() };
      return;
    }

    if (ui.tool === "text") {
      e.stopPropagation();
      const id = `txt_${crypto.randomUUID().slice(0, 12)}`;
      const textEl: TextElement = {
        id,
        type: "text",
        pageId: page.id,
        zIndex: controller.topZIndex(page.id),
        x: Math.max(16, Math.min(page.width - 280, pt.x)),
        y: Math.max(16, Math.min(page.height - 80, pt.y)),
        w: 280,
        h: 48,
        rotation: 0,
        locked: false,
        content: createEmptyRichTextDoc(),
        color: ui.strokeColor,
        fontSize: 20,
        align: "left",
        autoHeight: true,
      };
      controller.insertElements([textEl]);
      controller.patchUi({
        tool: "select",
        selectedIds: new Set([id]),
        editingElementId: id,
      });
      return;
    }

    if (ui.tool === "table") {
      e.stopPropagation();
      const id = `tbl_${crypto.randomUUID().slice(0, 12)}`;
      const tableEl: TableElement = {
        id,
        type: "table",
        pageId: page.id,
        zIndex: controller.topZIndex(page.id),
        x: Math.max(16, Math.min(page.width - 320, pt.x)),
        y: Math.max(16, Math.min(page.height - 160, pt.y)),
        w: 320,
        h: 144,
        rotation: 0,
        locked: false,
        cells: [
          ["$p$", "$q$", "$p and q$"],
          ["T", "T", "T"],
          ["T", "F", "F"],
          ["F", "F", "F"],
        ],
        headerRow: true,
        color: "#111827",
      };
      controller.insertElements([tableEl]);
      controller.patchUi({ tool: "select", selectedIds: new Set([id]), editingElementId: id });
      return;
    }

    if (ui.tool === "shape") {
      e.stopPropagation();
      e.currentTarget.setPointerCapture(e.pointerId);
      const id = `shp_${crypto.randomUUID().slice(0, 12)}`;
      const isSticky = ui.shapeKind === "sticky";
      const shape: ShapeElement = {
        id,
        type: "shape",
        kind: ui.shapeKind,
        pageId: page.id,
        zIndex: controller.topZIndex(page.id),
        x: pt.x,
        y: pt.y,
        w: isSticky ? 180 : 2,
        h: isSticky ? 180 : 2,
        rotation: 0,
        locked: false,
        strokeColor: isSticky ? "#ca8a04" : ui.strokeColor,
        fillColor: isSticky ? "#fef08a" : ui.fillColor,
        strokeWidth: isSticky ? 1.5 : ui.strokeSize,
        dash: "solid",
        opacity: 1,
        ...(ui.shapeKind === "line" || ui.shapeKind === "arrow" ? { points: [[0, 0], [2, 2]] } : {}),
      };
      controller.insertElements([shape]);
      controller.select([id]);
      gestureRef.current = { kind: "shape", id, startX: pt.x, startY: pt.y };
      return;
    }

    if (ui.tool === "snip") {
      e.stopPropagation();
      e.currentTarget.setPointerCapture(e.pointerId);
      gestureRef.current = { kind: "snip", startX: pt.x, startY: pt.y };
      setSnipRect({ x: pt.x, y: pt.y, w: 0, h: 0 });
      return;
    }

    if (ui.tool === "select") {
      e.stopPropagation();
      e.currentTarget.setPointerCapture(e.pointerId);

      // Check resize handle on single selected non-stroke element first
      const selected = controller.getSelectedElements().filter((el) => el.pageId === page.id);
      if (selected.length === 1 && selected[0].type !== "stroke") {
        const bounds = selectionBounds(selected);
        if (bounds) {
          const handle = hitTestResizeHandle(bounds, pt.x, pt.y, zoom);
          if (handle) {
            gestureRef.current = {
              kind: "resize",
              elementId: selected[0].id,
              handle,
              startX: pt.x,
              startY: pt.y,
              orig: bounds,
            };
            return;
          }
        }
      }

      const hit = hitTestPagePoint(doc, page.id, pt.x, pt.y, 8 / Math.max(0.4, zoom));
      if (hit) {
        const nextSelection = e.shiftKey
          ? new Set([...ui.selectedIds, hit.id])
          : (ui.selectedIds.has(hit.id) ? ui.selectedIds : new Set([hit.id]));
        controller.patchUi({ selectedIds: nextSelection, editingElementId: null });
        const originals = new Map<string, { x: number; y: number }>();
        for (const id of nextSelection) {
          const el = doc.elements[id];
          if (el && el.pageId === page.id && !el.locked) {
            originals.set(id, { x: el.x, y: el.y });
          }
        }
        gestureRef.current = { kind: "drag", startX: pt.x, startY: pt.y, originals };
      } else {
        controller.clearSelection();
        gestureRef.current = { kind: "marquee", startX: pt.x, startY: pt.y };
        setMarqueeRect({ x: pt.x, y: pt.y, w: 0, h: 0 });
      }
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const pt = toPagePoint(e.clientX, e.clientY);
    const g = gestureRef.current;

    if (!g) {
      if (e.buttons > 0) {
        onEphemeral?.({ kind: "presence", pageId: page.id, cursor: pt, active: true });
      }
      return;
    }
    e.stopPropagation();

    if (g.kind === "stroke") {
      const pressure = e.pointerType === "pen" && e.pressure > 0 ? e.pressure : 0.5;
      const last = g.points[g.points.length - 1];
      if (Math.hypot(pt.x - last[0], pt.y - last[1]) < 1.2) return;
      g.points.push([pt.x, pt.y, pressure]);
      controller.setLocalLiveStroke({
        strokeId: g.strokeId,
        pageId: page.id,
        tool: g.tool,
        color: g.color,
        size: g.size,
        opacity: g.opacity,
        points: g.points,
      });
      if (g.points.length - g.lastSentIdx >= 4) {
        const chunk = g.points.slice(g.lastSentIdx + 1);
        g.lastSentIdx = g.points.length - 1;
        onEphemeral?.({ kind: "stroke.points", strokeId: g.strokeId, pageId: page.id, points: chunk });
      }
      return;
    }

    if (g.kind === "eraser") {
      const radius = 14 / Math.max(0.5, zoom);
      const toDelete: string[] = [];
      for (const el of elements) {
        if (el.type === "stroke" && !el.locked && !g.deleted.has(el.id)) {
          if (hitTestStrokeSegment(el, g.prevX, g.prevY, pt.x, pt.y, radius)) {
            g.deleted.add(el.id);
            toDelete.push(el.id);
          }
        }
      }
      g.prevX = pt.x;
      g.prevY = pt.y;
      if (toDelete.length > 0) {
        controller.dispatchOp({ op: "element.delete", elementIds: toDelete });
      }
      return;
    }

    if (g.kind === "laser") {
      g.points.push([pt.x, pt.y]);
      if (g.points.length > 48) g.points.shift();
      controller.setLocalLaser({ sessionId: "local", pageId: page.id, color: "#ef4444", points: [...g.points] });
      onEphemeral?.({ kind: "laser", pageId: page.id, points: g.points, color: "#ef4444", active: true });
      return;
    }

    if (g.kind === "shape") {
      const dx = pt.x - g.startX;
      const dy = pt.y - g.startY;
      const el = doc.elements[g.id];
      if (!el || el.type !== "shape") return;
      if (el.kind === "line" || el.kind === "arrow") {
        const minX = Math.min(g.startX, pt.x);
        const minY = Math.min(g.startY, pt.y);
        controller.dispatchOp(
          {
            op: "element.patch",
            elementId: g.id,
            patch: {
              x: minX,
              y: minY,
              w: Math.max(2, Math.abs(dx)),
              h: Math.max(2, Math.abs(dy)),
              points: [
                [g.startX - minX, g.startY - minY],
                [pt.x - minX, pt.y - minY],
              ],
            },
          },
          { recordHistory: false },
        );
      } else {
        controller.dispatchOp(
          {
            op: "element.patch",
            elementId: g.id,
            patch: {
              x: Math.min(g.startX, pt.x),
              y: Math.min(g.startY, pt.y),
              w: Math.max(8, Math.abs(dx)),
              h: Math.max(8, Math.abs(dy)),
            },
          },
          { recordHistory: false },
        );
      }
      return;
    }

    if (g.kind === "drag") {
      const dx = pt.x - g.startX;
      const dy = pt.y - g.startY;
      const ops: AtomicBoardOp[] = [];
      for (const [id, orig] of g.originals) {
        ops.push({ op: "element.patch", elementId: id, patch: { x: orig.x + dx, y: orig.y + dy } });
      }
      if (ops.length > 0) {
        controller.dispatchOp(ops.length === 1 ? ops[0] : { op: "batch", ops }, { recordHistory: false });
      }
      return;
    }

    if (g.kind === "resize") {
      const dx = pt.x - g.startX;
      const dy = pt.y - g.startY;
      let { x, y, w, h } = g.orig;
      if (g.handle.includes("e")) w = Math.max(24, w + dx);
      if (g.handle.includes("s")) h = Math.max(24, h + dy);
      if (g.handle.includes("w")) {
        const nextW = Math.max(24, w - dx);
        x += w - nextW;
        w = nextW;
      }
      if (g.handle.includes("n")) {
        const nextH = Math.max(24, h - dy);
        y += h - nextH;
        h = nextH;
      }
      controller.dispatchOp(
        { op: "element.patch", elementId: g.elementId, patch: { x, y, w, h } },
        { recordHistory: false },
      );
      return;
    }

    if (g.kind === "marquee" || g.kind === "snip") {
      const r: Rect = {
        x: Math.min(g.startX, pt.x),
        y: Math.min(g.startY, pt.y),
        w: Math.abs(pt.x - g.startX),
        h: Math.abs(pt.y - g.startY),
      };
      if (g.kind === "marquee") setMarqueeRect(r);
      else setSnipRect(r);
    }
  };

  const finishGesture = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const g = gestureRef.current;
    if (!g) return;
    gestureRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }

    if (g.kind === "stroke") {
      controller.setLocalLiveStroke(null);
      onEphemeral?.({ kind: "stroke.end", strokeId: g.strokeId, pageId: page.id });
      const simplified = simplifyStrokePoints(g.points);
      const norm = normalizeStrokePoints(simplified);
      controller.insertElements([
        {
          id: g.strokeId,
          type: "stroke",
          pageId: page.id,
          zIndex: controller.topZIndex(page.id),
          x: norm.x,
          y: norm.y,
          w: norm.w,
          h: norm.h,
          rotation: 0,
          locked: false,
          tool: g.tool,
          color: g.color,
          size: g.size,
          opacity: g.opacity,
          points: norm.points,
        },
      ]);
      return;
    }

    if (g.kind === "laser") {
      controller.setLocalLaser(null);
      onEphemeral?.({ kind: "laser", pageId: page.id, points: [], active: false });
      return;
    }

    if (g.kind === "marquee") {
      if (marqueeRect && (marqueeRect.w > 4 || marqueeRect.h > 4)) {
        const hits = hitTestPageMarquee(doc, page.id, marqueeRect);
        controller.select(hits.map((el) => el.id));
      }
      setMarqueeRect(null);
      return;
    }

    if (g.kind === "snip") {
      const captured = snipRect;
      setSnipRect(null);
      if (captured && captured.w > 12 && captured.h > 12 && canvasRef.current) {
        onSnipCapture?.(page, captured, canvasRef.current);
        controller.patchUi({ tool: "select" });
      }
    }
  };

  const handleDoubleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (!canEdit) return;
    const pt = toPagePoint(e.clientX, e.clientY);
    const hit = hitTestPagePoint(doc, page.id, pt.x, pt.y);
    if (hit && (hit.type === "text" || hit.type === "table")) {
      controller.patchUi({ selectedIds: new Set([hit.id]), editingElementId: hit.id });
    }
  };

  const plugins = controller.getPlugins();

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
      <canvas
        ref={canvasRef}
        {...stylex.props(
          styles.canvas(
            ui.tool === "hand"
              ? "grab"
              : ui.tool === "select"
                ? "default"
                : "crosshair",
          ),
        )}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={finishGesture}
        onPointerCancel={finishGesture}
        onDoubleClick={handleDoubleClick}
      />

      <div {...stylex.props(styles.domOverlay)}>
        {textElements.map((el) => (
          <RichTextBlock
            key={el.id}
            element={el}
            isEditing={ui.editingElementId === el.id}
            canEdit={canEdit}
            onCommit={(content, nextH) => {
              controller.dispatchOp({
                op: "element.patch",
                elementId: el.id,
                patch: nextH ? { content, h: nextH } : { content },
              });
            }}
            onExitEdit={() => controller.patchUi({ editingElementId: null })}
          />
        ))}

        {tableElements.map((el) => (
          <TableBlock
            key={el.id}
            element={el}
            isSelected={ui.selectedIds.has(el.id)}
            isEditing={ui.editingElementId === el.id}
            canEdit={canEdit}
            onPatch={(patch) => {
              controller.dispatchOp({ op: "element.patch", elementId: el.id, patch });
            }}
            onExitEdit={() => controller.patchUi({ editingElementId: null })}
          />
        ))}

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
