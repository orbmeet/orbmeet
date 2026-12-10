import { randomUUID } from "node:crypto";
import { WHITEBOARD_CONFIG } from "@orbmeet/whiteboard-core/config";
import type { BoardDocument, PageId } from "@orbmeet/whiteboard-core/document";
import {
  applyBoardOp,
  estimateJsonBytes,
  type BoardOp,
  type OpActor,
} from "@orbmeet/whiteboard-core/ops";
import {
  authorityClaimKey,
  type AuthorityClaim,
} from "@orbmeet/whiteboard-core/sync-commands";
import {
  whiteboardGrantPrincipalKey,
} from "@orbmeet/whiteboard-core/whiteboard-grant-principal";
import type {
  WhiteboardCapabilities,
  WhiteboardJWTClaims,
} from "@orbmeet/whiteboard-core/whiteboard-jwt";
import type { WhiteboardRoomId } from "@orbmeet/whiteboard-core/whiteboard-room-id";
import {
  parseClientWireMessage,
  WHITEBOARD_CLOSE_CODES,
  WHITEBOARD_CLOSE_REASONS,
  type ConnectedParticipant,
  type EphemeralEvent,
  type ServerWireMessage,
  type WhiteboardRoomState,
} from "@orbmeet/whiteboard-core/wire";
import type { AuthorityValidator } from "../http/authority-client.ts";
import { logWarn } from "../lib/log.ts";
import { RateLimiter } from "../lib/rate-limiter.ts";
import type { RoomStore } from "../persistence/room-store.ts";

export interface RoomSocket {
  readonly readyState: number;
  readonly bufferedAmount: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  terminate(): void;
}

export interface RoomSession {
  readonly sessionId: string;
  readonly socket: RoomSocket;
  readonly userId: string;
  readonly userName: string;
  readonly role: string;
  readonly connectionId: string;
  readonly principalKey: string;
  readonly service?: string;
  readonly documentId?: string;
  capabilities: WhiteboardCapabilities;
  welcomed: boolean;
  writesSuspended: boolean;
}

const WS_OPEN = 1;
const MAX_CONNECTIONS_PER_ROOM = 500;
const MAX_CONNECTIONS_PER_USER = 3;
const MAX_SOCKET_BUFFERED_BYTES = 16 * 1024 * 1024;
const IDLE_CLOSE_DELAY_MS = 15 * 60_000;
const AUTHORITY_STALE_ALLOW_MS = 30_000;

export function authorityClaimForToken(claims: WhiteboardJWTClaims): AuthorityClaim {
  return {
    sub: claims.sub,
    role: claims.role,
    connectionId: claims.connectionId,
    grantPrincipalKey: whiteboardGrantPrincipalKey(claims.grantPrincipal),
    capabilities: { ...claims.capabilities },
    ...(claims.service ? { service: claims.service } : {}),
    ...(claims.documentId ? { documentId: claims.documentId } : {}),
  };
}

function authorityClaimForSession(session: RoomSession): AuthorityClaim {
  return {
    sub: session.userId,
    role: session.role,
    connectionId: session.connectionId,
    grantPrincipalKey: session.principalKey,
    capabilities: { ...session.capabilities },
    ...(session.service ? { service: session.service } : {}),
    ...(session.documentId ? { documentId: session.documentId } : {}),
  };
}

/**
 * One live whiteboard room: owns the authoritative in-memory `BoardDocument`,
 * ordered `seq`, connected WebSocket sessions, two-lane message routing
 * (ephemeral ink/presence vs. durable SQLite ops), and in-place RBAC updates.
 */
export class Room {
  readonly roomId: WhiteboardRoomId;
  readonly store: RoomStore;
  private readonly authority: AuthorityValidator;
  private readonly onIdleClose: (roomId: WhiteboardRoomId) => void;

  private _document: BoardDocument;
  private _seq: number;
  private _bytes: number;
  private _generation: number;
  private _whiteboardId: string | null;
  private _navControllerUserId: string | null;
  private _dirtyForR2 = false;
  private _drained = false;
  private _closed = false;

  private readonly sessions = new Map<string, RoomSession>();
  private readonly opLimiter = new RateLimiter(
    WHITEBOARD_CONFIG.CLIENT_INGRESS_OPS_PER_SECOND,
    1_000,
    { maxBytesPerSecond: WHITEBOARD_CONFIG.CLIENT_INGRESS_BYTES_PER_SECOND, maxKeys: 2_000 },
  );
  private readonly ephemeralLimiter = new RateLimiter(
    WHITEBOARD_CONFIG.CLIENT_INGRESS_EPHEMERAL_PER_SECOND,
    1_000,
    { maxKeys: 2_000 },
  );

  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private activeOperations = 0;
  private lastAuthoritySuccessAt = Date.now();
  private lastRoomSizeExceeded = false;

  constructor(
    roomId: WhiteboardRoomId,
    store: RoomStore,
    authority: AuthorityValidator,
    onIdleClose: (roomId: WhiteboardRoomId) => void,
  ) {
    this.roomId = roomId;
    this.store = store;
    this.authority = authority;
    this.onIdleClose = onIdleClose;

    const meta = store.readMeta();
    const state = store.loadState();
    this._document = state.document;
    this._seq = state.seq;
    this._bytes = state.bytes;
    this._generation = meta.generation;
    this._whiteboardId = meta.whiteboardId;
    this._navControllerUserId = meta.navControllerUserId;
    this._dirtyForR2 = state.seq > meta.lastFlushedSeq;
    this.lastRoomSizeExceeded = this._bytes >= WHITEBOARD_CONFIG.MAX_ROOM_WRITE_BYTES;
  }

  get document(): BoardDocument { return this._document; }
  get seq(): number { return this._seq; }
  get bytes(): number { return this._bytes; }
  get generation(): number { return this._generation; }
  get whiteboardId(): string | null { return this._whiteboardId; }
  get navControllerUserId(): string | null { return this._navControllerUserId; }
  get dirtyForR2(): boolean { return this._dirtyForR2; }
  get isDrained(): boolean { return this._drained; }
  get isClosed(): boolean { return this._closed; }
  get sessionCount(): number { return this.sessions.size; }

  isIdle(): boolean {
    return this.sessions.size === 0 && this.activeOperations === 0;
  }

  markFlushed(): void {
    this._dirtyForR2 = false;
  }

  beginOperation(): void {
    this.activeOperations += 1;
    this.clearIdleTimer();
  }

  endOperation(): void {
    this.activeOperations = Math.max(0, this.activeOperations - 1);
    this.scheduleIdleIfEmpty();
  }

  ensureWhiteboardId(whiteboardId: string): boolean {
    if (this._whiteboardId && this._whiteboardId !== whiteboardId) {
      return false;
    }
    if (!this._whiteboardId) {
      this._whiteboardId = whiteboardId;
      this.store.setWhiteboardId(whiteboardId);
    }
    return true;
  }

  setGeneration(generation: number): void {
    this._generation = generation;
    this.store.setGeneration(generation);
  }

  setNavController(userId: string | null): void {
    if (this._navControllerUserId === userId) return;
    this._navControllerUserId = userId;
    this.store.setNavController(userId);
    this.broadcastRoomState();
  }

  /** Replace the entire document (used by seed/restore), pushing a full reload to live peers. */
  replaceDocument(nextDoc: BoardDocument): number {
    this._seq += 1;
    this._bytes = this.store.replaceDocument(this._seq, nextDoc);
    this._document = nextDoc;
    this._dirtyForR2 = true;
    this.lastRoomSizeExceeded = this._bytes >= WHITEBOARD_CONFIG.MAX_ROOM_WRITE_BYTES;
    for (const session of this.sessions.values()) {
      this.sendMessage(session, {
        type: "welcome",
        seq: this._seq,
        document: this._document,
        capabilities: session.capabilities,
        roomState: this.buildRoomState(session),
      });
    }
    return this._seq;
  }

  /** Apply an authoritative server-originated op (e.g. pageAdd, insertPdfPages, Orb AI). */
  applyServerOp(
    op: BoardOp,
    actor: OpActor,
  ): { ok: true; seq: number; changedPageIds: PageId[] } | { ok: false; reason: string; message: string } {
    if (this._drained || this._closed) {
      return { ok: false, reason: "conflict", message: "Room is draining" };
    }
    const result = applyBoardOp(this._document, op, actor);
    if (!result.ok) {
      return { ok: false, reason: result.reason, message: result.message };
    }
    const nextBytes = estimateJsonBytes(result.doc);
    if (nextBytes > WHITEBOARD_CONFIG.MAX_ROOM_WRITE_BYTES) {
      return { ok: false, reason: "too_large", message: "Board exceeds maximum size limit" };
    }
    this._seq += 1;
    this._bytes = this.store.commitOp(this._seq, actor.userId, op, result.doc);
    this._document = result.doc;
    this._dirtyForR2 = true;

    const msg: ServerWireMessage = {
      type: "op",
      seq: this._seq,
      actorId: actor.userId,
      op,
    };
    const encoded = JSON.stringify(msg);
    for (const session of this.sessions.values()) {
      if (session.welcomed) this.sendRaw(session, encoded);
    }
    this.checkRoomSizeTransition();
    return { ok: true, seq: this._seq, changedPageIds: result.changedPageIds };
  }

  /** Attach an authenticated WebSocket session. */
  connect(socket: RoomSocket, claims: WhiteboardJWTClaims): RoomSession | null {
    if (this._drained || this._closed) {
      socket.close(WHITEBOARD_CLOSE_CODES.ERROR, WHITEBOARD_CLOSE_REASONS.DRAINING);
      return null;
    }
    if (claims.documentId && !this.ensureWhiteboardId(claims.documentId)) {
      socket.close(WHITEBOARD_CLOSE_CODES.ERROR, WHITEBOARD_CLOSE_REASONS.FORBIDDEN);
      return null;
    }

    // Evict dead sockets & supersede duplicate (userId, connectionId)
    let userConnections = 0;
    for (const existing of Array.from(this.sessions.values())) {
      if (existing.socket.readyState !== WS_OPEN) {
        this.sessions.delete(existing.sessionId);
        continue;
      }
      if (existing.userId === claims.sub) {
        if (existing.connectionId === claims.connectionId) {
          this.sessions.delete(existing.sessionId);
          existing.socket.close(WHITEBOARD_CLOSE_CODES.ERROR, WHITEBOARD_CLOSE_REASONS.SUPERSEDED);
        } else {
          userConnections += 1;
        }
      }
    }

    if (this.sessions.size >= MAX_CONNECTIONS_PER_ROOM || userConnections >= MAX_CONNECTIONS_PER_USER) {
      socket.close(WHITEBOARD_CLOSE_CODES.ERROR, WHITEBOARD_CLOSE_REASONS.ROOM_FULL);
      return null;
    }

    const session: RoomSession = {
      sessionId: randomUUID(),
      socket,
      userId: claims.sub,
      userName: claims.name,
      role: claims.role,
      connectionId: claims.connectionId,
      principalKey: whiteboardGrantPrincipalKey(claims.grantPrincipal),
      service: claims.service,
      documentId: claims.documentId,
      capabilities: { ...claims.capabilities },
      welcomed: false,
      writesSuspended: false,
    };

    this.sessions.set(session.sessionId, session);
    this.clearIdleTimer();
    return session;
  }

  disconnect(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    this.sessions.delete(sessionId);

    // If the navigation controller left with no remaining sockets, release control
    if (this._navControllerUserId === session.userId) {
      const stillPresent = [...this.sessions.values()].some((s) => s.userId === session.userId);
      if (!stillPresent) {
        this._navControllerUserId = null;
        this.store.setNavController(null);
      }
    }

    this.broadcastRoomState();
    this.scheduleIdleIfEmpty();
  }

  /** Route an incoming text frame from a connected client. */
  handleMessage(sessionId: string, raw: string): void {
    const session = this.sessions.get(sessionId);
    if (!session || this._closed) return;

    const parsed = parseClientWireMessage(raw);
    if (!parsed.ok) {
      logWarn(`[room ${this.roomId}] invalid frame from ${session.userId}: ${parsed.message}`);
      return;
    }
    const msg = parsed.message;

    switch (msg.type) {
      case "ping": {
        this.sendMessage(session, { type: "pong", t: msg.t });
        return;
      }

      case "hello": {
        if (session.welcomed) return;
        session.welcomed = true;
        const delta = msg.lastSeq !== undefined
          ? this.store.readOpsAfter(msg.lastSeq, this._seq)
          : null;
        const welcome: ServerWireMessage = delta !== null
          ? {
            type: "welcome",
            seq: this._seq,
            ops: delta,
            capabilities: session.capabilities,
            roomState: this.buildRoomState(session),
          }
          : {
            type: "welcome",
            seq: this._seq,
            document: this._document,
            capabilities: session.capabilities,
            roomState: this.buildRoomState(session),
          };
        this.sendMessage(session, welcome);
        this.broadcastRoomState();
        return;
      }

      case "ephemeral": {
        if (!session.welcomed) return;
        if (raw.length > WHITEBOARD_CONFIG.MAX_EPHEMERAL_FRAME_BYTES) return;
        if (!this.ephemeralLimiter.check(session.userId, raw.length)) return;
        this.handleEphemeral(session, msg.event);
        return;
      }

      case "op": {
        if (!session.welcomed) return;
        if (!this.opLimiter.check(session.userId, raw.length)) {
          this.sendMessage(session, {
            type: "nack",
            clientOpId: msg.clientOpId,
            reason: "limit_exceeded",
            message: "Too many edits per second",
          });
          return;
        }
        this.handleClientOp(session, msg.clientOpId, msg.op);
        return;
      }
    }
  }

  private handleEphemeral(session: RoomSession, event: EphemeralEvent): void {
    // Only writers may broadcast live stroke previews or laser pointers
    const isStroke = event.kind === "stroke.start" || event.kind === "stroke.points" || event.kind === "stroke.end";
    if (isStroke && (!session.capabilities.canEditWhiteboard || session.writesSuspended || this._drained)) {
      return;
    }
    const out: ServerWireMessage = {
      type: "ephemeral",
      sessionId: session.sessionId,
      userId: session.userId,
      userName: session.userName,
      event,
    };
    const encoded = JSON.stringify(out);
    for (const peer of this.sessions.values()) {
      if (peer.sessionId !== session.sessionId && peer.welcomed) {
        this.sendRaw(peer, encoded);
      }
    }
  }

  private handleClientOp(session: RoomSession, clientOpId: string, op: BoardOp): void {
    if (this._drained) {
      this.sendMessage(session, {
        type: "nack",
        clientOpId,
        reason: "conflict",
        message: "Board is moving to another server",
      });
      return;
    }
    if (!session.capabilities.canEditWhiteboard || session.writesSuspended) {
      this.sendMessage(session, {
        type: "nack",
        clientOpId,
        reason: "forbidden",
        message: "You do not have edit access to this whiteboard",
      });
      return;
    }

    const result = applyBoardOp(this._document, op, {
      userId: session.userId,
      userName: session.userName,
      canManagePages: session.capabilities.canManageWhiteboard,
    });
    if (!result.ok) {
      this.sendMessage(session, {
        type: "nack",
        clientOpId,
        reason: result.reason,
        message: result.message,
      });
      return;
    }

    const nextBytes = estimateJsonBytes(result.doc);
    // Allow shrinking edits even when already over ceiling so users can recover
    if (nextBytes > WHITEBOARD_CONFIG.MAX_ROOM_WRITE_BYTES && nextBytes >= this._bytes) {
      this.sendMessage(session, {
        type: "nack",
        clientOpId,
        reason: "room_too_large",
        message: "Board has reached its maximum size limit",
      });
      return;
    }

    this._seq += 1;
    this._bytes = this.store.commitOp(this._seq, session.userId, op, result.doc);
    this._document = result.doc;
    this._dirtyForR2 = true;

    // Sender receives `clientOpId` to resolve its pending optimistic op; peers do not need it
    const peerEncoded = JSON.stringify({
      type: "op",
      seq: this._seq,
      actorId: session.userId,
      op,
    } satisfies ServerWireMessage);

    this.sendMessage(session, {
      type: "op",
      seq: this._seq,
      actorId: session.userId,
      clientOpId,
      op,
    });
    for (const peer of this.sessions.values()) {
      if (peer.sessionId !== session.sessionId && peer.welcomed) {
        this.sendRaw(peer, peerEncoded);
      }
    }
    this.checkRoomSizeTransition();
  }

  /**
   * Update capabilities for a connected principal IN-PLACE over their live
   * WebSocket — zero forced reconnects, instant edit grant or revocation!
   */
  updatePermissions(principalKey: string, capabilities: WhiteboardCapabilities): number {
    let updated = 0;
    for (const session of this.sessions.values()) {
      if (session.principalKey !== principalKey) continue;
      session.capabilities = { ...capabilities };
      session.writesSuspended = false;
      updated += 1;
      if (session.welcomed) {
        this.sendMessage(session, { type: "permissions", capabilities: session.capabilities });
      }
    }
    if (updated > 0) this.broadcastRoomState();
    return updated;
  }

  suspendPrincipalWrites(principalKey: string): void {
    for (const session of this.sessions.values()) {
      if (session.principalKey === principalKey) {
        session.writesSuspended = true;
      }
    }
  }

  /** Periodic / nudged authority revalidation against the Worker. */
  async revalidateAuthority(): Promise<void> {
    if (this._closed || this.sessions.size === 0) return;

    const groups = new Map<string, { claim: AuthorityClaim; sessions: RoomSession[] }>();
    for (const session of this.sessions.values()) {
      const claim = authorityClaimForSession(session);
      const key = authorityClaimKey(claim);
      const existing = groups.get(key);
      if (existing) existing.sessions.push(session);
      else groups.set(key, { claim, sessions: [session] });
    }

    const entries = [...groups.values()];
    const verdicts = await this.authority.verdicts(
      this.roomId,
      entries.map((e) => e.claim),
      this._generation,
    );

    if (verdicts === "unavailable") {
      if (Date.now() - this.lastAuthoritySuccessAt > AUTHORITY_STALE_ALLOW_MS) {
        for (const session of this.sessions.values()) {
          session.writesSuspended = true;
        }
      }
      return;
    }

    this.lastAuthoritySuccessAt = Date.now();
    for (let i = 0; i < entries.length; i += 1) {
      const verdict = verdicts[i];
      const sessions = entries[i].sessions;
      if (verdict === "active") {
        for (const s of sessions) s.writesSuspended = false;
      } else if (verdict === "refresh") {
        for (const s of sessions) {
          this.sendMessage(s, { type: "reconnect", reason: "authority" });
          s.socket.close(WHITEBOARD_CLOSE_CODES.ERROR, WHITEBOARD_CLOSE_REASONS.NOT_AUTHENTICATED);
          this.sessions.delete(s.sessionId);
        }
      } else {
        for (const s of sessions) {
          s.socket.close(WHITEBOARD_CLOSE_CODES.ERROR, WHITEBOARD_CLOSE_REASONS.FORBIDDEN);
          this.sessions.delete(s.sessionId);
        }
      }
    }
  }

  /** Freeze writes, ask every peer to reconnect to the new generation, and close sockets. */
  drain(): void {
    this._drained = true;
    for (const session of Array.from(this.sessions.values())) {
      this.sendMessage(session, { type: "reconnect", reason: "drain" });
      session.socket.close(WHITEBOARD_CLOSE_CODES.ERROR, WHITEBOARD_CLOSE_REASONS.DRAINING);
      this.sessions.delete(session.sessionId);
    }
  }

  close(closeReason: string = WHITEBOARD_CLOSE_REASONS.DRAINING): void {
    if (this._closed) return;
    this._closed = true;
    this.clearIdleTimer();
    for (const session of Array.from(this.sessions.values())) {
      session.socket.close(WHITEBOARD_CLOSE_CODES.ERROR, closeReason);
      this.sessions.delete(session.sessionId);
    }
    this.store.close();
  }

  getTotalBufferedBytes(): number {
    let total = 0;
    for (const s of this.sessions.values()) {
      total += s.socket.bufferedAmount;
    }
    return total;
  }

  shedSlowestSocket(): boolean {
    let worst: RoomSession | null = null;
    for (const s of this.sessions.values()) {
      if (!worst || s.socket.bufferedAmount > worst.socket.bufferedAmount) {
        worst = s;
      }
    }
    if (!worst || worst.socket.bufferedAmount === 0) return false;
    this.sessions.delete(worst.sessionId);
    worst.socket.terminate();
    return true;
  }

  private buildRoomState(forSession: RoomSession): WhiteboardRoomState {
    const base: WhiteboardRoomState = {
      navigationControllerUserId: this._navControllerUserId,
      roomSizeBytes: this._bytes,
      roomSizeLimitBytes: WHITEBOARD_CONFIG.MAX_ROOM_WRITE_BYTES,
      roomSizeExceeded: this._bytes >= WHITEBOARD_CONFIG.MAX_ROOM_WRITE_BYTES,
    };
    if (forSession.capabilities.canManageWhiteboard) {
      const byPrincipal = new Map<string, ConnectedParticipant>();
      for (const s of this.sessions.values()) {
        if (!s.welcomed) continue;
        byPrincipal.set(s.principalKey, {
          userId: s.userId,
          userName: s.userName,
          principalKey: s.principalKey,
          canEdit: s.capabilities.canEditWhiteboard,
          canManage: s.capabilities.canManageWhiteboard,
        });
      }
      base.connectedUsers = [...byPrincipal.values()];
    }
    return base;
  }

  private broadcastRoomState(): void {
    for (const session of this.sessions.values()) {
      if (!session.welcomed) continue;
      this.sendMessage(session, { type: "room.state", state: this.buildRoomState(session) });
    }
  }

  private checkRoomSizeTransition(): void {
    const exceeded = this._bytes >= WHITEBOARD_CONFIG.MAX_ROOM_WRITE_BYTES;
    if (exceeded !== this.lastRoomSizeExceeded) {
      this.lastRoomSizeExceeded = exceeded;
      this.broadcastRoomState();
    }
  }

  private sendMessage(session: RoomSession, message: ServerWireMessage): void {
    this.sendRaw(session, JSON.stringify(message));
  }

  private sendRaw(session: RoomSession, encoded: string): void {
    if (session.socket.readyState !== WS_OPEN) return;
    if (session.socket.bufferedAmount > MAX_SOCKET_BUFFERED_BYTES) {
      logWarn(`[room ${this.roomId}] terminating slow reader ${session.userId}`);
      this.sessions.delete(session.sessionId);
      session.socket.terminate();
      return;
    }
    try {
      session.socket.send(encoded);
    } catch {
      this.sessions.delete(session.sessionId);
      session.socket.terminate();
    }
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdleIfEmpty(): void {
    if (!this.isIdle() || this._closed) return;
    this.clearIdleTimer();
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.isIdle() && !this._closed) {
        this.onIdleClose(this.roomId);
      }
    }, IDLE_CLOSE_DELAY_MS);
  }
}
