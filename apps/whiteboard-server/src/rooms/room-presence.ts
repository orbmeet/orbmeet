import { WHITEBOARD_CONFIG } from "@orbmeet/whiteboard-core/config";
import type { PresenceOp } from "./room-message-guard.ts";

const { MAX_PRESENCE_MESSAGE_BYTES } = WHITEBOARD_CONFIG;
const MAX_RETAINED_PRESENCE_BYTES = 32 * 1024;

/**
 * Hard memory ceiling on a single session's untrimmed `believed` presence
 * (including `selectedShapeIds`, `scribbles`, and `brush`). Large legitimate
 * selections (e.g. Ctrl+A across hundreds of shapes) exceed
 * `MAX_RETAINED_PRESENCE_BYTES` (32 KiB) and are trimmed before forwarding to
 * peers, while non-trimmable bloat still trips `MAX_RETAINED_PRESENCE_BYTES`.
 */
const MAX_BELIEVED_PRESENCE_BYTES = 512 * 1024;

interface SessionPresence {
  /** The presence this session believes it has pushed: its last put, with every patch since applied. */
  believed: Record<string, unknown>;
  /**
   * Running upper bound on `byteLength(["put", believed])`. Reset to exact
   * whenever a put lands or the bound crosses `MAX_RETAINED_PRESENCE_BYTES`,
   * avoiding full-record `JSON.stringify` on every 60 Hz cursor patch.
   */
  believedBytesBound: number;
  /** Whether peers hold exactly `believed`. While not, the next update forwards a whole `put`. */
  inStep: boolean;
}

function byteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function trimPresence(record: Record<string, unknown>): Record<string, unknown> {
  return { ...record, selectedShapeIds: [], scribbles: [], brush: null };
}

/**
 * Apply a validated tldraw object diff (`put`, `delete`, `append`, `patch`) to
 * a plain JSON object or array, matching `@tldraw/sync-core`'s semantics
 * without depending on its `@internal` exports.
 */
function applyObjectDiff(
  target: unknown,
  diff: Record<string, unknown>,
): unknown {
  if (!target || typeof target !== "object") return target;
  const isArray = Array.isArray(target);
  const next: Record<string, unknown> | unknown[] = isArray ? [...target] : { ...(target as Record<string, unknown>) };

  for (const [key, rawOp] of Object.entries(diff)) {
    if (!Array.isArray(rawOp) || rawOp.length === 0) continue;
    const kind = rawOp[0];
    const current = isArray ? (target as unknown[])[Number(key)] : (target as Record<string, unknown>)[key];

    switch (kind) {
      case "put": {
        if (isArray) (next as unknown[])[Number(key)] = rawOp[1];
        else (next as Record<string, unknown>)[key] = rawOp[1];
        break;
      }
      case "delete": {
        if (!isArray) delete (next as Record<string, unknown>)[key];
        break;
      }
      case "append": {
        const value = rawOp[1];
        const offset = rawOp[2];
        if (Array.isArray(current) && Array.isArray(value) && current.length === offset) {
          const appended = [...current, ...value];
          if (isArray) (next as unknown[])[Number(key)] = appended;
          else (next as Record<string, unknown>)[key] = appended;
        } else if (typeof current === "string" && typeof value === "string" && current.length === offset) {
          const appended = current + value;
          if (isArray) (next as unknown[])[Number(key)] = appended;
          else (next as Record<string, unknown>)[key] = appended;
        }
        break;
      }
      case "patch": {
        if (current && typeof current === "object" && rawOp[1] && typeof rawOp[1] === "object") {
          const patched = applyObjectDiff(current, rawOp[1] as Record<string, unknown>);
          if (isArray) (next as unknown[])[Number(key)] = patched;
          else (next as Record<string, unknown>)[key] = patched;
        }
        break;
      }
    }
  }

  return next;
}

/**
 * Per-session presence state kept in sync with what each client believes it
 * pushed. Enables accurate patch validation against live array lengths,
 * bounded retained presence memory, and graceful trimming of oversized
 * selections (`Ctrl+A`) on both `put` and `patch` without desyncing peers.
 */
export class RoomPresenceState {
  private readonly sessions = new Map<string, SessionPresence>();

  getBelieved(tldrawSessionId: string): Record<string, unknown> | undefined {
    return this.sessions.get(tldrawSessionId)?.believed;
  }

  deleteSession(tldrawSessionId: string): void {
    this.sessions.delete(tldrawSessionId);
  }

  clear(): void {
    this.sessions.clear();
  }

  /**
   * Apply a stamped, validated presence op to this session's believed record,
   * enforce retained and per-message byte ceilings, and return the op to
   * forward to `TLSocketRoom` (or `null` when the session exceeded its bounds).
   */
  prepareForward(tldrawSessionId: string, op: PresenceOp): PresenceOp | null {
    const existing = this.sessions.get(tldrawSessionId);
    const opBytes = byteLength(op);
    let nextBelieved: Record<string, unknown>;
    let believedBytes: number;
    let believedExact: boolean;

    if (op[0] === "put") {
      nextBelieved = op[1];
      believedBytes = opBytes;
      believedExact = true;
    } else {
      if (!existing) return null;
      const patched = applyObjectDiff(existing.believed, op[1]);
      if (!patched || typeof patched !== "object" || Array.isArray(patched)) return null;
      nextBelieved = patched as Record<string, unknown>;
      // A patch can add at most its own serialized byte length to the record.
      believedBytes = existing.believedBytesBound + opBytes;
      believedExact = false;
    }

    const inStep = existing?.inStep ?? true;
    // Fast path: when peers are in step, the op fits, and even the upper bound
    // on the full believed record is within the retained cap (so both believed
    // and trimmed are guaranteed within bounds), skip full-record serialization.
    if (inStep && opBytes <= MAX_PRESENCE_MESSAGE_BYTES && believedBytes <= MAX_RETAINED_PRESENCE_BYTES) {
      this.sessions.set(tldrawSessionId, {
        believed: nextBelieved,
        believedBytesBound: believedBytes,
        inStep: true,
      });
      return op;
    }

    if (!believedExact) {
      believedBytes = byteLength(["put", nextBelieved]);
    }
    if (believedBytes > MAX_BELIEVED_PRESENCE_BYTES) {
      this.sessions.delete(tldrawSessionId);
      return null;
    }

    // Only compute the trimmed copy when the full record exceeds the retained
    // or per-message cap; otherwise trimmedBytes <= believedBytes automatically.
    let trimmed: Record<string, unknown> | null = null;
    let trimmedBytes = believedBytes;
    if (believedBytes > MAX_RETAINED_PRESENCE_BYTES || believedBytes > MAX_PRESENCE_MESSAGE_BYTES) {
      trimmed = trimPresence(nextBelieved);
      trimmedBytes = byteLength(["put", trimmed]);
      if (trimmedBytes > MAX_RETAINED_PRESENCE_BYTES) {
        this.sessions.delete(tldrawSessionId);
        return null;
      }
    }

    if (inStep && opBytes <= MAX_PRESENCE_MESSAGE_BYTES) {
      this.sessions.set(tldrawSessionId, {
        believed: nextBelieved,
        believedBytesBound: believedBytes,
        inStep: true,
      });
      return op;
    }

    // Either this op exceeded the per-message cap (e.g. Ctrl+A selection) or
    // peers were previously sent a trimmed record. Forward a full `put` of the
    // complete record if it fits, or its trimmed form otherwise.
    if (believedBytes <= MAX_PRESENCE_MESSAGE_BYTES) {
      this.sessions.set(tldrawSessionId, {
        believed: nextBelieved,
        believedBytesBound: believedBytes,
        inStep: true,
      });
      return ["put", nextBelieved];
    }
    if (trimmedBytes <= MAX_PRESENCE_MESSAGE_BYTES) {
      this.sessions.set(tldrawSessionId, {
        believed: nextBelieved,
        believedBytesBound: believedBytes,
        inStep: false,
      });
      return ["put", trimmed ?? trimPresence(nextBelieved)];
    }

    this.sessions.delete(tldrawSessionId);
    return null;
  }
}
