import type { IncomingMessage } from "node:http";
import { WHITEBOARD_SYNC_ROUTES } from "@orbmeet/whiteboard-core/protocol";
import {
  parseSyncCommandPath,
  parseSyncCommandRequest,
  SYNC_COMMAND_FAILURES,
  type SyncCommandName,
} from "@orbmeet/whiteboard-core/sync-commands";
import { Reply } from "../http/reply.ts";
import type { RoomManager } from "../rooms/room-manager.ts";
import type { RequestAuth } from "./request-auth.ts";

export class HttpRouter {
  private readonly auth: RequestAuth;
  private readonly roomManager: RoomManager;
  private readonly isDraining: () => boolean;
  private readonly isWriterLockLost: () => boolean;

  constructor(options: {
    auth: RequestAuth;
    roomManager: RoomManager;
    isDraining: () => boolean;
    isWriterLockLost: () => boolean;
  }) {
    this.auth = options.auth;
    this.roomManager = options.roomManager;
    this.isDraining = options.isDraining;
    this.isWriterLockLost = options.isWriterLockLost;
  }

  async route(req: IncomingMessage): Promise<Reply> {
    const url = new URL(req.url ?? "/", "http://localhost");

    if (req.method === "GET" && url.pathname === WHITEBOARD_SYNC_ROUTES.health) {
      if (this.isWriterLockLost()) {
        return Reply.json({ ok: false, error: "writer_lock_lost" }, 503);
      }
      return Reply.json({ ok: true, draining: this.isDraining() }, 200);
    }

    if (req.method === "POST") {
      const commandName = parseSyncCommandPath(url.pathname);
      if (commandName) {
        return this.handleCommand(req, url, commandName);
      }
    }

    return Reply.text("Not Found", 404);
  }

  private async handleCommand(
    req: IncomingMessage,
    url: URL,
    commandName: SyncCommandName,
  ): Promise<Reply> {
    const verified = await this.auth.readCommand(req, url);
    if (!verified.ok) return verified.reply;

    const parsed = parseSyncCommandRequest(commandName, verified.body);
    if ("ok" in parsed && parsed.ok === false) {
      return Reply.json(parsed, SYNC_COMMAND_FAILURES[parsed.reason]);
    }

    const result = await this.roomManager.executeCommand(commandName, parsed as never);
    const status = result.ok ? 200 : SYNC_COMMAND_FAILURES[result.reason];
    return Reply.json(result, status);
  }
}
