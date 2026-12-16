/**
 * Server implementations behind the single-board RPC declarations in this directory.
 * Split from the sibling RPC file so the declaration file carries no
 * DB/Drizzle imports and stays safe to include in client route graphs.
 */

import type { Database } from "@orbmeet/db";
import { meetings, meetingWhiteboards, spaces, whiteboardRevisions, whiteboards } from "@orbmeet/db/schema";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import type { AuthFnContext } from "@/app/bootstrap/middleware";
import { AppError, Errors } from "@/lib/app-errors";
import { assertPastMeetingManager } from "@/modules/meetings/server/access/access-assertions";
import { authorizeInMeeting, userSubject } from "@/modules/meetings/server/runtime/client.server";
import { assertSpaceCapability, getSpaceAccess, retainsSpaceViewerSql } from "@/modules/spaces/server/helpers";
import { ensurePersonalSpace } from "@/modules/spaces/server/personal";
import { presentOnMeetingSurface } from "@/modules/whiteboards/server/surface-state.server";
import { getRunChanges } from "@/platform/database/db-utils";
import type {
  CreateMeetingWhiteboardInput,
  CreateSpaceWhiteboardInput,
  MeetingWhiteboardCopyPolicyInput,
  PresentWhiteboardInput,
  RenameWhiteboardInput,
  RestoreWhiteboardSnapshotInput,
  WhiteboardDocumentInput,
} from "./api.functions";
import { duplicateWhiteboard as duplicateWhiteboardDocument, presentWhiteboardInMeeting } from "./document-revisions";
import { cleanupFailedWhiteboardCopy, createMeetingWhiteboardDocument, createSpaceWhiteboard } from "./documents";
import { restoreWhiteboardFromRevision } from "./restores";

export async function getWhiteboardImpl({
  data,
  context: { user, db },
}: {
  data: WhiteboardDocumentInput;
  context: AuthFnContext;
}) {
  const [document] = await db
    .select({
      id: whiteboards.id,
      title: whiteboards.title,
      spaceId: whiteboards.spaceId,
      spaceKind: spaces.kind,
      spaceName: spaces.name,
      spaceSlug: spaces.slug,
      status: whiteboards.status,
      createdByUserId: whiteboards.createdByUserId,
      revisionId: sql<string>`${whiteboardRevisions.id}`,
      meetingId: sql<string>`${whiteboardRevisions.sourceMeetingId}`,
    })
    .from(whiteboards)
    .innerJoin(spaces, eq(spaces.id, whiteboards.spaceId))
    // Left-joined: a Whiteboard prepared outside a Meeting has no captured
    // revision, and it is still a document you can open. `revisionId` is
    // history, not identity.
    .leftJoin(whiteboardRevisions, eq(whiteboardRevisions.whiteboardId, whiteboards.id))
    .where(
      and(
        eq(whiteboards.id, data.whiteboardId),
        eq(whiteboards.status, "active"),
        isNull(spaces.archivedAt),
      ),
    )
    .orderBy(desc(whiteboardRevisions.revisionNumber))
    .limit(1);
  if (!document) throw Errors.NOT_FOUND("Whiteboard");
  const access = await assertSpaceCapability(db, document.spaceId, user.id, "canView").catch(() => {
    throw Errors.NOT_FOUND("Whiteboard");
  });
  return {
    ...document,
    spaceId: document.spaceKind === "shared" ? document.spaceId : null,
    contextKind: document.spaceKind === "personal" ? ("personal" as const) : ("space" as const),
    // A personal Space is not a place the user can navigate to, so naming it
    // tells them nothing. Absence of a Space label means "mine".
    contextName: document.spaceKind === "personal" ? null : document.spaceName,
    contextSlug: document.spaceKind === "shared" ? document.spaceSlug : null,
    canManageLifecycle: document.createdByUserId === user.id || access.capabilities.canManage,
  };
}

/** An open meeting whose room says `userId` may moderate it now. */
export async function requireMeetingModerator(db: Database, env: Env, meetingId: string, userId: string) {
  const meeting = await db.query.meetings.findFirst({
    where: { RAW: (row) => and(eq(row.id, meetingId), eq(row.status, "open"))! },
    columns: { id: true, spaceId: true },
  });
  if (!meeting) throw Errors.NOT_FOUND("Meeting");
  await authorizeInMeeting(env, meeting.id, userId);
  return meeting;
}

export async function setMeetingWhiteboardCopyPolicyImpl({
  data,
  context: { user, db },
}: {
  data: MeetingWhiteboardCopyPolicyInput;
  context: AuthFnContext;
}) {
  // The policy guards copies of a past meeting's capture, and managing a past
  // meeting is its Space's owner and admins' (there is no host once it ends).
  const meeting = await assertPastMeetingManager(db, data.meetingId, user.id);
  if (meeting.status !== "ended") {
    throw Errors.VALIDATION("Copy access is set once the Meeting has ended");
  }
  const updated = await db
    .update(meetingWhiteboards)
    .set({ allowParticipantCopy: data.allowParticipantCopy })
    .where(
      and(
        eq(meetingWhiteboards.meetingId, data.meetingId),
        eq(meetingWhiteboards.whiteboardId, data.whiteboardId),
      ),
    )
    .returning({ id: meetingWhiteboards.id });
  if (updated.length === 0) throw Errors.NOT_FOUND("Meeting Whiteboard");
  return { allowParticipantCopy: data.allowParticipantCopy };
}

const DEFINITE_PRESENT_REFUSAL_CODES = new Set([
  "MEETING_ENDED",
  "MEETING_CLOSED",
  "MEETING_ADMISSION_DENIED",
  "FORBIDDEN",
  "UNAUTHORIZED",
  "NOT_FOUND",
  "VALIDATION_ERROR",
  "CONFLICT",
]);

function isDefinitePresentationRefusal(error: unknown): boolean {
  return error instanceof AppError && DEFINITE_PRESENT_REFUSAL_CODES.has(error.code);
}

/** Present a durable Whiteboard, copying it across a Space boundary first. */
export async function presentWhiteboardImpl({
  data,
  context: { user, db, env },
}: {
  data: PresentWhiteboardInput;
  context: AuthFnContext;
}) {
  // The room presents for moderators too; ask it before copying anything.
  const meeting = await requireMeetingModerator(db, env, data.meetingId, user.id);
  const document = await presentWhiteboardInMeeting(db, env, {
    ...data,
    presentedByUserId: user.id,
  });
  // Only roll back on a definite coordinator refusal (e.g. meeting ended or
  // caller demoted). Transient D1 projection or transport errors can throw
  // *after* MeetingRoom has already persisted `surface.focus`, so deleting the
  // board on arbitrary errors would leave the live meeting pointing at a purged
  // whiteboard.
  try {
    const surface = await presentOnMeetingSurface(env, meeting.id, userSubject(user.id), document);
    return {
      surface,
      whiteboardId: document.whiteboardId,
      copiedFromWhiteboardId: document.copiedFromWhiteboardId,
    };
  } catch (error) {
    if (isDefinitePresentationRefusal(error)) {
      if (document.createdUsage) {
        await db
          .delete(meetingWhiteboards)
          .where(and(
            eq(meetingWhiteboards.id, document.meetingWhiteboardId),
            isNull(meetingWhiteboards.lastSharedSnapshotR2Key),
            isNull(meetingWhiteboards.focusedAt),
          ))
          .catch(() => undefined);
      }
      if (document.copiedFromWhiteboardId !== null) {
        await cleanupFailedWhiteboardCopy(db, env, document.whiteboardId);
      }
    }
    throw error;
  }
}

export async function createNewWhiteboardImpl({
  data,
  context: { user, db, env },
}: {
  data: CreateMeetingWhiteboardInput;
  context: AuthFnContext;
}) {
  const meeting = await requireMeetingModerator(db, env, data.meetingId, user.id);
  const document = await createMeetingWhiteboardDocument(db, meeting.id, user.id, {
    clientTimeZone: data.clientTimeZone,
  });
  if (!document) throw Errors.NOT_FOUND("Meeting");
  try {
    const surface = await presentOnMeetingSurface(env, meeting.id, userSubject(user.id), document);
    return { surface, whiteboardId: document.whiteboardId };
  } catch (error) {
    if (isDefinitePresentationRefusal(error)) {
      await db
        .delete(meetingWhiteboards)
        .where(and(
          eq(meetingWhiteboards.id, document.meetingWhiteboardId),
          isNull(meetingWhiteboards.lastSharedSnapshotR2Key),
          isNull(meetingWhiteboards.focusedAt),
        ))
        .catch(() => undefined);
      await cleanupFailedWhiteboardCopy(db, env, document.whiteboardId);
    }
    throw error;
  }
}

/**
 * Create a Whiteboard outside any Meeting. This is the ordinary path: a person
 * decides to make one and names it. No Meeting is started, nothing is
 * presented, and the document is immediately editable.
 */
export async function createWhiteboardImpl({
  data,
  context: { user, db },
}: {
  data: CreateSpaceWhiteboardInput;
  context: AuthFnContext;
}) {
  let spaceId = data.spaceId;
  if (spaceId) {
    await assertSpaceCapability(db, spaceId, user.id, "canView");
  } else {
    spaceId = await ensurePersonalSpace(db, user);
  }
  return createSpaceWhiteboard(db, {
    spaceId,
    title: data.title,
    createdByUserId: user.id,
  });
}

/**
 * A Whiteboard's Snapshots, newest first — the board's History panel.
 *
 * Snapshots are a byproduct, never a choice: one is written automatically when
 * a Meeting that presented this board ends. Labelling each by the Meeting that
 * produced it is what makes the list mean something, because "revision 4" tells
 * a teacher nothing and "Calculus · Jul 27" tells them everything.
 */
export async function listWhiteboardSnapshotsImpl({
  data,
  context: { user, db },
}: {
  data: WhiteboardDocumentInput;
  context: AuthFnContext;
}) {
  const board = await db.query.whiteboards.findFirst({
    where: { id: data.whiteboardId, status: "active" },
    columns: { id: true, spaceId: true },
  });
  if (!board) throw Errors.NOT_FOUND("Whiteboard");
  await assertSpaceCapability(db, board.spaceId, user.id, "canView").catch(() => {
    throw Errors.NOT_FOUND("Whiteboard");
  });
  const rows = await db
    .select({
      id: whiteboardRevisions.id,
      revisionNumber: whiteboardRevisions.revisionNumber,
      kind: whiteboardRevisions.kind,
      createdAt: whiteboardRevisions.createdAt,
      snapshotSize: whiteboardRevisions.snapshotSize,
      meetingId: whiteboardRevisions.sourceMeetingId,
      meetingTitle: meetings.title,
    })
    .from(whiteboardRevisions)
    // Left-joined: `source_meeting_id` is ON DELETE SET NULL, so a purged
    // Meeting must not take its Snapshot out of the list with it.
    .leftJoin(meetings, eq(meetings.id, whiteboardRevisions.sourceMeetingId))
    .where(eq(whiteboardRevisions.whiteboardId, board.id))
    .orderBy(desc(whiteboardRevisions.revisionNumber))
    .limit(100);
  return {
    snapshots: rows.map((row) => ({
      ...row,
      createdAt: row.createdAt.toISOString(),
    })),
  };
}

/**
 * Duplicate a Whiteboard. This lives in the board's own overflow menu, never in
 * the in-meeting picker: nobody should make a fork-or-not decision while thirty
 * students wait.
 */
export async function duplicateWhiteboardImpl({
  data,
  context: { user, db, env },
}: {
  data: WhiteboardDocumentInput;
  context: AuthFnContext;
}) {
  const board = await db.query.whiteboards.findFirst({
    where: { id: data.whiteboardId, status: "active" },
    columns: { id: true, spaceId: true },
  });
  if (!board) throw Errors.NOT_FOUND("Whiteboard");
  await assertSpaceCapability(db, board.spaceId, user.id, "canView").catch(() => {
    throw Errors.NOT_FOUND("Whiteboard");
  });
  return duplicateWhiteboardDocument(env, { whiteboardId: board.id, userId: user.id });
}

/**
 * Put a Whiteboard back to the state a Snapshot recorded.
 *
 * The one destructive thing History can do, so it is made undoable rather than
 * confirmable-and-final: the state being replaced is frozen as its own
 * `pre_restore` Snapshot first, and lands in this same list. "Are you sure?" is
 * a worse guarantee than a way back.
 */
export async function restoreWhiteboardSnapshotImpl({
  data,
  context: { user, db, env },
}: {
  data: RestoreWhiteboardSnapshotInput;
  context: AuthFnContext;
}) {
  const board = await db.query.whiteboards.findFirst({
    where: { id: data.whiteboardId, status: "active" },
    columns: { id: true, spaceId: true },
  });
  if (!board) throw Errors.NOT_FOUND("Whiteboard");
  // Clause 1, exactly as for rename: a Space is a class roster, and a member
  // who can erase the board by hand but not undo that by restoring would have
  // only the destructive half of the same power.
  await assertSpaceCapability(db, board.spaceId, user.id, "canView");

  return restoreWhiteboardFromRevision(db, env, {
    whiteboardId: data.whiteboardId,
    revisionId: data.revisionId,
    userId: user.id,
  });
}

export async function renameWhiteboardImpl({
  data,
  context: { user, db },
}: {
  data: RenameWhiteboardInput;
  context: AuthFnContext;
}) {
  const board = await db.query.whiteboards.findFirst({
    where: { id: data.whiteboardId, status: "active" },
    columns: { id: true, spaceId: true },
  });
  if (!board) throw Errors.NOT_FOUND("Whiteboard");
  // Clause 1: any Space member. Naming is part of editing a document, and a
  // Space is a class roster, not a review workflow — a member who can draw on
  // a board but cannot fix its name would be a strange kind of collaborator.
  await assertSpaceCapability(db, board.spaceId, user.id, "canView");
  const now = new Date();
  const result = await db
    .update(whiteboards)
    .set({ title: data.title, updatedAt: now })
    .where(
      and(
        eq(whiteboards.id, board.id),
        eq(whiteboards.status, "active"),
        retainsSpaceViewerSql(board.spaceId, user.id),
      ),
    )
    .run();
  if (getRunChanges(result) === 0) {
    const access = await getSpaceAccess(db, board.spaceId, user.id);
    if (!access?.capabilities.canView) {
      throw Errors.FORBIDDEN("Your Space access changed before the Whiteboard was renamed.");
    }
    throw Errors.CONFLICT("This Whiteboard was archived before it could be renamed.");
  }
  return { title: data.title, updatedAt: now.toISOString() };
}
