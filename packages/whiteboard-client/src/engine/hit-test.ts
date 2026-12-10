import {
  pageElements,
  type BoardDocument,
  type BoardElement,
  type PageId,
  type Rect,
} from "@orbmeet/whiteboard-core/document";
import { pointToSegmentDistSq } from "./ink.ts";

export type ResizeHandle = "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w";

function rectsIntersect(a: Rect, b: Rect): boolean {
  return a.x <= b.x + b.w && a.x + a.w >= b.x && a.y <= b.y + b.h && a.y + a.h >= b.y;
}

function hitTestElement(el: BoardElement, x: number, y: number, tolerance = 8): boolean {
  if (el.locked) return false;

  if (el.type === "stroke") {
    const pad = Math.max(tolerance, el.size * 0.6);
    if (x < el.x - pad || x > el.x + el.w + pad || y < el.y - pad || y > el.y + el.h + pad) {
      return false;
    }
    const pts = el.points;
    if (pts.length === 1) {
      return Math.hypot(x - (el.x + pts[0][0]), y - (el.y + pts[0][1])) <= pad;
    }
    const padSq = pad * pad;
    for (let i = 1; i < pts.length; i += 1) {
      const p0 = pts[i - 1];
      const p1 = pts[i];
      if (pointToSegmentDistSq(x, y, el.x + p0[0], el.y + p0[1], el.x + p1[0], el.y + p1[1]) <= padSq) {
        return true;
      }
    }
    return false;
  }

  if (el.type === "shape" && (el.kind === "line" || el.kind === "arrow")) {
    const pts = el.points ?? [[0, 0], [el.w, el.h]];
    const pad = Math.max(tolerance, el.strokeWidth + 4);
    const padSq = pad * pad;
    for (let i = 1; i < pts.length; i += 1) {
      const p0 = pts[i - 1];
      const p1 = pts[i];
      if (pointToSegmentDistSq(x, y, el.x + p0[0], el.y + p0[1], el.x + p1[0], el.y + p1[1]) <= padSq) {
        return true;
      }
    }
    return false;
  }

  return (
    x >= el.x - 4
    && x <= el.x + el.w + 4
    && y >= el.y - 4
    && y <= el.y + el.h + 4
  );
}

/** Return the topmost selectable element at `(x, y)` on `pageId`. */
export function hitTestPagePoint(
  doc: BoardDocument,
  pageId: PageId,
  x: number,
  y: number,
  tolerance = 8,
): BoardElement | null {
  const ordered = pageElements(doc, pageId);
  for (let i = ordered.length - 1; i >= 0; i -= 1) {
    const el = ordered[i];
    if (hitTestElement(el, x, y, tolerance)) return el;
  }
  return null;
}

/** Return all unlocked elements on `pageId` intersecting marquee `rect`. */
export function hitTestPageMarquee(
  doc: BoardDocument,
  pageId: PageId,
  rect: Rect,
): BoardElement[] {
  const ordered = pageElements(doc, pageId);
  const hits: BoardElement[] = [];
  for (const el of ordered) {
    if (el.locked) continue;
    if (rectsIntersect(rect, { x: el.x, y: el.y, w: el.w, h: el.h })) {
      hits.push(el);
    }
  }
  return hits;
}

/** Compute tight bounding box of a set of elements. */
export function selectionBounds(elements: readonly BoardElement[]): Rect | null {
  if (elements.length === 0) return null;
  let minX = elements[0].x;
  let minY = elements[0].y;
  let maxX = elements[0].x + elements[0].w;
  let maxY = elements[0].y + elements[0].h;
  for (let i = 1; i < elements.length; i += 1) {
    const el = elements[i];
    minX = Math.min(minX, el.x);
    minY = Math.min(minY, el.y);
    maxX = Math.max(maxX, el.x + el.w);
    maxY = Math.max(maxY, el.y + el.h);
  }
  return { x: minX, y: minY, w: Math.max(1, maxX - minX), h: Math.max(1, maxY - minY) };
}

/** Hit-test the 8 resize handles around `bounds` in page coordinates (radius scaled by `1 / zoom`). */
export function hitTestResizeHandle(
  bounds: Rect,
  x: number,
  y: number,
  zoom: number,
): ResizeHandle | null {
  const hitRadius = 10 / Math.max(0.25, zoom);
  const handles: Array<{ handle: ResizeHandle; hx: number; hy: number }> = [
    { handle: "nw", hx: bounds.x, hy: bounds.y },
    { handle: "n", hx: bounds.x + bounds.w / 2, hy: bounds.y },
    { handle: "ne", hx: bounds.x + bounds.w, hy: bounds.y },
    { handle: "e", hx: bounds.x + bounds.w, hy: bounds.y + bounds.h / 2 },
    { handle: "se", hx: bounds.x + bounds.w, hy: bounds.y + bounds.h },
    { handle: "s", hx: bounds.x + bounds.w / 2, hy: bounds.y + bounds.h },
    { handle: "sw", hx: bounds.x, hy: bounds.y + bounds.h },
    { handle: "w", hx: bounds.x, hy: bounds.y + bounds.h / 2 },
  ];
  for (const h of handles) {
    if (Math.abs(x - h.hx) <= hitRadius && Math.abs(y - h.hy) <= hitRadius) {
      return h.handle;
    }
  }
  return null;
}
