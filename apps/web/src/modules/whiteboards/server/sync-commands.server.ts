import "@tanstack/react-start/server-only";
import {
  syncCommandFailure,
  type SyncCommandName,
  type SyncCommandRequest,
  type SyncCommandResult,
  type SyncCommandSuccess,
} from "@orbmeet/whiteboard-core/sync-commands";
import { AppError, Errors } from "@/lib/app-errors";
import { generateId } from "@/lib/ids";
import { logWarn } from "@/lib/logger";

export function newCommandId(): string {
  return generateId("SYNC_COMMAND");
}

/**
 * Send a typed command directly to the `WhiteboardRoom` Durable Object owning
 * `request.whiteboardRoomId`.
 */
export async function sendSyncCommand<C extends SyncCommandName>(
  env: Pick<Env, "WHITEBOARD_ROOM">,
  name: C,
  request: SyncCommandRequest<C>,
): Promise<SyncCommandResult<C>> {
  if (!env.WHITEBOARD_ROOM) {
    throw Errors.CONFIG_ERROR("Whiteboard not configured");
  }
  const stub = env.WHITEBOARD_ROOM.get(env.WHITEBOARD_ROOM.idFromName(request.whiteboardRoomId));
  try {
    return await stub.executeCommand(name, request);
  } catch (error) {
    logWarn("[whiteboard] Durable Object command failed", { name, room: request.whiteboardRoomId }, error);
    return syncCommandFailure("unavailable", "Whiteboard service unavailable");
  }
}

export function expectSyncCommand<C extends SyncCommandName>(
  result: SyncCommandResult<C>,
): SyncCommandSuccess<C> {
  if (result.ok) return result;
  switch (result.reason) {
    case "unavailable":
      throw new AppError("WHITEBOARD_UNAVAILABLE", "Whiteboard service unavailable", 503);
    case "forbidden":
      throw Errors.FORBIDDEN(result.message);
    case "not_found":
      throw Errors.NOT_FOUND("Whiteboard");
    case "rate_limited":
      throw Errors.RATE_LIMITED();
    case "invalid":
      throw Errors.VALIDATION(result.message);
    case "too_large":
      throw new AppError("WHITEBOARD_TOO_LARGE", result.message, 413, result.details);
    case "busy":
    case "conflict":
    case "expired":
      throw new AppError("CONFLICT", result.message, 409, result.details);
  }
}

export async function runSyncCommand<C extends SyncCommandName>(
  env: Pick<Env, "WHITEBOARD_ROOM">,
  name: C,
  request: SyncCommandRequest<C>,
): Promise<SyncCommandSuccess<C>> {
  return expectSyncCommand(await sendSyncCommand(env, name, request));
}
