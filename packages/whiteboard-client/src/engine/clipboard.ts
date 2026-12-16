import {
  elementPlainText,
  type BoardDocument,
  type BoardElement,
  type PageRecord,
} from "@orbmeet/whiteboard-core/document";
import { MAX_RICH_TEXT_CHARS, plainTextToRichText, isValidRichTextDoc } from "@orbmeet/whiteboard-core/math";
import { isDarkPageBackground } from "@orbmeet/whiteboard-core/page-background";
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
  images: Blob[];
  pdfFile?: File;
}

const PREFERRED_IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;
const IMAGE_EXTENSION_RE = /\.(png|jpe?g|webp|gif|bmp|tiff?|heic|heif|avif|svg)$/i;

const EXT_BY_MIME: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/bmp": "bmp",
  "image/tiff": "tiff",
  "image/heic": "heic",
  "image/heif": "heif",
  "image/avif": "avif",
  "image/svg+xml": "svg",
};

export function isImageFile(file: Pick<File, "type" | "name">): boolean {
  const mime = (file.type || "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (mime.startsWith("image/")) return true;
  return IMAGE_EXTENSION_RE.test(file.name);
}

export function isPdfFile(file: Pick<File, "type" | "name">): boolean {
  const mime = (file.type || "").split(";")[0]?.trim().toLowerCase() ?? "";
  return mime === "application/pdf" || /\.pdf$/i.test(file.name);
}

export function pastedImageFilename(blob: Blob): string {
  const mime = (blob.type || "").split(";")[0]?.trim().toLowerCase() ?? "";
  const ext = EXT_BY_MIME[mime] ?? "png";
  return `pasted-image.${ext}`;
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
  const color = isDarkPageBackground(page.background) ? "#f8fafc" : "#0f172a";
  const ok = controller.insertElements([{
    id, type: "text", pageId: page.id, zIndex: controller.topZIndex(page.id),
    ...pastePosition(page, target, w, h), w, h, rotation: 0, locked: false,
    content, color, fontSize: 20, align: "left", autoHeight: true,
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

function pickBestImageType(types: readonly string[]): string | undefined {
  for (const preferred of PREFERRED_IMAGE_TYPES) {
    if (types.includes(preferred)) return preferred;
  }
  return types.find((t) => t.toLowerCase().startsWith("image/"));
}

export function readPasteEvent(data: DataTransfer): ClipboardContent {
  const marker = markerFromHtml(data.getData("text/html"));
  const images: Blob[] = [];
  let pdfFile: File | undefined;

  // Real browsers allocate distinct `File` wrapper instances for `data.items[i].getAsFile()`
  // and `data.files[i]`, so referential `Set<File>` deduplication would add every pasted
  // image twice. Read `data.items` first and fall back to `data.files` only when `items`
  // yielded no files.
  let sawItemFile = false;
  for (const item of Array.from(data.items ?? [])) {
    const file = typeof item.getAsFile === "function" ? item.getAsFile() : null;
    if (!file) continue;
    sawItemFile = true;
    if (isPdfFile(file)) {
      pdfFile ??= file;
    } else if (item.type.toLowerCase().startsWith("image/") || isImageFile(file)) {
      images.push(file);
    }
  }
  if (!sawItemFile) {
    for (const file of Array.from(data.files ?? [])) {
      if (isPdfFile(file)) {
        pdfFile ??= file;
      } else if (isImageFile(file)) {
        images.push(file);
      }
    }
  }

  return { marker, images, pdfFile, text: data.getData("text/plain") };
}

export async function readSystemClipboard(): Promise<ClipboardContent> {
  if (!navigator.clipboard?.read) {
    if (!navigator.clipboard?.readText) throw new Error("Clipboard unavailable");
    return { images: [], text: await navigator.clipboard.readText() };
  }
  const items = await navigator.clipboard.read();
  let marker: string | undefined;
  let text: string | undefined;
  const images: Blob[] = [];

  for (const item of items) {
    if (!marker && item.types.includes("text/html")) {
      const html = await item.getType("text/html").then((blob) => blob.text()).catch(() => "");
      marker = markerFromHtml(html);
    }
    const imageType = pickBestImageType(item.types);
    if (imageType) {
      images.push(await item.getType(imageType));
      continue;
    }
    if (!text && item.types.includes("text/plain")) {
      text = await (await item.getType("text/plain")).text();
    }
  }

  return { marker, images, text };
}
