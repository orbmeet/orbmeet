import "@tanstack/react-start/server-only";
import { createDb } from "@orbmeet/db";
import {
  syncCommandFailure,
  type SyncCommandName,
  type SyncCommandRequest,
  type SyncCommandResult,
  type SyncCommandSuccess,
} from "@orbmeet/whiteboard-core/sync-commands";
import { syncRoomIdFromWhiteboardRoomId } from "@orbmeet/whiteboard-core/whiteboard-room-id";
import { AppError, Errors } from "@/lib/app-errors";
import { generateId } from "@/lib/ids";
import { nodeForNewBoard, placeBoard, type BoardPlacement } from "./board-placement.server";
import { isWhiteboardConfigured, whiteboardNodes, type WhiteboardNode } from "./config.server";
import { postSyncCommand } from "./sync-command-transport.server";

export function newCommandId(): string {
  return generateId("SYNC_COMMAND");
}

export type SyncCommandTarget = { node: WhiteboardNode; generation?: number } | BoardPlacement;

async function commandTarget(env: Env, request: object): Promise<SyncCommandTarget> {
  const db = createDb(env.DB);
  const roomId = (request as { whiteboardRoomId?: unknown }).whiteboardRoomId;
  if (typeof roomId === "string") {
    const syncRoomId = syncRoomIdFromWhiteboardRoomId(roomId);
    const placement = syncRoomId ? await placeBoard(db, env, syncRoomId, { kind: "service" }) : null;
    if (placement) return placement;
  }
  return { node: await nodeForNewBoard(db, env, {}, crypto.randomUUID()) };
}

export async function sendSyncCommand<C extends SyncCommandName>(
  env: Env,
  name: C,
  request: SyncCommandRequest<C>,
  options: { timeoutMs?: number; target?: SyncCommandTarget } = {},
): Promise<SyncCommandResult<C>> {
  if (!isWhiteboardConfigured(env)) throw Errors.CONFIG_ERROR("Whiteboard not configured");
  if (name === "purge" && !options.target) {
    const nodes = whiteboardNodes(env);
    const results = await Promise.all(nodes.map((node) => postSyncCommand(node, name, request, options.timeoutMs)));
    return results.find((result) => !result.ok)
      ?? results[0]
      ?? syncCommandFailure("unavailable", "Whiteboard service unavailable");
  }
  const target = options.target ?? await commandTarget(env, request);
  const body = target.generation === undefined ? request : { ...request, generation: target.generation };
  return postSyncCommand(target.node, name, body, options.timeoutMs);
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
  env: Env,
  name: C,
  request: SyncCommandRequest<C>,
  options: { target?: SyncCommandTarget } = {},
): Promise<SyncCommandSuccess<C>> {
  return expectSyncCommand(await sendSyncCommand(env, name, request, options));
}
