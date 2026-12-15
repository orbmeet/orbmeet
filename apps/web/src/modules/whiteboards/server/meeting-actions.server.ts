/**
 * Server implementations behind the RPC declarations in `./meeting-actions.functions.ts`.
 * Split from the sibling RPC file so the declaration file carries no
 * DB/Drizzle imports and stays safe to include in client route graphs.
 */

import "@tanstack/react-start/server-only";
import type { Database } from "@orbmeet/db";
import { Errors } from "@/lib/app-errors";
import { parseWhiteboardGrantPrincipalKey } from "@orbmeet/whiteboard-core/whiteboard-grant-principal";
import { createWhiteboardJWT } from "@orbmeet/whiteboard-core/whiteboard-jwt";
import { toWhiteboardRoomId } from "@orbmeet/whiteboard-core/whiteboard-room-id";
import { setWhiteboardAssetCookies } from "@/platform/http/whiteboard-cookies.server";
import { logWarn } from "@/lib/logger";
import type { AuthFnContext, RequestFnContext } from "@/app/bootstrap/middleware";
import { enforceRateLimit } from "@/platform/http/rate-limit.server";
import { assertPastMeetingManager } from "@/modules/meetings/server/access/access-assertions";
import { ensureMeetingWhiteboardDocument, findMeetingWhiteboardDocument, type MeetingWhiteboardDocument } from "@/modules/whiteboards/server/documents";
import { isWhiteboardCaptureConfigured, retryFailedWhiteboardCaptures } from "@/modules/whiteboards/server/meeting/capture";
import { callCoordinator, requestSubject } from "@/modules/meetings/server/runtime/client.server";
import { newCommandId, runSyncCommand, sendSyncCommand } from "@/modules/whiteboards/server/sync-commands.server";
import { resolveActiveWhiteboardCallerIdentity } from "@/modules/whiteboards/server/service.server";
import { whiteboardJwtKeyring } from "@/modules/whiteboards/server/jwt-keyring.server";
import { isWhiteboardConfigured } from "./config.server";
import { setMeetingSurface } from "@/modules/whiteboards/server/surface-state.server";
import type { AddWhiteboardPageInput, DenyWhiteboardEditAccessInput, GetWhiteboardTokenInput, GrantWhiteboardEditAccessInput, RequestWhiteboardEditAccessInput, RetryWhiteboardCaptureInput, RevokeWhiteboardEditAccessInput, SetWhiteboardSurfaceStateInput } from "./meeting-actions.functions";

type WhiteboardCallerInput = { meetingId: string; connectionId?: string };
type WhiteboardBoardCallerInput = WhiteboardCallerInput & { whiteboardId?: string };

type WhiteboardCaller = Awaited<ReturnType<typeof resolveActiveWhiteboardCallerIdentity>> &
  Pick<RequestFnContext, "db" | "env">;

type WhiteboardDocumentCaller = WhiteboardCaller & {
  whiteboardRoomId: ReturnType<typeof toWhiteboardRoomId>;
  whiteboardDocument: NonNullable<Awaited<ReturnType<typeof findMeetingWhiteboardDocument>>>;
};

async function resolveWhiteboardDocument(db: Database, meetingId: string) {
  const document = await findMeetingWhiteboardDocument(db, meetingId);
  if (!document) throw Errors.NOT_FOUND("Whiteboard");
  return document;
}

/** The caller behind a request that reads or writes the Meeting's surface state. */
async function resolveWhiteboardCaller(
  rateLimitPrefix: string,
  data: WhiteboardCallerInput,
  context: RequestFnContext,
): Promise<WhiteboardCaller> {
  const caller = await resolveActiveWhiteboardCallerIdentity(
    context,
    data.meetingId,
    data.connectionId,
    rateLimitPrefix,
  );
  return { ...caller, db: context.db, env: context.env };
}

/**
 * `resolveWhiteboardCaller` plus the Meeting's presented whiteboard and its
 * live room. An action that names a board is refused once the Meeting
 * presents another: it was meant for the board the caller was looking at.
 */
async function resolveWhiteboardDocumentCaller(
  rateLimitPrefix: string,
  data: WhiteboardBoardCallerInput,
  context: RequestFnContext,
): Promise<WhiteboardDocumentCaller> {
  const caller = await resolveWhiteboardCaller(rateLimitPrefix, data, context);
  const whiteboardDocument = await resolveWhiteboardDocument(caller.db, caller.meeting.id);
  if (data.whiteboardId !== undefined && data.whiteboardId !== whiteboardDocument.whiteboardId) {
    throw Errors.CONFLICT("The Meeting is presenting another Whiteboard");
  }
  return {
    ...caller,
    whiteboardDocument,
    whiteboardRoomId: toWhiteboardRoomId(whiteboardDocument.syncRoomId),
  };
}

export async function getWhiteboardTokenImpl({
  data,
  context,
}: {
  data: GetWhiteboardTokenInput;
  context: RequestFnContext;
}) {
  const { env, db } = context;
  if (!isWhiteboardConfigured(env)) {
    throw Errors.CONFIG_ERROR("Whiteboard not configured");
  }
  const { meeting, callerIdentity } = await resolveActiveWhiteboardCallerIdentity(
    context,
    data.meetingId,
    data.connectionId,
    "whiteboard:token",
  );
  const document = await findMeetingWhiteboardDocument(db, meeting.id);
  if (!document || document.status !== "active" || !document.surfaceOpen) {
    throw Errors.CONFLICT("The shared Whiteboard surface is closed");
  }
  return mintMeetingWhiteboardAccess(context, meeting, callerIdentity, document);
}

/** A token for `document`, with its room open. */
async function mintMeetingWhiteboardAccess(
  { env, user }: RequestFnContext,
  meeting: WhiteboardCaller["meeting"],
  callerIdentity: WhiteboardCaller["callerIdentity"],
  document: MeetingWhiteboardDocument,
) {
  const whiteboardRoomId = toWhiteboardRoomId(document.syncRoomId);
  const opened = await sendSyncCommand(env, "open", {
    whiteboardRoomId,
    whiteboardId: document.whiteboardId,
    meetingId: meeting.id,
    commandId: newCommandId(),
  });
  if (!opened.ok) {
    logWarn("[whiteboard] could not open the meeting board before minting its token", {
      meetingId: meeting.id,
      reason: opened.reason,
    });
  }
  const token = await createWhiteboardJWT(await whiteboardJwtKeyring(env), {
    sub: callerIdentity.identity,
    name: callerIdentity.displayName || (user ? user.name || user.email : null) || "User",
    role: callerIdentity.role,
    capabilities: callerIdentity.capabilities,
    sid: whiteboardRoomId,
    connectionId: callerIdentity.connectionId,
    grantPrincipal: callerIdentity.grantPrincipal,
    service: "meeting",
    meetingId: meeting.id,
    documentId: document.whiteboardId,
  });

  setWhiteboardAssetCookies([document.syncRoomId, document.whiteboardId], token, {
    appUrl: env.APP_URL,
    environment: env.ENVIRONMENT,
  });

  return {
    token,
    whiteboardUrl: env.APP_URL,
    documentId: document.whiteboardId,
    documentTitle: document.title,
  };
}

export async function requestWhiteboardEditAccessImpl({
  data,
  context,
}: {
  data: RequestWhiteboardEditAccessInput;
  context: RequestFnContext;
}) {
  const { db, env, meeting, callerIdentity } = await resolveWhiteboardCaller(
    "whiteboard:edit-access-request",
    data,
    context,
  );
  const subject = await requestSubject(db, meeting.id, context.user, {
    attemptId: callerIdentity.connectionId,
  });
  await callCoordinator(env, {
    kind: "command",
    meetingId: meeting.id,
    command: {
      kind: "requestBoardEdit",
      subject,
      attemptId: callerIdentity.connectionId,
      requested: data.requested,
    },
  });
  return { success: true, requested: data.requested };
}

export async function grantWhiteboardEditAccessImpl({
  data,
  context,
}: {
  data: GrantWhiteboardEditAccessInput;
  context: RequestFnContext;
}) {
  const { db, env, meeting, callerIdentity } = await resolveWhiteboardCaller(
    "whiteboard:edit-access-grant",
    data,
    context,
  );
  const principal = parseWhiteboardGrantPrincipalKey(data.targetPrincipalKey);
  if (!principal) {
    throw Errors.VALIDATION("Invalid whiteboard grant principal");
  }
  const subject = await requestSubject(db, meeting.id, context.user, { attemptId: callerIdentity.connectionId });
  const reply = await callCoordinator(env, {
    kind: "command",
    meetingId: meeting.id,
    command: { kind: "grantBoardEdit", subject, principal },
  });
  // Push in-place permission update ONLY for attendees, scoped to meeting sessions
  // so hosts, moderators, and standalone solo tabs are never downgraded.
  if (reply.kind === "boardEdit" && reply.targetRole === "attendee") {
    const activeBoard = await findMeetingWhiteboardDocument(db, meeting.id);
    if (activeBoard && activeBoard.status === "active") {
      await runSyncCommand(env, "updatePermissions", {
        whiteboardRoomId: toWhiteboardRoomId(activeBoard.syncRoomId),
        meetingId: meeting.id,
        principalKey: data.targetPrincipalKey,
        capabilities: {
          canEditWhiteboard: reply.canEditWhiteboard,
          canControlSurface: false,
          canManageWhiteboard: false,
        },
      }).catch(() => undefined);
    }
  }
  return { success: true, status: "approved" as const };
}

export async function denyWhiteboardEditAccessImpl({
  data,
  context,
}: {
  data: DenyWhiteboardEditAccessInput;
  context: RequestFnContext;
}) {
  const { db, env, meeting, callerIdentity } = await resolveWhiteboardCaller(
    "whiteboard:edit-access-deny",
    data,
    context,
  );
  const principal = parseWhiteboardGrantPrincipalKey(data.targetPrincipalKey);
  if (!principal) {
    throw Errors.VALIDATION("Invalid whiteboard grant principal");
  }
  const subject = await requestSubject(db, meeting.id, context.user, {
    attemptId: callerIdentity.connectionId,
  });
  await callCoordinator(env, {
    kind: "command",
    meetingId: meeting.id,
    command: { kind: "denyBoardEdit", subject, principal },
  });
  return { success: true, status: "denied" as const };
}

export async function revokeWhiteboardEditAccessImpl({
  data,
  context,
}: {
  data: RevokeWhiteboardEditAccessInput;
  context: RequestFnContext;
}) {
  const { db, env, meeting, callerIdentity } = await resolveWhiteboardCaller(
    "whiteboard:edit-access-revoke",
    data,
    context,
  );
  const principal = parseWhiteboardGrantPrincipalKey(data.targetPrincipalKey);
  if (!principal) {
    throw Errors.VALIDATION("Invalid whiteboard grant principal");
  }
  const subject = await requestSubject(db, meeting.id, context.user, {
    attemptId: callerIdentity.connectionId,
  });
  const reply = await callCoordinator(env, {
    kind: "command",
    meetingId: meeting.id,
    command: { kind: "revokeBoardEdit", subject, principal },
  });
  // Push in-place downgrade ONLY for attendees, scoped to meeting sessions
  // so hosts, moderators, and standalone solo tabs are never downgraded.
  if (reply.kind === "boardEdit" && reply.targetRole === "attendee") {
    const activeBoard = await findMeetingWhiteboardDocument(db, meeting.id);
    if (activeBoard && activeBoard.status === "active") {
      await runSyncCommand(env, "updatePermissions", {
        whiteboardRoomId: toWhiteboardRoomId(activeBoard.syncRoomId),
        meetingId: meeting.id,
        principalKey: data.targetPrincipalKey,
        capabilities: {
          canEditWhiteboard: reply.canEditWhiteboard,
          canControlSurface: false,
          canManageWhiteboard: false,
        },
      }).catch(() => undefined);
    }
  }
  return { success: true };
}

/**
 * Open the shared surface for everyone, or close it. The Meeting's room owns
 * the surface; a first open only makes sure the Meeting has a Whiteboard to
 * show before asking it.
 */
export async function setWhiteboardSurfaceStateImpl({
  data,
  context,
}: {
  data: SetWhiteboardSurfaceStateInput;
  context: RequestFnContext;
}) {
  const { db, env, meeting, callerIdentity } = await resolveWhiteboardCaller(
    "whiteboard:surface-state-write",
    data,
    context,
  );
  // The room decides; this only keeps an attendee from creating a board.
  if (!callerIdentity.capabilities.canControlSurface) {
    throw Errors.FORBIDDEN();
  }
  const fallback = data.open
    ? await ensureMeetingWhiteboardDocument(
        db,
        env,
        meeting.id,
        callerIdentity.grantPrincipal.type === "user" ? callerIdentity.grantPrincipal.id : null,
        { clientTimeZone: data.clientTimeZone },
      )
    : null;
  if (data.open && !fallback) throw Errors.NOT_FOUND("Whiteboard");
  const subject = await requestSubject(db, meeting.id, context.user, {
    attemptId: callerIdentity.connectionId,
  });
  if (!data.open || !fallback || fallback.status !== "active") {
    return setMeetingSurface(env, meeting.id, subject, data.open, fallback);
  }
  // The person opening the board needs its token next. Issuing it here saves a
  // round trip and a second authorization, and the room opens while the
  // coordinator answers. Best effort: without it the client mints as usual.
  const [surface, access] = await Promise.all([
    setMeetingSurface(env, meeting.id, subject, data.open, fallback),
    mintMeetingWhiteboardAccess(context, meeting, callerIdentity, fallback).catch((error: unknown) => {
      logWarn("[whiteboard] could not issue access alongside opening the board", { meetingId: meeting.id, error });
      return null;
    }),
  ]);
  return { ...surface, access };
}

export async function addWhiteboardPageImpl({
  data,
  context,
}: {
  data: AddWhiteboardPageInput;
  context: RequestFnContext;
}) {
  const { env, meeting, whiteboardRoomId, callerIdentity } = await resolveWhiteboardDocumentCaller(
    "whiteboard:page-add",
    data,
    context,
  );
  if (!callerIdentity.canEditWhiteboard) {
    throw Errors.FORBIDDEN();
  }
  const { status, page } = await runSyncCommand(env, "pageAdd", {
    whiteboardRoomId,
    userId: callerIdentity.identity,
    afterPageNumber: data.afterPageNumber,
    meetingId: meeting.id,
  });
  return { success: true, status, page };
}

/** Manager-initiated recovery for bounded Meeting Whiteboard capture retries. */
export async function retryWhiteboardCaptureImpl({
  data,
  context: { env, db, user },
}: {
  data: RetryWhiteboardCaptureInput;
  context: AuthFnContext;
}) {
  await enforceRateLimit(env, `whiteboard:capture-retry:${user.id}`);

  const meeting = await assertPastMeetingManager(db, data.meetingId, user.id);
  if (meeting.status !== "ended") {
    throw Errors.VALIDATION("Only an ended Meeting can retry Whiteboard capture");
  }

  if (!isWhiteboardCaptureConfigured(env)) {
    throw Errors.CONFIG_ERROR("Whiteboard capture is not configured");
  }
  if (!(await retryFailedWhiteboardCaptures(db, env, meeting.id))) {
    throw Errors.VALIDATION("This Meeting does not have a recoverable Whiteboard capture");
  }
  return { captureState: "capturing" as const };
}
