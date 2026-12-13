import { createDb } from "@orbmeet/db";
import { WHITEBOARD_WS_SUBPROTOCOL } from "@orbmeet/whiteboard-core/protocol";
import { verifyWhiteboardJWT, type WhiteboardJWTClaims } from "@orbmeet/whiteboard-core/whiteboard-jwt";
import { syncRoomIdFromWhiteboardRoomId } from "@orbmeet/whiteboard-core/whiteboard-room-id";
import { WHITEBOARD_CLOSE_CODES, WHITEBOARD_CLOSE_REASONS } from "@orbmeet/whiteboard-core/wire";
import { clientNetworkFromRequest } from "@/platform/http/client-ip";
import { deploymentOf, isLocalDevelopment } from "@/platform/http/deployment";
import { validateCsrfOrigin } from "@/platform/http/origin-validation";
import { enforceRateLimit, rateLimitErrorResponse } from "@/platform/http/rate-limit.server";
import { whiteboardJwtKeyring } from "@/modules/whiteboards/server/jwt-keyring.server";
import { validateRoomAuthorityClaims } from "@/modules/whiteboards/server/runtime/authority.server";
import {
  INTERNAL_CLAIMS_HEADER,
  INTERNAL_SUBPROTOCOL_HEADER,
} from "@/modules/whiteboards/server/runtime/headers";
import { authorityClaimForToken } from "@/modules/whiteboards/server/runtime/room.server";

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
    if (!originHeader || !validateCsrfOrigin(request, { appUrl: env.APP_URL, environment: env.ENVIRONMENT })) {
      return new Response("Forbidden", { status: 403 });
    }
  }

  try {
    await enforceRateLimit(env, `whiteboard:ws:${clientNetworkFromRequest(request, deployment)}`);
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

  const syncRoomId = syncRoomIdFromWhiteboardRoomId(claims.sid);
  if (!syncRoomId) {
    return upgradeAndClose(WHITEBOARD_CLOSE_REASONS.FORBIDDEN, hasSubprotocol);
  }

  const db = createDb(env.DB);
  const [verdict] = await validateRoomAuthorityClaims(db, syncRoomId, [authorityClaimForToken(claims)]);
  if (verdict === "refresh") {
    return upgradeAndClose(WHITEBOARD_CLOSE_REASONS.NOT_AUTHENTICATED, hasSubprotocol);
  }
  if (verdict !== "active") {
    return upgradeAndClose(WHITEBOARD_CLOSE_REASONS.FORBIDDEN, hasSubprotocol);
  }

  const stub = env.WHITEBOARD_ROOM.get(env.WHITEBOARD_ROOM.idFromName(claims.sid));
  const internalReq = new Request("https://whiteboard-room.internal/connect", {
    method: "GET",
    headers: {
      Upgrade: "websocket",
      [INTERNAL_CLAIMS_HEADER]: JSON.stringify(claims),
      [INTERNAL_SUBPROTOCOL_HEADER]: hasSubprotocol ? "1" : "0",
    },
  });
  return stub.fetch(internalReq);
}
