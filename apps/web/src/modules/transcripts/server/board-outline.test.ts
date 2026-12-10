import { describe, expect, it } from "vitest";
import { createEmptyBoardDocument, type BoardDocument } from "@orbmeet/whiteboard-core/document";
import { plainTextToRichText } from "@orbmeet/whiteboard-core/math";
import { BOARD_OUTLINE_MAX_CHARS, joinBoardOutlines, outlineFromSnapshot } from "./board-outline";

describe("outlineFromSnapshot", () => {
  it("describes each page in page order: its words, its ink, its images", () => {
    const base = createEmptyBoardDocument();
    const doc: BoardDocument = {
      ...base,
      pages: [
        ...base.pages,
        { id: "page_2", name: "Page 2", width: 1200, height: 900, background: "white" },
      ],
      elements: {
        el_eq: {
          id: "el_eq",
          type: "text",
          pageId: "page_2",
          zIndex: "a1",
          x: 40,
          y: 40,
          w: 300,
          h: 80,
          rotation: 0,
          locked: false,
          content: plainTextToRichText("2x + 5 = 17\nx = 6"),
          color: "#111",
          fontSize: 18,
          align: "left",
          autoHeight: true,
        },
        el_stroke: {
          id: "el_stroke",
          type: "stroke",
          pageId: "page_2",
          zIndex: "a2",
          x: 0,
          y: 0,
          w: 100,
          h: 20,
          rotation: 0,
          locked: false,
          tool: "pen",
          color: "#111",
          size: 3,
          opacity: 1,
          points: [[0, 0, 0.5], [100, 20, 0.5]],
        },
        el_img: {
          id: "el_img",
          type: "image",
          pageId: "page_2",
          zIndex: "a3",
          x: 120,
          y: 120,
          w: 200,
          h: 150,
          rotation: 0,
          locked: false,
          assetId: "asset_1",
          opacity: 1,
          isPageBackground: false,
        },
      },
      assets: {
        asset_1: {
          id: "asset_1",
          src: "whiteboards/wb_1/assets/pic.png",
          mimeType: "image/png",
          width: 200,
          height: 150,
        },
      },
    };

    expect(outlineFromSnapshot(doc, "Week 16")).toEqual([
      "Week 16, page 1: empty",
      "Week 16, page 2: “2x + 5 = 17 x = 6” (1 drawing, 1 image)",
    ]);
  });

  it("reads nothing from something that is not a snapshot", () => {
    expect(outlineFromSnapshot(null, "Board")).toEqual([]);
    expect(outlineFromSnapshot({ version: 99 }, "Board")).toEqual([]);
  });
});

describe("joinBoardOutlines", () => {
  it("stops at a line boundary inside the budget", () => {
    const line = "x".repeat(1_000);
    const joined = joinBoardOutlines([line, line, line, line, line]);
    expect(joined.length).toBeLessThanOrEqual(BOARD_OUTLINE_MAX_CHARS);
    expect(joined.split("\n").every((kept) => kept === line)).toBe(true);
  });
});
