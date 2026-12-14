/**
 * Server implementations behind the RPC declarations in this directory.
 * Split from the sibling RPC file so the declaration file carries no
 * DB/Drizzle imports and stays safe to include in client route graphs.
 */

import type { Database } from "@orbmeet/db";
import { meetingWhiteboards } from "@orbmeet/db/schema";
import type { BoardDocument } from "@orbmeet/whiteboard-core/document";
import { and, eq } from "drizzle-orm";
import { Errors } from "@/lib/app-errors";
import { runSerially } from "@/app/serial/serial";
import { enforceRateLimit } from "@/platform/http/rate-limit.server";
import { stagingWhiteboardPdfKey } from "@/platform/storage/r2-keys";
import { assertPastMeetingManager } from "@/modules/meetings/server/access/access-assertions";
import { canAccessMeetingHistory } from "@/modules/meetings/server/access/resource-access";
import { enqueueR2ObjectCleanup } from "@/modules/assets/server/r2-cleanup.server";
import { exportBoardPdfOnNode, pickPdfSidecarNode } from "@/modules/whiteboards/server/pdf-sidecar.server";
import { findCapturedWhiteboardRevisions, findMeetingHandoutPages, loadAuthorizedCapturedDocument } from "./handouts.server";
import { duplicateWhiteboard } from "@/modules/whiteboards/server/document-revisions";
import type { AuthFnContext } from "@/app/bootstrap/middleware";
import type { ExportMeetingPdfInput, HistoryRequestInput, SaveMeetingCopyInput } from "./export.functions";
import { ensurePersonalSpace } from "@/modules/spaces/server/personal";

async function assertExportAccess(db: Database, meetingId: string, userId: string) {
  if (!(await canAccessMeetingHistory(db, meetingId, userId))) {
    throw Errors.FORBIDDEN();
  }
}

/** Save an independent living Whiteboard from the exact Meeting capture. */
export async function saveMeetingWhiteboardCopyImpl({
  data,
  context: { user, db, env },
}: {
  data: SaveMeetingCopyInput;
  context: AuthFnContext;
}) {
  await assertExportAccess(db, data.meetingId, user.id);
  const [captured] = await db
    .select({
      meetingWhiteboardId: meetingWhiteboards.id,
      whiteboardId: meetingWhiteboards.whiteboardId,
      revisionId: meetingWhiteboards.capturedRevisionId,
      allowParticipantCopy: meetingWhiteboards.allowParticipantCopy,
    })
    .from(meetingWhiteboards)
    .where(
      and(
        eq(meetingWhiteboards.meetingId, data.meetingId),
        eq(meetingWhiteboards.whiteboardId, data.whiteboardId),
      ),
    )
    .limit(1);
  if (!captured?.revisionId) throw Errors.NOT_FOUND("Meeting Whiteboard version");
  if (!captured.allowParticipantCopy) await assertPastMeetingManager(db, data.meetingId, user.id);

  const [personalSpaceId, handoutPages] = await Promise.all([
    ensurePersonalSpace(db, user),
    findMeetingHandoutPages(db, [captured.meetingWhiteboardId]),
  ]);
  const recordedPageIds = handoutPages.get(captured.meetingWhiteboardId) ?? [];
  return duplicateWhiteboard(env, {
    whiteboardId: captured.whiteboardId,
    revisionId: captured.revisionId,
    destinationSpaceId: personalSpaceId,
    userId: user.id,
    handout: { recordedPageIds },
  });
}

export async function getWhiteboardSnapshotImpl({
  data,
  context: { user, db, env },
}: {
  data: HistoryRequestInput;
  context: AuthFnContext;
}) {
  // Nothing leaves this function until the access check has passed; waiting
  // for it first would only add a round trip to D1.
  const [, [captured]] = await Promise.all([
    assertExportAccess(db, data.meetingId, user.id),
    findCapturedWhiteboardRevisions(db, data.meetingId, data.whiteboardId),
  ]);
  if (!captured) return { snapshot: null, whiteboard: null, pageIds: [] };
  const handoutPages = await findMeetingHandoutPages(db, [captured.meetingWhiteboardId]);
  const recordedPageIds = handoutPages.get(captured.meetingWhiteboardId) ?? [];
  const selected = await loadAuthorizedCapturedDocument(env, {
    r2Key: captured.r2Key,
    recordedPageIds,
    assetManifest: captured.assetManifest,
  });
  if (!selected.document) return { snapshot: null, whiteboard: null, pageIds: [] };
  return {
    snapshot: selected.document,
    whiteboard: {
      ...captured,
      capturedAt: captured.capturedAt?.toISOString() ?? null,
      attachedAt: captured.attachedAt.toISOString(),
    },
    pageIds: selected.pageIds,
  };
}

export async function getMeetingWhiteboardHistoryImpl({
  data,
  context: { user, db },
}: {
  data: HistoryRequestInput;
  context: AuthFnContext;
}) {
  const [, captured, pdf] = await Promise.all([
    assertExportAccess(db, data.meetingId, user.id),
    findCapturedWhiteboardRevisions(db, data.meetingId),
    db.query.meetingArtifacts.findFirst({
      where: {
        RAW: (row) => and(eq(row.meetingId, data.meetingId), eq(row.type, "whiteboard_pdf"))!,
      },
      columns: { id: true },
    }),
  ]);
  if (captured.length === 0) {
    return { whiteboard: null, whiteboards: [], hasCapturedWhiteboards: false };
  }
  return {
    whiteboard: {
      ...captured[0],
      capturedAt: captured[0].capturedAt?.toISOString() ?? null,
      attachedAt: captured[0].attachedAt.toISOString(),
      hasPdf: Boolean(pdf),
    },
    whiteboards: captured.map((item) => ({
      ...item,
      capturedAt: item.capturedAt?.toISOString() ?? null,
      attachedAt: item.attachedAt.toISOString(),
      hasPdf: Boolean(pdf),
    })),
    // Meeting captures are readable without granting access to the living
    // Whiteboard they came from, so this is not an access flag despite its
    // former name — it says only whether this Meeting captured anything.
    hasCapturedWhiteboards: true,
  };
}

/**
 * Generate and publish a meeting whiteboard handout PDF server-side via the
 * isolated `whiteboard-pdf` sidecar, merging all captured handout pages.
 *
 * Strictly restricted to managers of an ended meeting (matching `handlePdfUpload`)
 * because publishing replaces the shared `whiteboard_pdf` artifact and charges the
 * meeting's billing principal.
 */
export async function exportMeetingWhiteboardPdfImpl({
  data,
  context: { user, db, env },
}: {
  data: ExportMeetingPdfInput;
  context: AuthFnContext;
}) {
  await enforceRateLimit(env, `whiteboard:export-pdf:${user.id}`);
  const meeting = await assertPastMeetingManager(db, data.meetingId, user.id);
  if (meeting.status !== "ended") {
    throw Errors.VALIDATION("Whiteboard PDF can only be exported after the meeting ends");
  }

  // Always export the meeting's full captured board set (never a partial single-board subset).
  const usages = await db.query.meetingWhiteboards.findMany({
    where: { meetingId: data.meetingId },
    columns: { captureStatus: true, capturedRevisionId: true },
  });
  if (
    usages.length === 0
    || usages.some((usage) => usage.captureStatus !== "captured" || !usage.capturedRevisionId)
  ) {
    throw Errors.CONFLICT("Meeting Whiteboards are not fully captured yet");
  }
  const captured = await findCapturedWhiteboardRevisions(db, data.meetingId);
  if (captured.length === 0) throw Errors.NOT_FOUND("Captured whiteboard");

  const handoutMap = await findMeetingHandoutPages(
    db,
    captured.map((c) => c.meetingWhiteboardId),
  );
  const loaded = await Promise.all(
    captured.map((item) =>
      loadAuthorizedCapturedDocument(env, {
        r2Key: item.r2Key,
        recordedPageIds: handoutMap.get(item.meetingWhiteboardId) ?? [],
        assetManifest: item.assetManifest,
      }),
    ),
  );
  const validDocs: BoardDocument[] = [];
  const allowedAssetKeys = new Set<string>();
  for (const entry of loaded) {
    if (!entry.document) continue;
    validDocs.push(entry.document);
    for (const key of entry.allowedAssetKeys) allowedAssetKeys.add(key);
  }
  if (validDocs.length === 0) throw Errors.NOT_FOUND("Whiteboard snapshot");

  const uploadId = crypto.randomUUID();
  const stagedKey = stagingWhiteboardPdfKey(data.meetingId, uploadId);
  // Register cleanup debt before writing to R2 so timeouts or publish failures
  // never strand an orphaned staged PDF object.
  await enqueueR2ObjectCleanup(db, [stagedKey], new Date(), { referenceWithinMs: 5 * 60_000 });
  const node = await pickPdfSidecarNode(db, env, uploadId);
  const exported = await exportBoardPdfOnNode(node, {
    documents: validDocs,
    destinationKey: stagedKey,
    allowedAssetKeys: [...allowedAssetKeys],
  });

  const published = await runSerially(
    env,
    {
      kind: "publishMeetingWhiteboardPdf",
      meetingId: data.meetingId,
      uploadId,
      fileSize: exported.size,
      userId: user.id,
    },
    { callerWaits: true },
  );
  if (published.kind === "quota_exceeded") {
    throw Errors.PLAN_LIMIT_REACHED("Storage quota exceeded");
  }
  if (published.kind !== "published") {
    throw Errors.VALIDATION("Exported PDF failed validation");
  }

  return {
    r2Key: published.r2Key,
    pages: exported.pages,
    size: exported.size,
  };
}
