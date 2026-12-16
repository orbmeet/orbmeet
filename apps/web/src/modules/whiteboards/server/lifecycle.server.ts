import type { Database } from "@orbmeet/db";
import {
  meetings,
  meetingWhiteboards,
  whiteboardAssetReferences,
  whiteboardAssets,
  whiteboardRevisionAssetReferences,
  whiteboardRevisions,
  whiteboards,
} from "@orbmeet/db/schema";
import { and, eq, sql } from "drizzle-orm";
import type { AuthFnContext } from "@/app/bootstrap/middleware";
import { runSerially } from "@/app/serial/serial";
import { Errors } from "@/lib/app-errors";
import { logWarn } from "@/lib/logger";
import { enqueueR2ObjectCleanup } from "@/modules/assets/server/r2-cleanup.server";
import { assertSpaceCapability } from "@/modules/spaces/server/helpers";
import type { WhiteboardDocumentInput } from "./api.functions";
import { refreshBoardAuthority } from "./meeting/authority.server";
import { startWhiteboardPurge } from "./purge.server";

async function assertWhiteboardLifecycleAuthority(
  db: Database,
  board: { spaceId: string; createdByUserId: string | null },
  userId: string,
) {
  // A board's creator manages it like a Space manager does, for as long as
  // they still belong to its Space.
  const access = await assertSpaceCapability(db, board.spaceId, userId, "canView");
  if (board.createdByUserId !== userId && !access.capabilities.canManage) throw Errors.FORBIDDEN();
}

/** Archive is the normal reversible removal path for a durable Whiteboard. */
export async function archiveWhiteboardImpl({
  data,
  context: { user, env },
}: {
  data: WhiteboardDocumentInput;
  context: AuthFnContext;
}) {
  return runSerially(env, { kind: "archiveWhiteboard", whiteboardId: data.whiteboardId, actorUserId: user.id }, { callerWaits: true });
}

/** Archive a board; runs in its serial scope, with every other change to its lifecycle. */
export async function archiveWhiteboard(
  db: Database,
  env: Env,
  { whiteboardId, actorUserId }: { whiteboardId: string; actorUserId: string },
): Promise<{ archivedAt: string }> {
  const board = await db.query.whiteboards.findFirst({
    where: { id: whiteboardId, status: "active" },
    columns: { id: true, syncRoomId: true, spaceId: true, createdByUserId: true },
  });
  if (!board) throw Errors.NOT_FOUND("Whiteboard");
  await assertWhiteboardLifecycleAuthority(db, board, actorUserId);
  const openUse = await db
    .select({ id: meetingWhiteboards.id })
    .from(meetingWhiteboards)
    .innerJoin(meetings, eq(meetings.id, meetingWhiteboards.meetingId))
    .where(and(eq(meetingWhiteboards.whiteboardId, board.id), eq(meetings.status, "open")))
    .limit(1);
  if (openUse.length > 0) {
    throw Errors.CONFLICT("End the Meeting using this Whiteboard before archiving it");
  }

  const now = new Date();
  const updated = await db
    .update(whiteboards)
    .set({
      status: "archived",
      archivedAt: now,
      updatedAt: now,
    })
    .where(
      and(
        eq(whiteboards.id, board.id),
        eq(whiteboards.status, "active"),
        // A meeting may have started using the board since the check above.
        sql`not exists (
          select 1
          from ${meetingWhiteboards}
          inner join ${meetings}
            on ${meetings.id} = ${meetingWhiteboards.meetingId}
          where ${meetingWhiteboards.whiteboardId} = ${board.id}
            and ${meetings.status} = 'open'
        )`,
      ),
    )
    .returning({ id: whiteboards.id });
  if (updated.length === 0) {
    throw Errors.CONFLICT("This Whiteboard changed. Refresh and try again.");
  }

  // D1 `status = 'archived'` is the source of truth; nudge the room so any live
  // solo sockets disconnect immediately instead of waiting for the next sweep.
  await refreshBoardAuthority(env, board.syncRoomId).catch((error) => {
    logWarn("[whiteboard] archive authority refresh failed", { whiteboardId: board.id }, error);
  });
  return { archivedAt: now.toISOString() };
}

export async function restoreArchivedWhiteboardImpl({
  data,
  context: { user, env },
}: {
  data: WhiteboardDocumentInput;
  context: AuthFnContext;
}) {
  return runSerially(env, {
    kind: "restoreArchivedWhiteboard",
    whiteboardId: data.whiteboardId,
    actorUserId: user.id,
  }, { callerWaits: true });
}

/** Bring an archived board back; runs in its serial scope. */
export async function restoreArchivedWhiteboard(
  db: Database,
  _env: Env,
  { whiteboardId, actorUserId }: { whiteboardId: string; actorUserId: string },
): Promise<{ restoredAt: string }> {
  const board = await db.query.whiteboards.findFirst({
    where: { id: whiteboardId, status: "archived" },
    columns: {
      id: true,
      syncRoomId: true,
      spaceId: true,
      createdByUserId: true,
      archivedAt: true,
    },
  });
  if (!board) throw Errors.NOT_FOUND("Archived Whiteboard");
  await assertWhiteboardLifecycleAuthority(db, board, actorUserId);

  const now = new Date();
  const restored = await db
    .update(whiteboards)
    .set({
      status: "active",
      archivedAt: null,
      updatedAt: now,
    })
    .where(and(eq(whiteboards.id, board.id), eq(whiteboards.status, "archived")))
    .returning({ id: whiteboards.id });
  if (restored.length === 0) {
    throw Errors.CONFLICT("This Whiteboard is no longer archived");
  }
  return { restoredAt: now.toISOString() };
}

/**
 * Permanently delete an archived Whiteboard only when it has never appeared in
 * Meeting history. Used boards remain archived so their Meeting record
 * keeps a valid document identity until the owning Space is deleted.
 */
export async function deleteArchivedWhiteboardImpl({
  data,
  context: { user, env },
}: {
  data: WhiteboardDocumentInput;
  context: AuthFnContext;
}) {
  return runSerially(env, {
    kind: "deleteArchivedWhiteboard",
    whiteboardId: data.whiteboardId,
    actorUserId: user.id,
  }, { callerWaits: true });
}

/** Delete an archived board for good; runs in its serial scope. */
export async function deleteArchivedWhiteboard(
  db: Database,
  env: Env,
  { whiteboardId, actorUserId }: { whiteboardId: string; actorUserId: string },
): Promise<{ success: true }> {
  const board = await db.query.whiteboards.findFirst({
    where: { id: whiteboardId, status: "archived" },
    columns: { id: true, spaceId: true, createdByUserId: true },
  });
  if (!board) throw Errors.NOT_FOUND("Archived Whiteboard");
  await assertWhiteboardLifecycleAuthority(db, board, actorUserId);
  const usage = await db.query.meetingWhiteboards.findFirst({
    where: { whiteboardId: board.id },
    columns: { id: true },
  });
  if (usage) {
    throw Errors.CONFLICT(
      "This Whiteboard is part of Meeting history and must remain archived until its Space is deleted",
    );
  }
  const revisionPin = await db
    .select({ r2Key: whiteboardRevisionAssetReferences.r2Key })
    .from(whiteboardRevisionAssetReferences)
    .innerJoin(
      whiteboardRevisions,
      eq(whiteboardRevisions.id, whiteboardRevisionAssetReferences.revisionId),
    )
    .innerJoin(
      whiteboardAssets,
      eq(whiteboardAssets.r2Key, whiteboardRevisionAssetReferences.r2Key),
    )
    .where(
      and(
        eq(whiteboardAssets.whiteboardId, board.id),
        sql`${whiteboardRevisions.whiteboardId} <> ${board.id}`,
      ),
    )
    .limit(1);
  if (revisionPin.length > 0) {
    throw Errors.CONFLICT(
      "This Whiteboard supplied content used by another Whiteboard's history and must remain archived",
    );
  }
  const referencedSourceKeys = await db
    .select({ r2Key: whiteboardAssetReferences.r2Key })
    .from(whiteboardAssetReferences)
    .where(eq(whiteboardAssetReferences.whiteboardId, board.id));
  // Queue before deleting the referrer. The cleanup queue waits out a grace
  // period and rechecks every relational owner before deleting.
  await enqueueR2ObjectCleanup(
    db,
    referencedSourceKeys.map((row) => row.r2Key),
  );
  // Started before the delete, so a committed delete always has its purge;
  // the job waits to see the row gone and keeps a board whose delete did
  // not land (see purge.server.ts).
  await startWhiteboardPurge(env, board.id);
  const deleted = await db
    .delete(whiteboards)
    .where(
      and(
        eq(whiteboards.id, board.id),
        eq(whiteboards.status, "archived"),
        sql`not exists (
          select 1 from ${meetingWhiteboards}
          where ${meetingWhiteboards.whiteboardId} = ${board.id}
        )`,
        sql`not exists (
          select 1
          from ${whiteboardRevisionAssetReferences} as rev_ref
          inner join ${whiteboardRevisions} as rev on rev.id = rev_ref.revision_id
          inner join ${whiteboardAssets} as asset on asset.r2_key = rev_ref.r2_key
          where asset.whiteboard_id = ${board.id}
            and rev.whiteboard_id <> ${board.id}
        )`,
      ),
    )
    .returning({ id: whiteboards.id });
  if (deleted.length === 0) {
    throw Errors.CONFLICT("This Whiteboard changed. Refresh and try again.");
  }
  return { success: true };
}

