import * as v from "valibot";

export const PAGE_BACKGROUNDS = [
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
