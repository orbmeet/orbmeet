import type { Database } from "@orbmeet/db";
import {
  whiteboards,
  meetingAdmissions,
  meetingWhiteboards,
  meetingWhiteboardSurfaces,
  meetingConnections,
  meetings,
  spaceMembers,
  spaces,
  users,
} from "@orbmeet/db/schema";
import { and, desc, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { boundedStatements } from "@/platform/database/db-batching";
import { alias } from "drizzle-orm/sqlite-core";
import type { WhiteboardRole } from "@orbmeet/whiteboard-core/whiteboard-jwt";
import {
  whiteboardCapabilitiesForMeetingRole,
  whiteboardRoleForMeetingConnection,
} from "@/modules/whiteboards/server/meeting/role";
import type { WhiteboardCapabilities } from "@orbmeet/whiteboard-core/whiteboard-jwt";
import type { WhiteboardGrantPrincipal } from "@orbmeet/whiteboard-core/whiteboard-grant-principal";
import { isUnfinishedConnection } from "@/modules/meetings/server/connection/state";

export interface ActiveWhiteboardParticipantAccess {
  meetingId: string;
  billingPrincipalType: "user" | "organization";
  billingPrincipalId: string;
  connectionId: string;
  admissionId: string | null;
  participantIdentity: string;
  userId: string | null;
  role: WhiteboardRole;
  capabilities: WhiteboardCapabilities;
  grantPrincipal: WhiteboardGrantPrincipal;
  whiteboardEditGranted: boolean;
  canEditWhiteboard: boolean;
}

/**
 * Socket capabilities must exactly match current meeting authority. A role
 * change therefore closes the stale socket and the client reconnects with a
 * freshly signed token, even if the best-effort realtime refresh nudge failed.
 * This is the whiteboard half of the revocation model; the meeting half is
 * the LiveKit metadata projection.
 */
export function areWhiteboardCapabilitiesStillAllowed(
  claimed: WhiteboardCapabilities,
  current: WhiteboardCapabilities,
): boolean {
  return (
    claimed.canEditWhiteboard === current.canEditWhiteboard &&
    claimed.canControlSurface === current.canControlSurface &&
    claimed.canManageWhiteboard === current.canManageWhiteboard
  );
}

/**
 * Why resolving whiteboard authority for one connection lease failed.
 *
 * `retired` is the only recoverable outcome, and keeping it separate is the
 * whole reason this type exists. A connection id is a per-join lease: a LiveKit
 * reconnect ends the old one and issues a new one while the participant never
 * leaves the Meeting. Socket revalidation answers that with "re-mint your
 * token", whereas `unauthorized` closes the socket terminally.
 */
export type WhiteboardParticipantAccessLookup =
  | { status: "seated"; access: ActiveWhiteboardParticipantAccess }
  | { status: "retired" }
  | { status: "unauthorized" };

/** Complete current-state answer used by the sync server's socket revalidator. */
export type WhiteboardSocketAccessLookup =
  | {
      status: "seated";
      access: ActiveWhiteboardParticipantAccess;
      documentChanged: boolean;
    }
  | { status: "retired" }
  | { status: "unauthorized" };

/**
 * Resolve socket access for many sockets of one room in one D1 batch rather
 * than sequential round-trips: a large room revalidates hundreds of sockets on
 * every authority sweep. Answers come back in request order.
 */
export async function lookupWhiteboardSocketAccesses(
  db: Database,
  syncRoomId: string,
  requests: readonly { connectionId: string; documentId?: string; meetingId?: string }[],
  options: { allowClosing?: boolean } = {},
): Promise<WhiteboardSocketAccessLookup[]> {
  const connectionIds = [...new Set(requests.map((request) => request.connectionId))];
  const statements = boundedStatements(connectionIds, (chunk) =>
    selectSocketAccessRows(db, syncRoomId, chunk, options.allowClosing ?? false),
  );
  const rows = new Map<string, SocketAccessRow>();
  // Run chunks in parallel rather than `db.batch()`: D1's `client.batch()`
  // returns keyed objects that collapse duplicate column names (`id`, `role`)
  // across multi-table JOINs before Drizzle's positional mapper runs.
  const batches = await Promise.all(statements);
  for (const chunkRows of batches) {
    // Ordered so each connection's first row is its most recently focused
    // use of this room, the one a single lookup would take.
    for (const row of chunkRows) {
      if (!rows.has(row.connectionId)) rows.set(row.connectionId, row);
    }
  }
  return requests.map(({ connectionId, documentId, meetingId }) =>
    socketAccessFromRow(rows.get(connectionId), syncRoomId, documentId, meetingId),
  );
}

type SocketAccessRow = Awaited<ReturnType<typeof selectSocketAccessRows>>[number];

function selectSocketAccessRows(
  db: Database,
  syncRoomId: string,
  connectionIds: string[],
  allowClosing: boolean,
) {
  // Build aliases on call: this module backs browser-imported server functions,
  // whose client transform stubs schema exports during module evaluation.
  const currentMeetingWhiteboard = alias(meetingWhiteboards, "current_meeting_whiteboard");
  const currentWhiteboard = alias(whiteboards, "current_whiteboard");
  const tokenMeetingWhiteboard = alias(meetingWhiteboards, "token_meeting_whiteboard");
  const tokenWhiteboard = alias(whiteboards, "token_whiteboard");
  const currentMeetingWhiteboardId = sql<string>`(
    select focused_usage.id
    from meeting_whiteboards as focused_usage
    where focused_usage.meeting_id = ${meetings.id}
    order by
      focused_usage.focused_at desc,
      focused_usage.last_presented_at desc,
      focused_usage.attached_at desc
    limit 1
  )`;

  return db
    .select({
      meetingId: meetings.id,
      billingPrincipalType: meetings.billingPrincipalType,
      billingPrincipalId: meetings.billingPrincipalId,
      spaceKind: meetings.spaceKind,
      connectionId: meetingConnections.id,
      admissionId: meetingAdmissions.id,
      admissionStatus: meetingAdmissions.admissionStatus,
      participantIdentity: meetingConnections.livekitIdentity,
      userId: meetingConnections.userId,
      connectionRole: meetingConnections.role,
      connectionStatus: meetingConnections.connectionStatus,
      membershipRole: spaceMembers.role,
      userRowId: users.id,
      userDeletionStartedAt: users.deletionStartedAt,
      currentSyncRoomId: currentWhiteboard.syncRoomId,
      tokenWhiteboardId: tokenWhiteboard.id,
      // Edit approval is on the admission, so it covers every board the
      // Meeting presents, including boards presented after the approval.
      whiteboardEditGranted: meetingAdmissions.whiteboardEditGranted,
    })
    .from(meetingConnections)
    .innerJoin(meetings, and(
      eq(meetings.id, meetingConnections.meetingId),
      eq(meetings.status, "open"),
      ...(allowClosing ? [] : [isNull(meetings.closingAt)]),
    ))
    .innerJoin(meetingAdmissions, and(
      eq(meetingAdmissions.id, meetingConnections.admissionId),
      eq(meetingAdmissions.meetingId, meetings.id),
    ))
    .innerJoin(tokenMeetingWhiteboard, eq(tokenMeetingWhiteboard.meetingId, meetings.id))
    .innerJoin(tokenWhiteboard, and(
      eq(tokenWhiteboard.id, tokenMeetingWhiteboard.whiteboardId),
      eq(tokenWhiteboard.syncRoomId, syncRoomId),
      eq(tokenWhiteboard.status, "active"),
    ))
    .innerJoin(currentMeetingWhiteboard, eq(currentMeetingWhiteboard.id, currentMeetingWhiteboardId))
    .innerJoin(currentWhiteboard, and(
      eq(currentWhiteboard.id, currentMeetingWhiteboard.whiteboardId),
      eq(currentWhiteboard.status, "active"),
    ))
    .innerJoin(spaces, and(
      eq(spaces.id, meetings.spaceId),
      isNull(spaces.archivedAt),
    ))
    .leftJoin(spaceMembers, and(
      eq(spaceMembers.spaceId, meetings.spaceId),
      eq(spaceMembers.userId, meetingConnections.userId),
    ))
    .leftJoin(users, eq(users.id, meetingConnections.userId))
    .where(inArray(meetingConnections.id, connectionIds))
    .orderBy(desc(tokenMeetingWhiteboard.focusedAt), desc(tokenMeetingWhiteboard.lastPresentedAt));
}

function socketAccessFromRow(
  row: SocketAccessRow | undefined,
  syncRoomId: string,
  documentId: string | undefined,
  meetingId: string | undefined,
): WhiteboardSocketAccessLookup {
  if (!row || row.admissionStatus !== "approved") {
    return { status: "unauthorized" };
  }
  if (meetingId !== undefined && row.meetingId !== meetingId) {
    return { status: "unauthorized" };
  }
  if (row.userId && (row.userRowId === null || row.userDeletionStartedAt !== null)) {
    return { status: "unauthorized" };
  }
  if (row.userId && row.spaceKind === "shared" && row.membershipRole === null) {
    return { status: "unauthorized" };
  }
  if (!isUnfinishedConnection(row.connectionStatus)) return { status: "retired" };

  // The role the meeting's room decided and projected onto the connection.
  // It follows a Space change as soon as the room applies it, exactly as the
  // meeting's own media grants do; this check never re-derives it.
  const baseCapabilities = whiteboardCapabilitiesForMeetingRole(row.connectionRole);
  const whiteboardEditGranted = row.whiteboardEditGranted;
  const capabilities: WhiteboardCapabilities = {
    ...baseCapabilities,
    canEditWhiteboard: baseCapabilities.canEditWhiteboard || whiteboardEditGranted,
  };
  const grantPrincipal: WhiteboardGrantPrincipal = row.userId
    ? { type: "user", id: row.userId }
    : { type: "guest_admission", id: row.admissionId };

  return {
    status: "seated",
    documentChanged:
      row.currentSyncRoomId !== syncRoomId ||
      (documentId !== undefined && row.tokenWhiteboardId !== documentId),
    access: {
      meetingId: row.meetingId,
      billingPrincipalType: row.billingPrincipalType,
      billingPrincipalId: row.billingPrincipalId,
      connectionId: row.connectionId,
      admissionId: row.admissionId,
      participantIdentity: row.participantIdentity,
      userId: row.userId,
      role: whiteboardRoleForMeetingConnection({
        role: row.connectionRole,
        userId: row.userId,
      }),
      capabilities,
      grantPrincipal,
      whiteboardEditGranted,
      canEditWhiteboard: capabilities.canEditWhiteboard,
    },
  };
}

/** One-query resolution for a durable Space editing socket. */
export async function resolveSoloWhiteboardEditor(
  db: Database,
  syncRoomId: string,
  userId: string,
): Promise<{ whiteboardId: string; spaceId: string } | null> {
  const [row] = await db
    .select({ whiteboardId: whiteboards.id, spaceId: whiteboards.spaceId })
    .from(whiteboards)
    .innerJoin(spaceMembers, and(
      eq(spaceMembers.spaceId, whiteboards.spaceId),
      eq(spaceMembers.userId, userId),
    ))
    .innerJoin(spaces, and(
      eq(spaces.id, whiteboards.spaceId),
      isNull(spaces.archivedAt),
    ))
    .where(and(
      eq(whiteboards.syncRoomId, syncRoomId),
      eq(whiteboards.status, "active"),
    ))
    .limit(1);
  return row ?? null;
}

/** One-query validation for a meeting-bound recorder session on the currently focused room. */
export async function canAccessWhiteboardRoomAsRecorder(
  db: Database,
  syncRoomId: string,
  meetingId: string,
): Promise<boolean> {
  const [row] = await db
    .select({ id: meetings.id })
    .from(meetingWhiteboards)
    .innerJoin(whiteboards, and(
      eq(whiteboards.id, meetingWhiteboards.whiteboardId),
      eq(whiteboards.syncRoomId, syncRoomId),
      eq(whiteboards.status, "active"),
    ))
    .innerJoin(meetings, and(
      eq(meetings.id, meetingWhiteboards.meetingId),
      eq(meetings.id, meetingId),
      eq(meetings.status, "open"),
      isNull(meetings.closingAt),
      or(isNotNull(meetings.activeEgressId), isNotNull(meetings.activeStreamEgressId)),
    ))
    .innerJoin(meetingWhiteboardSurfaces, and(
      eq(meetingWhiteboardSurfaces.meetingId, meetings.id),
      eq(meetingWhiteboardSurfaces.open, true),
    ))
    .where(isNotNull(meetingWhiteboards.focusedAt))
    .limit(1);
  return Boolean(row);
}

/**
 * Single-query participant access lookup for one meeting + connection lease.
 * `syncRoomId` names the specific room being validated; a room that resolves
 * to no document is refused. Edit approval is for the Meeting, so it applies
 * to whichever of its boards the room is.
 */
export async function lookupWhiteboardParticipantAccess(
  db: Database,
  meetingId: string,
  connectionId: string,
  syncRoomId?: string,
): Promise<WhiteboardParticipantAccessLookup> {
  const normalizedConnectionId = connectionId.trim();
  if (!normalizedConnectionId) return { status: "unauthorized" };

  const syncRoomExists = syncRoomId
    ? sql<number>`exists (select 1 from ${whiteboards} where ${whiteboards.syncRoomId} = ${syncRoomId})`
    : sql<number>`1`;

  const [row] = await db
    .select({
      meetingId: meetings.id,
      billingPrincipalType: meetings.billingPrincipalType,
      billingPrincipalId: meetings.billingPrincipalId,
      spaceKind: meetings.spaceKind,
      spaceArchivedAt: spaces.archivedAt,
      syncRoomExists,
      connectionId: meetingConnections.id,
      connectionStatus: meetingConnections.connectionStatus,
      connectionRole: meetingConnections.role,
      participantIdentity: meetingConnections.livekitIdentity,
      userId: meetingConnections.userId,
      admissionId: meetingAdmissions.id,
      admissionStatus: meetingAdmissions.admissionStatus,
      whiteboardEditGranted: meetingAdmissions.whiteboardEditGranted,
      membershipRole: spaceMembers.role,
      userRowId: users.id,
      userDeletionStartedAt: users.deletionStartedAt,
    })
    .from(meetings)
    .innerJoin(spaces, eq(spaces.id, meetings.spaceId))
    .leftJoin(
      meetingConnections,
      and(
        eq(meetingConnections.meetingId, meetings.id),
        eq(meetingConnections.id, normalizedConnectionId),
      ),
    )
    .leftJoin(
      meetingAdmissions,
      and(
        eq(meetingAdmissions.id, meetingConnections.admissionId),
        eq(meetingAdmissions.meetingId, meetings.id),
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
    .where(and(eq(meetings.id, meetingId), eq(meetings.status, "open"), isNull(meetings.closingAt)))
    .limit(1);

  if (!row || !row.syncRoomExists) return { status: "unauthorized" };
  if (
    !row.connectionId
    || !row.admissionId
    || !row.connectionStatus
    || !row.connectionRole
    || !row.participantIdentity
    || row.admissionStatus !== "approved"
    || !isUnfinishedConnection(row.connectionStatus)
  ) {
    return { status: "retired" };
  }
  if (row.userId && (row.userRowId === null || row.userDeletionStartedAt !== null)) {
    return { status: "unauthorized" };
  }
  if (row.spaceArchivedAt !== null) {
    return { status: "unauthorized" };
  }
  if (row.userId && row.spaceKind === "shared" && row.membershipRole === null) {
    return { status: "unauthorized" };
  }

  const baseCapabilities = whiteboardCapabilitiesForMeetingRole(row.connectionRole);
  const whiteboardEditGranted = Boolean(row.whiteboardEditGranted);
  const capabilities: WhiteboardCapabilities = {
    ...baseCapabilities,
    canEditWhiteboard: baseCapabilities.canEditWhiteboard || whiteboardEditGranted,
  };
  const grantPrincipal: WhiteboardGrantPrincipal = row.userId
    ? { type: "user", id: row.userId }
    : { type: "guest_admission", id: row.admissionId };

  return {
    status: "seated",
    access: {
      meetingId: row.meetingId,
      billingPrincipalType: row.billingPrincipalType,
      billingPrincipalId: row.billingPrincipalId,
      connectionId: row.connectionId,
      admissionId: row.admissionId,
      participantIdentity: row.participantIdentity,
      userId: row.userId,
      role: whiteboardRoleForMeetingConnection({
        role: row.connectionRole,
        userId: row.userId,
      }),
      capabilities,
      grantPrincipal,
      whiteboardEditGranted,
      canEditWhiteboard: capabilities.canEditWhiteboard,
    },
  };
}

/**
 * Whiteboard authority for one connection lease, or null when the caller is not
 * authorized. Request handlers want exactly this: they either serve the request
 * or refuse it, and a retired lease is just another refusal.
 */
export async function getActiveWhiteboardParticipantAccess(
  db: Database,
  meetingId: string,
  connectionId: string,
  syncRoomId?: string,
): Promise<ActiveWhiteboardParticipantAccess | null> {
  const lookup = await lookupWhiteboardParticipantAccess(
    db,
    meetingId,
    connectionId,
    syncRoomId,
  );
  return lookup.status === "seated" ? lookup.access : null;
}

export async function canAccessWhiteboardAsRecorder(
  db: Database,
  meetingId: string,
): Promise<boolean> {
  const meeting = await db.query.meetings.findFirst({
    where: { RAW: (row) => and(
      eq(row.id, meetingId),
      eq(row.status, "open"),
      or(
        isNotNull(row.activeEgressId),
        isNotNull(row.activeStreamEgressId),
      ),
    )! },
    columns: { id: true },
  });

  return Boolean(meeting);
}
