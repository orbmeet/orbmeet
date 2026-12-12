import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { Keyring } from "@orbmeet/primitives";
import { WHITEBOARD_CONFIG } from "@orbmeet/whiteboard-core/config";
import { WHITEBOARD_SYNC_ROUTES, WHITEBOARD_WS_SUBPROTOCOL } from "@orbmeet/whiteboard-core/protocol";
import { verifyWhiteboardJWT, type WhiteboardJWTClaims } from "@orbmeet/whiteboard-core/whiteboard-jwt";
import { WHITEBOARD_CLOSE_CODES, WHITEBOARD_CLOSE_REASONS } from "@orbmeet/whiteboard-core/wire";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import type { AuthorityValidator } from "../http/authority-client.ts";
import { checkRequestOrigin, type OriginPolicy } from "../http/config.ts";
import { header } from "../http/http.ts";
import { resolveClientIp, type TrustedProxyMatcher } from "../http/net-security.ts";
import { logWarn } from "../lib/log.ts";
import { RateLimiter } from "../lib/rate-limiter.ts";
import { authorityClaimForToken } from "../rooms/room.ts";
import type { RoomManager } from "../rooms/room-manager.ts";
import { OutboundBacklog } from "./outbound-backlog.ts";

const HEARTBEAT_INTERVAL_MS = 60_000;
const NODE_BACKLOG_CAP_BYTES = 512 * 1024 * 1024;

interface TrackedSocket {
  ws: WebSocket;
  alive: boolean;
}

function rejectHttpUpgrade(socket: Duplex, statusCode: number, reason: string): void {
  if (!socket.destroyed) {
    socket.write(`HTTP/1.1 ${statusCode} ${reason}\r\nConnection: close\r\n\r\n`);
    socket.destroy();
  }
}

function extractTokenFromSubprotocol(req: IncomingMessage): string | null {
  const raw = header(req, "Sec-WebSocket-Protocol");
  if (!raw) return null;
  const parts = raw.split(",").map((s) => s.trim()).filter(Boolean);
  if (!parts.includes(WHITEBOARD_WS_SUBPROTOCOL)) return null;
  for (const part of parts) {
    if (part !== WHITEBOARD_WS_SUBPROTOCOL && part.includes(".")) return part;
  }
  return null;
}

function rawDataToString(data: RawData): string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  return Buffer.from(data).toString("utf8");
}

export class WsGateway {
  private readonly wss: WebSocketServer;
  private readonly jwtKeyring: Keyring;
  private readonly originPolicy: OriginPolicy;
  private readonly trustedProxies: TrustedProxyMatcher[];
  private readonly ipLimiter: RateLimiter;
  private readonly authority: AuthorityValidator;
  private readonly roomManager: RoomManager;
  private readonly isDraining: () => boolean;

  private readonly tracked = new Set<TrackedSocket>();
  private readonly backlog: OutboundBacklog<WebSocket>;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: {
    jwtKeyring: Keyring;
    originPolicy: OriginPolicy;
    trustedProxies: TrustedProxyMatcher[];
    ipRateLimit: number;
    ipRateWindowMs: number;
    ipRateMaxKeys: number;
    authority: AuthorityValidator;
    roomManager: RoomManager;
    isDraining: () => boolean;
  }) {
    this.jwtKeyring = options.jwtKeyring;
    this.originPolicy = options.originPolicy;
    this.trustedProxies = options.trustedProxies;
    this.ipLimiter = new RateLimiter(
      options.ipRateLimit,
      options.ipRateWindowMs,
      { maxKeys: options.ipRateMaxKeys },
    );
    this.authority = options.authority;
    this.roomManager = options.roomManager;
    this.isDraining = options.isDraining;

    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: WHITEBOARD_CONFIG.MAX_CLIENT_FRAME_BYTES,
      handleProtocols(protocols) {
        return protocols.has(WHITEBOARD_WS_SUBPROTOCOL) ? WHITEBOARD_WS_SUBPROTOCOL : false;
      },
    });

    this.backlog = new OutboundBacklog(
      () => [...this.tracked].map((t) => t.ws),
      NODE_BACKLOG_CAP_BYTES,
    );
  }

  /** Enforce the node-wide outbound WebSocket backlog cap (internally throttled at 200ms). */
  checkBacklog(): void {
    for (const slow of this.backlog.socketsToShed()) {
      logWarn("[ws-gateway] shedding slow socket under node backlog cap");
      slow.terminate();
    }
  }

  start(): void {
    this.heartbeatTimer = setInterval(() => {
      for (const entry of Array.from(this.tracked)) {
        if (!entry.alive) {
          this.tracked.delete(entry);
          entry.ws.terminate();
          continue;
        }
        entry.alive = false;
        try {
          entry.ws.ping();
        } catch {
          this.tracked.delete(entry);
          entry.ws.terminate();
        }
      }
      this.checkBacklog();
    }, HEARTBEAT_INTERVAL_MS);
  }

  stop(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const entry of Array.from(this.tracked)) {
      entry.ws.close(WHITEBOARD_CLOSE_CODES.ERROR, WHITEBOARD_CLOSE_REASONS.DRAINING);
    }
    this.tracked.clear();
    this.wss.close();
  }

  async handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    if (this.isDraining()) {
      rejectHttpUpgrade(socket, 503, "Service Unavailable");
      return;
    }

    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname !== WHITEBOARD_SYNC_ROUTES.connect) {
      rejectHttpUpgrade(socket, 404, "Not Found");
      return;
    }

    const originError = checkRequestOrigin(header(req, "Origin"), this.originPolicy);
    if (originError) {
      logWarn(`[ws] rejected upgrade: ${originError}`);
      rejectHttpUpgrade(socket, 403, "Forbidden");
      return;
    }

    const clientIp = resolveClientIp({
      xForwardedFor: header(req, "X-Forwarded-For") ?? null,
      connectingIp: req.socket.remoteAddress ?? "",
      trustedProxies: this.trustedProxies,
    });
    if (!this.ipLimiter.check(clientIp)) {
      rejectHttpUpgrade(socket, 429, "Too Many Requests");
      return;
    }

    const token = extractTokenFromSubprotocol(req);
    if (!token) {
      this.upgradeAndClose(req, socket, head, WHITEBOARD_CLOSE_REASONS.NOT_AUTHENTICATED);
      return;
    }

    let claims: WhiteboardJWTClaims;
    try {
      claims = await verifyWhiteboardJWT(token, this.jwtKeyring);
    } catch {
      this.upgradeAndClose(req, socket, head, WHITEBOARD_CLOSE_REASONS.NOT_AUTHENTICATED);
      return;
    }

    const claim = authorityClaimForToken(claims);
    const verdicts = await this.authority.verdicts(claims.sid, [claim], claims.generation);
    if (verdicts === "unavailable") {
      this.upgradeAndClose(req, socket, head, WHITEBOARD_CLOSE_REASONS.UNKNOWN_ERROR);
      return;
    }
    if (verdicts[0] === "refresh") {
      this.upgradeAndClose(req, socket, head, WHITEBOARD_CLOSE_REASONS.NOT_AUTHENTICATED);
      return;
    }
    if (verdicts[0] !== "active") {
      this.upgradeAndClose(req, socket, head, WHITEBOARD_CLOSE_REASONS.FORBIDDEN);
      return;
    }

    const prepared = await this.roomManager.prepare(claims.sid, claims.generation);
    if (prepared === "conflict") {
      this.upgradeAndClose(req, socket, head, WHITEBOARD_CLOSE_REASONS.NOT_AUTHENTICATED);
      return;
    }
    if (socket.destroyed || this.isDraining()) {
      rejectHttpUpgrade(socket, 503, "Service Unavailable");
      return;
    }

    this.wss.handleUpgrade(req, socket, head, (ws) => {
      const entry: TrackedSocket = { ws, alive: true };
      this.tracked.add(entry);

      const session = prepared.connect(ws, claims);
      if (!session) {
        this.tracked.delete(entry);
        return;
      }

      ws.on("pong", () => {
        entry.alive = true;
      });
      ws.on("message", (data) => {
        entry.alive = true;
        try {
          prepared.handleMessage(session.sessionId, rawDataToString(data));
        } catch (error) {
          logWarn(`[ws] unhandled error processing message for room ${claims.sid}`, error);
          this.tracked.delete(entry);
          prepared.disconnect(session.sessionId);
          try {
            ws.close(WHITEBOARD_CLOSE_CODES.ERROR, WHITEBOARD_CLOSE_REASONS.UNKNOWN_ERROR);
          } catch {
            // ignore close race
          }
        }
      });
      ws.on("close", () => {
        this.tracked.delete(entry);
        prepared.disconnect(session.sessionId);
      });
      ws.on("error", () => {
        this.tracked.delete(entry);
        prepared.disconnect(session.sessionId);
      });
    });
  }

  private upgradeAndClose(req: IncomingMessage, socket: Duplex, head: Buffer, reason: string): void {
    if (socket.destroyed) return;
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      ws.close(WHITEBOARD_CLOSE_CODES.ERROR, reason);
    });
  }
}
