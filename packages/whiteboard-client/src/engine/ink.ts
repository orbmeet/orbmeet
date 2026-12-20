import { WHITEBOARD_CONFIG } from "@orbmeet/whiteboard-core/config";
import type { StrokeElement, StrokePoint } from "@orbmeet/whiteboard-core/document";

/**
 * High-craft variable-width ink geometry & stroke-only eraser math.
 *
 * Produces smooth tapered polygon outlines with rounded end-caps from
 * `[x, y, pressure]` points, simulates natural velocity-based pressure for
 * mice / non-pressure touchscreens, and supports swept-segment hit testing.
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

const OUTLINE_MAX_SEG_LEN = 4;
const OUTLINE_MAX_SUBDIVS_PER_SEG = 32;
const OUTLINE_CAP_STEPS = 5;

interface StrokeSpine {
  xs: number[];
  ys: number[];
  ps: number[];
  cum: number[];
  ux: number[];
  uy: number[];
}

function buildDotOutline(cx: number, cy: number, radius: number, pressure: number): Point2D[] {
  const r = Math.max(0.45, radius * (0.65 + 0.55 * pressure));
  const dot: Point2D[] = [];
  for (let i = 0; i < 10; i += 1) {
    const a = (i / 10) * Math.PI * 2;
    dot.push({ x: cx + Math.cos(a) * r, y: cy + Math.sin(a) * r });
  }
  return dot;
}

/**
 * Evaluate the zero-phase distance-aware smoothed sample at `index`.
 * Endpoints stay pinned; dense interior samples (~1-6px spacing) receive light
 * micro-jitter smoothing that tapers to 0 above 8px so sparse corners and fast
 * flicks never lag, shrink, or blunt.
 */
function smoothedSample(
  points: readonly StrokePoint[],
  index: number,
  streamline: number,
): readonly [number, number, number] {
  const curr = points[index];
  if (index === 0 || index === points.length - 1 || streamline <= 0) {
    return curr;
  }
  const prev = points[index - 1];
  const next = points[index + 1];
  const dPrev = Math.sqrt((curr[0] - prev[0]) ** 2 + (curr[1] - prev[1]) ** 2);
  const dNext = Math.sqrt((next[0] - curr[0]) ** 2 + (next[1] - curr[1]) ** 2);
  const avgSeg = (dPrev + dNext) * 0.5;
  const densityWeight = Math.max(0, Math.min(1, 1 - (avgSeg - 2) / 6));
  const blend = streamline * densityWeight;
  return [
    curr[0] + ((prev[0] + next[0]) * 0.5 - curr[0]) * blend,
    curr[1] + ((prev[1] + next[1]) * 0.5 - curr[1]) * blend,
    curr[2] * 0.5 + (prev[2] + next[2]) * 0.25,
  ];
}

/**
 * Build the resampled stroke spine in a single pass, fusing smoothing,
 * sparse-segment subdivision, cumulative arc length, and unit segment tangents.
 */
function buildStrokeSpine(points: readonly StrokePoint[], streamline: number): StrokeSpine {
  const [x0, y0, p0] = smoothedSample(points, 0, streamline);
  const xs: number[] = [x0];
  const ys: number[] = [y0];
  const ps: number[] = [p0];
  const cum: number[] = [0];
  const ux: number[] = [];
  const uy: number[] = [];

  let ax = x0;
  let ay = y0;
  let ap = p0;
  let totalLen = 0;

  for (let i = 1; i < points.length; i += 1) {
    const [bx, by, bp] = smoothedSample(points, i, streamline);
    const dx = bx - ax;
    const dy = by - ay;
    const dist = Math.sqrt(dx * dx + dy * dy);
    if (dist < 1e-4) continue;

    const dirX = dx / dist;
    const dirY = dy / dist;
    const steps = dist > OUTLINE_MAX_SEG_LEN
      ? Math.min(OUTLINE_MAX_SUBDIVS_PER_SEG, Math.ceil(dist / OUTLINE_MAX_SEG_LEN))
      : 1;
    const stepLen = dist / steps;

    for (let s = 1; s <= steps; s += 1) {
      const t = s / steps;
      totalLen += stepLen;
      xs.push(ax + dx * t);
      ys.push(ay + dy * t);
      ps.push(ap + (bp - ap) * t);
      cum.push(totalLen);
      ux.push(dirX);
      uy.push(dirY);
    }

    ax = bx;
    ay = by;
    ap = bp;
  }

  return { xs, ys, ps, cum, ux, uy };
}

function writeArcCap(
  out: Point2D[],
  offset: number,
  cx: number,
  cy: number,
  radius: number,
  startAngle: number,
): void {
  for (let s = 1; s < OUTLINE_CAP_STEPS; s += 1) {
    const a = startAngle - (s / OUTLINE_CAP_STEPS) * Math.PI;
    out[offset + s - 1] = {
      x: cx + Math.cos(a) * radius,
      y: cy + Math.sin(a) * radius,
    };
  }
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

  if (points.length === 1) {
    const [cx, cy, p] = points[0];
    return buildDotOutline(cx, cy, radius, p);
  }

  const streamline = Math.max(0, Math.min(1, options.streamline ?? 0.45));
  const thinning = options.thinning ?? 0.45;

  const { xs, ys, ps, cum, ux, uy } = buildStrokeSpine(points, streamline);
  const count = xs.length;
  const lastIdx = count - 1;
  const totalLen = cum[lastIdx];
  if (lastIdx === 0 || totalLen < 0.01) {
    return buildDotOutline(xs[0], ys[0], radius, ps[0]);
  }

  const taperDist = Math.min(totalLen * 0.25, Math.max(4, radius * 2.5));
  const capPts = OUTLINE_CAP_STEPS - 1;
  const endCapOffset = count;
  const rightBaseOffset = count + capPts;
  const startCapOffset = 2 * count + capPts;
  const outline: Point2D[] = [];
  outline.length = 2 * count + 2 * capPts;

  let startRadius = radius;
  let startAngle = 0;
  let endRadius = radius;
  let endAngle = 0;

  for (let i = 0; i <= lastIdx; i += 1) {
    // Average adjacent unit segment tangents; fall back to incoming tangent on 180° hairpins.
    let tx: number;
    let ty: number;
    if (i === 0) {
      tx = ux[0];
      ty = uy[0];
    } else if (i === lastIdx) {
      tx = ux[lastIdx - 1];
      ty = uy[lastIdx - 1];
    } else {
      tx = ux[i - 1] + ux[i];
      ty = uy[i - 1] + uy[i];
      const len = Math.sqrt(tx * tx + ty * ty);
      if (len < 1e-3) {
        tx = ux[i - 1];
        ty = uy[i - 1];
      } else {
        tx /= len;
        ty /= len;
      }
    }

    const nx = -ty;
    const ny = tx;

    const taperStart = taperDist > 0 ? 0.72 + 0.28 * Math.min(1, cum[i] / taperDist) : 1;
    const taperEnd = taperDist > 0 ? 0.72 + 0.28 * Math.min(1, (totalLen - cum[i]) / taperDist) : 1;
    const pressureFactor = 1 - thinning + thinning * (0.4 + ps[i] * 1.1);
    const r = Math.max(0.45, radius * pressureFactor * Math.min(taperStart, taperEnd));

    if (i === 0) {
      startRadius = r;
      startAngle = Math.atan2(ny, nx);
    } else if (i === lastIdx) {
      endRadius = r;
      endAngle = Math.atan2(ny, nx);
    }

    const cx = xs[i];
    const cy = ys[i];
    outline[i] = { x: cx + nx * r, y: cy + ny * r };
    outline[rightBaseOffset + (lastIdx - i)] = { x: cx - nx * r, y: cy - ny * r };
  }

  writeArcCap(outline, endCapOffset, xs[lastIdx], ys[lastIdx], endRadius, endAngle);
  writeArcCap(outline, startCapOffset, xs[0], ys[0], startRadius, startAngle + Math.PI);

  return outline;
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
