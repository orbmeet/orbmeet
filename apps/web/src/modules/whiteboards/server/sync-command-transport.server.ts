import "@tanstack/react-start/server-only";
import { postSignedJson } from "@orbmeet/primitives";
import {
  parseSyncCommandResult,
  syncCommandFailure,
  syncCommandPath,
  type SyncCommandFailure,
  type SyncCommandName,
  type SyncCommandRequest,
  type SyncCommandResult,
} from "@orbmeet/whiteboard-core/sync-commands";
import { logError, logWarn } from "@/lib/logger";
import type { WhiteboardNode } from "./config.server";

const SHORT_TIMEOUT_MS = 6_000;
const LONG_TIMEOUT_MS = 60_000;
const COMMAND_TIMEOUT_MS: Record<SyncCommandName, number> = {
  open: LONG_TIMEOUT_MS,
  drain: LONG_TIMEOUT_MS,
  updatePermissions: SHORT_TIMEOUT_MS,
  capture: LONG_TIMEOUT_MS,
  restore: LONG_TIMEOUT_MS,
  seed: LONG_TIMEOUT_MS,
  purge: LONG_TIMEOUT_MS,
  pageAdd: LONG_TIMEOUT_MS,
  insertPdfPages: LONG_TIMEOUT_MS,
  applyOps: SHORT_TIMEOUT_MS,
  refreshAuthority: SHORT_TIMEOUT_MS,
  navigationControllerSet: SHORT_TIMEOUT_MS,
  navigationControllerRelease: SHORT_TIMEOUT_MS,
};

function unreachable(): SyncCommandFailure {
  return syncCommandFailure("unavailable", "Whiteboard service unavailable", { unreachable: true });
}

function timedOut(): SyncCommandFailure {
  return syncCommandFailure("unavailable", "Whiteboard service did not answer in time", { timedOut: true });
}

function isTimeout(error: unknown): boolean {
  return error instanceof Error && error.name === "TimeoutError";
}

export async function postSyncCommand<C extends SyncCommandName>(
  node: WhiteboardNode,
  name: C,
  body: SyncCommandRequest<C>,
  timeoutMs = COMMAND_TIMEOUT_MS[name],
): Promise<SyncCommandResult<C>> {
  let response: Response;
  try {
    response = await postSignedJson(`${node.whiteboardUrl}${syncCommandPath(name)}`, body, node.commandKeyring, {
      timeoutMs,
    });
  } catch (error) {
    if (isTimeout(error)) {
      logWarn("[whiteboard] sync server did not answer a command in time", { name, node: node.id });
      return timedOut();
    }
    logWarn("[whiteboard] command failed to reach the sync server", { name, node: node.id }, error);
    return unreachable();
  }
  if (response.status === 401) {
    logError("[whiteboard] Sync server rejected the command signature", { name, node: node.id });
    return syncCommandFailure("unavailable", "Whiteboard service unavailable");
  }
  try {
    const result = parseSyncCommandResult(await response.json());
    if (result) return result;
  } catch (error) {
    if (isTimeout(error)) return timedOut();
  }
  logWarn("[whiteboard] sync server answered a command without a result", {
    name,
    node: node.id,
    status: response.status,
  });
  return unreachable();
}
