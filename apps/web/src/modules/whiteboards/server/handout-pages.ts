import type { BoardDocument } from "@orbmeet/whiteboard-core/document";
import {
  filterBoardDocumentAssets,
  filterBoardDocumentPages,
  validateBoardDocument,
} from "@orbmeet/whiteboard-core/snapshot";
import { whiteboardAssetKeyOfSrc } from "@orbmeet/whiteboard-core/whiteboard-asset-key";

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
 *   `recordedPageIds` and `snapshot` may be exposed, strictly in `recordedPageIds` order.
 *   If none remain (e.g. all recorded pages were deleted before capture), return `document: null`
 *   rather than leaking unshared Space pages.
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
  const filtered = filterBoardDocumentPages(snapshot, pageIds);
  return {
    document: filtered,
    pageIds: filtered ? filtered.pages.map((p) => p.id) : [],
  };
}

/** Parse a persisted `whiteboard_revisions.asset_manifest` JSON array into a Set of R2 keys. */
function parseRevisionAssetManifest(assetManifest: string | null | undefined): Set<string> {
  if (!assetManifest) return new Set();
  try {
    const parsed: unknown = JSON.parse(assetManifest);
    if (!Array.isArray(parsed)) return new Set();
    const keys = new Set<string>();
    for (const item of parsed) {
      if (typeof item === "string" && item.length > 0) keys.add(item);
    }
    return keys;
  } catch {
    return new Set();
  }
}

/**
 * Strip any unauthorized R2 asset references (and image elements pointing to them)
 * against a revision's persisted `asset_manifest`. Inline `data:` image URIs remain
 * allowed because they carry their own bytes and never trigger R2 fetches.
 */
export function sanitizeDocumentAssetsForManifest(
  doc: BoardDocument,
  assetManifest: string | null | undefined,
): { document: BoardDocument; allowedAssetKeys: string[] } {
  const authorized = parseRevisionAssetManifest(assetManifest);
  const sanitized = filterBoardDocumentAssets(doc, (src) => {
    if (src.startsWith("data:")) return true;
    const key = whiteboardAssetKeyOfSrc(src);
    return key !== null && authorized.has(key);
  });
  const allowedAssetKeys: string[] = [];
  const seen = new Set<string>();
  for (const asset of Object.values(sanitized.assets)) {
    const key = whiteboardAssetKeyOfSrc(asset.src);
    if (key && authorized.has(key) && !seen.has(key)) {
      seen.add(key);
      allowedAssetKeys.push(key);
    }
  }
  return { document: sanitized, allowedAssetKeys };
}
