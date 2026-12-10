import { WHITEBOARD_CONFIG } from "./config.ts";

/**
 * Pure vertical page-stack layout geometry.
 *
 * Pages are first-class records stacked vertically along X = 0 with a fixed
 * vertical gap (`PAGE_SPACING`), each rendered at its own width and height.
 */

export interface PageSize {
  id: string;
  width: number;
  height: number;
}

export interface PageStackEntry {
  id: string;
  index: number;
  x: number;
  y: number;
  width: number;
  height: number;
  bottom: number;
}

/** Compute the vertical stack coordinates of every page in document order. */
export function computePageStack(
  pages: readonly PageSize[],
  spacing = WHITEBOARD_CONFIG.PAGE_SPACING,
): PageStackEntry[] {
  const entries: PageStackEntry[] = [];
  let y = 0;
  for (let i = 0; i < pages.length; i += 1) {
    const page = pages[i];
    entries.push({
      id: page.id,
      index: i,
      x: 0,
      y,
      width: page.width,
      height: page.height,
      bottom: y + page.height,
    });
    y += page.height + spacing;
  }
  return entries;
}

/** Total height of the page stack from top of page 1 to bottom of last page. */
export function totalStackHeight(
  pages: readonly PageSize[],
  spacing = WHITEBOARD_CONFIG.PAGE_SPACING,
): number {
  if (pages.length === 0) return 0;
  let total = 0;
  for (let i = 0; i < pages.length; i += 1) {
    total += pages[i].height;
    if (i > 0) total += spacing;
  }
  return total;
}

/** Binary search for the page index owning stack coordinate `stackY` (clamped to valid range). */
export function findPageIndexAtY(
  stack: readonly PageStackEntry[],
  stackY: number,
): number {
  if (stack.length === 0) return -1;
  if (stackY <= stack[0].y) return 0;
  let low = 0;
  let high = stack.length - 1;
  let best = 0;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    if (stack[mid].y <= stackY) {
      best = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best;
}

/** Convert stack-space point `(stackX, stackY)` to a page's local `(x, y)` if inside its vertical band. */
export function stackToPagePoint(
  stack: readonly PageStackEntry[],
  stackX: number,
  stackY: number,
): { page: PageStackEntry; x: number; y: number } | null {
  const index = findPageIndexAtY(stack, stackY);
  if (index < 0) return null;
  const page = stack[index];
  return {
    page,
    x: stackX - page.x,
    y: stackY - page.y,
  };
}
