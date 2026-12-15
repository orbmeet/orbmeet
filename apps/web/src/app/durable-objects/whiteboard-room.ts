import { DurableObject } from "cloudflare:workers";
import type {
  SyncCommandName,
  SyncCommandRequest,
  SyncCommandResult,
} from "@orbmeet/whiteboard-core/sync-commands";
import type { WhiteboardJWTClaims } from "@orbmeet/whiteboard-core/whiteboard-jwt";
import type { WhiteboardRoomId } from "@orbmeet/whiteboard-core/whiteboard-room-id";
import { withLogContext } from "@/platform/runtime/log-context";
import {
  INTERNAL_CLAIMS_HEADER,
  INTERNAL_SUBPROTOCOL_HEADER,
} from "@/modules/whiteboards/server/runtime/headers";
import type { WhiteboardRoomHost } from "@/modules/whiteboards/server/runtime/room.server";

const ROOM_ID_KEY = "whiteboardRoomId";

/**
 * One collaborative whiteboard room, addressed by its `WhiteboardRoomId`.
 *
 * Uses SQLite Durable Object storage for durable op-log persistence and the
 * WebSocket Hibernation API so idle boards stay connected at near-zero cost.
 */
export class WhiteboardRoom extends DurableObject<Env> {
  private host: Promise<WhiteboardRoomHost> | null = null;
  private cachedRoomId: WhiteboardRoomId | null | undefined = undefined;

  private async readRoomId(): Promise<WhiteboardRoomId | null> {
    if (this.cachedRoomId !== undefined) return this.cachedRoomId;
    const stored = (await this.ctx.storage.get<WhiteboardRoomId>(ROOM_ID_KEY)) ?? null;
    this.cachedRoomId = stored;
    return stored;
  }

  private hostInstance(): Promise<WhiteboardRoomHost> {
    this.host ??= this.ctx.blockConcurrencyWhile(async () => {
      const [{ WhiteboardRoomHost }, { validateBoardDocument }] = await Promise.all([
        import("@/modules/whiteboards/server/runtime/room.server"),
        import("@orbmeet/whiteboard-core/snapshot"),
      ]);
      const storage = this.ctx.storage;
      return new WhiteboardRoomHost(this.env, {
        sql: {
          exec: (query, ...bindings) => storage.sql.exec(query, ...bindings),
          transactionSync: (closure) => storage.transactionSync(closure),
        },
        acceptWebSocket: (ws) => this.ctx.acceptWebSocket(ws),
        getWebSockets: () => this.ctx.getWebSockets(),
        getAlarm: () => storage.getAlarm(),
        setAlarm: (at) => storage.setAlarm(at),
        deleteAlarm: () => storage.deleteAlarm(),
        deleteAll: async () => {
          this.cachedRoomId = null;
          await storage.deleteAll();
        },
        getRoomId: () => this.readRoomId(),
        setRoomId: async (roomId) => {
          const existing = await this.readRoomId();
          if (existing !== roomId) {
            await storage.put(ROOM_ID_KEY, roomId);
            this.cachedRoomId = roomId;
          }
        },
        fetchRoomDocument: async (sourceRoomId) => {
          const stub = this.env.WHITEBOARD_ROOM.get(this.env.WHITEBOARD_ROOM.idFromName(sourceRoomId));
          const json = await stub.getDocumentJson(sourceRoomId);
          const validated = validateBoardDocument(json);
          if (!validated.ok) throw new Error(`Corrupt source whiteboard document: ${validated.message}`);
          return validated.document;
        },
      });
    }).catch((error: unknown) => {
      this.host = null;
      throw error;
    });
    return this.host;
  }

  override async fetch(request: Request): Promise<Response> {
    const rawClaims = request.headers.get(INTERNAL_CLAIMS_HEADER);
    if (!rawClaims) {
      return new Response("Forbidden", { status: 403 });
    }
    const claims = JSON.parse(rawClaims) as WhiteboardJWTClaims;
    const negotiateSubprotocol = request.headers.get(INTERNAL_SUBPROTOCOL_HEADER) === "1";
    return withLogContext({ whiteboardRoomId: claims.sid }, async () =>
      (await this.hostInstance()).handleWebSocketUpgrade(claims, negotiateSubprotocol));
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const roomId = await this.readRoomId();
    return withLogContext({ whiteboardRoomId: roomId ?? undefined }, async () =>
      (await this.hostInstance()).webSocketMessage(ws, message));
  }

  override async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    const roomId = await this.readRoomId();
    return withLogContext({ whiteboardRoomId: roomId ?? undefined }, async () =>
      (await this.hostInstance()).webSocketClose(ws, code, reason));
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    const roomId = await this.readRoomId();
    return withLogContext({ whiteboardRoomId: roomId ?? undefined }, async () =>
      (await this.hostInstance()).webSocketError(ws));
  }

  override async alarm(): Promise<void> {
    const roomId = await this.readRoomId();
    if (!roomId) return;
    return withLogContext({ whiteboardRoomId: roomId }, async () =>
      (await this.hostInstance()).alarm());
  }

  async executeCommand<C extends SyncCommandName>(
    name: C,
    req: SyncCommandRequest<C>,
  ): Promise<SyncCommandResult<C>> {
    return withLogContext({ whiteboardRoomId: req.whiteboardRoomId, task: name }, async () =>
      (await this.hostInstance()).executeCommand(name, req));
  }

  async getDocumentJson(roomId: WhiteboardRoomId): Promise<string> {
    return withLogContext({ whiteboardRoomId: roomId }, async () =>
      JSON.stringify(await (await this.hostInstance()).getDocument(roomId)));
  }
}
