import { createDb } from "@orbmeet/db";
import { WHITEBOARD_CONFIG } from "@orbmeet/whiteboard-core/config";
import {
  createEmptyBoardDocument,
  type BoardDocument,
  type ElementId,
  type PageId,
} from "@orbmeet/whiteboard-core/document";
import {
  applyBoardOp,
  estimateJsonBytes,
  opContainsNavSet,
  opIsNavOnly,
  resolveCollaborativeUndoOp,
  type AtomicBoardOp,
  type BoardOp,
  type OpActor,
  type OpRejectReason,
} from "@orbmeet/whiteboard-core/ops";
import type { ShapeAuthor } from "@orbmeet/whiteboard-core/shape-author";
import { WHITEBOARD_WS_SUBPROTOCOL } from "@orbmeet/whiteboard-core/protocol";
import {
  authorityClaimKey,
  parseSyncCommandRequest,
  syncCommandFailure,
  type AuthorityClaim,
  type SyncCommandFailure,
  type SyncCommandName,
  type SyncCommandRequest,
  type SyncCommandResult,
} from "@orbmeet/whiteboard-core/sync-commands";
import { whiteboardGrantPrincipalKey } from "@orbmeet/whiteboard-core/whiteboard-grant-principal";
import type { WhiteboardJWTClaims } from "@orbmeet/whiteboard-core/whiteboard-jwt";
import {
  syncRoomIdFromWhiteboardRoomId,
  type WhiteboardRoomId,
} from "@orbmeet/whiteboard-core/whiteboard-room-id";
import {
  parseClientWireMessage,
  WHITEBOARD_CLOSE_CODES,
  WHITEBOARD_CLOSE_REASONS,
  type EphemeralEvent,
  type ServerWireMessage,
  type WhiteboardRoomState,
} from "@orbmeet/whiteboard-core/wire";
import { logWarn } from "@/lib/logger";
import { validateRoomAuthorityClaims } from "./authority.server";
import { executeWhiteboardRoomCommand, type WhiteboardRoomCommandHost } from "./room-commands.server";
import {
  authorityClaimForSession,
  buildWhiteboardRoomState,
  computeNextBytesIncremental,
  extractOversizedClientOpId,
  SlidingRateLimiter,
  trackDeletedAuthors,
  type WhiteboardSessionAttachment,
} from "./room-helpers";
import {
  hydrateLegacyRoomFromR2,
  purgeLegacyRoomFromR2,
  WhiteboardRoomStore,
  type CommandReceipt,
  type WhiteboardSqlStorage,
} from "./room-store.server";

const UTF8_ENCODER = new TextEncoder();
const MAX_CONNECTIONS_PER_ROOM = 500;
const MAX_CONNECTIONS_PER_USER = 10;
export const WHITEBOARD_AUTHORITY_INTERVAL_MS = 60_000;
const AUTHORITY_STALE_ALLOW_MS = 90_000;
const WS_OPEN = 1;

/** Narrow DO runtime surface so `WhiteboardRoomHost` is testable outside workerd too. */
export interface WhiteboardRoomRuntime {
  sql: WhiteboardSqlStorage;
  acceptWebSocket(ws: WebSocket): void;
  getWebSockets(): WebSocket[];
  getAlarm(): Promise<number | null>;
  setAlarm(scheduledTime: number): Promise<void>;
  deleteAlarm(): Promise<void>;
  deleteAll(): Promise<void>;
  getRoomId(): Promise<WhiteboardRoomId | null>;
  setRoomId(roomId: WhiteboardRoomId): Promise<void>;
  /** Fetch a live board's document from another room DO (for `seed` copies). */
  fetchRoomDocument(roomId: WhiteboardRoomId): Promise<BoardDocument>;
}

/**
 * Single-writer Durable Object host for one collaborative whiteboard room.
 *
 * Owns the authoritative `BoardDocument` in DO SQLite, handles hibernated
 * WebSocket sessions with two-lane message routing (ephemeral ink/presence vs.
 * durable SQLite ops), validates authority directly against D1, and writes
 * pinned immutable snapshots directly to R2.
 */
export class WhiteboardRoomHost {
  private roomId: WhiteboardRoomId | null = null;
  private store: WhiteboardRoomStore | null = null;
  private documentLoaded = false;
  private loadPromise: Promise<void> | null = null;
  private commandTail: Promise<void> = Promise.resolve();

  private _document: BoardDocument = createEmptyBoardDocument();
  private _seq = 0;
  private _documentEpoch = 0;
  private _bytes = 0;
  private _whiteboardId: string | null = null;
  private _navControllerUserId: string | null = null;
  private lastRoomSizeExceeded = false;
  private lastAuthoritySuccessAt = Date.now();
  private purging = false;
  private purgeEpoch = 0;
  private restoring = false;
  private sessionsHydrated = false;

  private readonly sessions = new Map<WebSocket, WhiteboardSessionAttachment>();
  private readonly elementBytes = new Map<string, number>();
  private readonly deletedAuthors = new Map<ElementId, ShapeAuthor>();
  private readonly opLimiter = new SlidingRateLimiter(
    WHITEBOARD_CONFIG.CLIENT_INGRESS_OPS_PER_SECOND,
    1_000,
    { maxBytesPerSecond: WHITEBOARD_CONFIG.CLIENT_INGRESS_BYTES_PER_SECOND, maxKeys: 2_000 },
  );
  private readonly ephemeralLimiter = new SlidingRateLimiter(
    WHITEBOARD_CONFIG.CLIENT_INGRESS_EPHEMERAL_PER_SECOND,
    1_000,
    { maxKeys: 2_000 },
  );

  constructor(
    private readonly env: Pick<Env, "DB" | "R2_BUCKET">,
    private readonly runtime: WhiteboardRoomRuntime,
  ) {}

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.commandTail.then(fn);
    this.commandTail = next.then(() => undefined, () => undefined);
    return next;
  }

  /**
   * Rehydrate only socket attachments and lightweight room metadata without
   * reading/parsing/validating the full `BoardDocument` from SQLite. Used by
   * periodic authority alarms and permission push RPCs so idle rooms stay
   * lightweight across DO hibernation.
   */
  private async ensureSessionsLoaded(expectedRoomId?: WhiteboardRoomId): Promise<WhiteboardRoomStore> {
    const purgeEpochAtStart = this.purgeEpoch;
    if (this.purging) {
      throw new Error("Whiteboard room is purging");
    }
    if (expectedRoomId && !this.roomId) {
      this.roomId = expectedRoomId;
    }
    if (this.store && this.sessionsHydrated) return this.store;
    const roomId = expectedRoomId ?? this.roomId ?? await this.runtime.getRoomId();
    if (this.purging || this.purgeEpoch !== purgeEpochAtStart) {
      throw new Error("Whiteboard room was purged during session load");
    }
    if (!roomId) {
      throw new Error("WhiteboardRoom has no stored room id");
    }
    this.roomId = roomId;
    const store = this.store ?? new WhiteboardRoomStore(roomId, this.runtime.sql);
    const meta = store.readMeta();
    this._whiteboardId = meta.whiteboardId;
    this._navControllerUserId = meta.navControllerUserId;
    this._documentEpoch = meta.documentEpoch;
    if (!this.documentLoaded) {
      this._bytes = store.readStateBytes();
      this.lastRoomSizeExceeded = this._bytes >= WHITEBOARD_CONFIG.MAX_ROOM_WRITE_BYTES;
    }
    if (meta.lastAuthoritySuccessAt !== null) {
      this.lastAuthoritySuccessAt = meta.lastAuthoritySuccessAt;
    } else {
      this.lastAuthoritySuccessAt = Date.now();
      store.setLastAuthoritySuccessAt(this.lastAuthoritySuccessAt);
    }
    this.hydrateSocketSessions();
    this.store = store;
    return store;
  }

  private hydrateSocketSessions(): void {
    if (this.sessionsHydrated) return;
    this.sessions.clear();
    for (const ws of this.runtime.getWebSockets()) {
      const attachment = ws.deserializeAttachment() as WhiteboardSessionAttachment | null;
      if (attachment) {
        this.sessions.set(ws, attachment);
      }
    }
    this.sessionsHydrated = true;
  }

  private async ensureLoaded(expectedRoomId?: WhiteboardRoomId): Promise<WhiteboardRoomStore> {
    if (expectedRoomId && !this.roomId) {
      this.roomId = expectedRoomId;
    }
    if (this.store && this.documentLoaded) return this.store;
    if (!this.loadPromise) {
      this.loadPromise = this.loadInternal(expectedRoomId).catch((error) => {
        this.loadPromise = null;
        throw error;
      });
    }
    await this.loadPromise;
    return this.store!;
  }

  private async loadInternal(expectedRoomId?: WhiteboardRoomId): Promise<void> {
    const purgeEpochAtStart = this.purgeEpoch;
    const assertNotPurged = () => {
      if (this.purging || this.purgeEpoch !== purgeEpochAtStart) {
        throw new Error("Whiteboard room was purged during load");
      }
    };
    assertNotPurged();
    const roomId = expectedRoomId ?? this.roomId ?? await this.runtime.getRoomId();
    assertNotPurged();
    if (!roomId) {
      throw new Error("WhiteboardRoom has no stored room id");
    }
    this.roomId = roomId;
    await this.runtime.setRoomId(roomId);
    assertNotPurged();

    const store = this.store ?? new WhiteboardRoomStore(roomId, this.runtime.sql);
    let meta = store.readMeta();

    // One-time seamless migration for pre-DO beta boards backed up to R2 by
    // the former self-hosted whiteboard-server.
    if (!meta.initialized) {
      const currentState = store.loadState();
      if (currentState.seq === 0 && this.env.R2_BUCKET) {
        const hydrated = await hydrateLegacyRoomFromR2(this.env.R2_BUCKET, roomId);
        assertNotPurged();
        if (hydrated) {
          if (hydrated.whiteboardId) store.setWhiteboardId(hydrated.whiteboardId);
          store.setNavController(hydrated.navControllerUserId);
          store.replaceDocument(hydrated.seq, hydrated.document, {
            receipts: hydrated.receipts,
            command: hydrated.replacement,
            restoreReceipts: hydrated.restoreReceipts,
          });
        } else {
          store.markInitialized();
        }
      } else {
        store.markInitialized();
      }
      meta = store.readMeta();
    }

    assertNotPurged();
    const state = store.loadState();
    this._document = state.document;
    this._seq = state.seq;
    this._documentEpoch = meta.documentEpoch;
    this._bytes = state.bytes;
    this._whiteboardId = meta.whiteboardId;
    this._navControllerUserId = meta.navControllerUserId;
    if (meta.lastAuthoritySuccessAt !== null) {
      this.lastAuthoritySuccessAt = meta.lastAuthoritySuccessAt;
    } else {
      this.lastAuthoritySuccessAt = Date.now();
      store.setLastAuthoritySuccessAt(this.lastAuthoritySuccessAt);
    }
    this.lastRoomSizeExceeded = this._bytes >= WHITEBOARD_CONFIG.MAX_ROOM_WRITE_BYTES;
    this.rebuildElementByteIndex(this._document);
    this.deletedAuthors.clear();
    for (const [id, author] of store.loadDeletedAuthors()) {
      this.deletedAuthors.set(id, author);
    }

    // Rehydrate live WebSocket sessions after DO hibernation.
    this.hydrateSocketSessions();

    this.store = store;
    this.documentLoaded = true;
  }

  private captureDeletedAuthors(prevDoc: BoardDocument, nextDoc: BoardDocument, op: BoardOp): void {
    const { added, removed } = trackDeletedAuthors(this.deletedAuthors, prevDoc, nextDoc, op);
    this.store?.syncDeletedAuthors(added, removed);
  }

  private rebuildElementByteIndex(doc: BoardDocument): void {
    this.elementBytes.clear();
    for (const [id, el] of Object.entries(doc.elements)) {
      this.elementBytes.set(id, estimateJsonBytes(el) + id.length + 4);
    }
  }

  private ensureWhiteboardId(whiteboardId: string): boolean {
    if (this._whiteboardId && this._whiteboardId !== whiteboardId) {
      return false;
    }
    if (!this._whiteboardId) {
      this._whiteboardId = whiteboardId;
      this.store!.setWhiteboardId(whiteboardId);
    }
    return true;
  }

  private persistSession(ws: WebSocket, session: WhiteboardSessionAttachment): void {
    ws.serializeAttachment(session);
  }

  private async scheduleAuthorityAlarmIfNeeded(options: { force?: boolean } = {}): Promise<void> {
    if (this.sessions.size === 0) {
      await this.runtime.deleteAlarm();
      return;
    }
    const nextAt = Date.now() + WHITEBOARD_AUTHORITY_INTERVAL_MS;
    if (!options.force) {
      const existing = await this.runtime.getAlarm();
      if (existing !== null && existing <= nextAt) {
        return;
      }
    }
    await this.runtime.setAlarm(nextAt);
  }

  // ── WebSocket lifecycle (Hibernation API) ─────────────────────────────────

  async handleWebSocketUpgrade(
    claims: WhiteboardJWTClaims,
    negotiateSubprotocol: boolean,
  ): Promise<Response> {
    const [client, server] = Object.values(new WebSocketPair());
    const responseHeaders = negotiateSubprotocol
      ? { "Sec-WebSocket-Protocol": WHITEBOARD_WS_SUBPROTOCOL }
      : undefined;

    const purgeEpochAtEntry = this.purgeEpoch;
    if (this.purging) {
      server.accept();
      server.close(WHITEBOARD_CLOSE_CODES.ERROR, WHITEBOARD_CLOSE_REASONS.NOT_FOUND);
      return new Response(null, { status: 101, webSocket: client, headers: responseHeaders });
    }

    await this.ensureLoaded(claims.sid);

    if (this.purging || this.purgeEpoch !== purgeEpochAtEntry) {
      server.accept();
      server.close(WHITEBOARD_CLOSE_CODES.ERROR, WHITEBOARD_CLOSE_REASONS.NOT_FOUND);
      return new Response(null, { status: 101, webSocket: client, headers: responseHeaders });
    }

    if (claims.documentId && !this.ensureWhiteboardId(claims.documentId)) {
      server.accept();
      server.close(WHITEBOARD_CLOSE_CODES.ERROR, WHITEBOARD_CLOSE_REASONS.FORBIDDEN);
      return new Response(null, { status: 101, webSocket: client, headers: responseHeaders });
    }

    // Evict dead sockets & supersede duplicate (userId, connectionId).
    let userConnections = 0;
    for (const [existingWs, existing] of Array.from(this.sessions.entries())) {
      if (existingWs.readyState !== WS_OPEN) {
        this.evictSession(existingWs, { broadcast: true });
        continue;
      }
      if (existing.userId === claims.sub) {
        if (existing.connectionId === claims.connectionId) {
          this.evictSession(existingWs, {
            closeCode: WHITEBOARD_CLOSE_CODES.ERROR,
            closeReason: WHITEBOARD_CLOSE_REASONS.SUPERSEDED,
            broadcast: true,
            preserveNavController: true,
          });
        } else {
          userConnections += 1;
        }
      }
    }

    if (this.sessions.size >= MAX_CONNECTIONS_PER_ROOM || userConnections >= MAX_CONNECTIONS_PER_USER) {
      server.accept();
      server.close(WHITEBOARD_CLOSE_CODES.ERROR, WHITEBOARD_CLOSE_REASONS.ROOM_FULL);
      return new Response(null, { status: 101, webSocket: client, headers: responseHeaders });
    }

    const session: WhiteboardSessionAttachment = {
      sessionId: crypto.randomUUID(),
      userId: claims.sub,
      userName: claims.name,
      role: claims.role,
      connectionId: claims.connectionId,
      principalKey: whiteboardGrantPrincipalKey(claims.grantPrincipal),
      service: claims.service,
      documentId: claims.documentId,
      ...(claims.service !== "solo" ? { meetingId: claims.meetingId } : {}),
      capabilities: { ...claims.capabilities },
      welcomed: false,
      writesSuspended: false,
      authorityEpoch: 0,
    };

    // `/api/whiteboard/connect` just ran a fresh D1 authority check for this
    // upgrade. Initialize the room's authority clock when waking an idle room,
    // but never reset it when other sessions are already connected (otherwise
    // new connections could postpone the 90s stale-access cutoff for existing
    // sockets during intermittent D1 failures).
    const now = Date.now();
    if (this.sessions.size === 0) {
      this.lastAuthoritySuccessAt = now;
      this.store!.setLastAuthoritySuccessAt(now);
    }

    // Server-authoritative handout tracking: record the board's initial active
    // page for this meeting as soon as a meeting participant opens it.
    if (claims.service === "meeting") {
      const initialPageId = this._document.nav.pageId ?? this._document.pages[0]?.id;
      if (initialPageId) {
        this.store!.recordMeetingPage(claims.meetingId, initialPageId, "presented", now);
      }
    }

    this.runtime.acceptWebSocket(server);
    this.persistSession(server, session);
    this.sessions.set(server, session);
    await this.scheduleAuthorityAlarmIfNeeded();

    return new Response(null, { status: 101, webSocket: client, headers: responseHeaders });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (this.purging) return;
    await this.ensureLoaded();
    const session = this.sessions.get(ws);
    if (!session) return;

    const raw = typeof message === "string"
      ? message
      : new TextDecoder().decode(message);
    const rawBytes = UTF8_ENCODER.encode(raw).byteLength;

    if (rawBytes > WHITEBOARD_CONFIG.MAX_CLIENT_FRAME_BYTES) {
      const oversizedOpId = extractOversizedClientOpId(raw);
      if (oversizedOpId) {
        this.sendMessage(ws, {
          type: "nack",
          clientOpId: oversizedOpId,
          reason: "limit_exceeded",
          message: "Edit exceeds maximum frame size",
        });
        return;
      }
      this.evictSession(ws, {
        closeCode: WHITEBOARD_CLOSE_CODES.ERROR,
        closeReason: WHITEBOARD_CLOSE_REASONS.MESSAGE_TOO_LARGE,
        broadcast: true,
      });
      await this.scheduleAuthorityAlarmIfNeeded();
      return;
    }

    const parsed = parseClientWireMessage(raw);
    if (!parsed.ok) {
      logWarn(`[whiteboard-do ${this.roomId}] invalid frame from ${session.userId}: ${parsed.message}`);
      if (parsed.clientOpId) {
        this.sendMessage(ws, {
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
        this.sendMessage(ws, { type: "pong", t: msg.t });
        return;
      }

      case "hello": {
        if (session.welcomed) return;
        session.welcomed = true;
        this.persistSession(ws, session);
        const epochMismatch = msg.documentEpoch !== undefined && msg.documentEpoch !== this._documentEpoch;
        const delta = !epochMismatch && msg.lastSeq !== undefined
          ? this.store!.readOpsAfter(msg.lastSeq, this._seq)
          : null;
        const welcome: ServerWireMessage = delta !== null
          ? {
              type: "welcome",
              seq: this._seq,
              documentEpoch: this._documentEpoch,
              ops: delta,
              capabilities: session.capabilities,
              roomState: this.buildRoomState(session),
            }
          : {
              type: "welcome",
              seq: this._seq,
              documentEpoch: this._documentEpoch,
              ...(epochMismatch ? { reset: true } : {}),
              document: this._document,
              ...(!epochMismatch
                ? { committedClientOpIds: this.store!.readRecentClientOpIds(session.userId) }
                : {}),
              capabilities: session.capabilities,
              roomState: this.buildRoomState(session),
            };
        this.sendMessage(ws, welcome);
        this.broadcastRoomState();
        return;
      }

      case "ephemeral": {
        if (!session.welcomed) return;
        if (rawBytes > WHITEBOARD_CONFIG.MAX_EPHEMERAL_FRAME_BYTES) return;
        if (!this.ephemeralLimiter.check(session.userId, rawBytes)) return;
        this.handleEphemeral(ws, session, msg.event);
        return;
      }

      case "op": {
        if (!session.welcomed) return;
        if (!this.opLimiter.check(session.userId, rawBytes)) {
          this.sendMessage(ws, {
            type: "nack",
            clientOpId: msg.clientOpId,
            reason: "limit_exceeded",
            message: "Too many edits per second",
          });
          return;
        }
        this.handleClientOp(ws, session, msg.clientOpId, msg.op, msg.documentEpoch, msg.collaborativeGuard);
        return;
      }
    }
  }

  async webSocketClose(ws: WebSocket, code = 1000, reason = ""): Promise<void> {
    try {
      const safeCode = code >= 1000 && code <= 4999 && code !== 1005 && code !== 1006 && code !== 1015 ? code : 1000;
      ws.close(safeCode, reason);
    } catch {
      // ignore already-closed race
    }
    if (this.purging) return;
    if (!this.store && !(await this.runtime.getRoomId())) return;
    await this.ensureSessionsLoaded();
    this.evictSession(ws, { broadcast: true });
    await this.scheduleAuthorityAlarmIfNeeded();
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    if (this.purging) return;
    if (!this.store && !(await this.runtime.getRoomId())) return;
    await this.ensureSessionsLoaded();
    this.evictSession(ws, { broadcast: true });
    await this.scheduleAuthorityAlarmIfNeeded();
  }

  async alarm(): Promise<void> {
    if (this.purging) return;
    const roomId = await this.runtime.getRoomId();
    if (!roomId) return;
    await this.ensureSessionsLoaded(roomId);
    if (this.purging || this.sessions.size === 0) return;
    await this.revalidateAuthority();
    if (this.purging) return;
    await this.scheduleAuthorityAlarmIfNeeded({ force: true });
  }

  // ── Internal message & commit pipeline ────────────────────────────────────

  private handleEphemeral(ws: WebSocket, session: WhiteboardSessionAttachment, event: EphemeralEvent): void {
    if (event.kind === "presenter.view") {
      const isNavController = this._navControllerUserId !== null
        ? session.userId === this._navControllerUserId
        : session.capabilities.canManageWhiteboard;
      if (!isNavController) return;
    }

    const requiresEdit =
      event.kind === "laser"
      || event.kind === "stroke.start"
      || event.kind === "stroke.points"
      || event.kind === "stroke.end"
      || event.kind === "transform.preview"
      || event.kind === "erase.preview";
    if (requiresEdit && (!session.capabilities.canEditWhiteboard || session.writesSuspended)) {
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
    for (const [peerWs, peer] of this.sessions) {
      if (peerWs !== ws && peer.welcomed) {
        this.sendRaw(peerWs, encoded);
      }
    }
  }

  private handleClientOp(
    ws: WebSocket,
    session: WhiteboardSessionAttachment,
    clientOpId: string,
    op: BoardOp,
    documentEpoch?: number,
    collaborativeGuard?: { expectedOp: BoardOp },
  ): void {
    if (this.restoring) {
      this.sendMessage(ws, {
        type: "nack",
        clientOpId,
        reason: "conflict",
        message: "Board is restoring; please retry",
      });
      return;
    }

    if (documentEpoch !== undefined && documentEpoch !== this._documentEpoch) {
      this.sendMessage(ws, {
        type: "nack",
        clientOpId,
        reason: "conflict",
        message: "Board was restored; edit discarded",
      });
      return;
    }

    const alreadyCommitted = this.store!.getOpReceipt(session.userId, clientOpId);
    if (alreadyCommitted !== null) {
      this.sendMessage(ws, {
        type: "op",
        seq: alreadyCommitted,
        actorId: session.userId,
        clientOpId,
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
      this.sendMessage(ws, {
        type: "nack",
        clientOpId,
        reason: "forbidden",
        message: "Writes are temporarily suspended",
      });
      return;
    }
    if (hasNav && !canNav) {
      this.sendMessage(ws, {
        type: "nack",
        clientOpId,
        reason: "forbidden",
        message: "You do not control presentation navigation",
      });
      return;
    }
    if (!navOnly && !session.capabilities.canEditWhiteboard) {
      this.sendMessage(ws, {
        type: "nack",
        clientOpId,
        reason: "forbidden",
        message: "You do not have edit access to this whiteboard",
      });
      return;
    }

    let effectiveOp = op;
    if (collaborativeGuard) {
      const resolved = resolveCollaborativeUndoOp(this._document, collaborativeGuard.expectedOp, op);
      if (resolved.kind === "conflict") {
        this.sendMessage(ws, { type: "nack", clientOpId, reason: "conflict", message: resolved.message });
        return;
      }
      if (resolved.kind === "obsolete") {
        this.sendMessage(ws, { type: "nack", clientOpId, reason: "not_found", message: "Nothing left to undo or redo" });
        return;
      }
      effectiveOp = resolved.op;
    }

    const result = this.commit(
      effectiveOp,
      { userId: session.userId, userName: session.userName, deletedAuthors: this.deletedAuthors },
      { ws, session, clientOpId },
    );
    if (!result.ok) {
      this.sendMessage(ws, { type: "nack", clientOpId, reason: result.reason, message: result.message });
    }
  }

  private commit(
    op: BoardOp,
    actor: OpActor,
    origin: { ws: WebSocket; session: WhiteboardSessionAttachment; clientOpId: string } | { command?: CommandReceipt; meetingId?: string },
  ): { ok: true; seq: number; changedPageIds: PageId[] } | { ok: false; reason: OpRejectReason; message: string } {
    const result = applyBoardOp(this._document, op, actor);
    if (!result.ok) return result;
    const bytes = computeNextBytesIncremental(
      this._document,
      result.doc,
      this._bytes,
      result.normalizedOp,
      this.elementBytes,
    );
    if (bytes > WHITEBOARD_CONFIG.MAX_ROOM_WRITE_BYTES && bytes >= this._bytes) {
      this.rebuildElementByteIndex(this._document);
      return { ok: false, reason: "room_too_large", message: "Board has reached its maximum size limit" };
    }

    const seq = this._seq + 1;
    const entry = { seq, actorId: actor.userId, op: result.normalizedOp };
    const client = "ws" in origin ? origin : null;
    try {
      this._bytes = this.store!.commitOp(
        client ? { ...entry, clientOpId: client.clientOpId } : entry,
        result.doc,
        "command" in origin ? origin.command : undefined,
      ) ?? bytes;
    } catch (error) {
      this.rebuildElementByteIndex(this._document);
      logWarn("[whiteboard-do] SQLite commit failed", error);
      return { ok: false, reason: "storage_error", message: "Failed to persist whiteboard operation" };
    }
    const prevDoc = this._document;
    this._seq = seq;
    this._document = result.doc;
    this.captureDeletedAuthors(prevDoc, result.doc, result.normalizedOp);
    const activeMeetingId = "ws" in origin
      ? (origin.session.service === "meeting" ? origin.session.meetingId : undefined)
      : origin.meetingId;
    if (activeMeetingId) {
      const nowMs = Date.now();
      const atomicOps: readonly AtomicBoardOp[] = result.normalizedOp.op === "batch"
        ? result.normalizedOp.ops
        : [result.normalizedOp];
      for (const sub of atomicOps) {
        if (sub.op === "nav.set" && sub.pageId) {
          this.store!.recordMeetingPage(activeMeetingId, sub.pageId, "presented", nowMs);
        }
      }
      // Also record implicit navigation changes (e.g. deleting the active page
      // automatically advances `doc.nav.pageId` to the neighboring page).
      if (result.doc.nav.pageId && result.doc.nav.pageId !== prevDoc.nav.pageId) {
        this.store!.recordMeetingPage(activeMeetingId, result.doc.nav.pageId, "presented", nowMs);
      }
      for (const pageId of result.changedPageIds) {
        this.store!.recordMeetingPage(activeMeetingId, pageId, "edited", nowMs);
      }
    }
    if (client) {
      this.sendMessage(client.ws, { type: "op", ...entry, clientOpId: client.clientOpId });
    }
    const encoded = JSON.stringify({ type: "op", ...entry } satisfies ServerWireMessage);
    for (const [peerWs, peer] of this.sessions) {
      if (peer.welcomed && peerWs !== client?.ws) {
        this.sendRaw(peerWs, encoded);
      }
    }
    this.checkRoomSizeTransition();
    return { ok: true, seq, changedPageIds: result.changedPageIds };
  }

  private replaceIfCurrent(expectedSeq: number, nextDoc: BoardDocument, command?: CommandReceipt): boolean {
    if (this._seq !== expectedSeq) return false;
    const seq = expectedSeq + 1;
    this._bytes = this.store!.replaceDocument(seq, nextDoc, command ? { command } : {});
    this._seq = seq;
    this._documentEpoch = this.store!.readMeta().documentEpoch;
    this._document = nextDoc;
    this.deletedAuthors.clear();
    this.rebuildElementByteIndex(nextDoc);
    this.lastRoomSizeExceeded = this._bytes >= WHITEBOARD_CONFIG.MAX_ROOM_WRITE_BYTES;

    // Serialize the full document once across all connected sockets so a
    // 500-socket restore never re-stringifies a multi-megabyte board 500 times.
    let documentJson: string | null = null;
    for (const [ws, session] of this.sessions) {
      if (!session.welcomed) continue;
      documentJson ??= JSON.stringify(this._document);
      const capabilitiesJson = JSON.stringify(session.capabilities);
      const roomStateJson = JSON.stringify(this.buildRoomState(session));
      const frame = `{"type":"welcome","seq":${this._seq},"documentEpoch":${this._documentEpoch},"reset":true,"document":${documentJson},"capabilities":${capabilitiesJson},"roomState":${roomStateJson}}`;
      this.sendRaw(ws, frame);
    }
    return true;
  }

  private evictSession(
    ws: WebSocket,
    options: { closeCode?: number; closeReason?: string; broadcast?: boolean; preserveNavController?: boolean } = {},
  ): void {
    const session = this.sessions.get(ws);
    if (!session) return;
    this.sessions.delete(ws);

    if (options.closeCode !== undefined) {
      try {
        ws.close(options.closeCode, options.closeReason);
      } catch {
        // ignore close race
      }
    }

    if (!options.preserveNavController && this._navControllerUserId === session.userId) {
      const stillPresent = [...this.sessions.values()].some((s) => s.userId === session.userId);
      if (!stillPresent) {
        this._navControllerUserId = null;
        this.store?.setNavController(null);
      }
    }

    if (options.broadcast !== false) {
      const leftMsg = JSON.stringify({
        type: "peer.left",
        sessionId: session.sessionId,
      } satisfies ServerWireMessage);
      for (const [peerWs, peer] of Array.from(this.sessions.entries())) {
        if (peer.welcomed) this.sendRaw(peerWs, leftMsg);
      }
      this.broadcastRoomState();
    }
  }

  private buildRoomState(forSession: WhiteboardSessionAttachment): WhiteboardRoomState {
    return buildWhiteboardRoomState(
      forSession,
      this.sessions.values(),
      this._navControllerUserId,
      this._bytes,
    );
  }

  private broadcastRoomState(): void {
    for (const [ws, session] of this.sessions) {
      if (!session.welcomed) continue;
      this.sendMessage(ws, { type: "room.state", state: this.buildRoomState(session) });
    }
  }

  private checkRoomSizeTransition(): void {
    const exceeded = this._bytes >= WHITEBOARD_CONFIG.MAX_ROOM_WRITE_BYTES;
    if (exceeded !== this.lastRoomSizeExceeded) {
      this.lastRoomSizeExceeded = exceeded;
      this.broadcastRoomState();
    }
  }

  private sendMessage(ws: WebSocket, message: ServerWireMessage): void {
    this.sendRaw(ws, JSON.stringify(message));
  }

  private sendRaw(ws: WebSocket, encoded: string): void {
    if (ws.readyState !== WS_OPEN) return;
    try {
      ws.send(encoded);
    } catch {
      this.evictSession(ws, { broadcast: true });
    }
  }

  // ── Authority validation (direct in-process D1) ───────────────────────────

  async revalidateAuthority(): Promise<void> {
    if (this.sessions.size === 0 || !this.roomId) return;
    const syncRoomId = syncRoomIdFromWhiteboardRoomId(this.roomId);
    if (!syncRoomId) return;

    const groups = new Map<
      string,
      { claim: AuthorityClaim; sessions: Array<{ ws: WebSocket; session: WhiteboardSessionAttachment; epoch: number }> }
    >();
    for (const [ws, session] of this.sessions) {
      const claim = authorityClaimForSession(session);
      const key = authorityClaimKey(claim);
      const item = { ws, session, epoch: session.authorityEpoch };
      const existing = groups.get(key);
      if (existing) existing.sessions.push(item);
      else groups.set(key, { claim, sessions: [item] });
    }

    const entries = [...groups.values()];
    const decisions = await validateRoomAuthorityClaims(
      createDb(this.env.DB),
      syncRoomId,
      entries.map((e) => e.claim),
    ).catch((error: unknown) => {
      logWarn(`[whiteboard-do ${this.roomId}] authority check failed`, error);
      if (Date.now() - this.lastAuthoritySuccessAt > AUTHORITY_STALE_ALLOW_MS) {
        for (const [ws, session] of this.sessions) {
          session.writesSuspended = true;
          this.persistSession(ws, session);
        }
      }
      return null;
    });
    if (!decisions) return;

    this.lastAuthoritySuccessAt = Date.now();
    this.store?.setLastAuthoritySuccessAt(this.lastAuthoritySuccessAt);
    const evictedSessionIds: string[] = [];
    let capabilitiesChanged = false;
    for (let i = 0; i < entries.length; i += 1) {
      const decision = decisions[i];
      const groupSessions = entries[i].sessions;
      if (decision.verdict === "active") {
        for (const { ws, session, epoch } of groupSessions) {
          if (session.authorityEpoch === epoch && session.writesSuspended) {
            session.writesSuspended = false;
            this.persistSession(ws, session);
          }
        }
      } else if (decision.verdict === "update_capabilities") {
        for (const { ws, session, epoch } of groupSessions) {
          if (session.authorityEpoch !== epoch) continue;
          session.capabilities = { ...decision.capabilities };
          session.writesSuspended = false;
          this.persistSession(ws, session);
          if (session.welcomed) {
            this.sendMessage(ws, { type: "permissions", capabilities: session.capabilities });
          }
          capabilitiesChanged = true;
        }
      } else if (decision.verdict === "refresh") {
        for (const { ws, session, epoch } of groupSessions) {
          if (session.authorityEpoch !== epoch) continue;
          this.sendMessage(ws, { type: "reconnect", reason: "authority" });
          this.evictSession(ws, {
            closeCode: WHITEBOARD_CLOSE_CODES.ERROR,
            closeReason: WHITEBOARD_CLOSE_REASONS.NOT_AUTHENTICATED,
            broadcast: false,
          });
          evictedSessionIds.push(session.sessionId);
        }
      } else {
        for (const { ws, session, epoch } of groupSessions) {
          if (session.authorityEpoch !== epoch) continue;
          this.evictSession(ws, {
            closeCode: WHITEBOARD_CLOSE_CODES.ERROR,
            closeReason: WHITEBOARD_CLOSE_REASONS.FORBIDDEN,
            broadcast: false,
          });
          evictedSessionIds.push(session.sessionId);
        }
      }
    }
    if (evictedSessionIds.length > 0 && this.sessions.size > 0) {
      for (const sessionId of evictedSessionIds) {
        const leftMsg = JSON.stringify({ type: "peer.left", sessionId } satisfies ServerWireMessage);
        for (const [peerWs, peer] of Array.from(this.sessions.entries())) {
          if (peer.welcomed) this.sendRaw(peerWs, leftMsg);
        }
      }
      this.broadcastRoomState();
    } else if (capabilitiesChanged && this.sessions.size > 0) {
      this.broadcastRoomState();
    }
  }

  // ── RPC Commands ──────────────────────────────────────────────────────────

  async getDocument(roomId: WhiteboardRoomId): Promise<BoardDocument> {
    const purgeEpochAtEntry = this.purgeEpoch;
    if (this.purging) {
      throw new Error("Whiteboard room is purging");
    }
    await this.ensureLoaded(roomId);
    if (this.purging || this.purgeEpoch !== purgeEpochAtEntry) {
      throw new Error("Whiteboard room was purged");
    }
    return structuredClone(this._document);
  }

  private createCommandHost(): WhiteboardRoomCommandHost {
    return {
      env: this.env,
      sessions: this.sessions,
      getDocument: () => this._document,
      getSeq: () => this._seq,
      getNavControllerUserId: () => this._navControllerUserId,
      canControlNav: (userId: string) => {
        if (this._navControllerUserId !== null) {
          return this._navControllerUserId === userId;
        }
        for (const session of this.sessions.values()) {
          if (session.userId === userId && session.capabilities.canManageWhiteboard) {
            return true;
          }
        }
        return false;
      },
      hasActiveSockets: () => this.sessions.size > 0 || this.runtime.getWebSockets().length > 0,
      ensureLoaded: (expectedRoomId) => this.ensureLoaded(expectedRoomId),
      ensureSessionsLoaded: (expectedRoomId) => this.ensureSessionsLoaded(expectedRoomId),
      prepareCommand: (roomId, whiteboardId) => this.prepareCommand(roomId, whiteboardId),
      requireStore: () => this.store!,
      fetchRoomDocument: (roomId) => this.runtime.fetchRoomDocument(roomId),
      setRestoring: (value) => { this.restoring = value; },
      setNavController: (userId) => {
        this._navControllerUserId = userId;
        this.store!.setNavController(userId);
      },
      persistSession: (ws, session) => this.persistSession(ws, session),
      broadcastRoomState: () => this.broadcastRoomState(),
      revalidateAuthority: () => this.revalidateAuthority(),
      scheduleAuthorityAlarmIfNeeded: () => this.scheduleAuthorityAlarmIfNeeded(),
      commit: (op, actor, origin) => this.commit(op, actor, origin),
      replaceIfCurrent: (expectedSeq, nextDoc, command) => this.replaceIfCurrent(expectedSeq, nextDoc, command),
      purgeRoom: (whiteboardRoomId) => this.purgeRoom(whiteboardRoomId),
    };
  }

  async executeCommand<C extends SyncCommandName>(
    name: C,
    rawReq: SyncCommandRequest<C>,
  ): Promise<SyncCommandResult<C>> {
    const parsed = parseSyncCommandRequest(name, rawReq);
    if ("ok" in parsed && parsed.ok === false) {
      return parsed;
    }
    const req = parsed as SyncCommandRequest<C>;
    return this.runSerialized(
      () => executeWhiteboardRoomCommand(this.createCommandHost(), name, req),
    ) as Promise<SyncCommandResult<C>>;
  }

  private async prepareCommand(
    roomId: WhiteboardRoomId,
    whiteboardId?: string,
  ): Promise<SyncCommandFailure | null> {
    await this.ensureLoaded(roomId);
    if (whiteboardId && !this.ensureWhiteboardId(whiteboardId)) {
      return syncCommandFailure("conflict", "Room is bound to a different whiteboard");
    }
    return null;
  }

  private async purgeRoom(whiteboardRoomId: WhiteboardRoomId): Promise<void> {
    this.purging = true;
    this.purgeEpoch += 1;
    try {
      for (const ws of this.runtime.getWebSockets()) {
        try {
          ws.close(WHITEBOARD_CLOSE_CODES.ERROR, WHITEBOARD_CLOSE_REASONS.NOT_FOUND);
        } catch {
          // ignore close race
        }
      }
      this.sessions.clear();
      this.sessionsHydrated = false;
      this.documentLoaded = false;
      this.elementBytes.clear();
      this.deletedAuthors.clear();
      this.store = null;
      this.loadPromise = null;
      this.roomId = null;
      this._document = createEmptyBoardDocument();
      this._seq = 0;
      this._documentEpoch = 0;
      this._bytes = 0;
      this._whiteboardId = null;
      this._navControllerUserId = null;
      await this.runtime.deleteAlarm();
      await this.runtime.deleteAll();
      if (this.env.R2_BUCKET) {
        await purgeLegacyRoomFromR2(this.env.R2_BUCKET, whiteboardRoomId);
      }
    } finally {
      this.purging = false;
    }
  }
}
