import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { promisify } from "node:util";
import fontkit from "@pdf-lib/fontkit";
import { degrees, StandardFonts, type PDFDocument, type PDFFont, type PDFPage, type RGB } from "pdf-lib";

const execFileAsync = promisify(execFile);
const MAX_FC_CHARSET_CACHE_ENTRIES = 512;

interface LoadedFont {
  font: PDFFont;
  charset: Set<number>;
}

export interface TextRun {
  text: string;
  font: PDFFont;
  widthPt: number;
}

export interface WrappedLine {
  runs: TextRun[];
  widthPt: number;
}

const FONT_BYTES_CACHE = new Map<string, Uint8Array | null>();
const FC_CHARSET_CACHE = new Map<string, string[]>();
const GRAPHEME_SEGMENTER = new Intl.Segmenter("und", { granularity: "grapheme" });

/**
 * Known single-face `.ttf`/`.otf` font paths across Alpine Linux (our Docker
 * runtime with `font-noto*`, `font-dejavu`, `font-liberation`) and macOS dev.
 */
const STATIC_CANDIDATE_FONTS: Record<"sans" | "sansBold" | "bengali" | "cjk" | "math" | "unicode", readonly string[]> = {
  sans: [
    "/usr/share/fonts/noto/NotoSans-Regular.ttf",
    "/usr/share/fonts/TTF/DejaVuSans.ttf",
    "/usr/share/fonts/dejavu/DejaVuSans.ttf",
    "/usr/share/fonts/liberation/LiberationSans-Regular.ttf",
    "/System/Library/Fonts/Supplemental/Verdana.ttf",
    "/System/Library/Fonts/Supplemental/Arial.ttf",
  ],
  sansBold: [
    "/usr/share/fonts/noto/NotoSans-Bold.ttf",
    "/usr/share/fonts/TTF/DejaVuSans-Bold.ttf",
    "/usr/share/fonts/dejavu/DejaVuSans-Bold.ttf",
    "/usr/share/fonts/liberation/LiberationSans-Bold.ttf",
    "/System/Library/Fonts/Supplemental/Verdana Bold.ttf",
    "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
  ],
  bengali: [
    "/usr/share/fonts/noto/NotoSansBengali-Regular.ttf",
    "/usr/share/fonts/noto/NotoSansBengali-Medium.ttf",
    "/Library/Fonts/Arial Unicode.ttf",
    "/System/Library/Fonts/Supplemental/Arial Unicode.ttf",
  ],
  cjk: [
    "/usr/share/fonts/noto/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/noto/NotoSansJP-Regular.otf",
    "/usr/share/fonts/noto/NotoSansSC-Regular.otf",
    "/Library/Fonts/Arial Unicode.ttf",
    "/System/Library/Fonts/Supplemental/Arial Unicode.ttf",
  ],
  math: [
    "/usr/share/fonts/noto/NotoSansMath-Regular.ttf",
    "/usr/share/fonts/TTF/DejaVuSans.ttf",
    "/usr/share/fonts/dejavu/DejaVuSans.ttf",
    "/Library/Fonts/Arial Unicode.ttf",
    "/System/Library/Fonts/Supplemental/Arial Unicode.ttf",
  ],
  unicode: [
    "/Library/Fonts/Arial Unicode.ttf",
    "/System/Library/Fonts/Supplemental/Arial Unicode.ttf",
    "/usr/share/fonts/noto/NotoSans-Regular.ttf",
    "/usr/share/fonts/TTF/DejaVuSans.ttf",
    "/usr/share/fonts/dejavu/DejaVuSans.ttf",
  ],
};

function isEmbeddableFontPath(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  if (!lower.endsWith(".ttf") && !lower.endsWith(".otf") && !lower.endsWith(".ttc")) return false;
  if (lower.includes("lastresort")) return false;
  return true;
}

/**
 * Extract the first standalone SFNT (`.ttf`/`.otf`) font face from an OpenType
 * TrueType Collection (`.ttc`) buffer so `pdf-lib` / `fontkit` can subset-embed
 * collection fonts (such as Alpine Linux's `NotoSansCJK-Regular.ttc`).
 */
export function extractFirstFontFromTtc(bytes: Uint8Array): Uint8Array | null {
  if (bytes.byteLength < 16) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // Magic tag "ttcf" (0x74746366)
  if (view.getUint32(0, false) !== 0x74746366) return null;
  const numFonts = view.getUint32(8, false);
  if (numFonts === 0 || 12 + numFonts * 4 > bytes.byteLength) return null;

  const dirOffset = view.getUint32(12, false);
  if (dirOffset + 12 > bytes.byteLength) return null;
  const numTables = view.getUint16(dirOffset + 4, false);
  const tableDirEnd = dirOffset + 12 + numTables * 16;
  if (numTables === 0 || tableDirEnd > bytes.byteLength) return null;

  const tables: Array<{ tag: number; checkSum: number; offset: number; length: number }> = [];
  let dataSize = 0;
  for (let i = 0; i < numTables; i += 1) {
    const recOffset = dirOffset + 12 + i * 16;
    const tag = view.getUint32(recOffset, false);
    const checkSum = view.getUint32(recOffset + 4, false);
    const offset = view.getUint32(recOffset + 8, false);
    const length = view.getUint32(recOffset + 12, false);
    if (offset + length > bytes.byteLength) return null;
    tables.push({ tag, checkSum, offset, length });
    dataSize += (length + 3) & ~3;
  }

  const headerSize = 12 + numTables * 16;
  const out = new Uint8Array(headerSize + dataSize);
  const outView = new DataView(out.buffer);
  out.set(bytes.subarray(dirOffset, dirOffset + 12), 0);

  let writeCursor = headerSize;
  for (let i = 0; i < numTables; i += 1) {
    const table = tables[i];
    const recOffset = 12 + i * 16;
    outView.setUint32(recOffset, table.tag, false);
    outView.setUint32(recOffset + 4, table.checkSum, false);
    outView.setUint32(recOffset + 8, writeCursor, false);
    outView.setUint32(recOffset + 12, table.length, false);
    out.set(bytes.subarray(table.offset, table.offset + table.length), writeCursor);
    writeCursor += (table.length + 3) & ~3;
  }
  return out;
}

async function queryFontconfig(pattern: string): Promise<string[]> {
  const cached = FC_CHARSET_CACHE.get(pattern);
  if (cached) {
    // Refresh LRU position
    FC_CHARSET_CACHE.delete(pattern);
    FC_CHARSET_CACHE.set(pattern, cached);
    return cached;
  }
  const found: string[] = [];
  try {
    const { stdout } = await execFileAsync("fc-list", [pattern, "file"], {
      encoding: "utf8",
      timeout: 2_000,
      maxBuffer: 512 * 1024,
    });
    for (const rawLine of stdout.split("\n")) {
      const idx = rawLine.indexOf(":");
      const filePath = (idx >= 0 ? rawLine.slice(0, idx) : rawLine).trim();
      if (filePath && isEmbeddableFontPath(filePath) && !found.includes(filePath)) {
        found.push(filePath);
      }
    }
  } catch {
    // fontconfig unavailable; static paths remain usable
  }
  // Prefer Noto / DejaVu / Arial Unicode over decorative or narrow fallback faces
  found.sort((a, b) => scoreFontPath(b) - scoreFontPath(a));
  if (FC_CHARSET_CACHE.size >= MAX_FC_CHARSET_CACHE_ENTRIES) {
    const oldest = FC_CHARSET_CACHE.keys().next().value;
    if (oldest !== undefined) FC_CHARSET_CACHE.delete(oldest);
  }
  FC_CHARSET_CACHE.set(pattern, found);
  return found;
}

function scoreFontPath(filePath: string): number {
  const lower = filePath.toLowerCase();
  let score = 0;
  if (lower.includes("noto")) score += 50;
  if (lower.includes("regular") || lower.includes("sans")) score += 20;
  if (lower.includes("arial unicode")) score += 40;
  if (lower.includes("dejavu")) score += 30;
  if (lower.includes("liberation")) score += 25;
  if (lower.includes("bold") || lower.includes("italic") || lower.includes("oblique")) score -= 10;
  if (lower.includes("condensed") || lower.includes("narrow")) score -= 15;
  return score;
}

function readFontBytes(filePath: string): Uint8Array | null {
  if (!isEmbeddableFontPath(filePath)) return null;
  if (FONT_BYTES_CACHE.has(filePath)) return FONT_BYTES_CACHE.get(filePath) ?? null;
  try {
    if (!existsSync(filePath)) {
      FONT_BYTES_CACHE.set(filePath, null);
      return null;
    }
    const rawBytes = new Uint8Array(readFileSync(filePath));
    const bytes = filePath.toLowerCase().endsWith(".ttc")
      ? extractFirstFontFromTtc(rawBytes)
      : rawBytes;
    FONT_BYTES_CACHE.set(filePath, bytes);
    return bytes;
  } catch {
    FONT_BYTES_CACHE.set(filePath, null);
    return null;
  }
}

function sanitizeControlChars(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/\t/g, "  ")
    // Strip non-printable ASCII control bytes except newline
    .replace(/[\x00-\x09\x0B-\x1F\x7F]/g, "");
}

function scriptBucketForCodePoint(cp: number): { category: keyof typeof STATIC_CANDIDATE_FONTS; fcQuery: string } {
  if (cp >= 0x0980 && cp <= 0x09ff) return { category: "bengali", fcQuery: ":lang=bn" };
  if (
    (cp >= 0x3000 && cp <= 0x9fff)
    || (cp >= 0xac00 && cp <= 0xd7af)
    || (cp >= 0xf900 && cp <= 0xfaff)
    || (cp >= 0xff00 && cp <= 0xffef)
  ) {
    return { category: "cjk", fcQuery: ":lang=ja" };
  }
  if (
    (cp >= 0x0370 && cp <= 0x03ff)
    || (cp >= 0x2000 && cp <= 0x2bff)
  ) {
    return { category: "math", fcQuery: `:charset=${cp.toString(16)}` };
  }
  return { category: "unicode", fcQuery: `:charset=${cp.toString(16)}` };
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

/**
 * Per-PDF Unicode font resolver and bounded text layout engine.
 *
 * Uses StandardFonts Helvetica for fast WinAnsi runs and lazily embeds subsetted
 * TrueType/OpenType system fonts (Noto, DejaVu, Arial Unicode, etc.) via fontkit
 * whenever Unicode scripts (Bengali, CJK, Greek, math, Arabic, etc.) appear.
 */
export class PdfTextRenderer {
  private readonly pdf: PDFDocument;
  private readonly regular: LoadedFont;
  private readonly bold: LoadedFont;
  private readonly embeddedByPath = new Map<string, Promise<LoadedFont | null>>();
  private readonly fallbackOrder: LoadedFont[] = [];
  private readonly resolvedCodepoint = new Map<number, LoadedFont | null>();

  private constructor(pdf: PDFDocument, regular: LoadedFont, bold: LoadedFont) {
    this.pdf = pdf;
    this.regular = regular;
    this.bold = bold;
  }

  static async create(pdf: PDFDocument): Promise<PdfTextRenderer> {
    pdf.registerFontkit(fontkit);
    const [helvetica, helveticaBold] = await Promise.all([
      pdf.embedFont(StandardFonts.Helvetica),
      pdf.embedFont(StandardFonts.HelveticaBold),
    ]);
    return new PdfTextRenderer(
      pdf,
      { font: helvetica, charset: new Set(helvetica.getCharacterSet()) },
      { font: helveticaBold, charset: new Set(helveticaBold.getCharacterSet()) },
    );
  }

  private async embedPath(filePath: string): Promise<LoadedFont | null> {
    const existing = this.embeddedByPath.get(filePath);
    if (existing) return existing;
    const task = (async (): Promise<LoadedFont | null> => {
      const bytes = readFontBytes(filePath);
      if (!bytes) return null;
      try {
        const font = await this.pdf.embedFont(bytes, { subset: true });
        const loaded: LoadedFont = { font, charset: new Set(font.getCharacterSet()) };
        this.fallbackOrder.push(loaded);
        return loaded;
      } catch {
        return null;
      }
    })();
    this.embeddedByPath.set(filePath, task);
    return task;
  }

  private async fontForCodePoint(cp: number, bold: boolean): Promise<LoadedFont> {
    const primary = bold ? this.bold : this.regular;
    if (primary.charset.has(cp)) return primary;

    if (this.resolvedCodepoint.has(cp)) {
      return this.resolvedCodepoint.get(cp) ?? primary;
    }

    for (const candidate of this.fallbackOrder) {
      if (candidate.charset.has(cp)) {
        this.resolvedCodepoint.set(cp, candidate);
        return candidate;
      }
    }

    const { category, fcQuery } = scriptBucketForCodePoint(cp);
    const [bucketFonts, cpFonts] = await Promise.all([
      queryFontconfig(fcQuery),
      queryFontconfig(`:charset=${cp.toString(16)}`),
    ]);
    const candidatePaths: string[] = [
      ...STATIC_CANDIDATE_FONTS[category],
      ...bucketFonts,
      ...cpFonts,
      ...STATIC_CANDIDATE_FONTS.unicode,
    ];
    const tried = new Set<string>();
    for (const filePath of candidatePaths) {
      if (!isEmbeddableFontPath(filePath) || tried.has(filePath)) continue;
      tried.add(filePath);
      const loaded = await this.embedPath(filePath);
      if (loaded?.charset.has(cp)) {
        this.resolvedCodepoint.set(cp, loaded);
        return loaded;
      }
    }

    this.resolvedCodepoint.set(cp, null);
    return primary;
  }

  private async shapeRuns(text: string, sizePt: number, bold: boolean): Promise<TextRun[]> {
    if (!text) return [];
    const primary = bold ? this.bold : this.regular;
    const rawRuns: Array<{ text: string; loaded: LoadedFont }> = [];

    for (const { segment } of GRAPHEME_SEGMENTER.segment(text)) {
      const firstCp = segment.codePointAt(0);
      if (firstCp === undefined) continue;
      // Pick a font that covers the grapheme's codepoints (prefer primary or fallback)
      let chosen = await this.fontForCodePoint(firstCp, bold);
      // Verify all codepoints in a multi-codepoint cluster (e.g. Bengali conjuncts/vowel signs)
      for (const ch of segment) {
        const cp = ch.codePointAt(0)!;
        if (cp === 0x200c || cp === 0x200d) continue; // ZWNJ / ZWJ
        if (!chosen.charset.has(cp)) {
          const alt = await this.fontForCodePoint(cp, bold);
          if (alt.charset.has(firstCp) && alt.charset.has(cp)) {
            chosen = alt;
            break;
          }
        }
      }

      // Filter out any codepoint that truly has no glyph in the chosen font so pdf-lib never throws
      let safeSegment = "";
      for (const ch of segment) {
        const cp = ch.codePointAt(0)!;
        if (chosen.charset.has(cp) || (chosen !== primary && (cp === 0x200c || cp === 0x200d))) {
          safeSegment += ch;
        }
      }
      if (!safeSegment) continue;

      const prev = rawRuns.at(-1);
      if (prev && prev.loaded === chosen) {
        prev.text += safeSegment;
      } else {
        rawRuns.push({ text: safeSegment, loaded: chosen });
      }
    }

    const runs: TextRun[] = [];
    for (const run of rawRuns) {
      let widthPt = 0;
      try {
        widthPt = run.loaded.font.widthOfTextAtSize(run.text, sizePt);
      } catch {
        widthPt = run.text.length * sizePt * 0.55;
      }
      runs.push({ text: run.text, font: run.loaded.font, widthPt });
    }
    return runs;
  }

  private async measureString(text: string, sizePt: number, bold: boolean): Promise<{ runs: TextRun[]; widthPt: number }> {
    const runs = await this.shapeRuns(text, sizePt, bold);
    let widthPt = 0;
    for (const run of runs) widthPt += run.widthPt;
    return { runs, widthPt };
  }

  /**
   * Wrap `rawText` cleanly within `maxWidthPt`, preserving explicit newlines,
   * breaking on whitespace boundaries, and splitting overly long tokens/CJK
   * strings at grapheme cluster boundaries so text never overflows element bounds.
   */
  async wrapText(
    rawText: string,
    sizePt: number,
    maxWidthPt: number,
    bold = false,
  ): Promise<WrappedLine[]> {
    const cleaned = sanitizeControlChars(rawText);
    if (!cleaned) return [];
    const safeMaxWidth = Math.max(sizePt, maxWidthPt);
    const lines: WrappedLine[] = [];

    for (const paragraph of cleaned.split("\n")) {
      if (paragraph.length === 0) {
        lines.push({ runs: [], widthPt: 0 });
        continue;
      }

      // Split into alternating word and whitespace tokens while keeping CJK chars breakable
      const tokens = paragraph.match(/\s+|[\u3000-\u9fff\uac00-\ud7af\uf900-\ufaff]|[^\s\u3000-\u9fff\uac00-\ud7af\uf900-\ufaff]+/g) ?? [];
      let current = "";

      const flushLine = async () => {
        const trimmed = current.trimEnd();
        const measured = await this.measureString(trimmed, sizePt, bold);
        lines.push(measured);
        current = "";
      };

      for (const token of tokens) {
        const isSpace = /^\s+$/.test(token);
        if (isSpace && current.length === 0) continue;

        const candidate = current + token;
        const { widthPt } = await this.measureString(candidate, sizePt, bold);
        if (widthPt <= safeMaxWidth) {
          current = candidate;
          continue;
        }

        if (current.length > 0) {
          await flushLine();
          if (isSpace) continue;
        }

        // Token itself fits on a fresh line?
        const tokenMeasured = await this.measureString(token, sizePt, bold);
        if (tokenMeasured.widthPt <= safeMaxWidth) {
          current = token;
          continue;
        }

        // Break oversized single token at grapheme cluster boundaries
        let chunk = "";
        for (const { segment } of GRAPHEME_SEGMENTER.segment(token)) {
          const nextChunk = chunk + segment;
          const nextMeasured = await this.measureString(nextChunk, sizePt, bold);
          if (nextMeasured.widthPt > safeMaxWidth && chunk.length > 0) {
            lines.push(await this.measureString(chunk, sizePt, bold));
            chunk = segment;
          } else {
            chunk = nextChunk;
          }
        }
        current = chunk;
      }

      if (current.length > 0) {
        await flushLine();
      }
    }

    return lines;
  }

  /** Draw wrapped, Unicode-safe text inside an element box, honoring alignment and rotation. */
  async drawWrappedBox(options: {
    pdfPage: PDFPage;
    text: string;
    x: number;
    y: number;
    width: number;
    maxHeight?: number;
    fontSize: number;
    lineHeightPx: number;
    align?: "left" | "center" | "right";
    verticalAlign?: "top" | "middle";
    bold?: boolean;
    color: RGB;
    scale: number;
    cx: number;
    cy: number;
    rotation: number;
    toPdfX: (x: number) => number;
    toPdfY: (y: number) => number;
  }): Promise<void> {
    const {
      pdfPage,
      text,
      x,
      y,
      width,
      maxHeight,
      fontSize,
      lineHeightPx,
      align = "left",
      verticalAlign = "top",
      bold = false,
      color,
      scale,
      cx,
      cy,
      rotation,
      toPdfX,
      toPdfY,
    } = options;
    const sizePt = Math.max(7, fontSize * scale);
    const maxWidthPt = Math.max(sizePt, width * scale);
    const lines = await this.wrapText(text, sizePt, maxWidthPt, bold);
    if (lines.length === 0) return;

    const pdfRotate = rotation ? degrees((-rotation * 180) / Math.PI) : undefined;
    const maxLines = maxHeight !== undefined
      ? Math.max(1, Math.floor(maxHeight / Math.max(1, lineHeightPx)))
      : lines.length;
    const drawCount = Math.min(lines.length, maxLines);
    const totalTextHeight = drawCount * lineHeightPx;
    const startY =
      verticalAlign === "middle" && maxHeight !== undefined
        ? y + Math.max(0, (maxHeight - totalTextHeight) / 2)
        : y;

    for (let i = 0; i < drawCount; i += 1) {
      const line = lines[i];
      if (line.runs.length === 0) continue;
      const lineWidthPx = line.widthPt / scale;
      let offsetX = 0;
      if (align === "center") {
        offsetX = Math.max(0, (width - lineWidthPx) / 2);
      } else if (align === "right") {
        offsetX = Math.max(0, width - lineWidthPx);
      }

      let cursorX = x + offsetX;
      const baselineY = startY + (i + 1) * lineHeightPx;
      for (const run of line.runs) {
        const origin = rotatePoint(cursorX, baselineY, cx, cy, rotation);
        pdfPage.drawText(run.text, {
          x: toPdfX(origin.x),
          y: toPdfY(origin.y),
          size: sizePt,
          font: run.font,
          color,
          ...(pdfRotate ? { rotate: pdfRotate } : {}),
        });
        cursorX += run.widthPt / scale;
      }
    }
  }
}
