import {
  elementPlainText,
  pageElements,
  type BoardDocument,
  type PageRecord,
} from "@orbmeet/whiteboard-core/document";
import { isDarkPageBackground } from "@orbmeet/whiteboard-core/page-background";
import { resolveLinePagePoints } from "./pdf-export.ts";

function escapeXml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeAttr(value: string): string {
  return escapeXml(value).replace(/"/g, "&quot;");
}

/** Render a page of a `BoardDocument` to a compact, crisp SVG preview thumbnail. */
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
