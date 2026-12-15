import {
  elementPlainText,
  type BoardDocument,
  type BoardElement,
  type PageRecord,
} from "@orbmeet/whiteboard-core/document";
import { MAX_RICH_TEXT_CHARS, plainTextToRichText, isValidRichTextDoc } from "@orbmeet/whiteboard-core/math";
import type { BoardController } from "./controller.ts";
import { resolveLinePagePoints, selectionBounds } from "./hit-test.ts";
import { drawCanvasElement, renderDomElementsFallbackToCanvas } from "./renderer.ts";

export interface PasteTarget {
  pageId: string;
  x: number;
  y: number;
}

export interface ClipboardContent {
  marker?: string;
  text?: string;
  image?: Blob;
}

export function pastePosition(page: PageRecord, target: PasteTarget, w: number, h: number) {
  return {
    x: Math.max(0, Math.min(page.width - w, target.x - w / 2)),
    y: Math.max(0, Math.min(page.height - h, target.y - h / 2)),
  };
}

export function pasteText(controller: BoardController, text: string, target: PasteTarget): boolean {
  const page = controller.document.pages.find(p => p.id === target.pageId);
  if (!page || !text.trim() || text.length > MAX_RICH_TEXT_CHARS) return false;
  const content = plainTextToRichText(text);
  if (!isValidRichTextDoc(content)) return false;
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const longest = lines.reduce((max, line) => Math.max(max, line.length), 0);
  const w = Math.min(page.width * 0.8, 560, Math.max(160, longest * 11 + 16));
  const rows = lines.reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length * 11 / (w - 12))), 0);
  const h = Math.min(page.height, Math.max(48, rows * 34 + 8));
  const id = `txt_${crypto.randomUUID().slice(0, 12)}`;
  const ok = controller.insertElements([{
    id, type: "text", pageId: page.id, zIndex: controller.topZIndex(page.id),
    ...pastePosition(page, target, w, h), w, h, rotation: 0, locked: false,
    content, color: controller.ui.strokeColor, fontSize: 20, align: "left", autoHeight: true,
  }]);
  if (ok) controller.select([id]);
  return ok;
}

// Render just the selected objects. Cropping the live canvas would include
// unrelated content under the selection, such as a private PDF or other ink.
async function selectionPng(
  doc: BoardDocument,
  elements: readonly BoardElement[],
  resolveImage: (src: string) => HTMLImageElement | null,
): Promise<Blob> {
  const page = doc.pages.find(p => p.id === elements[0]?.pageId);
  const bounds = selectionBounds(elements);
  if (!page || !bounds) throw new Error("Nothing selected");
  let padding = 0;
  let scale = 2;
  const images = new Map<string, HTMLImageElement>();
  for (const el of elements) {
    if (el.type === "stroke") padding = Math.max(padding, el.size);
    if (el.type === "shape") {
      padding = Math.max(padding, el.strokeWidth + 8);
      if (el.kind === "arrow" || el.kind === "line") {
        // A bent or bound line can extend past the element's stored rectangle.
        const { points, bendControl } = resolveLinePagePoints(doc, el);
        if (el.kind === "arrow") padding = Math.max(padding, 14, el.strokeWidth * 5);
        if (bendControl) points.push(bendControl);
        for (const [x, y] of points) {
          const left = Math.min(x, bounds.x);
          const top = Math.min(y, bounds.y);
          bounds.w = Math.max(bounds.x + bounds.w, x) - left;
          bounds.h = Math.max(bounds.y + bounds.h, y) - top;
          bounds.x = left;
          bounds.y = top;
        }
      }
    }
    if (el.type !== "image") continue;
    const asset = doc.assets[el.assetId];
    const image = asset && resolveImage(asset.src);
    if (!image) throw new Error("Image unavailable");
    if (!image.complete || !image.naturalWidth) await image.decode();
    if (!image.naturalWidth) throw new Error("Image unavailable");
    images.set(asset.src, image);
    if (elements.length === 1) scale = image.naturalWidth / Math.max(1, el.w);
  }
  const width = bounds.w + 2 * padding;
  const height = bounds.h + 2 * padding;
  scale = Math.min(scale, 4096 / Math.max(width, height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.ceil(width * scale));
  canvas.height = Math.max(1, Math.ceil(height * scale));
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas unavailable");
  ctx.scale(scale, scale);
  ctx.translate(padding - bounds.x, padding - bounds.y);
  for (const el of elements) drawCanvasElement(ctx, doc, el, src => images.get(src) ?? null);
  const selected = Object.fromEntries(elements.map(el => [el.id, el]));
  renderDomElementsFallbackToCanvas(ctx, { ...doc, elements: selected }, page);
  return new Promise((resolve, reject) => {
    canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error("PNG encoding failed")), "image/png");
  });
}

// Carry an opaque ID alongside the public text/PNG. Only this board can match
// it to editable objects. Never expose asset URLs or other board metadata.
function markerFromHtml(html: string) {
  return /<(?:span|img)\s[^>]*?data-orbmeet-copy=["']([a-f0-9-]{36})["']/i.exec(html)?.[1];
}

function imageHtml(blob: Blob, marker: string): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Blob([
      `<img data-orbmeet-copy="${marker}" src="${String(reader.result)}">`,
    ], { type: "text/html" }));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

export async function writeSelection(
  doc: BoardDocument,
  elements: readonly BoardElement[],
  resolveImage: (src: string) => HTMLImageElement | null,
  marker: string,
): Promise<void> {
  const clipboard = navigator.clipboard;
  if (elements.every(el => el.type === "text")) {
    const text = elements.map(elementPlainText).join("\n");
    if (!clipboard?.write || typeof ClipboardItem === "undefined") {
      if (!clipboard?.writeText) throw new Error("Clipboard unavailable");
      return clipboard.writeText(text);
    }
    const span = document.createElement("span");
    span.dataset.orbmeetCopy = marker;
    span.style.whiteSpace = "pre-wrap";
    span.textContent = text;
    return clipboard.write([new ClipboardItem({
      "text/plain": new Blob([text], { type: "text/plain" }),
      "text/html": new Blob([span.outerHTML], { type: "text/html" }),
    })]);
  }
  if (!clipboard?.write || typeof ClipboardItem === "undefined") throw new Error("Image copying unavailable");
  // WebKit needs write() during the actual keypress/tap, before encoding completes.
  const png = selectionPng(doc, elements, resolveImage);
  const html = png.then(blob => imageHtml(blob, marker));
  // A rejected write may leave the browser without a consumer for the encoding promises.
  await Promise.all([clipboard.write([new ClipboardItem({ "image/png": png, "text/html": html })]), html]);
}

const IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"];

export function readPasteEvent(data: DataTransfer): ClipboardContent {
  const marker = markerFromHtml(data.getData("text/html"));
  const image = Array.from(data.items ?? []).find(item => IMAGE_TYPES.includes(item.type))?.getAsFile()
    ?? Array.from(data.files ?? []).find(file => IMAGE_TYPES.includes(file.type));
  return { marker, image, text: data.getData("text/plain") };
}

export async function readSystemClipboard(): Promise<ClipboardContent> {
  if (!navigator.clipboard?.read) {
    if (!navigator.clipboard?.readText) throw new Error("Clipboard unavailable");
    return { text: await navigator.clipboard.readText() };
  }
  for (const item of await navigator.clipboard.read()) {
    const html = item.types.includes("text/html")
      ? await item.getType("text/html").then(blob => blob.text()).catch(() => "")
      : "";
    const marker = markerFromHtml(html);
    const type = IMAGE_TYPES.find(t => item.types.includes(t));
    if (type) return { marker, image: await item.getType(type) };
    if (item.types.includes("text/plain")) {
      return { marker, text: await (await item.getType("text/plain")).text() };
    }
  }
  return {};
}
