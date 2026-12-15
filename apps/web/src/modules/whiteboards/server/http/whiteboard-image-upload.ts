import { createDb } from "@orbmeet/db";
import {
  buildWhiteboardAssetApiPath,
  buildWhiteboardDocumentAssetKey,
} from "@orbmeet/whiteboard-core/whiteboard-asset-key";
import { generateId } from "@/lib/ids";
import { putR2ObjectWithRetry } from "@/modules/assets/server/immutable-upload";
import { enqueueR2ObjectCleanup, keepR2ObjectStatement } from "@/modules/assets/server/r2-cleanup.server";
import {
  releaseUploadReservation,
  releaseUploadReservationStatement,
  reserveUploadBytes,
} from "@/modules/assets/server/upload-reservations";
import { loadSpaceEntitlement } from "@/modules/billing/server/entitlements.server";
import {
  insertCommittedWhiteboardAssetStatement,
  type WhiteboardAssetUploader,
} from "@/modules/whiteboards/server/assets";
import { isWhiteboardImageHeader } from "@/modules/whiteboards/server/upload-image-format";
import { withD1Retry } from "@/platform/database/db-utils";
import { enforceRateLimit, rateLimitErrorResponse } from "@/platform/http/rate-limit.server";
import { verifyActiveWhiteboardBearer } from "./active-whiteboard-auth";
import { noStoreJsonResponse } from "./json-proxy-helpers";

const MAX_WHITEBOARD_IMAGE_SIZE = 25 * 1024 * 1024;
const MAX_GUEST_WHITEBOARD_IMAGE_SIZE = 10 * 1024 * 1024;

const EXTENSION_BY_MIME: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};

function normalizeMimeType(raw: string | null): string | null {
  if (!raw) return null;
  const base = raw.split(";")[0]?.trim().toLowerCase() ?? "";
  return Object.hasOwn(EXTENSION_BY_MIME, base) ? base : null;
}

function sanitizeFilename(raw: string | null, ext: string): string {
  const trimmed = raw?.trim();
  if (!trimmed) return `image.${ext}`;
  const safe = trimmed.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 200);
  return safe || `image.${ext}`;
}

async function readBoundedBytes(
  request: Request,
  maxBytes: number,
): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; status: 400 | 413; error: string }> {
  const header = request.headers.get("content-length");
  if (header !== null) {
    const declared = Number(header);
    if (!Number.isSafeInteger(declared) || declared < 0) {
      return { ok: false, status: 400, error: "Invalid Content-Length header" };
    }
    if (declared === 0) {
      return { ok: false, status: 400, error: "Empty image upload" };
    }
    if (declared > maxBytes) {
      return { ok: false, status: 413, error: "Image exceeds maximum upload size" };
    }
  }
  if (!request.body) {
    return { ok: false, status: 400, error: "Empty image upload" };
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { ok: false, status: 413, error: "Image exceeds maximum upload size" };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (total === 0) {
    return { ok: false, status: 400, error: "Empty image upload" };
  }
  if (chunks.length === 1) {
    return { ok: true, bytes: chunks[0] };
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (let i = 0; i < chunks.length; i += 1) {
    combined.set(chunks[i], offset);
    offset += chunks[i].byteLength;
    chunks[i] = new Uint8Array(0);
  }
  return { ok: true, bytes: combined };
}

/**
 * Single-round-trip whiteboard image upload (`POST /api/whiteboard/image-upload`):
 * 1. Verifies live whiteboard bearer JWT (meeting or solo, member or guest) with edit access.
 * 2. Reads bounded image bytes and verifies magic-byte signature once in memory.
 * 3. Reserves quota, writes directly to the final immutable R2 key (with 10001 retry),
 *    and commits the asset row + releases reservation + cancels cleanup in one D1 batch.
 */
export async function handleWhiteboardImageUpload(request: Request, env: Env): Promise<Response> {
  const db = createDb(env.DB);
  const auth = await verifyActiveWhiteboardBearer(request, env, db);
  if (auth instanceof Response) return auth;

  if (!auth.access.canEditWhiteboard) {
    return noStoreJsonResponse({ error: "Whiteboard edit access is required" }, 403);
  }

  const rateKey = auth.access.userId
    ? `upload:${auth.access.userId}`
    : auth.access.admissionId
      ? `upload:guest:${auth.access.admissionId}`
      : `upload:${auth.syncRoomId}`;
  try {
    await enforceRateLimit(env, rateKey);
  } catch (error) {
    return rateLimitErrorResponse(error, "whiteboard-image-upload");
  }

  const url = new URL(request.url);
  const whiteboardId = url.searchParams.get("whiteboardId")?.trim() ?? "";
  if (!whiteboardId) {
    return noStoreJsonResponse({ error: "Missing whiteboardId" }, 400);
  }

  const mimeType = normalizeMimeType(request.headers.get("content-type"));
  if (!mimeType) {
    return noStoreJsonResponse(
      { error: "Unsupported image type (use PNG, JPEG, WebP, or GIF)" },
      400,
    );
  }

  const board = await db.query.whiteboards.findFirst({
    where: { id: whiteboardId, status: "active" },
    columns: { id: true, syncRoomId: true, spaceId: true },
  });
  if (!board || board.syncRoomId !== auth.syncRoomId) {
    return noStoreJsonResponse({ error: "Whiteboard not found" }, 404);
  }

  const isGuest = !auth.access.userId;
  const maxBytes = isGuest ? MAX_GUEST_WHITEBOARD_IMAGE_SIZE : MAX_WHITEBOARD_IMAGE_SIZE;
  const bodyResult = await readBoundedBytes(request, maxBytes);
  if (!bodyResult.ok) {
    return noStoreJsonResponse(
      {
        error: bodyResult.status === 413 && isGuest
          ? "Guest whiteboard uploads are limited to 10 MB"
          : bodyResult.error,
      },
      bodyResult.status,
    );
  }

  const { bytes } = bodyResult;
  if (bytes.byteLength < 12 || !isWhiteboardImageHeader(mimeType, bytes.subarray(0, 12))) {
    return noStoreJsonResponse({ error: "Uploaded file is not a valid image" }, 400);
  }

  let uploader: WhiteboardAssetUploader;
  if (auth.access.userId) {
    uploader = { uploadedByUserId: auth.access.userId, guestAdmissionId: null };
  } else if (auth.access.admissionId) {
    uploader = { uploadedByUserId: null, guestAdmissionId: auth.access.admissionId };
  } else {
    return noStoreJsonResponse({ error: "Forbidden" }, 403);
  }

  const entitlement = await loadSpaceEntitlement(db, board.spaceId);
  const assetId = generateId("WHITEBOARD_ASSET");
  const ext = EXTENSION_BY_MIME[mimeType];
  const r2Key = buildWhiteboardDocumentAssetKey(whiteboardId, assetId, ext);
  const filename = sanitizeFilename(url.searchParams.get("filename"), ext);
  const scope = `whiteboard:${whiteboardId}`;

  try {
    await reserveUploadBytes(db, {
      id: assetId,
      principal: entitlement.billingPrincipal,
      scope,
      bytes: bytes.byteLength,
      limitBytes: entitlement.limits.maxStorageBytes,
    });
  } catch (error) {
    if (error instanceof Error && error.message === "upload_quota_exceeded") {
      return noStoreJsonResponse(
        { error: isGuest ? "Guest whiteboard upload quota exceeded" : "Storage quota exceeded" },
        403,
      );
    }
    throw error;
  }

  let committed = false;
  try {
    await enqueueR2ObjectCleanup(db, [r2Key], new Date(), { referenceWithinMs: 10 * 60_000 });

    const written = await putR2ObjectWithRetry(
      env.R2_BUCKET,
      r2Key,
      async () => bytes,
      {
        onlyIf: new Headers({ "If-None-Match": "*" }),
        httpMetadata: { contentType: mimeType },
        customMetadata: { uploadOwner: assetId },
      },
    );
    if (!written) {
      throw new Error(`Failed writing Whiteboard asset ${assetId}`);
    }

    await withD1Retry(
      () =>
        db.batch([
          insertCommittedWhiteboardAssetStatement(db, {
            id: assetId,
            whiteboardId,
            spaceId: board.spaceId,
            r2Key,
            filename,
            mimeType,
            size: bytes.byteLength,
            uploader,
          }),
          releaseUploadReservationStatement(db, {
            id: assetId,
            principal: entitlement.billingPrincipal,
            scope,
          }),
          keepR2ObjectStatement(db, r2Key),
        ]),
      { idempotent: true },
    );
    committed = true;

    return noStoreJsonResponse(
      {
        assetUrl: buildWhiteboardAssetApiPath(r2Key),
        mimeType,
        size: bytes.byteLength,
      },
      200,
    );
  } finally {
    if (!committed) {
      await releaseUploadReservation(db, {
        id: assetId,
        principal: entitlement.billingPrincipal,
        scope,
      }).catch(() => undefined);
    }
  }
}
