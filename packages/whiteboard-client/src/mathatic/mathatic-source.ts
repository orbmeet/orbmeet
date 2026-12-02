import type {
  MathaticCategory,
  MathaticLocale,
  MathaticMetaResponse,
  MathaticPaperResponse,
  MathaticProblemDetail,
  MathaticRound,
  MathaticSearchResponse,
  MathaticSittingsResponse,
  MathaticTopic,
} from "@orbmeet/whiteboard-core/mathatic-contract";

interface MathaticSearchParams {
  q?: string;
  level?: MathaticCategory | "all" | null;
  topics?: MathaticTopic[];
  round?: MathaticRound | null;
  year?: number | null;
  from?: number | null;
  to?: number | null;
  withAnswer?: boolean;
  withSolution?: boolean;
  lang: MathaticLocale;
  page?: number;
  limit?: number;
}

interface MathaticRandomParams {
  q?: string;
  level?: MathaticCategory | "all" | null;
  topics?: MathaticTopic[];
  round?: MathaticRound | null;
  year?: number | null;
  from?: number | null;
  to?: number | null;
  withAnswer?: boolean;
  withSolution?: boolean;
  lang: MathaticLocale;
}

interface MathaticProblemQuery {
  id?: string;
  paper?: string;
  number?: number;
  lang: MathaticLocale;
  includeAnswer?: boolean;
  includeSolution?: boolean;
}

/**
 * Host-supplied bridge to Mathatic's problem archive.
 * Passed only in meeting board mode so standalone whiteboards stay independent.
 */
export interface MathaticProblemSource {
  getMeta: (signal?: AbortSignal) => Promise<MathaticMetaResponse>;
  getSittings: (year: number, signal?: AbortSignal) => Promise<MathaticSittingsResponse>;
  getPaper: (
    paperId: string,
    lang: MathaticLocale,
    signal?: AbortSignal,
  ) => Promise<MathaticPaperResponse>;
  search: (params: MathaticSearchParams, signal?: AbortSignal) => Promise<MathaticSearchResponse>;
  getRandom: (params: MathaticRandomParams, signal?: AbortSignal) => Promise<MathaticProblemDetail>;
  getProblem: (
    params: MathaticProblemQuery,
    signal?: AbortSignal,
  ) => Promise<MathaticProblemDetail>;
  fetchFigureFile: (src: string, signal?: AbortSignal) => Promise<File>;
}
