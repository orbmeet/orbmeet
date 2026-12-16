import { describe, expect, it } from "vitest";
import { createEmptyBoardDocument, createPageRecord, type TextElement } from "@orbmeet/whiteboard-core/document";
import { plainTextToRichText } from "@orbmeet/whiteboard-core/math";
import {
  getActiveMathaticPaper,
  getPlacedMathaticProblemIds,
  readMathaticPageMeta,
  serializeMathaticMeta,
  type MathaticElementMeta,
} from "./meta";

function makeTextEl(id: string, pageId: string, meta: MathaticElementMeta): TextElement {
  return {
    id,
    type: "text",
    pageId,
    zIndex: "a0",
    x: 40,
    y: 40,
    w: 400,
    h: 100,
    rotation: 0,
    locked: false,
    content: plainTextToRichText("Problem"),
    color: "#0f172a",
    fontSize: 20,
    align: "left",
    autoHeight: true,
    meta: { mathatic: serializeMathaticMeta(meta) },
  };
}

describe("Mathatic board metadata", () => {
  const baseMeta: MathaticElementMeta = {
    problemId: "prob-1",
    paperId: "2024/national/junior",
    paperTitle: { en: "BDMO 2024 National", bn: "বিডিএমও ২০২৪ জাতীয়" },
    category: "junior",
    year: 2024,
    round: "national",
    number: 2,
    lang: "en",
    label: "BDMO 2024 National · Junior · #2",
    part: "problem",
    hasAnswer: true,
    hasSolution: true,
    url: "https://mathatic.com/en/bdmo/2024/national/junior/2",
  };

  it("prefers problem metadata over answer/solution on a page", () => {
    const ans = makeTextEl("el_ans", "page_1", { ...baseMeta, part: "answer" });
    const prob = makeTextEl("el_prob", "page_1", baseMeta);
    expect(readMathaticPageMeta([ans, prob])?.part).toBe("problem");
  });

  it("suggests the next problem on page n+1 only when page n has a Mathatic problem, and stays quiet on n+2+ if n+1 has none", () => {
    const doc = createEmptyBoardDocument("page_1");
    doc.pages.push(createPageRecord({ id: "page_2", name: "Page 2" }));
    doc.pages.push(createPageRecord({ id: "page_3", name: "Page 3" }));
    doc.pages.push(createPageRecord({ id: "page_4", name: "Page 4" }));

    // Import Q3 on page 1
    doc.elements.el_1 = makeTextEl("el_1", "page_1", { ...baseMeta, problemId: "p3", number: 3 });

    expect(getPlacedMathaticProblemIds(doc)).toEqual(new Set(["p3"]));

    // Page 2 (n+1): page 1 has Q3 -> suggests Q4
    const onPage2 = getActiveMathaticPaper(doc, "page_2");
    expect(onPage2?.paperId).toBe("2024/national/junior");
    expect(onPage2?.lastNumber).toBe(3);
    expect(onPage2?.placedNumbers).toEqual(new Set([3]));

    // Page 3 (n+2) when NO question was imported on page 2 -> must NOT bother user
    expect(getActiveMathaticPaper(doc, "page_3")).toBeNull();
    expect(getActiveMathaticPaper(doc, "page_4")).toBeNull();

    // Once user imports Q4 on page 2, page 3 (n+2) suggests Q5, while page 4 stays quiet
    doc.elements.el_2 = makeTextEl("el_2", "page_2", { ...baseMeta, problemId: "p4", number: 4 });
    const onPage3 = getActiveMathaticPaper(doc, "page_3");
    expect(onPage3?.paperId).toBe("2024/national/junior");
    expect(onPage3?.lastNumber).toBe(4);
    expect(onPage3?.placedNumbers).toEqual(new Set([3, 4]));
    expect(getActiveMathaticPaper(doc, "page_4")).toBeNull();
  });
});
