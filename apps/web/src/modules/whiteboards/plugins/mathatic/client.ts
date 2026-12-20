import {
  MATHATIC_API_PREFIX,
  type MathaticCategory,
  type MathaticLocale,
  type MathaticMetaResponse,
  type MathaticOlympiad,
  type MathaticPaperResponse,
  type MathaticProblemDetail,
  type MathaticRound,
  type MathaticSearchResponse,
  type MathaticSittingsResponse,
  type MathaticTopic,
} from "./contract";

interface MathaticSearchQuery {
  lang: MathaticLocale;
  q?: string;
  level?: MathaticCategory | "all" | null;
  topics?: readonly MathaticTopic[];
  round?: MathaticRound | null;
  year?: number | null;
  from?: number | null;
  to?: number | null;
  withAnswer?: boolean;
  withSolution?: boolean;
  page?: number;
  limit?: number;
}

interface MathaticProblemQuery {
  lang: MathaticLocale;
  id?: string;
  paper?: string;
  number?: number;
  includeAnswer?: boolean;
  includeSolution?: boolean;
}

interface MathaticFigureDownload {
  blob: Blob;
  filename: string;
}

export interface MathaticClient {
  setGetToken: (getToken: () => string) => void;
  getMeta: (signal?: AbortSignal) => Promise<MathaticMetaResponse>;
  getSittings: (year: number, signal?: AbortSignal) => Promise<MathaticSittingsResponse>;
  getPaper: (paperId: string, lang: MathaticLocale, signal?: AbortSignal) => Promise<MathaticPaperResponse>;
  search: (query: MathaticSearchQuery, signal?: AbortSignal) => Promise<MathaticSearchResponse>;
  getRandom: (query: MathaticSearchQuery, signal?: AbortSignal) => Promise<MathaticProblemDetail>;
  getProblem: (query: MathaticProblemQuery, signal?: AbortSignal) => Promise<MathaticProblemDetail>;
  fetchFigureBlob: (src: string, signal?: AbortSignal) => Promise<MathaticFigureDownload>;
  fetchInteractiveHtml: (src: string, signal?: AbortSignal) => Promise<string>;
  buildFigureProxyUrl: (src: string) => string | null;
}

export function isAbortError(error: unknown): boolean {
  return error instanceof DOMException
    ? error.name === "AbortError"
    : error instanceof Error && error.name === "AbortError";
}

function figureFilename(src: string, contentType: string): string {
  const cleaned = src.split("?")[0] ?? "";
  const last = cleaned.split("/").pop()?.trim();
  if (last) return last;
  const ext = contentType.split("/")[1]?.split("+")[0] || "png";
  return `mathatic-figure.${ext}`;
}

function buildMathaticFigureProxyUrl(src: string): string | null {
  if (!src.startsWith("/files/")) return null;
  return `${MATHATIC_API_PREFIX}/files/${src.slice("/files/".length)}`;
}

function appendSearchParams(params: URLSearchParams, query: MathaticSearchQuery): void {
  if (query.q?.trim()) params.set("q", query.q.trim());
  if (query.level && query.level !== "all") params.set("level", query.level);
  for (const topic of query.topics ?? []) params.append("topic", topic);
  if (query.round) params.set("round", query.round);
  if (query.year) params.set("year", String(query.year));
  if (query.from) params.set("from", String(query.from));
  if (query.to) params.set("to", String(query.to));
  if (query.withAnswer) params.set("answer", "1");
  if (query.withSolution) params.set("solution", "1");
  if (query.page && query.page > 1) params.set("page", String(query.page));
  if (query.limit) params.set("limit", String(query.limit));
}

/**
 * Authenticated meeting-scoped Mathatic API client backed by Orb Meet's proxy.
 * Caches read-only archive metadata, sittings, and papers per session so
 * paper-first browsing feels instantaneous.
 */
export function createMathaticClient(
  initialGetToken: () => string = () => "",
  olympiad: MathaticOlympiad = "bdmo",
): MathaticClient {
  let getToken = initialGetToken;
  let metaCache: MathaticMetaResponse | null = null;
  const sittingsCache = new Map<number, MathaticSittingsResponse>();
  const paperCache = new Map<string, MathaticPaperResponse>();

  async function fetchJson<T>(
    path: string,
    params: URLSearchParams | null,
    signal?: AbortSignal,
  ): Promise<T> {
    const query = params?.toString();
    const url = `${MATHATIC_API_PREFIX}/${path}${query ? `?${query}` : ""}`;
    const response = await fetch(url, {
      method: "GET",
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${getToken()}`,
      },
      signal,
    });

    if (!response.ok) {
      let message = `Could not load problems from Mathatic (${response.status})`;
      try {
        const payload = await response.json<{ error?: unknown }>();
        if (typeof payload.error === "string" && payload.error.trim()) {
          message = payload.error;
        }
      } catch {
        // Non-JSON error body; keep status message.
      }
      throw new Error(message);
    }

    return (await response.json()) as T;
  }

  return {
    setGetToken: (next) => {
      getToken = next;
    },

    getMeta: async (signal) => {
      if (metaCache) return metaCache;
      const meta = await fetchJson<MathaticMetaResponse>(`${olympiad}/meta`, null, signal);
      metaCache = meta;
      return meta;
    },

    getSittings: async (year, signal) => {
      const cached = sittingsCache.get(year);
      if (cached) return cached;
      const params = new URLSearchParams({ year: String(year) });
      const data = await fetchJson<MathaticSittingsResponse>(`${olympiad}/sittings`, params, signal);
      sittingsCache.set(year, data);
      return data;
    },

    getPaper: async (paperId, lang, signal) => {
      const key = `${paperId}:${lang}`;
      const cached = paperCache.get(key);
      if (cached) return cached;
      const params = new URLSearchParams({ id: paperId, lang });
      const data = await fetchJson<MathaticPaperResponse>(`${olympiad}/paper`, params, signal);
      paperCache.set(key, data);
      return data;
    },

    search: (query, signal) => {
      const params = new URLSearchParams({ lang: query.lang });
      appendSearchParams(params, query);
      return fetchJson<MathaticSearchResponse>(`${olympiad}/search`, params, signal);
    },

    getRandom: (query, signal) => {
      const params = new URLSearchParams({ lang: query.lang });
      appendSearchParams(params, query);
      return fetchJson<MathaticProblemDetail>(`${olympiad}/random`, params, signal);
    },

    getProblem: (query, signal) => {
      const params = new URLSearchParams({ lang: query.lang });
      if (query.id) params.set("id", query.id);
      if (query.paper) params.set("paper", query.paper);
      if (query.number !== undefined) params.set("number", String(query.number));
      if (query.includeAnswer) params.set("answer", "1");
      if (query.includeSolution) params.set("solution", "1");
      return fetchJson<MathaticProblemDetail>(`${olympiad}/problem`, params, signal);
    },

    fetchFigureBlob: async (src, signal) => {
      const proxyUrl = buildMathaticFigureProxyUrl(src);
      const response = proxyUrl
        ? await fetch(proxyUrl, {
            method: "GET",
            headers: { Authorization: `Bearer ${getToken()}` },
            signal,
          })
        : await fetch(src, { method: "GET", signal });

      if (!response.ok) {
        throw new Error(`Could not load diagram (${response.status})`);
      }
      const contentType = response.headers.get("Content-Type") ?? "image/png";
      const blob = await response.blob();
      return {
        blob: blob.type ? blob : new Blob([blob], { type: contentType }),
        filename: figureFilename(src, contentType),
      };
    },

    fetchInteractiveHtml: async (src, signal) => {
      const proxyUrl = buildMathaticFigureProxyUrl(src);
      if (!proxyUrl) throw new Error("Unsupported interactive diagram URL");
      const response = await fetch(proxyUrl, {
        method: "GET",
        headers: { Authorization: `Bearer ${getToken()}` },
        signal,
      });
      if (!response.ok) {
        throw new Error(`Could not load interactive diagram (${response.status})`);
      }
      return response.text();
    },

    buildFigureProxyUrl: buildMathaticFigureProxyUrl,
  };
}
