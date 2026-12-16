import type {
  BoardDocument,
  BoardElement,
  ElementId,
  PageId,
} from "@orbmeet/whiteboard-core/document";
import type { BoardOp } from "@orbmeet/whiteboard-core/ops";
import type { EphemeralEvent } from "@orbmeet/whiteboard-core/wire";
import type { EraserCursor, LiveLaser, LiveStroke, RemoteCursor } from "./renderer.ts";

const MAX_REMOTE_STROKE_POINTS = 4_096;
const EPHEMERAL_STALE_TTL_MS = 12_000;
const REMOTE_CURSOR_COLORS = ["#2563eb", "#dc2626", "#16a34a", "#9333ea", "#ea580c", "#0891b2"];

interface TransformPatch {
  id: ElementId;
  x: number;
  y: number;
  w?: number;
  h?: number;
  rotation?: number;
  points?: Array<[number, number]>;
}

interface TrackedRemoteStroke {
  sessionId: string;
  updatedAt: number;
  stroke: LiveStroke;
}

interface TrackedRemoteLaser {
  updatedAt: number;
  laser: LiveLaser;
}

interface TrackedRemoteCursor {
  updatedAt: number;
  cursor: RemoteCursor;
}

interface TrackedRemoteTransformPreview {
  pageId: PageId;
  updatedAt: number;
  transforms: Map<ElementId, TransformPatch>;
}

interface TrackedRemoteErasePreview {
  pageId: PageId;
  updatedAt: number;
  elementIds: Set<ElementId>;
}

function colorForUser(userId: string): string {
  let hash = 0;
  for (let i = 0; i < userId.length; i += 1) {
    hash = ((hash << 5) - hash + userId.charCodeAt(i)) | 0;
  }
  return REMOTE_CURSOR_COLORS[Math.abs(hash) % REMOTE_CURSOR_COLORS.length];
}

function applyTransformToElement(el: BoardElement, patch: TransformPatch): BoardElement {
  const next: Record<string, unknown> = {
    ...el,
    x: patch.x,
    y: patch.y,
    ...(patch.w !== undefined ? { w: patch.w } : {}),
    ...(patch.h !== undefined ? { h: patch.h } : {}),
    ...(patch.rotation !== undefined ? { rotation: patch.rotation } : {}),
  };
  if (patch.points !== undefined && el.type === "shape") {
    next.points = patch.points;
  }
  return next as BoardElement;
}

/**
 * Tracks all non-durable board overlays: live strokes, lasers, remote cursors,
 * drag/resize/erase previews, binding highlight, and stale-entry expiry.
 */
export class BoardEphemeralTracker {
  private readonly remoteStrokes = new Map<string, TrackedRemoteStroke>();
  private readonly remoteLasers = new Map<string, TrackedRemoteLaser>();
  private readonly remoteCursors = new Map<string, TrackedRemoteCursor>();
  private readonly localLiveStrokes = new Map<string, LiveStroke>();
  private readonly localPreviewElements = new Map<ElementId, BoardElement>();
  private readonly localErasingIds = new Set<ElementId>();
  private readonly remoteTransformPreviews = new Map<string, TrackedRemoteTransformPreview>();
  private readonly remoteErasePreviews = new Map<string, TrackedRemoteErasePreview>();
  private expiryTimer: ReturnType<typeof setTimeout> | null = null;
  private localLaser: LiveLaser | null = null;
  private eraserCursor: EraserCursor | null = null;
  private bindingHighlight: BoardElement | null = null;

  constructor(
    private readonly getDocument: () => BoardDocument,
    private readonly emitEphemeral: () => void,
  ) {}

  setLocalLiveStroke(stroke: LiveStroke | null, key = "local"): void {
    if (stroke) this.localLiveStrokes.set(key, stroke);
    else this.localLiveStrokes.delete(key);
    this.emitEphemeral();
  }

  setLocalLaser(laser: LiveLaser | null): void {
    this.localLaser = laser;
    this.emitEphemeral();
  }

  setEraserCursor(cursor: EraserCursor | null): void {
    this.eraserCursor = cursor;
    this.emitEphemeral();
  }

  getEraserCursor(): EraserCursor | null {
    return this.eraserCursor;
  }

  setBindingHighlight(target: BoardElement | null): void {
    if (this.bindingHighlight?.id === target?.id) return;
    this.bindingHighlight = target;
    this.emitEphemeral();
  }

  getBindingHighlight(): BoardElement | null {
    return this.bindingHighlight;
  }

  setLocalPreviews(elements: readonly BoardElement[]): void {
    this.localPreviewElements.clear();
    for (const el of elements) {
      this.localPreviewElements.set(el.id, el);
    }
    this.emitEphemeral();
  }

  clearLocalPreviews(): void {
    if (this.localPreviewElements.size === 0) return;
    this.localPreviewElements.clear();
    this.emitEphemeral();
  }

  setLocalErasingIds(ids: readonly ElementId[]): void {
    this.localErasingIds.clear();
    for (const id of ids) this.localErasingIds.add(id);
    this.emitEphemeral();
  }

  clearLocalErasingIds(): void {
    if (this.localErasingIds.size === 0) return;
    this.localErasingIds.clear();
    this.emitEphemeral();
  }

  resetLocal(): void {
    this.localLiveStrokes.clear();
    this.localLaser = null;
    this.localPreviewElements.clear();
    this.localErasingIds.clear();
    this.eraserCursor = null;
    this.bindingHighlight = null;
  }

  getPreviewOverridesForPage(pageId: PageId): Map<ElementId, BoardElement> {
    const now = Date.now();
    const map = new Map<ElementId, BoardElement>();
    const doc = this.getDocument();
    for (const [sid, entry] of this.remoteTransformPreviews) {
      if (now - entry.updatedAt > EPHEMERAL_STALE_TTL_MS) {
        this.remoteTransformPreviews.delete(sid);
        continue;
      }
      if (entry.pageId !== pageId) continue;
      for (const [id, patch] of entry.transforms) {
        const base = doc.elements[id];
        if (base && base.pageId === pageId) {
          map.set(id, applyTransformToElement(base, patch));
        }
      }
    }
    for (const [id, el] of this.localPreviewElements) {
      if (el.pageId === pageId) {
        map.set(id, el);
      }
    }
    return map;
  }

  getHiddenStaticIdsForPage(pageId: PageId): Set<ElementId> {
    const now = Date.now();
    const hidden = new Set<ElementId>();
    const doc = this.getDocument();
    for (const [id, el] of this.localPreviewElements) {
      if (el.pageId === pageId) hidden.add(id);
    }
    for (const id of this.localErasingIds) {
      if (doc.elements[id]?.pageId === pageId) hidden.add(id);
    }
    for (const [sid, entry] of this.remoteTransformPreviews) {
      if (now - entry.updatedAt > EPHEMERAL_STALE_TTL_MS) {
        this.remoteTransformPreviews.delete(sid);
        continue;
      }
      if (entry.pageId !== pageId) continue;
      for (const id of entry.transforms.keys()) hidden.add(id);
    }
    for (const [sid, entry] of this.remoteErasePreviews) {
      if (now - entry.updatedAt > EPHEMERAL_STALE_TTL_MS) {
        this.remoteErasePreviews.delete(sid);
        continue;
      }
      if (entry.pageId !== pageId) continue;
      for (const id of entry.elementIds) hidden.add(id);
    }
    return hidden;
  }

  clearAllRemote(): void {
    const changed =
      this.remoteCursors.size > 0
      || this.remoteLasers.size > 0
      || this.remoteTransformPreviews.size > 0
      || this.remoteErasePreviews.size > 0
      || this.remoteStrokes.size > 0;
    this.remoteCursors.clear();
    this.remoteLasers.clear();
    this.remoteTransformPreviews.clear();
    this.remoteErasePreviews.clear();
    this.remoteStrokes.clear();
    this.clearExpiryTimer();
    if (changed) this.emitEphemeral();
  }

  clearPeer(sessionId: string): void {
    let changed = false;
    if (this.remoteCursors.delete(sessionId)) changed = true;
    if (this.remoteLasers.delete(sessionId)) changed = true;
    if (this.remoteTransformPreviews.delete(sessionId)) changed = true;
    if (this.remoteErasePreviews.delete(sessionId)) changed = true;
    for (const [strokeId, tracked] of this.remoteStrokes) {
      if (tracked.sessionId === sessionId) {
        this.remoteStrokes.delete(strokeId);
        changed = true;
      }
    }
    if (changed) this.emitEphemeral();
  }

  reconcileCommittedOp(op: BoardOp): void {
    const subs = op.op === "batch" ? op.ops : [op];
    let changed = false;
    const touchedIds = new Set<ElementId>();
    const clearedPages = new Set<PageId>();
    for (const sub of subs) {
      if (sub.op === "element.upsert") {
        if (this.remoteStrokes.delete(sub.element.id)) changed = true;
        touchedIds.add(sub.element.id);
      } else if (sub.op === "element.patch") {
        touchedIds.add(sub.elementId);
      } else if (sub.op === "element.delete") {
        for (const id of sub.elementIds) touchedIds.add(id);
      } else if (sub.op === "page.clear" || sub.op === "page.delete") {
        clearedPages.add(sub.pageId);
      }
    }
    if (touchedIds.size > 0 || clearedPages.size > 0) {
      for (const [sid, entry] of this.remoteTransformPreviews) {
        if (clearedPages.has(entry.pageId)) {
          this.remoteTransformPreviews.delete(sid);
          changed = true;
          continue;
        }
        for (const id of touchedIds) {
          if (entry.transforms.delete(id)) changed = true;
        }
        if (entry.transforms.size === 0) {
          this.remoteTransformPreviews.delete(sid);
        }
      }
      for (const [sid, entry] of this.remoteErasePreviews) {
        if (clearedPages.has(entry.pageId)) {
          this.remoteErasePreviews.delete(sid);
          changed = true;
          continue;
        }
        for (const id of touchedIds) {
          if (entry.elementIds.delete(id)) changed = true;
        }
        if (entry.elementIds.size === 0) {
          this.remoteErasePreviews.delete(sid);
        }
      }
    }
    if (changed) this.emitEphemeral();
  }

  applyRemote(
    sessionId: string,
    userId: string,
    userName: string,
    event: EphemeralEvent,
  ): void {
    const now = Date.now();
    switch (event.kind) {
      case "presenter.view":
        // Camera follow is handled directly by SyncedWhiteboard; keep remote cursor state untouched.
        break;
      case "presence":
        if (event.active && event.cursor) {
          this.remoteCursors.set(sessionId, {
            updatedAt: now,
            cursor: {
              sessionId,
              userId,
              userName,
              pageId: event.pageId,
              x: event.cursor.x,
              y: event.cursor.y,
              color: colorForUser(userId),
            },
          });
        } else {
          this.remoteCursors.delete(sessionId);
        }
        this.emitEphemeral();
        break;
      case "laser":
        if (event.active && event.points.length > 0) {
          this.remoteLasers.set(sessionId, {
            updatedAt: now,
            laser: {
              sessionId,
              pageId: event.pageId,
              color: event.color ?? "#ef4444",
              points: event.points,
            },
          });
        } else {
          this.remoteLasers.delete(sessionId);
        }
        this.emitEphemeral();
        break;
      case "stroke.start":
        this.remoteStrokes.set(event.strokeId, {
          sessionId,
          updatedAt: now,
          stroke: {
            strokeId: event.strokeId,
            pageId: event.pageId,
            tool: event.tool,
            color: event.color,
            size: event.size,
            opacity: event.opacity,
            points: [event.point],
          },
        });
        this.emitEphemeral();
        break;
      case "stroke.points": {
        const existing = this.remoteStrokes.get(event.strokeId);
        if (existing && existing.sessionId === sessionId) {
          const remaining = MAX_REMOTE_STROKE_POINTS - existing.stroke.points.length;
          if (remaining > 0) {
            existing.stroke.points.push(...event.points.slice(0, remaining));
          }
          existing.updatedAt = now;
          this.emitEphemeral();
        }
        break;
      }
      case "stroke.end": {
        const existing = this.remoteStrokes.get(event.strokeId);
        if (existing && existing.sessionId === sessionId) {
          this.remoteStrokes.delete(event.strokeId);
          this.emitEphemeral();
        }
        break;
      }
      case "transform.preview":
        if (event.active && event.transforms.length > 0) {
          const map = new Map<ElementId, TransformPatch>();
          for (const t of event.transforms) map.set(t.id, t);
          this.remoteTransformPreviews.set(sessionId, { pageId: event.pageId, updatedAt: now, transforms: map });
        } else {
          this.remoteTransformPreviews.delete(sessionId);
        }
        this.scheduleExpiryCheck();
        this.emitEphemeral();
        break;
      case "erase.preview":
        if (event.active && event.elementIds.length > 0) {
          this.remoteErasePreviews.set(sessionId, {
            pageId: event.pageId,
            updatedAt: now,
            elementIds: new Set(event.elementIds),
          });
        } else {
          this.remoteErasePreviews.delete(sessionId);
        }
        this.scheduleExpiryCheck();
        this.emitEphemeral();
        break;
    }
  }

  getLiveStrokesForPage(pageId: PageId): LiveStroke[] {
    const now = Date.now();
    const out: LiveStroke[] = [];
    for (const [id, entry] of this.remoteStrokes) {
      if (now - entry.updatedAt > EPHEMERAL_STALE_TTL_MS) {
        this.remoteStrokes.delete(id);
        continue;
      }
      if (entry.stroke.pageId === pageId) out.push(entry.stroke);
    }
    for (const s of this.localLiveStrokes.values()) if (s.pageId === pageId) out.push(s);
    return out;
  }

  getLiveLasersForPage(pageId: PageId): LiveLaser[] {
    const now = Date.now();
    const out: LiveLaser[] = [];
    for (const [sid, entry] of this.remoteLasers) {
      if (now - entry.updatedAt > EPHEMERAL_STALE_TTL_MS) {
        this.remoteLasers.delete(sid);
        continue;
      }
      if (entry.laser.pageId === pageId) out.push(entry.laser);
    }
    if (this.localLaser && this.localLaser.pageId === pageId) out.push(this.localLaser);
    return out;
  }

  getRemoteCursorsForPage(pageId: PageId): RemoteCursor[] {
    const now = Date.now();
    const out: RemoteCursor[] = [];
    for (const [sid, entry] of this.remoteCursors) {
      if (now - entry.updatedAt > EPHEMERAL_STALE_TTL_MS) {
        this.remoteCursors.delete(sid);
        continue;
      }
      if (entry.cursor.pageId === pageId) out.push(entry.cursor);
    }
    return out;
  }

  private clearExpiryTimer(): void {
    if (this.expiryTimer !== null) {
      clearTimeout(this.expiryTimer);
      this.expiryTimer = null;
    }
  }

  private scheduleExpiryCheck(): void {
    this.clearExpiryTimer();
    let earliest = Number.POSITIVE_INFINITY;
    for (const entry of this.remoteTransformPreviews.values()) earliest = Math.min(earliest, entry.updatedAt);
    for (const entry of this.remoteErasePreviews.values()) earliest = Math.min(earliest, entry.updatedAt);
    for (const entry of this.remoteStrokes.values()) earliest = Math.min(earliest, entry.updatedAt);
    for (const entry of this.remoteLasers.values()) earliest = Math.min(earliest, entry.updatedAt);
    if (!Number.isFinite(earliest)) return;
    const delayMs = Math.max(50, earliest + EPHEMERAL_STALE_TTL_MS - Date.now() + 25);
    this.expiryTimer = setTimeout(() => {
      this.expiryTimer = null;
      const now = Date.now();
      let pruned = false;
      for (const [sid, entry] of this.remoteTransformPreviews) {
        if (now - entry.updatedAt > EPHEMERAL_STALE_TTL_MS) {
          this.remoteTransformPreviews.delete(sid);
          pruned = true;
        }
      }
      for (const [sid, entry] of this.remoteErasePreviews) {
        if (now - entry.updatedAt > EPHEMERAL_STALE_TTL_MS) {
          this.remoteErasePreviews.delete(sid);
          pruned = true;
        }
      }
      for (const [id, entry] of this.remoteStrokes) {
        if (now - entry.updatedAt > EPHEMERAL_STALE_TTL_MS) {
          this.remoteStrokes.delete(id);
          pruned = true;
        }
      }
      for (const [sid, entry] of this.remoteLasers) {
        if (now - entry.updatedAt > EPHEMERAL_STALE_TTL_MS) {
          this.remoteLasers.delete(sid);
          pruned = true;
        }
      }
      if (pruned) this.emitEphemeral();
      this.scheduleExpiryCheck();
    }, delayMs);
  }
}
