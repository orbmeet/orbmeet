import {
  extractBoardOutline,
  validateBoardDocument,
} from "@orbmeet/whiteboard-core/snapshot";

/** Total character budget across all captured boards in a meeting summary. */
export const BOARD_OUTLINE_MAX_CHARS = 4_000;

/**
 * One line per page — words, LaTeX math, truth tables, ink & image counts —
 * extracted directly from our canonical `BoardDocument`.
 */
export function outlineFromSnapshot(snapshot: unknown, title: string): string[] {
  const validated = validateBoardDocument(snapshot);
  if (!validated.ok) return [];
  return extractBoardOutline(validated.document, title);
}

/** Lines from several boards, cut to the budget at a line boundary. */
export function joinBoardOutlines(lines: readonly string[]): string {
  const kept: string[] = [];
  let length = 0;
  for (const line of lines) {
    if (length + line.length + 1 > BOARD_OUTLINE_MAX_CHARS) break;
    kept.push(line);
    length += line.length + 1;
  }
  return kept.join("\n");
}
