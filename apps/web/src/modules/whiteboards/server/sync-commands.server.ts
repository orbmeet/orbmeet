import "@tanstack/react-start/server-only";
import { createDb } from "@orbmeet/db";
import type { BoardDocument } from "@orbmeet/whiteboard-core/document";
import { readSnapshotMetadata, SNAPSHOT_METADATA } from "@orbmeet/whiteboard-core/document-keys";
import {
  computeBoardContentHash,
  extractBoardAssetKeys,
  validateBoardDocument,
} from "@orbmeet/whiteboard-core/snapshot";
import {
  sanitizeDocumentAssetsForManifest,
  selectCapturedHandoutDocument,
} from "./handout-pages";
import {
  syncCommandFailure,
  type SnapshotMeta,
  type SyncCommandName,
  type SyncCommandRequest,
  type SyncCommandResult,
  type SyncCommandSuccess,
} from "@orbmeet/whiteboard-core/sync-commands";
import { syncRoomIdFromWhiteboardRoomId } from "@orbmeet/whiteboard-core/whiteboard-room-id";
import { AppError, Errors } from "@/lib/app-errors";
import { generateId } from "@/lib/ids";
import { nodeForNewBoard, placeBoard, type BoardPlacement } from "./board-placement.server";
import { isWhiteboardConfigured, whiteboardNodes, type WhiteboardNode } from "./config.server";
import { postSyncCommand } from "./sync-command-transport.server";

export function newCommandId(): string {
  return generateId("SYNC_COMMAND");
}

export type SyncCommandTarget = { node: WhiteboardNode; generation?: number } | BoardPlacement;

async function commandTarget(env: Env, request: object): Promise<SyncCommandTarget> {
  const db = createDb(env.DB);
  const roomId = (request as { whiteboardRoomId?: unknown }).whiteboardRoomId;
  if (typeof roomId === "string") {
    const syncRoomId = syncRoomIdFromWhiteboardRoomId(roomId);
    const placement = syncRoomId ? await placeBoard(db, env, syncRoomId, { kind: "service" }) : null;
    if (placement) return placement;
  }
  return { node: await nodeForNewBoard(db, env, {}, crypto.randomUUID()) };
}

export async function sendSyncCommand<C extends SyncCommandName>(
  env: Env,
  name: C,
  request: SyncCommandRequest<C>,
  options: { timeoutMs?: number; target?: SyncCommandTarget } = {},
): Promise<SyncCommandResult<C>> {
  if (!isWhiteboardConfigured(env)) throw Errors.CONFIG_ERROR("Whiteboard not configured");
  if (name === "purge" && !options.target) {
    const nodes = whiteboardNodes(env);
    const results = await Promise.all(nodes.map((node) => postSyncCommand(node, name, request, options.timeoutMs)));
    return results.find((result) => !result.ok)
      ?? results[0]
      ?? syncCommandFailure("unavailable", "Whiteboard service unavailable");
  }
  const target = options.target ?? await commandTarget(env, request);
  const body = target.generation === undefined ? request : { ...request, generation: target.generation };
  return postSyncCommand(target.node, name, body, options.timeoutMs);
}

export function expectSyncCommand<C extends SyncCommandName>(
  result: SyncCommandResult<C>,
): SyncCommandSuccess<C> {
  if (result.ok) return result;
  switch (result.reason) {
    case "unavailable":
      throw new AppError("WHITEBOARD_UNAVAILABLE", "Whiteboard service unavailable", 503);
    case "forbidden":
      throw Errors.FORBIDDEN(result.message);
    case "not_found":
      throw Errors.NOT_FOUND("Whiteboard");
    case "rate_limited":
      throw Errors.RATE_LIMITED();
    case "invalid":
      throw Errors.VALIDATION(result.message);
    case "too_large":
      throw new AppError("WHITEBOARD_TOO_LARGE", result.message, 413, result.details);
    case "busy":
    case "conflict":
    case "expired":
      throw new AppError("CONFLICT", result.message, 409, result.details);
  }
}

export async function runSyncCommand<C extends SyncCommandName>(
  env: Env,
  name: C,
  request: SyncCommandRequest<C>,
  options: { target?: SyncCommandTarget } = {},
): Promise<SyncCommandSuccess<C>> {
  return expectSyncCommand(await sendSyncCommand(env, name, request, options));
}

/**
 * Read a stored `BoardDocument` snapshot natively from Cloudflare R2 — zero
 * round-trip through a Docker sync node.
 */
export async function readStoredSnapshot<T = BoardDocument>(env: Env, key: string): Promise<T | null> {
  const object = await env.R2_BUCKET.get(key);
  if (!object) return null;
  const raw = new Uint8Array(await object.arrayBuffer());
  const validated = validateBoardDocument(raw);
  if (!validated.ok) {
    throw Errors.VALIDATION(`Corrupted whiteboard snapshot: ${validated.message}`);
  }
  return validated.document as T;
}

/**
 * Read a stored snapshot together with its verified `SnapshotMeta` natively from R2.
 */
export async function readStoredSnapshotWithMeta(
  env: Env,
  key: string,
): Promise<{ document: BoardDocument; meta: SnapshotMeta } | null> {
  const object = await env.R2_BUCKET.get(key);
  if (!object) return null;
  const bytes = new Uint8Array(await object.arrayBuffer());
  const validated = validateBoardDocument(bytes);
  if (!validated.ok) {
    throw Errors.VALIDATION(`Corrupted whiteboard snapshot: ${validated.message}`);
  }
  const hash = await computeBoardContentHash(validated.document);
  const custom = readSnapshotMetadata(object.customMetadata);
  return {
    document: validated.document,
    meta: {
      key,
      hash,
      documentClock: custom.documentClock ?? 0,
      size: bytes.byteLength,
      assetKeys: extractBoardAssetKeys(validated.document),
    },
  };
}

/**
 * Validate and copy a stored snapshot natively inside Cloudflare R2 (used when
 * settling a meeting's pinned capture into an immutable revision).
 */
export async function copyStoredSnapshot(
  env: Env,
  sourceKey: string,
  destinationKey: string,
): Promise<{ copy: SnapshotMeta }> {
  const source = await env.R2_BUCKET.get(sourceKey);
  if (!source) throw Errors.NOT_FOUND("Whiteboard snapshot");
  const bytes = new Uint8Array(await source.arrayBuffer());
  const validated = validateBoardDocument(bytes);
  if (!validated.ok) throw Errors.VALIDATION(validated.message);

  const hash = await computeBoardContentHash(validated.document);
  const meta = readSnapshotMetadata(source.customMetadata);
  const documentClock = meta.documentClock ?? 0;
  const assetKeys = extractBoardAssetKeys(validated.document);

  await env.R2_BUCKET.put(destinationKey, bytes, {
    httpMetadata: { contentType: "application/json" },
    customMetadata: {
      [SNAPSHOT_METADATA.hash]: hash,
      [SNAPSHOT_METADATA.documentClock]: String(documentClock),
    },
  });

  return {
    copy: {
      key: destinationKey,
      hash,
      documentClock,
      size: bytes.byteLength,
      assetKeys,
    },
  };
}

/**
 * Single authoritative trust boundary for reading a captured Meeting whiteboard revision.
 * Applies both fail-closed handout page filtering (preserving handout order) and
 * `asset_manifest` sanitization so unpresented pages or forged cross-board R2 asset keys
 * can never leak to viewers, handoffs, AI summaries, or the `whiteboard-pdf` sidecar.
 */
export async function loadAuthorizedCapturedDocument(
  env: Env,
  input: {
    r2Key: string;
    recordedPageIds: readonly string[];
    /** When provided, strips any R2 asset not listed in the revision's authorized manifest. */
    assetManifest?: string | null;
    enforceAssetManifest?: boolean;
  },
): Promise<{ document: BoardDocument | null; pageIds: string[]; allowedAssetKeys: string[] }> {
  const snapshot = await readStoredSnapshot<BoardDocument>(env, input.r2Key);
  if (!snapshot) return { document: null, pageIds: [], allowedAssetKeys: [] };
  const selected = selectCapturedHandoutDocument(snapshot, input.recordedPageIds);
  if (!selected.document) return { document: null, pageIds: [], allowedAssetKeys: [] };
  if (input.enforceAssetManifest) {
    const sanitized = sanitizeDocumentAssetsForManifest(selected.document, input.assetManifest);
    return {
      document: sanitized.document,
      pageIds: selected.pageIds,
      allowedAssetKeys: sanitized.allowedAssetKeys,
    };
  }
  return {
    document: selected.document,
    pageIds: selected.pageIds,
    allowedAssetKeys: [],
  };
}
