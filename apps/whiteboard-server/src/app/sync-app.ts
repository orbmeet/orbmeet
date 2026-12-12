import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { createAuthorityClient, type AuthorityValidator } from "../http/authority-client.ts";
import type { WhiteboardServerConfig } from "../http/config.ts";
import { sendReply } from "../http/reply.ts";
import { logError, logInfo } from "../lib/log.ts";
import {
  createFileObjectStore,
  createR2ObjectStore,
  type ObjectStore,
} from "../persistence/r2.ts";
import { acquireSingleWriterLock, type WriterLock } from "../persistence/writer-lock.ts";
import { RoomManager } from "../rooms/room-manager.ts";
import { HttpRouter } from "./http-router.ts";
import { RequestAuth } from "./request-auth.ts";
import { WsGateway } from "./ws-gateway.ts";

export interface SyncAppOverrides {
  objects?: ObjectStore;
  authority?: AuthorityValidator;
  exitProcess?: (code: number) => void;
}

export class WhiteboardSyncApp {
  readonly config: WhiteboardServerConfig;
  readonly roomManager: RoomManager;
  private readonly server: Server;
  private readonly wsGateway: WsGateway;
  private readonly router: HttpRouter;
  private readonly writerLock: WriterLock;
  private readonly exitProcess: (code: number) => void;

  private draining = false;
  private writerLockLost = false;
  private shutdownPromise: Promise<void> | null = null;

  constructor(config: WhiteboardServerConfig, overrides: SyncAppOverrides = {}) {
    this.config = config;
    this.exitProcess = overrides.exitProcess ?? ((code) => process.exit(code));

    this.writerLock = acquireSingleWriterLock(config.dataDir, {
      onLost: () => {
        this.writerLockLost = true;
        logError("[whiteboard-server] lost single-writer lock — exiting");
        this.exitProcess(1);
      },
    });

    const objects = overrides.objects ?? (
      config.developmentObjectStoreDir
        ? createFileObjectStore(config.developmentObjectStoreDir)
        : createR2ObjectStore(config.r2Config)
    );

    const authority = overrides.authority ?? createAuthorityClient({
      appUrl: config.appUrl,
      keyring: config.callbackKeyring,
    });

    this.roomManager = new RoomManager({
      dataDir: config.dataDir,
      objects,
      authority,
      assertOwned: () => this.writerLock.assertOwned(),
    });

    const requestAuth = new RequestAuth(config.commandKeyring);
    this.router = new HttpRouter({
      auth: requestAuth,
      roomManager: this.roomManager,
      isDraining: () => this.draining,
      isWriterLockLost: () => this.writerLockLost,
    });

    this.wsGateway = new WsGateway({
      jwtKeyring: config.jwtKeyring,
      originPolicy: {
        allowedOrigins: config.allowedOrigins,
        allowInsecureAllOrigins: config.allowInsecureAllOrigins,
      },
      trustedProxies: config.trustedProxyIps,
      ipRateLimit: config.ipRateLimit,
      ipRateWindowMs: config.ipRateWindowMs,
      ipRateMaxKeys: config.ipRateMaxKeys,
      authority,
      roomManager: this.roomManager,
      isDraining: () => this.draining,
    });
    this.roomManager.setOnAfterSend(() => this.wsGateway.checkBacklog());

    this.server = createServer((req: IncomingMessage, res: ServerResponse) => {
      void this.router.route(req).then(
        (reply) => sendReply(req, res, reply),
        (error) => {
          logError("[http] unhandled error", error);
          if (!res.headersSent) {
            res.writeHead(500, { "Content-Type": "text/plain" });
            res.end("Internal Server Error");
          }
        },
      );
    });
    this.server.requestTimeout = 30_000;
    this.server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      void this.wsGateway.handleUpgrade(req, socket, head).catch((error) => {
        logError("[ws] upgrade error", error);
        if (!socket.destroyed) socket.destroy();
      });
    });
  }

  async start(): Promise<void> {
    this.roomManager.start();
    this.wsGateway.start();
  }

  async listen(port = this.config.port, host = "0.0.0.0"): Promise<number> {
    return new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(port, host, () => {
        this.server.off("error", reject);
        const addr = this.server.address();
        const boundPort = typeof addr === "object" && addr ? addr.port : port;
        logInfo(`[whiteboard-server] listening on ${host}:${boundPort}`);
        resolve(boundPort);
      });
    });
  }

  async shutdown(signal?: string): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.draining = true;
    if (signal) logInfo(`[whiteboard-server] received ${signal}, shutting down`);

    this.shutdownPromise = (async () => {
      // Drain rooms first so every live peer receives `{ type: "reconnect", reason: "drain" }`
      // before the WebSocket gateway tears down remaining sockets.
      await this.roomManager.shutdown();
      this.wsGateway.stop();
      this.server.closeIdleConnections();
      await new Promise<void>((resolve) => this.server.close(() => resolve()));
      this.writerLock.release();
    })();
    return this.shutdownPromise;
  }
}
