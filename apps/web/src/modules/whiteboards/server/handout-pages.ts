import { validateBoardDocument } from "@orbmeet/whiteboard-core/snapshot";

/**
 * Reconcile historical Meeting page markers with the immutable `BoardDocument`
 * that will be shown or exported. Pages are first-class records on `doc.pages`.
 */
export function filterCapturedHandoutPageIds(
  snapshot: unknown,
  requestedPageIds: readonly string[],
): string[] {
  const validated = validateBoardDocument(snapshot);
  if (!validated.ok) return [];
  const validPageIds = new Set(validated.document.pages.map((page) => page.id));
  return requestedPageIds.filter((pageId) => validPageIds.has(pageId));
}
