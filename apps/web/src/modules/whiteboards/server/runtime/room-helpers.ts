import { WHITEBOARD_CONFIG } from "@orbmeet/whiteboard-core/config";
import type { BoardDocument, ElementId } from "@orbmeet/whiteboard-core/document";
import { estimateJsonBytes, type AtomicBoardOp, type BoardOp } from "@orbmeet/whiteboard-core/ops";
import type { ShapeAuthor } from "@orbmeet/whiteboard-core/shape-author";
import type { AuthorityClaim } from "@orbmeet/whiteboard-core/sync-commands";
import { whiteboardGrantPrincipalKey } from "@orbmeet/whiteboard-core/whiteboard-grant-principal";
import type {
  WhiteboardCapabilities,
  WhiteboardJWTClaims,
  WhiteboardService,
} from "@orbmeet/whiteboard-core/whiteboard-jwt";
import type { ConnectedParticipant, WhiteboardRoomState } from "@orbmeet/whiteboard-core/wire";
import { MAX_LOCAL_OP_HISTORY } from "./room-store.server";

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

/** Hibernation-safe sliding-window limiter (no background timers). */
export class SlidingRateLimiter {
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

export function computeNextBytesIncremental(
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

export function authorityClaimForSession(session: WhiteboardSessionAttachment): AuthorityClaim {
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

export function extractOversizedClientOpId(raw: string): string | null {
  const head = raw.slice(0, 512);
  if (!/"type"\s*:\s*"op"/.test(head)) return null;
  const match = /"clientOpId"\s*:\s*"([^"\\]{1,128})"/.exec(head);
  return match?.[1] ?? null;
}

export function trackDeletedAuthors(
  deletedAuthors: Map<ElementId, ShapeAuthor>,
  prevDoc: BoardDocument,
  nextDoc: BoardDocument,
  op: BoardOp,
): { added: Array<{ id: ElementId; author: ShapeAuthor }>; removed: ElementId[] } {
  const added: Array<{ id: ElementId; author: ShapeAuthor }> = [];
  const removed: ElementId[] = [];
  const subs = op.op === "batch" ? op.ops : [op];
  for (const sub of subs) {
    if (sub.op === "element.delete") {
      for (const id of sub.elementIds) {
        const prev = Object.hasOwn(prevDoc.elements, id) ? prevDoc.elements[id] : undefined;
        if (prev?.createdBy && !Object.hasOwn(nextDoc.elements, id)) {
          deletedAuthors.delete(id);
          deletedAuthors.set(id, prev.createdBy);
          added.push({ id, author: prev.createdBy });
        }
      }
    } else if (sub.op === "page.clear" || sub.op === "page.delete") {
      for (const [id, prev] of Object.entries(prevDoc.elements)) {
        if (prev.pageId === sub.pageId && prev.createdBy && !Object.hasOwn(nextDoc.elements, id)) {
          deletedAuthors.delete(id);
          deletedAuthors.set(id, prev.createdBy);
          added.push({ id, author: prev.createdBy });
        }
      }
    } else if (sub.op === "element.upsert" && Object.hasOwn(nextDoc.elements, sub.element.id)) {
      if (deletedAuthors.delete(sub.element.id)) {
        removed.push(sub.element.id);
      }
    }
  }
  while (deletedAuthors.size > MAX_LOCAL_OP_HISTORY) {
    const oldest = deletedAuthors.keys().next().value;
    if (oldest === undefined) break;
    deletedAuthors.delete(oldest);
  }
  return { added, removed };
}

export function buildWhiteboardRoomState(
  forSession: WhiteboardSessionAttachment,
  sessions: Iterable<WhiteboardSessionAttachment>,
  navigationControllerUserId: string | null,
  roomSizeBytes: number,
): WhiteboardRoomState {
  const base: WhiteboardRoomState = {
    navigationControllerUserId,
    roomSizeBytes,
    roomSizeLimitBytes: WHITEBOARD_CONFIG.MAX_ROOM_WRITE_BYTES,
    roomSizeExceeded: roomSizeBytes >= WHITEBOARD_CONFIG.MAX_ROOM_WRITE_BYTES,
  };
  if (forSession.capabilities.canManageWhiteboard) {
    const byPrincipal = new Map<string, ConnectedParticipant>();
    for (const s of sessions) {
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
