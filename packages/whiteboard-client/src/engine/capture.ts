import type { BoardDocument, PageRecord, Rect } from "@orbmeet/whiteboard-core/document";
import { renderDomElementsFallbackToCanvas, renderStaticPageCanvas } from "./renderer.ts";

/**
 * Composite a whiteboard page (Canvas2D ink/shapes/images + DOM KaTeX text &
 * tables) onto an offscreen canvas. Attempts crisp SVG `<foreignObject>`
 * capture of the live DOM overlay first and falls back to Canvas2D text/table
 * rendering if the browser taints or rejects foreignObject drawing.
 */
export async function compositePageToCanvas(options: {
  doc: BoardDocument;
  page: PageRecord;
  resolveImage: (src: string) => HTMLImageElement | null;
  staticCanvas?: HTMLCanvasElement | null;
  domOverlay?: HTMLElement | null;
  cropRect?: Rect;
  scale?: number;
}): Promise<HTMLCanvasElement> {
  const { doc, page, resolveImage, staticCanvas, domOverlay, cropRect } = options;
  const scale = options.scale ?? 1.5;
  const srcX = cropRect ? Math.max(0, cropRect.x) : 0;
  const srcY = cropRect ? Math.max(0, cropRect.y) : 0;
  const srcW = cropRect ? Math.max(1, Math.min(page.width - srcX, cropRect.w)) : page.width;
  const srcH = cropRect ? Math.max(1, Math.min(page.height - srcY, cropRect.h)) : page.height;

  const out = document.createElement("canvas");
  out.width = Math.max(1, Math.round(srcW * scale));
  out.height = Math.max(1, Math.round(srcH * scale));
  const ctx = out.getContext("2d");
  if (!ctx) return out;

  // 1. Paint Canvas2D content
  if (staticCanvas && staticCanvas.width > 0 && staticCanvas.height > 0) {
    const sx = (srcX / page.width) * staticCanvas.width;
    const sy = (srcY / page.height) * staticCanvas.height;
    const sw = (srcW / page.width) * staticCanvas.width;
    const sh = (srcH / page.height) * staticCanvas.height;
    ctx.drawImage(staticCanvas, sx, sy, sw, sh, 0, 0, out.width, out.height);
  } else {
    ctx.save();
    ctx.scale(scale, scale);
    ctx.translate(-srcX, -srcY);
    renderStaticPageCanvas(ctx, { doc, page, resolveImage });
    ctx.restore();
  }

  // 2. Paint DOM overlay (KaTeX math + tables)
  let drewDom = false;
  if (domOverlay && domOverlay.childElementCount > 0) {
    drewDom = await tryDrawDomOverlay(ctx, domOverlay, page, srcX, srcY, srcW, srcH, out.width, out.height);
  }
  if (!drewDom) {
    ctx.save();
    ctx.scale(scale, scale);
    ctx.translate(-srcX, -srcY);
    renderDomElementsFallbackToCanvas(ctx, doc, page);
    ctx.restore();
  }

  return out;
}

function collectDocumentStylesForSvg(): string | null {
  if (typeof document === "undefined" || !document.styleSheets) return null;
  const rules: string[] = [];
  for (const sheet of Array.from(document.styleSheets)) {
    let cssRules: CSSRuleList;
    try {
      cssRules = sheet.cssRules;
    } catch {
      continue;
    }
    for (const rule of Array.from(cssRules)) {
      const text = rule.cssText;
      // External @font-face / @import URLs cannot be fetched inside an isolated SVG blob.
      if (/^@(?:font-face|import)\b/i.test(text)) continue;
      rules.push(text);
    }
  }
  if (rules.length === 0) return null;
  // Escape closing `</style` sequence so inline CSS cannot break XML parsing.
  return rules.join("\n").replace(/<\/style/gi, "<\\/style");
}

async function tryDrawDomOverlay(
  ctx: CanvasRenderingContext2D,
  domOverlay: HTMLElement,
  page: PageRecord,
  srcX: number,
  srcY: number,
  srcW: number,
  srcH: number,
  destW: number,
  destH: number,
): Promise<boolean> {
  try {
    // StyleX & KaTeX rely on stylesheet rules for positioning, dimensions, and
    // layout; without inlined CSS every element collapses unstyled to (0, 0).
    const css = collectDocumentStylesForSvg();
    if (!css) return false;
    const serialized = new XMLSerializer().serializeToString(domOverlay);
    const svg = [
      `<svg xmlns="http://www.w3.org/2000/svg" width="${page.width}" height="${page.height}" viewBox="0 0 ${page.width} ${page.height}">`,
      `<foreignObject x="0" y="0" width="${page.width}" height="${page.height}">`,
      `<div xmlns="http://www.w3.org/1999/xhtml" style="position:relative;width:${page.width}px;height:${page.height}px;font-family:system-ui,-apple-system,sans-serif;">`,
      `<style>${css}</style>`,
      serialized,
      `</div>`,
      `</foreignObject>`,
      `</svg>`,
    ].join("");
    const blob = new Blob([svg], { type: "image/svg+xml;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error("foreignObject render failed"));
        el.src = url;
      });
      // Probe canvas taint on a disposable 1×1 scratch canvas BEFORE touching `ctx`,
      // so Safari foreignObject taint never poisons the main output canvas before fallback!
      const probe = document.createElement("canvas");
      probe.width = 1;
      probe.height = 1;
      const probeCtx = probe.getContext("2d");
      if (!probeCtx) return false;
      probeCtx.drawImage(img, 0, 0, 1, 1);
      probeCtx.getImageData(0, 0, 1, 1);

      ctx.drawImage(img, srcX, srcY, srcW, srcH, 0, 0, destW, destH);
      return true;
    } finally {
      URL.revokeObjectURL(url);
    }
  } catch {
    return false;
  }
}
