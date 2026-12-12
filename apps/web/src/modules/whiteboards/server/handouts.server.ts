import "@tanstack/react-start/server-only";
import type { Database } from "@orbmeet/db";
import { meetingWhiteboardPages, meetingWhiteboards, whiteboardRevisions, whiteboards } from "@orbmeet/db/schema";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { boundedStatements } from "@/platform/database/db-batching";
import { sanitizeDocumentAssetsForManifest, selectCapturedHandoutDocument } from "./handout-pages";
import { readStoredSnapshot } from "./snapshots.server";

export async function findCapturedWhiteboardRevisions(
  db: Database,
  meetingId: string,
  whiteboardId?: string,
) {
  return db
    .select({
      meetingWhiteboardId: meetingWhiteboards.id,
      whiteboardId: whiteboards.id,
      title: sql<string>`coalesce(${meetingWhiteboards.titleAtEnd}, ${whiteboards.title}, 'Whiteboard')`,
      revisionId: whiteboardRevisions.id,
      capturedAt: meetingWhiteboards.capturedAt,
      r2Key: whiteboardRevisions.snapshotR2Key,
      assetManifest: whiteboardRevisions.assetManifest,
      snapshotSize: whiteboardRevisions.snapshotSize,
      allowParticipantCopy: meetingWhiteboards.allowParticipantCopy,
      attachedAt: meetingWhiteboards.attachedAt,
    })
    .from(meetingWhiteboards)
    .innerJoin(whiteboards, eq(whiteboards.id, meetingWhiteboards.whiteboardId))
    .innerJoin(
      whiteboardRevisions,
      eq(whiteboardRevisions.id, meetingWhiteboards.capturedRevisionId),
    )
    .where(
      and(
        eq(meetingWhiteboards.meetingId, meetingId),
        whiteboardId === undefined ? undefined : eq(meetingWhiteboards.whiteboardId, whiteboardId),
      ),
    )
    .orderBy(asc(meetingWhiteboards.attachedAt), asc(meetingWhiteboards.id));
}

/**
 * Load recorded handout page IDs for one or more `meeting_whiteboards` attachments,
 * ordered consistently with SQLite `NULLS LAST` semantics so presented pages
 * always precede edited-only pages.
 */
export async function findMeetingHandoutPages(
  db: Database,
  meetingWhiteboardIds: string[],
): Promise<Map<string, string[]>> {
  if (meetingWhiteboardIds.length === 0) return new Map();
  const lookups = boundedStatements(meetingWhiteboardIds, (ids) =>
    db
      .select({
        meetingWhiteboardId: meetingWhiteboardPages.meetingWhiteboardId,
        pageId: meetingWhiteboardPages.pageId,
      })
      .from(meetingWhiteboardPages)
      .where(inArray(meetingWhiteboardPages.meetingWhiteboardId, ids))
      .orderBy(
        asc(meetingWhiteboardPages.meetingWhiteboardId),
        sql`${meetingWhiteboardPages.handoutOrder} IS NULL ASC`,
        asc(meetingWhiteboardPages.handoutOrder),
        sql`${meetingWhiteboardPages.firstPresentedAt} IS NULL ASC`,
        asc(meetingWhiteboardPages.firstPresentedAt),
        sql`${meetingWhiteboardPages.firstEditedAt} IS NULL ASC`,
        asc(meetingWhiteboardPages.firstEditedAt),
        asc(meetingWhiteboardPages.pageId),
      ));
  const rows = (await Promise.all(lookups)).flat();
  const pages = new Map<string, string[]>();
  for (const row of rows) {
    const ids = pages.get(row.meetingWhiteboardId) ?? [];
    ids.push(row.pageId);
    pages.set(row.meetingWhiteboardId, ids);
  }
  return pages;
}

/** Apply the recorded page order and revision asset manifest to every handout. */
export async function loadAuthorizedCapturedDocument(
  env: Env,
  input: { r2Key: string; recordedPageIds: readonly string[]; assetManifest: string | null },
) {
  const snapshot = await readStoredSnapshot(env, input.r2Key);
  if (!snapshot) return { document: null, pageIds: [], allowedAssetKeys: [] };
  const selected = selectCapturedHandoutDocument(snapshot.document, input.recordedPageIds);
  if (!selected.document) return { document: null, pageIds: [], allowedAssetKeys: [] };
  return {
    ...sanitizeDocumentAssetsForManifest(selected.document, input.assetManifest),
    pageIds: selected.pageIds,
  };
}
