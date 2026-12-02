// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Editor, RecordsDiff, TLRecord, TLShape, TLShapeId, TLStoreEventInfo } from "tldraw";
import type { MathaticPaper, MathaticProblemDetail } from "@orbmeet/whiteboard-core/mathatic-contract";
import type { WhiteboardPage } from "../pages/page-manager";
import { buildMathaticShapeMeta } from "./mathatic-board-state";
import { useMathaticBoardState, type MathaticBoardState } from "./use-mathatic-board-state";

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

class FakeStoreEditor {
  private readonly shapeById = new Map<string, TLShape>();
  private readonly childrenByFrame = new Map<string, TLShapeId[]>();
  private readonly listeners = new Set<(entry: TLStoreEventInfo) => void>();

  readonly store = {
    listen: (listener: (entry: TLStoreEventInfo) => void) => {
      this.listeners.add(listener);
      return () => {
        this.listeners.delete(listener);
      };
    },
  };

  getSortedChildIdsForParent = vi.fn((frameId: TLShapeId) => [
    ...(this.childrenByFrame.get(frameId) ?? []),
  ]);

  getShape = vi.fn((id: TLShapeId) => this.shapeById.get(id));

  addShape(shape: TLShape) {
    this.shapeById.set(shape.id, shape);
    const siblings = this.childrenByFrame.get(shape.parentId) ?? [];
    siblings.push(shape.id);
    this.childrenByFrame.set(shape.parentId, siblings);
    this.emit({
      added: { [shape.id]: shape },
      updated: {},
      removed: {},
    });
  }

  updateShape(prev: TLShape, next: TLShape) {
    this.shapeById.set(next.id, next);
    if (prev.parentId !== next.parentId) {
      const prevSiblings = this.childrenByFrame.get(prev.parentId) ?? [];
      this.childrenByFrame.set(
        prev.parentId,
        prevSiblings.filter((id) => id !== prev.id),
      );
      const nextSiblings = this.childrenByFrame.get(next.parentId) ?? [];
      nextSiblings.push(next.id);
      this.childrenByFrame.set(next.parentId, nextSiblings);
    }
    this.emit({
      added: {},
      updated: { [next.id]: [prev, next] },
      removed: {},
    });
  }

  removeShape(shape: TLShape) {
    this.shapeById.delete(shape.id);
    const siblings = this.childrenByFrame.get(shape.parentId) ?? [];
    this.childrenByFrame.set(
      shape.parentId,
      siblings.filter((id) => id !== shape.id),
    );
    this.emit({
      added: {},
      updated: {},
      removed: { [shape.id]: shape },
    });
  }

  private emit(changes: RecordsDiff<TLRecord>) {
    const entry = { changes, source: "user" } as TLStoreEventInfo;
    for (const listener of this.listeners) {
      listener(entry);
    }
  }
}

function makeShape(
  id: string,
  parentId: string,
  overrides: Partial<TLShape> = {},
): TLShape {
  return {
    id: id as TLShapeId,
    typeName: "shape",
    type: "draw",
    parentId: parentId as TLShapeId,
    index: "a1",
    x: 0,
    y: 0,
    rotation: 0,
    isLocked: false,
    opacity: 1,
    props: {},
    meta: {},
    ...overrides,
  } as unknown as TLShape;
}

afterEach(() => {
  cleanup();
});

describe("useMathaticBoardState", () => {
  const pages: WhiteboardPage[] = [
    { id: "shape:page1" as TLShapeId, number: 1, y: 0, width: 1600, height: 900 },
    { id: "shape:page2" as TLShapeId, number: 2, y: 1000, width: 1600, height: 900 },
  ];

  it("does not re-render or emit new references during unrelated drawing strokes", () => {
    const fake = new FakeStoreEditor();
    const p1Meta = buildMathaticShapeMeta(makeDetail(1), "statement", "en");
    fake.addShape(
      makeShape("shape:math1", "shape:page1", {
        type: "text",
        meta: { mathatic: p1Meta },
      }),
    );

    let renderCount = 0;
    let latestState: MathaticBoardState | null = null;

    function Harness() {
      renderCount += 1;
      latestState = useMathaticBoardState(fake as unknown as Editor, pages, 1, true);
      return null;
    }

    render(<Harness />);
    expect(renderCount).toBe(1);
    const initialState = latestState!;
    expect(initialState.currentPageProblems).toHaveLength(1);
    expect(initialState.isCurrentPageEmpty).toBe(false);
    expect(initialState.placedProblemIds.has(p1Meta.problemId)).toBe(true);

    fake.getSortedChildIdsForParent.mockClear();

    // Simulate a pen stroke added to a non-empty page and 50 high-frequency point updates.
    act(() => {
      let stroke = makeShape("shape:stroke1", "shape:page1", { x: 10, y: 10 });
      fake.addShape(stroke);
      for (let i = 1; i <= 50; i += 1) {
        const nextStroke = makeShape("shape:stroke1", "shape:page1", { x: 10 + i, y: 10 + i });
        fake.updateShape(stroke, nextStroke);
        stroke = nextStroke;
      }
      // Also a remote stroke on another page.
      fake.addShape(makeShape("shape:remote1", "shape:page2", { x: 20, y: 20 }));
    });

    // Zero re-renders and zero board scans!
    expect(renderCount).toBe(1);
    expect(fake.getSortedChildIdsForParent).not.toHaveBeenCalled();
    expect(latestState).toBe(initialState);
    expect(latestState!.placedProblemIds).toBe(initialState.placedProblemIds);
    expect(latestState!.currentPageProblems).toBe(initialState.currentPageProblems);
    expect(latestState!.currentPageProblems[0]).toBe(initialState.currentPageProblems[0]);
    expect(latestState!.activePaper).toBe(initialState.activePaper);

    // Removing the draw stroke while the Mathatic shape remains must also cause 0 re-renders.
    act(() => {
      fake.removeShape(makeShape("shape:stroke1", "shape:page1"));
    });
    expect(renderCount).toBe(1);
    expect(latestState).toBe(initialState);
  });

  it("updates emptiness on empty-page draw/erase while preserving Mathatic references", () => {
    const fake = new FakeStoreEditor();
    const p1Meta = buildMathaticShapeMeta(makeDetail(1), "statement", "en");
    fake.addShape(
      makeShape("shape:math1", "shape:page1", {
        type: "text",
        meta: { mathatic: p1Meta },
      }),
    );

    let renderCount = 0;
    let latestState: MathaticBoardState | null = null;

    function Harness() {
      renderCount += 1;
      latestState = useMathaticBoardState(fake as unknown as Editor, pages, 2, true);
      return null;
    }

    render(<Harness />);
    expect(renderCount).toBe(1);
    const initialState = latestState!;
    expect(initialState.isCurrentPageEmpty).toBe(true);
    expect(initialState.activePaper?.paperId).toBe(dhakaPrimary.id);

    const stroke = makeShape("shape:stroke-p2", "shape:page2");
    act(() => {
      fake.addShape(stroke);
    });
    expect(renderCount).toBe(2);
    expect(latestState!.isCurrentPageEmpty).toBe(false);
    // Unchanged Mathatic fields preserve exact referential identity.
    expect(latestState!.placedProblemIds).toBe(initialState.placedProblemIds);
    expect(latestState!.activePaper).toBe(initialState.activePaper);

    act(() => {
      fake.removeShape(stroke);
    });
    expect(renderCount).toBe(3);
    expect(latestState!.isCurrentPageEmpty).toBe(true);
    expect(latestState!.placedProblemIds).toBe(initialState.placedProblemIds);
    expect(latestState!.activePaper).toBe(initialState.activePaper);
  });
});
