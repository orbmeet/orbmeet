import type { BoardDocument } from "@orbmeet/whiteboard-core/document";
import type { BoardOp, OpRejectReason } from "@orbmeet/whiteboard-core/ops";
import { WHITEBOARD_WS_SUBPROTOCOL } from "@orbmeet/whiteboard-core/protocol";
import {
  decodeUnverifiedWhiteboardJwtPayload,
  type WhiteboardCapabilities,
} from "@orbmeet/whiteboard-core/whiteboard-jwt";
import {
  TERMINAL_CLOSE_REASONS,
  WHITEBOARD_CLOSE_CODES,
  WHITEBOARD_CLOSE_REASONS,
  type ClientWireMessage,
  type EphemeralEvent,
  type SequencedOp,
  type ServerWireMessage,
  type WhiteboardRoomState,
} from "@orbmeet/whiteboard-core/wire";

export interface WhiteboardConnectAttempt {
  tokenRejected: boolean;
  attempt?: number;
}

interface RemoteEphemeralMessage {
  sessionId: string;
  userId: string;
  userName: string;
  principalKey?: string;
  event: EphemeralEvent;
}

export interface SyncClientHandlers {
  onStatusChange: (status: "connecting" | "online" | "offline" | "fatal", fatalReason?: string) => void;
  onWelcome: (welcome: {
    seq: number;
    documentEpoch?: number;
    reset?: boolean;
    document?: BoardDocument;
    ops?: SequencedOp[];
    capabilities: WhiteboardCapabilities;
    roomState: WhiteboardRoomState;
  }) => void;
  onOp: (seq: number, actorId: string, op: BoardOp, clientOpId?: string) => void;
  onNack: (clientOpId: string, reason: OpRejectReason, message: string) => void;
  onEphemeral: (msg: RemoteEphemeralMessage) => void;
  onPeerLeft?: (sessionId: string) => void;
  onPermissions: (capabilities: WhiteboardCapabilities) => void;
  onRoomState: (state: WhiteboardRoomState) => void;
  getLastSeq: () => number;
}

const INITIAL_BACKOFF_MS = 400;
const MAX_BACKOFF_MS = 5_000;
const HANDSHAKE_TIMEOUT_MS = 15_000;

function extractWsRequest(uri: string): { url: string; token: string | null; generation: number | null } {
  const parsed = new URL(uri);
  const hashParams = new URLSearchParams(parsed.hash.replace(/^#/, ""));
  const token = hashParams.get("token") ?? parsed.searchParams.get("token");
  parsed.hash = "";
  parsed.searchParams.delete("token");

  let generation: number | null = null;
  if (token) {
    const claims = decodeUnverifiedWhiteboardJwtPayload(token);
    if (claims && typeof claims.generation === "number") {
      generation = claims.generation;
    }
  }
  return { url: parsed.toString(), token, generation };
}

/**
 * Clean, self-contained two-lane WebSocket sync client:
 * - Authenticates via `Sec-WebSocket-Protocol: [<jwt>, "orbmeet-wb-v2"]`
 * - Supports fast delta catch-up (`hello { lastSeq }`) on brief disconnects
 * - Forces full hydration when node generation changes
 * - Applies in-place `permissions` updates without dropping the socket
 * - Handles wake recovery (`online` / `visibilitychange`) and jittered backoff
 */
export class WhiteboardSyncClient {
  private readonly getUri: (attempt: WhiteboardConnectAttempt) => Promise<string>;
  private readonly handlers: SyncClientHandlers;

  private ws: WebSocket | null = null;
  private disposed = false;
  private fatal = false;
  private connectGen = 0;
  private attempt = 0;
  private tokenRejected = false;
  private lastGeneration: number | null = null;
  private lastDocumentEpoch: number | null = null;
  private hasHydratedOnce = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private handshakeTimer: ReturnType<typeof setTimeout> | null = null;
  private welcomed = false;

  constructor(
    getUri: (attempt: WhiteboardConnectAttempt) => Promise<string>,
    handlers: SyncClientHandlers,
  ) {
    this.getUri = getUri;
    this.handlers = handlers;
  }

  start(): void {
    if (this.disposed) return;
    if (typeof window !== "undefined") {
      window.addEventListener("online", this.handleWake);
      document.addEventListener("visibilitychange", this.handleVisibilityWake);
    }
    void this.openConnection();
  }

  dispose(): void {
    this.disposed = true;
    this.connectGen += 1;
    this.clearTimers();
    if (typeof window !== "undefined") {
      window.removeEventListener("online", this.handleWake);
      document.removeEventListener("visibilitychange", this.handleVisibilityWake);
    }
    if (this.ws) {
      this.ws.onopen = null;
      this.ws.onmessage = null;
      this.ws.onclose = null;
      this.ws.onerror = null;
      try {
        this.ws.close(1000, "client_dispose");
      } catch {
        // ignore close race
      }
      this.ws = null;
    }
  }

  /**
   * Send a durable op if the socket is open & welcomed. When disconnected,
   * `BoardStore.pending` remains the single source of truth and resends on welcome.
   */
  sendOp(clientOpId: string, op: BoardOp): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.welcomed) return;
    const msg: ClientWireMessage = { type: "op", clientOpId, op };
    this.ws.send(JSON.stringify(msg));
  }

  sendEphemeral(event: EphemeralEvent): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.welcomed) return;
    // Drop ephemeral frames if socket is backed up so durable ops always win
    if (this.ws.bufferedAmount > 256 * 1024) return;
    const msg: ClientWireMessage = { type: "ephemeral", event };
    this.ws.send(JSON.stringify(msg));
  }

  /** Force an immediate fresh token + reconnect (e.g. host switched boards). */
  reconnectNow(markTokenStale = false): void {
    if (this.disposed) return;
    this.fatal = false;
    this.tokenRejected = markTokenStale;
    this.clearTimers();
    this.closeCurrentSocket();
    void this.openConnection();
  }

  private readonly handleWake = (): void => {
    if (this.disposed || this.fatal) return;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    this.clearTimers();
    void this.openConnection();
  };

  private readonly handleVisibilityWake = (): void => {
    if (document.visibilityState === "visible") {
      this.handleWake();
    }
  };

  private clearTimers(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.handshakeTimer !== null) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = null;
    }
  }

  private closeCurrentSocket(): void {
    if (!this.ws) return;
    const old = this.ws;
    this.ws = null;
    this.welcomed = false;
    old.onopen = null;
    old.onmessage = null;
    old.onclose = null;
    old.onerror = null;
    try {
      old.close(1000, "reconnect");
    } catch {
      // ignore
    }
  }

  private async openConnection(): Promise<void> {
    if (this.disposed) return;
    const gen = ++this.connectGen;
    this.attempt += 1;
    this.handlers.onStatusChange(this.attempt === 1 ? "connecting" : "offline");

    let rawUri: string;
    try {
      rawUri = await this.getUri({
        tokenRejected: this.tokenRejected,
        attempt: this.attempt,
      });
    } catch {
      if (gen === this.connectGen && !this.disposed) {
        this.scheduleReconnect();
      }
      return;
    }

    if (gen !== this.connectGen || this.disposed) return;
    let url: string;
    let token: string | null;
    let generation: number | null;
    let ws: WebSocket;
    try {
      ({ url, token, generation } = extractWsRequest(rawUri));
      const protocols = token ? [token, WHITEBOARD_WS_SUBPROTOCOL] : [WHITEBOARD_WS_SUBPROTOCOL];
      ws = new WebSocket(url, protocols);
    } catch {
      if (gen === this.connectGen && !this.disposed) {
        this.scheduleReconnect();
      }
      return;
    }
    const generationChanged =
      generation !== null && this.lastGeneration !== null && generation !== this.lastGeneration;
    this.ws = ws;
    this.welcomed = false;

    this.handshakeTimer = setTimeout(() => {
      if (gen === this.connectGen && !this.welcomed) {
        this.closeCurrentSocket();
        this.scheduleReconnect();
      }
    }, HANDSHAKE_TIMEOUT_MS);

    ws.onopen = () => {
      if (gen !== this.connectGen || this.disposed) return;
      const lastSeq = !generationChanged && this.hasHydratedOnce
        ? this.handlers.getLastSeq()
        : undefined;
      const hello: ClientWireMessage = {
        type: "hello",
        ...(lastSeq !== undefined && lastSeq > 0 ? { lastSeq } : {}),
        ...(this.lastDocumentEpoch !== null ? { documentEpoch: this.lastDocumentEpoch } : {}),
      };
      ws.send(JSON.stringify(hello));
    };

    ws.onmessage = (event) => {
      if (gen !== this.connectGen || this.disposed) return;
      let msg: ServerWireMessage;
      try {
        msg = JSON.parse(String(event.data)) as ServerWireMessage;
      } catch {
        return;
      }

      if (msg.type === "welcome") {
        const wasAlreadyWelcomed = this.welcomed;
        const epochChanged =
          msg.documentEpoch !== undefined
          && this.lastDocumentEpoch !== null
          && msg.documentEpoch !== this.lastDocumentEpoch;
        const isReset = Boolean(msg.reset || wasAlreadyWelcomed || epochChanged);
        this.welcomed = true;
        this.hasHydratedOnce = true;
        this.attempt = 0;
        this.tokenRejected = false;
        if (generation !== null) this.lastGeneration = generation;
        if (msg.documentEpoch !== undefined) this.lastDocumentEpoch = msg.documentEpoch;
        this.clearTimers();
        this.handlers.onWelcome({
          seq: msg.seq,
          documentEpoch: msg.documentEpoch,
          reset: isReset,
          document: msg.document,
          ops: msg.ops,
          capabilities: msg.capabilities,
          roomState: msg.roomState,
        });
        this.handlers.onStatusChange("online");
        return;
      }

      switch (msg.type) {
        case "op":
          this.handlers.onOp(msg.seq, msg.actorId, msg.op, msg.clientOpId);
          return;
        case "nack":
          this.handlers.onNack(msg.clientOpId, msg.reason, msg.message);
          return;
        case "ephemeral":
          this.handlers.onEphemeral({
            sessionId: msg.sessionId,
            userId: msg.userId,
            userName: msg.userName,
            ...(msg.principalKey ? { principalKey: msg.principalKey } : {}),
            event: msg.event,
          });
          return;
        case "peer.left":
          this.handlers.onPeerLeft?.(msg.sessionId);
          return;
        case "permissions":
          this.handlers.onPermissions(msg.capabilities);
          return;
        case "room.state":
          this.handlers.onRoomState(msg.state);
          return;
        case "reconnect":
          this.tokenRejected = true;
          this.closeCurrentSocket();
          this.scheduleReconnect(100);
          return;
        case "pong":
          return;
      }
    };

    ws.onclose = (ev) => {
      if (gen !== this.connectGen || this.disposed) return;
      this.ws = null;
      this.welcomed = false;
      this.clearTimers();

      if (ev.code === WHITEBOARD_CLOSE_CODES.ERROR && TERMINAL_CLOSE_REASONS.has(ev.reason)) {
        this.fatal = true;
        // Keep wake listeners attached (`handleWake` already no-ops while `fatal` is true)
        // so a later `reconnectNow()` automatically restores online/visibility recovery.
        this.handlers.onStatusChange("fatal", ev.reason);
        return;
      }
      if (
        ev.code === WHITEBOARD_CLOSE_CODES.ERROR
        && (ev.reason === WHITEBOARD_CLOSE_REASONS.NOT_AUTHENTICATED || ev.reason === WHITEBOARD_CLOSE_REASONS.DRAINING)
      ) {
        this.tokenRejected = true;
      }
      this.handlers.onStatusChange("offline");
      this.scheduleReconnect();
    };

    ws.onerror = () => {
      // `onclose` follows and schedules reconnect cleanly
    };
  }

  private scheduleReconnect(explicitDelayMs?: number): void {
    if (this.disposed) return;
    this.clearTimers();
    const ceiling = Math.min(MAX_BACKOFF_MS, INITIAL_BACKOFF_MS * Math.pow(1.5, Math.min(this.attempt, 10)));
    const delay = explicitDelayMs ?? Math.round(Math.random() * ceiling);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.openConnection();
    }, delay);
  }
}
