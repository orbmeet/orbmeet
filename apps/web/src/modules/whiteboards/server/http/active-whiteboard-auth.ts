import type { Database } from "@orbmeet/db";
import {
  isStandaloneWhiteboardConnectionId,
  verifyWhiteboardJWT,
} from "@orbmeet/whiteboard-core/whiteboard-jwt";
import { whiteboardJwtKeyring } from "@/modules/whiteboards/server/jwt-keyring.server";
import { syncRoomIdFromWhiteboardRoomId } from "@orbmeet/whiteboard-core/whiteboard-room-id";
import {
  lookupWhiteboardSocketAccesses,
  resolveSoloWhiteboardEditor,
  type ActiveWhiteboardParticipantAccess,
} from "@/modules/whiteboards/server/meeting/access";
import { loadSpaceEntitlement } from "@/modules/billing/server/entitlements.server";
import {
  enforceWhiteboardAssetRateLimit,
  rateLimitErrorResponse,
} from "@/platform/http/rate-limit.server";

type WhiteboardBearerAccess = Omit<ActiveWhiteboardParticipantAccess, "meetingId"> & {
  meetingId: string | null;
};

export interface ActiveWhiteboardAuth {
  meetingId: string | null;
  syncRoomId: string;
  token: string;
  access: WhiteboardBearerAccess;
}

export async function verifyActiveWhiteboardBearer(
  request: Request,
  env: Env,
  db: Database,
  options: { skipRateLimit?: boolean } = {},
): Promise<ActiveWhiteboardAuth | Response> {
  if (!options.skipRateLimit) {
    try {
      await enforceWhiteboardAssetRateLimit(env, request);
    } catch (error) {
      return rateLimitErrorResponse(error, "whiteboard-bearer");
    }
  }

  const authHeader = request.headers.get("Authorization");
  const token = authHeader?.startsWith("Bearer ")
    ? authHeader.slice("Bearer ".length).trim()
    : null;

  if (!token) {
    return new Response("Unauthorized", { status: 401 });
  }

  let claims: Awaited<ReturnType<typeof verifyWhiteboardJWT>>;
  try {
    claims = await verifyWhiteboardJWT(token, await whiteboardJwtKeyring(env));
  } catch {
    return new Response("Unauthorized", { status: 401 });
  }

  const syncRoomId = syncRoomIdFromWhiteboardRoomId(claims.sid);
  if (!syncRoomId) {
    return new Response("Forbidden", { status: 403 });
  }
  if (claims.service === "solo") {
    const isValidSoloClaim = isStandaloneWhiteboardConnectionId(claims.connectionId)
      && claims.sub === claims.grantPrincipal.id
      && claims.grantPrincipal.type === "user"
      && claims.role === "participant"
      && claims.capabilities.canEditWhiteboard
      && !claims.capabilities.canControlSurface
      && !claims.capabilities.canManageWhiteboard;
    if (!isValidSoloClaim) return new Response("Forbidden", { status: 403 });

    const board = await resolveSoloWhiteboardEditor(db, syncRoomId, claims.sub);
    if (!board || (claims.documentId && claims.documentId !== board.whiteboardId)) {
      return new Response("Forbidden", { status: 403 });
    }
    const entitlement = await loadSpaceEntitlement(db, board.spaceId);
    return {
      meetingId: null,
      syncRoomId,
      token,
      access: {
        meetingId: null,
        billingPrincipalType: entitlement.billingPrincipal.type,
        billingPrincipalId: entitlement.billingPrincipal.id,
        connectionId: claims.connectionId,
        admissionId: null,
        participantIdentity: claims.sub,
        userId: claims.sub,
        role: claims.role,
        capabilities: claims.capabilities,
        grantPrincipal: claims.grantPrincipal,
        whiteboardEditGranted: false,
        canEditWhiteboard: true,
      },
    };
  }
  if (claims.service !== undefined && claims.service !== "meeting") {
    return new Response("Forbidden", { status: 403 });
  }
  const [lookup] = await lookupWhiteboardSocketAccesses(
    db,
    syncRoomId,
    [{ connectionId: claims.connectionId, documentId: claims.documentId }],
    { allowClosing: false },
  );
  if (
    lookup?.status !== "seated"
    || lookup.documentChanged
    || lookup.access.participantIdentity !== claims.sub
  ) {
    return new Response("Forbidden", { status: 403 });
  }

  return { meetingId: lookup.access.meetingId, syncRoomId, token, access: lookup.access };
}
