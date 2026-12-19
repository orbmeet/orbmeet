import * as v from "valibot";

const PAGE_BACKGROUNDS = [
  "white",
  "white-dots",
  "white-lines",
  "white-grid",
  "dark",
  "dark-dots",
  "dark-lines",
  "dark-grid",
] as const;

export type PageBackground = (typeof PAGE_BACKGROUNDS)[number];
export const DEFAULT_PAGE_BACKGROUND: PageBackground = "white";

export const PAGE_BACKGROUND_TONES = ["white", "dark"] as const;
export type PageBackgroundTone = (typeof PAGE_BACKGROUND_TONES)[number];

export const PAGE_BACKGROUND_PATTERNS = ["plain", "dots", "lines", "grid"] as const;
export type PageBackgroundPattern = (typeof PAGE_BACKGROUND_PATTERNS)[number];

export const pageBackgroundSchema = v.picklist(PAGE_BACKGROUNDS, "Invalid page background");

const VALID_BACKGROUNDS: ReadonlySet<string> = new Set(PAGE_BACKGROUNDS);

export function isPageBackground(value: unknown): value is PageBackground {
  return typeof value === "string" && VALID_BACKGROUNDS.has(value);
}

export function parsePageBackground(value: unknown): PageBackground {
  return isPageBackground(value) ? value : DEFAULT_PAGE_BACKGROUND;
}

export function isDarkPageBackground(background: PageBackground): boolean {
  return background.startsWith("dark");
}

export function splitPageBackground(background: PageBackground): {
  tone: PageBackgroundTone;
  pattern: PageBackgroundPattern;
} {
  const tone: PageBackgroundTone = isDarkPageBackground(background) ? "dark" : "white";
  const pattern: PageBackgroundPattern = background.endsWith("-dots")
    ? "dots"
    : background.endsWith("-lines")
      ? "lines"
      : background.endsWith("-grid")
        ? "grid"
        : "plain";
  return { tone, pattern };
}

export function composePageBackground(
  tone: PageBackgroundTone,
  pattern: PageBackgroundPattern,
): PageBackground {
  return pattern === "plain" ? tone : `${tone}-${pattern}`;
}
