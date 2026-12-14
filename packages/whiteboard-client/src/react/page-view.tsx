import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  elementPlainText,
  pageElements,
  type BoardDocument,
  type BoardElement,
  type ElementBinding,
  type ElementId,
  type PageRecord,
  type Rect,
  type ShapeElement,
  type StrokePoint,
  type TableElement,
  type TextElement,
} from "@orbmeet/whiteboard-core/document";
import { createEmptyRichTextDoc, plainTextToRichText } from "@orbmeet/whiteboard-core/math";
import type { AtomicBoardOp } from "@orbmeet/whiteboard-core/ops";
import type { EphemeralEvent } from "@orbmeet/whiteboard-core/wire";
import * as stylex from "@stylexjs/stylex";
import type { BoardController } from "../engine/controller.ts";
import {
  buildAttachedLineSyncPatches,
  findBindingTarget,
  hitTestLineHandle,
  hitTestPageMarquee,
  hitTestPagePoint,
  hitTestResizeHandle,
  hitTestRotateHandle,
  resolveLinePagePoints,
  type LineHandle,
  type ResizeHandle,
} from "../engine/hit-test.ts";
import {
  hitTestStrokeSegment,
  normalizeStrokePoints,
  simulateVelocityPressure,
} from "../engine/ink.ts";
import { renderActivePageCanvas, renderStaticPageCanvas } from "../engine/renderer.ts";
import { RichTextBlock } from "./rich-text-block.tsx";
import { TableBlock } from "./table-block.tsx";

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
  shapeLabelBox: (
    left: number,
    top: number,
    width: number,
    height: number,
    rotationDeg: number,
    isSticky: boolean,
  ) => ({
    position: "absolute",
    left,
    top,
    width,
    height,
    transform: rotationDeg ? `rotate(${rotationDeg}deg)` : "none",
    transformOrigin: "center center",
    display: "flex",
    alignItems: isSticky ? "flex-start" : "center",
    justifyContent: isSticky ? "flex-start" : "center",
    paddingBlock: isSticky ? 10 : 6,
    paddingInline: isSticky ? 12 : 8,
    boxSizing: "border-box",
    pointerEvents: "auto",
  }),
  shapeLabelInput: (fontSize: number, color: string, isSticky: boolean) => ({
    width: "100%",
    height: "100%",
    resize: "none",
    borderWidth: 0,
    outline: "none",
    backgroundColor: "transparent",
    fontFamily: "inherit",
    fontSize,
    fontWeight: 500,
    lineHeight: 1.35,
    color,
    textAlign: isSticky ? "left" : "center",
  }),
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
  /** Emitted only during active content interactions (strokes, lasers, drags, etc.) — never on hover or pointer-leave. */
  onPresenterFocus?: (pageId: PageRecord["id"], point: { x: number; y: number }) => void;
  onSnipCapture?: (page: PageRecord, rect: Rect, nodes: PageSurfaceNodes) => void;
  registerSurface?: (pageId: string, nodes: PageSurfaceNodes | null) => void;
  isMultiTouchActive?: () => boolean;
  spacePanActive?: boolean;
  readOnly?: boolean;
}

type ActiveGesture =
  | {
    kind: "stroke";
    pointerId: number;
    pointerType: string;
    strokeId: string;
    points: StrokePoint[];
    lastSentIdx: number;
    lastTime: number;
    lastPressure: number;
    tool: "pen" | "highlighter";
    color: string;
    size: number;
    opacity: number;
  }
  | { kind: "eraser"; pointerId: number; prevX: number; prevY: number; deleted: Set<string> }
  | { kind: "laser"; pointerId: number; points: [number, number][] }
  | {
    kind: "shape";
    pointerId: number;
    draft: ShapeElement;
    startX: number;
    startY: number;
    moved: boolean;
  }
  | {
    kind: "drag";
    pointerId: number;
    startX: number;
    startY: number;
    originals: Map<ElementId, BoardElement>;
    moved: boolean;
  }
  | {
    kind: "resize";
    pointerId: number;
    element: BoardElement;
    handle: ResizeHandle;
    startX: number;
    startY: number;
    orig: Rect;
    moved: boolean;
  }
  | {
    kind: "rotate";
    pointerId: number;
    element: BoardElement;
    cx: number;
    cy: number;
    startAngle: number;
    origRotation: number;
    moved: boolean;
  }
  | {
    kind: "lineHandle";
    pointerId: number;
    element: ShapeElement;
    handle: LineHandle;
    startPoint: [number, number];
    endPoint: [number, number];
    startBinding: ElementBinding | null;
    endBinding: ElementBinding | null;
    bend: number;
    moved: boolean;
  }
  | { kind: "marquee"; pointerId: number; startX: number; startY: number }
  | { kind: "snip"; pointerId: number; startX: number; startY: number };

const PRESENCE_THROTTLE_MS = 50;
const TRANSFORM_PREVIEW_THROTTLE_MS = 40;
const PALM_REJECTION_PEN_GRACE_MS = 900;

function InlineShapeLabelEditor({
  element,
  onCommit,
  onExit,
}: {
  element: ShapeElement;
  onCommit: (text: string) => void;
  onExit: () => void;
}) {
  const initial = useMemo(() => elementPlainText(element), [element]);
  const [draft, setDraft] = useState(initial);
  const draftRef = useRef(draft);
  const dirtyRef = useRef(false);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  const isSticky = element.kind === "sticky";
  const fontSize = element.fontSize ?? (isSticky ? 16 : 15);
  const color = isSticky ? "#1f2937" : element.strokeColor;
  const rotDeg = ((element.rotation ?? 0) * 180) / Math.PI;

  const commit = () => {
    if (dirtyRef.current) {
      dirtyRef.current = false;
      onCommit(draftRef.current);
    }
    onExit();
  };

  return (
    <div
      {...stylex.props(styles.shapeLabelBox(element.x, element.y, element.w, element.h, rotDeg, isSticky))}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <textarea
        ref={inputRef}
        value={draft}
        placeholder={isSticky ? "Write a note…" : "Label…"}
        {...stylex.props(styles.shapeLabelInput(fontSize, color, isSticky))}
        onChange={(e) => {
          dirtyRef.current = true;
          draftRef.current = e.target.value;
          setDraft(e.target.value);
        }}
        onBlur={commit}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "Escape" || (e.key === "Enter" && (e.metaKey || e.ctrlKey))) {
            e.preventDefault();
            commit();
          }
        }}
      />
    </div>
  );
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
  spacePanActive = false,
  readOnly = false,
}: PageViewProps) {
  const staticCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const activeCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const domOverlayRef = useRef<HTMLDivElement | null>(null);
  const gestureRef = useRef<ActiveGesture | null>(null);
  const lastPenTimeRef = useRef(-Infinity);
  const lastPresenceAtRef = useRef(0);
  const lastPreviewAtRef = useRef(0);
  const rafRef = useRef<number | null>(null);

  const [marqueeRect, setMarqueeRect] = useState<Rect | null>(null);
  const [snipRect, setSnipRect] = useState<Rect | null>(null);
  const [ephemeralTick, setEphemeralTick] = useState(0);
  const [settledZoom, setSettledZoom] = useState(zoom);

  // Abort any in-flight gesture if the server resets the document (e.g., snapshot restore).
  useEffect(() => {
    return controller.subscribeReset(() => {
      const active = gestureRef.current;
      gestureRef.current = null;
      if (active && activeCanvasRef.current?.hasPointerCapture(active.pointerId)) {
        try {
          activeCanvasRef.current.releasePointerCapture(active.pointerId);
        } catch {
          // ignore pointer capture race
        }
      }
      setMarqueeRect(null);
      setSnipRect(null);
    });
  }, [controller]);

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

  const ui = controller.ui;
  const canEdit = !readOnly && controller.canMutate;
  const inkActive = canEdit
    && !spacePanActive
    && (ui.tool === "pen" || ui.tool === "highlighter" || ui.tool === "eraser");

  // Safari can turn repeated short strokes into a native selection. React's
  // touch listeners are passive, so cancel the gesture on the ink canvas itself.
  useEffect(() => {
    const canvas = activeCanvasRef.current;
    if (!canvas || !inkActive) return;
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
  }, [inkActive]);

  const elements = useMemo(() => pageElements(doc, page.id), [doc, page.id]);
  const previewOverrides = controller.getPreviewOverridesForPage(page.id);
  const hiddenStaticIds = controller.getHiddenStaticIdsForPage(page.id);

  // Stable string key so static canvas only repaints when hidden IDs actually change
  const hiddenStaticKey = hiddenStaticIds.size === 0 ? "" : [...hiddenStaticIds].sort().join(",");

  const textElements = elements
    .filter((el): el is TextElement => el.type === "text")
    .map((el) => (previewOverrides.get(el.id) as TextElement | undefined) ?? el);
  const tableElements = elements
    .filter((el): el is TableElement => el.type === "table")
    .map((el) => (previewOverrides.get(el.id) as TableElement | undefined) ?? el);
  const editingShape = useMemo(() => {
    if (!ui.editingElementId) return null;
    const el = doc.elements[ui.editingElementId];
    if (el && el.pageId === page.id && el.type === "shape" && el.kind !== "line" && el.kind !== "arrow") {
      return el;
    }
    return null;
  }, [doc.elements, page.id, ui.editingElementId]);

  const isPageEmpty = useMemo(
    () => elements.every((el) => el.type === "image" && el.isPageBackground),
    [elements],
  );

  useEffect(() => {
    registerSurface?.(page.id, {
      canvas: staticCanvasRef.current,
      domOverlay: domOverlayRef.current,
    });
    return () => registerSurface?.(page.id, null);
  }, [page.id, registerSurface]);

  // Coalesce ephemeral notifications onto requestAnimationFrame
  useEffect(() => {
    return controller.subscribeEphemeral(() => {
      if (rafRef.current !== null) return;
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = null;
        setEphemeralTick((t) => t + 1);
      });
    });
  }, [controller]);

  const abortActiveGestureRef = useRef<() => void>(() => {});
  useEffect(() => () => {
    if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    abortActiveGestureRef.current();
  }, []);

  // Layer 1: Static page canvas (background + PDF + non-previewed committed elements)
  // Include `ephemeralTick` only while preview elements exist so bound arrows track drags live.
  const previewTick = hiddenStaticKey ? ephemeralTick : 0;
  useEffect(() => {
    const canvas = staticCanvasRef.current;
    if (!canvas) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    const scale = Math.max(1, Math.min(dpr * Math.max(1, settledZoom), 3));
    const pixelW = Math.round(page.width * scale);
    const pixelH = Math.round(page.height * scale);
    if (canvas.width !== pixelW || canvas.height !== pixelH) {
      canvas.width = pixelW;
      canvas.height = pixelH;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    renderStaticPageCanvas(ctx, {
      doc,
      page,
      resolveImage,
      hiddenIds: controller.getHiddenStaticIdsForPage(page.id),
      previewOverrides: controller.getPreviewOverridesForPage(page.id),
      editingElementId: ui.editingElementId,
    });
  }, [controller, doc, page, resolveImage, settledZoom, hiddenStaticKey, previewTick, ui.editingElementId]);

  // Layer 2: Active 60/120fps overlay canvas (previews, live strokes, lasers, selection, cursors)
  useEffect(() => {
    const canvas = activeCanvasRef.current;
    if (!canvas) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    const scale = Math.max(1, Math.min(dpr * Math.max(1, settledZoom), 3));
    const pixelW = Math.round(page.width * scale);
    const pixelH = Math.round(page.height * scale);
    if (canvas.width !== pixelW || canvas.height !== pixelH) {
      canvas.width = pixelW;
      canvas.height = pixelH;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    renderActivePageCanvas(ctx, {
      doc,
      page,
      resolveImage,
      previewElements: [...previewOverrides.values()],
      previewOverrides,
      liveStrokes: controller.getLiveStrokesForPage(page.id),
      liveLasers: controller.getLiveLasersForPage(page.id),
      remoteCursors: controller.getRemoteCursorsForPage(page.id),
      eraserCursor: controller.getEraserCursor(),
      bindingHighlight: controller.getBindingHighlight(),
      selectedIds: ui.selectedIds,
      editingElementId: ui.editingElementId,
      marqueeRect,
      snipRect,
      zoom,
      isReadonly: !canEdit,
    });
  }, [
    doc,
    page,
    resolveImage,
    controller,
    previewOverrides,
    ui.selectedIds,
    ui.editingElementId,
    marqueeRect,
    snipRect,
    zoom,
    settledZoom,
    canEdit,
    ephemeralTick,
  ]);

  const toPagePoint = useCallback((clientX: number, clientY: number): { x: number; y: number } => {
    const canvas = activeCanvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    return {
      x: ((clientX - rect.left) / Math.max(1, rect.width)) * page.width,
      y: ((clientY - rect.top) / Math.max(1, rect.height)) * page.height,
    };
  }, [page.width, page.height]);

  const emitThrottledPresence = useCallback(
    (pt: { x: number; y: number } | null, active: boolean) => {
      const now = performance.now();
      if (active && now - lastPresenceAtRef.current < PRESENCE_THROTTLE_MS) return;
      lastPresenceAtRef.current = now;
      onEphemeral?.({
        kind: "presence",
        pageId: page.id,
        cursor: pt,
        active,
      });
    },
    [onEphemeral, page.id],
  );

  const emitThrottledTransformPreview = useCallback(
    (elementsToSend: readonly BoardElement[], active: boolean) => {
      const now = performance.now();
      if (active && now - lastPreviewAtRef.current < TRANSFORM_PREVIEW_THROTTLE_MS) return;
      lastPreviewAtRef.current = now;
      onEphemeral?.({
        kind: "transform.preview",
        pageId: page.id,
        transforms: active
          ? elementsToSend.slice(0, 100).map((el) => ({
            id: el.id,
            x: el.x,
            y: el.y,
            w: el.w,
            h: el.h,
            rotation: el.rotation,
            ...(el.type === "shape" && el.points ? { points: el.points } : {}),
          }))
          : [],
        active,
      });
    },
    [onEphemeral, page.id],
  );

  const abortActiveGesture = useCallback(() => {
    const g = gestureRef.current;
    if (!g) return;
    gestureRef.current = null;
    if (g.kind === "stroke") {
      controller.setLocalLiveStroke(null);
      onEphemeral?.({ kind: "stroke.end", strokeId: g.strokeId, pageId: page.id });
    } else if (g.kind === "laser") {
      controller.setLocalLaser(null);
      onEphemeral?.({ kind: "laser", pageId: page.id, points: [], active: false });
    } else if (g.kind === "eraser") {
      controller.clearLocalErasingIds();
      controller.setEraserCursor(null);
    } else if (g.kind === "drag" || g.kind === "resize" || g.kind === "rotate" || g.kind === "lineHandle" || g.kind === "shape") {
      controller.clearLocalPreviews();
      controller.setBindingHighlight(null);
      emitThrottledTransformPreview([], false);
    } else if (g.kind === "marquee") {
      setMarqueeRect(null);
    } else if (g.kind === "snip") {
      setSnipRect(null);
    }
  }, [controller, onEphemeral, page.id, emitThrottledTransformPreview]);

  useEffect(() => {
    abortActiveGestureRef.current = abortActiveGesture;
  }, [abortActiveGesture]);

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.button === 1 || ui.tool === "hand" || spacePanActive || readOnly) return;
    if (inkActive) e.preventDefault();
    if (isMultiTouchActive?.()) {
      abortActiveGesture();
      return;
    }

    if (e.pointerType === "pen") {
      lastPenTimeRef.current = performance.now();
      if (inkActive && gestureRef.current) abortActiveGesture();
    } else if (e.pointerType === "touch") {
      // Palm rejection: ignore touch drawing when pen-only mode is active or stylus recently touched
      if (inkActive && (ui.penOnlyTouch || performance.now() - lastPenTimeRef.current < PALM_REJECTION_PEN_GRACE_MS)) {
        return;
      }
    }

    const pt = toPagePoint(e.clientX, e.clientY);
    controller.patchUi({ activePageId: page.id });

    // Laser works for any participant
    if (ui.tool === "laser") {
      e.stopPropagation();
      e.currentTarget.setPointerCapture(e.pointerId);
      const points: [number, number][] = [[pt.x, pt.y]];
      gestureRef.current = { kind: "laser", pointerId: e.pointerId, points };
      controller.setLocalLaser({ sessionId: "local", pageId: page.id, color: "#ef4444", points });
      onEphemeral?.({ kind: "laser", pageId: page.id, points, color: "#ef4444", active: true });
      onPresenterFocus?.(page.id, pt);
      return;
    }

    if (!canEdit) return;

    if (ui.tool === "pen" || ui.tool === "highlighter") {
      e.stopPropagation();
      e.currentTarget.setPointerCapture(e.pointerId);
      controller.clearSelection();
      const hasHardwarePressure = e.pointerType === "pen" && e.pressure > 0 && e.pressure !== 0.5;
      const pressure = hasHardwarePressure ? e.pressure : 0.52;
      const strokeId = `str_${crypto.randomUUID().slice(0, 12)}`;
      const tool = ui.tool;
      const color = tool === "highlighter" ? ui.highlighterColor : ui.strokeColor;
      const size = tool === "highlighter" ? ui.strokeSize * 2 : ui.strokeSize;
      const opacity = tool === "highlighter" ? 0.36 : 1;
      const startPt: StrokePoint = [pt.x, pt.y, pressure];
      gestureRef.current = {
        kind: "stroke",
        pointerId: e.pointerId,
        pointerType: e.pointerType,
        strokeId,
        points: [startPt],
        lastSentIdx: 0,
        lastTime: e.timeStamp || performance.now(),
        lastPressure: pressure,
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
      onPresenterFocus?.(page.id, pt);
      return;
    }

    if (ui.tool === "eraser") {
      e.stopPropagation();
      e.currentTarget.setPointerCapture(e.pointerId);
      const radius = 14 / Math.max(0.5, zoom);
      const deleted = new Set<string>();
      for (const el of elements) {
        if (el.type === "stroke" && !el.locked) {
          if (hitTestStrokeSegment(el, pt.x, pt.y, pt.x, pt.y, radius)) {
            deleted.add(el.id);
          }
        }
      }
      if (deleted.size > 0) controller.setLocalErasingIds([...deleted]);
      gestureRef.current = { kind: "eraser", pointerId: e.pointerId, prevX: pt.x, prevY: pt.y, deleted };
      controller.setEraserCursor({ pageId: page.id, x: pt.x, y: pt.y, radius });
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
      if (controller.insertElements([textEl])) {
        controller.patchUi({
          tool: "select",
          selectedIds: new Set([id]),
          editingElementId: id,
        });
        onPresenterFocus?.(page.id, pt);
      }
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
      if (controller.insertElements([tableEl])) {
        controller.patchUi({ tool: "select", selectedIds: new Set([id]), editingElementId: id });
        onPresenterFocus?.(page.id, pt);
      }
      return;
    }

    if (ui.tool === "shape") {
      e.stopPropagation();
      e.currentTarget.setPointerCapture(e.pointerId);
      const id = `shp_${crypto.randomUUID().slice(0, 12)}`;
      const isSticky = ui.shapeKind === "sticky";
      const isLine = ui.shapeKind === "line" || ui.shapeKind === "arrow";
      const startBind = isLine ? findBindingTarget(doc, page.id, id, pt.x, pt.y) : null;
      const startX = startBind ? startBind.point[0] : pt.x;
      const startY = startBind ? startBind.point[1] : pt.y;

      const draft: ShapeElement = {
        id,
        type: "shape",
        kind: ui.shapeKind,
        pageId: page.id,
        zIndex: controller.topZIndex(page.id),
        x: startX,
        y: startY,
        w: isSticky ? 200 : 2,
        h: isSticky ? 180 : 2,
        rotation: 0,
        locked: false,
        strokeColor: isSticky ? "#ca8a04" : ui.strokeColor,
        fillColor: isSticky ? "#fef08a" : ui.fillColor,
        strokeWidth: isSticky ? 1.5 : ui.strokeSize,
        dash: isSticky ? "solid" : ui.dash,
        opacity: 1,
        ...(isLine ? { points: [[0, 0], [2, 2]], ...(startBind ? { startBinding: startBind.binding } : {}) } : {}),
      };
      controller.clearSelection();
      controller.setLocalPreviews([draft]);
      if (startBind) controller.setBindingHighlight(startBind.target);
      gestureRef.current = { kind: "shape", pointerId: e.pointerId, draft, startX, startY, moved: false };
      return;
    }

    if (ui.tool === "snip") {
      e.stopPropagation();
      e.currentTarget.setPointerCapture(e.pointerId);
      gestureRef.current = { kind: "snip", pointerId: e.pointerId, startX: pt.x, startY: pt.y };
      setSnipRect({ x: pt.x, y: pt.y, w: 0, h: 0 });
      return;
    }

    if (ui.tool === "select") {
      e.stopPropagation();
      e.currentTarget.setPointerCapture(e.pointerId);

      const selected = controller.getSelectedElements().filter((el) => el.pageId === page.id);
      if (selected.length === 1 && !selected[0].locked) {
        const single = selected[0];

        // 1. Line / arrow endpoint & bend handles
        if (single.type === "shape" && (single.kind === "line" || single.kind === "arrow")) {
          const lh = hitTestLineHandle(doc, single, pt.x, pt.y, zoom);
          if (lh) {
            const { points } = resolveLinePagePoints(doc, single);
            gestureRef.current = {
              kind: "lineHandle",
              pointerId: e.pointerId,
              element: single,
              handle: lh,
              startPoint: points[0] ?? [single.x, single.y],
              endPoint: points[points.length - 1] ?? [single.x + single.w, single.y + single.h],
              startBinding: single.startBinding ?? null,
              endBinding: single.endBinding ?? null,
              bend: single.bend ?? 0,
              moved: false,
            };
            return;
          }
        }

        // 2. Rotation handle (non-line shapes & images)
        if ((single.type === "shape" && single.kind !== "line" && single.kind !== "arrow") || single.type === "image") {
          const origBounds: Rect = { x: single.x, y: single.y, w: single.w, h: single.h };
          if (hitTestRotateHandle(origBounds, pt.x, pt.y, zoom, single.rotation)) {
            const cx = single.x + single.w / 2;
            const cy = single.y + single.h / 2;
            gestureRef.current = {
              kind: "rotate",
              pointerId: e.pointerId,
              element: single,
              cx,
              cy,
              startAngle: Math.atan2(pt.y - cy, pt.x - cx),
              origRotation: single.rotation ?? 0,
              moved: false,
            };
            return;
          }
        }

        // 3. Resize handles (non-stroke, non-line)
        if (single.type !== "stroke" && !(single.type === "shape" && (single.kind === "line" || single.kind === "arrow"))) {
          const origBounds: Rect = { x: single.x, y: single.y, w: single.w, h: single.h };
          const handle = hitTestResizeHandle(origBounds, pt.x, pt.y, zoom, single.rotation);
          if (handle) {
            gestureRef.current = {
              kind: "resize",
              pointerId: e.pointerId,
              element: single,
              handle,
              startX: pt.x,
              startY: pt.y,
              orig: origBounds,
              moved: false,
            };
            return;
          }
        }
      }

      const hit = hitTestPagePoint(doc, page.id, pt.x, pt.y, 8 / Math.max(0.4, zoom));
      if (hit) {
        const nextSelection = e.shiftKey
          ? (ui.selectedIds.has(hit.id)
            ? new Set([...ui.selectedIds].filter((id) => id !== hit.id))
            : new Set([...ui.selectedIds, hit.id]))
          : (ui.selectedIds.has(hit.id) ? ui.selectedIds : new Set([hit.id]));
        controller.patchUi({ selectedIds: nextSelection, editingElementId: null });
        const originals = new Map<ElementId, BoardElement>();
        for (const id of nextSelection) {
          const el = doc.elements[id];
          if (el && el.pageId === page.id && !el.locked) {
            originals.set(id, el);
          }
        }
        gestureRef.current = {
          kind: "drag",
          pointerId: e.pointerId,
          startX: pt.x,
          startY: pt.y,
          originals,
          moved: false,
        };
      } else {
        controller.clearSelection();
        gestureRef.current = { kind: "marquee", pointerId: e.pointerId, startX: pt.x, startY: pt.y };
        setMarqueeRect({ x: pt.x, y: pt.y, w: 0, h: 0 });
      }
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const pt = toPagePoint(e.clientX, e.clientY);
    emitThrottledPresence(pt, true);

    if (isMultiTouchActive?.()) {
      abortActiveGesture();
      return;
    }

    const g = gestureRef.current;
    if (!g) {
      if (ui.tool === "eraser" && canEdit) {
        controller.setEraserCursor({ pageId: page.id, x: pt.x, y: pt.y, radius: 14 / Math.max(0.5, zoom) });
      } else if (controller.getEraserCursor()?.pageId === page.id) {
        controller.setEraserCursor(null);
      }
      return;
    }
    if (e.pointerId !== g.pointerId) return;
    e.stopPropagation();
    if (g.kind !== "marquee" && g.kind !== "snip") {
      onPresenterFocus?.(page.id, pt);
    }

    if (g.kind === "stroke") {
      // Read coalesced pointer events for silky 120Hz / Apple Pencil curves
      const coalesced = typeof e.nativeEvent.getCoalescedEvents === "function"
        ? e.nativeEvent.getCoalescedEvents()
        : [];
      const samples = coalesced.length > 0 ? coalesced : [e.nativeEvent];

      for (const sample of samples) {
        const spt = toPagePoint(sample.clientX, sample.clientY);
        const last = g.points[g.points.length - 1];
        const dx = spt.x - last[0];
        const dy = spt.y - last[1];
        if (Math.hypot(dx, dy) < 1.1) continue;
        const ts = sample.timeStamp || performance.now();
        const dt = ts - g.lastTime;
        const hasHwPressure = g.pointerType === "pen" && sample.pressure > 0 && sample.pressure !== 0.5;
        const pressure = hasHwPressure
          ? sample.pressure
          : simulateVelocityPressure(dx, dy, dt, g.lastPressure);
        g.lastTime = ts;
        g.lastPressure = pressure;
        g.points.push([spt.x, spt.y, pressure]);
      }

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
        // Ephemeral `stroke.points` frames cap at 256 points; chunk bursts under load.
        for (let i = 0; i < chunk.length; i += 256) {
          onEphemeral?.({
            kind: "stroke.points",
            strokeId: g.strokeId,
            pageId: page.id,
            points: chunk.slice(i, i + 256),
          });
        }
      }
      return;
    }

    if (g.kind === "eraser") {
      const radius = 14 / Math.max(0.5, zoom);
      controller.setEraserCursor({ pageId: page.id, x: pt.x, y: pt.y, radius });
      let added = false;
      for (const el of elements) {
        if (el.type === "stroke" && !el.locked && !g.deleted.has(el.id)) {
          if (hitTestStrokeSegment(el, g.prevX, g.prevY, pt.x, pt.y, radius)) {
            g.deleted.add(el.id);
            added = true;
          }
        }
      }
      if (added) controller.setLocalErasingIds([...g.deleted]);
      g.prevX = pt.x;
      g.prevY = pt.y;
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
      const isLine = g.draft.kind === "line" || g.draft.kind === "arrow";
      if (!g.moved && !isLine && Math.hypot(pt.x - g.startX, pt.y - g.startY) < 4) return;
      g.moved = true;
      if (isLine) {
        let endX = pt.x;
        let endY = pt.y;
        const endBind = findBindingTarget(doc, page.id, g.draft.id, pt.x, pt.y);
        if (endBind) {
          endX = endBind.point[0];
          endY = endBind.point[1];
          controller.setBindingHighlight(endBind.target);
        } else {
          controller.setBindingHighlight(null);
          if (e.shiftKey) {
            const angle = Math.round(Math.atan2(endY - g.startY, endX - g.startX) / (Math.PI / 12)) * (Math.PI / 12);
            const dist = Math.hypot(endX - g.startX, endY - g.startY);
            endX = g.startX + Math.cos(angle) * dist;
            endY = g.startY + Math.sin(angle) * dist;
          }
        }
        const minX = Math.min(g.startX, endX);
        const minY = Math.min(g.startY, endY);
        g.draft = {
          ...g.draft,
          x: minX,
          y: minY,
          w: Math.max(2, Math.abs(endX - g.startX)),
          h: Math.max(2, Math.abs(endY - g.startY)),
          points: [
            [g.startX - minX, g.startY - minY],
            [endX - minX, endY - minY],
          ],
          endBinding: endBind ? endBind.binding : null,
        };
      } else {
        let dx = pt.x - g.startX;
        let dy = pt.y - g.startY;
        if (e.shiftKey) {
          const side = Math.max(Math.abs(dx), Math.abs(dy));
          dx = Math.sign(dx || 1) * side;
          dy = Math.sign(dy || 1) * side;
        }
        g.draft = {
          ...g.draft,
          x: dx >= 0 ? g.startX : g.startX + dx,
          y: dy >= 0 ? g.startY : g.startY + dy,
          w: Math.max(8, Math.abs(dx)),
          h: Math.max(8, Math.abs(dy)),
        };
      }
      controller.setLocalPreviews([g.draft]);
      return;
    }

    if (g.kind === "drag") {
      const dx = pt.x - g.startX;
      const dy = pt.y - g.startY;
      if (!g.moved && Math.hypot(dx, dy) < 2) return;
      g.moved = true;
      const previews: BoardElement[] = [];
      for (const orig of g.originals.values()) {
        if (orig.type === "shape" && (orig.kind === "line" || orig.kind === "arrow") && (orig.startBinding || orig.endBinding)) {
          const detachStart = orig.startBinding && !g.originals.has(orig.startBinding.elementId);
          const detachEnd = orig.endBinding && !g.originals.has(orig.endBinding.elementId);
          if (detachStart || detachEnd) {
            const { points } = resolveLinePagePoints(doc, orig);
            const nextPts: Array<[number, number]> = points.map(([px, py]) => [px + dx, py + dy]);
            const minX = Math.min(...nextPts.map(([px]) => px));
            const minY = Math.min(...nextPts.map(([, py]) => py));
            const maxX = Math.max(...nextPts.map(([px]) => px));
            const maxY = Math.max(...nextPts.map(([, py]) => py));
            previews.push({
              ...orig,
              x: minX,
              y: minY,
              w: Math.max(2, maxX - minX),
              h: Math.max(2, maxY - minY),
              points: nextPts.map(([px, py]) => [px - minX, py - minY]),
              startBinding: detachStart ? null : orig.startBinding,
              endBinding: detachEnd ? null : orig.endBinding,
            });
            continue;
          }
        }
        previews.push({ ...orig, x: orig.x + dx, y: orig.y + dy });
      }
      controller.setLocalPreviews(previews);
      emitThrottledTransformPreview(previews, true);
      return;
    }

    if (g.kind === "resize") {
      g.moved = true;
      const rot = g.element.rotation ?? 0;
      const cosNeg = Math.cos(-rot);
      const sinNeg = Math.sin(-rot);
      const rawDx = pt.x - g.startX;
      const rawDy = pt.y - g.startY;
      // Project drag vector into the element's local rotated frame
      const ldx = rawDx * cosNeg - rawDy * sinNeg;
      const ldy = rawDx * sinNeg + rawDy * cosNeg;

      const origW = g.orig.w;
      const origH = g.orig.h;
      let nextW = origW;
      let nextH = origH;
      const hasE = g.handle.includes("e");
      const hasW = g.handle.includes("w");
      const hasS = g.handle.includes("s");
      const hasN = g.handle.includes("n");

      if (hasE) nextW = Math.max(24, origW + ldx);
      if (hasW) nextW = Math.max(24, origW - ldx);
      if (hasS) nextH = Math.max(24, origH + ldy);
      if (hasN) nextH = Math.max(24, origH - ldy);

      if (e.shiftKey && origW > 0 && origH > 0) {
        const aspect = origW / origH;
        if ((hasE || hasW) && !(hasN || hasS)) {
          nextH = Math.max(24, nextW / aspect);
        } else if ((hasN || hasS) && !(hasE || hasW)) {
          nextW = Math.max(24, nextH * aspect);
        } else {
          // Corner handle: pick dominant scale ratio while keeping opposite corner anchored
          const scaleW = nextW / origW;
          const scaleH = nextH / origH;
          if (Math.abs(scaleW - 1) >= Math.abs(scaleH - 1)) {
            nextH = Math.max(24, nextW / aspect);
            nextW = nextH * aspect;
          } else {
            nextW = Math.max(24, nextH * aspect);
            nextH = nextW / aspect;
          }
        }
      }

      // Compute center shift in local coordinates so the opposite edge/corner stays fixed
      const localShiftX = hasE ? (nextW - origW) / 2 : hasW ? -(nextW - origW) / 2 : 0;
      const localShiftY = hasS ? (nextH - origH) / 2 : hasN ? -(nextH - origH) / 2 : 0;
      const cosPos = Math.cos(rot);
      const sinPos = Math.sin(rot);
      const origCx = g.orig.x + origW / 2;
      const origCy = g.orig.y + origH / 2;
      const nextCx = origCx + localShiftX * cosPos - localShiftY * sinPos;
      const nextCy = origCy + localShiftX * sinPos + localShiftY * cosPos;

      const nextEl: BoardElement = {
        ...g.element,
        x: nextCx - nextW / 2,
        y: nextCy - nextH / 2,
        w: nextW,
        h: nextH,
      };
      controller.setLocalPreviews([nextEl]);
      emitThrottledTransformPreview([nextEl], true);
      return;
    }

    if (g.kind === "rotate") {
      g.moved = true;
      const angle = Math.atan2(pt.y - g.cy, pt.x - g.cx);
      let nextRot = g.origRotation + (angle - g.startAngle);
      if (e.shiftKey) {
        const step = Math.PI / 12; // 15° snap
        nextRot = Math.round(nextRot / step) * step;
      }
      const nextEl: BoardElement = { ...g.element, rotation: nextRot };
      controller.setLocalPreviews([nextEl]);
      emitThrottledTransformPreview([nextEl], true);
      return;
    }

    if (g.kind === "lineHandle") {
      g.moved = true;
      if (g.handle === "bend") {
        const [ax, ay] = g.startPoint;
        const [bx, by] = g.endPoint;
        const mx = (ax + bx) / 2;
        const my = (ay + by) / 2;
        const dx = bx - ax;
        const dy = by - ay;
        const len = Math.hypot(dx, dy) || 1;
        const nx = -dy / len;
        const ny = dx / len;
        // Midpoint of quadratic Bezier is at 0.5*bend along normal -> multiply pointer offset by 2
        const proj = ((pt.x - mx) * nx + (pt.y - my) * ny) * 2;
        g.bend = Math.abs(proj) < 8 ? 0 : proj;
      } else {
        const bind = findBindingTarget(doc, page.id, g.element.id, pt.x, pt.y);
        const snapped: [number, number] = bind ? bind.point : [pt.x, pt.y];
        controller.setBindingHighlight(bind ? bind.target : null);
        if (g.handle === "start") {
          g.startPoint = snapped;
          g.startBinding = bind ? bind.binding : null;
        } else {
          g.endPoint = snapped;
          g.endBinding = bind ? bind.binding : null;
        }
      }
      const minX = Math.min(g.startPoint[0], g.endPoint[0]);
      const minY = Math.min(g.startPoint[1], g.endPoint[1]);
      const nextEl: ShapeElement = {
        ...g.element,
        x: minX,
        y: minY,
        w: Math.max(2, Math.abs(g.endPoint[0] - g.startPoint[0])),
        h: Math.max(2, Math.abs(g.endPoint[1] - g.startPoint[1])),
        points: [
          [g.startPoint[0] - minX, g.startPoint[1] - minY],
          [g.endPoint[0] - minX, g.endPoint[1] - minY],
        ],
        startBinding: g.startBinding,
        endBinding: g.endBinding,
        bend: g.bend,
      };
      controller.setLocalPreviews([nextEl]);
      emitThrottledTransformPreview([nextEl], true);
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
    if (!g || e.pointerId !== g.pointerId) return;
    gestureRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }

    if (g.kind === "stroke") {
      controller.setLocalLiveStroke(null);
      onEphemeral?.({ kind: "stroke.end", strokeId: g.strokeId, pageId: page.id });
      // Commit the exact points rendered live so lifting the pen never triggers
      // visible post-processing or shape shifting.
      const norm = normalizeStrokePoints(g.points);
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

    if (g.kind === "eraser") {
      const ids = [...g.deleted];
      controller.clearLocalErasingIds();
      controller.setEraserCursor(null);
      if (ids.length > 0) {
        controller.deleteElements(ids);
      }
      return;
    }

    if (g.kind === "laser") {
      controller.setLocalLaser(null);
      onEphemeral?.({ kind: "laser", pageId: page.id, points: [], active: false });
      return;
    }

    if (g.kind === "shape") {
      controller.clearLocalPreviews();
      controller.setBindingHighlight(null);
      const isSticky = g.draft.kind === "sticky";
      const isLine = g.draft.kind === "line" || g.draft.kind === "arrow";
      const finalShape: ShapeElement = !g.moved && !isLine
        ? {
          ...g.draft,
          w: isSticky ? 200 : 140,
          h: isSticky ? 180 : 96,
        }
        : g.draft;

      if (!isLine || Math.hypot(finalShape.w, finalShape.h) > 4) {
        if (controller.insertElements([finalShape])) {
          controller.patchUi({
            tool: "select",
            selectedIds: new Set([finalShape.id]),
            editingElementId: isSticky ? finalShape.id : null,
          });
        }
      }
      return;
    }

    if (g.kind === "drag") {
      const previewMap = new Map(controller.getPreviewOverridesForPage(page.id));
      const previews = [...previewMap.values()];
      controller.clearLocalPreviews();
      emitThrottledTransformPreview([], false);
      if (g.moved) {
        const ops: AtomicBoardOp[] = [];
        const movedIds = new Set<string>();
        for (const el of previews) {
          const orig = g.originals.get(el.id);
          if (!orig) continue;
          movedIds.add(el.id);
          if (
            el.type === "shape"
            && orig.type === "shape"
            && (el.kind === "line" || el.kind === "arrow")
            && (el.startBinding !== orig.startBinding || el.endBinding !== orig.endBinding)
          ) {
            ops.push({
              op: "element.patch",
              elementId: el.id,
              patch: {
                x: el.x,
                y: el.y,
                w: el.w,
                h: el.h,
                points: el.points,
                startBinding: el.startBinding ?? null,
                endBinding: el.endBinding ?? null,
              },
            });
          } else {
            ops.push({ op: "element.patch", elementId: el.id, patch: { x: el.x, y: el.y } });
          }
        }
        ops.push(
          ...buildAttachedLineSyncPatches(doc, movedIds, {
            overrides: previewMap,
            skipIds: movedIds,
          }),
        );
        if (ops.length > 0) {
          controller.dispatchOp(ops.length === 1 ? ops[0] : { op: "batch", ops });
        }
      }
      return;
    }

    if (g.kind === "resize") {
      const previewMap = new Map(controller.getPreviewOverridesForPage(page.id));
      const preview = previewMap.get(g.element.id);
      controller.clearLocalPreviews();
      emitThrottledTransformPreview([], false);
      if (g.moved && preview) {
        const affected = new Set([g.element.id]);
        const ops: AtomicBoardOp[] = [
          {
            op: "element.patch",
            elementId: g.element.id,
            patch: { x: preview.x, y: preview.y, w: preview.w, h: preview.h },
          },
          ...buildAttachedLineSyncPatches(doc, affected, {
            overrides: previewMap,
            skipIds: affected,
          }),
        ];
        controller.dispatchOp(ops.length === 1 ? ops[0] : { op: "batch", ops });
      }
      return;
    }

    if (g.kind === "rotate") {
      const previewMap = new Map(controller.getPreviewOverridesForPage(page.id));
      const preview = previewMap.get(g.element.id);
      controller.clearLocalPreviews();
      emitThrottledTransformPreview([], false);
      if (g.moved && preview) {
        const affected = new Set([g.element.id]);
        const ops: AtomicBoardOp[] = [
          {
            op: "element.patch",
            elementId: g.element.id,
            patch: { rotation: preview.rotation ?? 0 },
          },
          ...buildAttachedLineSyncPatches(doc, affected, {
            overrides: previewMap,
            skipIds: affected,
          }),
        ];
        controller.dispatchOp(ops.length === 1 ? ops[0] : { op: "batch", ops });
      }
      return;
    }

    if (g.kind === "lineHandle") {
      const preview = controller.getPreviewOverridesForPage(page.id).get(g.element.id) as ShapeElement | undefined;
      controller.clearLocalPreviews();
      controller.setBindingHighlight(null);
      emitThrottledTransformPreview([], false);
      if (g.moved && preview) {
        controller.dispatchOp({
          op: "element.patch",
          elementId: g.element.id,
          patch: {
            x: preview.x,
            y: preview.y,
            w: preview.w,
            h: preview.h,
            points: preview.points,
            startBinding: preview.startBinding ?? null,
            endBinding: preview.endBinding ?? null,
            bend: preview.bend ?? 0,
          },
        });
      }
      return;
    }

    if (g.kind === "marquee") {
      const pt = toPagePoint(e.clientX, e.clientY);
      const finalRect: Rect = {
        x: Math.min(g.startX, pt.x),
        y: Math.min(g.startY, pt.y),
        w: Math.abs(pt.x - g.startX),
        h: Math.abs(pt.y - g.startY),
      };
      if (finalRect.w > 4 || finalRect.h > 4) {
        const hits = hitTestPageMarquee(doc, page.id, finalRect);
        controller.select(hits.map((el) => el.id));
      }
      setMarqueeRect(null);
      return;
    }

    if (g.kind === "snip") {
      const pt = toPagePoint(e.clientX, e.clientY);
      const captured: Rect = {
        x: Math.min(g.startX, pt.x),
        y: Math.min(g.startY, pt.y),
        w: Math.abs(pt.x - g.startX),
        h: Math.abs(pt.y - g.startY),
      };
      setSnipRect(null);
      if (captured.w > 12 && captured.h > 12) {
        onSnipCapture?.(page, captured, {
          canvas: staticCanvasRef.current,
          domOverlay: domOverlayRef.current,
        });
        controller.patchUi({ tool: "select" });
      }
    }
  };

  const handlePointerLeave = () => {
    emitThrottledPresence(null, false);
    if (controller.getEraserCursor()?.pageId === page.id && !gestureRef.current) {
      controller.setEraserCursor(null);
    }
  };

  const handleDoubleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (!canEdit || inkActive) return;
    const pt = toPagePoint(e.clientX, e.clientY);
    const hit = hitTestPagePoint(doc, page.id, pt.x, pt.y);
    if (
      hit
      && (hit.type === "text"
        || hit.type === "table"
        || (hit.type === "shape" && hit.kind !== "line" && hit.kind !== "arrow"))
    ) {
      controller.patchUi({ selectedIds: new Set([hit.id]), editingElementId: hit.id });
    }
  };

  const plugins = controller.getPlugins();
  const canvasCursor = spacePanActive || ui.tool === "hand"
    ? "grab"
    : ui.tool === "select"
      ? "default"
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
        {...stylex.props(styles.activeCanvas(canvasCursor))}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={finishGesture}
        onPointerCancel={(e) => {
          if (gestureRef.current?.pointerId !== e.pointerId) return;
          if (e.currentTarget.hasPointerCapture(e.pointerId)) {
            e.currentTarget.releasePointerCapture(e.pointerId);
          }
          abortActiveGesture();
        }}
        onPointerLeave={handlePointerLeave}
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
            onEdit={(op) => controller.dispatchOp(op)}
            onExitEdit={() => controller.patchUi({ editingElementId: null })}
          />
        ))}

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
