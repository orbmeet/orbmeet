import {
  pageElements,
  type BoardDocument,
  type BoardElement,
  type PageRecord,
  type Rect,
  type ShapeElement,
  type StrokeElement,
  type StrokePoint,
} from "@orbmeet/whiteboard-core/document";
import { isDarkPageBackground, type PageBackground } from "@orbmeet/whiteboard-core/page-background";
import { selectionBounds } from "./hit-test.ts";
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

export interface RenderPageOptions {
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
    for (let y = step; y < height; y += step) {
      for (let x = step; x < width; x += step) {
        ctx.beginPath();
        ctx.arc(x, y, 1.35, 0, Math.PI * 2);
        ctx.fill();
      }
    }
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

function drawStrokePoints(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  points: readonly StrokePoint[],
  tool: "pen" | "highlighter",
  color: string,
  size: number,
  opacity: number,
): void {
  if (points.length === 0) return;
  ctx.save();
  ctx.translate(x, y);

  if (tool === "highlighter") {
    ctx.globalAlpha = Math.min(opacity, 0.36);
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
  const outline = buildStrokeOutline(points, size);
  if (outline.length >= 3) {
    ctx.beginPath();
    ctx.moveTo(outline[0].x, outline[0].y);
    for (let i = 1; i < outline.length; i += 1) {
      const curr = outline[i];
      const next = outline[(i + 1) % outline.length];
      ctx.quadraticCurveTo(curr.x, curr.y, (curr.x + next.x) / 2, (curr.y + next.y) / 2);
    }
    ctx.closePath();
    ctx.fill();
  }
  ctx.restore();
}

function drawShape(ctx: CanvasRenderingContext2D, el: ShapeElement): void {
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
  } else if (el.kind === "line" || el.kind === "arrow") {
    const pts = el.points ?? [[0, 0], [w, h]];
    ctx.beginPath();
    ctx.moveTo(x + pts[0][0], y + pts[0][1]);
    for (let i = 1; i < pts.length; i += 1) {
      ctx.lineTo(x + pts[i][0], y + pts[i][1]);
    }
    ctx.stroke();
    if (el.kind === "arrow" && pts.length >= 2) {
      const prev = pts[pts.length - 2];
      const tip = pts[pts.length - 1];
      const tx = x + tip[0];
      const ty = y + tip[1];
      const angle = Math.atan2(tip[1] - prev[1], tip[0] - prev[0]);
      const headLen = Math.max(12, el.strokeWidth * 4.5);
      ctx.setLineDash([]);
      ctx.beginPath();
      ctx.moveTo(tx, ty);
      ctx.lineTo(tx - headLen * Math.cos(angle - Math.PI / 6), ty - headLen * Math.sin(angle - Math.PI / 6));
      ctx.moveTo(tx, ty);
      ctx.lineTo(tx - headLen * Math.cos(angle + Math.PI / 6), ty - headLen * Math.sin(angle + Math.PI / 6));
      ctx.stroke();
    }
  }

  ctx.restore();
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
  selected: readonly BoardElement[],
  zoom: number,
  isReadonly: boolean,
): void {
  const bounds = selectionBounds(selected);
  if (!bounds) return;
  const inv = 1 / Math.max(0.25, zoom);
  ctx.save();
  ctx.strokeStyle = "#2563eb";
  ctx.lineWidth = 1.5 * inv;
  ctx.strokeRect(bounds.x, bounds.y, bounds.w, bounds.h);

  if (!isReadonly && selected.length === 1 && selected[0].type !== "stroke") {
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

/** Paint one complete whiteboard page onto its high-DPI Canvas2D surface. */
export function renderPageCanvas(ctx: CanvasRenderingContext2D, options: RenderPageOptions): void {
  const { doc, page, resolveImage, liveStrokes, liveLasers, remoteCursors, selectedIds, zoom, isReadonly } = options;
  ctx.save();
  drawPageBackground(ctx, page.width, page.height, page.background);

  const elements = pageElements(doc, page.id);
  const selectedElements: BoardElement[] = [];

  for (const el of elements) {
    if (selectedIds.has(el.id)) selectedElements.push(el);

    if (el.type === "image") {
      const asset = doc.assets[el.assetId];
      if (!asset) continue;
      const img = resolveImage(asset.src);
      if (img && img.complete && img.naturalWidth > 0) {
        ctx.save();
        ctx.globalAlpha = el.opacity;
        ctx.drawImage(img, el.x, el.y, el.w, el.h);
        ctx.restore();
      }
    } else if (el.type === "stroke") {
      const s: StrokeElement = el;
      drawStrokePoints(ctx, s.x, s.y, s.points, s.tool, s.color, s.size, s.opacity);
    } else if (el.type === "shape") {
      drawShape(ctx, el);
    }
    // `text` and `table` render crisply in the aligned DOM overlay layer
  }

  for (const live of liveStrokes) {
    if (live.pageId === page.id) {
      drawStrokePoints(ctx, 0, 0, live.points, live.tool, live.color, live.size, live.opacity);
    }
  }

  for (const laser of liveLasers) {
    if (laser.pageId === page.id) {
      drawGlowLaser(ctx, laser);
    }
  }

  if (selectedElements.length > 0) {
    drawSelectionOverlay(ctx, selectedElements, zoom, isReadonly);
  }

  if (options.marqueeRect) {
    const m = options.marqueeRect;
    ctx.save();
    ctx.fillStyle = "rgba(37, 99, 235, 0.08)";
    ctx.strokeStyle = "#2563eb";
    ctx.lineWidth = 1 / Math.max(0.25, zoom);
    ctx.fillRect(m.x, m.y, m.w, m.h);
    ctx.strokeRect(m.x, m.y, m.w, m.h);
    ctx.restore();
  }

  if (options.snipRect) {
    const s = options.snipRect;
    ctx.save();
    ctx.fillStyle = "rgba(15, 23, 42, 0.28)";
    ctx.fillRect(0, 0, page.width, s.y);
    ctx.fillRect(0, s.y, s.x, s.h);
    ctx.fillRect(s.x + s.w, s.y, page.width - (s.x + s.w), s.h);
    ctx.fillRect(0, s.y + s.h, page.width, page.height - (s.y + s.h));
    ctx.strokeStyle = "#ffffff";
    ctx.lineWidth = 2 / Math.max(0.25, zoom);
    ctx.setLineDash([6, 4]);
    ctx.strokeRect(s.x, s.y, s.w, s.h);
    ctx.restore();
  }

  for (const cursor of remoteCursors) {
    if (cursor.pageId === page.id) {
      drawRemoteCursor(ctx, cursor, zoom);
    }
  }

  ctx.restore();
}
