import { createDb } from "@orbmeet/db";
import {
  RequestBodyTimeoutError,
  RequestBodyTooLargeError,
  parseJsonObjectBody,
  readRequestBodyText,
} from "@/platform/http/request-body";
import {
  enforceWhiteboardAssetRateLimit,
  rateLimitErrorResponse,
} from "@/platform/http/rate-limit.server";
import { createWhiteboardJWT } from "@orbmeet/whiteboard-core/whiteboard-jwt";
import { toWhiteboardRoomId } from "@orbmeet/whiteboard-core/whiteboard-room-id";
import { verifyRecorderBootstrapToken } from "@/modules/whiteboards/server/recorder-bootstrap-token";
import { canAccessWhiteboardAsRecorder } from "@/modules/whiteboards/server/meeting/access";
import { createWhiteboardAssetCookieString } from "@/platform/http/whiteboard-cookies.server";
import { findMeetingWhiteboardDocument } from "@/modules/whiteboards/server/documents";
import { whiteboardJwtKeyring } from "@/modules/whiteboards/server/jwt-keyring.server";
import { isWhiteboardConfigured } from "@/modules/whiteboards/server/config.server";
import { callCoordinator } from "@/modules/meetings/server/runtime/client.server";

const MAX_RECORDER_AUTH_BODY_BYTES = 4096;
const RECORDER_WHITEBOARD_TOKEN_TTL_SECONDS = 60 * 60;

export async function handleRecorderAuth(request: Request, env: Env): Promise<Response> {
  if (!isWhiteboardConfigured(env)) {
    return new Response("Whiteboard recorder auth is not configured", { status: 503 });
  }

  try {
    await enforceWhiteboardAssetRateLimit(env, request);
  } catch (error) {
    return rateLimitErrorResponse(error, "recorder-auth");
  }

  let bodyText: string;
  try {
    bodyText = await readRequestBodyText(request, MAX_RECORDER_AUTH_BODY_BYTES);
  } catch (err) {
    if (err instanceof RequestBodyTooLargeError) {
      return new Response("Payload too large", { status: 413 });
    }
    if (err instanceof RequestBodyTimeoutError) {
      return new Response("Request timeout", { status: 408 });
    }
    throw err;
  }

  const body = parseJsonObjectBody(bodyText) as
    | { recorderToken?: unknown; bootstrapToken?: unknown }
    | null;
  if (!body) {
    return new Response("Invalid JSON", { status: 400 });
  }

  const credential = typeof body.recorderToken === "string"
    ? body.recorderToken.trim()
    : typeof body.bootstrapToken === "string"
      ? body.bootstrapToken.trim()
      : "";
  if (!credential) {
    return new Response("Missing recorder token", { status: 400 });
  }

  let meetingId: string;
  try {
    ({ meetingId } = await verifyRecorderBootstrapToken(credential, env));
  } catch {
    return new Response("Unauthorized", { status: 401 });
  }

  const db = createDb(env.DB);
  // Prefer the MeetingRoom DO directly so recording/surface startup never races
  // D1 projection lag (`activeEgressId` / `meetingWhiteboardSurfaces`). Fall back
  // to D1 when the DO binding is unavailable (e.g. unit tests without DOs).
  let whiteboardId: string | null = null;
  let syncRoomId: string | null = null;
  let authorizedByRoom = false;

  if (env.MEETING_ROOM) {
    try {
      const status = await callCoordinator(env, { kind: "recorderStatus", meetingId });
      if (status.kind === "recorderStatus") {
        if (status.activeEgress) {
          authorizedByRoom = true;
          if (!status.surfaceOpen || !status.focus) {
            return new Response("No whiteboard is presented", { status: 404 });
          }
          whiteboardId = status.focus.whiteboardId;
          syncRoomId = status.focus.syncRoomId;
        }
      }
    } catch {
      // Fall through to D1 verification below.
    }
  }

  if (!authorizedByRoom) {
    // The credential grants nothing on its own: the Meeting must be recording
    // or streaming right now.
    if (!(await canAccessWhiteboardAsRecorder(db, meetingId))) {
      return new Response("Forbidden", { status: 403 });
    }
    const document = await findMeetingWhiteboardDocument(db, meetingId);
    if (!document || document.status !== "active" || !document.surfaceOpen) {
      return new Response("No whiteboard is presented", { status: 404 });
    }
    whiteboardId = document.whiteboardId;
    syncRoomId = document.syncRoomId;
  }

  const whiteboardRoomId = toWhiteboardRoomId(syncRoomId!);

  const token = await createWhiteboardJWT(
    await whiteboardJwtKeyring(env),
    {
      sub: "recorder",
      name: "Recorder",
      role: "guest",
      capabilities: { canEditWhiteboard: false, canControlSurface: false, canManageWhiteboard: false },
      sid: whiteboardRoomId,
      connectionId: "recorder",
      grantPrincipal: { type: "guest_admission", id: "recorder" },
      service: "recorder",
      meetingId,
      documentId: whiteboardId!,
    },
    RECORDER_WHITEBOARD_TOKEN_TTL_SECONDS,
  );

  const response = Response.json({
    token,
    whiteboardUrl: env.APP_URL,
    documentId: whiteboardId!,
    expiresIn: RECORDER_WHITEBOARD_TOKEN_TTL_SECONDS,
  });
  for (const scopeId of new Set([meetingId, syncRoomId!, whiteboardId!])) {
    response.headers.append(
      "Set-Cookie",
      createWhiteboardAssetCookieString(
        scopeId,
        token,
        RECORDER_WHITEBOARD_TOKEN_TTL_SECONDS,
        { appUrl: env.APP_URL, environment: env.ENVIRONMENT },
      ),
    );
  }
  return response;
}
