// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  MathaticPaper,
  MathaticProblemDetail,
  MathaticProblemSummary,
} from "@orbmeet/whiteboard-core/mathatic-contract";
import type { ActiveMathaticPaper, MathaticShapeMeta } from "./mathatic-board-state";
import { MathaticEmptyPageSuggest } from "./mathatic-empty-page-suggest";
import { MathaticPagePill } from "./mathatic-page-pill";
import type { MathaticProblemSource } from "./mathatic-source";

const paper: MathaticPaper = {
  id: "2026/regional-dhaka/primary",
  year: 2026,
  round: "regional",
  variant: "dhaka",
  category: "primary",
  title: { en: "BDMO 2026 · Regional · Dhaka", bn: "BDMO ২০২৬ · আঞ্চলিক · ঢাকা" },
  sitting: { en: "Regional · Dhaka", bn: "আঞ্চলিক · ঢাকা" },
};

const summary1: MathaticProblemSummary = {
  problemId: "bdmo/2026/regional-dhaka/primary/1",
  paper,
  number: 1,
  others: 0,
  statementHtml: "<p>Question 1</p>",
  lang: "en",
  topics: ["arithmetic"],
  hasAnswer: true,
  hasSolution: true,
  figureMissing: false,
  url: "https://mathatic.com/en/bdmo/2026/regional-dhaka/primary/1",
};

const summary2: MathaticProblemSummary = {
  problemId: "bdmo/2026/regional-dhaka/primary/2",
  paper,
  number: 2,
  others: 0,
  statementHtml: "<p>Question 2</p>",
  lang: "en",
  topics: ["geometry"],
  hasAnswer: true,
  hasSolution: true,
  figureMissing: false,
  url: "https://mathatic.com/en/bdmo/2026/regional-dhaka/primary/2",
};

const detail1: MathaticProblemDetail = {
  problemId: summary1.problemId,
  paper,
  number: 1,
  lang: "en",
  requestedLang: "en",
  fallback: false,
  languages: ["en", "bn"],
  topics: ["arithmetic"],
  hasFigure: false,
  figureMissing: false,
  hasAnswer: true,
  hasSolution: true,
  statementHtml: summary1.statementHtml,
  statementText: "Question 1",
  noteHtml: null,
  answerHtml: "<p>24</p>",
  solutionHtml: "<p>Let the four numbers be n, n+2, n+4, n+6.</p>",
  solutionLang: "en",
  figures: [],
  solutionFigures: [],
  url: summary1.url,
};

function createSource(): MathaticProblemSource {
  return {
    getMeta: vi.fn(),
    getSittings: vi.fn(),
    getPaper: vi.fn(async () => ({ paper, problems: [summary1, summary2] })),
    search: vi.fn(),
    getRandom: vi.fn(),
    getProblem: vi.fn(async () => detail1),
    fetchFigureFile: vi.fn(),
  };
}

afterEach(() => {
  cleanup();
});

describe("MathaticPagePill", () => {
  it("opens a private peek popover for Answer/Solution and places onto current or new page", async () => {
    const source = createSource();
    const onPlace = vi.fn();
    const meta: MathaticShapeMeta = {
      v: 1,
      problemId: summary1.problemId,
      paperId: paper.id,
      paperTitleEn: paper.title.en,
      paperTitleBn: paper.title.bn,
      sittingEn: paper.sitting.en,
      sittingBn: paper.sitting.bn,
      year: 2026,
      round: "regional",
      category: "primary",
      number: 1,
      lang: "en",
      part: "statement",
      hasAnswer: true,
      hasSolution: true,
      url: summary1.url,
    };

    render(
      <MathaticPagePill
        problems={[meta]}
        source={source}
        currentPage={1}
        canAddPage
        canEdit
        isInserting={false}
        onPlace={onPlace}
      />,
    );

    expect(screen.getByText("2026 · Regional · Dhaka · #1")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Solution" }));
    await waitFor(() => {
      expect(screen.getByText("Only you see this")).toBeTruthy();
      expect(screen.getByText("Let the four numbers be n, n+2, n+4, n+6.")).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "Place on page 1" }));
    expect(onPlace).toHaveBeenCalledWith(detail1, {
      locale: "en",
      placement: "current",
      part: "solution",
    });
  });

  it("does not abort or restart an in-flight getProblem fetch when activeMeta gets a new object reference", async () => {
    let resolveProblem!: (detail: MathaticProblemDetail) => void;
    let observedSignal: AbortSignal | undefined;
    const source: MathaticProblemSource = {
      ...createSource(),
      getProblem: vi.fn((_params, signal) => {
        observedSignal = signal;
        return new Promise<MathaticProblemDetail>((resolve, reject) => {
          resolveProblem = resolve;
          signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        });
      }),
    };

    const makeMeta = (): MathaticShapeMeta => ({
      v: 1,
      problemId: summary1.problemId,
      paperId: paper.id,
      paperTitleEn: paper.title.en,
      paperTitleBn: paper.title.bn,
      sittingEn: paper.sitting.en,
      sittingBn: paper.sitting.bn,
      year: 2026,
      round: "regional",
      category: "primary",
      number: 1,
      lang: "en",
      part: "statement",
      hasAnswer: true,
      hasSolution: true,
      url: summary1.url,
    });

    const { rerender } = render(
      <MathaticPagePill
        problems={[makeMeta()]}
        source={source}
        currentPage={1}
        canAddPage
        canEdit
        isInserting={false}
        onPlace={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Answer" }));
    expect(source.getProblem).toHaveBeenCalledTimes(1);
    expect(observedSignal?.aborted).toBe(false);

    // Re-render with a fresh MathaticShapeMeta object representing the same problem.
    rerender(
      <MathaticPagePill
        problems={[makeMeta()]}
        source={source}
        currentPage={1}
        canAddPage
        canEdit
        isInserting={false}
        onPlace={vi.fn()}
      />,
    );

    expect(observedSignal?.aborted).toBe(false);
    expect(source.getProblem).toHaveBeenCalledTimes(1);

    resolveProblem(detail1);
    await waitFor(() => {
      expect(screen.getByText("24")).toBeTruthy();
    });
  });
});

describe("MathaticEmptyPageSuggest", () => {
  it("suggests the next unplaced question from the active paper and supports quick insert", async () => {
    const source = createSource();
    const onQuickInsert = vi.fn();
    const onOpenPicker = vi.fn();
    const onDismiss = vi.fn();

    const activePaper: ActiveMathaticPaper = {
      paperId: paper.id,
      paperTitleEn: paper.title.en,
      paperTitleBn: paper.title.bn,
      sittingEn: paper.sitting.en,
      sittingBn: paper.sitting.bn,
      year: 2026,
      round: "regional",
      category: "primary",
      lang: "en",
      lastNumber: 1,
    };

    render(
      <MathaticEmptyPageSuggest
        activePaper={activePaper}
        placedProblemIds={new Set([summary1.problemId])}
        source={source}
        canEdit
        isInserting={false}
        onQuickInsert={onQuickInsert}
        onOpenPicker={onOpenPicker}
        onDismiss={onDismiss}
      />,
    );

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Insert #2" })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "Insert #2" }));
    expect(onQuickInsert).toHaveBeenCalledWith(summary2, "en");
  });
});
