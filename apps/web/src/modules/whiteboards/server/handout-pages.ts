import type { BoardDocument } from "@orbmeet/whiteboard-core/document";
import { filterBoardDocumentPages, validateBoardDocument } from "@orbmeet/whiteboard-core/snapshot";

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

/**
 * Filter a captured `BoardDocument` to the Meeting's recorded handout pages.
 *
 * Privacy invariant:
 * - If no handout pages were recorded for this Meeting attachment (`recordedPageIds.length === 0`),
 *   the whole captured board is the handout.
 * - If handout pages WERE recorded (`recordedPageIds.length > 0`), only pages present in both
 *   `recordedPageIds` and `snapshot` may be exposed. If none remain (e.g. all recorded pages were
 *   deleted before capture), return `document: null` rather than leaking unshared Space pages.
 */
export function selectCapturedHandoutDocument(
  snapshot: BoardDocument,
  recordedPageIds: readonly string[],
): { document: BoardDocument | null; pageIds: string[] } {
  if (recordedPageIds.length === 0) {
    return { document: snapshot, pageIds: [] };
  }
  const pageIds = filterCapturedHandoutPageIds(snapshot, recordedPageIds);
  if (pageIds.length === 0) {
    return { document: null, pageIds: [] };
  }
  return {
    document: filterBoardDocumentPages(snapshot, pageIds),
    pageIds,
  };
}
