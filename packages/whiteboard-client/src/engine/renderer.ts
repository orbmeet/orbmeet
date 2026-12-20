import {
  elementPlainText,
  pageElements,
  type BoardDocument,
  type BoardElement,
  type ElementId,
  type PageRecord,
  type Rect,
  type ShapeElement,
  type StrokeElement,
  type StrokePoint,
} from "@orbmeet/whiteboard-core/document";
import { isDarkPageBackground, type PageBackground } from "@orbmeet/whiteboard-core/page-background";
import {
  lineVisualMidpoint,
  resolveLinePagePoints,
  rotateHandlePosition,
  selectionBounds,
} from "./hit-test.ts";
import { buildStrokeOutline } from "./ink.ts";

export interface LiveStroke {
  strokeId: string;
  pageId: string;
  tool: "pen" | "highlighter";
  color: string;
  size: number;
  opacity: number;
  points: StrokePoint[];
}

export interface LiveLaser {
  sessionId: string;
  pageId: string;
  color: string;
  points: [number, number][];
}

export interface RemoteCursor {
  sessionId: string;
  userId: string;
  userName: string;
  pageId: string;
  x: number;
  y: number;
  color: string;
}

export interface EraserCursor {
  pageId: string;
  x: number;
  y: number;
  radius: number;
}

export interface RenderStaticPageOptions {
  doc: BoardDocument;
  page: PageRecord;
  resolveImage: (src: string) => HTMLImageElement | null;
  /** Elements currently being dragged/resized/rotated on the active layer. */
  hiddenIds?: ReadonlySet<ElementId>;
  /** Preview overrides so bound arrows update smoothly when target boxes move. */
  previewOverrides?: ReadonlyMap<ElementId, BoardElement>;
  /** Element currently being label-edited in DOM overlay so canvas doesn't double-paint its label. */
  editingElementId?: ElementId | null;
}

export interface RenderActivePageOptions {
  doc: BoardDocument;
  page: PageRecord;
  resolveImage: (src: string) => HTMLImageElement | null;
  previewElements: readonly BoardElement[];
  previewOverrides?: ReadonlyMap<ElementId, BoardElement>;
  liveStrokes: readonly LiveStroke[];
  liveLasers: readonly LiveLaser[];
  remoteCursors: readonly RemoteCursor[];
  eraserCursor?: EraserCursor | null;
  bindingHighlight?: BoardElement | null;
  selectedIds: ReadonlySet<string>;
  editingElementId?: ElementId | null;
  marqueeRect?: Rect | null;
  snipRect?: Rect | null;
  zoom: number;
  isReadonly: boolean;
  /** Whether selection bounding box & handles should be painted (true only in select tool). */
  showSelection?: boolean;
  /** Whether to clear the canvas before painting (false when composited onto a static layer). */
  clear?: boolean;
}

interface RenderPageOptions {
  doc: BoardDocument;
  page: PageRecord;
  resolveImage: (src: string) => HTMLImageElement | null;
  liveStrokes: readonly LiveStroke[];
  liveLasers: readonly LiveLaser[];
  remoteCursors: readonly RemoteCursor[];
  selectedIds: ReadonlySet<string>;
  marqueeRect?: Rect | null;
  snipRect?: Rect | null;
  zoom: number;
  isReadonly: boolean;
}

/** Paint page paper background (plain / dots / lines / grid, light & dark). */
function drawPageBackground(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  background: PageBackground,
): void {
  const dark = isDarkPageBackground(background);
  ctx.fillStyle = dark ? "#141417" : "#ffffff";
  ctx.fillRect(0, 0, width, height);

  if (background === "white" || background === "dark") return;

  const patternColor = dark ? "rgba(255, 255, 255, 0.14)" : "rgba(15, 23, 42, 0.12)";
  ctx.fillStyle = patternColor;
  ctx.strokeStyle = patternColor;
  ctx.lineWidth = 1;

  const step = 32;
  if (background.endsWith("dots")) {
    ctx.beginPath();
    for (let y = step; y < height; y += step) {
      for (let x = step; x < width; x += step) {
        ctx.moveTo(x + 1.35, y);
        ctx.arc(x, y, 1.35, 0, Math.PI * 2);
      }
    }
    ctx.fill();
    return;
  }

  ctx.beginPath();
  if (background.endsWith("lines") || background.endsWith("grid")) {
    for (let y = step; y < height; y += step) {
      ctx.moveTo(0, y + 0.5);
      ctx.lineTo(width, y + 0.5);
    }
  }
  if (background.endsWith("grid")) {
    for (let x = step; x < width; x += step) {
      ctx.moveTo(x + 0.5, 0);
      ctx.lineTo(x + 0.5, height);
    }
  }
  ctx.stroke();
}

const strokePathCache = new WeakMap<readonly StrokePoint[], { size: number; path: Path2D }>();

function traceClosedSpline(
  target: Pick<CanvasPath, "moveTo" | "quadraticCurveTo" | "closePath">,
  outline: readonly { x: number; y: number }[],
): void {
  const last = outline[outline.length - 1];
  target.moveTo((last.x + outline[0].x) / 2, (last.y + outline[0].y) / 2);
  for (let i = 0; i < outline.length; i += 1) {
    const curr = outline[i];
    const next = outline[(i + 1) % outline.length];
    target.quadraticCurveTo(curr.x, curr.y, (curr.x + next.x) / 2, (curr.y + next.y) / 2);
  }
  target.closePath();
}

function buildPath2DFromOutline(outline: readonly { x: number; y: number }[]): Path2D | null {
  if (typeof Path2D === "undefined" || outline.length < 3) return null;
  const path = new Path2D();
  traceClosedSpline(path, outline);
  return path;
}

function drawStrokePoints(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  points: readonly StrokePoint[],
  tool: "pen" | "highlighter",
  color: string,
  size: number,
  opacity: number,
  rotation = 0,
  w = 0,
  h = 0,
  options: {
    strokeElement?: StrokeElement;
    darkBackground?: boolean;
    overlayLayer?: boolean;
  } = {},
): void {
  if (points.length === 0) return;
  ctx.save();
  if (rotation) {
    const cx = x + w / 2;
    const cy = y + h / 2;
    ctx.translate(cx, cy);
    ctx.rotate(rotation);
    ctx.translate(-cx, -cy);
  }
  ctx.translate(x, y);

  if (tool === "highlighter") {
    // On the static paper canvas, multiply-blending on light paper keeps black
    // math text and uploaded screenshots razor-sharp underneath the highlight.
    if (!options.overlayLayer) {
      ctx.globalCompositeOperation = options.darkBackground ? "screen" : "multiply";
      ctx.globalAlpha = options.darkBackground ? Math.min(opacity, 0.34) : Math.min(opacity + 0.08, 0.44);
    } else {
      ctx.globalAlpha = Math.min(opacity, 0.36);
    }
    ctx.strokeStyle = color;
    ctx.lineWidth = size * 3.2;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.beginPath();
    ctx.moveTo(points[0][0], points[0][1]);
    for (let i = 1; i < points.length; i += 1) {
      const prev = points[i - 1];
      const curr = points[i];
      ctx.quadraticCurveTo(prev[0], prev[1], (prev[0] + curr[0]) / 2, (prev[1] + curr[1]) / 2);
    }
    const last = points[points.length - 1];
    ctx.lineTo(last[0], last[1]);
    ctx.stroke();
    ctx.restore();
    return;
  }

  ctx.globalAlpha = opacity;
  ctx.fillStyle = color;

  const cachedPoints = options.strokeElement?.points;
  if (cachedPoints && typeof Path2D !== "undefined") {
    let entry = strokePathCache.get(cachedPoints);
    if (!entry || entry.size !== size) {
      const built = buildPath2DFromOutline(buildStrokeOutline(points, size));
      if (built) {
        entry = { size, path: built };
        strokePathCache.set(cachedPoints, entry);
      }
    }
    if (entry && entry.size === size) {
      ctx.fill(entry.path);
      ctx.restore();
      return;
    }
  }

  const outline = buildStrokeOutline(points, size);
  if (outline.length >= 3) {
    ctx.beginPath();
    traceClosedSpline(ctx, outline);
    ctx.fill();
  }
  ctx.restore();
}

function wrapTextLines(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
  const paragraphs = text.split("\n");
  const lines: string[] = [];
  for (const para of paragraphs) {
    if (!para) {
      lines.push("");
      continue;
    }
    const words = para.split(/\s+/);
    let current = "";
    for (const word of words) {
      const candidate = current ? `${current} ${word}` : word;
      if (ctx.measureText(candidate).width <= maxWidth || !current) {
        current = candidate;
      } else {
        lines.push(current);
        current = word;
      }
    }
    if (current) lines.push(current);
  }
  return lines;
}

function drawShapeLabel(ctx: CanvasRenderingContext2D, el: ShapeElement, text: string): void {
  const fontSize = el.fontSize ?? (el.kind === "sticky" ? 16 : 15);
  const padX = el.kind === "sticky" ? 14 : 10;
  const padY = el.kind === "sticky" ? 12 : 8;
  const maxW = Math.max(24, el.w - padX * 2);
  const lineH = fontSize * 1.35;

  ctx.save();
  ctx.font = `500 ${fontSize}px system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
  ctx.fillStyle = el.kind === "sticky" ? "#1f2937" : el.strokeColor;
  ctx.textBaseline = "middle";
  ctx.textAlign = el.kind === "sticky" ? "left" : "center";

  const lines = wrapTextLines(ctx, text, maxW);
  const totalH = lines.length * lineH;
  const startY = el.kind === "sticky"
    ? el.y + padY + lineH / 2
    : el.y + el.h / 2 - totalH / 2 + lineH / 2;
  const drawX = el.kind === "sticky" ? el.x + padX : el.x + el.w / 2;

  ctx.beginPath();
  ctx.rect(el.x + 2, el.y + 2, Math.max(0, el.w - 4), Math.max(0, el.h - 4));
  ctx.clip();

  for (let i = 0; i < lines.length; i += 1) {
    ctx.fillText(lines[i], drawX, startY + i * lineH);
  }
  ctx.restore();
}

function drawShape(
  ctx: CanvasRenderingContext2D,
  doc: BoardDocument,
  el: ShapeElement,
  previewOverrides?: ReadonlyMap<ElementId, BoardElement>,
  hideLabel = false,
): void {
  ctx.save();
  ctx.globalAlpha = el.opacity;
  ctx.strokeStyle = el.strokeColor;
  ctx.lineWidth = el.strokeWidth;
  ctx.lineJoin = "round";
  ctx.lineCap = "round";

  if (el.dash === "dashed") ctx.setLineDash([10, 6]);
  else if (el.dash === "dotted") ctx.setLineDash([2, 6]);

  const hasFill = el.fillColor !== "" && el.fillColor !== "transparent";
  if (hasFill) ctx.fillStyle = el.fillColor;

  const { x, y, w, h } = el;
  if (el.kind === "line" || el.kind === "arrow") {
    const { points, bendControl } = resolveLinePagePoints(doc, el, previewOverrides);
    if (points.length >= 2) {
      ctx.beginPath();
      ctx.moveTo(points[0][0], points[0][1]);
      if (bendControl && points.length === 2) {
        ctx.quadraticCurveTo(bendControl[0], bendControl[1], points[1][0], points[1][1]);
      } else {
        for (let i = 1; i < points.length; i += 1) {
          ctx.lineTo(points[i][0], points[i][1]);
        }
      }
      ctx.stroke();

      if (el.kind === "arrow") {
        const tip = points[points.length - 1];
        const prev = bendControl && points.length === 2 ? bendControl : points[points.length - 2];
        const angle = Math.atan2(tip[1] - prev[1], tip[0] - prev[0]);
        const headLen = Math.max(12, el.strokeWidth * 4.2);
        ctx.setLineDash([]);
        ctx.beginPath();
        ctx.moveTo(tip[0], tip[1]);
        ctx.lineTo(tip[0] - headLen * Math.cos(angle - Math.PI / 6), tip[1] - headLen * Math.sin(angle - Math.PI / 6));
        ctx.moveTo(tip[0], tip[1]);
        ctx.lineTo(tip[0] - headLen * Math.cos(angle + Math.PI / 6), tip[1] - headLen * Math.sin(angle + Math.PI / 6));
        ctx.stroke();
      }
    }
    ctx.restore();
    return;
  }

  if (el.rotation) {
    const cx = x + w / 2;
    const cy = y + h / 2;
    ctx.translate(cx, cy);
    ctx.rotate(el.rotation);
    ctx.translate(-cx, -cy);
  }

  if (el.kind === "rect" || el.kind === "sticky") {
    const r = el.kind === "sticky" ? 6 : 8;
    if (el.kind === "sticky") {
      ctx.shadowColor = "rgba(15, 23, 42, 0.14)";
      ctx.shadowBlur = 12;
      ctx.shadowOffsetY = 4;
    }
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, r);
    if (hasFill) ctx.fill();
    ctx.shadowColor = "transparent";
    if (el.strokeWidth > 0) ctx.stroke();
  } else if (el.kind === "ellipse") {
    ctx.beginPath();
    ctx.ellipse(x + w / 2, y + h / 2, Math.max(1, w / 2), Math.max(1, h / 2), 0, 0, Math.PI * 2);
    if (hasFill) ctx.fill();
    if (el.strokeWidth > 0) ctx.stroke();
  } else if (el.kind === "diamond") {
    ctx.beginPath();
    ctx.moveTo(x + w / 2, y);
    ctx.lineTo(x + w, y + h / 2);
    ctx.lineTo(x + w / 2, y + h);
    ctx.lineTo(x, y + h / 2);
    ctx.closePath();
    if (hasFill) ctx.fill();
    if (el.strokeWidth > 0) ctx.stroke();
  } else if (el.kind === "triangle") {
    ctx.beginPath();
    ctx.moveTo(x + w / 2, y);
    ctx.lineTo(x + w, y + h);
    ctx.lineTo(x, y + h);
    ctx.closePath();
    if (hasFill) ctx.fill();
    if (el.strokeWidth > 0) ctx.stroke();
  }

  if (!hideLabel && el.label) {
    const labelText = elementPlainText(el);
    if (labelText.trim()) {
      ctx.setLineDash([]);
      drawShapeLabel(ctx, el, labelText);
    }
  }

  ctx.restore();
}

export function drawCanvasElement(
  ctx: CanvasRenderingContext2D,
  doc: BoardDocument,
  el: BoardElement,
  resolveImage: (src: string) => HTMLImageElement | null,
  previewOverrides?: ReadonlyMap<ElementId, BoardElement>,
  editingElementId?: ElementId | null,
  options: { darkBackground?: boolean; overlayLayer?: boolean } = {},
): void {
  if (el.type === "image") {
    const asset = doc.assets[el.assetId];
    if (!asset) return;
    const img = resolveImage(asset.src);
    if (img && img.complete && img.naturalWidth > 0) {
      ctx.save();
      ctx.globalAlpha = el.opacity;
      if (el.rotation) {
        const cx = el.x + el.w / 2;
        const cy = el.y + el.h / 2;
        ctx.translate(cx, cy);
        ctx.rotate(el.rotation);
        ctx.translate(-cx, -cy);
      }
      ctx.drawImage(img, el.x, el.y, el.w, el.h);
      ctx.restore();
    }
  } else if (el.type === "stroke") {
    const s: StrokeElement = el;
    drawStrokePoints(ctx, s.x, s.y, s.points, s.tool, s.color, s.size, s.opacity, s.rotation, s.w, s.h, {
      strokeElement: s,
      darkBackground: options.darkBackground,
      overlayLayer: options.overlayLayer,
    });
  } else if (el.type === "shape") {
    drawShape(ctx, doc, el, previewOverrides, editingElementId === el.id);
  }
}

function drawGlowLaser(ctx: CanvasRenderingContext2D, laser: LiveLaser): void {
  if (laser.points.length < 2) return;
  ctx.save();
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  const passes = [
    { width: 16, alpha: 0.08, color: laser.color },
    { width: 10, alpha: 0.16, color: laser.color },
    { width: 5, alpha: 0.45, color: laser.color },
    { width: 2.2, alpha: 0.95, color: "#ffffff" },
  ];
  for (const pass of passes) {
    ctx.strokeStyle = pass.color;
    ctx.lineWidth = pass.width;
    ctx.globalAlpha = pass.alpha;
    ctx.beginPath();
    ctx.moveTo(laser.points[0][0], laser.points[0][1]);
    for (let i = 1; i < laser.points.length; i += 1) {
      ctx.lineTo(laser.points[i][0], laser.points[i][1]);
    }
    ctx.stroke();
  }
  ctx.restore();
}

function drawSelectionOverlay(
  ctx: CanvasRenderingContext2D,
  doc: BoardDocument,
  selected: readonly BoardElement[],
  previewOverrides: ReadonlyMap<ElementId, BoardElement> | undefined,
  zoom: number,
  isReadonly: boolean,
): void {
  const inv = 1 / Math.max(0.25, zoom);

  // Special endpoint + bend handles for single selected line / arrow
  if (selected.length === 1 && selected[0].type === "shape" && (selected[0].kind === "line" || selected[0].kind === "arrow")) {
    const lineEl = selected[0];
    const { points, bendControl } = resolveLinePagePoints(doc, lineEl, previewOverrides);
    if (points.length >= 2 && !isReadonly) {
      ctx.save();
      const r = 5 * inv;
      const start = points[0];
      const end = points[points.length - 1];
      ctx.strokeStyle = "#2563eb";
      ctx.fillStyle = "#ffffff";
      ctx.lineWidth = 1.75 * inv;

      for (const pt of [start, end]) {
        ctx.beginPath();
        ctx.arc(pt[0], pt[1], r, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
      if (points.length === 2) {
        const mid = lineVisualMidpoint(points, bendControl);
        ctx.fillStyle = "#eff6ff";
        ctx.beginPath();
        ctx.arc(mid[0], mid[1], 4 * inv, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
      ctx.restore();
    }
    return;
  }

  const isSingle = selected.length === 1;
  const single = isSingle ? selected[0] : null;
  const bounds = isSingle && single
    ? { x: single.x, y: single.y, w: Math.max(1, single.w), h: Math.max(1, single.h) }
    : selectionBounds(selected, doc);
  if (!bounds) return;

  ctx.save();
  if (single && single.rotation) {
    const cx = bounds.x + bounds.w / 2;
    const cy = bounds.y + bounds.h / 2;
    ctx.translate(cx, cy);
    ctx.rotate(single.rotation);
    ctx.translate(-cx, -cy);
  }

  ctx.strokeStyle = "#2563eb";
  ctx.lineWidth = 1.5 * inv;
  ctx.strokeRect(bounds.x, bounds.y, bounds.w, bounds.h);

  if (!isReadonly && single && single.type !== "stroke") {
    const hs = 7 * inv;
    const pts = [
      [bounds.x, bounds.y],
      [bounds.x + bounds.w / 2, bounds.y],
      [bounds.x + bounds.w, bounds.y],
      [bounds.x + bounds.w, bounds.y + bounds.h / 2],
      [bounds.x + bounds.w, bounds.y + bounds.h],
      [bounds.x + bounds.w / 2, bounds.y + bounds.h],
      [bounds.x, bounds.y + bounds.h],
      [bounds.x, bounds.y + bounds.h / 2],
    ];
    ctx.fillStyle = "#ffffff";
    for (const [hx, hy] of pts) {
      ctx.fillRect(hx - hs / 2, hy - hs / 2, hs, hs);
      ctx.strokeRect(hx - hs / 2, hy - hs / 2, hs, hs);
    }

    // Rotation stem + knob above top-center (for shapes & images)
    if (single.type === "shape" || single.type === "image") {
      const rotPos = rotateHandlePosition(bounds, zoom, 0);
      ctx.beginPath();
      ctx.moveTo(bounds.x + bounds.w / 2, bounds.y);
      ctx.lineTo(rotPos.x, rotPos.y);
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(rotPos.x, rotPos.y, 4.5 * inv, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
  }
  ctx.restore();
}

function drawRemoteCursor(ctx: CanvasRenderingContext2D, cursor: RemoteCursor, zoom: number): void {
  const inv = 1 / Math.max(0.25, zoom);
  ctx.save();
  ctx.translate(cursor.x, cursor.y);
  ctx.scale(inv, inv);

  ctx.fillStyle = cursor.color;
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(0, 15);
  ctx.lineTo(4.5, 11.5);
  ctx.lineTo(10.5, 11.5);
  ctx.closePath();
  ctx.fill();

  if (cursor.userName) {
    ctx.font = "600 11px system-ui, -apple-system, sans-serif";
    const textW = ctx.measureText(cursor.userName).width;
    ctx.fillStyle = cursor.color;
    ctx.beginPath();
    ctx.roundRect(10, 12, textW + 10, 18, 9);
    ctx.fill();
    ctx.fillStyle = "#ffffff";
    ctx.fillText(cursor.userName, 15, 24);
  }
  ctx.restore();
}

/** Paint static page layer: paper background + committed images/strokes/shapes (cached between frames). */
export function renderStaticPageCanvas(
  ctx: CanvasRenderingContext2D,
  options: RenderStaticPageOptions,
): void {
  const { doc, page, resolveImage, hiddenIds, previewOverrides, editingElementId } = options;
  ctx.save();
  const darkBackground = isDarkPageBackground(page.background);
  drawPageBackground(ctx, page.width, page.height, page.background);

  const elements = pageElements(doc, page.id);
  for (const el of elements) {
    if (hiddenIds?.has(el.id)) continue;
    drawCanvasElement(ctx, doc, el, resolveImage, previewOverrides, editingElementId, {
      darkBackground,
      overlayLayer: false,
    });
  }
  ctx.restore();
}

/** Paint interactive 60/120fps overlay layer: live strokes, previews, lasers, selection, cursors. */
export function renderActivePageCanvas(
  ctx: CanvasRenderingContext2D,
  options: RenderActivePageOptions,
): void {
  const {
    doc,
    page,
    resolveImage,
    previewElements,
    previewOverrides,
    liveStrokes,
    liveLasers,
    remoteCursors,
    eraserCursor,
    bindingHighlight,
    selectedIds,
    editingElementId,
    marqueeRect,
    snipRect,
    zoom,
    isReadonly,
  } = options;

  ctx.save();
  if (options.clear !== false) {
    ctx.clearRect(0, 0, page.width, page.height);
  }

  const darkBackground = isDarkPageBackground(page.background);
  const overlayLayer = options.clear !== false;

  for (const el of previewElements) {
    if (el.pageId !== page.id) continue;
    drawCanvasElement(ctx, doc, el, resolveImage, previewOverrides, editingElementId, {
      darkBackground,
      overlayLayer,
    });
  }

  for (const live of liveStrokes) {
    if (live.pageId === page.id) {
      drawStrokePoints(ctx, 0, 0, live.points, live.tool, live.color, live.size, live.opacity, 0, 0, 0, {
        darkBackground,
        overlayLayer,
      });
    }
  }

  for (const laser of liveLasers) {
    if (laser.pageId === page.id) {
      drawGlowLaser(ctx, laser);
    }
  }

  if (bindingHighlight && bindingHighlight.pageId === page.id) {
    const inv = 1 / Math.max(0.25, zoom);
    ctx.save();
    ctx.strokeStyle = "#3b82f6";
    ctx.fillStyle = "rgba(59, 130, 246, 0.08)";
    ctx.lineWidth = 2 * inv;
    ctx.setLineDash([5 * inv, 4 * inv]);
    ctx.fillRect(bindingHighlight.x - 3, bindingHighlight.y - 3, bindingHighlight.w + 6, bindingHighlight.h + 6);
    ctx.strokeRect(bindingHighlight.x - 3, bindingHighlight.y - 3, bindingHighlight.w + 6, bindingHighlight.h + 6);
    ctx.restore();
  }

  if (options.showSelection !== false && selectedIds.size > 0) {
    const selectedElements: BoardElement[] = [];
    for (const id of selectedIds) {
      const el = previewOverrides?.get(id) ?? doc.elements[id];
      if (el && el.pageId === page.id) selectedElements.push(el);
    }
    if (selectedElements.length > 0) {
      drawSelectionOverlay(ctx, doc, selectedElements, previewOverrides, zoom, isReadonly);
    }
  }

  if (marqueeRect) {
    ctx.save();
    ctx.fillStyle = "rgba(37, 99, 235, 0.08)";
    ctx.strokeStyle = "#2563eb";
    ctx.lineWidth = 1 / Math.max(0.25, zoom);
    ctx.fillRect(marqueeRect.x, marqueeRect.y, marqueeRect.w, marqueeRect.h);
    ctx.strokeRect(marqueeRect.x, marqueeRect.y, marqueeRect.w, marqueeRect.h);
    ctx.restore();
  }

  if (snipRect) {
    ctx.save();
    ctx.fillStyle = "rgba(15, 23, 42, 0.28)";
    ctx.fillRect(0, 0, page.width, snipRect.y);
    ctx.fillRect(0, snipRect.y, snipRect.x, snipRect.h);
    ctx.fillRect(snipRect.x + snipRect.w, snipRect.y, page.width - (snipRect.x + snipRect.w), snipRect.h);
    ctx.fillRect(0, snipRect.y + snipRect.h, page.width, page.height - (snipRect.y + snipRect.h));
    ctx.strokeStyle = "#ffffff";
    ctx.lineWidth = 2 / Math.max(0.25, zoom);
    ctx.setLineDash([6, 4]);
    ctx.strokeRect(snipRect.x, snipRect.y, snipRect.w, snipRect.h);
    ctx.restore();
  }

  if (eraserCursor && eraserCursor.pageId === page.id) {
    const inv = 1 / Math.max(0.25, zoom);
    ctx.save();
    ctx.strokeStyle = "rgba(220, 38, 38, 0.7)";
    ctx.fillStyle = "rgba(220, 38, 38, 0.1)";
    ctx.lineWidth = 1.5 * inv;
    ctx.beginPath();
    ctx.arc(eraserCursor.x, eraserCursor.y, eraserCursor.radius, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }

  for (const cursor of remoteCursors) {
    if (cursor.pageId === page.id) {
      drawRemoteCursor(ctx, cursor, zoom);
    }
  }

  ctx.restore();
}

/** Paint one complete whiteboard page onto a single Canvas2D surface (used by thumbnails & exports). */
export function renderPageCanvas(ctx: CanvasRenderingContext2D, options: RenderPageOptions): void {
  renderStaticPageCanvas(ctx, {
    doc: options.doc,
    page: options.page,
    resolveImage: options.resolveImage,
  });
  renderActivePageCanvas(ctx, {
    doc: options.doc,
    page: options.page,
    resolveImage: options.resolveImage,
    previewElements: [],
    liveStrokes: options.liveStrokes,
    liveLasers: options.liveLasers,
    remoteCursors: options.remoteCursors,
    selectedIds: options.selectedIds,
    marqueeRect: options.marqueeRect,
    snipRect: options.snipRect,
    zoom: options.zoom,
    isReadonly: options.isReadonly,
    clear: false,
  });
}

/**
 * Paint DOM-overlay elements (`text` and `table`) onto a Canvas2D context for
 * composite page capture (Orb AI vision screenshots & Snip tool) so math, text,
 * and tables are never missing from captures.
 */
export function renderDomElementsFallbackToCanvas(
  ctx: CanvasRenderingContext2D,
  doc: BoardDocument,
  page: PageRecord,
): void {
  const elements = pageElements(doc, page.id);
  for (const el of elements) {
    if (el.type === "text") {
      const text = elementPlainText(el);
      if (!text.trim()) continue;
      ctx.save();
      if (el.rotation) {
        const cx = el.x + el.w / 2;
        const cy = el.y + el.h / 2;
        ctx.translate(cx, cy);
        ctx.rotate(el.rotation);
        ctx.translate(-cx, -cy);
      }
      ctx.font = `400 ${el.fontSize}px system-ui, -apple-system, sans-serif`;
      ctx.fillStyle = el.color;
      ctx.textBaseline = "top";
      ctx.textAlign = el.align;
      const lines = wrapTextLines(ctx, text, Math.max(24, el.w - 12));
      const drawX = el.align === "center"
        ? el.x + el.w / 2
        : el.align === "right"
          ? el.x + el.w - 6
          : el.x + 6;
      const lineH = el.fontSize * 1.4;
      for (let i = 0; i < lines.length; i += 1) {
        ctx.fillText(lines[i], drawX, el.y + 4 + i * lineH);
      }
      ctx.restore();
    } else if (el.type === "table") {
      const rows = el.cells.length;
      const cols = el.cells[0]?.length ?? 1;
      const cellW = el.w / cols;
      const cellH = el.h / rows;
      ctx.save();
      if (el.rotation) {
        const cx = el.x + el.w / 2;
        const cy = el.y + el.h / 2;
        ctx.translate(cx, cy);
        ctx.rotate(el.rotation);
        ctx.translate(-cx, -cy);
      }
      ctx.fillStyle = "#ffffff";
      ctx.strokeStyle = "#cbd5e1";
      ctx.lineWidth = 1;
      ctx.fillRect(el.x, el.y, el.w, el.h);
      ctx.strokeRect(el.x, el.y, el.w, el.h);

      ctx.font = "500 14px system-ui, -apple-system, sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      for (let r = 0; r < rows; r += 1) {
        if (el.headerRow && r === 0) {
          ctx.fillStyle = "#f1f5f9";
          ctx.fillRect(el.x, el.y, el.w, cellH);
        }
        for (let c = 0; c < cols; c += 1) {
          const cx = el.x + c * cellW;
          const cy = el.y + r * cellH;
          ctx.strokeRect(cx, cy, cellW, cellH);
          const val = el.cells[r][c] ?? "";
          if (val) {
            ctx.fillStyle = el.color;
            ctx.fillText(val, cx + cellW / 2, cy + cellH / 2, Math.max(12, cellW - 8));
          }
        }
      }
      ctx.restore();
    }
  }
}
