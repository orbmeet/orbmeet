/**
 * Mathatic Olympiad problem-bank contract matching `~/mathatic/src/lib/server/bdmo-api.ts`.
 */

export const MATHATIC_API_PREFIX = "/api/whiteboard/mathatic";

const MATHATIC_OLYMPIADS = ["bdmo"] as const;
export type MathaticOlympiad = (typeof MATHATIC_OLYMPIADS)[number];

export const MATHATIC_LOCALES = ["en", "bn"] as const;
export type MathaticLocale = (typeof MATHATIC_LOCALES)[number];

export const MATHATIC_CATEGORIES = [
  "primary",
  "junior",
  "secondary",
  "higher_secondary",
] as const;
export type MathaticCategory = (typeof MATHATIC_CATEGORIES)[number];

export const MATHATIC_ROUNDS = [
  "selection",
  "preliminary",
  "regional",
  "divisional",
  "national",
] as const;
export type MathaticRound = (typeof MATHATIC_ROUNDS)[number];

export const MATHATIC_TOPICS = [
  "algebra",
  "number_theory",
  "combinatorics",
  "geometry",
  "arithmetic",
  "logic",
] as const;
export type MathaticTopic = (typeof MATHATIC_TOPICS)[number];

export const MATHATIC_ALLOWED_OLYMPIADS: ReadonlySet<string> = new Set(MATHATIC_OLYMPIADS);

export const MATHATIC_ALLOWED_ENDPOINTS: ReadonlySet<string> = new Set([
  "meta",
  "sittings",
  "paper",
  "search",
  "random",
  "problem",
]);

export interface MathaticPaper {
  id: string;
  year: number;
  round: MathaticRound;
  variant: string | null;
  category: MathaticCategory;
  title: Record<MathaticLocale, string>;
  sitting: Record<MathaticLocale, string>;
}

export interface MathaticFigure {
  src: string;
  alt: string;
  interactiveSrc?: string;
}

export interface MathaticSitting {
  key: string;
  round: MathaticRound;
  variant: string | null;
  label: Record<MathaticLocale, string>;
  papers: MathaticPaper[];
}

export interface MathaticMetaResponse {
  years: number[];
  categories: MathaticCategory[];
  rounds: MathaticRound[];
  topics: MathaticTopic[];
}

export interface MathaticSittingsResponse {
  year: number;
  sittings: MathaticSitting[];
}

export interface MathaticProblemSummary {
  problemId: string;
  paper: MathaticPaper;
  number: number;
  others: number;
  statementHtml: string;
  lang: MathaticLocale;
  topics: string[];
  hasAnswer: boolean;
  hasSolution: boolean;
  figureMissing: boolean;
  url: string;
}

export interface MathaticPaperResponse {
  paper: MathaticPaper;
  problems: MathaticProblemSummary[];
}

export interface MathaticSearchResponse {
  total: number;
  page: number;
  totalPages: number;
  results: MathaticProblemSummary[];
}

export interface MathaticProblemDetail {
  problemId: string;
  paper: MathaticPaper | null;
  number: number | null;
  lang: MathaticLocale;
  requestedLang: MathaticLocale;
  fallback: boolean;
  languages: MathaticLocale[];
  topics: string[];
  hasFigure: boolean;
  figureMissing: boolean;
  hasAnswer: boolean;
  hasSolution: boolean;
  statementHtml: string;
  statementText: string;
  noteHtml: string | null;
  answerHtml: string | null;
  solutionHtml: string | null;
  solutionLang: MathaticLocale | null;
  figures: MathaticFigure[];
  solutionFigures: MathaticFigure[];
  url: string | null;
}

export const MATHATIC_CATEGORY_LABELS: Record<MathaticLocale, Record<MathaticCategory, string>> = {
  en: {
    primary: "Primary",
    junior: "Junior",
    secondary: "Secondary",
    higher_secondary: "Higher Secondary",
  },
  bn: {
    primary: "প্রাইমারি",
    junior: "জুনিয়র",
    secondary: "সেকেন্ডারি",
    higher_secondary: "হায়ার সেকেন্ডারি",
  },
};

export const MATHATIC_ROUND_LABELS: Record<MathaticLocale, Record<MathaticRound, string>> = {
  en: {
    selection: "Selection",
    preliminary: "Preliminary",
    regional: "Regional",
    divisional: "Divisional",
    national: "National",
  },
  bn: {
    selection: "বাছাই",
    preliminary: "প্রাথমিক",
    regional: "আঞ্চলিক",
    divisional: "বিভাগীয়",
    national: "জাতীয়",
  },
};

const MATHATIC_TOPIC_LABELS: Record<MathaticLocale, Record<MathaticTopic, string>> = {
  en: {
    algebra: "Algebra",
    number_theory: "Number theory",
    combinatorics: "Combinatorics",
    geometry: "Geometry",
    arithmetic: "Arithmetic",
    logic: "Logic",
  },
  bn: {
    algebra: "বীজগণিত",
    number_theory: "সংখ্যাতত্ত্ব",
    combinatorics: "কম্বিনেটরিক্স",
    geometry: "জ্যামিতি",
    arithmetic: "পাটিগণিত",
    logic: "যুক্তি",
  },
};

export function formatMathaticNumber(value: number, locale: MathaticLocale): string {
  return locale === "bn"
    ? new Intl.NumberFormat("bn-BD", { useGrouping: false }).format(value)
    : String(value);
}

export function formatMathaticTopicLabel(topic: string, locale: MathaticLocale): string {
  if ((MATHATIC_TOPICS as readonly string[]).includes(topic)) {
    return MATHATIC_TOPIC_LABELS[locale][topic as MathaticTopic];
  }
  return topic;
}

export function formatMathaticPaperLabel(
  paper: Pick<MathaticPaper, "title" | "category">,
  locale: MathaticLocale,
): string {
  const title = paper.title[locale] || paper.title.en;
  const category = MATHATIC_CATEGORY_LABELS[locale][paper.category] ?? paper.category;
  return `${title} · ${category}`;
}

export function formatMathaticProblemHeader(
  paper: Pick<MathaticPaper, "title" | "category"> | null,
  number: number | null,
  locale: MathaticLocale,
): string {
  if (!paper) return "Mathatic";
  const base = formatMathaticPaperLabel(paper, locale);
  if (number === null) return base;
  return `${base} · #${formatMathaticNumber(number, locale)}`;
}
