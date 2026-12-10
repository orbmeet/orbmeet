import type { StrokeElement, StrokePoint } from "@orbmeet/whiteboard-core/document";

/**
 * High-craft variable-width ink geometry & stroke-only eraser math.
 *
 * Produces smooth tapered polygon outlines from `[x, y, pressure]` points with
 * zero external dependencies, simulates natural velocity-based pressure for
 * mice / non-pressure touchscreens, and supports swept-segment hit testing.
 */

export interface Point2D {
  x: number;
  y: number;
}

/** Compute tight bounding box and normalize points into element-local `(0..w, 0..h)` coordinates. */
export function normalizeStrokePoints(
  pagePoints: readonly StrokePoint[],
): { x: number; y: number; w: number; h: number; points: StrokePoint[] } {
  if (pagePoints.length === 0) {
    return { x: 0, y: 0, w: 1, h: 1, points: [[0, 0, 0.5]] };
  }
  let minX = pagePoints[0][0];
  let minY = pagePoints[0][1];
  let maxX = minX;
  let maxY = minY;
  for (let i = 1; i < pagePoints.length; i += 1) {
    const [px, py] = pagePoints[i];
    if (px < minX) minX = px;
    if (py < minY) minY = py;
    if (px > maxX) maxX = px;
    if (py > maxY) maxY = py;
  }
  const points: StrokePoint[] = pagePoints.map(([px, py, p]) => [
    Math.round((px - minX) * 100) / 100,
    Math.round((py - minY) * 100) / 100,
    Math.round(Math.max(0.05, Math.min(1, p)) * 1000) / 1000,
  ]);
  return {
    x: Math.round(minX * 100) / 100,
    y: Math.round(minY * 100) / 100,
    w: Math.max(1, Math.round((maxX - minX) * 100) / 100),
    h: Math.max(1, Math.round((maxY - minY) * 100) / 100),
    points,
  };
}

/** Decimate very dense pointer streams using radial minimum distance while keeping start/end. */
export function simplifyStrokePoints(
  points: readonly StrokePoint[],
  minDist = 1.25,
): StrokePoint[] {
  if (points.length <= 2) return [...points];
  const minDistSq = minDist * minDist;
  const out: StrokePoint[] = [points[0]];
  let last = points[0];
  for (let i = 1; i < points.length - 1; i += 1) {
    const pt = points[i];
    const dx = pt[0] - last[0];
    const dy = pt[1] - last[1];
    if (dx * dx + dy * dy >= minDistSq) {
      out.push(pt);
      last = pt;
    }
  }
  out.push(points[points.length - 1]);
  return out;
}

/**
 * Build a smooth variable-width polygon outline for a pen stroke (returns closed
 * vertex ring in the same coordinate space as `points`).
 */
export function buildStrokeOutline(
  points: readonly StrokePoint[],
  baseSize: number,
  options: { streamline?: number; thinning?: number } = {},
): Point2D[] {
  if (points.length === 0) return [];
  const radius = Math.max(0.5, baseSize * 0.5);

  // Single dot -> octagon
  if (points.length === 1) {
    const [cx, cy, p] = points[0];
    const r = radius * (0.65 + 0.55 * p);
    const dot: Point2D[] = [];
    for (let i = 0; i < 10; i += 1) {
      const a = (i / 10) * Math.PI * 2;
      dot.push({ x: cx + Math.cos(a) * r, y: cy + Math.sin(a) * r });
    }
    return dot;
  }

  const streamline = options.streamline ?? 0.45;
  const thinning = options.thinning ?? 0.45;

  // Exponential smoothing pass for silky handwriting
  const smooth: Array<{ x: number; y: number; p: number }> = [
    { x: points[0][0], y: points[0][1], p: points[0][2] },
  ];
  for (let i = 1; i < points.length; i += 1) {
    const prev = smooth[i - 1];
    const [rawX, rawY, rawP] = points[i];
    const t = 1 - streamline;
    smooth.push({
      x: prev.x + (rawX - prev.x) * t,
      y: prev.y + (rawY - prev.y) * t,
      p: prev.p + (rawP - prev.p) * 0.5,
    });
  }

  const left: Point2D[] = [];
  const right: Point2D[] = [];
  const lastIdx = smooth.length - 1;

  for (let i = 0; i <= lastIdx; i += 1) {
    const curr = smooth[i];
    const prev = smooth[Math.max(0, i - 1)];
    const next = smooth[Math.min(lastIdx, i + 1)];
    let tx = next.x - prev.x;
    let ty = next.y - prev.y;
    const len = Math.hypot(tx, ty) || 1;
    tx /= len;
    ty /= len;

    // Perpendicular unit normal
    const nx = -ty;
    const ny = tx;

    // Subtle start/end taper + pressure modulation
    const taperStart = i < 3 ? 0.55 + (i / 3) * 0.45 : 1;
    const taperEnd = i > lastIdx - 3 ? 0.55 + ((lastIdx - i) / 3) * 0.45 : 1;
    const pressureFactor = 1 - thinning + thinning * (0.4 + curr.p * 1.1);
    const r = Math.max(0.4, radius * pressureFactor * Math.min(taperStart, taperEnd));

    left.push({ x: curr.x + nx * r, y: curr.y + ny * r });
    right.push({ x: curr.x - nx * r, y: curr.y - ny * r });
  }

  right.reverse();
  return [...left, ...right];
}

/** Squared distance from point `P` to segment `AB`. */
export function pointToSegmentDistSq(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return (px - ax) * (px - ax) + (py - ay) * (py - ay);
  let t = ((px - ax) * dx + (py - ay) * dy) / lenSq;
  t = Math.max(0, Math.min(1, t));
  const cx = ax + t * dx;
  const cy = ay + t * dy;
  return (px - cx) * (px - cx) + (py - cy) * (py - cy);
}

/** True if two segments `AB` and `CD` intersect or come within `radius` of each other. */
function segmentsWithinRadius(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number,
  radius: number,
): boolean {
  const rSq = radius * radius;
  if (
    pointToSegmentDistSq(ax, ay, cx, cy, dx, dy) <= rSq
    || pointToSegmentDistSq(bx, by, cx, cy, dx, dy) <= rSq
    || pointToSegmentDistSq(cx, cy, ax, ay, bx, by) <= rSq
    || pointToSegmentDistSq(dx, dy, ax, ay, bx, by) <= rSq
  ) {
    return true;
  }
  const cross = (ux: number, uy: number, vx: number, vy: number) => ux * vy - uy * vx;
  const d1 = cross(dx - cx, dy - cy, ax - cx, ay - cy);
  const d2 = cross(dx - cx, dy - cy, bx - cx, by - cy);
  const d3 = cross(bx - ax, by - ay, cx - ax, cy - ay);
  const d4 = cross(bx - ax, by - ay, dx - ax, dy - ay);
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
}

/** Fast swept-segment hit test for the stroke-only eraser tool. */
export function hitTestStrokeSegment(
  stroke: StrokeElement,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  eraserRadius: number,
): boolean {
  const pad = eraserRadius + stroke.size * 0.6;
  const segMinX = Math.min(ax, bx) - pad;
  const segMaxX = Math.max(ax, bx) + pad;
  const segMinY = Math.min(ay, by) - pad;
  const segMaxY = Math.max(ay, by) + pad;

  if (
    stroke.x + stroke.w < segMinX
    || stroke.x > segMaxX
    || stroke.y + stroke.h < segMinY
    || stroke.y > segMaxY
  ) {
    return false;
  }

  const pts = stroke.points;
  if (pts.length === 0) return false;
  if (pts.length === 1) {
    const px = stroke.x + pts[0][0];
    const py = stroke.y + pts[0][1];
    return pointToSegmentDistSq(px, py, ax, ay, bx, by) <= pad * pad;
  }

  for (let i = 1; i < pts.length; i += 1) {
    const p0 = pts[i - 1];
    const p1 = pts[i];
    if (
      segmentsWithinRadius(
        stroke.x + p0[0],
        stroke.y + p0[1],
        stroke.x + p1[0],
        stroke.y + p1[1],
        ax,
        ay,
        bx,
        by,
        pad,
      )
    ) {
      return true;
    }
  }
  return false;
}
