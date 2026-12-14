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

const SYNC_COMMAND_ATTEMPTS = 3;
const SYNC_COMMAND_BACKOFF_MS = 100;

/**
 * Commands that are either inherently idempotent or carry a server-deduped
 * `commandId`. Non-idempotent mutations (`pageAdd`, `applyOps`) must NOT be
 * retried after an ambiguous transport drop because the DO may have already
 * committed them.
 */
const RETRYABLE_SYNC_COMMANDS: ReadonlySet<SyncCommandName> = new Set([
  "open",
  "updatePermissions",
  "capture",
  "restore",
  "seed",
  "purge",
  "refreshAuthority",
  "insertPdfPages",
  "navigationControllerSet",
  "navigationControllerRelease",
]);

/**
 * Send a typed command directly to the `WhiteboardRoom` Durable Object owning
 * `request.whiteboardRoomId`, retrying transient DO resets only for idempotent
 * or `commandId`-deduped commands.
 */
export async function sendSyncCommand<C extends SyncCommandName>(
  env: Pick<Env, "WHITEBOARD_ROOM">,
  name: C,
  request: SyncCommandRequest<C>,
): Promise<SyncCommandResult<C>> {
  if (!env.WHITEBOARD_ROOM) {
    throw Errors.CONFIG_ERROR("Whiteboard not configured");
  }
  const canRetry = RETRYABLE_SYNC_COMMANDS.has(name);
  for (let attempt = 1; ; attempt += 1) {
    try {
      const stub = env.WHITEBOARD_ROOM.get(env.WHITEBOARD_ROOM.idFromName(request.whiteboardRoomId));
      return await stub.executeCommand(name, request);
    } catch (error) {
      const { retryable, overloaded } = (error ?? {}) as { retryable?: boolean; overloaded?: boolean };
      if (canRetry && retryable && !overloaded && attempt < SYNC_COMMAND_ATTEMPTS) {
        await new Promise((resolve) =>
          setTimeout(resolve, SYNC_COMMAND_BACKOFF_MS * 2 ** attempt * Math.random()));
        continue;
      }
      logWarn("[whiteboard] Durable Object command failed", { name, room: request.whiteboardRoomId, attempt }, error);
      return syncCommandFailure("unavailable", "Whiteboard service unavailable");
    }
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
