import type { Editor, JsonObject, TLShape, TLShapeId } from "tldraw";
import {
  MATHATIC_CATEGORY_LABELS,
  type MathaticCategory,
  type MathaticLocale,
  type MathaticProblemDetail,
  type MathaticRound,
} from "@orbmeet/whiteboard-core/mathatic-contract";
import type { WhiteboardPage } from "../pages/page-manager";
import type { MathaticInsertPart } from "./place-mathatic-problem";

/**
 * Compact JSON metadata stored on placed Mathatic text shapes (`shape.meta.mathatic`).
 * Syncs across participants and survives reloads so pages remember their active
 * paper and problem without extra server state.
 */
export interface MathaticShapeMeta extends JsonObject {
  v: 1;
  problemId: string;
  paperId: string;
  paperTitleEn: string;
  paperTitleBn: string;
  sittingEn: string;
  sittingBn: string;
  year: number;
  round: MathaticRound;
  category: MathaticCategory;
  number: number | null;
  lang: MathaticLocale;
  part: MathaticInsertPart;
  hasAnswer: boolean;
  hasSolution: boolean;
  url: string | null;
}

export interface ActiveMathaticPaper {
  paperId: string;
  paperTitleEn: string;
  paperTitleBn: string;
  sittingEn: string;
  sittingBn: string;
  year: number;
  round: MathaticRound;
  category: MathaticCategory;
  lang: MathaticLocale;
  /** Most recent problem number seen for this paper on an earlier/neighboring page. */
  lastNumber: number | null;
}

export interface BoardMathaticContext {
  placedProblemIds: Set<string>;
  activePaper: ActiveMathaticPaper | null;
}

const VALID_PARTS = new Set<string>(["statement", "answer", "solution"]);
const VALID_LOCALES = new Set<string>(["en", "bn"]);
const VALID_CATEGORIES = new Set<string>([
  "primary",
  "junior",
  "secondary",
  "higher_secondary",
]);
const VALID_ROUNDS = new Set<string>([
  "selection",
  "preliminary",
  "regional",
  "divisional",
  "national",
]);

export function buildMathaticShapeMeta(
  problem: MathaticProblemDetail,
  part: MathaticInsertPart,
  lang: MathaticLocale,
): MathaticShapeMeta {
  const paper = problem.paper;
  return {
    v: 1,
    problemId: problem.problemId,
    paperId: paper?.id ?? "",
    paperTitleEn: paper?.title.en ?? "",
    paperTitleBn: paper?.title.bn ?? "",
    sittingEn: paper?.sitting.en ?? "",
    sittingBn: paper?.sitting.bn ?? "",
    year: paper?.year ?? 0,
    round: paper?.round ?? "national",
    category: paper?.category ?? "primary",
    number: problem.number,
    lang,
    part,
    hasAnswer: problem.hasAnswer,
    hasSolution: problem.hasSolution,
    url: problem.url,
  };
}

export function readMathaticShapeMeta(shape: TLShape | undefined): MathaticShapeMeta | null {
  if (!shape || !shape.meta || typeof shape.meta !== "object") return null;
  const raw = (shape.meta as Record<string, unknown>).mathatic;
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (
    obj.v !== 1 ||
    typeof obj.problemId !== "string" ||
    !obj.problemId ||
    typeof obj.paperId !== "string" ||
    typeof obj.year !== "number" ||
    typeof obj.lang !== "string" ||
    !VALID_LOCALES.has(obj.lang) ||
    typeof obj.part !== "string" ||
    !VALID_PARTS.has(obj.part) ||
    typeof obj.category !== "string" ||
    !VALID_CATEGORIES.has(obj.category) ||
    typeof obj.round !== "string" ||
    !VALID_ROUNDS.has(obj.round)
  ) {
    return null;
  }

  return {
    v: 1,
    problemId: obj.problemId,
    paperId: obj.paperId,
    paperTitleEn: typeof obj.paperTitleEn === "string" ? obj.paperTitleEn : "",
    paperTitleBn: typeof obj.paperTitleBn === "string" ? obj.paperTitleBn : "",
    sittingEn: typeof obj.sittingEn === "string" ? obj.sittingEn : "",
    sittingBn: typeof obj.sittingBn === "string" ? obj.sittingBn : "",
    year: obj.year,
    round: obj.round as MathaticRound,
    category: obj.category as MathaticCategory,
    number: typeof obj.number === "number" ? obj.number : null,
    lang: obj.lang as MathaticLocale,
    part: obj.part as MathaticInsertPart,
    hasAnswer: Boolean(obj.hasAnswer),
    hasSolution: Boolean(obj.hasSolution),
    url: typeof obj.url === "string" ? obj.url : null,
  };
}

/**
 * Returns unique Mathatic statement problems placed on a given page frame, in
 * document child order.
 */
export function getPageMathaticProblems(editor: Editor, frameId: TLShapeId): MathaticShapeMeta[] {
  const childIds = editor.getSortedChildIdsForParent(frameId);
  const seen = new Set<string>();
  const problems: MathaticShapeMeta[] = [];

  for (const childId of childIds) {
    const meta = readMathaticShapeMeta(editor.getShape(childId));
    if (!meta || meta.part !== "statement") continue;
    if (seen.has(meta.problemId)) continue;
    seen.add(meta.problemId);
    problems.push(meta);
  }

  return problems;
}

export function isPageFrameEmpty(editor: Editor, frameId: TLShapeId): boolean {
  return editor.getSortedChildIdsForParent(frameId).length === 0;
}

function toActivePaper(meta: MathaticShapeMeta): ActiveMathaticPaper {
  return {
    paperId: meta.paperId,
    paperTitleEn: meta.paperTitleEn,
    paperTitleBn: meta.paperTitleBn,
    sittingEn: meta.sittingEn,
    sittingBn: meta.sittingBn,
    year: meta.year,
    round: meta.round,
    category: meta.category,
    lang: meta.lang,
    lastNumber: meta.number,
  };
}

/**
 * Scans all board pages to collect placed problem IDs and determine the most
 * relevant active paper for `currentPage` (preferring the nearest preceding page).
 */
export function getBoardMathaticContext(
  editor: Editor,
  pages: WhiteboardPage[],
  currentPage: number,
): BoardMathaticContext {
  const placedProblemIds = new Set<string>();
  const lastPaperMetaByPageIndex = new Map<number, MathaticShapeMeta>();

  for (let i = 0; i < pages.length; i += 1) {
    const pageProblems = getPageMathaticProblems(editor, pages[i].id);
    for (const meta of pageProblems) {
      placedProblemIds.add(meta.problemId);
      if (meta.paperId) {
        lastPaperMetaByPageIndex.set(i, meta);
      }
    }
  }

  const currentIdx = Math.min(Math.max(0, currentPage - 1), Math.max(0, pages.length - 1));
  let activePaper: ActiveMathaticPaper | null = null;

  // Prefer the nearest preceding page (including current page if present)
  for (let i = currentIdx; i >= 0; i -= 1) {
    const meta = lastPaperMetaByPageIndex.get(i);
    if (meta) {
      activePaper = toActivePaper(meta);
      break;
    }
  }

  // Fallback: nearest following page
  if (!activePaper) {
    for (let i = currentIdx + 1; i < pages.length; i += 1) {
      const meta = lastPaperMetaByPageIndex.get(i);
      if (meta) {
        activePaper = toActivePaper(meta);
        break;
      }
    }
  }

  return { placedProblemIds, activePaper };
}

function formatProblemNumber(number: number, lang: MathaticLocale): string {
  return lang === "bn"
    ? new Intl.NumberFormat("bn-BD", { useGrouping: false }).format(number)
    : String(number);
}

/**
 * Short, scannable label for the top-bar Page Pill, e.g.
 * `2026 · Regional · Dhaka · #1` or `BDMO · #1`.
 */
export function formatMathaticPillLabel(meta: MathaticShapeMeta): string {
  const sitting = (meta.lang === "bn" ? meta.sittingBn : meta.sittingEn) || meta.sittingEn;
  const parts: string[] = [];
  if (meta.year > 0) {
    parts.push(
      meta.lang === "bn"
        ? new Intl.NumberFormat("bn-BD", { useGrouping: false }).format(meta.year)
        : String(meta.year),
    );
  }
  if (sitting) parts.push(sitting);
  if (meta.number !== null) parts.push(`#${formatProblemNumber(meta.number, meta.lang)}`);
  return parts.length > 0 ? parts.join(" · ") : "Mathatic";
}

/**
 * Full paper label for the empty-page suggestion strip, e.g.
 * `BDMO 2026 · Regional · Dhaka (Primary)`.
 */
export function formatActivePaperLabel(paper: ActiveMathaticPaper): string {
  const title = (paper.lang === "bn" ? paper.paperTitleBn : paper.paperTitleEn) || paper.paperTitleEn;
  const category = MATHATIC_CATEGORY_LABELS[paper.lang][paper.category] ?? paper.category;
  return title ? `${title} (${category})` : `${paper.year} (${category})`;
}
