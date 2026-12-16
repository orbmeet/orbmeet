import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { SIGNATURE_HEADER, verifySignedRequest, type Keyring } from "@orbmeet/primitives";
import type { BoardDocument } from "@orbmeet/whiteboard-core/document";
import {
  filterBoardDocumentAssets,
  filterBoardDocumentPages,
  validateBoardDocument,
} from "@orbmeet/whiteboard-core/snapshot";
import {
  buildWhiteboardPdfImportAssetKey,
  whiteboardAssetKeyOfSrc,
} from "@orbmeet/whiteboard-core/whiteboard-asset-key";
import { PDF_MAX_IMPORT_SIZE } from "@orbmeet/whiteboard-core/pdf-geometry";
import * as v from "valibot";
import { rasterizePdfPages } from "./mutool.ts";
import { exportBoardDocumentsToPdf } from "./pdf-export.ts";
import { renderPagePreviewSvg } from "./svg-preview.ts";

const SIGNATURE_HEADER_LOWER = SIGNATURE_HEADER.toLowerCase();

const MAX_TOTAL_EXPORT_PAGES = 500;
const MAX_CONCURRENT_RASTERIZATIONS = 2;
const MAX_CONCURRENT_EXPORTS = 2;
const MAX_EXPORT_ASSET_BYTES = 25 * 1024 * 1024;
const MAX_SNAPSHOT_BYTES = 25 * 1024 * 1024;

const safeKeySegmentSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(128),
  v.regex(/^[A-Za-z0-9._-]+$/, "Invalid key segment"),
  v.check((val) => val !== "." && val !== "..", "Invalid key segment"),
);

function isSafeRelativeKey(key: string): boolean {
  if (!key || key.startsWith("/") || key.includes("\\")) return false;
  const parts = key.split("/");
  return parts.every((part) => part.length > 0 && part !== "." && part !== "..");
}

const stagingKeySchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(512),
  v.check((key) => key.startsWith("staging/") && isSafeRelativeKey(key), "Key must reside under staging/"),
);

const snapshotSourceKeySchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(512),
  v.check(
    (key) => (key.startsWith("whiteboards/") || key.startsWith("internal/meetings/")) && isSafeRelativeKey(key),
    "Snapshot key must reside under whiteboards/ or internal/meetings/",
  ),
);

const rasterizeRequestSchema = v.strictObject({
  whiteboardId: safeKeySegmentSchema,
  importId: safeKeySegmentSchema,
  sourceKey: stagingKeySchema,
  startPage: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(1))),
  endPage: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(1))),
});

const allowedAssetKeysSchema = v.pipe(
  v.array(v.pipe(v.string(), v.minLength(1), v.maxLength(512))),
  v.maxLength(2_000),
);

const snapshotSourceSchema = v.strictObject({
  r2Key: snapshotSourceKeySchema,
  recordedPageIds: v.pipe(v.array(v.pipe(v.string(), v.minLength(1), v.maxLength(128))), v.maxLength(500)),
  allowedAssetKeys: allowedAssetKeysSchema,
});

const exportPdfRequestSchema = v.union([
  v.strictObject({
    snapshotSources: v.pipe(v.array(snapshotSourceSchema), v.minLength(1), v.maxLength(50)),
    destinationKey: stagingKeySchema,
  }),
  v.strictObject({
    document: v.unknown(),
    destinationKey: stagingKeySchema,
    allowedAssetKeys: allowedAssetKeysSchema,
  }),
  v.strictObject({
    documents: v.pipe(v.array(v.unknown()), v.minLength(1), v.maxLength(50)),
    destinationKey: stagingKeySchema,
    allowedAssetKeys: allowedAssetKeysSchema,
  }),
]);

function decodeInlineImageDataUrl(src: string): { bytes: Uint8Array; mimeType: string } | null {
  const match = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/i.exec(src);
  if (!match) return null;
  try {
    return {
      mimeType: match[1].toLowerCase(),
      bytes: new Uint8Array(Buffer.from(match[2], "base64")),
    };
  } catch {
    return null;
  }
}

const previewRequestSchema = v.strictObject({
  document: v.unknown(),
  destinationKey: stagingKeySchema,
});

async function readBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buf.byteLength;
    if (total > maxBytes) throw new Error("payload_too_large");
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

async function readBoundedResponseBytes(res: Response, maxBytes: number): Promise<Uint8Array | null> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => undefined);
    return null;
  }
  if (!res.body) {
    const buf = new Uint8Array(await res.arrayBuffer());
    return buf.byteLength <= maxBytes ? buf : null;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.destroyed || res.writableEnded) return;
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json;charset=utf-8",
    "Content-Length": Buffer.byteLength(text),
  });
  res.end(text);
}

export interface WhiteboardPdfServerOptions {
  commandKeyring: Keyring;
  r2Fetch: (key: string, init: RequestInit) => Promise<Response>;
}

export function createWhiteboardPdfServer({
  commandKeyring,
  r2Fetch,
}: WhiteboardPdfServerOptions): Server {
  let activeRasterizations = 0;
  let activeExports = 0;

  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (req.method === "GET" && url.pathname === "/health") {
        sendJson(res, 200, { ok: true });
        return;
      }
      if (req.method !== "POST") {
        sendJson(res, 404, { error: "Not Found" });
        return;
      }

      let bodyBytes: Buffer;
      try {
        bodyBytes = await readBody(req, 32 * 1024 * 1024);
      } catch {
        sendJson(res, 413, { error: "Payload too large" });
        return;
      }

      // Node.js lowercases every key on `IncomingMessage.headers`.
      const rawSigHeader = req.headers[SIGNATURE_HEADER_LOWER];
      const sigHeader = typeof rawSigHeader === "string" ? rawSigHeader : null;
      const bodyView = new Uint8Array(bodyBytes);
      const rawTarget = `${url.pathname}${url.search}`;
      let sig = await verifySignedRequest({
        header: sigHeader,
        method: "POST",
        target: rawTarget,
        body: bodyView,
        keyring: commandKeyring,
      });
      if (!sig.ok && !url.pathname.startsWith("/pdf/")) {
        // Production Caddy proxies `handle_path /pdf/*` by stripping `/pdf` before forwarding
        sig = await verifySignedRequest({
          header: sigHeader,
          method: "POST",
          target: `/pdf${rawTarget}`,
          body: bodyView,
          keyring: commandKeyring,
        });
      }
      if (!sig.ok) {
        console.warn(JSON.stringify({
          ts: new Date().toISOString(),
          level: "warn",
          msg: "[whiteboard-pdf] unauthorized request",
          path: url.pathname,
          reason: sig.reason,
        }));
        sendJson(res, 401, { error: "Unauthorized" });
        return;
      }

      let payload: unknown;
      try {
        payload = JSON.parse(bodyBytes.toString("utf8")) as unknown;
      } catch {
        sendJson(res, 400, { error: "Malformed JSON body" });
        return;
      }

      if (url.pathname === "/rasterize") {
        const parsed = v.safeParse(rasterizeRequestSchema, payload);
        if (!parsed.success) {
          sendJson(res, 400, { error: parsed.issues[0]?.message ?? "Invalid request" });
          return;
        }
        if (activeRasterizations >= MAX_CONCURRENT_RASTERIZATIONS) {
          sendJson(res, 503, { error: "PDF rasterizer is busy; try again shortly" });
          return;
        }
        activeRasterizations += 1;
        const uploadedKeys: string[] = [];
        try {
          const sourceRes = await r2Fetch(parsed.output.sourceKey, { method: "GET" });
          if (!sourceRes.ok) {
            sendJson(res, 404, { error: "Source PDF not found" });
            return;
          }
          const pdfBytes = await readBoundedResponseBytes(sourceRes, PDF_MAX_IMPORT_SIZE);
          if (!pdfBytes) {
            sendJson(res, 413, { error: "Source PDF exceeds maximum import size" });
            return;
          }
          const rendered = await rasterizePdfPages(pdfBytes, {
            startPage: parsed.output.startPage,
            endPage: parsed.output.endPage,
          });
          const uploaded = [];
          for (const page of rendered.pages) {
            if (res.destroyed || res.writableEnded) {
              await Promise.all(
                uploadedKeys.map((key) => r2Fetch(key, { method: "DELETE" }).catch(() => undefined)),
              );
              return;
            }
            const assetKey = buildWhiteboardPdfImportAssetKey(
              parsed.output.whiteboardId,
              parsed.output.importId,
              page.pageNumber,
            );
            const putRes = await r2Fetch(assetKey, {
              method: "PUT",
              headers: { "Content-Type": "image/png" },
              body: page.png as BodyInit,
            });
            if (!putRes.ok) {
              // Best-effort cleanup of pages already uploaded in this batch before returning 502.
              await Promise.all(
                uploadedKeys.map((key) => r2Fetch(key, { method: "DELETE" }).catch(() => undefined)),
              );
              sendJson(res, 502, { error: `Failed uploading rendered page ${page.pageNumber}` });
              return;
            }
            uploadedKeys.push(assetKey);
            uploaded.push({
              pageNumber: page.pageNumber,
              assetKey,
              width: page.width,
              height: page.height,
              bytes: page.png.byteLength,
            });
          }
          sendJson(res, 200, { ok: true, totalPages: rendered.totalPages, pages: uploaded });
          return;
        } finally {
          activeRasterizations = Math.max(0, activeRasterizations - 1);
        }
      }

      if (url.pathname === "/export-pdf") {
        const parsed = v.safeParse(exportPdfRequestSchema, payload);
        if (!parsed.success) {
          sendJson(res, 400, { error: "Invalid export request" });
          return;
        }
        if (activeExports >= MAX_CONCURRENT_EXPORTS) {
          sendJson(res, 503, { error: "PDF exporter is busy; try again shortly" });
          return;
        }
        activeExports += 1;
        try {
          const validatedDocs: BoardDocument[] = [];
          const allowedAssets = new Set<string>();
          let totalPages = 0;

          if ("snapshotSources" in parsed.output) {
            for (const source of parsed.output.snapshotSources) {
              const snapRes = await r2Fetch(source.r2Key, { method: "GET" });
              if (snapRes.status === 404) continue;
              if (!snapRes.ok) {
                sendJson(res, 502, { error: `Failed to fetch whiteboard snapshot (${snapRes.status})` });
                return;
              }
              const snapBytes = await readBoundedResponseBytes(snapRes, MAX_SNAPSHOT_BYTES);
              if (!snapBytes) {
                sendJson(res, 413, { error: "Whiteboard snapshot exceeds size limit" });
                return;
              }
              const docResult = validateBoardDocument(new TextDecoder().decode(snapBytes));
              if (!docResult.ok) {
                sendJson(res, 400, { error: docResult.message });
                return;
              }
              const pageFiltered = source.recordedPageIds.length > 0
                ? filterBoardDocumentPages(docResult.document, source.recordedPageIds)
                : docResult.document;
              if (!pageFiltered) continue;
              const sourceAllowed = new Set(source.allowedAssetKeys);
              const sanitized = filterBoardDocumentAssets(pageFiltered, (src) => {
                if (src.startsWith("data:")) return true;
                const key = whiteboardAssetKeyOfSrc(src);
                return key !== null && sourceAllowed.has(key);
              });
              totalPages += sanitized.pages.length;
              if (totalPages > MAX_TOTAL_EXPORT_PAGES) {
                sendJson(res, 400, { error: `Total exported pages exceed limit (${MAX_TOTAL_EXPORT_PAGES})` });
                return;
              }
              for (const key of sourceAllowed) allowedAssets.add(key);
              validatedDocs.push(sanitized);
            }
            if (validatedDocs.length === 0) {
              sendJson(res, 404, { error: "Whiteboard snapshot not found" });
              return;
            }
          } else {
            const rawDocs = "documents" in parsed.output ? parsed.output.documents : [parsed.output.document];
            for (const rawDoc of rawDocs) {
              const docResult = validateBoardDocument(rawDoc);
              if (!docResult.ok) {
                sendJson(res, 400, { error: docResult.message });
                return;
              }
              totalPages += docResult.document.pages.length;
              if (totalPages > MAX_TOTAL_EXPORT_PAGES) {
                sendJson(res, 400, { error: `Total exported pages exceed limit (${MAX_TOTAL_EXPORT_PAGES})` });
                return;
              }
              validatedDocs.push(docResult.document);
            }
            for (const key of parsed.output.allowedAssetKeys) allowedAssets.add(key);
          }

          const pdfBytes = await exportBoardDocumentsToPdf(validatedDocs, async (src) => {
            if (src.startsWith("data:")) {
              const decoded = decodeInlineImageDataUrl(src);
              if (!decoded || decoded.bytes.byteLength > MAX_EXPORT_ASSET_BYTES) return null;
              return decoded;
            }
            const key = src.replace(/^\/api\/wb-assets\//, "");
            if (!allowedAssets.has(key)) return null;
            const r = await r2Fetch(key, { method: "GET" });
            if (!r.ok) return null;
            const bytes = await readBoundedResponseBytes(r, MAX_EXPORT_ASSET_BYTES);
            if (!bytes) return null;
            return {
              bytes,
              mimeType: r.headers.get("content-type") ?? "image/png",
            };
          });
          const putRes = await r2Fetch(parsed.output.destinationKey, {
            method: "PUT",
            headers: { "Content-Type": "application/pdf" },
            body: pdfBytes as BodyInit,
          });
          if (!putRes.ok) {
            sendJson(res, 502, { error: "Failed uploading exported PDF" });
            return;
          }
          sendJson(res, 200, { ok: true, size: pdfBytes.byteLength, pages: totalPages });
          return;
        } finally {
          activeExports = Math.max(0, activeExports - 1);
        }
      }

      if (url.pathname === "/render-preview") {
        const parsed = v.safeParse(previewRequestSchema, payload);
        if (!parsed.success) {
          sendJson(res, 400, { error: "Invalid preview request" });
          return;
        }
        if (activeExports >= MAX_CONCURRENT_EXPORTS) {
          sendJson(res, 503, { error: "PDF service is busy; try again shortly" });
          return;
        }
        const docResult = validateBoardDocument(parsed.output.document);
        if (!docResult.ok) {
          sendJson(res, 400, { error: docResult.message });
          return;
        }
        activeExports += 1;
        try {
          const svg = renderPagePreviewSvg(docResult.document, 0);
          const putRes = await r2Fetch(parsed.output.destinationKey, {
            method: "PUT",
            headers: { "Content-Type": "image/svg+xml" },
            body: svg,
          });
          if (!putRes.ok) {
            sendJson(res, 502, { error: "Failed uploading preview" });
            return;
          }
          sendJson(res, 200, { ok: true, size: Buffer.byteLength(svg) });
          return;
        } finally {
          activeExports = Math.max(0, activeExports - 1);
        }
      }

      sendJson(res, 404, { error: "Not Found" });
    })().catch((error) => {
      console.error("[whiteboard-pdf] unhandled error", error);
      if (!res.headersSent) sendJson(res, 500, { error: "Internal Server Error" });
    });
  });

  server.requestTimeout = 300_000;
  return server;
}
