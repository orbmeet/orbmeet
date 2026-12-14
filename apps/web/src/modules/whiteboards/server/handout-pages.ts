import type { BoardDocument } from "@orbmeet/whiteboard-core/document";
import {
  filterBoardDocumentAssets,
  filterBoardDocumentPages,
} from "@orbmeet/whiteboard-core/snapshot";
import { whiteboardAssetKeyOfSrc } from "@orbmeet/whiteboard-core/whiteboard-asset-key";

/** With no markers the whole capture was shared. Stale markers must yield an empty handout. */
export function selectCapturedHandoutDocument(
  snapshot: BoardDocument,
  recordedPageIds: readonly string[],
): { document: BoardDocument | null; pageIds: string[] } {
  if (recordedPageIds.length === 0) {
    return { document: snapshot, pageIds: [] };
  }
  const filtered = filterBoardDocumentPages(snapshot, recordedPageIds);
  return {
    document: filtered,
    pageIds: filtered ? filtered.pages.map((p) => p.id) : [],
  };
}

/** Parse a persisted `whiteboard_revisions.asset_manifest` JSON array into a Set of R2 keys. */
export function parseRevisionAssetManifest(assetManifest: string | null | undefined): Set<string> {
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
