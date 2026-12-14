import { createDb } from "@orbmeet/db";
import { assistantPromptRequestSchema } from "@orbmeet/whiteboard-core/assistant";
import { WHITEBOARD_CONFIG } from "@orbmeet/whiteboard-core/config";
import type { BoardElement } from "@orbmeet/whiteboard-core/document";
import { generateKeyBetween, isFractionalIndex } from "@orbmeet/whiteboard-core/fractional-index";
import { markdownToRichText } from "@orbmeet/whiteboard-core/math";
import type { BoardOp } from "@orbmeet/whiteboard-core/ops";
import { toWhiteboardRoomId } from "@orbmeet/whiteboard-core/whiteboard-room-id";
import * as v from "valibot";
import { enforceRateLimit, rateLimitErrorResponse } from "@/platform/http/rate-limit.server";
import { logWarn } from "@/lib/logger";
import { verifyActiveWhiteboardBearer } from "./active-whiteboard-auth";
import { noStoreJsonResponse, readBoundedJsonRequestBody } from "./json-proxy-helpers";
import { runSyncCommand } from "../sync-commands.server";

const MAX_ORB_REQUEST_BYTES = 1024 * 1024;
const DEFAULT_ORB_MODEL = "gemini-2.5-flash";

const orbDrawDirectiveSchema = v.object({
  type: v.optional(v.picklist(["text", "sticky", "rect", "ellipse", "arrow", "table"])),
  x: v.optional(v.number()),
  y: v.optional(v.number()),
  w: v.optional(v.number()),
  h: v.optional(v.number()),
  x2: v.optional(v.number()),
  y2: v.optional(v.number()),
  text: v.optional(v.string()),
  color: v.optional(v.string()),
  fillColor: v.optional(v.string()),
  cells: v.optional(v.array(v.array(v.unknown()))),
});

type OrbDrawDirective = v.InferOutput<typeof orbDrawDirectiveSchema>;

const ORB_SYSTEM_PROMPT = [
  "You are Orb, an intelligent collaborative whiteboard tutor and assistant inside Orb Meet.",
  "Be concise, rigorous, and clear. Use `$...$` for inline math and `$$...$$` for display math.",
  "Respond with JSON matching:",
  "{",
  '  "reply": string,',
  '  "draw"?: Array<',
  '    | { "type": "text", "x": number, "y": number, "w"?: number, "text": string, "color"?: string }',
  '    | { "type": "sticky", "x": number, "y": number, "w"?: number, "text": string }',
  '    | { "type": "rect" | "ellipse", "x": number, "y": number, "w": number, "h": number, "text"?: string, "color"?: string, "fillColor"?: string }',
  '    | { "type": "arrow", "x": number, "y": number, "x2": number, "y2": number, "color"?: string }',
  '    | { "type": "table", "x": number, "y": number, "w"?: number, "h"?: number, "cells": string[][] }',
  "  >",
  "}",
  "Only populate `draw` when the user asks you to write, solve, annotate, tabulate, or diagram on the board and drawing is allowed.",
  "Place new elements cleanly in open space within the given `Page dimensions` without overlapping existing elements described in `Current page elements`.",
].join("\n");

function clampCoord(val: unknown, fallback: number, min: number, max: number): number {
  return typeof val === "number" && Number.isFinite(val) ? Math.max(min, Math.min(max, val)) : fallback;
}

function safeHex(val: unknown, fallback: string): string {
  return typeof val === "string" && /^#[0-9a-fA-F]{3,8}$/.test(val.trim()) ? val.trim() : fallback;
}

/**
 * Worker-hosted Orb AI prompt endpoint (`POST /api/whiteboard/orb`).
 *
 * Keeps `AI_API_KEY` on Cloudflare edge (never on sync nodes), reads structured
 * board/selection/transcript/image context, and writes native `BoardOp`s directly
 * via `applyOps` on the owning sync server.
 */
export async function handleOrbPrompt(request: Request, env: Env): Promise<Response> {
  const apiKey = env.AI_API_KEY?.trim();
  if (!apiKey) {
    return noStoreJsonResponse({ error: "Orb AI is not configured" }, 503);
  }

  const db = createDb(env.DB);
  const auth = await verifyActiveWhiteboardBearer(request, env, db);
  if (auth instanceof Response) return auth;

  const rateKey = `orb:${auth.access.userId ?? auth.access.admissionId ?? auth.syncRoomId}`;
  try {
    await enforceRateLimit(env, rateKey);
  } catch (error) {
    return rateLimitErrorResponse(error, "whiteboard-orb");
  }

  const bodyRead = await readBoundedJsonRequestBody(request, MAX_ORB_REQUEST_BYTES);
  if (!bodyRead.ok) return bodyRead.response;
  const parsed = v.safeParse(assistantPromptRequestSchema, bodyRead.body);
  if (!parsed.success) {
    return noStoreJsonResponse({ error: parsed.issues[0]?.message ?? "Invalid request" }, 400);
  }
  const input = parsed.output;
  // Strictly bind request whiteboardId to the active board matching the verified bearer token's syncRoomId
  const board = await db.query.whiteboards.findFirst({
    where: { id: input.whiteboardId, status: "active" },
    columns: { id: true, syncRoomId: true },
  });
  if (!board || board.syncRoomId !== auth.syncRoomId) {
    return noStoreJsonResponse({ error: "Forbidden" }, 403);
  }

  const pageWidth = input.pageWidth ?? WHITEBOARD_CONFIG.PAGE_WIDTH;
  const pageHeight = input.pageHeight ?? WHITEBOARD_CONFIG.PAGE_HEIGHT;
  // Private Orb threads must NEVER mutate the shared whiteboard, even if the requester can edit.
  const isRoomAudience = !input.audience || input.audience.kind === "room";
  const mayDraw = Boolean(isRoomAudience && input.canDraw && auth.access.capabilities.canEditWhiteboard);

  const parts: Array<Record<string, unknown>> = [
    {
      text: [
        `Drawing allowed: ${mayDraw ? "yes" : "no"}`,
        `Page dimensions: ${Math.round(pageWidth)}x${Math.round(pageHeight)}`,
        input.pageContext ? `Current page elements:\n${input.pageContext}` : "",
        input.said ? `Recent meeting conversation:\n${input.said}` : "",
        `User (${auth.access.participantIdentity || "Participant"}) asks: ${input.text}`,
      ].filter(Boolean).join("\n\n"),
    },
  ];

  if (input.pageScreenshotDataUrl) {
    const match = /^data:(image\/(?:jpeg|png));base64,(.+)$/.exec(input.pageScreenshotDataUrl);
    if (match) {
      parts.push({
        inline_data: { mime_type: match[1], data: match[2] },
      });
    }
  }

  const configuredModels = [env.AI_MODEL?.trim(), env.AI_MODEL_FALLBACK?.trim()].filter(
    (id): id is string => Boolean(id),
  );
  const modelIds = configuredModels.length > 0 ? [...new Set(configuredModels)] : [DEFAULT_ORB_MODEL];
  const requestBody = JSON.stringify({
    system_instruction: { parts: [{ text: ORB_SYSTEM_PROMPT }] },
    contents: [{ role: "user", parts }],
    generationConfig: {
      responseMimeType: "application/json",
      temperature: 0.3,
    },
  });

  let modelData: {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>;
  } | null = null;
  for (const modelId of modelIds) {
    try {
      const modelRes = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelId)}:generateContent`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": apiKey,
          },
          body: requestBody,
          signal: AbortSignal.timeout(45_000),
        },
      );
      if (!modelRes.ok) {
        const errSnippet = (await modelRes.text().catch(() => "")).slice(0, 300);
        logWarn("[whiteboard-orb] Gemini model request failed", {
          model: modelId,
          status: modelRes.status,
          body: errSnippet,
        });
        continue;
      }
      modelData = await modelRes.json<{
        candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>;
      }>();
      break;
    } catch (error) {
      logWarn("[whiteboard-orb] Gemini model request threw", { model: modelId }, error);
    }
  }

  if (!modelData) {
    return noStoreJsonResponse({ error: "Orb model request failed" }, 502);
  }

  const rawText = (modelData.candidates?.[0]?.content?.parts ?? [])
    .filter((part) => !part.thought)
    .map((part) => part.text ?? "")
    .join("");

  let reply = rawText.trim();
  let drawItems: OrbDrawDirective[] = [];
  try {
    const structured: unknown = JSON.parse(rawText);
    if (structured && typeof structured === "object" && !Array.isArray(structured)) {
      const obj = structured as Record<string, unknown>;
      if (typeof obj.reply === "string") reply = obj.reply;
      if (Array.isArray(obj.draw)) {
        for (const rawItem of obj.draw.slice(0, 16)) {
          const parsedItem = v.safeParse(orbDrawDirectiveSchema, rawItem);
          if (parsedItem.success) drawItems.push(parsedItem.output);
        }
      }
    }
  } catch {
    // Plain text fallback
  }

  let createdIds: string[] = [];
  let drawError: string | undefined;
  if (mayDraw && drawItems.length > 0) {
    const ops: BoardOp[] = [];
    const candidateIds: string[] = [];
    const baseZ = input.topZIndex && isFractionalIndex(input.topZIndex) ? input.topZIndex : "a5";
    let z = generateKeyBetween(baseZ, null);
    const maxX = Math.max(120, pageWidth - 120);
    const maxY = Math.max(100, pageHeight - 100);

    for (const item of drawItems) {
      const id = `orb_${crypto.randomUUID().slice(0, 12)}`;
      const x = clampCoord(item.x, 80, 24, maxX);
      const y = clampCoord(item.y, 80, 24, maxY);
      let element: BoardElement | null = null;

      if (item.type === "sticky" && typeof item.text === "string" && item.text.trim()) {
        element = {
          id,
          type: "shape",
          kind: "sticky",
          pageId: input.pageId,
          zIndex: z,
          x,
          y,
          w: clampCoord(item.w, 220, 140, 320),
          h: clampCoord(item.h, 180, 120, 320),
          rotation: 0,
          locked: false,
          strokeColor: "#ca8a04",
          fillColor: "#fef08a",
          strokeWidth: 1.5,
          dash: "solid",
          opacity: 1,
          label: markdownToRichText(item.text),
          fontSize: 16,
        };
      } else if (item.type === "rect" || item.type === "ellipse") {
        element = {
          id,
          type: "shape",
          kind: item.type,
          pageId: input.pageId,
          zIndex: z,
          x,
          y,
          w: clampCoord(item.w, 180, 40, Math.min(720, pageWidth - 48)),
          h: clampCoord(item.h, 96, 40, Math.min(520, pageHeight - 48)),
          rotation: 0,
          locked: false,
          strokeColor: safeHex(item.color, "#2563eb"),
          fillColor: item.fillColor === "transparent" ? "transparent" : safeHex(item.fillColor, "#eff6ff"),
          strokeWidth: 2,
          dash: "solid",
          opacity: 1,
          ...(typeof item.text === "string" && item.text.trim()
            ? { label: markdownToRichText(item.text), fontSize: 16 }
            : {}),
        };
      } else if (item.type === "arrow") {
        const x2 = clampCoord(item.x2, x + 120, 24, Math.max(40, pageWidth - 24));
        const y2 = clampCoord(item.y2, y, 24, Math.max(40, pageHeight - 24));
        const minX = Math.min(x, x2);
        const minY = Math.min(y, y2);
        element = {
          id,
          type: "shape",
          kind: "arrow",
          pageId: input.pageId,
          zIndex: z,
          x: minX,
          y: minY,
          w: Math.max(2, Math.abs(x2 - x)),
          h: Math.max(2, Math.abs(y2 - y)),
          rotation: 0,
          locked: false,
          strokeColor: safeHex(item.color, "#1e3a8a"),
          fillColor: "transparent",
          strokeWidth: 2.5,
          dash: "solid",
          opacity: 1,
          points: [
            [x - minX, y - minY],
            [x2 - minX, y2 - minY],
          ],
        };
      } else if (item.type === "table" && Array.isArray(item.cells) && item.cells.length > 0) {
        const colCount = Math.max(1, Math.min(12, item.cells[0]?.length ?? 1));
        const normalizedCells = item.cells.slice(0, 16).map((row) =>
          Array.from({ length: colCount }, (_, c) => String(row?.[c] ?? "").slice(0, 200)),
        );
        element = {
          id,
          type: "table",
          pageId: input.pageId,
          zIndex: z,
          x,
          y,
          w: clampCoord(item.w, colCount * 110, 160, Math.min(800, pageWidth - 48)),
          h: clampCoord(item.h, normalizedCells.length * 38, 72, Math.min(600, pageHeight - 48)),
          rotation: 0,
          locked: false,
          cells: normalizedCells,
          headerRow: true,
          color: "#111827",
        };
      } else if (typeof item.text === "string" && item.text.trim()) {
        element = {
          id,
          type: "text",
          pageId: input.pageId,
          zIndex: z,
          x,
          y,
          w: clampCoord(item.w, 380, 160, Math.min(740, pageWidth - 48)),
          h: clampCoord(item.h, 64, 40, Math.min(500, pageHeight - 48)),
          rotation: 0,
          locked: false,
          content: markdownToRichText(item.text),
          color: safeHex(item.color, "#1e3a8a"),
          fontSize: 18,
          align: "left",
          autoHeight: true,
        };
      }

      if (element) {
        candidateIds.push(id);
        ops.push({ op: "element.upsert", element });
        z = generateKeyBetween(z, null);
      }
    }

    if (ops.length > 0) {
      // Re-verify edit access after the AI round-trip so a participant revoked or
      // removed while Gemini ran cannot mutate the board via privileged sync ops.
      const recheck = await verifyActiveWhiteboardBearer(request, env, db);
      if (
        recheck instanceof Response
        || recheck.syncRoomId !== board.syncRoomId
        || !recheck.access.capabilities.canEditWhiteboard
      ) {
        drawError = "Whiteboard edit access changed before Orb could draw on the board";
      } else {
        try {
          await runSyncCommand(env, "applyOps", {
            whiteboardRoomId: toWhiteboardRoomId(board.syncRoomId),
            whiteboardId: board.id,
            actorId: "assistant:orb",
            actorName: "Orb",
            ops,
          });
          createdIds = candidateIds;
        } catch (err) {
          drawError = err instanceof Error ? err.message : "Could not place Orb drawings on the board";
        }
      }
    }
  }

  return noStoreJsonResponse(
    {
      ok: true,
      reply,
      pageId: input.pageId,
      createdIds,
      ...(drawError ? { drawError } : {}),
    },
    200,
  );
}
