import * as v from "valibot";
import { WHITEBOARD_CONFIG } from "./config.ts";
import { isValidId, strokePointSchema, type BoardDocument, type ElementId, type PageId } from "./document.ts";
import { boardOpSchema, type BoardOp, type OpRejectReason } from "./ops.ts";
import type { WhiteboardCapabilities } from "./whiteboard-jwt.ts";

// --- Ephemeral lane (never persisted to SQLite) -----------------------------

const idSchema = v.custom<string>(isValidId, "Invalid identifier");
const finiteNumber = v.pipe(v.number(), v.finite());

export const ephemeralEventSchema = v.variant("kind", [
  v.strictObject({
    kind: v.literal("presence"),
    pageId: idSchema,
    cursor: v.nullable(v.strictObject({ x: finiteNumber, y: finiteNumber })),
    selectedIds: v.optional(v.pipe(v.array(idSchema), v.maxLength(200))),
    active: v.boolean(),
  }),
  /** Dedicated presenter camera-follow spotlight, strictly decoupled from cursor presence. */
  v.strictObject({
    kind: v.literal("presenter.view"),
    pageId: idSchema,
    focus: v.strictObject({ x: finiteNumber, y: finiteNumber }),
  }),
  v.strictObject({
    kind: v.literal("laser"),
    pageId: idSchema,
    points: v.pipe(v.array(v.strictTuple([finiteNumber, finiteNumber])), v.maxLength(256)),
    color: v.optional(v.pipe(v.string(), v.maxLength(32))),
    active: v.boolean(),
  }),
  v.strictObject({
    kind: v.literal("stroke.start"),
    strokeId: idSchema,
    pageId: idSchema,
    tool: v.picklist(["pen", "highlighter"]),
    color: v.pipe(v.string(), v.minLength(1), v.maxLength(32)),
    size: v.pipe(v.number(), v.finite(), v.minValue(0.5), v.maxValue(128)),
    opacity: v.pipe(v.number(), v.finite(), v.minValue(0), v.maxValue(1)),
    point: strokePointSchema,
  }),
  v.strictObject({
    kind: v.literal("stroke.points"),
    strokeId: idSchema,
    pageId: idSchema,
    points: v.pipe(v.array(strokePointSchema), v.nonEmpty(), v.maxLength(256)),
  }),
  v.strictObject({
    kind: v.literal("stroke.end"),
    strokeId: idSchema,
    pageId: idSchema,
  }),
  v.strictObject({
    kind: v.literal("transform.preview"),
    pageId: idSchema,
    transforms: v.pipe(
      v.array(
        v.strictObject({
          id: idSchema,
          x: finiteNumber,
          y: finiteNumber,
          w: v.optional(finiteNumber),
          h: v.optional(finiteNumber),
          rotation: v.optional(finiteNumber),
          points: v.optional(
            v.pipe(
              v.array(v.strictTuple([finiteNumber, finiteNumber])),
              v.minLength(2),
              v.maxLength(WHITEBOARD_CONFIG.MAX_SHAPE_POINTS),
            ),
          ),
        }),
      ),
      v.maxLength(100),
    ),
    active: v.boolean(),
  }),
  v.strictObject({
    kind: v.literal("erase.preview"),
    pageId: idSchema,
    elementIds: v.pipe(v.array(idSchema), v.maxLength(500)),
    active: v.boolean(),
  }),
]);

export type EphemeralEvent = v.InferOutput<typeof ephemeralEventSchema>;

// --- Client -> Server wire messages -----------------------------------------

export const clientWireMessageSchema = v.variant("type", [
  v.strictObject({
    type: v.literal("hello"),
    lastSeq: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(0))),
    documentEpoch: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(0))),
  }),
  v.strictObject({
    type: v.literal("op"),
    clientOpId: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
    documentEpoch: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(0))),
    op: boardOpSchema,
    /** Server-verified precondition for collaborative Undo/Redo to prevent TOCTOU overwrites. */
    collaborativeGuard: v.optional(v.strictObject({ expectedOp: boardOpSchema })),
  }),
  v.strictObject({
    type: v.literal("ephemeral"),
    event: ephemeralEventSchema,
  }),
  v.strictObject({
    type: v.literal("ping"),
    t: finiteNumber,
  }),
]);

export type ClientWireMessage = v.InferOutput<typeof clientWireMessageSchema>;

// --- Server -> Client wire messages -----------------------------------------

export interface ConnectedParticipant {
  userId: string;
  userName: string;
  principalKey: string;
  canEdit: boolean;
  canManage: boolean;
}

export interface WhiteboardRoomState {
  navigationControllerUserId: string | null;
  roomSizeBytes: number;
  roomSizeLimitBytes: number;
  roomSizeExceeded: boolean;
  /** Included only for managers (`canManageWhiteboard`). */
  connectedUsers?: ConnectedParticipant[];
}

export interface SequencedOp {
  seq: number;
  actorId: string;
  clientOpId?: string;
  op: BoardOp;
}

export type ServerWireMessage =
  | {
    type: "welcome";
    seq: number;
    /** Monotonic epoch incremented on full document replacement (restore/seed). */
    documentEpoch?: number;
    /** True when the server replaced the document (restore/seed) and clients must clear pending ops and undo history. */
    reset?: boolean;
    /** Present on full hydration; omitted when delta `ops` suffices. */
    document?: BoardDocument;
    /** Recent committed `clientOpId`s for the connecting actor on full hydration. */
    committedClientOpIds?: string[];
    /** Present on fast delta catch-up when client's `lastSeq` is within the server's op window. */
    ops?: SequencedOp[];
    capabilities: WhiteboardCapabilities;
    roomState: WhiteboardRoomState;
  }
  | {
    type: "op";
    seq: number;
    actorId: string;
    clientOpId?: string;
    op: BoardOp;
  }
  | {
    type: "nack";
    clientOpId: string;
    reason: OpRejectReason;
    message: string;
  }
  | {
    type: "ephemeral";
    sessionId: string;
    userId: string;
    userName: string;
    principalKey?: string;
    event: EphemeralEvent;
  }
  | {
    type: "peer.left";
    sessionId: string;
  }
  | {
    type: "permissions";
    capabilities: WhiteboardCapabilities;
  }
  | {
    type: "room.state";
    state: WhiteboardRoomState;
  }
  | {
    type: "pong";
    t: number;
  }
  | {
    type: "reconnect";
    reason: "generation" | "drain" | "authority";
  };

/** WebSocket close codes shared by client and server. */
export const WHITEBOARD_CLOSE_CODES = {
  /** Protocol/auth rejection — reason string identifies whether to retry or stop. */
  ERROR: 4099,
} as const;

export const WHITEBOARD_CLOSE_REASONS = {
  NOT_AUTHENTICATED: "NOT_AUTHENTICATED",
  FORBIDDEN: "FORBIDDEN",
  NOT_FOUND: "NOT_FOUND",
  SUPERSEDED: "SUPERSEDED",
  ROOM_FULL: "ROOM_FULL",
  MESSAGE_TOO_LARGE: "MESSAGE_TOO_LARGE",
  RATE_LIMITED: "RATE_LIMITED",
  DRAINING: "DRAINING",
  UNKNOWN_ERROR: "UNKNOWN_ERROR",
} as const;

export type WhiteboardCloseReason = (typeof WHITEBOARD_CLOSE_REASONS)[keyof typeof WHITEBOARD_CLOSE_REASONS];

export const TERMINAL_CLOSE_REASONS: ReadonlySet<string> = new Set([
  WHITEBOARD_CLOSE_REASONS.FORBIDDEN,
  WHITEBOARD_CLOSE_REASONS.NOT_FOUND,
  WHITEBOARD_CLOSE_REASONS.ROOM_FULL,
  WHITEBOARD_CLOSE_REASONS.MESSAGE_TOO_LARGE,
]);

const WIRE_UTF8_ENCODER = new TextEncoder();

export function parseClientWireMessage(raw: string): {
  ok: true;
  message: ClientWireMessage;
} | {
  ok: false;
  message: string;
  clientOpId?: string;
} {
  if (WIRE_UTF8_ENCODER.encode(raw).byteLength > WHITEBOARD_CONFIG.MAX_CLIENT_FRAME_BYTES) {
    return { ok: false, message: "Frame exceeds maximum size" };
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch {
    return { ok: false, message: "Malformed JSON" };
  }
  const result = v.safeParse(clientWireMessageSchema, parsedJson);
  if (!result.success) {
    // Extract clientOpId loosely when an `op` frame fails validation so server can always `nack` it
    const rawObj = parsedJson && typeof parsedJson === "object" && !Array.isArray(parsedJson)
      ? (parsedJson as Record<string, unknown>)
      : null;
    const maybeOpId =
      rawObj?.type === "op" && typeof rawObj.clientOpId === "string" && rawObj.clientOpId.length > 0 && rawObj.clientOpId.length <= 128
        ? rawObj.clientOpId
        : undefined;
    return {
      ok: false,
      message: result.issues[0]?.message ?? "Invalid message",
      ...(maybeOpId ? { clientOpId: maybeOpId } : {}),
    };
  }
  return { ok: true, message: result.output };
}

export type { ElementId, PageId };
