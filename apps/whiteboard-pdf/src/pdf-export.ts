import {
  elementPlainText,
  pageElements,
  type BoardDocument,
  type BoardElement,
  type ElementBinding,
  type PageRecord,
  type ShapeElement,
} from "@orbmeet/whiteboard-core/document";
import {
  parseDelimitedMathSpans,
  type RichTextDoc,
  type RichTextNode,
} from "@orbmeet/whiteboard-core/math";
import { isDarkPageBackground, type PageBackground } from "@orbmeet/whiteboard-core/page-background";
import { PDF_A4_WIDTH_PT } from "@orbmeet/whiteboard-core/pdf-geometry";
import {
  degrees,
  LineCapStyle,
  LineJoinStyle,
  PDFDocument,
  type PDFImage,
  popGraphicsState,
  pushGraphicsState,
  rgb,
  type RGB,
  setLineJoin,
} from "pdf-lib";
import { transcodeImageToPng } from "./mutool.ts";
import { PdfTextRenderer } from "./pdf-text.ts";

function isGifBytes(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 6
    && bytes[0] === 0x47
    && bytes[1] === 0x49
    && bytes[2] === 0x46
    && bytes[3] === 0x38
    && (bytes[4] === 0x37 || bytes[4] === 0x39)
    && bytes[5] === 0x61
  );
}

function isWebpBytes(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 12
    && bytes[0] === 0x52
    && bytes[1] === 0x49
    && bytes[2] === 0x46
    && bytes[3] === 0x46
    && bytes[8] === 0x57
    && bytes[9] === 0x45
    && bytes[10] === 0x42
    && bytes[11] === 0x50
  );
}

function hexToRgb(hex: string, fallback: RGB = rgb(0.07, 0.09, 0.15)): RGB {
  const clean = hex.trim().replace(/^#/, "");
  if (clean.length === 3) {
    const r = Number.parseInt(clean[0] + clean[0], 16);
    const g = Number.parseInt(clean[1] + clean[1], 16);
    const b = Number.parseInt(clean[2] + clean[2], 16);
    if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) {
      return rgb(r / 255, g / 255, b / 255);
    }
  } else if (clean.length === 6) {
    const r = Number.parseInt(clean.slice(0, 2), 16);
    const g = Number.parseInt(clean.slice(2, 4), 16);
    const b = Number.parseInt(clean.slice(4, 6), 16);
    if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) {
      return rgb(r / 255, g / 255, b / 255);
    }
  }
  return fallback;
}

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

function resolveLinePagePoints(
  doc: BoardDocument,
  el: ShapeElement,
): {
  points: Array<[number, number]>;
  bendControl: [number, number] | null;
} {
  const rawPts = el.points ?? [[0, 0], [el.w, el.h]];
  const pts: Array<[number, number]> = rawPts.map(([px, py]) => [el.x + px, el.y + py]);

  const resolveBinding = (binding: ElementBinding | null | undefined): [number, number] | null => {
    if (!binding) return null;
    const target = Object.hasOwn(doc.elements, binding.elementId)
      ? doc.elements[binding.elementId]
      : undefined;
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
    bendControl = [mx + (-dy / len) * el.bend, my + (dx / len) * el.bend];
  }

  return { points: pts, bendControl };
}

function isPngBytes(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 4
    && bytes[0] === 0x89
    && bytes[1] === 0x50
    && bytes[2] === 0x4e
    && bytes[3] === 0x47
  );
}

function isJpegBytes(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 3
    && bytes[0] === 0xff
    && bytes[1] === 0xd8
    && bytes[2] === 0xff
  );
}

function drawPdfBackground(
  pdfPage: ReturnType<PDFDocument["addPage"]>,
  page: PageRecord,
  scale: number,
  pdfWidth: number,
  pdfHeight: number,
): void {
  const bg: PageBackground = page.background;
  const dark = isDarkPageBackground(bg);
  pdfPage.drawRectangle({
    x: 0,
    y: 0,
    width: pdfWidth,
    height: pdfHeight,
    color: dark ? rgb(0.08, 0.08, 0.09) : rgb(1, 1, 1),
  });
  if (bg === "white" || bg === "dark") return;

  const patternColor = dark ? rgb(0.28, 0.28, 0.32) : rgb(0.86, 0.88, 0.91);
  // Clamp pattern spacing in PDF points so huge virtual pages (e.g. 10_000×10_000)
  // never explode into tens of thousands of dot circles or grid lines.
  const step = bg.endsWith("dots")
    ? Math.max(12, 32 * scale)
    : Math.max(6, 32 * scale);
  if (bg.endsWith("dots")) {
    for (let y = step; y < pdfHeight; y += step) {
      for (let x = step; x < pdfWidth; x += step) {
        pdfPage.drawCircle({ x, y, size: Math.max(0.5, 0.9 * scale), color: patternColor });
      }
    }
    return;
  }
  if (bg.endsWith("lines") || bg.endsWith("grid")) {
    for (let y = step; y < pdfHeight; y += step) {
      pdfPage.drawLine({
        start: { x: 0, y: pdfHeight - y },
        end: { x: pdfWidth, y: pdfHeight - y },
        thickness: 0.4,
        color: patternColor,
      });
    }
  }
  if (bg.endsWith("grid")) {
    for (let x = step; x < pdfWidth; x += step) {
      pdfPage.drawLine({
        start: { x, y: 0 },
        end: { x, y: pdfHeight },
        thickness: 0.4,
        color: patternColor,
      });
    }
  }
}

/**
 * Render one or more `BoardDocument`s directly into a single vector + embedded-image PDF
 * without mounting a browser DOM or merging separate boards past the per-board page limit.
 */
export async function exportBoardDocumentsToPdf(
  docs: readonly BoardDocument[],
  resolveAssetBytes: (src: string) => Promise<{ bytes: Uint8Array; mimeType: string } | null>,
): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  const textRenderer = await PdfTextRenderer.create(pdf);
  const embeddedImages = new Map<string, Promise<PDFImage | null>>();
  const getEmbeddedImage = (src: string): Promise<PDFImage | null> => {
    const existing = embeddedImages.get(src);
    if (existing) return existing;
    const loading = (async (): Promise<PDFImage | null> => {
      const loaded = await resolveAssetBytes(src);
      if (!loaded) return null;
      try {
        // Sniff actual magic bytes — every supported format has a fixed signature,
        // so missing/fallback Content-Type headers never shadow real image bytes.
        if (isPngBytes(loaded.bytes)) {
          return await pdf.embedPng(loaded.bytes);
        }
        if (isJpegBytes(loaded.bytes)) {
          return await pdf.embedJpg(loaded.bytes);
        }
        if (isGifBytes(loaded.bytes)) {
          const png = await transcodeImageToPng(loaded.bytes, "gif");
          return png ? await pdf.embedPng(png) : null;
        }
        if (isWebpBytes(loaded.bytes)) {
          const png = await transcodeImageToPng(loaded.bytes, "webp");
          return png ? await pdf.embedPng(png) : null;
        }
        return null;
      } catch {
        // Unsupported or corrupt image bytes skipped cleanly
        return null;
      }
    })();
    embeddedImages.set(src, loading);
    return loading;
  };

  for (const doc of docs) {
    for (const page of doc.pages) {
      const scale = PDF_A4_WIDTH_PT / page.width;
      const pdfWidth = PDF_A4_WIDTH_PT;
      const pdfHeight = page.height * scale;
      const pdfPage = pdf.addPage([pdfWidth, pdfHeight]);

      drawPdfBackground(pdfPage, page, scale, pdfWidth, pdfHeight);

      const toPdfX = (x: number) => x * scale;
      const toPdfY = (y: number) => pdfHeight - y * scale;

      for (const el of pageElements(doc, page.id)) {
        await drawElementOnPdfPage(
          pdfPage,
          el,
          doc,
          scale,
          pdfHeight,
          toPdfX,
          toPdfY,
          textRenderer,
          getEmbeddedImage,
        );
      }
    }
  }

  return pdf.save();
}

/**
 * Render a single `BoardDocument` directly into a clean vector + embedded-image PDF
 * without mounting a browser DOM.
 */
export async function exportBoardDocumentToPdf(
  doc: BoardDocument,
  resolveAssetBytes: (src: string) => Promise<{ bytes: Uint8Array; mimeType: string } | null>,
): Promise<Uint8Array> {
  return exportBoardDocumentsToPdf([doc], resolveAssetBytes);
}

function drawPolygonSvg(
  pdfPage: ReturnType<PDFDocument["addPage"]>,
  screenPts: ReadonlyArray<{ x: number; y: number }>,
  scale: number,
  pdfHeight: number,
  thickness: number,
  borderColor: RGB,
  fillColor: RGB | undefined,
  opacity: number,
): void {
  if (screenPts.length < 3 || (!fillColor && thickness <= 0)) return;
  const path = `${screenPts
    .map((pt, i) => `${i === 0 ? "M" : "L"} ${(pt.x * scale).toFixed(3)} ${(pt.y * scale).toFixed(3)}`)
    .join(" ")} Z`;
  pdfPage.drawSvgPath(path, {
    x: 0,
    y: pdfHeight,
    ...(fillColor ? { color: fillColor, opacity } : {}),
    ...(thickness > 0
      ? {
          borderColor,
          borderWidth: thickness,
          borderOpacity: opacity,
          borderLineCap: LineCapStyle.Round,
        }
      : {}),
  });
}

function drawRotatedEllipseSvg(
  pdfPage: ReturnType<PDFDocument["addPage"]>,
  el: ShapeElement,
  scale: number,
  pdfHeight: number,
  thickness: number,
  borderColor: RGB,
  fillColor: RGB | undefined,
): void {
  if (!fillColor && thickness <= 0) return;
  const cx = el.x + el.w / 2;
  const cy = el.y + el.h / 2;
  const rx = el.w / 2;
  const ry = el.h / 2;
  const k = 0.5522847498307936;
  const rot = (x: number, y: number) => {
    const p = rotatePoint(x, y, cx, cy, el.rotation);
    return `${(p.x * scale).toFixed(3)} ${(p.y * scale).toFixed(3)}`;
  };
  const path = [
    `M ${rot(cx + rx, cy)}`,
    `C ${rot(cx + rx, cy + k * ry)} ${rot(cx + k * rx, cy + ry)} ${rot(cx, cy + ry)}`,
    `C ${rot(cx - k * rx, cy + ry)} ${rot(cx - rx, cy + k * ry)} ${rot(cx - rx, cy)}`,
    `C ${rot(cx - rx, cy - k * ry)} ${rot(cx - k * rx, cy - ry)} ${rot(cx, cy - ry)}`,
    `C ${rot(cx + k * rx, cy - ry)} ${rot(cx + rx, cy - k * ry)} ${rot(cx + rx, cy)}`,
    "Z",
  ].join(" ");
  pdfPage.drawSvgPath(path, {
    x: 0,
    y: pdfHeight,
    ...(fillColor ? { color: fillColor, opacity: el.opacity } : {}),
    ...(thickness > 0
      ? {
          borderColor,
          borderWidth: thickness,
          borderOpacity: el.opacity,
        }
      : {}),
  });
}

async function drawElementOnPdfPage(
  pdfPage: ReturnType<PDFDocument["addPage"]>,
  el: BoardElement,
  doc: BoardDocument,
  scale: number,
  pdfHeight: number,
  toPdfX: (x: number) => number,
  toPdfY: (y: number) => number,
  textRenderer: PdfTextRenderer,
  getEmbeddedImage: (src: string) => Promise<PDFImage | null>,
): Promise<void> {
  const cx = el.x + el.w / 2;
  const cy = el.y + el.h / 2;
  const pdfRotate = el.rotation ? degrees((-el.rotation * 180) / Math.PI) : undefined;

  switch (el.type) {
    case "image": {
      const asset = Object.hasOwn(doc.assets, el.assetId) ? doc.assets[el.assetId] : undefined;
      if (!asset) return;
      const embedded = await getEmbeddedImage(asset.src);
      if (!embedded) return;
      const bl = rotatePoint(el.x, el.y + el.h, cx, cy, el.rotation);
      pdfPage.drawImage(embedded, {
        x: toPdfX(bl.x),
        y: toPdfY(bl.y),
        width: el.w * scale,
        height: el.h * scale,
        opacity: el.opacity,
        ...(pdfRotate ? { rotate: pdfRotate } : {}),
      });
      return;
    }

    case "stroke": {
      const color = hexToRgb(el.color);
      const isHighlighter = el.tool === "highlighter";
      const baseThickness = Math.max(0.5, (isHighlighter ? el.size * 3.0 : el.size) * scale);
      const opacity = isHighlighter ? Math.min(el.opacity, 0.36) : el.opacity;
      if (el.points.length === 1) {
        const p = el.points[0];
        const pt = rotatePoint(el.x + p[0], el.y + p[1], cx, cy, el.rotation);
        pdfPage.drawCircle({
          x: toPdfX(pt.x),
          y: toPdfY(pt.y),
          size: baseThickness * 0.5,
          color,
          opacity,
        });
        return;
      }
      const lastIdx = el.points.length - 1;
      if (isHighlighter || opacity < 1) {
        // Draw translucent/highlighter strokes as one continuous path with uniform
        // opacity so overlapping round caps never darken into a chain of dots.
        const coords: string[] = [];
        for (let i = 0; i <= lastIdx; i += 1) {
          const p = el.points[i];
          const s = rotatePoint(el.x + p[0], el.y + p[1], cx, cy, el.rotation);
          const cmd = i === 0 ? "M" : "L";
          coords.push(`${cmd} ${Number((s.x * scale).toFixed(2))} ${Number((s.y * scale).toFixed(2))}`);
        }
        pdfPage.pushOperators(pushGraphicsState(), setLineJoin(LineJoinStyle.Round));
        pdfPage.drawSvgPath(coords.join(" "), {
          x: 0,
          y: pdfHeight,
          borderColor: color,
          borderWidth: baseThickness,
          borderOpacity: opacity,
          borderLineCap: LineCapStyle.Round,
        });
        pdfPage.pushOperators(popGraphicsState());
        return;
      }
      for (let i = 1; i <= lastIdx; i += 1) {
        const p0 = el.points[i - 1];
        const p1 = el.points[i];
        const s0 = rotatePoint(el.x + p0[0], el.y + p0[1], cx, cy, el.rotation);
        const s1 = rotatePoint(el.x + p1[0], el.y + p1[1], cx, cy, el.rotation);
        const pressure = (p0[2] + p1[2]) * 0.5;
        const taper = i < 3 ? 0.65 + (i / 3) * 0.35 : i > lastIdx - 3 ? 0.65 + ((lastIdx - i) / 3) * 0.35 : 1;
        const thickness = isHighlighter
          ? baseThickness
          : Math.max(0.45, baseThickness * (0.55 + pressure * 0.75) * taper);
        pdfPage.drawLine({
          start: { x: toPdfX(s0.x), y: toPdfY(s0.y) },
          end: { x: toPdfX(s1.x), y: toPdfY(s1.y) },
          thickness,
          color,
          opacity,
          lineCap: LineCapStyle.Round,
        });
      }
      return;
    }

    case "shape": {
      const borderColor = hexToRgb(el.strokeColor);
      const hasFill = el.fillColor !== "" && el.fillColor !== "transparent";
      const fillColor = hasFill ? hexToRgb(el.fillColor) : undefined;
      const hasStroke = el.strokeWidth > 0;
      const strokeW = hasStroke ? Math.max(0.6, el.strokeWidth * scale) : 0;
      const dashArray =
        el.dash === "dashed"
          ? [6 * scale, 4 * scale]
          : el.dash === "dotted"
            ? [1.5 * scale, 3 * scale]
            : undefined;

      if (el.kind === "line" || el.kind === "arrow") {
        if (!hasStroke) {
          // 0-width lines/arrows should not render 1px PDF hairlines
        } else {
          const resolved = resolveLinePagePoints(doc, el);
          let drawPts = resolved.points;
          if (resolved.points.length === 2 && resolved.bendControl) {
            const [a, b] = resolved.points;
            const [bcx, bcy] = resolved.bendControl;
            drawPts = [];
            for (let s = 0; s <= 16; s += 1) {
              const t = s / 16;
              const u = 1 - t;
              drawPts.push([
                u * u * a[0] + 2 * u * t * bcx + t * t * b[0],
                u * u * a[1] + 2 * u * t * bcy + t * t * b[1],
              ]);
            }
          }
          for (let i = 1; i < drawPts.length; i += 1) {
            const p0 = drawPts[i - 1];
            const p1 = drawPts[i];
            pdfPage.drawLine({
              start: { x: toPdfX(p0[0]), y: toPdfY(p0[1]) },
              end: { x: toPdfX(p1[0]), y: toPdfY(p1[1]) },
              thickness: strokeW,
              color: borderColor,
              opacity: el.opacity,
              lineCap: LineCapStyle.Round,
              ...(dashArray ? { dashArray } : {}),
            });
          }
          if (el.kind === "arrow" && drawPts.length >= 2) {
            const prev = drawPts[drawPts.length - 2];
            const tip = drawPts[drawPts.length - 1];
            const angle = Math.atan2(tip[1] - prev[1], tip[0] - prev[0]);
            const headLen = Math.max(10, el.strokeWidth * 4);
            const wingA = [tip[0] - headLen * Math.cos(angle - Math.PI / 6), tip[1] - headLen * Math.sin(angle - Math.PI / 6)];
            const wingB = [tip[0] - headLen * Math.cos(angle + Math.PI / 6), tip[1] - headLen * Math.sin(angle + Math.PI / 6)];
            for (const wing of [wingA, wingB]) {
              pdfPage.drawLine({
                start: { x: toPdfX(tip[0]), y: toPdfY(tip[1]) },
                end: { x: toPdfX(wing[0]), y: toPdfY(wing[1]) },
                thickness: strokeW,
                color: borderColor,
                opacity: el.opacity,
                lineCap: LineCapStyle.Round,
              });
            }
          }
        }
      } else if (el.kind === "ellipse") {
        if (el.rotation) {
          drawRotatedEllipseSvg(pdfPage, el, scale, pdfHeight, strokeW, borderColor, fillColor);
        } else {
          pdfPage.drawEllipse({
            x: toPdfX(cx),
            y: toPdfY(cy),
            xScale: (el.w / 2) * scale,
            yScale: (el.h / 2) * scale,
            ...(hasStroke ? { borderColor, borderWidth: strokeW, borderOpacity: el.opacity } : {}),
            ...(hasStroke && dashArray ? { borderDashArray: dashArray } : {}),
            ...(fillColor ? { color: fillColor } : {}),
            opacity: el.opacity,
          });
        }
      } else if (el.kind === "diamond") {
        const pts = [
          rotatePoint(el.x + el.w / 2, el.y, cx, cy, el.rotation),
          rotatePoint(el.x + el.w, el.y + el.h / 2, cx, cy, el.rotation),
          rotatePoint(el.x + el.w / 2, el.y + el.h, cx, cy, el.rotation),
          rotatePoint(el.x, el.y + el.h / 2, cx, cy, el.rotation),
        ];
        drawPolygonSvg(pdfPage, pts, scale, pdfHeight, strokeW, borderColor, fillColor, el.opacity);
      } else if (el.kind === "triangle") {
        const pts = [
          rotatePoint(el.x + el.w / 2, el.y, cx, cy, el.rotation),
          rotatePoint(el.x + el.w, el.y + el.h, cx, cy, el.rotation),
          rotatePoint(el.x, el.y + el.h, cx, cy, el.rotation),
        ];
        drawPolygonSvg(pdfPage, pts, scale, pdfHeight, strokeW, borderColor, fillColor, el.opacity);
      } else {
        const bl = rotatePoint(el.x, el.y + el.h, cx, cy, el.rotation);
        pdfPage.drawRectangle({
          x: toPdfX(bl.x),
          y: toPdfY(bl.y),
          width: el.w * scale,
          height: el.h * scale,
          ...(hasStroke ? { borderColor, borderWidth: strokeW, borderOpacity: el.opacity } : {}),
          ...(hasStroke && dashArray ? { borderDashArray: dashArray } : {}),
          ...(fillColor ? { color: fillColor } : {}),
          opacity: el.opacity,
          ...(pdfRotate ? { rotate: pdfRotate } : {}),
        });
      }

      if (el.label) {
        const label = richTextToReadablePdfText(el.label);
        if (label) {
          const fontSize = el.fontSize ?? 15;
          const textColor = el.kind === "sticky" ? rgb(0.12, 0.16, 0.22) : borderColor;
          await textRenderer.drawWrappedBox({
            pdfPage,
            text: label,
            x: el.x + 10,
            y: el.y + 4,
            width: Math.max(24, el.w - 20),
            maxHeight: Math.max(fontSize * 1.4, el.h - 12),
            fontSize,
            lineHeightPx: fontSize * 1.35,
            color: textColor,
            scale,
            cx,
            cy,
            rotation: el.rotation,
            toPdfX,
            toPdfY,
          });
        }
      }
      return;
    }

    case "text": {
      const text = richTextToReadablePdfText(el.content);
      if (!text) return;
      const color = hexToRgb(el.color);
      await textRenderer.drawWrappedBox({
        pdfPage,
        text,
        x: el.x,
        y: el.y,
        width: Math.max(24, el.w),
        fontSize: el.fontSize,
        lineHeightPx: el.fontSize * 1.35,
        align: el.align,
        color,
        scale,
        cx,
        cy,
        rotation: el.rotation,
        toPdfX,
        toPdfY,
      });
      return;
    }

    case "table": {
      const rows = el.cells.length;
      const cols = el.cells[0]?.length ?? 1;
      const cellW = el.w / cols;
      const cellH = el.h / rows;
      const border = rgb(0.79, 0.83, 0.88);
      const textColor = hexToRgb(el.color);

      const outerBl = rotatePoint(el.x, el.y + el.h, cx, cy, el.rotation);
      pdfPage.drawRectangle({
        x: toPdfX(outerBl.x),
        y: toPdfY(outerBl.y),
        width: el.w * scale,
        height: el.h * scale,
        borderColor: border,
        borderWidth: Math.max(0.5, scale),
        color: rgb(1, 1, 1),
        ...(pdfRotate ? { rotate: pdfRotate } : {}),
      });

      if (el.headerRow && rows > 0) {
        const headerBl = rotatePoint(el.x, el.y + cellH, cx, cy, el.rotation);
        pdfPage.drawRectangle({
          x: toPdfX(headerBl.x),
          y: toPdfY(headerBl.y),
          width: el.w * scale,
          height: cellH * scale,
          color: rgb(0.95, 0.96, 0.98),
          ...(pdfRotate ? { rotate: pdfRotate } : {}),
        });
      }

      // Draw inner cell gridlines (rotated around table center)
      for (let r = 1; r < rows; r += 1) {
        const p0 = rotatePoint(el.x, el.y + r * cellH, cx, cy, el.rotation);
        const p1 = rotatePoint(el.x + el.w, el.y + r * cellH, cx, cy, el.rotation);
        pdfPage.drawLine({
          start: { x: toPdfX(p0.x), y: toPdfY(p0.y) },
          end: { x: toPdfX(p1.x), y: toPdfY(p1.y) },
          thickness: Math.max(0.4, 0.75 * scale),
          color: border,
        });
      }
      for (let c = 1; c < cols; c += 1) {
        const p0 = rotatePoint(el.x + c * cellW, el.y, cx, cy, el.rotation);
        const p1 = rotatePoint(el.x + c * cellW, el.y + el.h, cx, cy, el.rotation);
        pdfPage.drawLine({
          start: { x: toPdfX(p0.x), y: toPdfY(p0.y) },
          end: { x: toPdfX(p1.x), y: toPdfY(p1.y) },
          thickness: Math.max(0.4, 0.75 * scale),
          color: border,
        });
      }

      for (let r = 0; r < rows; r += 1) {
        for (let c = 0; c < cols; c += 1) {
          const text = formatTableCellForPdf(el.cells[r][c] ?? "");
          if (text) {
            await textRenderer.drawWrappedBox({
              pdfPage,
              text,
              x: el.x + c * cellW + 6,
              y: el.y + r * cellH + 4,
              width: Math.max(12, cellW - 12),
              maxHeight: Math.max(16, cellH - 8),
              fontSize: 13,
              lineHeightPx: 17,
              bold: Boolean(el.headerRow && r === 0),
              color: textColor,
              scale,
              cx,
              cy,
              rotation: el.rotation,
              toPdfX,
              toPdfY,
            });
          }
        }
      }
      return;
    }
  }
}

/**
 * Convert a LaTeX expression (already extracted from a math node or delimited math span)
 * into readable WinAnsi/ASCII text without touching literal `$` characters in plain prose.
 */
function formatReadableLatex(latex: string): string {
  return latex
    .replace(/\\frac\{([^}]+)\}\{([^}]+)\}/g, "($1)/($2)")
    .replace(/\\sqrt\{([^}]+)\}/g, "sqrt($1)")
    .replace(/\\times(?![A-Za-z])/g, "×")
    .replace(/\\div(?![A-Za-z])/g, "÷")
    .replace(/\\pm(?![A-Za-z])/g, "±")
    .replace(/\\cdot(?![A-Za-z])/g, "·")
    .replace(/\\(?:le|leq)(?![A-Za-z])/g, "<=")
    .replace(/\\(?:ge|geq)(?![A-Za-z])/g, ">=")
    .replace(/\\(?:ne|neq)(?![A-Za-z])/g, "!=")
    .replace(/\\leftrightarrow(?![A-Za-z])/g, "<->")
    .replace(/\\(?:to|rightarrow)(?![A-Za-z])/g, "->")
    .replace(/\\leftarrow(?![A-Za-z])/g, "<-")
    .replace(/\\pi(?![A-Za-z])/g, "pi")
    .replace(/\\infty(?![A-Za-z])/g, "inf")
    .replace(/\\(?:left|right)(?![A-Za-z])/g, "");
}

/**
 * Walk a `RichTextDoc` AST directly for PDF export: literal text nodes retain `$`
 * (e.g. `$25`) verbatim while only `inlineMath`/`displayMath` nodes are formatted.
 */
export function richTextToReadablePdfText(doc: RichTextDoc): string {
  const lines: string[] = [];

  const renderInline = (nodes: readonly RichTextNode[] | undefined): string => {
    if (!nodes) return "";
    let out = "";
    for (const node of nodes) {
      if (node.type === "text") {
        out += node.text;
      } else if (node.type === "inlineMath") {
        out += formatReadableLatex(node.attrs.latex || node.attrs.input);
      } else if (node.type === "displayMath") {
        const attrs = node.attrs as { input?: string; latex?: string } | undefined;
        out += formatReadableLatex(attrs?.latex || attrs?.input || "");
      } else if (node.type === "hardBreak") {
        out += "\n";
      } else if ("content" in node) {
        out += renderInline(node.content);
      }
    }
    return out;
  };

  const walkBlocks = (blocks: readonly RichTextNode[] | undefined): void => {
    if (!blocks) return;
    for (const block of blocks) {
      if (block.type === "displayMath") {
        const attrs = block.attrs as { input?: string; latex?: string } | undefined;
        lines.push(formatReadableLatex(attrs?.latex || attrs?.input || ""));
      } else if (block.type === "paragraph" || block.type === "heading") {
        lines.push(renderInline(block.content));
      } else if (
        block.type === "bulletList"
        || block.type === "orderedList"
        || block.type === "blockquote"
        || block.type === "listItem"
      ) {
        walkBlocks(block.content);
      }
    }
  };

  walkBlocks(doc.content);
  return lines.join("\n").trim();
}

function formatTableCellForPdf(cell: string): string {
  const spans = parseDelimitedMathSpans(cell);
  return spans
    .map((span) => (span.type === "math" ? formatReadableLatex(span.content) : span.content))
    .join("");
}

/** Render page 1 of a `BoardDocument` to a compact, crisp SVG preview thumbnail. */
export function renderPagePreviewSvg(doc: BoardDocument, pageIndex = 0): string {
  const page: PageRecord | undefined = doc.pages[pageIndex] ?? doc.pages[0];
  if (!page) return "";
  const dark = isDarkPageBackground(page.background);
  const bg = dark ? "#121215" : "#ffffff";
  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${page.width} ${page.height}" width="448" height="${Math.round(448 * (page.height / page.width))}">`,
    `<rect width="${page.width}" height="${page.height}" fill="${bg}"/>`,
  ];

  for (const el of pageElements(doc, page.id)) {
    const cx = el.x + el.w / 2;
    const cy = el.y + el.h / 2;
    const transform = el.rotation
      ? ` transform="rotate(${((el.rotation * 180) / Math.PI).toFixed(2)} ${cx.toFixed(1)} ${cy.toFixed(1)})"`
      : "";
    if (el.type === "stroke" && el.points.length > 0) {
      if (el.points.length === 1) {
        const [px, py] = el.points[0];
        const r = Math.max(0.5, (el.tool === "highlighter" ? el.size * 3.0 : el.size) * 0.5);
        parts.push(
          `<circle cx="${(el.x + px).toFixed(1)}" cy="${(el.y + py).toFixed(1)}" r="${r.toFixed(1)}" fill="${escapeAttr(el.color)}" opacity="${el.opacity}"${transform}/>`,
        );
      } else {
        const d = el.points
          .map(([px, py], i) => `${i === 0 ? "M" : "L"}${(el.x + px).toFixed(1)},${(el.y + py).toFixed(1)}`)
          .join(" ");
        parts.push(
          `<path d="${d}" fill="none" stroke="${escapeAttr(el.color)}" stroke-width="${el.size}" stroke-linecap="round" stroke-linejoin="round" opacity="${el.opacity}"${transform}/>`,
        );
      }
    } else if (el.type === "shape") {
      const fill = el.fillColor && el.fillColor !== "transparent" ? escapeAttr(el.fillColor) : "none";
      const stroke = el.strokeWidth > 0 ? escapeAttr(el.strokeColor) : "none";
      const dashAttr =
        el.dash === "dashed"
          ? ' stroke-dasharray="6 4"'
          : el.dash === "dotted"
            ? ' stroke-dasharray="1.5 3"'
            : "";
      if (el.kind === "ellipse") {
        parts.push(
          `<ellipse cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" rx="${(el.w / 2).toFixed(1)}" ry="${(el.h / 2).toFixed(1)}" fill="${fill}" stroke="${stroke}" stroke-width="${el.strokeWidth}"${dashAttr}${transform}/>`,
        );
      } else if (el.kind === "diamond") {
        const pts = `${cx.toFixed(1)},${el.y.toFixed(1)} ${(el.x + el.w).toFixed(1)},${cy.toFixed(1)} ${cx.toFixed(1)},${(el.y + el.h).toFixed(1)} ${el.x.toFixed(1)},${cy.toFixed(1)}`;
        parts.push(`<polygon points="${pts}" fill="${fill}" stroke="${stroke}" stroke-width="${el.strokeWidth}"${dashAttr}${transform}/>`);
      } else if (el.kind === "triangle") {
        const pts = `${cx.toFixed(1)},${el.y.toFixed(1)} ${(el.x + el.w).toFixed(1)},${(el.y + el.h).toFixed(1)} ${el.x.toFixed(1)},${(el.y + el.h).toFixed(1)}`;
        parts.push(`<polygon points="${pts}" fill="${fill}" stroke="${stroke}" stroke-width="${el.strokeWidth}"${dashAttr}${transform}/>`);
      } else if (el.kind === "line" || el.kind === "arrow") {
        const resolved = resolveLinePagePoints(doc, el);
        const d = resolved.points.length === 2 && resolved.bendControl
          ? `M${resolved.points[0][0].toFixed(1)},${resolved.points[0][1].toFixed(1)} Q${resolved.bendControl[0].toFixed(1)},${resolved.bendControl[1].toFixed(1)} ${resolved.points[1][0].toFixed(1)},${resolved.points[1][1].toFixed(1)}`
          : resolved.points.map(([px, py], i) => `${i === 0 ? "M" : "L"}${px.toFixed(1)},${py.toFixed(1)}`).join(" ");
        parts.push(`<path d="${d}" fill="none" stroke="${stroke}" stroke-width="${el.strokeWidth}" stroke-linecap="round"${dashAttr}/>`);
        if (el.kind === "arrow" && resolved.points.length >= 2) {
          const tip = resolved.points[resolved.points.length - 1];
          const prev = resolved.points.length === 2 && resolved.bendControl
            ? resolved.bendControl
            : resolved.points[resolved.points.length - 2];
          const angle = Math.atan2(tip[1] - prev[1], tip[0] - prev[0]);
          const headLen = Math.max(10, el.strokeWidth * 4);
          const ax = tip[0] - headLen * Math.cos(angle - Math.PI / 6);
          const ay = tip[1] - headLen * Math.sin(angle - Math.PI / 6);
          const bx = tip[0] - headLen * Math.cos(angle + Math.PI / 6);
          const by = tip[1] - headLen * Math.sin(angle + Math.PI / 6);
          parts.push(
            `<path d="M${ax.toFixed(1)},${ay.toFixed(1)} L${tip[0].toFixed(1)},${tip[1].toFixed(1)} L${bx.toFixed(1)},${by.toFixed(1)}" fill="none" stroke="${stroke}" stroke-width="${el.strokeWidth}" stroke-linecap="round" stroke-linejoin="round"/>`,
          );
        }
      } else {
        parts.push(
          `<rect x="${el.x.toFixed(1)}" y="${el.y.toFixed(1)}" width="${el.w.toFixed(1)}" height="${el.h.toFixed(1)}" rx="6" fill="${fill}" stroke="${stroke}" stroke-width="${el.strokeWidth}"${dashAttr}${transform}/>`,
        );
      }
      if (el.label) {
        const label = escapeXml(elementPlainText(el).slice(0, 120));
        if (label) {
          const fontSize = el.fontSize ?? 15;
          const labelColor = el.kind === "sticky" ? "#1e293b" : escapeAttr(el.strokeColor);
          parts.push(
            `<text x="${cx.toFixed(1)}" y="${(cy + fontSize * 0.35).toFixed(1)}" text-anchor="middle" fill="${labelColor}" font-family="system-ui, sans-serif" font-size="${fontSize}"${transform}>${label}</text>`,
          );
        }
      }
    } else if (el.type === "table") {
      const rows = el.cells.length;
      const cols = el.cells[0]?.length ?? 1;
      const cellW = el.w / cols;
      const cellH = el.h / rows;
      parts.push(`<g${transform}>`);
      parts.push(
        `<rect x="${el.x.toFixed(1)}" y="${el.y.toFixed(1)}" width="${el.w.toFixed(1)}" height="${el.h.toFixed(1)}" fill="#ffffff" stroke="#cbd5e1" stroke-width="1"/>`,
      );
      if (el.headerRow && rows > 0) {
        parts.push(
          `<rect x="${el.x.toFixed(1)}" y="${el.y.toFixed(1)}" width="${el.w.toFixed(1)}" height="${cellH.toFixed(1)}" fill="#f1f5f9"/>`,
        );
      }
      for (let r = 1; r < rows; r += 1) {
        const y = (el.y + r * cellH).toFixed(1);
        parts.push(`<line x1="${el.x.toFixed(1)}" y1="${y}" x2="${(el.x + el.w).toFixed(1)}" y2="${y}" stroke="#cbd5e1" stroke-width="0.75"/>`);
      }
      for (let c = 1; c < cols; c += 1) {
        const x = (el.x + c * cellW).toFixed(1);
        parts.push(`<line x1="${x}" y1="${el.y.toFixed(1)}" x2="${x}" y2="${(el.y + el.h).toFixed(1)}" stroke="#cbd5e1" stroke-width="0.75"/>`);
      }
      for (let r = 0; r < rows; r += 1) {
        for (let c = 0; c < cols; c += 1) {
          const text = escapeXml((el.cells[r]?.[c] ?? "").slice(0, 60));
          if (text) {
            parts.push(
              `<text x="${(el.x + c * cellW + 6).toFixed(1)}" y="${(el.y + r * cellH + cellH * 0.64).toFixed(1)}" fill="${escapeAttr(el.color)}" font-family="system-ui, sans-serif" font-size="13">${text}</text>`,
            );
          }
        }
      }
      parts.push("</g>");
    } else if (el.type === "image") {
      parts.push(
        `<rect x="${el.x.toFixed(1)}" y="${el.y.toFixed(1)}" width="${el.w.toFixed(1)}" height="${el.h.toFixed(1)}" fill="#f1f5f9" stroke="#cbd5e1" stroke-width="1" opacity="${el.opacity}"${transform}/>`,
      );
    } else if (el.type === "text") {
      const text = escapeXml(elementPlainText(el).slice(0, 200));
      if (text) {
        parts.push(
          `<text x="${el.x.toFixed(1)}" y="${(el.y + el.fontSize).toFixed(1)}" fill="${escapeAttr(el.color)}" font-family="system-ui, sans-serif" font-size="${el.fontSize}"${transform}>${text}</text>`,
        );
      }
    }
  }

  parts.push("</svg>");
  return parts.join("");
}

function escapeXml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeAttr(value: string): string {
  return escapeXml(value).replace(/"/g, "&quot;");
}
