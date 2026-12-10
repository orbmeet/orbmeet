import { WHITEBOARD_CONFIG } from "@orbmeet/whiteboard-core/config";
import type { StrokeElement, StrokePoint } from "@orbmeet/whiteboard-core/document";

/**
 * High-craft variable-width ink geometry & stroke-only eraser math.
 *
 * Produces smooth tapered polygon outlines with rounded end-caps from
 * `[x, y, pressure]` points, simulates natural velocity-based pressure for
 * mice / non-pressure touchscreens, applies Ramer-Douglas-Peucker + radial
 * simplification, and supports swept-segment hit testing.
 */

export interface Point2D {
  x: number;
  y: number;
}

/**
 * Simulate natural calligraphic pressure from pointer velocity for mice and
 * touchscreens that don't report hardware stylus pressure.
 */
export function simulateVelocityPressure(
  dx: number,
  dy: number,
  dtMs: number,
  prevPressure: number,
): number {
  const dist = Math.hypot(dx, dy);
  const dt = Math.max(4, Math.min(80, dtMs));
  const velocity = dist / dt; // px per ms
  // Slower motion -> heavier ink (up to ~0.78), fast flicks -> lighter ink (~0.24)
  const target = Math.max(0.22, Math.min(0.8, 0.72 - velocity * 0.28));
  return prevPressure + (target - prevPressure) * 0.32;
}

/** Compute tight bounding box and normalize points into element-local `(0..w, 0..h)` coordinates. */
export function normalizeStrokePoints(
  pagePoints: readonly StrokePoint[],
): { x: number; y: number; w: number; h: number; points: StrokePoint[] } {
  if (pagePoints.length === 0) {
    return { x: 0, y: 0, w: 1, h: 1, points: [[0, 0, 0.5]] };
  }
  // Guarantee points stay within wire/schema limit even for ultra-long continuous strokes
  const maxPts = WHITEBOARD_CONFIG.MAX_STROKE_POINTS;
  let bounded: readonly StrokePoint[] = pagePoints;
  if (pagePoints.length > maxPts) {
    const sampled: StrokePoint[] = [];
    const step = (pagePoints.length - 1) / (maxPts - 1);
    for (let i = 0; i < maxPts - 1; i += 1) {
      sampled.push(pagePoints[Math.round(i * step)]);
    }
    sampled.push(pagePoints[pagePoints.length - 1]);
    bounded = sampled;
  }
  let minX = bounded[0][0];
  let minY = bounded[0][1];
  let maxX = minX;
  let maxY = minY;
  for (let i = 1; i < bounded.length; i += 1) {
    const [px, py] = bounded[i];
    if (px < minX) minX = px;
    if (py < minY) minY = py;
    if (px > maxX) maxX = px;
    if (py > maxY) maxY = py;
  }
  const points: StrokePoint[] = bounded.map(([px, py, p]) => [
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

/**
 * Simplify dense pointer streams using radial minimum-distance pre-filter plus
 * Ramer-Douglas-Peucker perpendicular tolerance while preserving endpoints.
 */
export function simplifyStrokePoints(
  points: readonly StrokePoint[],
  minDist = 1.25,
  rdpEpsilon = 0.45,
): StrokePoint[] {
  if (points.length <= 2) return [...points];
  const minDistSq = minDist * minDist;
  const radial: StrokePoint[] = [points[0]];
  let last = points[0];
  for (let i = 1; i < points.length - 1; i += 1) {
    const pt = points[i];
    const dx = pt[0] - last[0];
    const dy = pt[1] - last[1];
    if (dx * dx + dy * dy >= minDistSq) {
      radial.push(pt);
      last = pt;
    }
  }
  radial.push(points[points.length - 1]);
  if (radial.length <= 3 || rdpEpsilon <= 0) return radial;

  const epsSq = rdpEpsilon * rdpEpsilon;
  const keep = new Uint8Array(radial.length);
  keep[0] = 1;
  keep[radial.length - 1] = 1;
  const stack: Array<[number, number]> = [[0, radial.length - 1]];

  while (stack.length > 0) {
    const [start, end] = stack.pop()!;
    let maxDistSq = 0;
    let index = -1;
    const a = radial[start];
    const b = radial[end];
    for (let i = start + 1; i < end; i += 1) {
      const dSq = pointToSegmentDistSq(radial[i][0], radial[i][1], a[0], a[1], b[0], b[1]);
      if (dSq > maxDistSq) {
        maxDistSq = dSq;
        index = i;
      }
    }
    if (maxDistSq > epsSq && index !== -1) {
      keep[index] = 1;
      stack.push([start, index], [index, end]);
    }
  }

  const out: StrokePoint[] = [];
  for (let i = 0; i < radial.length; i += 1) {
    if (keep[i]) out.push(radial[i]);
  }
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
  let startRadius = radius;
  let startAngle = 0;
  let endRadius = radius;
  let endAngle = 0;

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
    const taperStart = i < 3 ? 0.62 + (i / 3) * 0.38 : 1;
    const taperEnd = i > lastIdx - 3 ? 0.62 + ((lastIdx - i) / 3) * 0.38 : 1;
    const pressureFactor = 1 - thinning + thinning * (0.4 + curr.p * 1.1);
    const r = Math.max(0.45, radius * pressureFactor * Math.min(taperStart, taperEnd));

    if (i === 0) {
      startRadius = r;
      startAngle = Math.atan2(ny, nx);
    }
    if (i === lastIdx) {
      endRadius = r;
      endAngle = Math.atan2(ny, nx);
    }

    left.push({ x: curr.x + nx * r, y: curr.y + ny * r });
    right.push({ x: curr.x - nx * r, y: curr.y - ny * r });
  }

  // Semicircular end cap around the last point
  const endPt = smooth[lastIdx];
  const endCap: Point2D[] = [];
  const capSteps = 5;
  for (let s = 1; s < capSteps; s += 1) {
    const a = endAngle - (s / capSteps) * Math.PI;
    endCap.push({ x: endPt.x + Math.cos(a) * endRadius, y: endPt.y + Math.sin(a) * endRadius });
  }

  // Semicircular start cap around the first point
  const startPt = smooth[0];
  const startCap: Point2D[] = [];
  for (let s = 1; s < capSteps; s += 1) {
    const a = startAngle + Math.PI - (s / capSteps) * Math.PI;
    startCap.push({ x: startPt.x + Math.cos(a) * startRadius, y: startPt.y + Math.sin(a) * startRadius });
  }

  right.reverse();
  return [...left, ...endCap, ...right, ...startCap];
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

/** Fast swept-segment hit test for the stroke-only eraser tool (honoring stroke rotation). */
export function hitTestStrokeSegment(
  stroke: StrokeElement,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  eraserRadius: number,
): boolean {
  let lax = ax;
  let lay = ay;
  let lbx = bx;
  let lby = by;
  if (stroke.rotation) {
    const cx = stroke.x + stroke.w / 2;
    const cy = stroke.y + stroke.h / 2;
    const cos = Math.cos(-stroke.rotation);
    const sin = Math.sin(-stroke.rotation);
    const dax = ax - cx;
    const day = ay - cy;
    const dbx = bx - cx;
    const dby = by - cy;
    lax = cx + dax * cos - day * sin;
    lay = cy + dax * sin + day * cos;
    lbx = cx + dbx * cos - dby * sin;
    lby = cy + dbx * sin + dby * cos;
  }

  const pad = eraserRadius + stroke.size * 0.6;
  const segMinX = Math.min(lax, lbx) - pad;
  const segMaxX = Math.max(lax, lbx) + pad;
  const segMinY = Math.min(lay, lby) - pad;
  const segMaxY = Math.max(lay, lby) + pad;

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
    return pointToSegmentDistSq(px, py, lax, lay, lbx, lby) <= pad * pad;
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
        lax,
        lay,
        lbx,
        lby,
        pad,
      )
    ) {
      return true;
    }
  }
  return false;
}
