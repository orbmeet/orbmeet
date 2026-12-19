import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";
import {
  type BoardDocument,
  type BoardElement,
  type ElementBinding,
  type ElementId,
  type PageId,
  type PageRecord,
  type Rect,
  type ShapeElement,
  type StrokePoint,
  type TextElement,
} from "@orbmeet/whiteboard-core/document";
import { createEmptyRichTextDoc } from "@orbmeet/whiteboard-core/math";
import type { AtomicBoardOp } from "@orbmeet/whiteboard-core/ops";
import type { EphemeralEvent } from "@orbmeet/whiteboard-core/wire";
import type { BoardController, BoardUiState } from "../engine/controller.ts";
import {
  buildAttachedLineSyncPatches,
  buildMoveOps,
  computeMovedElements,
  findBindingTarget,
  hitTestLineHandle,
  hitTestPageMarquee,
  hitTestPagePoint,
  hitTestResizeHandle,
  hitTestRotateHandle,
  resolveLinePagePoints,
  selectionBounds,
  type LineHandle,
  type ResizeHandle,
} from "../engine/hit-test.ts";
import {
  hitTestStrokeSegment,
  normalizeStrokePoints,
  simplifyStrokePoints,
  simulateVelocityPressure,
} from "../engine/ink.ts";
import type { PageSurfaceNodes } from "./page-view.tsx";

type ActiveGesture =
  | {
    kind: "stroke";
    pointerId: number;
    pointerType: string;
    strokeId: string;
    pageId: PageId;
    pageWidth: number;
    pageHeight: number;
    startRect: { left: number; top: number; width: number; height: number };
    points: StrokePoint[];
    lastSentIdx: number;
    lastTime: number;
    lastPressure: number;
    tool: "pen" | "highlighter";
    color: string;
    size: number;
    opacity: number;
  }
  | { kind: "eraser"; pointerId: number; prevX: number; prevY: number; deleted: Set<string>; lastPreviewSentAt: number }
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
    lastDx: number;
    lastDy: number;
    hitId: ElementId | null;
    wasAlreadySelected: boolean;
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
    lastPreview: BoardElement | null;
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
    lastPreview: BoardElement | null;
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
    lastPreview: ShapeElement | null;
    moved: boolean;
  }
  | { kind: "marquee"; pointerId: number; startX: number; startY: number }
  | { kind: "snip"; pointerId: number; startX: number; startY: number };

const PRESENCE_THROTTLE_MS = 50;
const TRANSFORM_PREVIEW_THROTTLE_MS = 40;
const PALM_REJECTION_PEN_GRACE_MS = 900;

function pointInRect(x: number, y: number, rect: Rect, pad = 0): boolean {
  return (
    x >= rect.x - pad
    && x <= rect.x + rect.w + pad
    && y >= rect.y - pad
    && y <= rect.y + rect.h + pad
  );
}

/**
 * Append pointer / coalesced samples to an active ink stroke pinned to its
 * starting canvas rect, used on both `pointermove` and `pointerup` so fast
 * flicks with no intermediate move event capture their full endpoint.
 */
function appendStrokeSamples(
  g: Extract<ActiveGesture, { kind: "stroke" }>,
  nativeEvent: PointerEvent,
): void {
  const toPinnedPoint = (clientX: number, clientY: number) => ({
    x: ((clientX - g.startRect.left) / Math.max(1, g.startRect.width)) * g.pageWidth,
    y: ((clientY - g.startRect.top) / Math.max(1, g.startRect.height)) * g.pageHeight,
  });

  const coalesced = typeof nativeEvent.getCoalescedEvents === "function"
    ? nativeEvent.getCoalescedEvents()
    : [];
  const samples = coalesced.length > 0 ? coalesced : [nativeEvent];

  for (const sample of samples) {
    const spt = toPinnedPoint(sample.clientX, sample.clientY);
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
}

export interface UsePageGesturesOptions {
  doc: BoardDocument;
  page: PageRecord;
  elements: readonly BoardElement[];
  zoom: number;
  controller: BoardController;
  ui: BoardUiState;
  canEdit: boolean;
  inkActive: boolean;
  canvasPointerGuard: boolean;
  readOnly: boolean;
  spacePanActive: boolean;
  isMultiTouchActive?: () => boolean;
  onGestureActiveChange?: (active: boolean) => void;
  onEphemeral?: (event: EphemeralEvent) => void;
  onPresenterFocus?: (pageId: string, point: { x: number; y: number }) => void;
  onSnipCapture?: (page: PageRecord, rect: Rect, nodes: PageSurfaceNodes) => void;
  staticCanvasRef: RefObject<HTMLCanvasElement | null>;
  activeCanvasRef: RefObject<HTMLCanvasElement | null>;
  domOverlayRef: RefObject<HTMLDivElement | null>;
}

/**
 * Owns all canvas pointer gestures for a single page: ink/highlighter strokes,
 * eraser sweeps, laser pointer, shape/line drawing, select/drag/resize/rotate,
 * line-handle bending/binding, marquee selection, snip capture, and palm rejection.
 */
export function usePageGestures({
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
}: UsePageGesturesOptions) {
  const gestureRef = useRef<ActiveGesture | null>(null);
  const lastPenTimeRef = useRef(-Infinity);
  const lastPresenceAtRef = useRef(0);
  const lastPreviewAtRef = useRef(0);
  const lastTapRef = useRef<{ time: number; x: number; y: number; elementId: ElementId } | null>(null);
  const suppressNextMouseDownRef = useRef(false);
  const hoverMoveRef = useRef(false);
  const [hoverMoveCursor, setHoverMoveCursor] = useState(false);
  const [marqueeRect, setMarqueeRect] = useState<Rect | null>(null);
  const [snipRect, setSnipRect] = useState<Rect | null>(null);

  const setGesture = useCallback(
    (next: ActiveGesture | null) => {
      const wasActive = gestureRef.current !== null;
      const isActive = next !== null;
      gestureRef.current = next;
      if (wasActive !== isActive) {
        onGestureActiveChange?.(isActive);
      }
    },
    [onGestureActiveChange],
  );

  const updateHoverMove = useCallback((next: boolean) => {
    if (hoverMoveRef.current === next) return;
    hoverMoveRef.current = next;
    setHoverMoveCursor(next);
  }, []);

  useEffect(() => {
    if (ui.tool !== "select" || ui.selectedIds.size === 0) {
      updateHoverMove(false);
    }
  }, [ui.tool, ui.selectedIds.size, updateHoverMove]);

  const toPagePoint = useCallback((clientX: number, clientY: number): { x: number; y: number } => {
    const canvas = activeCanvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    return {
      x: ((clientX - rect.left) / Math.max(1, rect.width)) * page.width,
      y: ((clientY - rect.top) / Math.max(1, rect.height)) * page.height,
    };
  }, [page.width, page.height, activeCanvasRef]);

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
    setGesture(null);
    if (g.kind === "stroke") {
      controller.setLocalLiveStroke(null);
      onEphemeral?.({ kind: "stroke.end", strokeId: g.strokeId, pageId: g.pageId });
    } else if (g.kind === "laser") {
      controller.setLocalLaser(null);
      onEphemeral?.({ kind: "laser", pageId: page.id, points: [], active: false });
    } else if (g.kind === "eraser") {
      controller.clearLocalErasingIds();
      controller.setEraserCursor(null);
      onEphemeral?.({ kind: "erase.preview", pageId: page.id, elementIds: [], active: false });
    } else if (g.kind === "drag" || g.kind === "resize" || g.kind === "rotate" || g.kind === "lineHandle" || g.kind === "shape") {
      controller.clearLocalPreviews();
      controller.setBindingHighlight(null);
      controller.setTransforming(false);
      emitThrottledTransformPreview([], false);
    } else if (g.kind === "marquee") {
      controller.setTransforming(false);
      setMarqueeRect(null);
    } else if (g.kind === "snip") {
      setSnipRect(null);
    }
  }, [controller, onEphemeral, page.id, emitThrottledTransformPreview, setGesture]);

  const abortActiveGestureRef = useRef<() => void>(abortActiveGesture);
  useEffect(() => {
    abortActiveGestureRef.current = abortActiveGesture;
  }, [abortActiveGesture]);

  // Abort any in-flight gesture if the server resets the document or the user switches tools.
  useEffect(() => {
    return controller.subscribeReset(() => {
      const active = gestureRef.current;
      if (active && activeCanvasRef.current?.hasPointerCapture(active.pointerId)) {
        try {
          activeCanvasRef.current.releasePointerCapture(active.pointerId);
        } catch {
          // ignore pointer capture race
        }
      }
      abortActiveGestureRef.current();
    });
  }, [controller, activeCanvasRef]);

  useEffect(() => () => {
    abortActiveGestureRef.current();
  }, []);

  const handlePointerDown = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    suppressNextMouseDownRef.current = false;
    controller.notifyCanvasInteraction();
    // Only primary mouse button (0) draws/creates/selects; ignore middle (1) and right (2) clicks.
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (e.button === 1 || ui.tool === "hand" || spacePanActive || readOnly) return;
    if (canvasPointerGuard) e.preventDefault();
    if (isMultiTouchActive?.()) {
      abortActiveGesture();
      return;
    }

    if (e.pointerType === "pen") {
      lastPenTimeRef.current = performance.now();
      if (canvasPointerGuard && gestureRef.current) abortActiveGesture();
    } else if (e.pointerType === "touch") {
      // Palm rejection: ignore touch drawing when pen-only mode is active or stylus recently touched.
      // When `penOnlyTouch` is enabled, let the touch bubble to `SyncedWhiteboard` so 1 finger pans smoothly.
      if (inkActive && (ui.penOnlyTouch || performance.now() - lastPenTimeRef.current < PALM_REJECTION_PEN_GRACE_MS)) {
        return;
      }
      if (!inkActive && ui.penOnlyTouch) {
        return;
      }
    }

    const pt = toPagePoint(e.clientX, e.clientY);
    const liveDoc = controller.document;
    controller.patchUi({ activePageId: page.id });

    // Laser works for any participant
    if (ui.tool === "laser") {
      e.stopPropagation();
      e.currentTarget.setPointerCapture(e.pointerId);
      const points: [number, number][] = [[pt.x, pt.y]];
      setGesture({ kind: "laser", pointerId: e.pointerId, points });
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
      const canvasRect = e.currentTarget.getBoundingClientRect();
      const startPt: StrokePoint = [pt.x, pt.y, pressure];
      setGesture({
        kind: "stroke",
        pointerId: e.pointerId,
        pointerType: e.pointerType,
        strokeId,
        pageId: page.id,
        pageWidth: page.width,
        pageHeight: page.height,
        startRect: { left: canvasRect.left, top: canvasRect.top, width: canvasRect.width, height: canvasRect.height },
        points: [startPt],
        lastSentIdx: 0,
        lastTime: e.timeStamp || performance.now(),
        lastPressure: pressure,
        tool,
        color,
        size,
        opacity,
      });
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
      const now = performance.now();
      if (deleted.size > 0) {
        const ids = [...deleted];
        controller.setLocalErasingIds(ids);
        onEphemeral?.({ kind: "erase.preview", pageId: page.id, elementIds: ids.slice(0, 500), active: true });
      }
      setGesture({
        kind: "eraser",
        pointerId: e.pointerId,
        prevX: pt.x,
        prevY: pt.y,
        deleted,
        lastPreviewSentAt: deleted.size > 0 ? now : 0,
      });
      controller.setEraserCursor({ pageId: page.id, x: pt.x, y: pt.y, radius });
      onPresenterFocus?.(page.id, pt);
      return;
    }

    if (ui.tool === "text") {
      // Prevent the follow-up `mousedown` from focusing `.om-wb-root` and
      // immediately blurring/discarding the newly focused text editor.
      e.preventDefault();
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
        suppressNextMouseDownRef.current = true;
        controller.patchUi({
          tool: "select",
          selectedIds: new Set([id]),
          editingElementId: id,
        });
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
      const startBind = isLine ? findBindingTarget(liveDoc, page.id, id, pt.x, pt.y) : null;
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
      setGesture({ kind: "shape", pointerId: e.pointerId, draft, startX, startY, moved: false });
      return;
    }

    if (ui.tool === "snip") {
      e.stopPropagation();
      e.currentTarget.setPointerCapture(e.pointerId);
      setGesture({ kind: "snip", pointerId: e.pointerId, startX: pt.x, startY: pt.y });
      setSnipRect({ x: pt.x, y: pt.y, w: 0, h: 0 });
      return;
    }

    if (ui.tool === "select") {
      e.stopPropagation();
      e.currentTarget.setPointerCapture(e.pointerId);
      const isCoarse = e.pointerType === "touch" || e.pointerType === "pen";

      const selected = controller.getSelectedElements().filter((el) => el.pageId === page.id);
      if (selected.length === 1 && !selected[0].locked) {
        const single = selected[0];

        // 1. Line / arrow endpoint & bend handles
        if (single.type === "shape" && (single.kind === "line" || single.kind === "arrow")) {
          const lh = hitTestLineHandle(liveDoc, single, pt.x, pt.y, zoom, isCoarse);
          if (lh) {
            const resolved = resolveLinePagePoints(liveDoc, single);
            setGesture({
              kind: "lineHandle",
              pointerId: e.pointerId,
              element: single,
              handle: lh,
              startPoint: resolved.points[0] ?? [single.x, single.y],
              endPoint: resolved.points.at(-1) ?? [single.x + single.w, single.y + single.h],
              startBinding: single.startBinding ?? null,
              endBinding: single.endBinding ?? null,
              bend: single.bend ?? 0,
              lastPreview: null,
              moved: false,
            });
            controller.setTransforming(true);
            return;
          }
        }

        // 2. Rotation handle (non-line shapes & images)
        if ((single.type === "shape" && single.kind !== "line" && single.kind !== "arrow") || single.type === "image") {
          const origBounds: Rect = { x: single.x, y: single.y, w: single.w, h: single.h };
          if (hitTestRotateHandle(origBounds, pt.x, pt.y, zoom, single.rotation, isCoarse)) {
            const cx = single.x + single.w / 2;
            const cy = single.y + single.h / 2;
            setGesture({
              kind: "rotate",
              pointerId: e.pointerId,
              element: single,
              cx,
              cy,
              startAngle: Math.atan2(pt.y - cy, pt.x - cx),
              origRotation: single.rotation ?? 0,
              lastPreview: null,
              moved: false,
            });
            controller.setTransforming(true);
            return;
          }
        }

        // 3. Resize handles (non-stroke, non-line)
        if (single.type !== "stroke" && !(single.type === "shape" && (single.kind === "line" || single.kind === "arrow"))) {
          const origBounds: Rect = { x: single.x, y: single.y, w: single.w, h: single.h };
          const handle = hitTestResizeHandle(origBounds, pt.x, pt.y, zoom, single.rotation, isCoarse);
          if (handle) {
            setGesture({
              kind: "resize",
              pointerId: e.pointerId,
              element: single,
              handle,
              startX: pt.x,
              startY: pt.y,
              orig: origBounds,
              lastPreview: null,
              moved: false,
            });
            controller.setTransforming(true);
            return;
          }
        }
      }

      // 4. Multi-selection bounding box drag: hit-test the combined selection box
      //    BEFORE falling through to individual element hit-test / marquee so
      //    dragging in empty space inside a large or sparse selection moves it.
      const hitTolerance = (isCoarse ? 12 : 8) / Math.max(0.4, zoom);
      if (selected.length > 1 && !e.shiftKey) {
        const multiBounds = selectionBounds(selected, liveDoc);
        const boundsPad = (isCoarse ? 10 : 4) / Math.max(0.4, zoom);
        if (multiBounds && pointInRect(pt.x, pt.y, multiBounds, boundsPad)) {
          lastTapRef.current = null;
          const directHit = hitTestPagePoint(liveDoc, page.id, pt.x, pt.y, hitTolerance);
          const originals = new Map<ElementId, BoardElement>();
          for (const el of selected) {
            if (!el.locked) originals.set(el.id, el);
          }
          setGesture({
            kind: "drag",
            pointerId: e.pointerId,
            startX: pt.x,
            startY: pt.y,
            lastDx: 0,
            lastDy: 0,
            hitId: directHit ? directHit.id : null,
            wasAlreadySelected: true,
            originals,
            moved: false,
          });
          return;
        }
      }

      const hit = hitTestPagePoint(liveDoc, page.id, pt.x, pt.y, hitTolerance);
      if (hit) {
        // Custom double-tap editing for touch/Apple Pencil (iPad Safari often drops dblclick on touch-action:none).
        const now = performance.now();
        const prevTap = lastTapRef.current;
        if (
          isCoarse
          && prevTap
          && prevTap.elementId === hit.id
          && now - prevTap.time < 340
          && Math.hypot(pt.x - prevTap.x, pt.y - prevTap.y) < 24 / Math.max(0.4, zoom)
          && (hit.type === "text"
            || hit.type === "table"
            || (hit.type === "shape" && hit.kind !== "line" && hit.kind !== "arrow"))
        ) {
          lastTapRef.current = null;
          suppressNextMouseDownRef.current = true;
          controller.patchUi({ tool: "select", selectedIds: new Set([hit.id]), editingElementId: hit.id });
          return;
        }
        lastTapRef.current = isCoarse ? { time: now, x: pt.x, y: pt.y, elementId: hit.id } : null;

        const wasAlreadySelected = ui.selectedIds.has(hit.id);
        const nextSelection = e.shiftKey
          ? (wasAlreadySelected
            ? new Set([...ui.selectedIds].filter((id) => id !== hit.id))
            : new Set([...ui.selectedIds, hit.id]))
          : (wasAlreadySelected ? ui.selectedIds : new Set([hit.id]));
        controller.patchUi({ tool: "select", selectedIds: nextSelection, editingElementId: null });
        const originals = new Map<ElementId, BoardElement>();
        for (const id of nextSelection) {
          const el = liveDoc.elements[id];
          if (el && el.pageId === page.id && !el.locked) {
            originals.set(id, el);
          }
        }
        setGesture({
          kind: "drag",
          pointerId: e.pointerId,
          startX: pt.x,
          startY: pt.y,
          lastDx: 0,
          lastDy: 0,
          hitId: hit.id,
          wasAlreadySelected,
          originals,
          moved: false,
        });
      } else {
        lastTapRef.current = null;
        controller.clearSelection();
        controller.setTransforming(true);
        setGesture({ kind: "marquee", pointerId: e.pointerId, startX: pt.x, startY: pt.y });
        setMarqueeRect({ x: pt.x, y: pt.y, w: 0, h: 0 });
      }
    }
  };

  const handlePointerMove = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const pt = toPagePoint(e.clientX, e.clientY);
    const g = gestureRef.current;

    // Pause redundant cursor presence while drawing or lasering (peers already see the active tip).
    if (g?.kind !== "stroke" && g?.kind !== "laser") {
      emitThrottledPresence(pt, true);
    }

    if (isMultiTouchActive?.()) {
      abortActiveGesture();
      return;
    }

    if (!g) {
      if (ui.tool === "eraser" && canEdit) {
        controller.setEraserCursor({ pageId: page.id, x: pt.x, y: pt.y, radius: 14 / Math.max(0.5, zoom) });
      } else if (controller.getEraserCursor()?.pageId === page.id) {
        controller.setEraserCursor(null);
      }
      if (ui.tool === "select" && canEdit && ui.selectedIds.size > 0) {
        const liveDoc = controller.document;
        const selected = controller.getSelectedElements().filter((el) => el.pageId === page.id);
        const bounds = selectionBounds(selected, liveDoc);
        const pad = 4 / Math.max(0.4, zoom);
        updateHoverMove(Boolean(bounds && pointInRect(pt.x, pt.y, bounds, pad)));
      } else {
        updateHoverMove(false);
      }
      return;
    }
    if (e.pointerId !== g.pointerId) return;
    e.stopPropagation();
    if (g.kind !== "marquee" && g.kind !== "snip") {
      onPresenterFocus?.(g.kind === "stroke" ? g.pageId : page.id, pt);
    }

    const liveDoc = controller.document;

    if (g.kind === "stroke") {
      appendStrokeSamples(g, e.nativeEvent);

      controller.setLocalLiveStroke({
        strokeId: g.strokeId,
        pageId: g.pageId,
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
            pageId: g.pageId,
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
      const now = performance.now();
      if (added || (g.deleted.size > 0 && now - g.lastPreviewSentAt >= 4_000)) {
        const ids = [...g.deleted];
        if (added) controller.setLocalErasingIds(ids);
        g.lastPreviewSentAt = now;
        onEphemeral?.({ kind: "erase.preview", pageId: page.id, elementIds: ids.slice(0, 500), active: true });
      }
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
        const endBind = findBindingTarget(liveDoc, page.id, g.draft.id, pt.x, pt.y);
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
      if (!g.moved) {
        g.moved = true;
        controller.setTransforming(true);
      }
      g.lastDx = dx;
      g.lastDy = dy;
      const previews = computeMovedElements(liveDoc, [...g.originals.values()], dx, dy);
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

      // Lock aspect ratio by default on corner handles of images (so iPad/Pencil
      // users never distort uploaded screenshots); Shift inverts to free-stretch.
      const isCorner = (hasE || hasW) && (hasN || hasS);
      const lockAspect = g.element.type === "image"
        ? (isCorner && !e.shiftKey)
        : e.shiftKey;

      if (lockAspect && origW > 0 && origH > 0) {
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
      g.lastPreview = nextEl;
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
      } else {
        // Gentle snap near 0° / 90° / 180° / 270°
        const rightAngle = Math.round(nextRot / (Math.PI / 2)) * (Math.PI / 2);
        if (Math.abs(nextRot - rightAngle) < 0.045) nextRot = rightAngle;
      }
      const nextEl: BoardElement = { ...g.element, rotation: nextRot };
      g.lastPreview = nextEl;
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
        const bind = findBindingTarget(liveDoc, page.id, g.element.id, pt.x, pt.y);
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
      g.lastPreview = nextEl;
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

  const finishGesture = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const g = gestureRef.current;
    if (!g || e.pointerId !== g.pointerId) return;
    setGesture(null);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }

    const liveDoc = controller.document;

    if (g.kind === "stroke") {
      appendStrokeSamples(g, e.nativeEvent);
      // Commit the simplified stroke before ending the live preview so remote peers
      // never see a 1-frame flicker between preview teardown and committed op.
      const simplified = simplifyStrokePoints(g.points);
      const norm = normalizeStrokePoints(simplified);
      controller.insertElements([
        {
          id: g.strokeId,
          type: "stroke",
          pageId: g.pageId,
          zIndex: controller.topZIndex(g.pageId),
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
      controller.setLocalLiveStroke(null);
      onEphemeral?.({ kind: "stroke.end", strokeId: g.strokeId, pageId: g.pageId });
      return;
    }

    if (g.kind === "eraser") {
      const ids = [...g.deleted];
      if (ids.length > 0) {
        controller.deleteElements(ids);
      }
      controller.clearLocalErasingIds();
      controller.setEraserCursor(null);
      onEphemeral?.({ kind: "erase.preview", pageId: page.id, elementIds: [], active: false });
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
      if (g.moved) {
        const survivingOriginals: BoardElement[] = [];
        for (const orig of g.originals.values()) {
          if (Object.hasOwn(liveDoc.elements, orig.id)) survivingOriginals.push(orig);
        }
        const ops = buildMoveOps(liveDoc, survivingOriginals, g.lastDx, g.lastDy);
        if (ops.length > 0) {
          controller.dispatchOp(ops.length === 1 ? ops[0] : { op: "batch", ops });
        }
      } else if (!e.shiftKey && g.wasAlreadySelected && controller.ui.selectedIds.size > 1 && g.hitId !== null) {
        controller.select([g.hitId]);
      }
      controller.clearLocalPreviews();
      controller.setTransforming(false);
      emitThrottledTransformPreview([], false);
      return;
    }

    if (g.kind === "resize") {
      const preview = g.lastPreview;
      const previewMap = preview ? new Map([[preview.id, preview]]) : new Map<ElementId, BoardElement>();
      if (g.moved && preview) {
        const affected = new Set([g.element.id]);
        const ops: AtomicBoardOp[] = [
          {
            op: "element.patch",
            elementId: g.element.id,
            patch: { x: preview.x, y: preview.y, w: preview.w, h: preview.h },
          },
          ...buildAttachedLineSyncPatches(liveDoc, affected, {
            overrides: previewMap,
            skipIds: affected,
          }),
        ];
        controller.dispatchOp(ops.length === 1 ? ops[0] : { op: "batch", ops });
      }
      controller.clearLocalPreviews();
      controller.setTransforming(false);
      emitThrottledTransformPreview([], false);
      return;
    }

    if (g.kind === "rotate") {
      const preview = g.lastPreview;
      const previewMap = preview ? new Map([[preview.id, preview]]) : new Map<ElementId, BoardElement>();
      if (g.moved && preview) {
        const affected = new Set([g.element.id]);
        const ops: AtomicBoardOp[] = [
          {
            op: "element.patch",
            elementId: g.element.id,
            patch: { rotation: preview.rotation ?? 0 },
          },
          ...buildAttachedLineSyncPatches(liveDoc, affected, {
            overrides: previewMap,
            skipIds: affected,
          }),
        ];
        controller.dispatchOp(ops.length === 1 ? ops[0] : { op: "batch", ops });
      }
      controller.clearLocalPreviews();
      controller.setTransforming(false);
      emitThrottledTransformPreview([], false);
      return;
    }

    if (g.kind === "lineHandle") {
      const preview = g.lastPreview;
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
      controller.clearLocalPreviews();
      controller.setBindingHighlight(null);
      controller.setTransforming(false);
      emitThrottledTransformPreview([], false);
      return;
    }

    if (g.kind === "marquee") {
      controller.setTransforming(false);
      const pt = toPagePoint(e.clientX, e.clientY);
      const finalRect: Rect = {
        x: Math.min(g.startX, pt.x),
        y: Math.min(g.startY, pt.y),
        w: Math.abs(pt.x - g.startX),
        h: Math.abs(pt.y - g.startY),
      };
      if (finalRect.w > 4 || finalRect.h > 4) {
        const hits = hitTestPageMarquee(liveDoc, page.id, finalRect);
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
    updateHoverMove(false);
    if (controller.getEraserCursor()?.pageId === page.id && !gestureRef.current) {
      controller.setEraserCursor(null);
    }
  };

  const handleMouseDown = (e: ReactMouseEvent<HTMLCanvasElement>) => {
    if (suppressNextMouseDownRef.current) {
      suppressNextMouseDownRef.current = false;
      e.preventDefault();
    }
  };

  const handleDoubleClick = (e: ReactMouseEvent<HTMLCanvasElement>) => {
    if (!canEdit || ui.tool !== "select") return;
    const pt = toPagePoint(e.clientX, e.clientY);
    const hit = hitTestPagePoint(controller.document, page.id, pt.x, pt.y);
    if (
      hit
      && (hit.type === "text"
        || hit.type === "table"
        || (hit.type === "shape" && hit.kind !== "line" && hit.kind !== "arrow"))
    ) {
      controller.patchUi({ tool: "select", selectedIds: new Set([hit.id]), editingElementId: hit.id });
    }
  };

  const handlePointerCancel = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    if (gestureRef.current?.pointerId !== e.pointerId) return;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    abortActiveGesture();
  };

  return {
    hoverMoveCursor,
    marqueeRect,
    snipRect,
    handlePointerDown,
    handlePointerMove,
    handlePointerUp: finishGesture,
    handlePointerCancel,
    handlePointerLeave,
    handleMouseDown,
    handleDoubleClick,
  };
}
