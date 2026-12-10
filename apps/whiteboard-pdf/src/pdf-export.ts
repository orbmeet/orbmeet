import {
  elementPlainText,
  pageElements,
  type BoardDocument,
  type BoardElement,
  type PageRecord,
} from "@orbmeet/whiteboard-core/document";
import { isDarkPageBackground } from "@orbmeet/whiteboard-core/page-background";
import { PDF_A4_WIDTH_PT } from "@orbmeet/whiteboard-core/pdf-geometry";
import { PDFDocument, rgb, StandardFonts, type RGB } from "pdf-lib";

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

/**
 * Render a `BoardDocument` directly into a clean vector + embedded-image PDF
 * without mounting a browser DOM.
 */
export async function exportBoardDocumentToPdf(
  doc: BoardDocument,
  resolveAssetBytes: (src: string) => Promise<{ bytes: Uint8Array; mimeType: string } | null>,
): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);

  for (const page of doc.pages) {
    const scale = PDF_A4_WIDTH_PT / page.width;
    const pdfWidth = PDF_A4_WIDTH_PT;
    const pdfHeight = page.height * scale;
    const pdfPage = pdf.addPage([pdfWidth, pdfHeight]);

    // Page background
    const dark = isDarkPageBackground(page.background);
    pdfPage.drawRectangle({
      x: 0,
      y: 0,
      width: pdfWidth,
      height: pdfHeight,
      color: dark ? rgb(0.07, 0.07, 0.08) : rgb(1, 1, 1),
    });

    const toPdfX = (x: number) => x * scale;
    const toPdfY = (y: number) => pdfHeight - y * scale;

    for (const el of pageElements(doc, page.id)) {
      await drawElementOnPdfPage(pdf, pdfPage, el, doc, scale, toPdfX, toPdfY, font, resolveAssetBytes);
    }
  }

  return pdf.save();
}

async function drawElementOnPdfPage(
  pdf: PDFDocument,
  pdfPage: ReturnType<PDFDocument["addPage"]>,
  el: BoardElement,
  doc: BoardDocument,
  scale: number,
  toPdfX: (x: number) => number,
  toPdfY: (y: number) => number,
  font: Awaited<ReturnType<PDFDocument["embedFont"]>>,
  resolveAssetBytes: (src: string) => Promise<{ bytes: Uint8Array; mimeType: string } | null>,
): Promise<void> {
  switch (el.type) {
    case "image": {
      const asset = doc.assets[el.assetId];
      if (!asset) return;
      const loaded = await resolveAssetBytes(asset.src);
      if (!loaded) return;
      try {
        const embedded = loaded.mimeType.includes("png")
          ? await pdf.embedPng(loaded.bytes)
          : await pdf.embedJpg(loaded.bytes);
        pdfPage.drawImage(embedded, {
          x: toPdfX(el.x),
          y: toPdfY(el.y + el.h),
          width: el.w * scale,
          height: el.h * scale,
          opacity: el.opacity,
        });
      } catch {
        // Unsupported image format (e.g. WebP) skipped cleanly
      }
      return;
    }

    case "stroke": {
      const color = hexToRgb(el.color);
      const thickness = Math.max(0.5, el.size * scale);
      for (let i = 1; i < el.points.length; i += 1) {
        const p0 = el.points[i - 1];
        const p1 = el.points[i];
        pdfPage.drawLine({
          start: { x: toPdfX(el.x + p0[0]), y: toPdfY(el.y + p0[1]) },
          end: { x: toPdfX(el.x + p1[0]), y: toPdfY(el.y + p1[1]) },
          thickness,
          color,
          opacity: el.opacity,
        });
      }
      return;
    }

    case "shape": {
      const borderColor = hexToRgb(el.strokeColor);
      const hasFill = el.fillColor !== "" && el.fillColor !== "transparent";
      const fillColor = hasFill ? hexToRgb(el.fillColor) : undefined;
      if (el.kind === "line" || el.kind === "arrow") {
        const pts = el.points ?? [[0, 0], [el.w, el.h]];
        for (let i = 1; i < pts.length; i += 1) {
          const p0 = pts[i - 1];
          const p1 = pts[i];
          pdfPage.drawLine({
            start: { x: toPdfX(el.x + p0[0]), y: toPdfY(el.y + p0[1]) },
            end: { x: toPdfX(el.x + p1[0]), y: toPdfY(el.y + p1[1]) },
            thickness: Math.max(0.75, el.strokeWidth * scale),
            color: borderColor,
            opacity: el.opacity,
          });
        }
      } else if (el.kind === "ellipse") {
        pdfPage.drawEllipse({
          x: toPdfX(el.x + el.w / 2),
          y: toPdfY(el.y + el.h / 2),
          xScale: (el.w / 2) * scale,
          yScale: (el.h / 2) * scale,
          borderColor,
          borderWidth: el.strokeWidth * scale,
          ...(fillColor ? { color: fillColor } : {}),
          opacity: el.opacity,
        });
      } else {
        pdfPage.drawRectangle({
          x: toPdfX(el.x),
          y: toPdfY(el.y + el.h),
          width: el.w * scale,
          height: el.h * scale,
          borderColor,
          borderWidth: el.strokeWidth * scale,
          ...(fillColor ? { color: fillColor } : {}),
          opacity: el.opacity,
        });
      }
      const label = elementPlainText(el);
      if (label) {
        const safeText = sanitizeWinAnsi(label);
        if (safeText) {
          pdfPage.drawText(safeText, {
            x: toPdfX(el.x + 8),
            y: toPdfY(el.y + el.h / 2),
            size: Math.max(8, (el.fontSize ?? 16) * scale),
            font,
            color: borderColor,
          });
        }
      }
      return;
    }

    case "text": {
      const text = sanitizeWinAnsi(elementPlainText(el));
      if (!text) return;
      const size = Math.max(8, el.fontSize * scale);
      const color = hexToRgb(el.color);
      const lines = text.split("\n");
      for (let i = 0; i < lines.length; i += 1) {
        pdfPage.drawText(lines[i], {
          x: toPdfX(el.x),
          y: toPdfY(el.y + (i + 1) * (el.fontSize * 1.35)),
          size,
          font,
          color,
        });
      }
      return;
    }

    case "table": {
      const rows = el.cells.length;
      const cols = el.cells[0]?.length ?? 1;
      const cellW = el.w / cols;
      const cellH = el.h / rows;
      const border = hexToRgb(el.color);
      pdfPage.drawRectangle({
        x: toPdfX(el.x),
        y: toPdfY(el.y + el.h),
        width: el.w * scale,
        height: el.h * scale,
        borderColor: border,
        borderWidth: Math.max(0.5, scale),
        color: rgb(1, 1, 1),
      });
      for (let r = 0; r < rows; r += 1) {
        for (let c = 0; c < cols; c += 1) {
          const text = sanitizeWinAnsi(el.cells[r][c] ?? "");
          if (text) {
            pdfPage.drawText(text, {
              x: toPdfX(el.x + c * cellW + 6),
              y: toPdfY(el.y + r * cellH + cellH * 0.65),
              size: Math.max(7, 13 * scale),
              font,
              color: border,
            });
          }
        }
      }
      return;
    }
  }
}

function sanitizeWinAnsi(text: string): string {
  // Standard PDF Helvetica supports basic Latin / WinAnsi; replace unsupported glyphs gracefully
  return text.replace(/[^\x20-\x7E\xA0-\xFF\n]/g, " ");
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
    if (el.type === "stroke" && el.points.length > 0) {
      const d = el.points
        .map(([px, py], i) => `${i === 0 ? "M" : "L"}${(el.x + px).toFixed(1)},${(el.y + py).toFixed(1)}`)
        .join(" ");
      parts.push(
        `<path d="${d}" fill="none" stroke="${escapeAttr(el.color)}" stroke-width="${el.size}" stroke-linecap="round" stroke-linejoin="round" opacity="${el.opacity}"/>`,
      );
    } else if (el.type === "shape") {
      const fill = el.fillColor && el.fillColor !== "transparent" ? escapeAttr(el.fillColor) : "none";
      const stroke = escapeAttr(el.strokeColor);
      if (el.kind === "ellipse") {
        parts.push(
          `<ellipse cx="${(el.x + el.w / 2).toFixed(1)}" cy="${(el.y + el.h / 2).toFixed(1)}" rx="${(el.w / 2).toFixed(1)}" ry="${(el.h / 2).toFixed(1)}" fill="${fill}" stroke="${stroke}" stroke-width="${el.strokeWidth}"/>`,
        );
      } else if (el.kind === "line" || el.kind === "arrow") {
        const pts = el.points ?? [[0, 0], [el.w, el.h]];
        const d = pts.map(([px, py], i) => `${i === 0 ? "M" : "L"}${(el.x + px).toFixed(1)},${(el.y + py).toFixed(1)}`).join(" ");
        parts.push(`<path d="${d}" fill="none" stroke="${stroke}" stroke-width="${el.strokeWidth}" stroke-linecap="round"/>`);
      } else {
        parts.push(
          `<rect x="${el.x.toFixed(1)}" y="${el.y.toFixed(1)}" width="${el.w.toFixed(1)}" height="${el.h.toFixed(1)}" rx="6" fill="${fill}" stroke="${stroke}" stroke-width="${el.strokeWidth}"/>`,
        );
      }
    } else if (el.type === "text") {
      const text = escapeXml(elementPlainText(el).slice(0, 200));
      if (text) {
        parts.push(
          `<text x="${el.x.toFixed(1)}" y="${(el.y + el.fontSize).toFixed(1)}" fill="${escapeAttr(el.color)}" font-family="system-ui, sans-serif" font-size="${el.fontSize}">${text}</text>`,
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
