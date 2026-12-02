// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  MathaticMetaResponse,
  MathaticPaper,
  MathaticProblemDetail,
  MathaticProblemSummary,
  MathaticSearchResponse,
} from "@orbmeet/whiteboard-core/mathatic-contract";
import { MathaticPickerModal } from "./mathatic-picker-modal";
import type { MathaticProblemSource } from "./mathatic-source";

const primaryDhakaPaper: MathaticPaper = {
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

const juniorDhakaPaper: MathaticPaper = {
  id: "2026/regional-dhaka/junior",
  year: 2026,
  round: "regional",
  variant: "dhaka",
  category: "junior",
  title: {
    en: "BDMO 2026 · Regional · Dhaka",
    bn: "BDMO ২০২৬ · আঞ্চলিক · ঢাকা",
  },
  sitting: {
    en: "Regional · Dhaka",
    bn: "আঞ্চলিক · ঢাকা",
  },
};

const problem1: MathaticProblemSummary = {
  problemId: "bdmo/2026/regional-dhaka/primary/1",
  paper: primaryDhakaPaper,
  number: 1,
  others: 0,
  statementHtml: "<p>Find the sum of four consecutive even numbers.</p>",
  lang: "en",
  topics: ["arithmetic"],
  hasAnswer: true,
  hasSolution: true,
  figureMissing: false,
  url: "https://mathatic.com/en/bdmo/2026/regional-dhaka/primary/1",
};

const problem2: MathaticProblemSummary = {
  problemId: "bdmo/2026/regional-dhaka/primary/2",
  paper: primaryDhakaPaper,
  number: 2,
  others: 0,
  statementHtml: "<p>A rectangle has perimeter 36 cm.</p>",
  lang: "en",
  topics: ["geometry"],
  hasAnswer: true,
  hasSolution: true,
  figureMissing: false,
  url: "https://mathatic.com/en/bdmo/2026/regional-dhaka/primary/2",
};

const juniorProblem1: MathaticProblemSummary = {
  problemId: "bdmo/2026/regional-dhaka/junior/1",
  paper: juniorDhakaPaper,
  number: 1,
  others: 0,
  statementHtml: "<p>Find the sum of all positive integers.</p>",
  lang: "en",
  topics: ["number_theory"],
  hasAnswer: true,
  hasSolution: true,
  figureMissing: false,
  url: "https://mathatic.com/en/bdmo/2026/regional-dhaka/junior/1",
};

function sampleDetail(overrides: Partial<MathaticProblemDetail> = {}): MathaticProblemDetail {
  return {
    problemId: problem1.problemId,
    paper: primaryDhakaPaper,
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
    statementHtml: problem1.statementHtml,
    statementText: "Find the sum of four consecutive even numbers.",
    noteHtml: null,
    answerHtml: null,
    solutionHtml: null,
    solutionLang: null,
    figures: [],
    solutionFigures: [],
    url: problem1.url,
    ...overrides,
  };
}

function createMockSource(): MathaticProblemSource {
  const meta: MathaticMetaResponse = {
    years: [2026, 2025],
    categories: ["primary", "junior", "secondary", "higher_secondary"],
    rounds: ["selection", "preliminary", "regional", "divisional", "national"],
    topics: ["algebra", "number_theory", "combinatorics", "geometry", "arithmetic", "logic"],
  };
  const searchResponse: MathaticSearchResponse = {
    total: 1,
    page: 1,
    totalPages: 1,
    results: [juniorProblem1],
  };

  return {
    getMeta: vi.fn(async () => meta),
    getSittings: vi.fn(async (year: number) => ({
      year,
      sittings: [
        {
          key: "regional-dhaka",
          round: "regional" as const,
          variant: "dhaka",
          label: primaryDhakaPaper.sitting,
          papers: [primaryDhakaPaper, juniorDhakaPaper],
        },
      ],
    })),
    getPaper: vi.fn(async (paperId: string) =>
      paperId === juniorDhakaPaper.id
        ? { paper: juniorDhakaPaper, problems: [juniorProblem1] }
        : { paper: primaryDhakaPaper, problems: [problem1, problem2] },
    ),
    search: vi.fn(async () => searchResponse),
    getRandom: vi.fn(async () =>
      sampleDetail({
        problemId: "bdmo/2025/national/junior/1",
        paper: juniorDhakaPaper,
        number: 1,
        statementHtml: "<p>Random problem statement.</p>",
      }),
    ),
    getProblem: vi.fn(async ({ id, includeAnswer, includeSolution }) =>
      sampleDetail({
        problemId: id ?? problem1.problemId,
        statementHtml:
          id === juniorProblem1.problemId ? juniorProblem1.statementHtml : problem1.statementHtml,
        answerHtml: includeAnswer ? "<p>42</p>" : null,
        solutionHtml: includeSolution ? "<p>By induction, the answer is 42.</p>" : null,
        solutionLang: includeSolution ? "en" : null,
      }),
    ),
    fetchFigureFile: vi.fn(
      async () => new File([new Uint8Array([1, 2, 3])], "fig.png", { type: "image/png" }),
    ),
  };
}

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe("MathaticPickerModal", () => {
  it("opens paper-first (Category -> Year -> Paper), peeks answer, and supports whole-paper import", async () => {
    const source = createMockSource();
    const onInsert = vi.fn();
    const onInsertPaper = vi.fn();

    render(
      <MathaticPickerModal
        source={source}
        currentPage={1}
        canAddPage
        reconnecting={false}
        isInserting={false}
        onDismiss={vi.fn()}
        onInsert={onInsert}
        onInsertPaper={onInsertPaper}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Find the sum of four consecutive even numbers.")).toBeTruthy();
    });

    // Portal renders inside document.body
    expect(screen.getByRole("dialog").closest("body")).toBe(document.body);

    // Peek answer on demand
    expect(screen.queryByText("42")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Peek answer" }));
    await waitFor(() => {
      expect(screen.getByText("42")).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "Insert answer on page 1" }));
    expect(onInsert).toHaveBeenCalledWith(
      expect.objectContaining({ answerHtml: "<p>42</p>" }),
      { locale: "en", placement: "current", part: "answer" },
    );

    // Whole-paper import
    fireEvent.click(screen.getByRole("button", { name: "Import all (2 pages)" }));
    expect(onInsertPaper).toHaveBeenCalledWith(primaryDhakaPaper, [problem1, problem2], "en");

    // Place current question on new page
    fireEvent.click(screen.getByRole("button", { name: "Add on new page" }));
    expect(onInsert).toHaveBeenCalledWith(
      expect.objectContaining({ problemId: problem1.problemId }),
      { locale: "en", placement: "new-page", part: "statement" },
    );
  });

  it("supports Search and Random tabs", async () => {
    const source = createMockSource();
    const onInsert = vi.fn();

    render(
      <MathaticPickerModal
        source={source}
        currentPage={2}
        canAddPage={false}
        reconnecting={false}
        isInserting={false}
        onDismiss={vi.fn()}
        onInsert={onInsert}
      />,
    );

    fireEvent.click(screen.getByRole("tab", { name: "Search" }));
    await waitFor(() => {
      expect(screen.getAllByText("Find the sum of all positive integers.").length).toBeGreaterThan(0);
    });

    fireEvent.click(screen.getByRole("tab", { name: "Random" }));
    await waitFor(() => {
      expect(screen.getByText("Random problem statement.")).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "Place #1 on page 2" }));
    expect(onInsert).toHaveBeenCalledWith(
      expect.objectContaining({ problemId: "bdmo/2025/national/junior/1" }),
      { locale: "en", placement: "current", part: "statement" },
    );
  });

  it("does not refetch getPaper, reset selectedKey, or close answer peek when placedProblemIds updates", async () => {
    const source = createMockSource();
    const onInsert = vi.fn();

    const { rerender } = render(
      <MathaticPickerModal
        source={source}
        currentPage={1}
        canAddPage
        reconnecting={false}
        isInserting={false}
        placedProblemIds={new Set()}
        onDismiss={vi.fn()}
        onInsert={onInsert}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Find the sum of four consecutive even numbers.")).toBeTruthy();
    });
    expect(source.getPaper).toHaveBeenCalledTimes(1);

    // User selects problem #2 and peeks its answer.
    fireEvent.click(screen.getByText("A rectangle has perimeter 36 cm."));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Peek answer" })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("button", { name: "Peek answer" }));
    await waitFor(() => {
      expect(screen.getByText("42")).toBeTruthy();
    });

    // Board updates emit a new placedProblemIds Set (both same contents and updated contents).
    rerender(
      <MathaticPickerModal
        source={source}
        currentPage={1}
        canAddPage
        reconnecting={false}
        isInserting={false}
        placedProblemIds={new Set([problem1.problemId])}
        onDismiss={vi.fn()}
        onInsert={onInsert}
      />,
    );

    // Must not refetch getPaper, must keep #2 selected, and must keep answer peek open.
    expect(source.getPaper).toHaveBeenCalledTimes(1);
    expect(screen.getByText("42")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Hide answer" })).toBeTruthy();
  });
});
