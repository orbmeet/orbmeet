import { createDb } from "@orbmeet/db";
import { WHITEBOARD_CONFIG } from "@orbmeet/whiteboard-core/config";
import {
  createEmptyBoardDocument,
  createPageRecord,
  type BoardDocument,
  type BoardElement,
  type ElementId,
  type PageId,
  type PageRecord,
} from "@orbmeet/whiteboard-core/document";
import { SNAPSHOT_METADATA } from "@orbmeet/whiteboard-core/document-keys";
import { generateKeyBetween } from "@orbmeet/whiteboard-core/fractional-index";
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
  computeBoardContentHash,
  extractBoardAssetKeys,
  validateBoardDocument,
} from "@orbmeet/whiteboard-core/snapshot";
import {
  authorityClaimKey,
  parseSyncCommandRequest,
  syncCommandFailure,
  type AuthorityClaim,
  type SnapshotMeta,
  type SyncCommandFailure,
  type SyncCommandName,
  type SyncCommandRequest,
  type SyncCommandResult,
  type TouchedMeetingPage,
} from "@orbmeet/whiteboard-core/sync-commands";
import { buildWhiteboardAssetApiPath } from "@orbmeet/whiteboard-core/whiteboard-asset-key";
import { whiteboardGrantPrincipalKey } from "@orbmeet/whiteboard-core/whiteboard-grant-principal";
import type {
  WhiteboardCapabilities,
  WhiteboardJWTClaims,
  WhiteboardService,
} from "@orbmeet/whiteboard-core/whiteboard-jwt";
import {
  syncRoomIdFromWhiteboardRoomId,
  type WhiteboardRoomId,
} from "@orbmeet/whiteboard-core/whiteboard-room-id";
import {
  parseClientWireMessage,
  WHITEBOARD_CLOSE_CODES,
  WHITEBOARD_CLOSE_REASONS,
  type ConnectedParticipant,
  type EphemeralEvent,
  type ServerWireMessage,
  type WhiteboardRoomState,
} from "@orbmeet/whiteboard-core/wire";
import { logWarn } from "@/lib/logger";
import { validateRoomAuthorityClaims } from "./authority.server";
import {
  hydrateLegacyRoomFromR2,
  MAX_LOCAL_OP_HISTORY,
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

/** Persisted on each WebSocket via `serializeAttachment` so it survives DO hibernation. */
export interface WhiteboardSessionAttachment {
  sessionId: string;
  userId: string;
  userName: string;
  role: string;
  connectionId: string;
  principalKey: string;
  service: WhiteboardService;
  documentId: string;
  meetingId?: string;
  capabilities: WhiteboardCapabilities;
  welcomed: boolean;
  writesSuspended: boolean;
  authorityEpoch: number;
}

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

/** Hibernation-safe sliding-window limiter (no background timers). */
class SlidingRateLimiter {
  private readonly limits = new Map<string, { count: number; bytes: number; windowStart: number }>();
  private callCount = 0;
  private readonly maxBytesPerWindow: number | null;
  private readonly maxKeys: number;

  constructor(
    private readonly maxMessages: number,
    private readonly windowMs: number,
    options: { maxBytesPerSecond?: number; maxKeys?: number } = {},
  ) {
    this.maxBytesPerWindow = options.maxBytesPerSecond === undefined
      ? null
      : Math.ceil(options.maxBytesPerSecond * (windowMs / 1000));
    this.maxKeys = options.maxKeys ?? 2_000;
  }

  check(key: string, messageBytes = 0): boolean {
    this.callCount += 1;
    if (this.callCount % 100 === 0) this.cleanup();

    const now = Date.now();
    const limit = this.limits.get(key);
    const byteBudget = this.maxBytesPerWindow;

    if (!limit || now - limit.windowStart >= this.windowMs) {
      if (byteBudget !== null && messageBytes > byteBudget) return false;
      if (!limit && this.limits.size >= this.maxKeys) {
        this.cleanup(1, now);
        while (this.limits.size >= this.maxKeys) {
          const oldest = this.limits.keys().next().value;
          if (oldest === undefined) break;
          this.limits.delete(oldest);
        }
      } else if (limit) {
        this.limits.delete(key);
      }
      this.limits.set(key, { count: 1, bytes: messageBytes, windowStart: now });
      return true;
    }

    if (limit.count >= this.maxMessages || (byteBudget !== null && limit.bytes + messageBytes > byteBudget)) {
      this.limits.delete(key);
      this.limits.set(key, limit);
      return false;
    }
    this.limits.delete(key);
    limit.count += 1;
    limit.bytes += messageBytes;
    this.limits.set(key, limit);
    return true;
  }

  private cleanup(staleMultiplier = 3, now = Date.now()): void {
    const threshold = this.windowMs * staleMultiplier;
    for (const [key, limit] of this.limits) {
      if (now - limit.windowStart > threshold) this.limits.delete(key);
    }
  }
}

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
        needsFullRecalc = true;
        break;
      }
      case "page.reorder":
        break;
    }
  }

  if (needsFullRecalc) return estimateJsonBytes(nextDoc);
  return Math.max(64, prevBytes + delta);
}

export function authorityClaimForToken(claims: WhiteboardJWTClaims): AuthorityClaim {
  return {
    sub: claims.sub,
    role: claims.role,
    connectionId: claims.connectionId,
    grantPrincipalKey: whiteboardGrantPrincipalKey(claims.grantPrincipal),
    capabilities: { ...claims.capabilities },
    service: claims.service,
    documentId: claims.documentId,
    ...(claims.service !== "solo" ? { meetingId: claims.meetingId } : {}),
  };
}

function authorityClaimForSession(session: WhiteboardSessionAttachment): AuthorityClaim {
  return {
    sub: session.userId,
    role: session.role,
    connectionId: session.connectionId,
    grantPrincipalKey: session.principalKey,
    capabilities: { ...session.capabilities },
    service: session.service,
    documentId: session.documentId,
    ...(session.meetingId !== undefined ? { meetingId: session.meetingId } : {}),
  };
}

function extractOversizedClientOpId(raw: string): string | null {
  const head = raw.slice(0, 512);
  if (!/"type"\s*:\s*"op"/.test(head)) return null;
  const match = /"clientOpId"\s*:\s*"([^"\\]{1,128})"/.exec(head);
  return match?.[1] ?? null;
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
    const added: Array<{ id: ElementId; author: ShapeAuthor }> = [];
    const removed: ElementId[] = [];
    const subs = op.op === "batch" ? op.ops : [op];
    for (const sub of subs) {
      if (sub.op === "element.delete") {
        for (const id of sub.elementIds) {
          const prev = Object.hasOwn(prevDoc.elements, id) ? prevDoc.elements[id] : undefined;
          if (prev?.createdBy && !Object.hasOwn(nextDoc.elements, id)) {
            this.deletedAuthors.delete(id);
            this.deletedAuthors.set(id, prev.createdBy);
            added.push({ id, author: prev.createdBy });
          }
        }
      } else if (sub.op === "page.clear" || sub.op === "page.delete") {
        for (const [id, prev] of Object.entries(prevDoc.elements)) {
          if (prev.pageId === sub.pageId && prev.createdBy && !Object.hasOwn(nextDoc.elements, id)) {
            this.deletedAuthors.delete(id);
            this.deletedAuthors.set(id, prev.createdBy);
            added.push({ id, author: prev.createdBy });
          }
        }
      } else if (sub.op === "element.upsert" && Object.hasOwn(nextDoc.elements, sub.element.id)) {
        if (this.deletedAuthors.delete(sub.element.id)) {
          removed.push(sub.element.id);
        }
      }
    }
    while (this.deletedAuthors.size > MAX_LOCAL_OP_HISTORY) {
      const oldest = this.deletedAuthors.keys().next().value;
      if (oldest === undefined) break;
      this.deletedAuthors.delete(oldest);
    }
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
    let verdicts: Awaited<ReturnType<typeof validateRoomAuthorityClaims>>;
    try {
      verdicts = await validateRoomAuthorityClaims(
        createDb(this.env.DB),
        syncRoomId,
        entries.map((e) => e.claim),
      );
    } catch (error) {
      logWarn(`[whiteboard-do ${this.roomId}] authority check failed`, error);
      if (Date.now() - this.lastAuthoritySuccessAt > AUTHORITY_STALE_ALLOW_MS) {
        for (const [ws, session] of this.sessions) {
          session.writesSuspended = true;
          this.persistSession(ws, session);
        }
      }
      return;
    }

    this.lastAuthoritySuccessAt = Date.now();
    this.store?.setLastAuthoritySuccessAt(this.lastAuthoritySuccessAt);
    const evictedSessionIds: string[] = [];
    for (let i = 0; i < entries.length; i += 1) {
      const verdict = verdicts[i];
      const groupSessions = entries[i].sessions;
      if (verdict === "active") {
        for (const { ws, session, epoch } of groupSessions) {
          if (session.authorityEpoch === epoch && session.writesSuspended) {
            session.writesSuspended = false;
            this.persistSession(ws, session);
          }
        }
      } else if (verdict === "refresh") {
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

  async executeCommand<C extends SyncCommandName>(
    name: C,
    rawReq: SyncCommandRequest<C>,
  ): Promise<SyncCommandResult<C>> {
    const parsed = parseSyncCommandRequest(name, rawReq);
    if ("ok" in parsed && parsed.ok === false) {
      return parsed;
    }
    const req = parsed;
    return this.runSerialized(async (): Promise<SyncCommandResult<SyncCommandName>> => {
      switch (name) {
        case "open":
          return this.cmdOpen(req as SyncCommandRequest<"open">);
        case "updatePermissions":
          return this.cmdUpdatePermissions(req as SyncCommandRequest<"updatePermissions">);
        case "capture":
          return this.cmdCapture(req as SyncCommandRequest<"capture">);
        case "restore":
          return this.cmdRestore(req as SyncCommandRequest<"restore">);
        case "seed":
          return this.cmdSeed(req as SyncCommandRequest<"seed">);
        case "purge":
          return this.cmdPurge(req as SyncCommandRequest<"purge">);
        case "refreshAuthority":
          return this.cmdRefreshAuthority(req as SyncCommandRequest<"refreshAuthority">);
        case "pageAdd":
          return this.cmdPageAdd(req as SyncCommandRequest<"pageAdd">);
        case "insertPdfPages":
          return this.cmdInsertPdfPages(req as SyncCommandRequest<"insertPdfPages">);
        case "applyOps":
          return this.cmdApplyOps(req as SyncCommandRequest<"applyOps">);
        case "navigationControllerSet":
          return this.cmdNavControllerSet(req as SyncCommandRequest<"navigationControllerSet">);
        case "navigationControllerRelease":
          return this.cmdNavControllerRelease(req as SyncCommandRequest<"navigationControllerRelease">);
      }
    }) as Promise<SyncCommandResult<C>>;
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

  private async writeSnapshotObject(
    key: string,
    document: BoardDocument,
    seq: number,
  ): Promise<SnapshotMeta> {
    const json = JSON.stringify(document);
    const bytes = UTF8_ENCODER.encode(json);
    const hash = await computeBoardContentHash(document);
    const assetKeys = extractBoardAssetKeys(document);
    await this.env.R2_BUCKET.put(key, bytes, {
      httpMetadata: { contentType: "application/json" },
      customMetadata: {
        [SNAPSHOT_METADATA.hash]: hash,
        [SNAPSHOT_METADATA.documentClock]: String(seq),
      },
    });
    return { key, hash, documentClock: seq, size: bytes.byteLength, assetKeys };
  }

  private async cmdOpen(req: SyncCommandRequest<"open">): Promise<SyncCommandResult<"open">> {
    const err = await this.prepareCommand(req.whiteboardRoomId, req.whiteboardId);
    if (err) return err;
    const cached = this.store!.getCommandResult<SyncCommandResult<"open">>(req.commandId);
    if (cached) return cached;
    if (req.startBefore !== undefined && Date.now() > req.startBefore) {
      return syncCommandFailure("expired", "Command expired before start");
    }
    const status = this._seq === 0 && this._document.pages.length === 1 ? "initialized" : "already_initialized";
    if (req.meetingId) {
      const initialPageId = this._document.nav.pageId ?? this._document.pages[0]?.id;
      if (initialPageId) {
        this.store!.recordMeetingPage(req.meetingId, initialPageId, "presented");
      }
    }
    const result: SyncCommandResult<"open"> = { ok: true, status };
    this.store!.saveCommandResult(req.commandId, result);
    return result;
  }

  private async cmdUpdatePermissions(
    req: SyncCommandRequest<"updatePermissions">,
  ): Promise<SyncCommandResult<"updatePermissions">> {
    if (this.sessions.size === 0 && this.runtime.getWebSockets().length === 0) {
      return { ok: true, status: "not_resident", updatedSessions: 0 };
    }
    await this.ensureSessionsLoaded(req.whiteboardRoomId);
    let updated = 0;
    for (const [ws, session] of this.sessions) {
      if (session.service !== "meeting") continue;
      if (session.meetingId !== req.meetingId) continue;
      if (session.principalKey !== req.principalKey) continue;
      session.capabilities = { ...req.capabilities };
      session.writesSuspended = false;
      session.authorityEpoch += 1;
      this.persistSession(ws, session);
      updated += 1;
      if (session.welcomed) {
        this.sendMessage(ws, { type: "permissions", capabilities: session.capabilities });
      }
    }
    if (updated > 0) this.broadcastRoomState();
    return { ok: true, status: "updated", updatedSessions: updated };
  }

  private async cmdCapture(req: SyncCommandRequest<"capture">): Promise<SyncCommandResult<"capture">> {
    const err = await this.prepareCommand(req.whiteboardRoomId, req.whiteboardId);
    if (err) return err;
    const cached = this.store!.getCommandResult<SyncCommandResult<"capture">>(req.commandId);
    if (cached) return cached;

    const touchedPagesReceiptKey = `${req.commandId}:pages`;
    const existingObj = await this.env.R2_BUCKET.get(req.toKey);
    if (existingObj) {
      const bodyBytes = new Uint8Array(await existingObj.arrayBuffer());
      const validated = validateBoardDocument(new TextDecoder().decode(bodyBytes));
      if (validated.ok) {
        const hash = await computeBoardContentHash(validated.document);
        const recoveredPages = req.meetingId
          ? (this.store!.getCommandResult<TouchedMeetingPage[]>(touchedPagesReceiptKey)
              ?? this.store!.readMeetingPages(req.meetingId))
          : undefined;
        const result: SyncCommandResult<"capture"> = {
          ok: true,
          copy: {
            key: req.toKey,
            hash,
            documentClock: Number(existingObj.customMetadata?.[SNAPSHOT_METADATA.documentClock] ?? this._seq),
            size: bodyBytes.byteLength,
            assetKeys: extractBoardAssetKeys(validated.document),
          },
          ...(recoveredPages !== undefined ? { touchedPages: recoveredPages } : {}),
        };
        this.store!.saveCommandResult(req.commandId, result);
        return result;
      }
    }

    if (req.startBefore !== undefined && Date.now() > req.startBefore) {
      return syncCommandFailure("expired", "Capture expired before start");
    }

    const touchedPages = req.meetingId ? this.store!.readMeetingPages(req.meetingId) : undefined;
    if (touchedPages !== undefined) {
      this.store!.saveCommandResult(touchedPagesReceiptKey, touchedPages);
    }
    const copy = await this.writeSnapshotObject(req.toKey, this._document, this._seq);
    const result: SyncCommandResult<"capture"> = {
      ok: true,
      copy,
      ...(touchedPages !== undefined ? { touchedPages } : {}),
    };
    this.store!.saveCommandResult(req.commandId, result);
    return result;
  }

  private async cmdRestore(req: SyncCommandRequest<"restore">): Promise<SyncCommandResult<"restore">> {
    const err = await this.prepareCommand(req.whiteboardRoomId, req.whiteboardId);
    if (err) return err;
    const cached = this.store!.getCommandResult<SyncCommandResult<"restore">>(req.commandId);
    if (cached) return cached;
    if (req.startBefore !== undefined && Date.now() > req.startBefore) {
      return syncCommandFailure("expired", "Restore expired before start");
    }

    const sourceObj = await this.env.R2_BUCKET.get(req.sourceKey);
    if (!sourceObj) return syncCommandFailure("not_found", "Restore snapshot not found");
    const validated = validateBoardDocument(await sourceObj.text());
    if (!validated.ok) return syncCommandFailure("invalid", validated.message);

    const target = validated.document;
    const targetHash = await computeBoardContentHash(target);
    const checkSeq = this._seq;
    const same = await computeBoardContentHash(this._document) === targetHash;
    if (same && this._seq === checkSeq) {
      const result = { ok: true, restorePoint: null } as const;
      this.store!.saveCommandResult(req.commandId, result);
      return result;
    }

    // Fence client ops while persisting the immutable pre-restore backup to R2
    // FIRST, then atomically replace DO SQLite and record the command receipt
    // in one transactionSync. If R2 fails or the DO evicts mid-flight, SQLite
    // still holds the original document and nothing is lost.
    this.restoring = true;
    try {
      const prevSeq = this._seq;
      const prevDocument = this._document;
      const restorePoint = await this.writeSnapshotObject(req.restorePointKey, prevDocument, prevSeq);
      const result = { ok: true, restorePoint } as const;
      if (!this.replaceIfCurrent(prevSeq, target, { commandId: req.commandId, result })) {
        return syncCommandFailure("conflict", "Board changed during restore");
      }
      return result;
    } finally {
      this.restoring = false;
    }
  }

  private async cmdSeed(req: SyncCommandRequest<"seed">): Promise<SyncCommandResult<"seed">> {
    const err = await this.prepareCommand(req.whiteboardRoomId, req.whiteboardId);
    if (err) return err;
    const cached = this.store!.getCommandResult<SyncCommandResult<"seed">>(req.commandId);
    if (cached) return cached;
    if (req.startBefore !== undefined && Date.now() > req.startBefore) {
      return syncCommandFailure("expired", "Seed expired before start");
    }
    if (this._seq > 0) {
      return syncCommandFailure("conflict", "Target room already initialized");
    }

    let sourceDoc = createEmptyBoardDocument();
    if ("key" in req.source) {
      const obj = await this.env.R2_BUCKET.get(req.source.key);
      if (!obj) return syncCommandFailure("not_found", "Seed snapshot not found");
      const validated = validateBoardDocument(await obj.text());
      if (!validated.ok) return syncCommandFailure("invalid", validated.message);
      sourceDoc = validated.document;
    } else if (req.source.whiteboardRoomId === req.whiteboardRoomId) {
      sourceDoc = structuredClone(this._document);
    } else {
      sourceDoc = await this.runtime.fetchRoomDocument(req.source.whiteboardRoomId);
    }

    const result = { ok: true, assetKeys: extractBoardAssetKeys(sourceDoc) } as const;
    if (!this.replaceIfCurrent(0, sourceDoc, { commandId: req.commandId, result })) {
      return syncCommandFailure("conflict", "Target room changed during seed");
    }
    return result;
  }

  private async cmdPurge(req: SyncCommandRequest<"purge">): Promise<SyncCommandResult<"purge">> {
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
        await purgeLegacyRoomFromR2(this.env.R2_BUCKET, req.whiteboardRoomId);
      }
      return { ok: true, status: "purged" };
    } finally {
      this.purging = false;
    }
  }

  private async cmdRefreshAuthority(
    req: SyncCommandRequest<"refreshAuthority">,
  ): Promise<SyncCommandResult<"refreshAuthority">> {
    if (this.sessions.size === 0 && this.runtime.getWebSockets().length === 0) {
      return { ok: true, status: "not_resident" };
    }
    await this.ensureSessionsLoaded(req.whiteboardRoomId);
    const shouldSuspend = req.suspendWrites ?? Boolean(req.principalKey);
    if (shouldSuspend && (req.meetingId || req.principalKey)) {
      for (const [ws, session] of this.sessions) {
        const matchesMeeting = req.meetingId === undefined
          || ((session.service === "meeting" || session.service === "recorder") && session.meetingId === req.meetingId);
        const matchesPrincipal = req.principalKey === undefined
          || session.principalKey === req.principalKey;
        if (matchesMeeting && matchesPrincipal) {
          session.writesSuspended = true;
          session.authorityEpoch += 1;
          this.persistSession(ws, session);
        }
      }
    }
    await this.revalidateAuthority();
    await this.scheduleAuthorityAlarmIfNeeded();
    return { ok: true, status: "scheduled" };
  }

  private async cmdPageAdd(req: SyncCommandRequest<"pageAdd">): Promise<SyncCommandResult<"pageAdd">> {
    const err = await this.prepareCommand(req.whiteboardRoomId);
    if (err) return err;
    const currentPages = this._document.pages;
    if (currentPages.length >= WHITEBOARD_CONFIG.MAX_PAGES) {
      return syncCommandFailure("too_large", `Maximum of ${WHITEBOARD_CONFIG.MAX_PAGES} pages reached`);
    }
    const insertIndex = req.afterPageNumber !== undefined
      ? Math.max(0, Math.min(Math.floor(req.afterPageNumber), currentPages.length))
      : currentPages.length;
    const pageNumber = insertIndex + 1;
    const pageId = `page_${crypto.randomUUID().slice(0, 12)}`;
    const templateBg = currentPages[Math.max(0, insertIndex - 1)]?.background ?? "white";
    const page: PageRecord = createPageRecord({
      id: pageId,
      name: `Page ${pageNumber}`,
      background: templateBg,
    });

    const ops: AtomicBoardOp[] = [{ op: "page.insert", page, index: insertIndex }];
    if (this._navControllerUserId === req.userId || this._document.nav.presenterId === req.userId) {
      ops.push({ op: "nav.set", pageId });
    }

    const applied = this.commit(
      ops.length === 1 ? ops[0] : { op: "batch", ops },
      { userId: req.userId, userName: "", trustAuthorship: true },
      { meetingId: req.meetingId },
    );
    if (!applied.ok) {
      return syncCommandFailure(applied.reason === "room_too_large" ? "too_large" : "conflict", applied.message);
    }
    return { ok: true, status: "page_added", page: { pageId, pageNumber } };
  }

  private async cmdInsertPdfPages(
    req: SyncCommandRequest<"insertPdfPages">,
  ): Promise<SyncCommandResult<"insertPdfPages">> {
    const err = await this.prepareCommand(req.whiteboardRoomId, req.whiteboardId);
    if (err) return err;
    const cached = this.store!.getCommandResult<SyncCommandResult<"insertPdfPages">>(req.commandId);
    if (cached) return cached;
    if (req.startBefore !== undefined && Date.now() > req.startBefore) {
      return syncCommandFailure("expired", "PDF page insert expired");
    }
    const currentPages = this._document.pages;
    if (currentPages.length + req.pages.length > WHITEBOARD_CONFIG.MAX_PAGES) {
      return syncCommandFailure("too_large", `Cannot exceed ${WHITEBOARD_CONFIG.MAX_PAGES} pages`);
    }

    let insertIndex = req.afterPageNumber !== undefined
      ? Math.max(0, Math.min(Math.floor(req.afterPageNumber), currentPages.length))
      : currentPages.length;
    const firstPageNumber = insertIndex + 1;
    const insertedPageIds: string[] = [];
    const ops: AtomicBoardOp[] = [];

    for (const spec of req.pages) {
      const pageId = `page_${crypto.randomUUID().slice(0, 12)}`;
      const assetId = `asset_${crypto.randomUUID().slice(0, 12)}`;
      const elementId = `img_${crypto.randomUUID().slice(0, 12)}`;
      insertedPageIds.push(pageId);

      const aspect = spec.height / spec.width;
      const pageW = WHITEBOARD_CONFIG.PAGE_WIDTH;
      const pageH = Math.max(
        WHITEBOARD_CONFIG.MIN_PAGE_DIMENSION,
        Math.min(WHITEBOARD_CONFIG.MAX_PAGE_DIMENSION, Math.round(pageW * aspect)),
      );

      const page = createPageRecord({
        id: pageId,
        name: `Page ${insertIndex + 1}`,
        width: pageW,
        height: pageH,
        background: "white",
        ...(spec.fileId
          ? {
              source: {
                fileId: spec.fileId,
                pageNumber: spec.pageNumber,
                ...(spec.importId ? { importId: spec.importId } : {}),
              },
            }
          : {}),
      });

      const img: BoardElement = {
        id: elementId,
        type: "image",
        pageId,
        zIndex: generateKeyBetween(null, null),
        x: 0,
        y: 0,
        w: pageW,
        h: pageH,
        rotation: 0,
        locked: true,
        assetId,
        opacity: 1,
        isPageBackground: true,
      };

      ops.push(
        { op: "page.insert", page, index: insertIndex },
        {
          op: "asset.upsert",
          asset: {
            id: assetId,
            src: buildWhiteboardAssetApiPath(spec.assetKey),
            mimeType: "image/png",
            width: spec.width,
            height: spec.height,
          },
        },
        { op: "element.upsert", element: img },
      );
      insertIndex += 1;
    }

    const result = { ok: true, insertedPageIds, firstPageNumber } as const;
    // Importing a PDF adds source pages; do not pass `meetingId` so unshown
    // imported pages (e.g. upcoming slides or answer keys) aren't marked as
    // edited and leaked into participant handouts before being presented.
    const applied = this.commit(
      { op: "batch", ops },
      { userId: "system:pdf", userName: "PDF Import", trustAuthorship: true },
      { command: { commandId: req.commandId, result } },
    );
    if (!applied.ok) {
      return syncCommandFailure(applied.reason === "room_too_large" ? "too_large" : "conflict", applied.message);
    }
    return result;
  }

  private async cmdApplyOps(req: SyncCommandRequest<"applyOps">): Promise<SyncCommandResult<"applyOps">> {
    const err = await this.prepareCommand(req.whiteboardRoomId, req.whiteboardId);
    if (err) return err;
    if (req.ops.length === 0) {
      return { ok: true, seq: this._seq, changedPageIds: [] };
    }
    const atomicOps: AtomicBoardOp[] = [];
    for (const op of req.ops) {
      if (op.op === "batch") atomicOps.push(...op.ops);
      else atomicOps.push(op);
      if (atomicOps.length > WHITEBOARD_CONFIG.MAX_BATCH_OPS) {
        return syncCommandFailure(
          "too_large",
          `Cannot apply more than ${WHITEBOARD_CONFIG.MAX_BATCH_OPS} atomic operations in one command`,
        );
      }
    }
    const combined = atomicOps.length === 1 ? atomicOps[0] : ({ op: "batch", ops: atomicOps } as const);
    const applied = this.commit(
      combined,
      { userId: req.actorId, userName: req.actorName, trustAuthorship: false },
      { meetingId: req.meetingId },
    );
    if (!applied.ok) {
      return syncCommandFailure(applied.reason === "room_too_large" ? "too_large" : "invalid", applied.message);
    }
    return { ok: true, seq: applied.seq, changedPageIds: applied.changedPageIds };
  }

  private async cmdNavControllerSet(
    req: SyncCommandRequest<"navigationControllerSet">,
  ): Promise<SyncCommandResult<"navigationControllerSet">> {
    await this.ensureLoaded(req.whiteboardRoomId);
    if (this._navControllerUserId !== req.targetUserId) {
      this._navControllerUserId = req.targetUserId;
      this.store!.setNavController(req.targetUserId);
      this.broadcastRoomState();
    }
    return {
      ok: true,
      status: "navigation_controller_set",
      navigationControllerUserId: req.targetUserId,
    };
  }

  private async cmdNavControllerRelease(
    req: SyncCommandRequest<"navigationControllerRelease">,
  ): Promise<SyncCommandResult<"navigationControllerRelease">> {
    await this.ensureLoaded(req.whiteboardRoomId);
    if (this._navControllerUserId !== null) {
      this._navControllerUserId = null;
      this.store!.setNavController(null);
      this.broadcastRoomState();
    }
    return { ok: true, status: "navigation_controller_released" };
  }
}
