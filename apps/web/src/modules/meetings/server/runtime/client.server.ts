import "@tanstack/react-start/server-only";
import type { Database } from "@orbmeet/db";
import { spaceMembers, spaces, users } from "@orbmeet/db/schema";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { boundedStatements } from "@/platform/database/db-batching";
import { sendMeetingRoomRpc } from "@/platform/realtime/meeting-room-rpc.server";
import { getGuestCookieSecret } from "../access/guest-cookie.server";
import type { CoordinatorReply, CoordinatorRequest, JoinReply, RecorderStatusReply, SubjectInput } from "./api";
import type { Reply } from "./protocol";
import type { SpaceRole } from "./model";

/**
 * Send one request to a meeting's MeetingRoom, the single writer of its live
 * state. A refusal throws the AppError it is. Effects the request sets off
 * keep running in the room after the reply.
 *
 * A transient infrastructure failure (the object reset by a deploy, a lost
 * connection) is retried on a fresh stub, though the first try may have
 * committed: every request is safe to repeat. The core answers a command
 * repeated as it answered it the first time, changing nothing more (held by
 * step-ending.test.ts, "every command, repeated"); observations and wakes are
 * idempotent. An overloaded room is not retried.
 */
export function callCoordinator(
  env: Env,
  request: Extract<CoordinatorRequest, { kind: "join" }>,
): Promise<JoinReply>;
export function callCoordinator(
  env: Env,
  request: Extract<CoordinatorRequest, { kind: "recorderStatus" }>,
): Promise<RecorderStatusReply>;
export function callCoordinator(
  env: Env,
  request: Extract<CoordinatorRequest, { kind: "command" | "observe" | "wake" }>,
): Promise<Reply>;
export function callCoordinator(env: Env, request: CoordinatorRequest): Promise<CoordinatorReply>;
export function callCoordinator(env: Env, request: CoordinatorRequest): Promise<CoordinatorReply> {
  return sendMeetingRoomRpc(env, request);
}

/**
 * A user's current standing in a meeting's Space, as its room reads it:
 * `admin` for the Space's owner and admins, who host; `member`, who may enter
 * a shared-Space meeting (and may stand in as host, see `roleOf`); `visitor`
 * for anyone else, who enters a personal meeting through its link policy.
 */
export async function spaceAuthorityFor(
  db: Database,
  meeting: { spaceId: string },
  userId: string,
): Promise<{ spaceRole: SpaceRole; accountDeleted: boolean }> {
  const [entry] = await spaceRolesFor(db, meeting, [userId]);
  return entry
    ? { spaceRole: entry.spaceRole, accountDeleted: entry.accountDeleted }
    : { spaceRole: "visitor", accountDeleted: true };
}

export async function spaceRoleFor(db: Database, meeting: { spaceId: string }, userId: string): Promise<SpaceRole> {
  const { spaceRole } = await spaceAuthorityFor(db, meeting, userId);
  return spaceRole;
}

/**
 * Batch form of {@link spaceAuthorityFor} for periodic authority checks: reads
 * every seated user's standing and account-deletion state in one round trip
 * (chunked only at D1's bound parameter cap).
 */
export async function spaceRolesFor(
  db: Database,
  meeting: { spaceId: string },
  userIds: readonly string[],
): Promise<Array<{ userId: string; spaceRole: SpaceRole; accountDeleted: boolean }>> {
  if (userIds.length === 0) return [];
  const uniqueIds = [...new Set(userIds)];
  const roleByUser = new Map<string, SpaceRole>();
  const liveUsers = new Set<string>();
  const membershipStatements = boundedStatements(uniqueIds, (ids) =>
    db
      .select({
        userId: spaceMembers.userId,
        role: spaceMembers.role,
        spaceKind: spaces.kind,
        ownerUserId: spaces.ownerUserId,
      })
      .from(spaceMembers)
      .innerJoin(spaces, eq(spaces.id, spaceMembers.spaceId))
      .where(and(
        eq(spaceMembers.spaceId, meeting.spaceId),
        isNull(spaces.archivedAt),
        inArray(spaceMembers.userId, ids),
      )),
  );
  const userStatements = boundedStatements(uniqueIds, (ids) =>
    db
      .select({ id: users.id })
      .from(users)
      .where(and(inArray(users.id, ids), isNull(users.deletionStartedAt))),
  );
  const [membershipChunks, userChunks] = await Promise.all([
    Promise.all(membershipStatements),
    Promise.all(userStatements),
  ]);
  for (const chunkRows of userChunks) {
    for (const row of chunkRows) liveUsers.add(row.id);
  }
  for (const chunkRows of membershipChunks) {
    for (const row of chunkRows) {
      const spaceRole: SpaceRole = row.spaceKind === "personal"
        ? (row.ownerUserId === row.userId ? "admin" : "visitor")
        : (row.role === "admin" ? "admin" : "member");
      roleByUser.set(row.userId, spaceRole);
    }
  }
  return userIds.map((userId) => {
    const accountDeleted = !liveUsers.has(userId);
    return {
      userId,
      spaceRole: accountDeleted ? "visitor" : (roleByUser.get(userId) ?? "visitor"),
      accountDeleted,
    };
  });
}

/**
 * Ask the meeting's room whether a signed-in user may moderate there now:
 * from a seat, as a host or moderator. The room is the only judge of live
 * authority; throws its refusal.
 */
export async function authorizeInMeeting(env: Env, meetingId: string, userId: string): Promise<void> {
  await callCoordinator(env, {
    kind: "command",
    meetingId,
    command: { kind: "authorize", subject: userSubject(userId), as: "moderator" },
  });
}

/** A signed-in user; the coordinator reads their Space authority itself. */
export function userSubject(userId: string): SubjectInput {
  return { kind: "user", userId };
}

/**
 * A guest is known only by an admission and the HttpOnly secret its cookie
 * carries. `attemptId` names the admission when the client only knows its
 * connection.
 */
async function guestSubject(
  db: Database,
  meetingId: string,
  ids: { admissionId?: string | null; attemptId?: string | null },
): Promise<SubjectInput> {
  let admissionId = ids.admissionId ?? null;
  if (!admissionId && ids.attemptId) {
    const attempt = await db.query.meetingConnections.findFirst({
      where: { id: ids.attemptId, meetingId },
      columns: { admissionId: true },
    });
    admissionId = attempt?.admissionId ?? null;
  }
  return {
    kind: "guest",
    admissionId,
    secret: admissionId ? getGuestCookieSecret(admissionId) : null,
  };
}

/** The subject for a request: the signed-in user, or the guest the cookie proves. */
export async function requestSubject(
  db: Database,
  meetingId: string,
  user: { id: string } | null,
  ids: { admissionId?: string | null; attemptId?: string | null } = {},
): Promise<SubjectInput> {
  return user ? userSubject(user.id) : guestSubject(db, meetingId, ids);
}
