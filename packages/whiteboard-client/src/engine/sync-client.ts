import { WHITEBOARD_CONFIG } from "@orbmeet/whiteboard-core/config";
import type { BoardDocument } from "@orbmeet/whiteboard-core/document";
import type { BoardOp, OpRejectReason } from "@orbmeet/whiteboard-core/ops";
import { WHITEBOARD_WS_SUBPROTOCOL } from "@orbmeet/whiteboard-core/protocol";
import type { WhiteboardCapabilities } from "@orbmeet/whiteboard-core/whiteboard-jwt";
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
import type { PendingOp } from "./store.ts";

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
  /** Optional barrier resolved before processing `welcome` (e.g. awaiting initial IDB offline journal load). */
  beforeWelcome?: () => Promise<void> | void;
  onWelcome: (welcome: {
    seq: number;
    documentEpoch?: number;
    reset?: boolean;
    document?: BoardDocument;
    committedClientOpIds?: string[];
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
  /** Current FIFO pending ops for automatic rate-limit NACK backoff retries. */
  getPendingOps?: () => readonly PendingOp[];
}

const INITIAL_BACKOFF_MS = 400;
const MAX_BACKOFF_MS = 5_000;
const HANDSHAKE_TIMEOUT_MS = 15_000;
const SEND_WINDOW_MS = 1_050;
const RATE_LIMIT_BASE_DELAY_MS = 500;
const MAX_RATE_LIMIT_RETRIES = 4;
// Stay safely below server ingress caps (8 MiB/s, 120 ops/s) so multi-frame
// bursts like Undo Clear Page never trigger rate-limit NACKs.
const MAX_BURST_BYTES_PER_WINDOW = Math.floor(WHITEBOARD_CONFIG.CLIENT_INGRESS_BYTES_PER_SECOND * 0.75);
const MAX_BURST_OPS_PER_WINDOW = Math.floor(WHITEBOARD_CONFIG.CLIENT_INGRESS_OPS_PER_SECOND * 0.75);
const UTF8_ENCODER = new TextEncoder();

function extractWsRequest(uri: string): { url: string; token: string | null } {
  const parsed = new URL(uri);
  const hashParams = new URLSearchParams(parsed.hash.replace(/^#/, ""));
  const token = hashParams.get("token") ?? parsed.searchParams.get("token");
  parsed.hash = "";
  parsed.searchParams.delete("token");
  return { url: parsed.toString(), token };
}

/**
 * Clean, self-contained two-lane WebSocket sync client:
 * - Authenticates via `Sec-WebSocket-Protocol: [<jwt>, "orbmeet-wb-v2"]`
 * - Supports fast delta catch-up (`hello { lastSeq, documentEpoch }`) on brief disconnects
 * - Applies in-place `permissions` updates without dropping the socket
 * - Retries transient `rate_limited` NACKs with jittered exponential backoff in FIFO order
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
  private lastDocumentEpoch: number | null = null;
  private hasHydratedOnce = false;
  private forceFullHydration = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private handshakeTimer: ReturnType<typeof setTimeout> | null = null;
  private paceTimer: ReturnType<typeof setTimeout> | null = null;
  private rateLimitTimer: ReturnType<typeof setTimeout> | null = null;
  private rateLimitPaused = false;
  private rateLimitRetries = 0;
  private holdingMessages = false;
  private readonly heldMessages: ServerWireMessage[] = [];
  private readonly sendQueue: Array<{ payload: string; bytes: number }> = [];
  private readonly sentHistory: Array<{ at: number; bytes: number }> = [];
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

  /** Force a reconnect that bypasses delta catch-up and requests a full snapshot. */
  requestFullRehydration(): void {
    if (this.disposed) return;
    this.forceFullHydration = true;
    this.fatal = false;
    this.attempt = 0;
    this.closeCurrentSocket();
    this.handlers.onStatusChange("offline");
    this.scheduleReconnect(50);
  }

  /**
   * Send a durable op if the socket is open & welcomed. When disconnected,
   * `BoardStore.pending` remains the single source of truth and resends on welcome.
   * Large multi-frame bursts are paced within the server's ingress budget so
   * chunks are never rate-limited.
   */
  sendOp(clientOpId: string, op: BoardOp, collaborativeGuard?: { expectedOp: BoardOp }): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.welcomed) return;
    // While paused for rate-limit backoff, let `BoardStore.pending` remain the
    // single FIFO queue so new ops cannot jump ahead of backed-off ops.
    if (this.rateLimitPaused) return;
    const msg: ClientWireMessage = {
      type: "op",
      clientOpId,
      ...(this.lastDocumentEpoch !== null ? { documentEpoch: this.lastDocumentEpoch } : {}),
      op,
      ...(collaborativeGuard ? { collaborativeGuard } : {}),
    };
    const payload = JSON.stringify(msg);
    const bytes = UTF8_ENCODER.encode(payload).byteLength;
    this.sendQueue.push({ payload, bytes });
    this.flushSendQueue();
  }

  private pruneSentHistory(now: number): { count: number; bytes: number } {
    const cutoff = now - SEND_WINDOW_MS;
    while (this.sentHistory.length > 0 && this.sentHistory[0].at <= cutoff) {
      this.sentHistory.shift();
    }
    let bytes = 0;
    for (const item of this.sentHistory) bytes += item.bytes;
    return { count: this.sentHistory.length, bytes };
  }

  private flushSendQueue(): void {
    if (this.paceTimer !== null) {
      clearTimeout(this.paceTimer);
      this.paceTimer = null;
    }
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.welcomed) {
      this.sendQueue.length = 0;
      return;
    }
    if (this.rateLimitPaused) return;
    while (this.sendQueue.length > 0) {
      const next = this.sendQueue[0];
      if (next.bytes === 0) {
        // Ordered trailing ephemeral frame (e.g. `erase.preview { active: false }`):
        // wait until preceding durable ops have flushed, without consuming op burst budget.
        this.sendQueue.shift();
        if (this.ws.bufferedAmount <= 256 * 1024) {
          this.ws.send(next.payload);
        }
        continue;
      }
      const now = Date.now();
      const usage = this.pruneSentHistory(now);
      const fitsCount = usage.count + 1 <= MAX_BURST_OPS_PER_WINDOW;
      const fitsBytes = usage.bytes === 0 || usage.bytes + next.bytes <= MAX_BURST_BYTES_PER_WINDOW;
      if (!fitsCount || !fitsBytes) {
        const waitMs = Math.max(10, (this.sentHistory[0]?.at ?? now) + SEND_WINDOW_MS - now);
        this.paceTimer = setTimeout(() => {
          this.paceTimer = null;
          this.flushSendQueue();
        }, waitMs);
        return;
      }
      this.sendQueue.shift();
      this.sentHistory.push({ at: now, bytes: next.bytes });
      this.ws.send(next.payload);
    }
  }

  sendEphemeral(event: EphemeralEvent): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.welcomed) return;
    // Drop ephemeral frames if socket is backed up so durable ops always win
    if (this.ws.bufferedAmount > 256 * 1024) return;
    const msg: ClientWireMessage = { type: "ephemeral", event };
    const payload = JSON.stringify(msg);
    // Keep erase/transform preview teardowns ordered behind queued durable ops so
    // erased/transformed elements don't flash back before their commit op sends.
    if (
      this.sendQueue.length > 0
      && (event.kind === "erase.preview" || event.kind === "transform.preview")
      && !event.active
    ) {
      this.sendQueue.push({ payload, bytes: 0 });
      return;
    }
    this.ws.send(payload);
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
    if (this.paceTimer !== null) {
      clearTimeout(this.paceTimer);
      this.paceTimer = null;
    }
    if (this.rateLimitTimer !== null) {
      clearTimeout(this.rateLimitTimer);
      this.rateLimitTimer = null;
    }
  }

  private resetRateLimitBackoff(): void {
    if (this.rateLimitTimer !== null) {
      clearTimeout(this.rateLimitTimer);
      this.rateLimitTimer = null;
    }
    this.rateLimitPaused = false;
    this.rateLimitRetries = 0;
  }

  private closeCurrentSocket(): void {
    this.sendQueue.length = 0;
    this.holdingMessages = false;
    this.heldMessages.length = 0;
    this.resetRateLimitBackoff();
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
    this.handlers.onStatusChange(!this.hasHydratedOnce && this.attempt === 1 ? "connecting" : "offline");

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
    let ws: WebSocket;
    try {
      ({ url, token } = extractWsRequest(rawUri));
      const protocols = token ? [token, WHITEBOARD_WS_SUBPROTOCOL] : [WHITEBOARD_WS_SUBPROTOCOL];
      ws = new WebSocket(url, protocols);
    } catch {
      if (gen === this.connectGen && !this.disposed) {
        this.scheduleReconnect();
      }
      return;
    }
    this.ws = ws;
    this.welcomed = false;
    this.holdingMessages = false;
    this.heldMessages.length = 0;

    this.handshakeTimer = setTimeout(() => {
      if (gen === this.connectGen && !this.welcomed) {
        this.closeCurrentSocket();
        this.scheduleReconnect();
      }
    }, HANDSHAKE_TIMEOUT_MS);

    ws.onopen = () => {
      if (gen !== this.connectGen || this.disposed) return;
      const shouldRequestDelta = this.hasHydratedOnce && !this.forceFullHydration;
      const lastSeq = shouldRequestDelta
        ? this.handlers.getLastSeq()
        : undefined;
      const hello: ClientWireMessage = {
        type: "hello",
        ...(lastSeq !== undefined && lastSeq > 0 ? { lastSeq } : {}),
        ...(shouldRequestDelta && this.lastDocumentEpoch !== null ? { documentEpoch: this.lastDocumentEpoch } : {}),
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

      if (this.holdingMessages) {
        this.heldMessages.push(msg);
        return;
      }

      this.dispatchWireMessage(ws, gen, msg);
    };

    ws.onclose = (ev) => {
      if (gen !== this.connectGen || this.disposed) return;
      this.ws = null;
      this.welcomed = false;
      this.holdingMessages = false;
      this.heldMessages.length = 0;
      this.sendQueue.length = 0;
      this.resetRateLimitBackoff();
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

  private dispatchWireMessage(ws: WebSocket, gen: number, msg: ServerWireMessage): void {
    if (gen !== this.connectGen || this.disposed || this.ws !== ws) return;

    if (msg.type === "welcome") {
      if (this.handshakeTimer !== null) {
        clearTimeout(this.handshakeTimer);
        this.handshakeTimer = null;
      }
      const barrier = this.handlers.beforeWelcome?.();
      if (barrier) {
        this.holdingMessages = true;
        void barrier.then(
          () => {
            if (gen !== this.connectGen || this.disposed || this.ws !== ws) return;
            this.holdingMessages = false;
            this.processWelcome(ws, gen, msg);
            this.drainHeldMessages(ws, gen);
          },
          () => {
            if (gen !== this.connectGen || this.disposed || this.ws !== ws) return;
            this.holdingMessages = false;
            this.processWelcome(ws, gen, msg);
            this.drainHeldMessages(ws, gen);
          },
        );
        return;
      }
      this.processWelcome(ws, gen, msg);
      return;
    }

    switch (msg.type) {
      case "op":
        if (msg.clientOpId) {
          this.rateLimitRetries = 0;
        }
        this.handlers.onOp(msg.seq, msg.actorId, msg.op, msg.clientOpId);
        return;
      case "nack":
        if (msg.reason === "rate_limited" && this.handlers.getPendingOps) {
          this.handleRateLimitedNack(ws, gen, msg.clientOpId, msg.message);
          return;
        }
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
        this.handlers.onStatusChange("offline");
        this.scheduleReconnect(50 + Math.round(Math.random() * 450));
        return;
      case "pong":
        return;
    }
  }

  private drainHeldMessages(ws: WebSocket, gen: number): void {
    while (this.heldMessages.length > 0 && !this.holdingMessages) {
      if (gen !== this.connectGen || this.disposed || this.ws !== ws) {
        this.heldMessages.length = 0;
        return;
      }
      const next = this.heldMessages.shift()!;
      this.dispatchWireMessage(ws, gen, next);
    }
  }

  private processWelcome(
    ws: WebSocket,
    gen: number,
    msg: Extract<ServerWireMessage, { type: "welcome" }>,
  ): void {
    const wasAlreadyWelcomed = this.welcomed;
    const epochChanged =
      msg.documentEpoch !== undefined
      && this.lastDocumentEpoch !== null
      && msg.documentEpoch !== this.lastDocumentEpoch;
    const isReset = Boolean(msg.reset || wasAlreadyWelcomed || epochChanged);
    // Always flush stale queued frames on any welcome (including in-place restore reset).
    this.sendQueue.length = 0;
    this.resetRateLimitBackoff();
    if (msg.document !== undefined) {
      this.forceFullHydration = false;
    }
    this.welcomed = true;
    this.hasHydratedOnce = true;
    this.attempt = 0;
    this.tokenRejected = false;
    if (msg.documentEpoch !== undefined) this.lastDocumentEpoch = msg.documentEpoch;
    this.clearTimers();
    this.handlers.onWelcome({
      seq: msg.seq,
      documentEpoch: msg.documentEpoch,
      reset: isReset,
      document: msg.document,
      committedClientOpIds: msg.committedClientOpIds,
      ops: msg.ops,
      capabilities: msg.capabilities,
      roomState: msg.roomState,
    });
    // `onWelcome` may reject an inconsistent delta and trigger
    // `requestFullRehydration()`, closing this socket and emitting "offline".
    // Only advertise "online" if this exact socket is still active.
    if (gen === this.connectGen && this.ws === ws && !this.disposed && !this.forceFullHydration) {
      this.handlers.onStatusChange("online");
    }
  }

  private handleRateLimitedNack(ws: WebSocket, gen: number, clientOpId: string, message: string): void {
    // Already paused in a backoff window for this burst: swallow subsequent rate-limit
    // NACKs from the same burst without burning extra retry attempts.
    if (this.rateLimitPaused) {
      this.sendQueue.length = 0;
      return;
    }
    if (this.rateLimitRetries >= MAX_RATE_LIMIT_RETRIES) {
      this.resetRateLimitBackoff();
      this.handlers.onNack(clientOpId, "rate_limited", message);
      return;
    }
    this.rateLimitRetries += 1;
    this.rateLimitPaused = true;
    this.sendQueue.length = 0;
    if (this.paceTimer !== null) {
      clearTimeout(this.paceTimer);
      this.paceTimer = null;
    }
    const baseDelay = RATE_LIMIT_BASE_DELAY_MS * 2 ** (this.rateLimitRetries - 1);
    const jitteredDelay = Math.round(baseDelay * (0.75 + Math.random() * 0.5));
    this.rateLimitTimer = setTimeout(() => {
      this.rateLimitTimer = null;
      if (gen !== this.connectGen || this.disposed || this.ws !== ws || !this.welcomed) return;
      this.rateLimitPaused = false;
      this.sendQueue.length = 0;
      const pending = this.handlers.getPendingOps?.() ?? [];
      for (const item of pending) {
        this.sendOp(item.clientOpId, item.op, item.collaborativeGuard);
      }
    }, jitteredDelay);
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
