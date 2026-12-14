import { WHITEBOARD_CONFIG } from "@orbmeet/whiteboard-core/config";
import {
  computePageStack,
  findPageIndexAtY,
  totalStackHeight,
  type PageSize,
  type PageStackEntry,
} from "@orbmeet/whiteboard-core/page-geometry";

/**
 * Native asymmetric-inset camera math for Orb Meet's vertical page stack.
 *
 * - Screen coordinate of stack point `(sx, sy)` is `(sx * zoom + panX, sy * zoom + panY)`.
 * - Asymmetric chrome insets (`left`, `right`, `top`, `bottom`) are first-class.
 * - "100% zoom" fits landscape/square pages whole (`contain`, capped at 1600px wide)
 *   and fits tall portrait pages (such as A4 PDFs) to usable width for legibility.
 * - Presenter following preserves the follower's own zoom with a 16% dead-zone
 *   and never silently snaps to the top of a page when focus is absent.
 */

export interface CameraInsets {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export interface CameraState {
  panX: number;
  panY: number;
  zoom: number;
}

export interface ViewportBox {
  width: number;
  height: number;
}

const MAX_FIT_PAGE_SCREEN_WIDTH_PX = 1600;
const FOLLOW_SAFE_MARGIN = 0.16;
const ADD_PAGE_FOOTER_PX = 76;

/**
 * Aspect-aware fit zoom for a page:
 * - Landscape/square pages (`pageHeight <= pageWidth`, e.g. 1200×675 blank boards)
 *   fit whole (`contain`) inside the usable viewport band so every screen sees the
 *   entire page at once without scrolling.
 * - Tall portrait pages (`pageHeight > pageWidth`, e.g. imported A4 PDFs) fit to
 *   usable width so text stays readable while presenter follow glides vertically.
 */
export function computeFitZoom(
  viewport: ViewportBox,
  insets: CameraInsets,
  pageWidth: number = WHITEBOARD_CONFIG.PAGE_WIDTH,
  pageHeight: number = WHITEBOARD_CONFIG.PAGE_HEIGHT,
): number {
  const usableW = Math.max(160, viewport.width - insets.left - insets.right);
  const targetScreenW = Math.min(usableW, MAX_FIT_PAGE_SCREEN_WIDTH_PX);
  const widthZoom = targetScreenW / pageWidth;
  const rawZoom = pageHeight <= pageWidth
    ? Math.min(widthZoom, Math.max(120, viewport.height - insets.top - insets.bottom) / pageHeight)
    : widthZoom;
  return Math.max(
    WHITEBOARD_CONFIG.MIN_ZOOM,
    Math.min(WHITEBOARD_CONFIG.MAX_ZOOM, rawZoom),
  );
}

/** Clamp camera `(panX, panY, zoom)` cleanly inside the vertical page stack and asymmetric insets. */
export function clampCamera(
  camera: CameraState,
  viewport: ViewportBox,
  insets: CameraInsets,
  pages: readonly PageSize[],
  options: { footerRoomPx?: number } = {},
): CameraState {
  const zoom = Math.max(
    WHITEBOARD_CONFIG.MIN_ZOOM,
    Math.min(WHITEBOARD_CONFIG.MAX_ZOOM, Number.isFinite(camera.zoom) ? camera.zoom : 1),
  );
  const maxPageWidth = pages.reduce<number>((m, p) => Math.max(m, p.width), WHITEBOARD_CONFIG.PAGE_WIDTH);
  const pageScreenW = maxPageWidth * zoom;
  const usableW = Math.max(1, viewport.width - insets.left - insets.right);

  let panX: number;
  if (pageScreenW <= usableW) {
    // Center in usable horizontal band when the page fits inside it
    panX = insets.left + (usableW - pageScreenW) / 2;
  } else {
    const minPanX = viewport.width - insets.right - pageScreenW;
    const maxPanX = insets.left;
    panX = Math.max(minPanX, Math.min(maxPanX, camera.panX));
  }

  const stackH = totalStackHeight(pages);
  const stackScreenH = stackH * zoom;
  const footerRoom = options.footerRoomPx ?? ADD_PAGE_FOOTER_PX;
  const usableH = Math.max(1, viewport.height - insets.top - insets.bottom);

  let panY: number;
  if (stackScreenH + footerRoom <= usableH) {
    panY = insets.top + Math.max(0, (usableH - stackScreenH) / 2);
  } else {
    const maxPanY = insets.top;
    const minPanY = viewport.height - insets.bottom - footerRoom - stackScreenH;
    panY = Math.max(minPanY, Math.min(maxPanY, camera.panY));
  }

  return { panX, panY, zoom };
}

/** Compute the camera state that frames a specific page at `zoom`. */
export function cameraForPage(
  pageIndex: number,
  viewport: ViewportBox,
  insets: CameraInsets,
  pages: readonly PageSize[],
  zoom?: number,
): CameraState {
  const stack = computePageStack(pages);
  const target = stack[Math.max(0, Math.min(pageIndex, stack.length - 1))];
  const z = zoom ?? computeFitZoom(
    viewport,
    insets,
    target?.width ?? WHITEBOARD_CONFIG.PAGE_WIDTH,
    target?.height ?? WHITEBOARD_CONFIG.PAGE_HEIGHT,
  );
  if (!target) {
    return clampCamera({ panX: insets.left, panY: insets.top, zoom: z }, viewport, insets, pages);
  }
  const usableW = Math.max(1, viewport.width - insets.left - insets.right);
  const usableH = Math.max(1, viewport.height - insets.top - insets.bottom);
  const pageScreenW = target.width * z;
  const pageScreenH = target.height * z;
  const panX = insets.left + (usableW - pageScreenW) / 2;
  const panY = pageScreenH <= usableH
    ? insets.top + (usableH - pageScreenH) / 2 - target.y * z
    : insets.top - target.y * z;
  return clampCamera({ panX, panY, zoom: z }, viewport, insets, pages);
}

/** Determine which page currently dominates the center of the usable viewport. */
export function activePageIndexForCamera(
  camera: CameraState,
  viewport: ViewportBox,
  insets: CameraInsets,
  stack: readonly PageStackEntry[],
): number {
  if (stack.length === 0) return -1;
  const centerScreenY = insets.top + (viewport.height - insets.top - insets.bottom) / 2;
  const stackY = (centerScreenY - camera.panY) / camera.zoom;
  return findPageIndexAtY(stack, stackY);
}

/**
 * Presenter follow camera target: keeps the follower's own zoom, smoothly
 * ensures `(focusX, focusY)` on `pageIndex` sits inside the central 68% safe
 * zone (`16%` margin on each edge) so small presenter jitters never shake the screen.
 *
 * Strictly non-snapping: if `focus` is absent (`null`), leaves `current` unchanged
 * rather than jumping back to the top of the page.
 */
export function followCameraTarget(
  current: CameraState,
  pageIndex: number,
  focus: { x: number; y: number } | null,
  viewport: ViewportBox,
  insets: CameraInsets,
  pages: readonly PageSize[],
): CameraState {
  if (!focus) return current;
  const stack = computePageStack(pages);
  const page = stack[pageIndex];
  if (!page) return current;

  const stackX = page.x + focus.x;
  const stackY = page.y + focus.y;
  const screenX = stackX * current.zoom + current.panX;
  const screenY = stackY * current.zoom + current.panY;

  const usableW = Math.max(1, viewport.width - insets.left - insets.right);
  const usableH = Math.max(1, viewport.height - insets.top - insets.bottom);
  const safeLeft = insets.left + usableW * FOLLOW_SAFE_MARGIN;
  const safeRight = viewport.width - insets.right - usableW * FOLLOW_SAFE_MARGIN;
  const safeTop = insets.top + usableH * FOLLOW_SAFE_MARGIN;
  const safeBottom = viewport.height - insets.bottom - usableH * FOLLOW_SAFE_MARGIN;

  let nextPanX = current.panX;
  let nextPanY = current.panY;
  if (screenX < safeLeft) nextPanX += safeLeft - screenX;
  else if (screenX > safeRight) nextPanX -= screenX - safeRight;

  if (screenY < safeTop) nextPanY += safeTop - screenY;
  else if (screenY > safeBottom) nextPanY -= screenY - safeBottom;

  return clampCamera({ panX: nextPanX, panY: nextPanY, zoom: current.zoom }, viewport, insets, pages);
}

/** Whether `(focus.x, focus.y)` on `pageIndex` currently sits inside the central 68% follow safe zone. */
export function isFocusInsideSafeZone(
  camera: CameraState,
  pageIndex: number,
  focus: { x: number; y: number },
  viewport: ViewportBox,
  insets: CameraInsets,
  stack: readonly PageStackEntry[],
): boolean {
  const page = stack[pageIndex];
  if (!page) return false;
  const screenX = (page.x + focus.x) * camera.zoom + camera.panX;
  const screenY = (page.y + focus.y) * camera.zoom + camera.panY;
  const usableW = Math.max(1, viewport.width - insets.left - insets.right);
  const usableH = Math.max(1, viewport.height - insets.top - insets.bottom);
  const safeLeft = insets.left + usableW * FOLLOW_SAFE_MARGIN;
  const safeRight = viewport.width - insets.right - usableW * FOLLOW_SAFE_MARGIN;
  const safeTop = insets.top + usableH * FOLLOW_SAFE_MARGIN;
  const safeBottom = viewport.height - insets.bottom - usableH * FOLLOW_SAFE_MARGIN;
  return screenX >= safeLeft && screenX <= safeRight && screenY >= safeTop && screenY <= safeBottom;
}

/** Zoom anchored at screen coordinate `(anchorX, anchorY)` (e.g. cursor or pinch center). */
export function zoomCameraAtPoint(
  current: CameraState,
  nextZoom: number,
  anchorX: number,
  anchorY: number,
  viewport: ViewportBox,
  insets: CameraInsets,
  pages: readonly PageSize[],
): CameraState {
  const clampedZoom = Math.max(WHITEBOARD_CONFIG.MIN_ZOOM, Math.min(WHITEBOARD_CONFIG.MAX_ZOOM, nextZoom));
  const stackX = (anchorX - current.panX) / current.zoom;
  const stackY = (anchorY - current.panY) / current.zoom;
  const panX = anchorX - stackX * clampedZoom;
  const panY = anchorY - stackY * clampedZoom;
  return clampCamera({ panX, panY, zoom: clampedZoom }, viewport, insets, pages);
}

/** Return the visible `[firstIndex, lastIndex]` page range (with ±1 buffer) for virtualization. */
export function visiblePageRange(
  camera: CameraState,
  viewport: ViewportBox,
  stack: readonly PageStackEntry[],
  buffer = 1,
): { start: number; end: number } {
  if (stack.length === 0) return { start: 0, end: -1 };
  const topStackY = (0 - camera.panY) / camera.zoom;
  const bottomStackY = (viewport.height - camera.panY) / camera.zoom;
  const first = Math.max(0, findPageIndexAtY(stack, topStackY) - buffer);
  const last = Math.min(stack.length - 1, findPageIndexAtY(stack, bottomStackY) + buffer);
  return { start: first, end: last };
}
