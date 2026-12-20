import { afterEach, describe, expect, it, vi } from "vitest";

const verifyActiveWhiteboardBearerMock = vi.hoisted(() => vi.fn());
vi.mock("@orbmeet/db", () => ({ createDb: () => ({}) }));
vi.mock("@/modules/whiteboards/server/http/active-whiteboard-auth", () => ({
  verifyActiveWhiteboardBearer: verifyActiveWhiteboardBearerMock,
}));

import { handleAuthenticatedMathaticRequest, handleMathaticProxyRequest } from "./proxy";

function testEnv(overrides: Partial<Env> = {}): Env {
  return {
    ENVIRONMENT: "production",
    MATHATIC_ORIGIN_URL: "https://mathatic.com",
    MATHATIC_API_SECRET: "test-mathatic-secret",
    RATE_LIMITER: {
      limit: vi.fn(async () => ({ success: true })),
    },
    ...overrides,
  } as unknown as Env;
}

function mathaticRequest(subPath: string, search = "", method = "GET"): Request {
  return new Request(`https://orbmeet.com/api/whiteboard/mathatic/${subPath}${search}`, {
    method,
    headers: {
      "CF-Connecting-IP": "203.0.113.9",
      Authorization: "Bearer wb-token",
    },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  verifyActiveWhiteboardBearerMock.mockReset();
});

describe("Mathatic proxy", () => {
  it("forwards allowed olympiad JSON endpoints with query parameters and bearer secret", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      expect(String(input)).toBe("https://mathatic.com/api/bdmo/search?q=triangle&level=junior&lang=en");
      expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer test-mathatic-secret");
      return Response.json({ total: 1, page: 1, totalPages: 1, results: [] });
    });
    vi.stubGlobal("fetch", fetchMock);

    const response = await handleMathaticProxyRequest(
      mathaticRequest("bdmo/search", "?q=triangle&level=junior&lang=en"),
      testEnv(),
      "bdmo/search",
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({ total: 1, page: 1, totalPages: 1, results: [] });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("forwards paper-first browsing endpoints (sittings, paper, problem)", async () => {
    const requestedUrls: string[] = [];
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      requestedUrls.push(String(input));
      return Response.json({ ok: true });
    });
    vi.stubGlobal("fetch", fetchMock);

    const cases: Array<[string, string, string]> = [
      ["bdmo/sittings", "?year=2024", "https://mathatic.com/api/bdmo/sittings?year=2024"],
      ["bdmo/paper", "?id=2024%2Fnational%2Fjunior&lang=en", "https://mathatic.com/api/bdmo/paper?id=2024%2Fnational%2Fjunior&lang=en"],
      ["bdmo/problem", "?id=p1&lang=bn&answer=1&solution=1", "https://mathatic.com/api/bdmo/problem?id=p1&lang=bn&answer=1&solution=1"],
    ];
    for (const [subPath, search] of cases) {
      const response = await handleMathaticProxyRequest(
        mathaticRequest(subPath, search),
        testEnv(),
        subPath,
      );
      expect(response.status).toBe(200);
    }
    expect(requestedUrls).toEqual(cases.map((c) => c[2]));
  });

  it("forwards figure image requests under files/ and checks content-type", async () => {
    const pngBytes = new Uint8Array([137, 80, 78, 71]);
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      expect(String(input)).toBe("https://mathatic.com/files/bdmo/2024/fig1.png");
      return new Response(pngBytes, {
        status: 200,
        headers: { "Content-Type": "image/png" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const response = await handleMathaticProxyRequest(
      mathaticRequest("files/bdmo/2024/fig1.png"),
      testEnv(),
      "files/bdmo/2024/fig1.png",
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("image/png");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(pngBytes);
  });

  it("proxies interactive HTML diagrams with sandboxed CSP", async () => {
    const html = "<!DOCTYPE html><html><body><svg></svg></body></html>";
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      expect(String(input)).toBe("https://mathatic.com/files/bdmo/2026/fig-08.html");
      return new Response(html, { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } });
    });
    vi.stubGlobal("fetch", fetchMock);

    const response = await handleMathaticProxyRequest(
      mathaticRequest("files/bdmo/2026/fig-08.html"),
      testEnv(),
      "files/bdmo/2026/fig-08.html",
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toContain("text/html");
    expect(response.headers.get("Content-Security-Policy")).toContain("sandbox allow-scripts");
    expect(await response.text()).toBe(html);
  });

  it("rejects path traversal, unknown olympiads, and unknown endpoints without calling origin", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    for (const bad of ["unknown", "other/meta", "bdmo/unknown", "files/../secret", "files/a//b.png", "files/"]) {
      const response = await handleMathaticProxyRequest(mathaticRequest(bad), testEnv(), bad);
      expect(response.status).toBe(404);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("fails closed when MATHATIC_API_SECRET is missing", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const response = await handleMathaticProxyRequest(
      mathaticRequest("bdmo/meta"),
      testEnv({ MATHATIC_API_SECRET: "" }),
      "bdmo/meta",
    );

    expect(response.status).toBe(503);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects non-HTTPS origins in production", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const response = await handleMathaticProxyRequest(
      mathaticRequest("bdmo/meta"),
      testEnv({ MATHATIC_ORIGIN_URL: "http://mathatic.com" }),
      "bdmo/meta",
    );

    expect(response.status).toBe(503);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("allows http localhost origin in local development", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      expect(String(input)).toBe("http://localhost:5173/api/bdmo/meta");
      return Response.json({ years: [2024], categories: [], rounds: [], topics: [] });
    });
    vi.stubGlobal("fetch", fetchMock);

    const response = await handleMathaticProxyRequest(
      mathaticRequest("bdmo/meta"),
      testEnv({
        APP_URL: "http://localhost:3000",
        ENVIRONMENT: "development",
        MATHATIC_ORIGIN_URL: "http://localhost:5173",
      }),
      "bdmo/meta",
    );

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledOnce();
  });
});

describe("Mathatic proxy authorization", () => {
  it("allows an active meeting whiteboard editor", async () => {
    verifyActiveWhiteboardBearerMock.mockResolvedValue({
      meetingId: "meeting-1",
      access: { canEditWhiteboard: true, participantIdentity: "user-1" },
    });
    const fetchMock = vi.fn(async () => Response.json({ years: [2024] }));
    vi.stubGlobal("fetch", fetchMock);

    const response = await handleAuthenticatedMathaticRequest(
      mathaticRequest("bdmo/meta"),
      testEnv(),
      "bdmo/meta",
    );
    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("rejects standalone whiteboards without a meetingId", async () => {
    verifyActiveWhiteboardBearerMock.mockResolvedValue({
      meetingId: null,
      access: { canEditWhiteboard: true, participantIdentity: "user-1" },
    });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const response = await handleAuthenticatedMathaticRequest(
      mathaticRequest("bdmo/meta"),
      testEnv(),
      "bdmo/meta",
    );
    expect(response.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects viewers without edit access", async () => {
    verifyActiveWhiteboardBearerMock.mockResolvedValue({
      meetingId: "meeting-1",
      access: { canEditWhiteboard: false, participantIdentity: "user-1" },
    });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const response = await handleAuthenticatedMathaticRequest(
      mathaticRequest("bdmo/meta"),
      testEnv(),
      "bdmo/meta",
    );
    expect(response.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
