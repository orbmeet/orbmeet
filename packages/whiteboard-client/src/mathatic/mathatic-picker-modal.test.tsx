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

const samplePaper: MathaticPaper = {
  id: "2024/regional-bogura/junior",
  year: 2024,
  round: "regional",
  variant: "bogura",
  category: "junior",
  title: {
    en: "BDMO 2024 · Regional · Bogura",
    bn: "BDMO ২০২৪ · আঞ্চলিক · বগুড়া",
  },
  sitting: {
    en: "Regional · Bogura",
    bn: "আঞ্চলিক · বগুড়া",
  },
};

const sampleSummary: MathaticProblemSummary = {
  problemId: "bdmo/2024/regional-bogura/junior/5",
  paper: samplePaper,
  number: 5,
  others: 0,
  statementHtml: "<p>Find the sum of all positive integers $n$.</p>",
  lang: "en",
  topics: ["number_theory"],
  hasAnswer: true,
  hasSolution: true,
  figureMissing: false,
  url: "https://mathatic.com/en/bdmo/2024/regional-bogura/junior/5",
};

function sampleDetail(overrides: Partial<MathaticProblemDetail> = {}): MathaticProblemDetail {
  return {
    problemId: sampleSummary.problemId,
    paper: samplePaper,
    number: 5,
    lang: "en",
    requestedLang: "en",
    fallback: false,
    languages: ["en", "bn"],
    topics: ["number_theory"],
    hasFigure: false,
    figureMissing: false,
    hasAnswer: true,
    hasSolution: true,
    statementHtml: "<p>Find the sum of all positive integers.</p>",
    statementText: "Find the sum of all positive integers.",
    noteHtml: null,
    answerHtml: null,
    solutionHtml: null,
    solutionLang: null,
    figures: [],
    solutionFigures: [],
    url: sampleSummary.url,
    ...overrides,
  };
}

function createMockSource(): MathaticProblemSource {
  const meta: MathaticMetaResponse = {
    years: [2024, 2023],
    categories: ["primary", "junior", "secondary", "higher_secondary"],
    rounds: ["selection", "preliminary", "regional", "divisional", "national"],
    topics: ["algebra", "number_theory", "combinatorics", "geometry", "arithmetic", "logic"],
  };
  const searchResponse: MathaticSearchResponse = {
    total: 1,
    page: 1,
    totalPages: 1,
    results: [sampleSummary],
  };

  return {
    getMeta: vi.fn(async () => meta),
    getSittings: vi.fn(async (year: number) => ({
      year,
      sittings: [
        {
          key: "regional-bogura",
          round: "regional" as const,
          variant: "bogura",
          label: samplePaper.sitting,
          papers: [samplePaper],
        },
      ],
    })),
    getPaper: vi.fn(async () => ({ paper: samplePaper, problems: [sampleSummary] })),
    search: vi.fn(async () => searchResponse),
    getRandom: vi.fn(async () =>
      sampleDetail({
        problemId: "bdmo/2023/national/junior/1",
        number: 1,
        statementHtml: "<p>Random problem statement.</p>",
      }),
    ),
    getProblem: vi.fn(async ({ includeAnswer, includeSolution }) =>
      sampleDetail({
        answerHtml: includeAnswer ? "<p>42</p>" : null,
        solutionHtml: includeSolution ? "<p>By induction, the answer is 42.</p>" : null,
        solutionLang: includeSolution ? "en" : null,
      }),
    ),
    fetchFigureFile: vi.fn(async () => new File([new Uint8Array([1, 2, 3])], "fig.png", { type: "image/png" })),
  };
}

afterEach(() => {
  cleanup();
});

describe("MathaticPickerModal", () => {
  it("loads search results, peeks answer on demand, and inserts onto current or new page", async () => {
    const source = createMockSource();
    const onInsert = vi.fn();

    render(
      <MathaticPickerModal
        source={source}
        currentPage={2}
        canAddPage
        reconnecting={false}
        isInserting={false}
        onDismiss={vi.fn()}
        onInsert={onInsert}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Find the sum of all positive integers.")).toBeTruthy();
    });

    expect(screen.queryByText("42")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Peek answer" }));

    await waitFor(() => {
      expect(screen.getByText("42")).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "Insert answer on page 2" }));
    expect(onInsert).toHaveBeenCalledWith(
      expect.objectContaining({ answerHtml: "<p>42</p>" }),
      { locale: "en", placement: "current", part: "answer" },
    );

    fireEvent.click(screen.getByRole("button", { name: "Add on new page" }));
    expect(onInsert).toHaveBeenCalledWith(
      expect.objectContaining({ problemId: sampleSummary.problemId }),
      { locale: "en", placement: "new-page", part: "statement" },
    );
  });

  it("picks a random problem and lets the user place it on the current page", async () => {
    const source = createMockSource();
    const onInsert = vi.fn();

    render(
      <MathaticPickerModal
        source={source}
        currentPage={1}
        canAddPage={false}
        reconnecting={false}
        isInserting={false}
        onDismiss={vi.fn()}
        onInsert={onInsert}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Random" }));

    await waitFor(() => {
      expect(screen.getByText("Random problem statement.")).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "Place on page 1" }));
    expect(onInsert).toHaveBeenCalledWith(
      expect.objectContaining({ problemId: "bdmo/2023/national/junior/1" }),
      { locale: "en", placement: "current", part: "statement" },
    );
  });
});
