import { createDb } from "@orbmeet/db";
import { WHITEBOARD_WS_SUBPROTOCOL } from "@orbmeet/whiteboard-core/protocol";
import { verifyWhiteboardJWT, type WhiteboardJWTClaims } from "@orbmeet/whiteboard-core/whiteboard-jwt";
import { syncRoomIdFromWhiteboardRoomId } from "@orbmeet/whiteboard-core/whiteboard-room-id";
import { WHITEBOARD_CLOSE_CODES, WHITEBOARD_CLOSE_REASONS } from "@orbmeet/whiteboard-core/wire";
import { clientNetworkFromRequest } from "@/platform/http/client-ip";
import { deploymentOf, isLocalDevelopment } from "@/platform/http/deployment";
import { validateOrigin } from "@/platform/http/origin-validation";
import {
  enforceMeetingPreAuthRateLimit,
  enforceRateLimit,
  rateLimitErrorResponse,
} from "@/platform/http/rate-limit.server";
import { whiteboardJwtKeyring } from "@/modules/whiteboards/server/jwt-keyring.server";
import { validateRoomAuthorityClaims } from "@/modules/whiteboards/server/runtime/authority.server";
import {
  INTERNAL_CLAIMS_HEADER,
  INTERNAL_SUBPROTOCOL_HEADER,
} from "@/modules/whiteboards/server/runtime/headers";
import { authorityClaimForToken } from "@/modules/whiteboards/server/runtime/room-helpers";
import { callCoordinator } from "@/modules/meetings/server/runtime/client.server";

function extractSubprotocolToken(request: Request): { hasSubprotocol: boolean; token: string | null } {
  const raw = request.headers.get("Sec-WebSocket-Protocol");
  if (!raw) return { hasSubprotocol: false, token: null };
  const parts = raw.split(",").map((s) => s.trim()).filter(Boolean);
  const hasSubprotocol = parts.includes(WHITEBOARD_WS_SUBPROTOCOL);
  if (!hasSubprotocol) return { hasSubprotocol: false, token: null };
  for (const part of parts) {
    if (part !== WHITEBOARD_WS_SUBPROTOCOL && part.includes(".")) {
      return { hasSubprotocol: true, token: part };
    }
  }
  return { hasSubprotocol: true, token: null };
}

function upgradeAndClose(reason: string, negotiateSubprotocol: boolean): Response {
  const [client, server] = Object.values(new WebSocketPair());
  server.accept();
  server.close(WHITEBOARD_CLOSE_CODES.ERROR, reason);
  return new Response(null, {
    status: 101,
    webSocket: client,
    headers: negotiateSubprotocol ? { "Sec-WebSocket-Protocol": WHITEBOARD_WS_SUBPROTOCOL } : undefined,
  });
}

/**
 * WebSocket upgrade handler (`GET /api/whiteboard/connect`) for collaborative
 * whiteboards. Authenticates the JWT and validates D1 authority in-process
 * before handing the upgraded socket to the room's `WhiteboardRoom` Durable Object.
 */
export async function handleWhiteboardConnect(request: Request, env: Env): Promise<Response> {
  if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
    return new Response("Expected WebSocket upgrade", { status: 426 });
  }

  const deployment = deploymentOf(env);
  if (!isLocalDevelopment(deployment)) {
    const originHeader = request.headers.get("Origin");
    if (!originHeader || !validateOrigin(request, { appUrl: env.APP_URL, environment: env.ENVIRONMENT })) {
      return new Response("Forbidden", { status: 403 });
    }
  }

  try {
    await enforceMeetingPreAuthRateLimit(env, `whiteboard:ws:${clientNetworkFromRequest(request, deployment)}`);
  } catch (error) {
    return rateLimitErrorResponse(error, "whiteboard-ws");
  }

  const { hasSubprotocol, token } = extractSubprotocolToken(request);
  if (!token) {
    return upgradeAndClose(WHITEBOARD_CLOSE_REASONS.NOT_AUTHENTICATED, hasSubprotocol);
  }

  let claims: WhiteboardJWTClaims;
  try {
    claims = await verifyWhiteboardJWT(token, await whiteboardJwtKeyring(env));
  } catch {
    return upgradeAndClose(WHITEBOARD_CLOSE_REASONS.NOT_AUTHENTICATED, hasSubprotocol);
  }

  try {
    await enforceRateLimit(env, `whiteboard:ws:actor:${claims.sub}`);
  } catch (error) {
    return rateLimitErrorResponse(error, "whiteboard-ws");
  }

  const syncRoomId = syncRoomIdFromWhiteboardRoomId(claims.sid);
  if (!syncRoomId) {
    return upgradeAndClose(WHITEBOARD_CLOSE_REASONS.FORBIDDEN, hasSubprotocol);
  }

  let decision: Awaited<ReturnType<typeof validateRoomAuthorityClaims>>[number] | null = null;
  if (claims.service === "recorder" && env.MEETING_ROOM) {
    try {
      const status = await callCoordinator(env, { kind: "recorderStatus", meetingId: claims.meetingId });
      if (status.kind === "recorderStatus" && status.activeEgress) {
        if (
          status.surfaceOpen
          && status.focus
          && status.focus.syncRoomId === syncRoomId
          && status.focus.whiteboardId === claims.documentId
        ) {
          decision = { verdict: "active" };
        }
      }
    } catch {
      // Fall through to D1 validation below.
    }
  }
  if (decision === null) {
    const db = createDb(env.DB);
    [decision] = await validateRoomAuthorityClaims(db, syncRoomId, [authorityClaimForToken(claims)]);
  }
  if (decision.verdict === "refresh") {
    return upgradeAndClose(WHITEBOARD_CLOSE_REASONS.NOT_AUTHENTICATED, hasSubprotocol);
  }
  if (decision.verdict === "denied") {
    return upgradeAndClose(WHITEBOARD_CLOSE_REASONS.FORBIDDEN, hasSubprotocol);
  }
  const effectiveClaims = decision.verdict === "update_capabilities"
    ? { ...claims, capabilities: decision.capabilities }
    : claims;

  const stub = env.WHITEBOARD_ROOM.get(env.WHITEBOARD_ROOM.idFromName(effectiveClaims.sid));
  const internalReq = new Request("https://whiteboard-room.internal/connect", {
    method: "GET",
    headers: {
      Upgrade: "websocket",
      [INTERNAL_CLAIMS_HEADER]: JSON.stringify(effectiveClaims),
      [INTERNAL_SUBPROTOCOL_HEADER]: hasSubprotocol ? "1" : "0",
    },
  });
  return stub.fetch(internalReq);
}
