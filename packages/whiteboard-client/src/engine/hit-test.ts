import {
  pageElements,
  type BoardDocument,
  type BoardElement,
  type ElementBinding,
  type PageId,
  type Rect,
  type ShapeElement,
} from "@orbmeet/whiteboard-core/document";
import type { AtomicBoardOp } from "@orbmeet/whiteboard-core/ops";
import { pointToSegmentDistSq } from "./ink.ts";

export type ResizeHandle = "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w";
export type LineHandle = "start" | "end" | "bend";

function rectsIntersect(a: Rect, b: Rect): boolean {
  return a.x <= b.x + b.w && a.x + a.w >= b.x && a.y <= b.y + b.h && a.y + a.h >= b.y;
}

/** Rotate point `(px, py)` around `(cx, cy)` by `angle` radians. */
function rotatePoint(
  px: number,
  py: number,
  cx: number,
  cy: number,
  angle: number,
): { x: number; y: number } {
  if (!angle) return { x: px, y: py };
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const dx = px - cx;
  const dy = py - cy;
  return {
    x: cx + dx * cos - dy * sin,
    y: cy + dx * sin + dy * cos,
  };
}

/** Resolve an arrow/line's effective endpoints in page space, honoring live `startBinding` / `endBinding`. */
export function resolveLinePagePoints(
  doc: BoardDocument,
  el: ShapeElement,
  overrides?: ReadonlyMap<string, BoardElement>,
): {
  points: Array<[number, number]>;
  bendControl: [number, number] | null;
} {
  const rawPts = el.points ?? [[0, 0], [el.w, el.h]];
  const pts: Array<[number, number]> = rawPts.map(([px, py]) => [el.x + px, el.y + py]);

  const resolveBinding = (binding: ElementBinding | null | undefined): [number, number] | null => {
    if (!binding) return null;
    const target = overrides?.get(binding.elementId) ?? doc.elements[binding.elementId];
    if (!target || target.pageId !== el.pageId) return null;
    const tx = target.x + target.w * binding.anchorX;
    const ty = target.y + target.h * binding.anchorY;
    if (target.rotation) {
      const r = rotatePoint(tx, ty, target.x + target.w / 2, target.y + target.h / 2, target.rotation);
      return [r.x, r.y];
    }
    return [tx, ty];
  };

  if (pts.length >= 2) {
    const startBound = resolveBinding(el.startBinding);
    if (startBound) pts[0] = startBound;
    const endBound = resolveBinding(el.endBinding);
    if (endBound) pts[pts.length - 1] = endBound;
  }

  let bendControl: [number, number] | null = null;
  if (pts.length === 2 && el.bend && Math.abs(el.bend) > 0.5) {
    const [ax, ay] = pts[0];
    const [bx, by] = pts[1];
    const mx = (ax + bx) / 2;
    const my = (ay + by) / 2;
    const dx = bx - ax;
    const dy = by - ay;
    const len = Math.hypot(dx, dy) || 1;
    const nx = -dy / len;
    const ny = dx / len;
    bendControl = [mx + nx * el.bend, my + ny * el.bend];
  }

  return { points: pts, bendControl };
}

/**
 * Materialize a line/arrow element's live resolved geometry (honoring active
 * bindings) into normalized `(x, y, w, h, points)` in page coordinates so
 * persisted coordinates never lag behind moved targets.
 */
export function materializeLineGeometry(
  doc: BoardDocument,
  el: ShapeElement,
  overrides?: ReadonlyMap<string, BoardElement>,
): { x: number; y: number; w: number; h: number; points: Array<[number, number]> } {
  const { points } = resolveLinePagePoints(doc, el, overrides);
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [px, py] of points) {
    if (px < minX) minX = px;
    if (py < minY) minY = py;
    if (px > maxX) maxX = px;
    if (py > maxY) maxY = py;
  }
  const x = Number.isFinite(minX) ? minX : el.x;
  const y = Number.isFinite(minY) ? minY : el.y;
  const w = Number.isFinite(maxX) ? Math.max(0, maxX - x) : el.w;
  const h = Number.isFinite(maxY) ? Math.max(0, maxY - y) : el.h;
  return {
    x,
    y,
    w,
    h,
    points: points.map(([px, py]) => [px - x, py - y]),
  };
}

/**
 * Build `element.patch` ops keeping every surviving line/arrow bound to any
 * element in `affectedIds` synchronized with its live on-screen geometry.
 * When `detachIds` is provided, bindings pointing to those IDs are cleared.
 */
export function buildAttachedLineSyncPatches(
  doc: BoardDocument,
  affectedIds: ReadonlySet<string>,
  options: {
    overrides?: ReadonlyMap<string, BoardElement>;
    detachIds?: ReadonlySet<string>;
    skipIds?: ReadonlySet<string>;
  } = {},
): AtomicBoardOp[] {
  if (affectedIds.size === 0) return [];
  const ops: AtomicBoardOp[] = [];
  for (const el of Object.values(doc.elements)) {
    if (el.type !== "shape" || (el.kind !== "line" && el.kind !== "arrow")) continue;
    if (options.skipIds?.has(el.id)) continue;
    const startHit = Boolean(el.startBinding && affectedIds.has(el.startBinding.elementId));
    const endHit = Boolean(el.endBinding && affectedIds.has(el.endBinding.elementId));
    if (!startHit && !endHit) continue;
    const geom = materializeLineGeometry(doc, el, options.overrides);
    const patch: Record<string, unknown> = {
      x: geom.x,
      y: geom.y,
      w: geom.w,
      h: geom.h,
      points: geom.points,
    };
    if (el.startBinding && options.detachIds?.has(el.startBinding.elementId)) {
      patch.startBinding = null;
    }
    if (el.endBinding && options.detachIds?.has(el.endBinding.elementId)) {
      patch.endBinding = null;
    }
    ops.push({ op: "element.patch", elementId: el.id, patch });
  }
  return ops;
}

/**
 * Compute moved copies of `elements` shifted by `(dx, dy)`, automatically
 * detaching arrow/line endpoints whose binding target is not also being moved.
 */
export function computeMovedElements(
  doc: BoardDocument,
  elements: readonly BoardElement[],
  dx: number,
  dy: number,
): BoardElement[] {
  const movedIds = new Set(elements.map((el) => el.id));
  const out: BoardElement[] = [];
  for (const orig of elements) {
    if (
      orig.type === "shape"
      && (orig.kind === "line" || orig.kind === "arrow")
      && (orig.startBinding || orig.endBinding)
    ) {
      const detachStart = Boolean(orig.startBinding && !movedIds.has(orig.startBinding.elementId));
      const detachEnd = Boolean(orig.endBinding && !movedIds.has(orig.endBinding.elementId));
      if (detachStart || detachEnd) {
        const { points } = resolveLinePagePoints(doc, orig);
        const nextPts: Array<[number, number]> = points.map(([px, py]) => [px + dx, py + dy]);
        let minX = Number.POSITIVE_INFINITY;
        let minY = Number.POSITIVE_INFINITY;
        let maxX = Number.NEGATIVE_INFINITY;
        let maxY = Number.NEGATIVE_INFINITY;
        for (const [px, py] of nextPts) {
          if (px < minX) minX = px;
          if (py < minY) minY = py;
          if (px > maxX) maxX = px;
          if (py > maxY) maxY = py;
        }
        out.push({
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
    out.push({ ...orig, x: orig.x + dx, y: orig.y + dy });
  }
  return out;
}

/**
 * Build canonical `element.patch` ops to move `elements` by `(dx, dy)` — used
 * by BOTH pointer drags and keyboard nudging so bound arrows detach cleanly
 * when moved without their targets and surviving bound arrows stay synced.
 */
export function buildMoveOps(
  doc: BoardDocument,
  elements: readonly BoardElement[],
  dx: number,
  dy: number,
): AtomicBoardOp[] {
  if (elements.length === 0) return [];
  const origById = new Map(elements.map((el) => [el.id, el]));
  const moved = computeMovedElements(doc, elements, dx, dy);
  const overrides = new Map<string, BoardElement>();
  const movedIds = new Set<string>();
  const ops: AtomicBoardOp[] = [];
  for (const el of moved) {
    const orig = origById.get(el.id);
    if (!orig) continue;
    movedIds.add(el.id);
    overrides.set(el.id, el);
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
      overrides,
      skipIds: movedIds,
    }),
  );
  return ops;
}

/** Evaluate midpoint on a straight or quadratic-bent line/arrow. */
export function lineVisualMidpoint(
  points: readonly [number, number][],
  bendControl: [number, number] | null,
): [number, number] {
  const first = points[0];
  const last = points[points.length - 1];
  if (!first || !last) return [0, 0];
  if (bendControl) {
    // Quadratic Bezier at t = 0.5: 0.25*P0 + 0.5*C + 0.25*P1
    return [
      0.25 * first[0] + 0.5 * bendControl[0] + 0.25 * last[0],
      0.25 * first[1] + 0.5 * bendControl[1] + 0.25 * last[1],
    ];
  }
  return [(first[0] + last[0]) / 2, (first[1] + last[1]) / 2];
}

function hitTestElement(
  doc: BoardDocument,
  el: BoardElement,
  x: number,
  y: number,
  tolerance = 8,
): boolean {
  if (el.locked) return false;

  if (el.type === "shape" && (el.kind === "line" || el.kind === "arrow")) {
    const { points, bendControl } = resolveLinePagePoints(doc, el);
    const pad = Math.max(tolerance, el.strokeWidth + 5);
    const padSq = pad * pad;
    if (bendControl && points.length === 2) {
      // Sample quadratic curve into 12 segments
      const [p0, p1] = points;
      let prevX = p0[0];
      let prevY = p0[1];
      for (let s = 1; s <= 12; s += 1) {
        const t = s / 12;
        const u = 1 - t;
        const cx = u * u * p0[0] + 2 * u * t * bendControl[0] + t * t * p1[0];
        const cy = u * u * p0[1] + 2 * u * t * bendControl[1] + t * t * p1[1];
        if (pointToSegmentDistSq(x, y, prevX, prevY, cx, cy) <= padSq) return true;
        prevX = cx;
        prevY = cy;
      }
      return false;
    }
    for (let i = 1; i < points.length; i += 1) {
      const p0 = points[i - 1];
      const p1 = points[i];
      if (pointToSegmentDistSq(x, y, p0[0], p0[1], p1[0], p1[1]) <= padSq) {
        return true;
      }
    }
    return false;
  }

  // Un-rotate test point into element's axis-aligned local frame
  const local = el.rotation
    ? rotatePoint(x, y, el.x + el.w / 2, el.y + el.h / 2, -el.rotation)
    : { x, y };

  if (el.type === "stroke") {
    const pad = Math.max(tolerance, el.size * 0.6);
    if (
      local.x < el.x - pad
      || local.x > el.x + el.w + pad
      || local.y < el.y - pad
      || local.y > el.y + el.h + pad
    ) {
      return false;
    }
    const pts = el.points;
    if (pts.length === 1) {
      return Math.hypot(local.x - (el.x + pts[0][0]), local.y - (el.y + pts[0][1])) <= pad;
    }
    const padSq = pad * pad;
    for (let i = 1; i < pts.length; i += 1) {
      const p0 = pts[i - 1];
      const p1 = pts[i];
      if (pointToSegmentDistSq(local.x, local.y, el.x + p0[0], el.y + p0[1], el.x + p1[0], el.y + p1[1]) <= padSq) {
        return true;
      }
    }
    return false;
  }

  return (
    local.x >= el.x - 4
    && local.x <= el.x + el.w + 4
    && local.y >= el.y - 4
    && local.y <= el.y + el.h + 4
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
    if (hitTestElement(doc, el, x, y, tolerance)) return el;
  }
  return null;
}

function elementVisualBounds(el: BoardElement, doc?: BoardDocument): Rect {
  if (doc && el.type === "shape" && (el.kind === "line" || el.kind === "arrow")) {
    const { points, bendControl } = resolveLinePagePoints(doc, el);
    let minX = Number.POSITIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    for (const [px, py] of points) {
      minX = Math.min(minX, px);
      minY = Math.min(minY, py);
      maxX = Math.max(maxX, px);
      maxY = Math.max(maxY, py);
    }
    if (bendControl && points.length === 2) {
      const [p0x, p0y] = points[0];
      const [p1x, p1y] = bendControl;
      const [p2x, p2y] = points[1];
      const denomX = p0x - 2 * p1x + p2x;
      if (Math.abs(denomX) > 1e-9) {
        const tx = (p0x - p1x) / denomX;
        if (tx > 0 && tx < 1) {
          const mt = 1 - tx;
          const xExt = mt * mt * p0x + 2 * mt * tx * p1x + tx * tx * p2x;
          minX = Math.min(minX, xExt);
          maxX = Math.max(maxX, xExt);
        }
      }
      const denomY = p0y - 2 * p1y + p2y;
      if (Math.abs(denomY) > 1e-9) {
        const ty = (p0y - p1y) / denomY;
        if (ty > 0 && ty < 1) {
          const mt = 1 - ty;
          const yExt = mt * mt * p0y + 2 * mt * ty * p1y + ty * ty * p2y;
          minY = Math.min(minY, yExt);
          maxY = Math.max(maxY, yExt);
        }
      }
    }
    if (Number.isFinite(minX)) {
      return { x: minX, y: minY, w: Math.max(1, maxX - minX), h: Math.max(1, maxY - minY) };
    }
  }
  if (el.rotation) {
    const cx = el.x + el.w / 2;
    const cy = el.y + el.h / 2;
    const corners = [
      rotatePoint(el.x, el.y, cx, cy, el.rotation),
      rotatePoint(el.x + el.w, el.y, cx, cy, el.rotation),
      rotatePoint(el.x + el.w, el.y + el.h, cx, cy, el.rotation),
      rotatePoint(el.x, el.y + el.h, cx, cy, el.rotation),
    ];
    let minX = Number.POSITIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    for (const c of corners) {
      minX = Math.min(minX, c.x);
      minY = Math.min(minY, c.y);
      maxX = Math.max(maxX, c.x);
      maxY = Math.max(maxY, c.y);
    }
    return { x: minX, y: minY, w: Math.max(1, maxX - minX), h: Math.max(1, maxY - minY) };
  }
  return { x: el.x, y: el.y, w: el.w, h: el.h };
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
    if (rectsIntersect(rect, elementVisualBounds(el, doc))) {
      hits.push(el);
    }
  }
  return hits;
}

/** Compute tight axis-aligned bounding box of a set of elements. */
export function selectionBounds(elements: readonly BoardElement[], doc?: BoardDocument): Rect | null {
  if (elements.length === 0) return null;
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const el of elements) {
    const b = elementVisualBounds(el, doc);
    minX = Math.min(minX, b.x);
    minY = Math.min(minY, b.y);
    maxX = Math.max(maxX, b.x + b.w);
    maxY = Math.max(maxY, b.y + b.h);
  }
  return { x: minX, y: minY, w: Math.max(1, maxX - minX), h: Math.max(1, maxY - minY) };
}

/** Hit-test the 8 resize handles around `bounds` in page coordinates (radius scaled by `1 / zoom`). */
export function hitTestResizeHandle(
  bounds: Rect,
  x: number,
  y: number,
  zoom: number,
  rotation = 0,
  coarse = false,
): ResizeHandle | null {
  const test = rotation
    ? rotatePoint(x, y, bounds.x + bounds.w / 2, bounds.y + bounds.h / 2, -rotation)
    : { x, y };
  const hitRadius = (coarse ? 20 : 10) / Math.max(0.25, zoom);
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
    if (Math.abs(test.x - h.hx) <= hitRadius && Math.abs(test.y - h.hy) <= hitRadius) {
      return h.handle;
    }
  }
  return null;
}

/** Rotation handle center sits `26 / zoom` above top-center of `bounds` (in element's rotated frame). */
export function rotateHandlePosition(bounds: Rect, zoom: number, rotation = 0): { x: number; y: number } {
  const offset = 26 / Math.max(0.25, zoom);
  const ux = bounds.x + bounds.w / 2;
  const uy = bounds.y - offset;
  return rotation
    ? rotatePoint(ux, uy, bounds.x + bounds.w / 2, bounds.y + bounds.h / 2, rotation)
    : { x: ux, y: uy };
}

export function hitTestRotateHandle(
  bounds: Rect,
  x: number,
  y: number,
  zoom: number,
  rotation = 0,
  coarse = false,
): boolean {
  const pos = rotateHandlePosition(bounds, zoom, rotation);
  const hitRadius = (coarse ? 20 : 11) / Math.max(0.25, zoom);
  return Math.hypot(x - pos.x, y - pos.y) <= hitRadius;
}

/** Hit-test start, end, or midpoint bend handle on a selected `line` or `arrow`. */
export function hitTestLineHandle(
  doc: BoardDocument,
  el: ShapeElement,
  x: number,
  y: number,
  zoom: number,
  coarse = false,
): LineHandle | null {
  if (el.kind !== "line" && el.kind !== "arrow") return null;
  const { points, bendControl } = resolveLinePagePoints(doc, el);
  if (points.length < 2) return null;
  const hitRadius = (coarse ? 22 : 12) / Math.max(0.25, zoom);
  const start = points[0];
  const end = points[points.length - 1];
  if (Math.hypot(x - start[0], y - start[1]) <= hitRadius) return "start";
  if (Math.hypot(x - end[0], y - end[1]) <= hitRadius) return "end";
  if (points.length === 2) {
    const mid = lineVisualMidpoint(points, bendControl);
    if (Math.hypot(x - mid[0], y - mid[1]) <= hitRadius) return "bend";
  }
  return null;
}

/** Find a snap-bindable shape/text/table/image target near `(x, y)` for arrow endpoints. */
export function findBindingTarget(
  doc: BoardDocument,
  pageId: PageId,
  excludeId: string,
  x: number,
  y: number,
  snapMargin = 14,
): { binding: ElementBinding; target: BoardElement; point: [number, number] } | null {
  const ordered = pageElements(doc, pageId);
  for (let i = ordered.length - 1; i >= 0; i -= 1) {
    const el = ordered[i];
    if (el.id === excludeId || el.locked || el.type === "stroke") continue;
    if (el.type === "shape" && (el.kind === "line" || el.kind === "arrow")) continue;
    if (el.type === "image" && el.isPageBackground) continue;

    const local = el.rotation
      ? rotatePoint(x, y, el.x + el.w / 2, el.y + el.h / 2, -el.rotation)
      : { x, y };
    if (
      local.x >= el.x - snapMargin
      && local.x <= el.x + el.w + snapMargin
      && local.y >= el.y - snapMargin
      && local.y <= el.y + el.h + snapMargin
    ) {
      // Snap to nearest edge midpoint or perimeter point
      const candidates: Array<[number, number]> = [
        [0.5, 0],
        [1, 0.5],
        [0.5, 1],
        [0, 0.5],
      ];
      let bestAnchor: [number, number] = [0.5, 0.5];
      let bestDist = Number.POSITIVE_INFINITY;
      for (const [ax, ay] of candidates) {
        const px = el.x + el.w * ax;
        const py = el.y + el.h * ay;
        const d = Math.hypot(local.x - px, local.y - py);
        if (d < bestDist) {
          bestDist = d;
          bestAnchor = [ax, ay];
        }
      }
      const rawPt = { x: el.x + el.w * bestAnchor[0], y: el.y + el.h * bestAnchor[1] };
      const finalPt = el.rotation
        ? rotatePoint(rawPt.x, rawPt.y, el.x + el.w / 2, el.y + el.h / 2, el.rotation)
        : rawPt;
      return {
        binding: { elementId: el.id, anchorX: bestAnchor[0], anchorY: bestAnchor[1] },
        target: el,
        point: [finalPt.x, finalPt.y],
      };
    }
  }
  return null;
}
