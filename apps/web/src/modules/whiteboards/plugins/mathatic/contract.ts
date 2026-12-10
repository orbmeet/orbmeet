/**
 * Mathatic Olympiad problem-bank contract (decoupled app-level plugin,
 * moved out of `@orbmeet/whiteboard-core`).
 */

export const MATHATIC_API_PREFIX = "/api/whiteboard/mathatic";
const MATHATIC_OLYMPIADS = ["bdmo"] as const;
export const MATHATIC_ALLOWED_OLYMPIADS: ReadonlySet<string> = new Set(MATHATIC_OLYMPIADS);
export const MATHATIC_ALLOWED_ENDPOINTS: ReadonlySet<string> = new Set([
  "meta",
  "catalog",
  "problems",
  "random",
  "search",
  "files",
]);
export type MathaticLocale = "en" | "bn";
export const MATHATIC_CATEGORIES = ["primary", "junior", "secondary", "higher_secondary"] as const;
export type MathaticCategory = (typeof MATHATIC_CATEGORIES)[number];
type MathaticRound = "selection" | "preliminary" | "regional" | "divisional" | "national";
type MathaticTopic = "algebra" | "combinatorics" | "geometry" | "number_theory";

export interface MathaticProblemSummary {
  id: string;
  year: number;
  category: MathaticCategory;
  round: MathaticRound;
  problemNumber: number;
  topic?: MathaticTopic | null;
  title?: string | null;
  statementHtml: string;
  answerHtml?: string | null;
  solutionHtml?: string | null;
  figures?: string[];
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
