import { createDb } from "@orbmeet/db";
import { estimatePdfImportReserveBytes, PDF_MAX_IMPORT_PAGES, PDF_MAX_IMPORT_SIZE } from "@orbmeet/whiteboard-core/pdf-geometry";
import { whiteboardPdfImportPrefix } from "@orbmeet/whiteboard-core/whiteboard-asset-key";
import { toWhiteboardRoomId } from "@orbmeet/whiteboard-core/whiteboard-room-id";
import { Errors } from "@/lib/app-errors";
import { logWarn } from "@/lib/logger";
import { enforceRateLimit, rateLimitErrorResponse } from "@/platform/http/rate-limit.server";
import { enqueueR2ObjectCleanup } from "@/modules/assets/server/r2-cleanup.server";
import { releaseUploadReservation, reserveUploadBytes } from "@/modules/assets/server/upload-reservations";
import { loadSpaceEntitlement } from "@/modules/billing/server/entitlements.server";
import {
  commitPdfImportAssets,
  retireUnplacedPdfImportAssets,
  type WhiteboardAssetUploader,
} from "@/modules/whiteboards/server/assets";
import { pickPdfSidecarNode, rasterizePdfOnNode } from "@/modules/whiteboards/server/pdf-sidecar.server";
import { expectSyncCommand, newCommandId, sendSyncCommand } from "@/modules/whiteboards/server/sync-commands.server";
import { verifyActiveWhiteboardBearer } from "./active-whiteboard-auth";
import { noStoreJsonResponse } from "./json-proxy-helpers";

const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d] as const; // %PDF-
const MAX_GUEST_PDF_IMPORT_BYTES = 50 * 1024 * 1024;

function hasPdfSignature(bytes: Uint8Array): boolean {
  if (bytes.byteLength < PDF_MAGIC.length) return false;
  for (let i = 0; i < PDF_MAGIC.length; i += 1) {
    if (bytes[i] !== PDF_MAGIC[i]) return false;
  }
  return true;
}

function parseDeclaredContentLength(request: Request, maxBytes: number): { ok: true; length: number | null } | { ok: false; status: 400 | 413; error: string } {
  const header = request.headers.get("content-length");
  if (header === null) return { ok: true, length: null };
  const declared = Number(header);
  if (!Number.isSafeInteger(declared) || declared < 0) {
    return { ok: false, status: 400, error: "Invalid Content-Length header" };
  }
  if (declared === 0) {
    return { ok: false, status: 400, error: "Empty PDF upload" };
  }
  if (declared > maxBytes) {
    return { ok: false, status: 413, error: "PDF exceeds maximum import size" };
  }
  return { ok: true, length: declared };
}

async function readBoundedRequestBytes(
  request: Request,
  maxBytes: number,
): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; status: 400 | 413; error: string }> {
  const declared = parseDeclaredContentLength(request, maxBytes);
  if (!declared.ok) return declared;
  if (!request.body) {
    return { ok: false, status: 400, error: "Empty PDF upload" };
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
        return { ok: false, status: 413, error: "PDF exceeds maximum import size" };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (total === 0) {
    return { ok: false, status: 400, error: "Empty PDF upload" };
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
 * Stream a known-length PDF upload straight into R2 via `FixedLengthStream`,
 * verifying the `%PDF-` magic header on the first bytes without buffering the
 * full 50 MiB document in Worker isolate RAM.
 */
async function streamPdfUploadToR2(
  request: Request,
  bucket: R2Bucket,
  sourceKey: string,
  expectedLength: number,
): Promise<{ ok: true } | { ok: false; status: 400 | 413; error: string }> {
  if (!request.body) {
    return { ok: false, status: 400, error: "Empty PDF upload" };
  }
  const reader = request.body.getReader();
  const headChunks: Uint8Array[] = [];
  let headBytes = 0;
  try {
    while (headBytes < PDF_MAGIC.length) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      headChunks.push(value);
      headBytes += value.byteLength;
    }
    const header = new Uint8Array(Math.min(headBytes, PDF_MAGIC.length));
    let copied = 0;
    for (const chunk of headChunks) {
      const take = Math.min(chunk.byteLength, PDF_MAGIC.length - copied);
      header.set(chunk.subarray(0, take), copied);
      copied += take;
      if (copied >= PDF_MAGIC.length) break;
    }
    if (!hasPdfSignature(header)) {
      await reader.cancel().catch(() => undefined);
      return { ok: false, status: 400, error: "File is not a valid PDF document" };
    }
    const fixed = new FixedLengthStream(expectedLength);
    const writer = fixed.writable.getWriter();
    const putPromise = bucket.put(sourceKey, fixed.readable, {
      httpMetadata: { contentType: "application/pdf" },
    });
    let streamed = 0;
    try {
      for (const chunk of headChunks) {
        streamed += chunk.byteLength;
        if (streamed > expectedLength) {
          throw new Error("payload_exceeds_content_length");
        }
        await writer.write(chunk);
      }
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        streamed += value.byteLength;
        if (streamed > expectedLength) {
          throw new Error("payload_exceeds_content_length");
        }
        await writer.write(value);
      }
      if (streamed !== expectedLength) {
        throw new Error("payload_truncated");
      }
      await writer.close();
    } catch (error) {
      await writer.abort(error).catch(() => undefined);
      await putPromise.catch(() => undefined);
      if (error instanceof Error && error.message === "payload_exceeds_content_length") {
        return { ok: false, status: 413, error: "PDF exceeds maximum import size" };
      }
      return { ok: false, status: 400, error: "Incomplete PDF upload" };
    }
    await putPromise;
    return { ok: true };
  } finally {
    reader.releaseLock();
  }
}

/**
 * End-to-end PDF import endpoint (`POST /api/whiteboard/pdf-import`):
 * 1. Verifies live whiteboard bearer JWT with edit capability.
 * 2. Validates PDF header & size and reserves Space storage quota.
 * 3. Stages source PDF in R2 and asks the node's isolated `whiteboard-pdf` sidecar to rasterize.
 * 4. Commits rendered PNG page assets into D1 (`whiteboard_assets`) before revealing them.
 * 5. Inserts locked background pages into the live room via `insertPdfPages`.
 */
export async function handlePdfImport(request: Request, env: Env): Promise<Response> {
  const db = createDb(env.DB);
  const auth = await verifyActiveWhiteboardBearer(request, env, db);
  if (auth instanceof Response) return auth;

  if (!auth.access.capabilities.canEditWhiteboard) {
    return noStoreJsonResponse({ error: "Whiteboard edit access is required" }, 403);
  }

  const rateKey = `whiteboard:pdf-import:${auth.access.userId ?? auth.access.admissionId ?? auth.syncRoomId}`;
  try {
    await enforceRateLimit(env, rateKey);
  } catch (error) {
    return rateLimitErrorResponse(error, "whiteboard-pdf-import");
  }

  const url = new URL(request.url);
  const whiteboardId = url.searchParams.get("whiteboardId") ?? "";
  const afterPageParam = url.searchParams.get("afterPageNumber");
  const afterPageNumber = afterPageParam !== null ? Number.parseInt(afterPageParam, 10) : undefined;
  if (!whiteboardId) {
    return noStoreJsonResponse({ error: "Missing whiteboardId" }, 400);
  }

  const board = await db.query.whiteboards.findFirst({
    where: { id: whiteboardId, status: "active" },
    columns: { id: true, syncRoomId: true, spaceId: true },
  });
  if (!board || board.syncRoomId !== auth.syncRoomId) {
    return noStoreJsonResponse({ error: "Whiteboard not found" }, 404);
  }

  const declared = parseDeclaredContentLength(request, PDF_MAX_IMPORT_SIZE);
  if (!declared.ok) {
    return noStoreJsonResponse({ error: declared.error }, declared.status);
  }
  let pdfBytes: Uint8Array | null = null;
  let uploadSizeBytes: number;
  if (declared.length !== null && typeof FixedLengthStream === "function") {
    uploadSizeBytes = declared.length;
  } else {
    const bodyResult = await readBoundedRequestBytes(request, PDF_MAX_IMPORT_SIZE);
    if (!bodyResult.ok) {
      return noStoreJsonResponse({ error: bodyResult.error }, bodyResult.status);
    }
    pdfBytes = bodyResult.bytes;
    if (!hasPdfSignature(pdfBytes)) {
      return noStoreJsonResponse({ error: "File is not a valid PDF document" }, 400);
    }
    uploadSizeBytes = pdfBytes.byteLength;
  }

  const importId = crypto.randomUUID();
  const pdfNode = await pickPdfSidecarNode(db, env, importId).catch(() => null);
  if (!pdfNode) {
    return noStoreJsonResponse({ error: "PDF service unavailable" }, 503);
  }
  const sourceKey = `staging/whiteboard-pdf-import/${whiteboardId}/${importId}.pdf`;
  const scope = `whiteboard:${whiteboardId}:pdf-import:${importId}`;
  const entitlement = await loadSpaceEntitlement(db, board.spaceId);
  const estimatedBytes = estimatePdfImportReserveBytes(uploadSizeBytes);
  if (!auth.access.userId && estimatedBytes > MAX_GUEST_PDF_IMPORT_BYTES) {
    return noStoreJsonResponse({ error: "Guest Whiteboard import quota exceeded" }, 403);
  }

  try {
    await reserveUploadBytes(db, {
      id: importId,
      principal: entitlement.billingPrincipal,
      scope,
      bytes: estimatedBytes,
      limitBytes: entitlement.limits.maxStorageBytes,
    });
  } catch (error) {
    if (error instanceof Error && error.message === "upload_quota_exceeded") {
      return noStoreJsonResponse({ error: "Storage quota exceeded" }, 403);
    }
    throw error;
  }

  let uploader: WhiteboardAssetUploader;
  if (auth.access.userId) {
    uploader = { uploadedByUserId: auth.access.userId, guestAdmissionId: null };
  } else if (auth.access.admissionId) {
    uploader = { uploadedByUserId: null, guestAdmissionId: auth.access.admissionId };
  } else {
    throw Errors.FORBIDDEN();
  }

  let uploadedPageKeys: string[] = [];
  let rasterizeStarted = false;
  let commitStarted = false;
  let cleanup: "unregistered" | "retire" | "keep" = "unregistered";
  try {
    await enqueueR2ObjectCleanup(db, [sourceKey], new Date(), { referenceWithinMs: 5 * 60_000 });
    if (pdfBytes) {
      await env.R2_BUCKET.put(sourceKey, pdfBytes, {
        httpMetadata: { contentType: "application/pdf" },
      });
    } else {
      const streamed = await streamPdfUploadToR2(request, env.R2_BUCKET, sourceKey, uploadSizeBytes);
      if (!streamed.ok) {
        return noStoreJsonResponse({ error: streamed.error }, streamed.status);
      }
    }

    rasterizeStarted = true;
    const rasterized = await rasterizePdfOnNode(pdfNode, {
      whiteboardId,
      importId,
      sourceKey,
    });
    uploadedPageKeys = rasterized.pages.map((p) => p.assetKey);
    if (rasterized.totalPages > PDF_MAX_IMPORT_PAGES) {
      return noStoreJsonResponse({ error: `PDF exceeds the import limit of ${PDF_MAX_IMPORT_PAGES} pages` }, 413);
    }
    if (rasterized.pages.length === 0) {
      return noStoreJsonResponse({ error: "PDF contained no renderable pages" }, 400);
    }
    if (rasterized.pages.length !== rasterized.totalPages || rasterized.pages.some((p, i) => p.pageNumber !== i + 1)) {
      return noStoreJsonResponse({ error: "Could not render every page of the PDF" }, 502);
    }

    // Re-verify edit access after the potentially slow rasterization step so a
    // participant revoked or removed mid-import cannot commit pages to the board.
    // Skip the shared per-IP asset limiter on this post-work re-check so image
    // fetches from the same IP cannot turn a completed rasterize into a false 403.
    const recheck = await verifyActiveWhiteboardBearer(request, env, db, { skipRateLimit: true });
    if (
      recheck instanceof Response
      || recheck.syncRoomId !== board.syncRoomId
      || !recheck.access.capabilities.canEditWhiteboard
    ) {
      return noStoreJsonResponse({ error: "Whiteboard edit access is required" }, 403);
    }

    const totalActualBytes = rasterized.pages.reduce((sum, p) => sum + p.bytes, 0);
    if (!auth.access.userId && totalActualBytes > MAX_GUEST_PDF_IMPORT_BYTES) {
      return noStoreJsonResponse({ error: "Guest Whiteboard import quota exceeded" }, 403);
    }
    try {
      await reserveUploadBytes(db, {
        id: importId,
        principal: entitlement.billingPrincipal,
        scope,
        bytes: totalActualBytes,
        limitBytes: entitlement.limits.maxStorageBytes,
      });
    } catch (error) {
      if (error instanceof Error && error.message === "upload_quota_exceeded") {
        return noStoreJsonResponse({ error: "Storage quota exceeded" }, 403);
      }
      throw error;
    }

    commitStarted = true;
    await commitPdfImportAssets(db, {
      whiteboardId,
      spaceId: board.spaceId,
      importId,
      pages: rasterized.pages.map((p) => ({ r2Key: p.assetKey, size: p.bytes })),
      uploader,
    });
    // Once registered, an ambiguous transport failure must leave the images available.
    cleanup = "keep";
    const placementResult = await sendSyncCommand(
      env,
      "insertPdfPages",
      {
        whiteboardRoomId: toWhiteboardRoomId(board.syncRoomId),
        whiteboardId,
        commandId: newCommandId(),
        ...(afterPageNumber !== undefined && Number.isFinite(afterPageNumber) && afterPageNumber >= 0
          ? { afterPageNumber }
          : {}),
        pages: rasterized.pages.map((p) => ({
          assetKey: p.assetKey,
          width: p.width,
          height: p.height,
          pageNumber: p.pageNumber,
          importId,
        })),
      },
    );
    if (!placementResult.ok && placementResult.reason !== "unavailable") cleanup = "retire";
    const inserted = expectSyncCommand(placementResult);

    return noStoreJsonResponse(
      {
        ok: true,
        insertedPageIds: inserted.insertedPageIds,
        firstPageNumber: inserted.firstPageNumber,
        totalPages: rasterized.totalPages,
      },
      200,
    );
  } finally {
    if (cleanup === "retire" || (cleanup === "unregistered" && commitStarted)) {
      // Retire any D1 rows committed (fully or partially before an error) so they
      // never leak quota as dangling `committed` records.
      await retireUnplacedPdfImportAssets(db, {
        whiteboardId,
        importId,
        placedKeys: [],
      }).catch((err) => {
        logWarn("[whiteboard-pdf] failed retiring unplaced PDF import assets", { whiteboardId, importId }, err);
      });
      // For a partial commit failure, enqueue any uploaded R2 objects for cleanup
      // instead of deleting them before D1 retirement settles.
      if (cleanup === "unregistered" && uploadedPageKeys.length > 0) {
        await enqueueR2ObjectCleanup(db, uploadedPageKeys).catch((err) => {
          logWarn("[whiteboard-pdf] failed enqueuing uncommitted PDF page assets", { whiteboardId, importId }, err);
        });
      }
    } else if (cleanup === "unregistered") {
      const keysToDelete = new Set(uploadedPageKeys);
      if (rasterizeStarted && keysToDelete.size === 0) {
        // Rasterization may have uploaded partial PNGs before failing or timing out.
        const prefix = whiteboardPdfImportPrefix(whiteboardId, importId);
        const listed = await env.R2_BUCKET.list({ prefix, limit: 200 }).catch(() => null);
        if (listed) {
          for (const obj of listed.objects) keysToDelete.add(obj.key);
        }
      }
      if (keysToDelete.size > 0) {
        await Promise.all(
          [...keysToDelete].map((key) =>
            env.R2_BUCKET.delete(key).catch((err) => {
              logWarn("[whiteboard-pdf] failed deleting uncommitted PDF page asset", { key }, err);
            }),
          ),
        );
      }
    }
    await env.R2_BUCKET.delete(sourceKey).catch((err) => {
      logWarn("[whiteboard-pdf] failed deleting staged PDF source", { sourceKey }, err);
    });
    await releaseUploadReservation(db, {
      id: importId,
      principal: entitlement.billingPrincipal,
      scope,
    }).catch(() => undefined);
  }
}
