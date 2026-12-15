import { afterEach, describe, expect, it, vi } from "vitest";
import { createMathaticClient } from "./client";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Mathatic API client", () => {
  it("calls the real BDMO endpoints with proper query params, auth header, and caches archive reads", async () => {
    const calls: Array<{ url: string; auth: string | null }> = [];
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, auth: new Headers(init?.headers).get("Authorization") });
      if (url.includes("/bdmo/meta")) {
        return Response.json({ years: [2025, 2024], categories: ["junior"], rounds: ["national"], topics: ["geometry"] });
      }
      if (url.includes("/bdmo/sittings")) {
        return Response.json({ year: 2024, sittings: [] });
      }
      if (url.includes("/bdmo/paper")) {
        return Response.json({ paper: { id: "2024/national/junior" }, problems: [] });
      }
      if (url.includes("/bdmo/search")) {
        return Response.json({ total: 0, page: 1, totalPages: 1, results: [] });
      }
      if (url.includes("/bdmo/problem")) {
        return Response.json({ problemId: "p1", statementHtml: "<p>Hi</p>" });
      }
      return new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { "Content-Type": "image/png" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const client = createMathaticClient(() => "wb-token");

    await client.getMeta();
    await client.getMeta(); // cached
    await client.getSittings(2024);
    await client.getSittings(2024); // cached
    await client.getPaper("2024/national/junior", "en");
    await client.getPaper("2024/national/junior", "en"); // cached
    await client.search({
      lang: "en",
      q: "triangle",
      level: "junior",
      round: "national",
      topics: ["geometry", "algebra"],
      withAnswer: true,
      page: 2,
    });
    await client.getProblem({
      paper: "2024/national/junior",
      number: 3,
      lang: "bn",
      includeAnswer: true,
      includeSolution: true,
    });
    const fig = await client.fetchFigureBlob("/files/bdmo/2024/fig1.png");

    expect(fig.filename).toBe("fig1.png");
    expect(calls).toEqual([
      { url: "/api/whiteboard/mathatic/bdmo/meta", auth: "Bearer wb-token" },
      { url: "/api/whiteboard/mathatic/bdmo/sittings?year=2024", auth: "Bearer wb-token" },
      { url: "/api/whiteboard/mathatic/bdmo/paper?id=2024%2Fnational%2Fjunior&lang=en", auth: "Bearer wb-token" },
      {
        url: "/api/whiteboard/mathatic/bdmo/search?lang=en&q=triangle&level=junior&topic=geometry&topic=algebra&round=national&answer=1&page=2",
        auth: "Bearer wb-token",
      },
      {
        url: "/api/whiteboard/mathatic/bdmo/problem?lang=bn&paper=2024%2Fnational%2Fjunior&number=3&answer=1&solution=1",
        auth: "Bearer wb-token",
      },
      { url: "/api/whiteboard/mathatic/files/bdmo/2024/fig1.png", auth: "Bearer wb-token" },
    ]);
  });
});
