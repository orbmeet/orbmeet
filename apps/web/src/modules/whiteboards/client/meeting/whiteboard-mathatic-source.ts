import {
  MATHATIC_API_PREFIX,
  type MathaticMetaResponse,
  type MathaticOlympiad,
  type MathaticPaperResponse,
  type MathaticProblemDetail,
  type MathaticSearchResponse,
  type MathaticSittingsResponse,
} from "@orbmeet/whiteboard-core/mathatic-contract";
import type { MathaticProblemSource } from "@orbmeet/whiteboard-client/react";

const DEFAULT_OLYMPIAD: MathaticOlympiad = "bdmo";

async function fetchMathaticJson<T>(
  path: string,
  params: URLSearchParams | null,
  getToken: () => string,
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
      const payload = (await response.json()) as { error?: unknown };
      if (typeof payload.error === "string" && payload.error.trim()) {
        message = payload.error;
      }
    } catch {
      // Non-JSON error body; fall back to status message.
    }
    throw new Error(message);
  }

  return (await response.json()) as T;
}

function figureFilename(src: string, contentType: string): string {
  const cleaned = src.split("?")[0] ?? "";
  const last = cleaned.split("/").pop()?.trim();
  if (last) return last;
  const ext = contentType.split("/")[1]?.split("+")[0] || "png";
  return `mathatic-figure.${ext}`;
}

/**
 * Meeting-scoped Mathatic client calling Orb Meet's authenticated proxy
 * with the live whiteboard bearer token.
 */
export function createMeetingMathaticSource(
  tokenRef: { readonly current: string },
  olympiad: MathaticOlympiad = DEFAULT_OLYMPIAD,
): MathaticProblemSource {
  const getToken = () => tokenRef.current;
  return {
    getMeta: (signal) =>
      fetchMathaticJson<MathaticMetaResponse>(`${olympiad}/meta`, null, getToken, signal),

    getSittings: (year, signal) => {
      const params = new URLSearchParams({ year: String(year) });
      return fetchMathaticJson<MathaticSittingsResponse>(`${olympiad}/sittings`, params, getToken, signal);
    },

    getPaper: (paperId, lang, signal) => {
      const params = new URLSearchParams({ id: paperId, lang });
      return fetchMathaticJson<MathaticPaperResponse>(`${olympiad}/paper`, params, getToken, signal);
    },

    search: (query, signal) => {
      const params = new URLSearchParams({ lang: query.lang });
      if (query.q) params.set("q", query.q);
      if (query.level) params.set("level", query.level);
      for (const topic of query.topics ?? []) params.append("topic", topic);
      if (query.round) params.set("round", query.round);
      if (query.year) params.set("year", String(query.year));
      if (query.from) params.set("from", String(query.from));
      if (query.to) params.set("to", String(query.to));
      if (query.withAnswer) params.set("answer", "1");
      if (query.withSolution) params.set("solution", "1");
      if (query.page && query.page > 1) params.set("page", String(query.page));
      if (query.limit) params.set("limit", String(query.limit));
      return fetchMathaticJson<MathaticSearchResponse>(`${olympiad}/search`, params, getToken, signal);
    },

    getRandom: (query, signal) => {
      const params = new URLSearchParams({ lang: query.lang });
      if (query.q) params.set("q", query.q);
      if (query.level) params.set("level", query.level);
      for (const topic of query.topics ?? []) params.append("topic", topic);
      if (query.round) params.set("round", query.round);
      if (query.year) params.set("year", String(query.year));
      if (query.from) params.set("from", String(query.from));
      if (query.to) params.set("to", String(query.to));
      if (query.withAnswer) params.set("answer", "1");
      if (query.withSolution) params.set("solution", "1");
      return fetchMathaticJson<MathaticProblemDetail>(`${olympiad}/random`, params, getToken, signal);
    },

    getProblem: (query, signal) => {
      const params = new URLSearchParams({ lang: query.lang });
      if (query.id) params.set("id", query.id);
      if (query.paper) params.set("paper", query.paper);
      if (query.number) params.set("number", String(query.number));
      if (query.includeAnswer) params.set("answer", "1");
      if (query.includeSolution) params.set("solution", "1");
      return fetchMathaticJson<MathaticProblemDetail>(`${olympiad}/problem`, params, getToken, signal);
    },

    fetchFigureFile: async (src, signal) => {
      const proxyUrl = src.startsWith("/files/")
        ? `${MATHATIC_API_PREFIX}/files/${src.slice("/files/".length)}`
        : null;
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
      return new File([blob], figureFilename(src, contentType), {
        type: blob.type || contentType,
      });
    },
  };
}
