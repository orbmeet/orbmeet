import * as v from "valibot";

/**
 * Shared contract for Orb — the board's AI assistant.
 *
 * Orb operates directly on `BoardDocument` elements (reading structured text,
 * KaTeX math, truth tables, and optional page renders; writing native `BoardOp`s)
 * and renders seamlessly inside both the Meeting Timeline and standalone boards.
 */

export const WHITEBOARD_ORB_PATH = "/api/whiteboard/orb";
export const MAX_ASSISTANT_PROMPT_LENGTH = 4_000;
export const MAX_ASSISTANT_REPLY_LENGTH = 16_000;
export const MAX_ASSISTANT_SAID_LENGTH = 24_000;
export const MAX_ASSISTANT_SCREENSHOT_LENGTH = 480_000;
export const MAX_ASSISTANT_SELECTED_IDS = 200;

export const assistantAudienceSchema = v.variant("kind", [
  v.strictObject({ kind: v.literal("room") }),
  v.strictObject({
    kind: v.literal("private"),
    members: v.pipe(v.array(v.pipe(v.string(), v.minLength(1), v.maxLength(256))), v.minLength(1), v.maxLength(2)),
  }),
]);

export type AssistantAudience = v.InferOutput<typeof assistantAudienceSchema>;

export const assistantAudienceRequestSchema = v.variant("kind", [
  v.strictObject({ kind: v.literal("room") }),
  v.strictObject({
    kind: v.literal("private"),
    members: v.optional(v.pipe(v.array(v.pipe(v.string(), v.minLength(1), v.maxLength(256))), v.minLength(1), v.maxLength(2))),
    with: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(256))),
  }),
]);

export type AssistantAudienceRequest = v.InferOutput<typeof assistantAudienceRequestSchema>;

export function privateAudience(members: readonly string[]): AssistantAudience {
  return { kind: "private", members: [...new Set(members)].sort() };
}

/** Canonical audience key for grouping persisted conversation threads. */
export function audienceKey(audience: AssistantAudience | undefined): string {
  if (!audience || audience.kind === "room") return "room";
  const sorted = [...new Set(audience.members)].sort();
  return `private:${sorted.join(",")}`;
}

export interface AssistantLookedAt {
  pageNumber?: number;
  pageCount?: number;
  pages?: number[];
  following?: string | boolean;
  selection?: boolean;
  selectionCount?: number;
  said?: boolean;
  transcript?: boolean;
}

export type AssistantEntry =
  | {
    id: string;
    kind: "prompt";
    at: number;
    author: string;
    authorId: string;
    text: string;
    audience?: AssistantAudience;
    lookedAt?: AssistantLookedAt;
    /** Received from a peer over LiveKit data packets rather than produced locally. */
    relayed?: boolean;
  }
  | {
    id: string;
    kind: "reply";
    at: number;
    text: string;
    done: boolean;
    audience?: AssistantAudience;
    error?: string;
    relayed?: boolean;
  }
  | {
    id: string;
    kind: "tool";
    at: number;
    tool?: string;
    label: string;
    status: "running" | "done" | "failed";
    pageId?: string;
    created?: string[];
    changed?: string[];
    audience?: AssistantAudience;
    relayed?: boolean;
  }
  | {
    id: string;
    kind: "notice";
    at: number;
    text: string;
    audience?: AssistantAudience;
    relayed?: boolean;
  };

export interface AssistantRun {
  id: string;
  requesterUserId: string;
  requesterName?: string;
  audience?: AssistantAudience;
  status?: "thinking" | "drawing" | "done" | "error" | "cancelled";
  startedAt?: number;
}

/** Human-readable provenance summary ("Looked at page 4 of 7 (Atiq’s page)."). */
export function describeLookedAt(lookedAt: AssistantLookedAt): string {
  const parts: string[] = [];
  if (lookedAt.selection || (lookedAt.selectionCount && lookedAt.selectionCount > 0)) {
    parts.push("selection");
  }
  const pageList = [
    ...(lookedAt.pages ?? []),
    ...(lookedAt.pageNumber !== undefined ? [lookedAt.pageNumber] : []),
  ];
  const uniquePages = [...new Set(pageList)].sort((a, b) => a - b);
  if (uniquePages.length === 1) {
    const pageStr = lookedAt.pageCount && lookedAt.pageCount > 1
      ? `page ${uniquePages[0]} of ${lookedAt.pageCount}`
      : `page ${uniquePages[0]}`;
    const followStr = typeof lookedAt.following === "string" && lookedAt.following.trim()
      ? ` (${lookedAt.following.trim()}’s page)`
      : "";
    parts.push(`${pageStr}${followStr}`);
  } else if (uniquePages.length > 1) {
    parts.push(`pages ${uniquePages.join(", ")}`);
  }
  if (lookedAt.said || lookedAt.transcript) {
    parts.push("conversation");
  }
  return parts.length > 0 ? `Looked at ${parts.join(" and ")}.` : "";
}

export const assistantPromptRequestSchema = v.strictObject({
  whiteboardId: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
  text: v.pipe(v.string(), v.minLength(1), v.maxLength(MAX_ASSISTANT_PROMPT_LENGTH)),
  pageId: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
  selectedIds: v.optional(v.pipe(v.array(v.string()), v.maxLength(MAX_ASSISTANT_SELECTED_IDS))),
  /** Compact structured summary of elements on the active page (text, bounds, selection). */
  pageContext: v.optional(v.pipe(v.string(), v.maxLength(16_000))),
  /** Current highest element zIndex on the active page so Orb appends cleanly on top. */
  topZIndex: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(256))),
  /** Active page dimensions so Orb clamps coordinates to the actual page (e.g. PDF pages). */
  pageWidth: v.optional(v.pipe(v.number(), v.finite(), v.minValue(100), v.maxValue(10_000))),
  pageHeight: v.optional(v.pipe(v.number(), v.finite(), v.minValue(100), v.maxValue(10_000))),
  audience: v.optional(assistantAudienceRequestSchema),
  said: v.optional(v.pipe(v.string(), v.maxLength(MAX_ASSISTANT_SAID_LENGTH))),
  pageScreenshotDataUrl: v.optional(
    v.pipe(
      v.string(),
      v.maxLength(MAX_ASSISTANT_SCREENSHOT_LENGTH),
      v.check((s) => s.startsWith("data:image/jpeg;base64,") || s.startsWith("data:image/png;base64,"), "Invalid screenshot data URL"),
    ),
  ),
  canDraw: v.optional(v.boolean(), false),
});

export type AssistantPromptRequest = v.InferOutput<typeof assistantPromptRequestSchema>;

const boundedIdSchema = v.pipe(v.string(), v.minLength(1), v.maxLength(128));
const boundedElementIdsSchema = v.pipe(v.array(boundedIdSchema), v.maxLength(200));

/**
 * Validated wire shape for ephemeral peer-to-peer Orb packets sent over
 * LiveKit data channels. Receivers still overwrite author/requester identity
 * and timestamps from the authenticated LiveKit sender and local clock.
 */
const orbWireEntrySchema = v.variant("kind", [
  v.strictObject({
    id: boundedIdSchema,
    kind: v.literal("prompt"),
    at: v.pipe(v.number(), v.finite()),
    author: v.pipe(v.string(), v.maxLength(256)),
    authorId: v.pipe(v.string(), v.minLength(1), v.maxLength(256)),
    text: v.pipe(v.string(), v.minLength(1), v.maxLength(MAX_ASSISTANT_PROMPT_LENGTH)),
    audience: v.optional(assistantAudienceSchema),
  }),
  v.strictObject({
    id: boundedIdSchema,
    kind: v.literal("reply"),
    at: v.pipe(v.number(), v.finite()),
    text: v.pipe(v.string(), v.maxLength(MAX_ASSISTANT_REPLY_LENGTH)),
    done: v.boolean(),
    audience: v.optional(assistantAudienceSchema),
    error: v.optional(v.pipe(v.string(), v.maxLength(500))),
  }),
  v.strictObject({
    id: boundedIdSchema,
    kind: v.literal("tool"),
    at: v.pipe(v.number(), v.finite()),
    tool: v.optional(v.pipe(v.string(), v.maxLength(64))),
    label: v.pipe(v.string(), v.minLength(1), v.maxLength(256)),
    status: v.picklist(["running", "done", "failed"]),
    pageId: v.optional(boundedIdSchema),
    created: v.optional(boundedElementIdsSchema),
    changed: v.optional(boundedElementIdsSchema),
    audience: v.optional(assistantAudienceSchema),
  }),
  v.strictObject({
    id: boundedIdSchema,
    kind: v.literal("notice"),
    at: v.pipe(v.number(), v.finite()),
    text: v.pipe(v.string(), v.minLength(1), v.maxLength(1_000)),
    audience: v.optional(assistantAudienceSchema),
  }),
]);

const orbWireRunSchema = v.strictObject({
  id: boundedIdSchema,
  requesterUserId: v.pipe(v.string(), v.minLength(1), v.maxLength(256)),
  requesterName: v.optional(v.pipe(v.string(), v.maxLength(256))),
  audience: v.optional(assistantAudienceSchema),
  status: v.optional(v.picklist(["thinking", "drawing", "done", "error", "cancelled"])),
  startedAt: v.optional(v.pipe(v.number(), v.finite())),
});

export const orbLiveKitPacketSchema = v.variant("type", [
  v.strictObject({
    type: v.literal("orb.entries"),
    entries: v.pipe(v.array(orbWireEntrySchema), v.minLength(1), v.maxLength(8)),
  }),
  v.strictObject({
    type: v.literal("orb.run"),
    run: orbWireRunSchema,
    done: v.optional(v.boolean()),
  }),
]);

export type OrbLiveKitPacket = v.InferOutput<typeof orbLiveKitPacketSchema>;
