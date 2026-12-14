import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { parseKeyring, SIGNATURE_HEADER, verifySignedRequest, type Keyring } from "@orbmeet/primitives";
import type { BoardDocument } from "@orbmeet/whiteboard-core/document";
import { validateBoardDocument } from "@orbmeet/whiteboard-core/snapshot";
import { buildWhiteboardPdfImportAssetKey } from "@orbmeet/whiteboard-core/whiteboard-asset-key";
import { AwsClient } from "aws4fetch";
import * as v from "valibot";
import { rasterizePdfPages } from "./mutool.ts";
import { exportBoardDocumentsToPdf, renderPagePreviewSvg } from "./pdf-export.ts";

function readSecret(envVar: string): string {
  const fileVar = process.env[`${envVar}_FILE`];
  if (fileVar) return readFileSync(fileVar, "utf8").trim();
  return process.env[envVar] ?? "";
}

const safeKeySegmentSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(128),
  v.regex(/^[A-Za-z0-9._-]+$/, "Invalid key segment"),
  v.check((val) => val !== "." && val !== "..", "Invalid key segment"),
);

const rasterizeRequestSchema = v.strictObject({
  whiteboardId: safeKeySegmentSchema,
  importId: safeKeySegmentSchema,
  sourceKey: v.pipe(v.string(), v.minLength(1), v.maxLength(512)),
  startPage: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(1))),
  endPage: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(1))),
});

const MAX_TOTAL_EXPORT_PAGES = 500;
const MAX_CONCURRENT_RASTERIZATIONS = 2;
const MAX_CONCURRENT_EXPORTS = 2;
const MAX_EXPORT_ASSET_BYTES = 25 * 1024 * 1024;
let activeRasterizations = 0;
let activeExports = 0;

const allowedAssetKeysSchema = v.pipe(
  v.array(v.pipe(v.string(), v.minLength(1), v.maxLength(512))),
  v.maxLength(2_000),
);

const exportPdfRequestSchema = v.union([
  v.strictObject({
    document: v.unknown(),
    destinationKey: v.pipe(v.string(), v.minLength(1), v.maxLength(512)),
    allowedAssetKeys: allowedAssetKeysSchema,
  }),
  v.strictObject({
    documents: v.pipe(v.array(v.unknown()), v.minLength(1), v.maxLength(50)),
    destinationKey: v.pipe(v.string(), v.minLength(1), v.maxLength(512)),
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
  destinationKey: v.pipe(v.string(), v.minLength(1), v.maxLength(512)),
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

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json;charset=utf-8",
    "Content-Length": Buffer.byteLength(text),
  });
  res.end(text);
}

function startServer(): void {
  const port = Number(process.env.PORT ?? 8788);
  const commandKeyring: Keyring | null = parseKeyring(readSecret("WHITEBOARD_COMMAND_KEYS"));
  if (!commandKeyring) {
    console.error("[whiteboard-pdf] WHITEBOARD_COMMAND_KEYS is required");
    process.exit(1);
  }

  const r2AccountId = readSecret("R2_ACCOUNT_ID");
  const r2Bucket = readSecret("R2_BUCKET_NAME");
  const r2 = new AwsClient({
    accessKeyId: readSecret("R2_ACCESS_KEY_ID"),
    secretAccessKey: readSecret("R2_SECRET_ACCESS_KEY"),
  });
  const r2Url = (key: string) =>
    `https://${r2AccountId}.r2.cloudflarestorage.com/${r2Bucket}/${key.split("/").map(encodeURIComponent).join("/")}`;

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

      const sigHeader = typeof req.headers[SIGNATURE_HEADER] === "string" ? req.headers[SIGNATURE_HEADER] : null;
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
          const sourceRes = await r2.fetch(r2Url(parsed.output.sourceKey), { method: "GET" });
          if (!sourceRes.ok) {
            sendJson(res, 404, { error: "Source PDF not found" });
            return;
          }
          const pdfBytes = new Uint8Array(await sourceRes.arrayBuffer());
          const rendered = await rasterizePdfPages(pdfBytes, {
            startPage: parsed.output.startPage,
            endPage: parsed.output.endPage,
          });
          const uploaded = [];
          for (const page of rendered.pages) {
            const assetKey = buildWhiteboardPdfImportAssetKey(
              parsed.output.whiteboardId,
              parsed.output.importId,
              page.pageNumber,
            );
            const putRes = await r2.fetch(r2Url(assetKey), {
              method: "PUT",
              headers: { "Content-Type": "image/png" },
              body: page.png as BodyInit,
            });
            if (!putRes.ok) {
              // Best-effort cleanup of pages already uploaded in this batch before returning 502.
              await Promise.all(
                uploadedKeys.map((key) => r2.fetch(r2Url(key), { method: "DELETE" }).catch(() => undefined)),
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
        const rawDocs = "documents" in parsed.output ? parsed.output.documents : [parsed.output.document];
        const validatedDocs: BoardDocument[] = [];
        let totalPages = 0;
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
        activeExports += 1;
        try {
          const allowedAssets = new Set(parsed.output.allowedAssetKeys);
          const pdfBytes = await exportBoardDocumentsToPdf(validatedDocs, async (src) => {
            if (src.startsWith("data:")) {
              const decoded = decodeInlineImageDataUrl(src);
              if (!decoded || decoded.bytes.byteLength > MAX_EXPORT_ASSET_BYTES) return null;
              return decoded;
            }
            const key = src.replace(/^\/api\/wb-assets\//, "");
            if (!allowedAssets.has(key)) return null;
            const r = await r2.fetch(r2Url(key), { method: "GET" });
            if (!r.ok) return null;
            const declaredLength = Number(r.headers.get("content-length"));
            if (Number.isFinite(declaredLength) && declaredLength > MAX_EXPORT_ASSET_BYTES) {
              await r.body?.cancel().catch(() => undefined);
              return null;
            }
            const bytes = new Uint8Array(await r.arrayBuffer());
            if (bytes.byteLength > MAX_EXPORT_ASSET_BYTES) return null;
            return {
              bytes,
              mimeType: r.headers.get("content-type") ?? "image/png",
            };
          });
          const putRes = await r2.fetch(r2Url(parsed.output.destinationKey), {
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
        const docResult = validateBoardDocument(parsed.output.document);
        if (!docResult.ok) {
          sendJson(res, 400, { error: docResult.message });
          return;
        }
        const svg = renderPagePreviewSvg(docResult.document, 0);
        const putRes = await r2.fetch(r2Url(parsed.output.destinationKey), {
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
      }

      sendJson(res, 404, { error: "Not Found" });
    })().catch((error) => {
      console.error("[whiteboard-pdf] unhandled error", error);
      if (!res.headersSent) sendJson(res, 500, { error: "Internal Server Error" });
    });
  });

  server.requestTimeout = 300_000;
  server.listen(port, "0.0.0.0", () => {
    console.log(`[whiteboard-pdf] listening on 0.0.0.0:${port}`);
  });
}

startServer();
