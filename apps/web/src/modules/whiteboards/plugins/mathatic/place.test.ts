import { describe, expect, it, vi } from "vitest";
import { createEmptyBoardDocument } from "@orbmeet/whiteboard-core/document";
import { BoardController, BoardStore } from "@orbmeet/whiteboard-client/react";
import type { MathaticClient } from "./client";
import type { MathaticProblemDetail } from "./contract";
import { placeMathaticProblem } from "./place";

function sampleDetail(overrides: Partial<MathaticProblemDetail> = {}): MathaticProblemDetail {
  return {
    problemId: "prob-42",
    paper: {
      id: "2024/national/junior",
      year: 2024,
      round: "national",
      variant: null,
      category: "junior",
      title: { en: "BDMO 2024 National", bn: "বিডিএমও ২০২৪ জাতীয়" },
      sitting: { en: "National", bn: "জাতীয়" },
    },
    number: 4,
    lang: "en",
    requestedLang: "en",
    fallback: false,
    languages: ["en", "bn"],
    topics: ["geometry"],
    hasFigure: true,
    figureMissing: false,
    hasAnswer: true,
    hasSolution: true,
    statementHtml: "<p>Let ABC be a triangle.</p>",
    statementText: "Let ABC be a triangle.",
    noteHtml: null,
    answerHtml: null,
    solutionHtml: null,
    solutionLang: null,
    figures: [{ src: "/files/bdmo/2024/fig4.png", alt: "Triangle ABC" }],
    solutionFigures: [],
    url: "https://mathatic.com/en/bdmo/2024/national/junior/4",
    ...overrides,
  };
}

function stubClient(overrides: Partial<MathaticClient> = {}): MathaticClient {
  return {
    setGetToken: vi.fn(),
    getMeta: vi.fn(),
    getSittings: vi.fn(),
    getPaper: vi.fn(),
    search: vi.fn(),
    getRandom: vi.fn(),
    getProblem: vi.fn(),
    fetchFigureBlob: vi.fn(async () => ({
      blob: new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" }),
      filename: "fig4.png",
    })),
    fetchInteractiveHtml: vi.fn(async () => "<!DOCTYPE html><html><body></body></html>"),
    buildFigureProxyUrl: () => null,
    ...overrides,
  };
}

describe("placeMathaticProblem", () => {
  it("places formatted problem text and uploaded diagram side-by-side on the current page", async () => {
    const store = new BoardStore({ initialDocument: createEmptyBoardDocument("page_1") });
    const controller = new BoardController(store, {
      initialCapabilities: { canEditWhiteboard: true, canControlSurface: true, canManageWhiteboard: true },
    });
    const uploadImage = vi.fn(async () => ({
      src: "/api/whiteboard/assets/wb-1/fig4.png",
      width: 400,
      height: 300,
    }));

    const result = await placeMathaticProblem({
      controller,
      client: stubClient(),
      uploadImage,
      detail: sampleDetail(),
      locale: "en",
      targetMode: "current",
    });

    expect(result).toEqual({ ok: true, pageId: "page_1", failedFigures: 0 });
    expect(uploadImage).toHaveBeenCalledOnce();
    const elements = Object.values(controller.document.elements);
    expect(elements).toHaveLength(2);
    const textEl = elements.find((e) => e.type === "text");
    const imgEl = elements.find((e) => e.type === "image");
    expect(textEl).toBeDefined();
    expect(imgEl).toBeDefined();
    expect(imgEl!.x).toBeGreaterThan(textEl!.x + textEl!.w);
    expect(Object.values(controller.document.assets)).toHaveLength(1);
  });

  it("creates a new page when targetMode is new and uses light text on dark pages", async () => {
    const store = new BoardStore({ initialDocument: createEmptyBoardDocument("page_1", "dark") });
    const controller = new BoardController(store, {
      initialCapabilities: { canEditWhiteboard: true, canControlSurface: true, canManageWhiteboard: true },
    });

    const result = await placeMathaticProblem({
      controller,
      client: stubClient(),
      detail: sampleDetail({ figures: [], hasFigure: false }),
      locale: "en",
      targetMode: "new",
    });

    expect(result.ok).toBe(true);
    expect(result.pageId).not.toBe("page_1");
    expect(controller.document.pages).toHaveLength(2);
    const placed = Object.values(controller.document.elements)[0];
    expect(placed).toMatchObject({ type: "text", color: "#f8fafc" });
  });
});
