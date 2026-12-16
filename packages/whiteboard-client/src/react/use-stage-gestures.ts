import { useCallback, useEffect, useRef, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import { WHITEBOARD_CONFIG } from "@orbmeet/whiteboard-core/config";
import type { BoardDocument, PageId } from "@orbmeet/whiteboard-core/document";
import type { PageStackEntry } from "@orbmeet/whiteboard-core/page-geometry";
import {
  activePageIndexForCamera,
  clampCamera,
  zoomCameraAtPoint,
  type CameraInsets,
  type CameraState,
} from "../camera/camera.ts";
import type { BoardController, BoardUiState } from "../engine/controller.ts";
import type { BoardStore } from "../engine/store.ts";

interface TouchPoint {
  x: number;
  y: number;
}

interface PinchState {
  initialDist: number;
  initialMidX: number;
  initialMidY: number;
  initialCamera: CameraState;
}

export interface UseStageGesturesOptions {
  store: BoardStore;
  controller: BoardController;
  doc: BoardDocument;
  ui: BoardUiState;
  rootRef: RefObject<HTMLDivElement | null>;
  stageRef: RefObject<HTMLDivElement | null>;
  viewport: { width: number; height: number };
  viewportRef: RefObject<{ width: number; height: number }>;
  insets: CameraInsets;
  insetsRef: RefObject<CameraInsets>;
  stack: readonly PageStackEntry[];
  stackRef: RefObject<readonly PageStackEntry[]>;
  cameraRef: RefObject<CameraState>;
  isFitZoomRef: RefObject<boolean>;
  hasPeekedAwayRef: RefObject<boolean>;
  presents: boolean;
  isPresenter: boolean;
  isPresenterRef: RefObject<boolean>;
  readOnlySurface: boolean;
  spacePanActive: boolean;
  setCameraImmediate: (next: CameraState | ((curr: CameraState) => CameraState)) => void;
  schedulePresenterNavSync: (pageId: PageId) => void;
  checkFollowerSoftReattach: (
    nextCam: CameraState,
    vp: { width: number; height: number },
    curInsets: CameraInsets,
  ) => void;
}

/**
 * Handles stage-level camera gestures: non-passive wheel zoom/pan, two-finger
 * pinch zoom/pan, 2/3-finger tap undo/redo, palm guard for hardware styluses,
 * and hand/middle-click/space/stylus-only 1-finger panning.
 */
export function useStageGestures({
  store,
  controller,
  doc,
  ui,
  rootRef,
  stageRef,
  viewport,
  viewportRef,
  insets,
  insetsRef,
  stack,
  stackRef,
  cameraRef,
  isFitZoomRef,
  hasPeekedAwayRef,
  presents,
  isPresenter,
  isPresenterRef,
  readOnlySurface,
  spacePanActive,
  setCameraImmediate,
  schedulePresenterNavSync,
  checkFollowerSoftReattach,
}: UseStageGesturesOptions) {
  const panDragRef = useRef<{ pointerId: number; startX: number; startY: number; origPanX: number; origPanY: number } | null>(null);
  const touchPointersRef = useRef<Map<number, TouchPoint>>(new Map());
  const tapGestureRef = useRef<{ maxFingers: number; startTime: number; moved: boolean } | null>(null);
  const inkPenIdRef = useRef<number | null>(null);
  const pinchRef = useRef<PinchState | null>(null);

  const isMultiTouchActive = useCallback(() => touchPointersRef.current.size >= 2, []);

  // Non-passive native wheel listener (eliminates passive-listener preventDefault warnings)
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = rootRef.current?.getBoundingClientRect();
      const vp = viewportRef.current;
      const curInsets = insetsRef.current;
      const pages = store.document.pages;
      const anchorX = rect ? e.clientX - rect.left : vp.width / 2;
      const anchorY = rect ? e.clientY - rect.top : vp.height / 2;
      if (presents && !isPresenterRef.current && controller.ui.following) {
        hasPeekedAwayRef.current = false;
        controller.patchUi({ following: false });
      }
      if (e.ctrlKey || e.metaKey) {
        isFitZoomRef.current = false;
        hasPeekedAwayRef.current = false;
        const factor = Math.exp(-e.deltaY * 0.0045);
        setCameraImmediate((curr) =>
          zoomCameraAtPoint(curr, curr.zoom * factor, anchorX, anchorY, vp, curInsets, pages),
        );
      } else {
        const next = clampCamera(
          { panX: cameraRef.current.panX - e.deltaX, panY: cameraRef.current.panY - e.deltaY, zoom: cameraRef.current.zoom },
          vp,
          curInsets,
          pages,
        );
        setCameraImmediate(next);
        const pIdx = activePageIndexForCamera(next, vp, curInsets, stackRef.current);
        if (pIdx >= 0 && pages[pIdx] && pages[pIdx].id !== controller.ui.activePageId) {
          controller.patchUi({ activePageId: pages[pIdx].id });
          if (isPresenterRef.current) schedulePresenterNavSync(pages[pIdx].id);
        }
        checkFollowerSoftReattach(next, vp, curInsets);
      }
    };
    stage.addEventListener("wheel", onWheel, { passive: false });
    return () => stage.removeEventListener("wheel", onWheel);
  }, [
    store,
    controller,
    presents,
    rootRef,
    stageRef,
    viewportRef,
    insetsRef,
    stackRef,
    cameraRef,
    isFitZoomRef,
    hasPeekedAwayRef,
    isPresenterRef,
    setCameraImmediate,
    schedulePresenterNavSync,
    checkFollowerSoftReattach,
  ]);

  // Single source of truth for releasing touch/pen pointers and completing
  // 2/3-finger tap Undo/Redo. Called from both the stage handler and the window
  // fallback; `Map.delete` returns `true` only once so each lift is processed
  // exactly once regardless of whether the pointer lifted inside or outside.
  const releaseTrackedPointer = useCallback(
    (pointerId: number, pointerType: string, isPointerUp: boolean) => {
      if (inkPenIdRef.current === pointerId) inkPenIdRef.current = null;
      if (pointerType === "touch" && touchPointersRef.current.delete(pointerId)) {
        if (touchPointersRef.current.size < 2) {
          pinchRef.current = null;
        } else if (touchPointersRef.current.size === 2) {
          // Re-anchor pinch baseline from the remaining two fingers so lifting
          // a third finger never jumps zoom against the old finger pair's distance.
          const [a, b] = [...touchPointersRef.current.values()];
          pinchRef.current = {
            initialDist: Math.max(10, Math.hypot(b.x - a.x, b.y - a.y)),
            initialMidX: (a.x + b.x) / 2,
            initialMidY: (a.y + b.y) / 2,
            initialCamera: { ...cameraRef.current },
          };
        }
        if (touchPointersRef.current.size === 0 && tapGestureRef.current) {
          const tap = tapGestureRef.current;
          tapGestureRef.current = null;
          if (!tap.moved && isPointerUp && performance.now() - tap.startTime < 280 && controller.canMutate) {
            if (tap.maxFingers === 2 && store.undo()) {
              controller.showToast("Undone", "info");
            } else if (tap.maxFingers >= 3 && store.redo()) {
              controller.showToast("Redone", "info");
            }
          }
        }
      }
      if (panDragRef.current && panDragRef.current.pointerId === pointerId) {
        panDragRef.current = null;
      }
    },
    [cameraRef, controller, store],
  );

  // Clean up touch/pen pointer tracking even if a non-captured finger lifts over
  // the toolbar or outside the whiteboard container.
  useEffect(() => {
    const onWindowRelease = (e: PointerEvent) => {
      releaseTrackedPointer(e.pointerId, e.pointerType, e.type === "pointerup");
    };
    window.addEventListener("pointerup", onWindowRelease);
    window.addEventListener("pointercancel", onWindowRelease);
    return () => {
      window.removeEventListener("pointerup", onWindowRelease);
      window.removeEventListener("pointercancel", onWindowRelease);
    };
  }, [releaseTrackedPointer]);

  const handleStagePointerDownCapture = (e: ReactPointerEvent<HTMLDivElement>) => {
    // Restore keyboard focus to the board root in capture phase (before canvas
    // gesture handlers call `stopPropagation()`), so clicking a HUD toolbar
    // button and then interacting with the page immediately re-enables board
    // shortcuts (`⌘Z`, `Delete`, tool keys) and yields meeting-level shortcuts.
    const targetEl = e.target instanceof Element ? e.target : null;
    if (
      !targetEl?.closest("[data-wb-hud], [data-wb-editor-ui], input, textarea, select, [contenteditable='true']")
      && document.activeElement !== rootRef.current
    ) {
      rootRef.current?.focus({ preventScroll: true });
    }
    // A hardware pen owns the page until lift across ALL interactive canvas tools
    // (ink, eraser, select drag/resize/rotate, shape, laser, snip). Keep palm
    // contacts out of pinch tracking even on long strokes or image drags.
    if (
      e.pointerType === "pen"
      && e.button !== 1
      && e.target instanceof HTMLCanvasElement
      && (e.target.hasAttribute("data-wb-pen-surface") || e.target.hasAttribute("data-wb-ink"))
    ) {
      inkPenIdRef.current = e.pointerId;
      touchPointersRef.current.clear();
      pinchRef.current = null;
      tapGestureRef.current = null;
    }
    if (e.pointerType === "touch") {
      if (inkPenIdRef.current !== null) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      const rect = rootRef.current?.getBoundingClientRect();
      const x = rect ? e.clientX - rect.left : e.clientX;
      const y = rect ? e.clientY - rect.top : e.clientY;
      touchPointersRef.current.set(e.pointerId, { x, y });
      if (touchPointersRef.current.size === 2) {
        panDragRef.current = null;
        const [a, b] = [...touchPointersRef.current.values()];
        pinchRef.current = {
          initialDist: Math.max(10, Math.hypot(b.x - a.x, b.y - a.y)),
          initialMidX: (a.x + b.x) / 2,
          initialMidY: (a.y + b.y) / 2,
          initialCamera: { ...cameraRef.current },
        };
        tapGestureRef.current = { maxFingers: 2, startTime: performance.now(), moved: false };
        if (presents && !isPresenter && ui.following) {
          hasPeekedAwayRef.current = false;
          controller.patchUi({ following: false });
        }
      } else if (touchPointersRef.current.size >= 3 && tapGestureRef.current) {
        tapGestureRef.current.maxFingers = Math.max(tapGestureRef.current.maxFingers, touchPointersRef.current.size);
      }
    }
  };

  const handleStagePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (touchPointersRef.current.size >= 2) return;
    if (e.target instanceof Element && e.target.closest("[data-wb-hud]")) return;
    const stylusOnlyFingerPan =
      e.pointerType === "touch"
      && ui.penOnlyTouch
      && inkPenIdRef.current === null
      && !ui.editingElementId;
    if (e.button === 1 || ui.tool === "hand" || spacePanActive || readOnlySurface || stylusOnlyFingerPan) {
      if (typeof e.currentTarget.setPointerCapture === "function") {
        e.currentTarget.setPointerCapture(e.pointerId);
      }
      panDragRef.current = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        origPanX: cameraRef.current.panX,
        origPanY: cameraRef.current.panY,
      };
      if (presents && !isPresenter && ui.following) {
        hasPeekedAwayRef.current = false;
        controller.patchUi({ following: false });
      }
    }
  };

  const handleStagePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    // Track the first finger in capture, before the canvas consumes ink moves.
    // A second finger must start the pinch at the current distance.
    if (e.pointerType === "touch" && touchPointersRef.current.has(e.pointerId)) {
      const rect = rootRef.current?.getBoundingClientRect();
      const x = rect ? e.clientX - rect.left : e.clientX;
      const y = rect ? e.clientY - rect.top : e.clientY;
      touchPointersRef.current.set(e.pointerId, { x, y });

      if (touchPointersRef.current.size >= 2 && pinchRef.current) {
        isFitZoomRef.current = false;
        hasPeekedAwayRef.current = false;
        const [a, b] = [...touchPointersRef.current.values()];
        const dist = Math.max(10, Math.hypot(b.x - a.x, b.y - a.y));
        const midX = (a.x + b.x) / 2;
        const midY = (a.y + b.y) / 2;
        const p = pinchRef.current;
        if (
          tapGestureRef.current
          && (Math.abs(dist - p.initialDist) > 10 || Math.hypot(midX - p.initialMidX, midY - p.initialMidY) > 10)
        ) {
          tapGestureRef.current.moved = true;
        }
        const ratio = dist / p.initialDist;
        const nextZoom = Math.max(
          WHITEBOARD_CONFIG.MIN_ZOOM,
          Math.min(WHITEBOARD_CONFIG.MAX_ZOOM, p.initialCamera.zoom * ratio),
        );
        const stackX = (p.initialMidX - p.initialCamera.panX) / p.initialCamera.zoom;
        const stackY = (p.initialMidY - p.initialCamera.panY) / p.initialCamera.zoom;
        const panX = midX - stackX * nextZoom;
        const panY = midY - stackY * nextZoom;
        const next = clampCamera({ panX, panY, zoom: nextZoom }, viewport, insets, doc.pages);
        setCameraImmediate(next);
        const pIdx = activePageIndexForCamera(next, viewport, insets, stack);
        if (pIdx >= 0 && doc.pages[pIdx] && doc.pages[pIdx].id !== ui.activePageId) {
          controller.patchUi({ activePageId: doc.pages[pIdx].id });
          if (isPresenterRef.current) schedulePresenterNavSync(doc.pages[pIdx].id);
        }
        return;
      }
    }

    const drag = panDragRef.current;
    if (!drag || e.pointerId !== drag.pointerId) return;
    const next = clampCamera(
      {
        panX: drag.origPanX + (e.clientX - drag.startX),
        panY: drag.origPanY + (e.clientY - drag.startY),
        zoom: cameraRef.current.zoom,
      },
      viewport,
      insets,
      doc.pages,
    );
    setCameraImmediate(next);
    const pIdx = activePageIndexForCamera(next, viewport, insets, stack);
    if (pIdx >= 0 && doc.pages[pIdx] && doc.pages[pIdx].id !== ui.activePageId) {
      controller.patchUi({ activePageId: doc.pages[pIdx].id });
      if (isPresenterRef.current) schedulePresenterNavSync(doc.pages[pIdx].id);
    }
    checkFollowerSoftReattach(next, viewport, insets);
  };

  const handleStagePointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (panDragRef.current && panDragRef.current.pointerId === e.pointerId) {
      if (typeof e.currentTarget.hasPointerCapture === "function" && e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    }
    releaseTrackedPointer(e.pointerId, e.pointerType, e.type === "pointerup");
  };

  const handleStageLostPointerCapture = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (inkPenIdRef.current === e.pointerId) inkPenIdRef.current = null;
  };

  return {
    isMultiTouchActive,
    handleStagePointerDownCapture,
    handleStagePointerDown,
    handleStagePointerMove,
    handleStagePointerUp,
    handleStageLostPointerCapture,
  };
}
