import "@tanstack/react-start/server-only";
import type { Database } from "@orbmeet/db";
import { placeNode } from "@orbmeet/nodes";
import { postSignedJson } from "@orbmeet/primitives";
import * as v from "valibot";
import { AppError, Errors } from "@/lib/app-errors";
import { logWarn } from "@/lib/logger";
import {
  isServiceDown,
  isServiceHealthy,
  probeWhiteboardNode,
  readNodeHealth,
  recordNodeProbe,
} from "@/platform/realtime/node-health.server";
import { whiteboardNodes, type WhiteboardNode } from "./config.server";

const PDF_SIDECAR_TIMEOUT_MS = 120_000;

const rasterizeResponseSchema = v.object({
  ok: v.literal(true),
  totalPages: v.number(),
  pages: v.array(
    v.object({
      pageNumber: v.number(),
      assetKey: v.string(),
      width: v.number(),
      height: v.number(),
      bytes: v.number(),
    }),
  ),
});

const exportPdfResponseSchema = v.object({
  ok: v.literal(true),
  size: v.number(),
  pages: v.number(),
});

export type RasterizedPdfResponse = v.InferOutput<typeof rasterizeResponseSchema>;
export type ExportPdfResponse = v.InferOutput<typeof exportPdfResponseSchema>;

/** Pick any healthy node running the stateless `whiteboard-pdf` sidecar. */
export async function pickPdfSidecarNode(
  db: Database,
  env: Pick<Env, "NODES">,
  spreadKey: string,
): Promise<WhiteboardNode> {
  const nodes = whiteboardNodes(env);
  if (nodes.length === 0) throw Errors.CONFIG_ERROR("PDF service not configured");
  const health = await readNodeHealth(db, "whiteboard");
  const pick = (up: (node: WhiteboardNode) => boolean) =>
    placeNode(nodes.filter(up), { spreadKey });
  const node =
    pick((candidate) => isServiceHealthy(health.get(candidate.id)) && candidate.weight > 0)
    ?? pick((candidate) => !isServiceDown(health.get(candidate.id)) && candidate.weight > 0)
    ?? pick((candidate) => isServiceHealthy(health.get(candidate.id)))
    ?? pick((candidate) => !isServiceDown(health.get(candidate.id)))
    ?? pick(() => true);
  if (!node) throw Errors.CONFIG_ERROR("PDF service not configured");
  return node;
}

/** Probe every node's `whiteboard-pdf` sidecar health endpoint and surface failures. */
export async function checkPdfSidecarNodes(
  db: Database,
  env: Pick<Env, "NODES">,
  now = new Date(),
): Promise<void> {
  const failed: string[] = [];
  await Promise.all(whiteboardNodes(env).map(async (node) => {
    const ok = await probeWhiteboardNode(node);
    await recordNodeProbe(db, node.id, "whiteboard", ok, now);
    if (!ok) failed.push(node.id);
  }));
  if (failed.length > 0) {
    throw new Error(`PDF sidecar health probe failed for node(s): ${failed.sort().join(", ")}`);
  }
}

function sidecarUrl(node: WhiteboardNode, path: string): string {
  const base = node.whiteboardUrl.replace(/\/+$/, "");
  return `${base}/pdf${path}`;
}

async function postPdfSidecar<T>(
  node: WhiteboardNode,
  path: string,
  body: Record<string, unknown>,
  schema: v.GenericSchema<unknown, T>,
): Promise<T> {
  let response: Response;
  try {
    response = await postSignedJson(sidecarUrl(node, path), body, node.commandKeyring, {
      timeoutMs: PDF_SIDECAR_TIMEOUT_MS,
    });
  } catch (error) {
    logWarn("[whiteboard-pdf] sidecar request failed", { node: node.id, path }, error);
    throw new AppError("WHITEBOARD_UNAVAILABLE", "PDF service unavailable", 503);
  }
  if (!response.ok) {
    const detail = (await response.json().catch(() => ({}))) as { error?: string };
    logWarn("[whiteboard-pdf] sidecar returned error", {
      node: node.id,
      path,
      status: response.status,
      error: detail.error,
    });
    throw new AppError(
      "WHITEBOARD_UNAVAILABLE",
      detail.error ?? `PDF service failed (${response.status})`,
      response.status >= 400 && response.status < 500 ? response.status : 502,
    );
  }
  const parsed = v.safeParse(schema, await response.json());
  if (!parsed.success) {
    throw new AppError("WHITEBOARD_UNAVAILABLE", "Invalid PDF service response", 502);
  }
  return parsed.output;
}

/** Rasterize a PDF stored in R2 into PNG page assets via the node's isolated `whiteboard-pdf` sidecar. */
export async function rasterizePdfOnNode(
  node: WhiteboardNode,
  input: {
    whiteboardId: string;
    importId: string;
    sourceKey: string;
    startPage?: number;
    endPage?: number;
  },
): Promise<RasterizedPdfResponse> {
  return postPdfSidecar(node, "/rasterize", input, rasterizeResponseSchema);
}

/**
 * Render one or more captured R2 board snapshots into a single PDF directly
 * inside R2 via `whiteboard-pdf` without buffering board JSONs in Worker RAM.
 */
export async function exportBoardPdfOnNode(
  node: WhiteboardNode,
  input: {
    snapshotSources: Array<{
      r2Key: string;
      recordedPageIds: string[];
      allowedAssetKeys: string[];
    }>;
    destinationKey: string;
  },
): Promise<ExportPdfResponse> {
  return postPdfSidecar(node, "/export-pdf", input, exportPdfResponseSchema);
}
