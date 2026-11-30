import "@tanstack/react-start/server-only";
import { type Database } from "@orbmeet/db";
import { Errors } from "@/lib/app-errors";
import {
  assertActiveMeetingParticipantWithSpaceAccess,
  assertMeetingExists,
} from "@/modules/meetings/server/access/access-assertions";
import { findWhiteboardEligibleConnectionById } from "@/modules/meetings/server/room/connection-queries";
import type { RequestFnContext } from "@/app/bootstrap/middleware";
import { getGuestCookieSecret } from "@/modules/meetings/server/access/guest-cookie.server";
import { verifyGuestAdmissionBySecret } from "@/modules/meetings/server/access/guest-admission";
import { enforceRateLimit } from "@/platform/http/rate-limit.server";
import {
  whiteboardCapabilitiesForMeetingRole,
  whiteboardRoleForMeetingConnection,
} from "@/modules/whiteboards/server/meeting/role";
import {
  resolveWhiteboardCapabilities,
  whiteboardGrantPrincipalForConnection,
} from "@/modules/whiteboards/server/meeting/grants";
import { isWhiteboardConfigured } from "@/modules/whiteboards/server/config.server";

async function resolveMeetingCallerIdentity(
  db: Database,
  meeting: { id: string },
  connectionId: string | undefined,
  userId: string | null,
) {
  if (!connectionId) throw Errors.UNAUTHORIZED();

  const connection = await findWhiteboardEligibleConnectionById(db, meeting.id, connectionId);
  if (userId !== null) {
    if (!connection || connection.userId !== userId) throw Errors.FORBIDDEN();
  } else if (!connection || connection.userId !== null || !connection.admissionId) {
    throw Errors.FORBIDDEN();
  }

  const grantPrincipal = whiteboardGrantPrincipalForConnection(connection);
  if (!grantPrincipal) throw Errors.FORBIDDEN();

  // The role the meeting's room decided and projected onto the connection.
  const baseCapabilities = whiteboardCapabilitiesForMeetingRole(connection.role);
  const { capabilities } = await resolveWhiteboardCapabilities(db, {
    meetingId: meeting.id,
    principal: grantPrincipal,
    base: baseCapabilities,
  });

  let displayName: string | null;
  if (userId !== null) {
    const participant = connection.admissionId
      ? await db.query.meetingAdmissions.findFirst({
          where: { id: connection.admissionId },
        })
      : null;
    displayName = participant?.displayName ?? null;
  } else {
    const admissionId = connection.admissionId;
    const guestSecretHash = getGuestCookieSecret(admissionId);
    await verifyGuestAdmissionBySecret(db, meeting.id, admissionId, guestSecretHash);
    // The name the guest joined under, not the word "Guest". A host reading
    // "Guest requested whiteboard edit access" with three guests in the room
    // has been told nothing they can act on; the admission has carried the
    // typed name all along.
    displayName = connection.displayName;
  }

  return {
    connectionId: connection.connectionId,
    identity: connection.livekitIdentity,
    displayName,
    role: whiteboardRoleForMeetingConnection(connection),
    capabilities,
    grantPrincipal,
    canEditWhiteboard: capabilities.canEditWhiteboard,
  };
}

/**
 * Resolve the signed-in user or admitted guest behind a live whiteboard
 * request and throttle them under `rateLimitPrefix`.
 *
 * `connectionId` is client-supplied and only verified against the admission
 * further down, so a guest is throttled by connection *and* by IP: the IP
 * bucket is the pre-auth backstop against minting connection ids at will.
 */
export async function resolveActiveWhiteboardCallerIdentity(
  { db, env, user, clientNetwork }: RequestFnContext,
  meetingId: string,
  connectionId: string | undefined,
  rateLimitPrefix: string,
) {
  if (!isWhiteboardConfigured(env)) {
    throw Errors.CONFIG_ERROR("Whiteboard not configured");
  }

  if (user) {
    await enforceRateLimit(env, `${rateLimitPrefix}:${user.id}`);
    const meeting = await assertMeetingExists(db, meetingId, { requireActive: true });
    await assertActiveMeetingParticipantWithSpaceAccess(db, meeting.id, user.id, { meeting });
    const callerIdentity = await resolveMeetingCallerIdentity(db, meeting, connectionId, user.id);
    return { meeting, callerIdentity };
  }

  await enforceRateLimit(env, `${rateLimitPrefix}:guest:${connectionId ?? "unknown"}`);
  await enforceRateLimit(env, `${rateLimitPrefix}:ip:${clientNetwork}`);
  const meeting = await assertMeetingExists(db, meetingId, { requireActive: true });
  const callerIdentity = await resolveMeetingCallerIdentity(db, meeting, connectionId, null);
  return { meeting, callerIdentity };
}
