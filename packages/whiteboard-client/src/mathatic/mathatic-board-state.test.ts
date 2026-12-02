import { describe, expect, it } from "vitest";
import type { Editor, TLShape, TLShapeId } from "tldraw";
import type { MathaticPaper, MathaticProblemDetail } from "@orbmeet/whiteboard-core/mathatic-contract";
import type { WhiteboardPage } from "../pages/page-manager";
import {
  buildMathaticShapeMeta,
  formatActivePaperLabel,
  formatMathaticPillLabel,
  getBoardMathaticContext,
  getPageMathaticProblems,
  isPageFrameEmpty,
  readMathaticShapeMeta,
} from "./mathatic-board-state";

const dhakaPrimary: MathaticPaper = {
  id: "2026/regional-dhaka/primary",
  year: 2026,
  round: "regional",
  variant: "dhaka",
  category: "primary",
  title: {
    en: "BDMO 2026 · Regional · Dhaka",
    bn: "BDMO ২০২৬ · আঞ্চলিক · ঢাকা",
  },
  sitting: {
    en: "Regional · Dhaka",
    bn: "আঞ্চলিক · ঢাকা",
  },
};

function makeDetail(number: number): MathaticProblemDetail {
  return {
    problemId: `bdmo/2026/regional-dhaka/primary/${number}`,
    paper: dhakaPrimary,
    number,
    lang: "en",
    requestedLang: "en",
    fallback: false,
    languages: ["en", "bn"],
    topics: ["arithmetic"],
    hasFigure: false,
    figureMissing: false,
    hasAnswer: true,
    hasSolution: true,
    statementHtml: `<p>Problem ${number}</p>`,
    statementText: `Problem ${number}`,
    noteHtml: null,
    answerHtml: null,
    solutionHtml: null,
    solutionLang: null,
    figures: [],
    solutionFigures: [],
    url: `https://mathatic.com/en/bdmo/2026/regional-dhaka/primary/${number}`,
  };
}

function makeFakeEditor(childrenByFrame: Record<string, TLShape[]>): Editor {
  const shapeById = new Map<string, TLShape>();
  const childIdsByFrame = new Map<string, TLShapeId[]>();

  for (const [frameId, shapes] of Object.entries(childrenByFrame)) {
    const ids: TLShapeId[] = [];
    for (const shape of shapes) {
      shapeById.set(shape.id, shape);
      ids.push(shape.id);
    }
    childIdsByFrame.set(frameId, ids);
  }

  return {
    getSortedChildIdsForParent: (id: TLShapeId) => childIdsByFrame.get(id) ?? [],
    getShape: (id: TLShapeId) => shapeById.get(id),
  } as unknown as Editor;
}

describe("mathatic-board-state", () => {
  it("builds, validates, and formats Mathatic shape metadata", () => {
    const meta = buildMathaticShapeMeta(makeDetail(1), "statement", "en");
    const shape = { id: "shape:1" as TLShapeId, meta: { mathatic: meta } } as unknown as TLShape;

    const parsed = readMathaticShapeMeta(shape);
    expect(parsed).toEqual(meta);
    expect(formatMathaticPillLabel(parsed!)).toBe("2026 · Regional · Dhaka · #1");
    expect(readMathaticShapeMeta({ id: "shape:bad", meta: { mathatic: { v: 99 } } } as unknown as TLShape)).toBeNull();
  });

  it("deduplicates statement shapes per page and tracks active paper from the nearest preceding page", () => {
    const p1Meta = buildMathaticShapeMeta(makeDetail(1), "statement", "en");
    const p1AnsMeta = buildMathaticShapeMeta(makeDetail(1), "answer", "en");

    const editor = makeFakeEditor({
      "shape:page1": [
        { id: "shape:h1" as TLShapeId, meta: { mathatic: p1Meta } } as unknown as TLShape,
        { id: "shape:b1" as TLShapeId, meta: { mathatic: p1Meta } } as unknown as TLShape,
        { id: "shape:a1" as TLShapeId, meta: { mathatic: p1AnsMeta } } as unknown as TLShape,
      ],
      "shape:page2": [],
    });

    const pages: WhiteboardPage[] = [
      { id: "shape:page1" as TLShapeId, number: 1, y: 0, width: 1000, height: 1400 },
      { id: "shape:page2" as TLShapeId, number: 2, y: 1500, width: 1000, height: 1400 },
    ];

    expect(getPageMathaticProblems(editor, "shape:page1" as TLShapeId)).toHaveLength(1);
    expect(isPageFrameEmpty(editor, "shape:page1" as TLShapeId)).toBe(false);
    expect(isPageFrameEmpty(editor, "shape:page2" as TLShapeId)).toBe(true);

    const ctx = getBoardMathaticContext(editor, pages, 2);
    expect(ctx.placedProblemIds.has("bdmo/2026/regional-dhaka/primary/1")).toBe(true);
    expect(ctx.activePaper?.paperId).toBe("2026/regional-dhaka/primary");
    expect(ctx.activePaper?.lastNumber).toBe(1);
    expect(formatActivePaperLabel(ctx.activePaper!)).toBe(
      "BDMO 2026 · Regional · Dhaka (Primary)",
    );
  });
});
