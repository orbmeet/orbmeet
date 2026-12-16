import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEmptyBoardDocument, createPageRecord } from "@orbmeet/whiteboard-core/document";
import { plainTextToRichText } from "@orbmeet/whiteboard-core/math";
import { applyBoardOp } from "@orbmeet/whiteboard-core/ops";
import { PDFDocument } from "pdf-lib";
import { describe, expect, it } from "vitest";
import {
  exportBoardDocumentToPdf,
  exportBoardDocumentsToPdf,
} from "./pdf-export.ts";
import { richTextToReadablePdfText } from "./pdf-rich-text.ts";
import { renderPagePreviewSvg } from "./svg-preview.ts";
import { extractFirstFontFromTtc } from "./pdf-text.ts";

describe("whiteboard-pdf export & preview", () => {
  it("exports a BoardDocument with strokes, shapes, text, and table into a valid PDF and SVG preview", async () => {
    const base = createEmptyBoardDocument("page_1");
    const applied = applyBoardOp(base, {
      op: "batch",
      ops: [
        {
          op: "element.upsert",
          element: {
            id: "s1",
            type: "stroke",
            pageId: "page_1",
            zIndex: "a0",
            x: 50,
            y: 50,
            w: 100,
            h: 40,
            rotation: 0,
            locked: false,
            tool: "pen",
            color: "#1d4ed8",
            size: 3,
            opacity: 1,
            points: [[0, 0, 0.5], [50, 20, 0.7], [100, 40, 0.4]],
          },
        },
        {
          op: "element.upsert",
          element: {
            id: "t1",
            type: "text",
            pageId: "page_1",
            zIndex: "a1",
            x: 100,
            y: 120,
            w: 300,
            h: 50,
            rotation: 0,
            locked: false,
            content: plainTextToRichText("Theorem: $\\frac{a^2 + b^2}{2} = c^2$"),
            color: "#111827",
            fontSize: 20,
            align: "left",
            autoHeight: true,
          },
        },
        {
          op: "element.upsert",
          element: {
            id: "sh_diamond",
            type: "shape",
            kind: "diamond",
            pageId: "page_1",
            zIndex: "a2",
            x: 420,
            y: 80,
            w: 140,
            h: 100,
            rotation: 0,
            locked: false,
            strokeColor: "#0f766e",
            fillColor: "transparent",
            strokeWidth: 2,
            dash: "solid",
            opacity: 1,
            label: plainTextToRichText("Branch"),
          },
        },
        {
          op: "element.upsert",
          element: {
            id: "sh_arrow",
            type: "shape",
            kind: "arrow",
            pageId: "page_1",
            zIndex: "a3",
            x: 200,
            y: 220,
            w: 220,
            h: 60,
            rotation: 0,
            locked: false,
            strokeColor: "#dc2626",
            fillColor: "transparent",
            strokeWidth: 2.5,
            dash: "solid",
            opacity: 1,
            points: [[0, 0], [220, 60]],
            bend: 35,
          },
        },
        {
          op: "element.upsert",
          element: {
            id: "tbl_1",
            type: "table",
            pageId: "page_1",
            zIndex: "a4",
            x: 100,
            y: 340,
            w: 320,
            h: 120,
            rotation: 0,
            locked: false,
            cells: [["$x$", "$x^2$"], ["2", "4"], ["3", "9"]],
            headerRow: true,
            color: "#111827",
          },
        },
        {
          op: "page.update",
          pageId: "page_1",
          patch: { background: "white-grid" },
        },
      ],
    });
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;

    const pdfBytes = await exportBoardDocumentToPdf(applied.doc, async () => null);
    expect(pdfBytes.byteLength).toBeGreaterThan(200);
    expect(new TextDecoder().decode(pdfBytes.slice(0, 5))).toBe("%PDF-");

    const svg = renderPagePreviewSvg(applied.doc);
    expect(svg).toContain("<svg");
    expect(svg).toContain("Theorem:");
    expect(svg).toContain("#1d4ed8");
  });

  it("preserves literal dollar amounts, resolves bound arrows, renders filled/rotated shapes, and exports >100 pages across multiple boards", async () => {
    // 1. Literal $25 is preserved alongside inline math formatting
    const priceAndMath = plainTextToRichText("Price: $25 and area $\\frac{a^2}{2}$");
    const readable = richTextToReadablePdfText(priceAndMath);
    expect(readable).toContain("$25");
    expect(readable).toContain("(a^2)/(2)");

    // 2. Rotated filled diamond/triangle/ellipse + bound arrow following moved box
    const base = createEmptyBoardDocument("page_1");
    const built = applyBoardOp(base, {
      op: "batch",
      ops: [
        {
          op: "element.upsert",
          element: {
            id: "box_target",
            type: "shape",
            kind: "rect",
            pageId: "page_1",
            zIndex: "a0",
            x: 400,
            y: 300,
            w: 160,
            h: 100,
            rotation: Math.PI / 4,
            locked: false,
            strokeColor: "#111827",
            fillColor: "#dbeafe",
            strokeWidth: 2,
            dash: "solid",
            opacity: 1,
          },
        },
        {
          op: "element.upsert",
          element: {
            id: "bound_arrow",
            type: "shape",
            kind: "arrow",
            pageId: "page_1",
            zIndex: "a1",
            x: 50,
            y: 50,
            w: 100,
            h: 20,
            rotation: 0,
            locked: false,
            strokeColor: "#2563eb",
            fillColor: "transparent",
            strokeWidth: 2,
            dash: "solid",
            opacity: 1,
            points: [[0, 0], [100, 20]],
            endBinding: { elementId: "box_target", anchorX: 0, anchorY: 0.5 },
          },
        },
        {
          op: "element.upsert",
          element: {
            id: "filled_diamond",
            type: "shape",
            kind: "diamond",
            pageId: "page_1",
            zIndex: "a2",
            x: 80,
            y: 260,
            w: 120,
            h: 100,
            rotation: 0.3,
            locked: false,
            strokeColor: "#0f766e",
            fillColor: "#ccfbf1",
            strokeWidth: 2,
            dash: "solid",
            opacity: 1,
          },
        },
        {
          op: "element.upsert",
          element: {
            id: "rotated_ellipse",
            type: "shape",
            kind: "ellipse",
            pageId: "page_1",
            zIndex: "a3",
            x: 240,
            y: 120,
            w: 140,
            h: 80,
            rotation: 0.5,
            locked: false,
            strokeColor: "#7c3aed",
            fillColor: "#ede9fe",
            strokeWidth: 2,
            dash: "solid",
            opacity: 1,
          },
        },
      ],
    });
    expect(built.ok).toBe(true);
    if (!built.ok) return;

    const svg = renderPagePreviewSvg(built.doc);
    // Bound arrow endpoint moved to rotated box_target instead of stale (150, 70)
    expect(svg).not.toContain("L150.0,70.0");
    expect(svg).toContain('fill="#ccfbf1"');

    // 3. Multi-document export supports >100 total pages across two valid 55-page boards
    const makeBoardWithPages = (prefix: string, count: number) => {
      const doc = createEmptyBoardDocument(`${prefix}_0`);
      const pages = [doc.pages[0]];
      for (let i = 1; i < count; i += 1) {
        pages.push(createPageRecord({ id: `${prefix}_${i}`, name: `Page ${i + 1}` }));
      }
      return { ...doc, pages };
    };
    const multiBytes = await exportBoardDocumentsToPdf(
      [built.doc, makeBoardWithPages("b1", 55), makeBoardWithPages("b2", 55)],
      async () => null,
    );
    const loaded = await PDFDocument.load(multiBytes);
    expect(loaded.getPageCount()).toBe(111);
  });

  it("clamps dot-grid density on huge pages, caches repeated images, renders single-point SVG dots, and handles 0-width lines", async () => {
    // 1x1 transparent PNG
    const tinyPng = Uint8Array.from(
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
        "base64",
      ),
    );
    const doc = createEmptyBoardDocument("huge_dots");
    doc.pages[0].width = 10_000;
    doc.pages[0].height = 10_000;
    doc.pages[0].background = "white-dots";
    doc.assets.img_asset = {
      id: "img_asset",
      src: "/api/wb-assets/whiteboards/wb_1/assets/shared.png",
      mimeType: "image/png",
      width: 100,
      height: 100,
    };
    doc.elements.img_1 = {
      id: "img_1",
      type: "image",
      pageId: "huge_dots",
      zIndex: "a0",
      x: 10,
      y: 10,
      w: 100,
      h: 100,
      rotation: 0,
      locked: false,
      assetId: "img_asset",
      opacity: 1,
      isPageBackground: false,
    };
    doc.elements.img_2 = {
      ...doc.elements.img_1,
      id: "img_2",
      zIndex: "a1",
      x: 200,
    };
    doc.elements.single_dot = {
      id: "single_dot",
      type: "stroke",
      pageId: "huge_dots",
      zIndex: "a2",
      x: 50,
      y: 50,
      w: 1,
      h: 1,
      rotation: 0,
      locked: false,
      tool: "pen",
      color: "#111827",
      size: 6,
      opacity: 1,
      points: [[0, 0, 0.5]],
    };
    doc.elements.zero_line = {
      id: "zero_line",
      type: "shape",
      kind: "line",
      pageId: "huge_dots",
      zIndex: "a3",
      x: 0,
      y: 0,
      w: 100,
      h: 0,
      rotation: 0,
      locked: false,
      strokeColor: "#000000",
      fillColor: "transparent",
      strokeWidth: 0,
      dash: "solid",
      opacity: 1,
      points: [[0, 0], [100, 0]],
    };

    let fetchCount = 0;
    const start = performance.now();
    const pdfBytes = await exportBoardDocumentToPdf(doc, async () => {
      fetchCount += 1;
      return { bytes: tinyPng, mimeType: "image/png" };
    });
    const elapsedMs = performance.now() - start;

    expect(fetchCount).toBe(1);
    expect(elapsedMs).toBeLessThan(2_000);
    expect(pdfBytes.byteLength).toBeLessThan(500_000);

    const svg = renderPagePreviewSvg(doc);
    expect(svg).toContain("<circle ");
  });

  it("preserves Unicode scripts (Bengali, Japanese, Greek, math) and wraps overflowing text inside narrow bounds", async () => {
    const doc = createEmptyBoardDocument("unicode_wrap");
    doc.elements.txt_unicode = {
      id: "txt_unicode",
      type: "text",
      pageId: "unicode_wrap",
      zIndex: "a0",
      x: 60,
      y: 60,
      w: 500,
      h: 80,
      rotation: 0,
      locked: false,
      content: plainTextToRichText("Before বাংলা 日本語 α ≤ β After"),
      color: "#111827",
      fontSize: 20,
      align: "left",
      autoHeight: true,
    };
    doc.elements.txt_narrow = {
      id: "txt_narrow",
      type: "text",
      pageId: "unicode_wrap",
      zIndex: "a1",
      x: 960,
      y: 200,
      w: 180,
      h: 220,
      rotation: 0,
      locked: false,
      content: plainTextToRichText(
        "This is a deliberately long paragraph inside a narrow column near the right edge ending with FINAL_MARKER_OK.",
      ),
      color: "#111827",
      fontSize: 18,
      align: "left",
      autoHeight: true,
    };

    const pdfBytes = await exportBoardDocumentToPdf(doc, async () => null);
    const loaded = await PDFDocument.load(pdfBytes);
    expect(loaded.getPageCount()).toBe(1);

    const dir = mkdtempSync(join(tmpdir(), "orbmeet-pdf-test-"));
    try {
      const pdfPath = join(dir, "out.pdf");
      writeFileSync(pdfPath, pdfBytes);
      const extracted = execFileSync("mutool", ["draw", "-F", "txt", "-o", "-", pdfPath], { encoding: "utf8" });
      expect(extracted).toContain("Before");
      expect(extracted).toContain("বাংলা");
      expect(extracted).toContain("日本語");
      expect(extracted).toContain("α");
      expect(extracted).toContain("≤");
      expect(extracted).toContain("β");
      expect(extracted).toContain("After");
      expect(extracted).toContain("FINAL_MARKER_OK");
      // Wrapped narrow paragraph should span multiple lines
      const narrowLines = extracted
        .split("\n")
        .filter((line) => /deliberately|narrow|FINAL_MARKER_OK/.test(line));
      expect(narrowLines.length).toBeGreaterThanOrEqual(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not garble longer LaTeX commands and extracts standalone fonts from .ttc collections", () => {
    const text = richTextToReadablePdfText({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "inlineMath", attrs: { input: "\\pmod{5} \\cdots \\leftrightarrow", latex: "\\pmod{5} \\cdots \\leftrightarrow", syntax: "latex" } },
          ],
        },
      ],
    });
    expect(text).toContain("\\pmod{5}");
    expect(text).toContain("\\cdots");
    expect(text).toContain("<->");
    expect(text).not.toContain("±od");
    expect(text).not.toContain("·s");

    const ttc = new Uint8Array(64);
    const view = new DataView(ttc.buffer);
    view.setUint32(0, 0x74746366, false); // "ttcf"
    view.setUint16(4, 1, false);
    view.setUint16(6, 0, false);
    view.setUint32(8, 1, false);
    view.setUint32(12, 16, false);
    view.setUint32(16, 0x4f54544f, false); // "OTTO"
    view.setUint16(20, 1, false);
    view.setUint32(28, 0x43464620, false); // "CFF "
    view.setUint32(32, 0x12345678, false);
    view.setUint32(36, 48, false);
    view.setUint32(40, 4, false);
    ttc.set([1, 2, 3, 4], 48);

    const extracted = extractFirstFontFromTtc(ttc);
    expect(extracted).not.toBeNull();
    const outView = new DataView(extracted!.buffer);
    expect(outView.getUint32(0, false)).toBe(0x4f54544f);
    expect(outView.getUint32(20, false)).toBe(28);
    expect([...extracted!.subarray(28, 32)]).toEqual([1, 2, 3, 4]);
  });
});
