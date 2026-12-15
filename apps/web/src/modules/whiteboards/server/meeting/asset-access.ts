import type { Database } from "@orbmeet/db";
import {
  meetingAdmissions,
  meetingConnections,
  meetings,
  meetingWhiteboards,
  meetingWhiteboardSurfaces,
  spaceMembers,
  spaces,
  users,
  whiteboards,
} from "@orbmeet/db/schema";
import { and, eq, isNotNull, isNull, or } from "drizzle-orm";
import { connectionIsUnfinished } from "@/modules/meetings/server/connection/state";

/** Single-query current-access check for immutable whiteboard asset reads. */
export async function canActiveParticipantReadWhiteboardAsset(
  db: Database,
  input: {
    meetingId: string;
    connectionId: string;
    participantIdentity: string;
  },
): Promise<boolean> {
  const [participant] = await db
    .select({
      userId: meetingConnections.userId,
      spaceKind: meetings.spaceKind,
      subjectType: meetingAdmissions.subjectType,
      spaceArchivedAt: spaces.archivedAt,
      membershipRole: spaceMembers.role,
      userRowId: users.id,
      userDeletionStartedAt: users.deletionStartedAt,
    })
    .from(meetingConnections)
    .innerJoin(
      meetings,
      and(
        eq(meetings.id, meetingConnections.meetingId),
        eq(meetings.status, "open"),
        isNull(meetings.closingAt),
      ),
    )
    .innerJoin(spaces, eq(spaces.id, meetings.spaceId))
    .innerJoin(
      meetingAdmissions,
      and(
        eq(meetingAdmissions.id, meetingConnections.admissionId),
        eq(meetingAdmissions.meetingId, meetings.id),
        eq(meetingAdmissions.admissionStatus, "approved"),
      ),
    )
    .leftJoin(
      spaceMembers,
      and(
        eq(spaceMembers.spaceId, meetings.spaceId),
        eq(spaceMembers.userId, meetingConnections.userId),
      ),
    )
    .leftJoin(users, eq(users.id, meetingConnections.userId))
    .where(
      and(
        eq(meetingConnections.id, input.connectionId),
        eq(meetingConnections.meetingId, input.meetingId),
        eq(meetingConnections.livekitIdentity, input.participantIdentity),
        connectionIsUnfinished(),
      ),
    )
    .limit(1);

  if (!participant) return false;
  if (participant.spaceArchivedAt !== null) return false;
  if (participant.userId && (participant.userRowId === null || participant.userDeletionStartedAt !== null)) {
    return false;
  }
  if (participant.spaceKind === "personal") return true;
  if (participant.subjectType === "guest") return true;
  if (!participant.userId) return false;

  // A shared Space adds revocation on top of the admission: removing a member
  // mid-meeting has to take their asset reads with it.
  return participant.membershipRole !== null;
}

/**
 * Single-query authorization for a whiteboard asset JWT (meeting participant or
 * recorder). Binds the token's `meetingId`, open surface, focused board, active
 * connection/egress, and non-deleted/shared-space standing into one D1 JOIN.
 */
export async function canWhiteboardTokenReadAsset(
  db: Database,
  input: {
    whiteboardId: string;
    syncRoomId: string;
    meetingId: string;
    service: "meeting" | "recorder";
    connectionId: string;
    participantIdentity: string;
  },
): Promise<boolean> {
  if (input.service === "recorder") {
    const [row] = await db
      .select({ id: meetings.id })
      .from(whiteboards)
      .innerJoin(
        meetingWhiteboards,
        and(
          eq(meetingWhiteboards.whiteboardId, whiteboards.id),
          eq(meetingWhiteboards.meetingId, input.meetingId),
          isNotNull(meetingWhiteboards.focusedAt),
        ),
      )
      .innerJoin(
        meetings,
        and(
          eq(meetings.id, meetingWhiteboards.meetingId),
          eq(meetings.status, "open"),
          isNull(meetings.closingAt),
          or(isNotNull(meetings.activeEgressId), isNotNull(meetings.activeStreamEgressId)),
        ),
      )
      .innerJoin(
        meetingWhiteboardSurfaces,
        and(
          eq(meetingWhiteboardSurfaces.meetingId, meetings.id),
          eq(meetingWhiteboardSurfaces.open, true),
        ),
      )
      .where(
        and(
          eq(whiteboards.id, input.whiteboardId),
          eq(whiteboards.syncRoomId, input.syncRoomId),
          eq(whiteboards.status, "active"),
        ),
      )
      .limit(1);
    return Boolean(row);
  }

  const [row] = await db
    .select({
      userId: meetingConnections.userId,
      spaceKind: meetings.spaceKind,
      subjectType: meetingAdmissions.subjectType,
      spaceArchivedAt: spaces.archivedAt,
      membershipRole: spaceMembers.role,
      userRowId: users.id,
      userDeletionStartedAt: users.deletionStartedAt,
    })
    .from(meetingConnections)
    .innerJoin(
      meetings,
      and(
        eq(meetings.id, meetingConnections.meetingId),
        eq(meetings.id, input.meetingId),
        eq(meetings.status, "open"),
        isNull(meetings.closingAt),
      ),
    )
    .innerJoin(spaces, eq(spaces.id, meetings.spaceId))
    .innerJoin(
      meetingAdmissions,
      and(
        eq(meetingAdmissions.id, meetingConnections.admissionId),
        eq(meetingAdmissions.meetingId, meetings.id),
        eq(meetingAdmissions.admissionStatus, "approved"),
      ),
    )
    .innerJoin(
      meetingWhiteboards,
      and(
        eq(meetingWhiteboards.meetingId, meetings.id),
        eq(meetingWhiteboards.whiteboardId, input.whiteboardId),
      ),
    )
    .innerJoin(
      whiteboards,
      and(
        eq(whiteboards.id, meetingWhiteboards.whiteboardId),
        eq(whiteboards.syncRoomId, input.syncRoomId),
        eq(whiteboards.status, "active"),
      ),
    )
    .leftJoin(
      spaceMembers,
      and(
        eq(spaceMembers.spaceId, meetings.spaceId),
        eq(spaceMembers.userId, meetingConnections.userId),
      ),
    )
    .leftJoin(users, eq(users.id, meetingConnections.userId))
    .where(
      and(
        eq(meetingConnections.id, input.connectionId),
        eq(meetingConnections.livekitIdentity, input.participantIdentity),
        connectionIsUnfinished(),
      ),
    )
    .limit(1);

  if (!row) return false;
  if (row.spaceArchivedAt !== null) return false;
  if (row.userId && (row.userRowId === null || row.userDeletionStartedAt !== null)) {
    return false;
  }
  if (row.spaceKind === "personal") return true;
  if (row.subjectType === "guest") return true;
  if (!row.userId) return false;
  return row.membershipRole !== null;
}
