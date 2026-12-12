import { randomUUID } from "node:crypto";
import { WHITEBOARD_CONFIG } from "@orbmeet/whiteboard-core/config";
import type { BoardDocument, PageId } from "@orbmeet/whiteboard-core/document";
import {
  applyBoardOp,
  estimateJsonBytes,
  opContainsNavSet,
  opIsNavOnly,
  type AtomicBoardOp,
  type BoardOp,
  type OpActor,
  type OpRejectReason,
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
import { MAX_LOCAL_OP_HISTORY, type CommandReceipt, type RoomStore } from "../persistence/room-store.ts";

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
  /** Bumped on write suspension or permission change so older revalidations cannot clear a newer suspension. */
  authorityEpoch: number;
}

const WS_OPEN = 1;
const MAX_CONNECTIONS_PER_ROOM = 500;
const MAX_CONNECTIONS_PER_USER = 3;
const MAX_SOCKET_BUFFERED_BYTES = 16 * 1024 * 1024;
const IDLE_CLOSE_DELAY_MS = 15 * 60_000;
const AUTHORITY_STALE_ALLOW_MS = 30_000;


function computeNextBytesIncremental(
  prevDoc: BoardDocument,
  nextDoc: BoardDocument,
  prevBytes: number,
  op: BoardOp,
  elementBytes: Map<string, number>,
): number {
  const atomicOps: readonly AtomicBoardOp[] = op.op === "batch" ? op.ops : [op];
  let delta = 0;
  let needsFullRecalc = false;

  for (const sub of atomicOps) {
    switch (sub.op) {
      case "element.upsert":
      case "element.patch":
      case "table.resize":
      case "table.cell": {
        const id = sub.op === "element.upsert" ? sub.element.id : sub.elementId;
        const oldSize = elementBytes.get(id) ?? 0;
        const newEl = Object.hasOwn(nextDoc.elements, id) ? nextDoc.elements[id] : undefined;
        const newSize = newEl ? estimateJsonBytes(newEl) + id.length + 4 : 0;
        if (newSize > 0) elementBytes.set(id, newSize);
        else elementBytes.delete(id);
        delta += newSize - oldSize;
        break;
      }
      case "element.delete": {
        for (const id of sub.elementIds) {
          const oldSize = elementBytes.get(id);
          if (oldSize !== undefined) {
            elementBytes.delete(id);
            delta -= oldSize;
          }
        }
        break;
      }
      case "page.clear":
      case "page.delete": {
        for (const [id, el] of Object.entries(prevDoc.elements)) {
          if (el.pageId === sub.pageId && !Object.hasOwn(nextDoc.elements, id)) {
            const oldSize = elementBytes.get(id);
            if (oldSize !== undefined) {
              elementBytes.delete(id);
              delta -= oldSize;
            }
          }
        }
        if (sub.op === "page.delete") needsFullRecalc = true;
        break;
      }
      case "asset.upsert":
      case "page.insert":
      case "page.update":
      case "nav.set": {
        // Non-hot-path structural ops recalculate exact document bytes once per op/batch,
        // preventing repeated sub-ops in a batch from drifting incremental byte accounting.
        needsFullRecalc = true;
        break;
      }
      case "page.reorder":
        break;
    }
  }

  if (needsFullRecalc) {
    return estimateJsonBytes(nextDoc);
  }
  return Math.max(64, prevBytes + delta);
}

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
  private readonly onAfterSend: (() => void) | undefined;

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
  private readonly elementBytes = new Map<string, number>();
  private readonly seenClientOps = new Map<string, number>();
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
    onAfterSend?: () => void,
  ) {
    this.roomId = roomId;
    this.store = store;
    this.authority = authority;
    this.onIdleClose = onIdleClose;
    this.onAfterSend = onAfterSend;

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
    this.rebuildElementByteIndex(this._document);
    for (const entry of store.readReceipts(state.seq)) {
      this.recordSeenClientOp(entry.actorId, entry.clientOpId, entry.seq);
    }
    // Every opened room enters the idle-eviction lifecycle immediately (e.g. seed sources or failed WS upgrades).
    this.scheduleIdleIfEmpty();
  }

  private recordSeenClientOp(actorId: string, clientOpId: string, seq: number): void {
    const key = `${actorId}\0${clientOpId}`;
    this.seenClientOps.set(key, seq);
    if (this.seenClientOps.size > MAX_LOCAL_OP_HISTORY) {
      const oldest = this.seenClientOps.keys().next().value;
      if (oldest !== undefined) this.seenClientOps.delete(oldest);
    }
  }

  private rebuildElementByteIndex(doc: BoardDocument): void {
    this.elementBytes.clear();
    for (const [id, el] of Object.entries(doc.elements)) {
      this.elementBytes.set(id, estimateJsonBytes(el) + id.length + 4);
    }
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

  /** Clear dirty flag only when R2 has caught up to the latest committed `seq`. */
  markFlushed(flushedSeq: number): void {
    if (flushedSeq >= this._seq) {
      this._dirtyForR2 = false;
    }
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
  replaceIfCurrent(expectedSeq: number, nextDoc: BoardDocument, command: CommandReceipt): boolean {
    if (this._seq !== expectedSeq || this._drained || this._closed) return false;
    const seq = expectedSeq + 1;
    this._bytes = this.store.replaceDocument(seq, nextDoc, { command });
    this._seq = seq;
    this._document = nextDoc;
    this.rebuildElementByteIndex(nextDoc);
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
    return true;
  }

  applyServerOp(op: BoardOp, actor: OpActor, command?: CommandReceipt) {
    return this.commit(op, actor, { command });
  }

  /** All durable edits take the same synchronous validate, persist, publish path. */
  private commit(
    op: BoardOp,
    actor: OpActor,
    origin: { session: RoomSession; clientOpId: string } | { command?: CommandReceipt },
  ): { ok: true; seq: number; changedPageIds: PageId[] } | { ok: false; reason: OpRejectReason; message: string } {
    if (this._drained || this._closed) return { ok: false, reason: "conflict", message: "Room is draining" };
    const result = applyBoardOp(this._document, op, actor);
    if (!result.ok) return result;
    const bytes = computeNextBytesIncremental(
      this._document, result.doc, this._bytes, result.normalizedOp, this.elementBytes,
    );
    if (bytes > WHITEBOARD_CONFIG.MAX_ROOM_WRITE_BYTES && bytes >= this._bytes) {
      this.rebuildElementByteIndex(this._document);
      return { ok: false, reason: "room_too_large", message: "Board has reached its maximum size limit" };
    }

    const seq = this._seq + 1;
    const entry = { seq, actorId: actor.userId, op: result.normalizedOp };
    const client = "session" in origin ? origin : null;
    try {
      this._bytes = this.store.commitOp(
        client ? { ...entry, clientOpId: client.clientOpId } : entry,
        result.doc,
        "command" in origin ? origin.command : undefined,
      ) ?? bytes;
    } catch (error) {
      this.rebuildElementByteIndex(this._document);
      logWarn("[room] SQLite commit failed", error);
      return { ok: false, reason: "storage_error", message: "Failed to persist whiteboard operation" };
    }
    this._seq = seq;
    this._document = result.doc;
    this._dirtyForR2 = true;
    if (client) {
      this.recordSeenClientOp(actor.userId, client.clientOpId, seq);
      this.sendMessage(client.session, { type: "op", ...entry, clientOpId: client.clientOpId });
    }
    const encoded = JSON.stringify({ type: "op", ...entry } satisfies ServerWireMessage);
    for (const peer of this.sessions.values()) {
      if (peer.welcomed && peer !== client?.session) this.sendRaw(peer, encoded);
    }
    this.checkRoomSizeTransition();
    return { ok: true, seq, changedPageIds: result.changedPageIds };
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

    // Evict dead sockets & supersede duplicate (userId, connectionId) via single cleanup path
    let userConnections = 0;
    for (const existing of Array.from(this.sessions.values())) {
      if (existing.socket.readyState !== WS_OPEN) {
        this.evictSession(existing.sessionId, { terminate: false, broadcast: true, scheduleIdle: false });
        continue;
      }
      if (existing.userId === claims.sub) {
        if (existing.connectionId === claims.connectionId) {
          this.evictSession(existing.sessionId, {
            closeCode: WHITEBOARD_CLOSE_CODES.ERROR,
            closeReason: WHITEBOARD_CLOSE_REASONS.SUPERSEDED,
            broadcast: true,
            scheduleIdle: false,
          });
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
      authorityEpoch: 0,
    };

    this.sessions.set(session.sessionId, session);
    this.clearIdleTimer();
    return session;
  }

  /**
   * Single unified, idempotent session teardown path so every eviction
   * (disconnect, supersede, authority rejection, slow-reader shedding, drain)
   * clears peer ephemeral state, releases nav control, and schedules idle close.
   */
  private evictSession(
    sessionId: string,
    options: {
      closeCode?: number;
      closeReason?: string;
      terminate?: boolean;
      broadcast?: boolean;
      scheduleIdle?: boolean;
    } = {},
  ): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    this.sessions.delete(sessionId);

    if (options.terminate) {
      try {
        session.socket.terminate();
      } catch {
        // ignore close race
      }
    } else if (options.closeCode !== undefined) {
      try {
        session.socket.close(options.closeCode, options.closeReason);
      } catch {
        // ignore close race
      }
    }

    // Release navigation control if the departed user has no remaining sockets
    if (this._navControllerUserId === session.userId) {
      const stillPresent = [...this.sessions.values()].some((s) => s.userId === session.userId);
      if (!stillPresent) {
        this._navControllerUserId = null;
        if (!this._closed && !this.store.isClosed) {
          this.store.setNavController(null);
        }
      }
    }

    if (options.broadcast !== false && !this._closed) {
      const leftMsg = JSON.stringify({
        type: "peer.left",
        sessionId: session.sessionId,
      } satisfies ServerWireMessage);
      for (const peer of Array.from(this.sessions.values())) {
        if (peer.welcomed) {
          this.sendRaw(peer, leftMsg);
        }
      }
      this.broadcastRoomState();
    }

    if (options.scheduleIdle !== false) {
      this.scheduleIdleIfEmpty();
    }
  }

  disconnect(sessionId: string): void {
    this.evictSession(sessionId, { broadcast: true, scheduleIdle: true });
  }

  /** Route an incoming text frame from a connected client. */
  handleMessage(sessionId: string, raw: string): void {
    const session = this.sessions.get(sessionId);
    if (!session || this._closed) return;

    const parsed = parseClientWireMessage(raw);
    if (!parsed.ok) {
      logWarn(`[room ${this.roomId}] invalid frame from ${session.userId}: ${parsed.message}`);
      if (parsed.clientOpId) {
        this.sendMessage(session, {
          type: "nack",
          clientOpId: parsed.clientOpId,
          reason: "invalid",
          message: parsed.message,
        });
      }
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
    // Edit-access requests are routed exclusively to room managers with the sender's principalKey
    if (event.kind === "edit.request") {
      if (session.capabilities.canEditWhiteboard) return;
      const out: ServerWireMessage = {
        type: "ephemeral",
        sessionId: session.sessionId,
        userId: session.userId,
        userName: session.userName,
        principalKey: session.principalKey,
        event,
      };
      const encoded = JSON.stringify(out);
      for (const peer of this.sessions.values()) {
        if (peer.sessionId !== session.sessionId && peer.welcomed && peer.capabilities.canManageWhiteboard) {
          this.sendRaw(peer, encoded);
        }
      }
      return;
    }

    // Only writers may broadcast live stroke previews or transform previews
    const requiresEdit =
      event.kind === "stroke.start"
      || event.kind === "stroke.points"
      || event.kind === "stroke.end"
      || event.kind === "transform.preview";
    if (requiresEdit && (!session.capabilities.canEditWhiteboard || session.writesSuspended || this._drained)) {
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

    // Idempotent deduplication for retried pending ops after reconnect
    const dedupeKey = `${session.userId}\0${clientOpId}`;
    const alreadyCommitted = this.seenClientOps.get(dedupeKey);
    if (alreadyCommitted) {
      this.sendMessage(session, {
        type: "op",
        seq: alreadyCommitted,
        actorId: session.userId,
        clientOpId,
        // The original sequence is already covered by welcome. Only the sender needs the acknowledgement.
        op,
      });
      return;
    }

    const hasNav = opContainsNavSet(op);
    const navOnly = opIsNavOnly(op);
    const canNav =
      session.capabilities.canManageWhiteboard
      || (this._navControllerUserId !== null && this._navControllerUserId === session.userId);
    if (session.writesSuspended) {
      this.sendMessage(session, {
        type: "nack",
        clientOpId,
        reason: "forbidden",
        message: "Writes are temporarily suspended",
      });
      return;
    }
    if (hasNav && !canNav) {
      this.sendMessage(session, {
        type: "nack",
        clientOpId,
        reason: "forbidden",
        message: "You do not control presentation navigation",
      });
      return;
    }
    if (!navOnly && !session.capabilities.canEditWhiteboard) {
      this.sendMessage(session, {
        type: "nack",
        clientOpId,
        reason: "forbidden",
        message: "You do not have edit access to this whiteboard",
      });
      return;
    }

    const result = this.commit(
      op,
      { userId: session.userId, userName: session.userName },
      { session, clientOpId },
    );
    if (!result.ok) {
      this.sendMessage(session, { type: "nack", clientOpId, reason: result.reason, message: result.message });
    }
  }

  /**
   * Update capabilities for a connected principal IN-PLACE over their live
   * WebSocket — zero forced reconnects, instant edit grant or revocation!
   */
  updatePermissions(
    principalKey: string,
    capabilities: WhiteboardCapabilities,
    service?: "meeting" | "solo",
  ): number {
    let updated = 0;
    for (const session of this.sessions.values()) {
      if (session.principalKey !== principalKey) continue;
      // Meeting tokens minted before explicit `service: "meeting"` carry `service === undefined`.
      const sessionService = session.service ?? "meeting";
      if (service !== undefined && sessionService !== service) continue;
      session.capabilities = { ...capabilities };
      session.writesSuspended = false;
      session.authorityEpoch += 1;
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
        session.authorityEpoch += 1;
      }
    }
  }

  /** Periodic / nudged authority revalidation against the Worker. */
  async revalidateAuthority(): Promise<void> {
    if (this._closed || this.sessions.size === 0) return;

    const groups = new Map<
      string,
      { claim: AuthorityClaim; sessions: Array<{ session: RoomSession; epoch: number }> }
    >();
    for (const session of this.sessions.values()) {
      const claim = authorityClaimForSession(session);
      const key = authorityClaimKey(claim);
      const item = { session, epoch: session.authorityEpoch };
      const existing = groups.get(key);
      if (existing) existing.sessions.push(item);
      else groups.set(key, { claim, sessions: [item] });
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
        // Only clear writesSuspended if no newer suspension/update arrived while in flight.
        for (const { session, epoch } of sessions) {
          if (session.authorityEpoch === epoch) session.writesSuspended = false;
        }
      } else if (verdict === "refresh") {
        for (const { session } of sessions) {
          this.sendMessage(session, { type: "reconnect", reason: "authority" });
          this.evictSession(session.sessionId, {
            closeCode: WHITEBOARD_CLOSE_CODES.ERROR,
            closeReason: WHITEBOARD_CLOSE_REASONS.NOT_AUTHENTICATED,
          });
        }
      } else {
        for (const { session } of sessions) {
          this.evictSession(session.sessionId, {
            closeCode: WHITEBOARD_CLOSE_CODES.ERROR,
            closeReason: WHITEBOARD_CLOSE_REASONS.FORBIDDEN,
          });
        }
      }
    }
  }

  /** Freeze writes, ask every peer to reconnect to the new generation, and close sockets. */
  drain(): void {
    this._drained = true;
    for (const session of Array.from(this.sessions.values())) {
      this.sendMessage(session, { type: "reconnect", reason: "drain" });
      this.evictSession(session.sessionId, {
        closeCode: WHITEBOARD_CLOSE_CODES.ERROR,
        closeReason: WHITEBOARD_CLOSE_REASONS.DRAINING,
        broadcast: false,
        scheduleIdle: false,
      });
    }
  }

  close(closeReason: string = WHITEBOARD_CLOSE_REASONS.DRAINING): void {
    if (this._closed) return;
    this._closed = true;
    this.clearIdleTimer();
    this.opLimiter.destroy();
    this.ephemeralLimiter.destroy();
    for (const session of Array.from(this.sessions.values())) {
      this.evictSession(session.sessionId, {
        closeCode: WHITEBOARD_CLOSE_CODES.ERROR,
        closeReason,
        broadcast: false,
        scheduleIdle: false,
      });
    }
    try {
      this.store.checkpointState(this._seq, this._document);
    } catch {
      // Best-effort local checkpoint before closing SQLite
    }
    this.store.close();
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
      this.evictSession(session.sessionId, { terminate: true });
      return;
    }
    try {
      session.socket.send(encoded);
      this.onAfterSend?.();
    } catch {
      this.evictSession(session.sessionId, { terminate: true });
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
