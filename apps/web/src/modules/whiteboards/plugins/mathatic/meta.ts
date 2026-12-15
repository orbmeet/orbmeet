import type { BoardDocument, BoardElement, JsonValue, PageId } from "@orbmeet/whiteboard-core/document";
import {
  MATHATIC_CATEGORIES,
  MATHATIC_LOCALES,
  MATHATIC_ROUNDS,
  type MathaticCategory,
  type MathaticLocale,
  type MathaticRound,
} from "./contract";

export type MathaticPart = "problem" | "answer" | "solution";

/**
 * Compact metadata stored on placed Mathatic elements (`element.meta.mathatic`).
 * Answers and solutions are intentionally NOT stored here so spoilers aren't
 * leaked in the synced board document — the Page Pill fetches them on demand.
 */
export interface MathaticElementMeta {
  problemId: string;
  paperId: string | null;
  paperTitle: Record<MathaticLocale, string> | null;
  category: MathaticCategory | null;
  year: number | null;
  round: MathaticRound | null;
  number: number | null;
  lang: MathaticLocale;
  label: string;
  part: MathaticPart;
  hasAnswer: boolean;
  hasSolution: boolean;
  url: string | null;
}

export interface ActiveMathaticPaper {
  paperId: string;
  paperTitle: Record<MathaticLocale, string> | null;
  year: number | null;
  category: MathaticCategory | null;
  round: MathaticRound | null;
  lang: MathaticLocale;
  lastNumber: number | null;
  placedNumbers: Set<number>;
}

function isLocale(value: unknown): value is MathaticLocale {
  return typeof value === "string" && (MATHATIC_LOCALES as readonly string[]).includes(value);
}

function isCategory(value: unknown): value is MathaticCategory {
  return typeof value === "string" && (MATHATIC_CATEGORIES as readonly string[]).includes(value);
}

function isRound(value: unknown): value is MathaticRound {
  return typeof value === "string" && (MATHATIC_ROUNDS as readonly string[]).includes(value);
}

function isPart(value: unknown): value is MathaticPart {
  return value === "problem" || value === "answer" || value === "solution";
}

function readLocalizedTitle(raw: unknown): Record<MathaticLocale, string> | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.en !== "string" && typeof rec.bn !== "string") return null;
  const en = typeof rec.en === "string" ? rec.en : String(rec.bn);
  const bn = typeof rec.bn === "string" ? rec.bn : en;
  return { en, bn };
}

export function serializeMathaticMeta(meta: MathaticElementMeta): { [key: string]: JsonValue } {
  return {
    problemId: meta.problemId,
    paperId: meta.paperId,
    paperTitle: meta.paperTitle ? { en: meta.paperTitle.en, bn: meta.paperTitle.bn } : null,
    category: meta.category,
    year: meta.year,
    round: meta.round,
    number: meta.number,
    lang: meta.lang,
    label: meta.label,
    part: meta.part,
    hasAnswer: meta.hasAnswer,
    hasSolution: meta.hasSolution,
    url: meta.url,
  };
}

function readMathaticMeta(element: BoardElement): MathaticElementMeta | null {
  const raw = element.meta?.mathatic;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const m = raw as Record<string, unknown>;
  if (typeof m.problemId !== "string" || !m.problemId.trim()) return null;
  const label = typeof m.label === "string" && m.label.trim() ? m.label : "Mathatic";
  return {
    problemId: m.problemId,
    paperId: typeof m.paperId === "string" && m.paperId.trim() ? m.paperId : null,
    paperTitle: readLocalizedTitle(m.paperTitle),
    category: isCategory(m.category) ? m.category : null,
    year: typeof m.year === "number" && Number.isInteger(m.year) ? m.year : null,
    round: isRound(m.round) ? m.round : null,
    number: typeof m.number === "number" && Number.isInteger(m.number) ? m.number : null,
    lang: isLocale(m.lang) ? m.lang : "en",
    label,
    part: isPart(m.part) ? m.part : "problem",
    hasAnswer: typeof m.hasAnswer === "boolean" ? m.hasAnswer : true,
    hasSolution: typeof m.hasSolution === "boolean" ? m.hasSolution : true,
    url: typeof m.url === "string" && /^https?:\/\//i.test(m.url) ? m.url : null,
  };
}

/**
 * Returns the primary Mathatic problem metadata on a page, preferring the
 * problem statement element over answer/solution elements.
 */
export function readMathaticPageMeta(elements: readonly BoardElement[]): MathaticElementMeta | null {
  let fallback: MathaticElementMeta | null = null;
  for (const el of elements) {
    const meta = readMathaticMeta(el);
    if (!meta) continue;
    if (meta.part === "problem") return meta;
    fallback ??= meta;
  }
  return fallback;
}

/** Collects every `problemId` currently placed anywhere on the whiteboard. */
export function getPlacedMathaticProblemIds(doc: BoardDocument): Set<string> {
  const ids = new Set<string>();
  for (const el of Object.values(doc.elements)) {
    const meta = readMathaticMeta(el);
    if (meta && meta.part === "problem") {
      ids.add(meta.problemId);
    }
  }
  return ids;
}

/**
 * Finds the active BDMO paper context for an empty page by scanning backwards
 * from `targetPageId` (or from the end of the board) to the most recent page
 * containing a Mathatic paper problem, and collects every problem number from
 * that paper already placed on the board.
 */
export function getActiveMathaticPaper(
  doc: BoardDocument,
  targetPageId: PageId,
): ActiveMathaticPaper | null {
  const elementsByPage = new Map<PageId, BoardElement[]>();
  for (const el of Object.values(doc.elements)) {
    const list = elementsByPage.get(el.pageId) ?? [];
    list.push(el);
    elementsByPage.set(el.pageId, list);
  }

  const pageOrder = doc.pages.map((p) => p.id);
  const targetIdx = pageOrder.indexOf(targetPageId);
  const searchOrder: PageId[] =
    targetIdx >= 0
      ? [
          ...pageOrder.slice(0, targetIdx).reverse(),
          ...pageOrder.slice(targetIdx + 1),
        ]
      : [...pageOrder].reverse();

  let anchor: MathaticElementMeta | null = null;
  for (const pid of searchOrder) {
    const meta = readMathaticPageMeta(elementsByPage.get(pid) ?? []);
    if (meta?.paperId) {
      anchor = meta;
      break;
    }
  }
  if (!anchor?.paperId) return null;

  const placedNumbers = new Set<number>();
  for (const el of Object.values(doc.elements)) {
    const meta = readMathaticMeta(el);
    if (meta && meta.part === "problem" && meta.paperId === anchor.paperId && meta.number !== null) {
      placedNumbers.add(meta.number);
    }
  }

  return {
    paperId: anchor.paperId,
    paperTitle: anchor.paperTitle,
    year: anchor.year,
    category: anchor.category,
    round: anchor.round,
    lang: anchor.lang,
    lastNumber: anchor.number,
    placedNumbers,
  };
}
