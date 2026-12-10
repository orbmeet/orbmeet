import { createDb } from "@orbmeet/db";
import { assistantPromptRequestSchema } from "@orbmeet/whiteboard-core/assistant";
import type { BoardElement } from "@orbmeet/whiteboard-core/document";
import { generateKeyBetween } from "@orbmeet/whiteboard-core/fractional-index";
import { plainTextToRichText } from "@orbmeet/whiteboard-core/math";
import type { BoardOp } from "@orbmeet/whiteboard-core/ops";
import { toWhiteboardRoomId } from "@orbmeet/whiteboard-core/whiteboard-room-id";
import * as v from "valibot";
import { verifyActiveWhiteboardBearer } from "./active-whiteboard-auth";
import { noStoreJsonResponse } from "./json-proxy-helpers";
import { runSyncCommand } from "../sync-commands.server";

interface OrbDrawDirective {
  type: "text" | "sticky";
  x: number;
  y: number;
  w?: number;
  text: string;
}

const ORB_SYSTEM_PROMPT = [
  "You are Orb, an intelligent collaborative whiteboard tutor and assistant inside Orb Meet.",
  "Be concise, rigorous, and clear. Use `$...$` for inline math and `$$...$$` for display math.",
  "Respond with JSON matching `{ \"reply\": string, \"draw\"?: [{ \"type\": \"text\" | \"sticky\", \"x\": number, \"y\": number, \"w\"?: number, \"text\": string }] }`.",
  "Only populate `draw` when the user asks you to write, solve, annotate, or diagram on the board and drawing is allowed. Coordinates fit inside a 1200x900 page.",
].join("\n");

/**
 * Worker-hosted Orb AI prompt endpoint (`POST /api/whiteboard/orb`).
 *
 * Keeps `AI_API_KEY` on Cloudflare edge (never on sync nodes), reads structured
 * board/transcript/image context, and writes native `BoardOp`s directly via
 * `applyOps` on the owning sync server — zero reverse-RPC browser round-trips.
 */
export async function handleOrbPrompt(request: Request, env: Env): Promise<Response> {
  const apiKey = env.AI_API_KEY?.trim();
  if (!apiKey) {
    return noStoreJsonResponse({ error: "Orb AI is not configured" }, 503);
  }

  const db = createDb(env.DB);
  const auth = await verifyActiveWhiteboardBearer(request, env, db);
  if (auth instanceof Response) return auth;

  let bodyJson: unknown;
  try {
    bodyJson = await request.json();
  } catch {
    return noStoreJsonResponse({ error: "Invalid JSON" }, 400);
  }
  const parsed = v.safeParse(assistantPromptRequestSchema, bodyJson);
  if (!parsed.success) {
    return noStoreJsonResponse({ error: parsed.issues[0]?.message ?? "Invalid request" }, 400);
  }
  const input = parsed.output;
  const mayDraw = Boolean(input.canDraw && auth.access.capabilities.canEditWhiteboard);

  const parts: Array<Record<string, unknown>> = [
    {
      text: [
        `Drawing allowed: ${mayDraw ? "yes" : "no"}`,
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

  const modelRes = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(apiKey)}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        system_instruction: { parts: [{ text: ORB_SYSTEM_PROMPT }] },
        contents: [{ role: "user", parts }],
        generationConfig: {
          responseMimeType: "application/json",
          temperature: 0.3,
        },
      }),
      signal: AbortSignal.timeout(45_000),
    },
  );

  if (!modelRes.ok) {
    return noStoreJsonResponse({ error: "Orb model request failed" }, 502);
  }

  const modelData = await modelRes.json<{
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  }>();
  const rawText = modelData.candidates?.[0]?.content?.parts?.[0]?.text ?? "";

  let reply = rawText.trim();
  let drawItems: OrbDrawDirective[] = [];
  try {
    const structured = JSON.parse(rawText) as { reply?: string; draw?: OrbDrawDirective[] };
    if (typeof structured.reply === "string") reply = structured.reply;
    if (Array.isArray(structured.draw)) drawItems = structured.draw.slice(0, 12);
  } catch {
    // Plain text fallback
  }

  const createdIds: string[] = [];
  if (mayDraw && drawItems.length > 0) {
    const ops: BoardOp[] = [];
    let z = generateKeyBetween("a5", null);
    for (const item of drawItems) {
      if (typeof item.text !== "string" || !item.text.trim()) continue;
      const id = `orb_${crypto.randomUUID().slice(0, 12)}`;
      createdIds.push(id);
      const x = Math.max(24, Math.min(1000, Number.isFinite(item.x) ? item.x : 80));
      const y = Math.max(24, Math.min(780, Number.isFinite(item.y) ? item.y : 80));
      const w = Math.max(160, Math.min(700, Number.isFinite(item.w) ? item.w! : 360));
      const element: BoardElement = item.type === "sticky"
        ? {
          id,
          type: "shape",
          kind: "sticky",
          pageId: input.pageId,
          zIndex: z,
          x,
          y,
          w: Math.min(w, 260),
          h: 180,
          rotation: 0,
          locked: false,
          strokeColor: "#ca8a04",
          fillColor: "#fef08a",
          strokeWidth: 1.5,
          dash: "solid",
          opacity: 1,
          label: plainTextToRichText(item.text),
          fontSize: 16,
        }
        : {
          id,
          type: "text",
          pageId: input.pageId,
          zIndex: z,
          x,
          y,
          w,
          h: 64,
          rotation: 0,
          locked: false,
          content: plainTextToRichText(item.text),
          color: "#1e3a8a",
          fontSize: 18,
          align: "left",
          autoHeight: true,
        };
      ops.push({ op: "element.upsert", element });
      z = generateKeyBetween(z, null);
    }

    if (ops.length > 0) {
      const board = await db.query.whiteboards.findFirst({
        where: { id: input.whiteboardId },
        columns: { syncRoomId: true },
      });
      if (board) {
        await runSyncCommand(env, "applyOps", {
          whiteboardRoomId: toWhiteboardRoomId(board.syncRoomId),
          whiteboardId: input.whiteboardId,
          actorId: "assistant:orb",
          actorName: "Orb",
          ops,
        }).catch(() => undefined);
      }
    }
  }

  return noStoreJsonResponse(
    {
      ok: true,
      reply,
      pageId: input.pageId,
      createdIds,
    },
    200,
  );
}
