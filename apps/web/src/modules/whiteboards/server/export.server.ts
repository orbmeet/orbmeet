/**
 * Server implementations behind the RPC declarations in this directory.
 * Split from the sibling RPC file so the declaration file carries no
 * DB/Drizzle imports and stays safe to include in client route graphs.
 */

import type { Database } from "@orbmeet/db";
import { meetingWhiteboardPages, meetingWhiteboards, whiteboardRevisions, whiteboards } from "@orbmeet/db/schema";
import type { BoardDocument } from "@orbmeet/whiteboard-core/document";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { Errors } from "@/lib/app-errors";
import { runSerially } from "@/app/serial/serial";
import { boundedStatements } from "@/platform/database/db-batching";
import { stagingWhiteboardPdfKey } from "@/platform/storage/r2-keys";
import { assertPastMeetingManager } from "@/modules/meetings/server/access/access-assertions";
import { canAccessMeetingHistory } from "@/modules/meetings/server/access/resource-access";
import { nodeForNewBoard } from "@/modules/whiteboards/server/board-placement.server";
import { exportBoardPdfOnNode } from "@/modules/whiteboards/server/pdf-sidecar.server";
import { readStoredSnapshot } from "@/modules/whiteboards/server/sync-commands.server";
import { duplicateWhiteboard } from "@/modules/whiteboards/server/document-revisions";
import { selectCapturedHandoutDocument } from "@/modules/whiteboards/server/handout-pages";
import type { AuthFnContext } from "@/app/bootstrap/middleware";
import type { SaveMeetingCopyInput } from "./export.functions";
import type { HistoryRequestInput } from "./export.functions";
import { ensurePersonalSpace } from "@/modules/spaces/server/personal";

export type WhiteboardSnapshotExport = BoardDocument;

async function assertExportAccess(db: Database, meetingId: string, userId: string) {
  if (!(await canAccessMeetingHistory(db, meetingId, userId))) {
    throw Errors.FORBIDDEN();
  }
}

async function findCapturedWhiteboardRevisions(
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
        whiteboardId ? eq(meetingWhiteboards.whiteboardId, whiteboardId) : undefined,
      ),
    )
    .orderBy(asc(meetingWhiteboards.attachedAt), asc(meetingWhiteboards.id));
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

  const personalSpaceId = await ensurePersonalSpace(db, user);
  return duplicateWhiteboard(env, {
    whiteboardId: captured.whiteboardId,
    revisionId: captured.revisionId,
    destinationSpaceId: personalSpaceId,
    userId: user.id,
  });
}

async function findHandoutPages(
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
        asc(meetingWhiteboardPages.handoutOrder),
        asc(meetingWhiteboardPages.firstPresentedAt),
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
  const [snapshot, handoutPages] = await Promise.all([
    readStoredSnapshot<WhiteboardSnapshotExport>(env, captured.r2Key),
    findHandoutPages(db, [captured.meetingWhiteboardId]),
  ]);
  if (!snapshot) return { snapshot: null, whiteboard: null, pageIds: [] };
  const recordedPageIds = handoutPages.get(captured.meetingWhiteboardId) ?? [];
  const selected = selectCapturedHandoutDocument(snapshot, recordedPageIds);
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
 */
export async function exportMeetingWhiteboardPdfImpl({
  data,
  context: { user, db, env },
}: {
  data: HistoryRequestInput;
  context: AuthFnContext;
}) {
  const meeting = await assertPastMeetingManager(db, data.meetingId, user.id);
  if (meeting.status !== "ended") {
    throw Errors.VALIDATION("Whiteboard PDF can only be exported after the meeting ends");
  }
  const captured = await findCapturedWhiteboardRevisions(db, data.meetingId, data.whiteboardId);
  if (captured.length === 0) throw Errors.NOT_FOUND("Captured whiteboard");

  const handoutMap = await findHandoutPages(
    db,
    captured.map((c) => c.meetingWhiteboardId),
  );
  const docs = await Promise.all(
    captured.map(async (item) => {
      const snap = await readStoredSnapshot<BoardDocument>(env, item.r2Key);
      if (!snap) return null;
      const recorded = handoutMap.get(item.meetingWhiteboardId) ?? [];
      return selectCapturedHandoutDocument(snap, recorded).document;
    }),
  );
  const validDocs = docs.filter((d): d is BoardDocument => d !== null);
  if (validDocs.length === 0) throw Errors.NOT_FOUND("Whiteboard snapshot");

  const uploadId = crypto.randomUUID();
  const stagedKey = stagingWhiteboardPdfKey(data.meetingId, uploadId);
  const node = await nodeForNewBoard(db, env, {}, uploadId);
  const exported = await exportBoardPdfOnNode(node, {
    documents: validDocs,
    destinationKey: stagedKey,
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
