import { spawn } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PDF_MAX_IMPORT_PAGES, PDF_MAX_RENDER_PAGES } from "@orbmeet/whiteboard-core/pdf-geometry";

export interface RasterizedPage {
  pageNumber: number;
  png: Uint8Array;
  width: number;
  height: number;
}

const RENDER_DPI = 144;
const RENDER_MAX_PIXEL_DIM = 2_400;
/** Strictly below Worker's 120s sidecar timeout so PNG uploads finish cleanly without stranding orphans. */
const RENDER_TIMEOUT_MS = 90_000;
const MAX_STDIO_CHARS = 256 * 1024;
const MAX_WEBP_DIMENSION = 8_192;
const MAX_WEBP_PIXELS = 25_000_000;

/** Parse WebP container header (VP8 / VP8L / VP8X) to reject decompression bombs before spawning dwebp. */
function readWebpDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.byteLength < 30) return null;
  // RIFF....WEBP
  if (
    bytes[0] !== 0x52 || bytes[1] !== 0x49 || bytes[2] !== 0x46 || bytes[3] !== 0x46
    || bytes[8] !== 0x57 || bytes[9] !== 0x45 || bytes[10] !== 0x42 || bytes[11] !== 0x50
  ) {
    return null;
  }
  const chunk = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (chunk === "VP8X") {
    const width = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
    const height = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
    return { width, height };
  }
  if (chunk === "VP8L" && bytes[20] === 0x2f) {
    const bits = view.getUint32(21, true);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >>> 14) & 0x3fff) + 1;
    return { width, height };
  }
  if (chunk === "VP8 " && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
    const width = view.getUint16(26, true) & 0x3fff;
    const height = view.getUint16(28, true) & 0x3fff;
    return { width, height };
  }
  return null;
}

/** Read PNG dimensions from the IHDR chunk (bytes 16..23). */
function readPngDimensions(png: Uint8Array): { width: number; height: number } {
  if (png.byteLength < 24) return { width: 1200, height: 900 };
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  return {
    width: view.getUint32(16, false),
    height: view.getUint32(20, false),
  };
}

async function runCommand(
  binary: string,
  args: string[],
  timeoutMs = RENDER_TIMEOUT_MS,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = spawn(binary, args, { stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  proc.stdout.setEncoding("utf8");
  proc.stderr.setEncoding("utf8");
  proc.stdout.on("data", (chunk: string) => {
    if (stdout.length < MAX_STDIO_CHARS) {
      stdout += chunk.slice(0, MAX_STDIO_CHARS - stdout.length);
    }
  });
  proc.stderr.on("data", (chunk: string) => {
    if (stderr.length < MAX_STDIO_CHARS) {
      stderr += chunk.slice(0, MAX_STDIO_CHARS - stderr.length);
    }
  });

  const timer = setTimeout(() => proc.kill("SIGKILL"), timeoutMs);
  try {
    const code = await new Promise<number>((resolve) => {
      proc.once("error", (err) => {
        if (stderr.length < MAX_STDIO_CHARS) {
          stderr += String(err).slice(0, MAX_STDIO_CHARS - stderr.length);
        }
        resolve(1);
      });
      proc.once("close", (exitCode) => {
        resolve(exitCode ?? 1);
      });
    });
    return { code, stdout, stderr };
  } finally {
    clearTimeout(timer);
  }
}

async function runMutool(args: string[], timeoutMs = RENDER_TIMEOUT_MS): Promise<{ code: number; stdout: string; stderr: string }> {
  return runCommand("mutool", args, timeoutMs);
}

/** Rasterize a 1-based inclusive page range of a PDF buffer into PNGs via MuPDF. */
export async function rasterizePdfPages(
  pdfBytes: Uint8Array,
  options: { startPage?: number; endPage?: number } = {},
): Promise<{ totalPages: number; pages: RasterizedPage[] }> {
  const workDir = await mkdtemp(join(tmpdir(), "pdf-render-"));
  try {
    const inputPath = join(workDir, "input.pdf");
    await writeFile(inputPath, pdfBytes);

    const info = await runMutool(["show", inputPath, "trailer/Root/Pages/Count"], 15_000);
    const totalPages = Number(info.stdout.trim());
    if (info.code !== 0 || !Number.isSafeInteger(totalPages) || totalPages < 1) {
      throw new Error("Could not determine PDF page count");
    }
    // Whole-document imports must fit before rendering or uploading any page.
    if (options.startPage === undefined && options.endPage === undefined && totalPages > PDF_MAX_IMPORT_PAGES) {
      return { totalPages, pages: [] };
    }

    const start = Math.max(1, options.startPage ?? 1);
    const end = Math.min(totalPages, options.endPage ?? totalPages, start + PDF_MAX_RENDER_PAGES - 1);
    if (start > end) {
      return { totalPages, pages: [] };
    }

    const outPattern = join(workDir, "page-%d.png");
    const render = await runMutool([
      "draw",
      "-F", "png",
      "-r", String(RENDER_DPI),
      "-w", String(RENDER_MAX_PIXEL_DIM),
      "-h", String(RENDER_MAX_PIXEL_DIM),
      "-o", outPattern,
      inputPath,
      `${start}-${end}`,
    ]);
    if (render.code !== 0) {
      throw new Error(`mutool draw failed (${render.code}): ${render.stderr.slice(0, 300)}`);
    }

    const files = await readdir(workDir);
    const matched = files
      .map((name) => {
        const m = /^page-(\d+)\.png$/.exec(name);
        return m ? { name, pageNumber: Number(m[1]) } : null;
      })
      .filter((entry): entry is { name: string; pageNumber: number } => entry !== null)
      .sort((a, b) => a.pageNumber - b.pageNumber);

    const pages: RasterizedPage[] = [];
    for (const file of matched) {
      const png = new Uint8Array(await readFile(join(workDir, file.name)));
      const { width, height } = readPngDimensions(png);
      pages.push({ pageNumber: file.pageNumber, png, width, height });
    }
    return { totalPages, pages };
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

/**
 * Transcode GIF / WebP raster images into PNG bytes so `pdf-lib` can embed
 * every image format accepted by whiteboard uploads.
 */
export async function transcodeImageToPng(
  bytes: Uint8Array,
  extension: "gif" | "webp",
): Promise<Uint8Array | null> {
  let dwebpResizeArgs: string[] = [];
  if (extension === "webp") {
    const dims = readWebpDimensions(bytes);
    if (
      !dims
      || dims.width < 1
      || dims.height < 1
      || dims.width > MAX_WEBP_DIMENSION
      || dims.height > MAX_WEBP_DIMENSION
      || dims.width * dims.height > MAX_WEBP_PIXELS
    ) {
      return null;
    }
    if (dims.width > RENDER_MAX_PIXEL_DIM || dims.height > RENDER_MAX_PIXEL_DIM) {
      const scale = Math.min(RENDER_MAX_PIXEL_DIM / dims.width, RENDER_MAX_PIXEL_DIM / dims.height);
      dwebpResizeArgs = [
        "-resize",
        String(Math.max(1, Math.round(dims.width * scale))),
        String(Math.max(1, Math.round(dims.height * scale))),
      ];
    }
  }
  const workDir = await mkdtemp(join(tmpdir(), "img-convert-"));
  try {
    const inputPath = join(workDir, `input.${extension}`);
    const outPath = join(workDir, "out.png");
    await writeFile(inputPath, bytes);
    const res = extension === "webp"
      ? await runCommand("dwebp", [...dwebpResizeArgs, inputPath, "-o", outPath], 30_000)
      : await runMutool(
          [
            "draw",
            "-F", "png",
            "-w", String(RENDER_MAX_PIXEL_DIM),
            "-h", String(RENDER_MAX_PIXEL_DIM),
            "-o", outPath,
            inputPath,
            "1",
          ],
          30_000,
        );
    if (res.code !== 0) return null;
    return new Uint8Array(await readFile(outPath));
  } catch {
    return null;
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}
