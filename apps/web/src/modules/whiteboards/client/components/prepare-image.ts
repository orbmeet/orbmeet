const DIRECT_ALLOWED_MIME = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

const EXT_BY_MIME: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

/** 2× Retina for a 1200px logical whiteboard page — crisp text & diagrams, ~10–20× smaller than raw screenshots. */
const MAX_IMAGE_EDGE_PX = 2_400;
/** Re-encode PNGs larger than this to WebP (kept only if smaller). */
const PNG_COMPRESS_THRESHOLD_BYTES = 220 * 1024;
const WEBP_QUALITY = 0.86;

export interface PreparedWhiteboardImage {
  blob: Blob;
  filename: string;
  mimeType: string;
  width: number;
  height: number;
}

function swapExtension(filename: string, ext: string): string {
  const cleaned = filename.trim() || `image.${ext}`;
  const dot = cleaned.lastIndexOf(".");
  if (dot > 0 && dot > cleaned.length - 8) {
    return `${cleaned.slice(0, dot)}.${ext}`;
  }
  return `${cleaned}.${ext}`;
}

interface DecodedSource {
  width: number;
  height: number;
  draw: (ctx: CanvasRenderingContext2D, w: number, h: number) => void;
  close: () => void;
}

async function decodeImage(blob: Blob): Promise<DecodedSource | null> {
  if (typeof createImageBitmap === "function") {
    try {
      const bmp = await createImageBitmap(blob);
      if (bmp.width > 0 && bmp.height > 0) {
        return {
          width: bmp.width,
          height: bmp.height,
          draw: (ctx, w, h) => ctx.drawImage(bmp, 0, 0, w, h),
          close: () => bmp.close(),
        };
      }
      bmp.close();
    } catch {
      // Fall back to HTMLImageElement below (handles SVG / Safari edge cases).
    }
  }

  if (typeof Image === "undefined" || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
    return null;
  }

  return new Promise((resolve) => {
    const objectUrl = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      const width = img.naturalWidth || img.width;
      const height = img.naturalHeight || img.height;
      if (width > 0 && height > 0) {
        resolve({
          width,
          height,
          draw: (ctx, w, h) => ctx.drawImage(img, 0, 0, w, h),
          close: () => URL.revokeObjectURL(objectUrl),
        });
      } else {
        URL.revokeObjectURL(objectUrl);
        resolve(null);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      resolve(null);
    };
    img.src = objectUrl;
  });
}

function canvasToBlob(canvas: HTMLCanvasElement, mimeType: string, quality?: number): Promise<Blob | null> {
  return new Promise((resolve) => {
    try {
      canvas.toBlob((out) => resolve(out), mimeType, quality);
    } catch {
      resolve(null);
    }
  });
}

/**
 * Prepares a pasted, dropped, or uploaded image for fast whiteboard upload:
 * - Reads authoritative natural dimensions (with `<img>` fallback for Safari/SVG).
 * - Preserves `image/gif` untouched so animations survive.
 * - Downscales oversized screenshots (>2400px) and transcodes bulky PNGs or
 *   non-standard clipboard formats (TIFF/HEIC/BMP/SVG) to WebP (with PNG fallback).
 */
export async function prepareImageForWhiteboard(
  blob: Blob,
  rawFileName = "image.png",
): Promise<PreparedWhiteboardImage> {
  const originalMime = (blob.type || "").split(";")[0]?.trim().toLowerCase() ?? "";
  const decoded = await decodeImage(blob);

  if (!decoded) {
    const fallbackMime = DIRECT_ALLOWED_MIME.has(originalMime) ? originalMime : "image/png";
    const ext = EXT_BY_MIME[fallbackMime] ?? "png";
    return {
      blob: blob.type === fallbackMime ? blob : new Blob([blob], { type: fallbackMime }),
      filename: swapExtension(rawFileName, ext),
      mimeType: fallbackMime,
      width: 800,
      height: 600,
    };
  }

  try {
    const { width, height } = decoded;

    // Preserve GIFs untouched so animated GIFs keep their frames.
    if (originalMime === "image/gif") {
      return {
        blob,
        filename: swapExtension(rawFileName, "gif"),
        mimeType: "image/gif",
        width,
        height,
      };
    }

    const longEdge = Math.max(width, height);
    const needsResize = longEdge > MAX_IMAGE_EDGE_PX;
    const unsupportedFormat = !DIRECT_ALLOWED_MIME.has(originalMime);
    const shouldCompressPng = originalMime === "image/png" && blob.size > PNG_COMPRESS_THRESHOLD_BYTES;

    if (!needsResize && !unsupportedFormat && !shouldCompressPng) {
      const ext = EXT_BY_MIME[originalMime] ?? "png";
      return {
        blob,
        filename: swapExtension(rawFileName, ext),
        mimeType: originalMime,
        width,
        height,
      };
    }

    if (typeof document === "undefined") {
      const mime = DIRECT_ALLOWED_MIME.has(originalMime) ? originalMime : "image/png";
      return {
        blob,
        filename: swapExtension(rawFileName, EXT_BY_MIME[mime] ?? "png"),
        mimeType: mime,
        width,
        height,
      };
    }

    const scale = needsResize ? MAX_IMAGE_EDGE_PX / longEdge : 1;
    const targetW = Math.max(1, Math.round(width * scale));
    const targetH = Math.max(1, Math.round(height * scale));

    const canvas = document.createElement("canvas");
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      const mime = DIRECT_ALLOWED_MIME.has(originalMime) ? originalMime : "image/png";
      return {
        blob,
        filename: swapExtension(rawFileName, EXT_BY_MIME[mime] ?? "png"),
        mimeType: mime,
        width,
        height,
      };
    }
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    decoded.draw(ctx, targetW, targetH);

    // Prefer WebP (fast, crisp, lossless-like quality for diagrams & screenshots),
    // falling back to PNG if the browser's canvas doesn't support WebP output.
    let encoded = await canvasToBlob(canvas, "image/webp", WEBP_QUALITY);
    if (!encoded || encoded.type !== "image/webp") {
      encoded = await canvasToBlob(canvas, "image/png");
    }

    // Keep the re-encoded version if it's required (resize or unsupported format)
    // OR if it actually saved meaningful bytes.
    if (encoded && (needsResize || unsupportedFormat || encoded.size < blob.size * 0.92)) {
      const outMime = DIRECT_ALLOWED_MIME.has(encoded.type) ? encoded.type : "image/png";
      const ext = EXT_BY_MIME[outMime] ?? "png";
      return {
        blob: encoded,
        filename: swapExtension(rawFileName, ext),
        mimeType: outMime,
        width: targetW,
        height: targetH,
      };
    }

    const mime = DIRECT_ALLOWED_MIME.has(originalMime) ? originalMime : "image/png";
    return {
      blob,
      filename: swapExtension(rawFileName, EXT_BY_MIME[mime] ?? "png"),
      mimeType: mime,
      width,
      height,
    };
  } finally {
    decoded.close();
  }
}
