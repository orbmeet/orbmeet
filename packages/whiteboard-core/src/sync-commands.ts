/**
 * The Worker -> `WhiteboardRoom` Durable Object command contract.
 *
 * Commands run via typed Durable Object RPC against the room owning
 * `whiteboardRoomId` — no signed HTTP transport, no node placement, and no
 * generation fencing.
 */

import * as v from "valibot";
import { isSafeKeySegment } from "./document-keys.ts";
import { boardOpSchema, type BoardOp } from "./ops.ts";
import { parseWhiteboardGrantPrincipalKey } from "./whiteboard-grant-principal.ts";
import type { WhiteboardCapabilities, WhiteboardService } from "./whiteboard-jwt.ts";
import { isWhiteboardRoomId, type WhiteboardRoomId } from "./whiteboard-room-id.ts";

/** Where one stored snapshot landed, and what it references. */
export type SnapshotMeta = {
  key: string;
  hash: string;
  documentClock: number;
  size: number;
  assetKeys: string[];
};

interface RoomTarget {
  whiteboardRoomId: WhiteboardRoomId;
}

interface DocumentTarget extends RoomTarget {
  whiteboardId: string;
  commandId: string;
  startBefore?: number;
}

export interface PageTarget {
  pageId: string;
  pageNumber: number;
}

export function readPageTarget(value: unknown): PageTarget | null {
  if (!value || typeof value !== "object") return null;
  const { pageId, pageNumber } = value as Record<string, unknown>;
  return typeof pageId === "string" && pageId.length > 0 && Number.isSafeInteger(pageNumber) && (pageNumber as number) >= 1
    ? { pageId, pageNumber: pageNumber as number }
    : null;
}

export interface ImportedPdfPageSpec {
  pageNumber: number;
  assetKey: string;
  width: number;
  height: number;
  fileId?: string;
  importId?: string;
}

/** One page shown or edited during a meeting usage, tracked authoritatively by `WhiteboardRoom`. */
export interface TouchedMeetingPage {
  pageId: string;
  firstPresentedAt: number | null;
  firstEditedAt: number | null;
  handoutOrder: number;
}

export interface SyncCommands {
  open: {
    request: DocumentTarget & { meetingId?: string };
    result: { status: "initialized" | "already_initialized" };
  };
  /** Update a connected meeting attendee's capabilities in-place over their live WebSocket (zero reconnect). */
  updatePermissions: {
    request: RoomTarget & {
      meetingId: string;
      principalKey: string;
      capabilities: WhiteboardCapabilities;
    };
    result: { status: "updated" | "not_resident"; updatedSessions: number };
  };
  capture: {
    request: DocumentTarget & { toKey: string; meetingId?: string };
    result: { copy: SnapshotMeta; touchedPages?: TouchedMeetingPage[] };
  };
  restore: {
    request: DocumentTarget & { sourceKey: string; restorePointKey: string };
    result: { restorePoint: SnapshotMeta | null };
  };
  seed: {
    request: DocumentTarget & {
      source:
        | { key: string }
        | { whiteboardRoomId: WhiteboardRoomId; whiteboardId: string };
    };
    result: { assetKeys: string[] };
  };
  purge: {
    request: RoomTarget & { whiteboardId: string };
    result: { status: "purged" };
  };
  refreshAuthority: {
    request: RoomTarget & { meetingId?: string; principalKey?: string; suspendWrites?: boolean };
    result: { status: "scheduled" | "not_resident" };
  };
  pageAdd: {
    request: RoomTarget & { userId: string; afterPageNumber?: number; meetingId?: string };
    result: { status: "page_added" | "initialized"; page: PageTarget };
  };
  /** Insert rasterized PDF pages rendered by `whiteboard-pdf` into the live room. */
  insertPdfPages: {
    request: DocumentTarget & {
      afterPageNumber?: number;
      meetingId?: string;
      pages: ImportedPdfPageSpec[];
    };
    result: { insertedPageIds: string[]; firstPageNumber: number };
  };
  /** Apply validated ops directly from trusted edge services (e.g. Orb AI). */
  applyOps: {
    request: RoomTarget & {
      whiteboardId: string;
      actorId: string;
      actorName: string;
      meetingId?: string;
      ops: BoardOp[];
    };
    result: { seq: number; changedPageIds: string[] };
  };
  navigationControllerSet: {
    request: RoomTarget & { targetUserId: string; approverId: string };
    result: { status: "navigation_controller_set"; navigationControllerUserId: string };
  };
  navigationControllerRelease: {
    request: RoomTarget & { requesterId: string };
    result: { status: "navigation_controller_released" };
  };
}

export type SyncCommandName = keyof SyncCommands;
export type SyncCommandRequest<C extends SyncCommandName> = SyncCommands[C]["request"];

// --- Request schemas --------------------------------------------------------

const MAX_KEY_LENGTH = 512;

const nonNegativeInteger = v.pipe(v.number(), v.safeInteger(), v.minValue(0));
const finiteNumber = v.pipe(v.number(), v.finite());
const whiteboardRoomId = v.custom<WhiteboardRoomId>(
  (value) => typeof value === "string" && isWhiteboardRoomId(value),
  "Invalid whiteboard room id",
);
const whiteboardId = v.pipe(v.string(), v.check(isSafeKeySegment, "Invalid whiteboard id"));
const meetingId = v.pipe(v.string(), v.check(isSafeKeySegment, "Invalid meeting id"));
const commandId = v.pipe(v.string(), v.regex(/^[A-Za-z0-9_-]{8,128}$/, "Invalid command id"));
const objectKey = v.pipe(v.string(), v.minLength(1), v.maxLength(MAX_KEY_LENGTH));
const userId = v.pipe(v.string(), v.regex(/^[a-zA-Z0-9_:-]{1,192}$/, "Invalid user id"));
const principalKey = v.pipe(
  v.string(),
  v.check((value) => parseWhiteboardGrantPrincipalKey(value) !== null, "Invalid principal key"),
);
const capabilitiesSchema = v.strictObject({
  canEditWhiteboard: v.boolean(),
  canControlSurface: v.boolean(),
  canManageWhiteboard: v.boolean(),
});

const importedPdfPageSchema = v.strictObject({
  pageNumber: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
  assetKey: objectKey,
  width: v.pipe(v.number(), v.finite(), v.minValue(100), v.maxValue(10_000)),
  height: v.pipe(v.number(), v.finite(), v.minValue(100), v.maxValue(10_000)),
  fileId: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(128))),
  importId: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(128))),
});

const roomTarget = { whiteboardRoomId };
const documentTarget = { ...roomTarget, whiteboardId, commandId, startBefore: v.optional(nonNegativeInteger) };

export const SYNC_COMMAND_REQUESTS = {
  open: v.object({ ...documentTarget, meetingId: v.optional(meetingId) }),
  updatePermissions: v.object({
    ...roomTarget,
    meetingId,
    principalKey,
    capabilities: capabilitiesSchema,
  }),
  capture: v.object({ ...documentTarget, toKey: objectKey, meetingId: v.optional(meetingId) }),
  restore: v.object({ ...documentTarget, sourceKey: objectKey, restorePointKey: objectKey }),
  seed: v.object({
    ...documentTarget,
    source: v.union(
      [
        v.object({ key: objectKey }),
        v.object({ whiteboardRoomId, whiteboardId }),
      ],
      "Invalid seed source",
    ),
  }),
  purge: v.object({ ...roomTarget, whiteboardId }),
  refreshAuthority: v.object({
    ...roomTarget,
    meetingId: v.optional(meetingId),
    principalKey: v.optional(principalKey),
    suspendWrites: v.optional(v.boolean()),
  }),
  pageAdd: v.object({
    ...roomTarget,
    userId,
    afterPageNumber: v.optional(finiteNumber),
    meetingId: v.optional(meetingId),
  }),
  insertPdfPages: v.object({
    ...documentTarget,
    afterPageNumber: v.optional(finiteNumber),
    meetingId: v.optional(meetingId),
    pages: v.pipe(v.array(importedPdfPageSchema), v.minLength(1), v.maxLength(100)),
  }),
  applyOps: v.object({
    ...roomTarget,
    whiteboardId,
    actorId: userId,
    actorName: v.pipe(v.string(), v.maxLength(256)),
    meetingId: v.optional(meetingId),
    ops: v.pipe(v.array(boardOpSchema), v.minLength(1), v.maxLength(100)),
  }),
  navigationControllerSet: v.object({ ...roomTarget, targetUserId: userId, approverId: userId }),
  navigationControllerRelease: v.object({ ...roomTarget, requesterId: userId }),
} satisfies { [C in SyncCommandName]: v.GenericSchema<unknown, SyncCommandRequest<C>> };

export const SYNC_COMMAND_FAILURES = {
  invalid: 400,
  forbidden: 403,
  not_found: 404,
  expired: 410,
  conflict: 409,
  busy: 409,
  too_large: 413,
  rate_limited: 429,
  unavailable: 503,
} as const;

export type SyncCommandFailureReason = keyof typeof SYNC_COMMAND_FAILURES;

export interface SyncCommandFailure {
  ok: false;
  reason: SyncCommandFailureReason;
  message: string;
  details?: Record<string, unknown>;
}

export type SyncCommandSuccess<C extends SyncCommandName> = { ok: true } & SyncCommands[C]["result"];
export type SyncCommandResult<C extends SyncCommandName> = SyncCommandSuccess<C> | SyncCommandFailure;

export function syncCommandFailure(
  reason: SyncCommandFailureReason,
  message: string,
  details?: Record<string, unknown>,
): SyncCommandFailure {
  return details ? { ok: false, reason, message, details } : { ok: false, reason, message };
}

export function parseSyncCommandRequest<C extends SyncCommandName>(
  name: C,
  body: unknown,
): SyncCommandRequest<C> | SyncCommandFailure {
  const parsed = v.safeParse(SYNC_COMMAND_REQUESTS[name], body);
  if (parsed.success) return parsed.output;
  const [issue] = parsed.issues;
  const path = issue.path?.map((item) => String(item.key)).join(".");
  return syncCommandFailure("invalid", path ? `Invalid ${path}: ${issue.message}` : issue.message);
}

// --- Authority claims (checked in-process against D1 by WhiteboardRoom) -----

export interface AuthorityClaim {
  sub: string;
  role: string;
  connectionId: string;
  grantPrincipalKey: string;
  capabilities: WhiteboardCapabilities;
  service: WhiteboardService;
  documentId: string;
  meetingId?: string;
}

export type AuthorityVerdict = "active" | "refresh" | "denied";

export function authorityClaimKey(claim: AuthorityClaim): string {
  const capabilities = [
    claim.capabilities.canEditWhiteboard ? "e" : "-",
    claim.capabilities.canControlSurface ? "s" : "-",
    claim.capabilities.canManageWhiteboard ? "m" : "-",
  ].join("");
  return JSON.stringify([
    claim.sub,
    claim.role,
    claim.connectionId,
    claim.grantPrincipalKey,
    capabilities,
    claim.service,
    claim.documentId,
    claim.meetingId ?? "",
  ]);
}
