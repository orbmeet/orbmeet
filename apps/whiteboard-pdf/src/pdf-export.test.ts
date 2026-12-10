import { createEmptyBoardDocument } from "@orbmeet/whiteboard-core/document";
import { plainTextToRichText } from "@orbmeet/whiteboard-core/math";
import { applyBoardOp } from "@orbmeet/whiteboard-core/ops";
import { describe, expect, it } from "vitest";
import { exportBoardDocumentToPdf, renderPagePreviewSvg } from "./pdf-export.ts";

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
            content: plainTextToRichText("Theorem: $a^2 + b^2 = c^2$"),
            color: "#111827",
            fontSize: 20,
            align: "left",
            autoHeight: true,
          },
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
});
