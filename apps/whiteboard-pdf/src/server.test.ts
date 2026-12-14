import type { AddressInfo } from "node:net";
import { parseKeyring, postSignedJson, SIGNATURE_HEADER, signRequest } from "@orbmeet/primitives";
import { createEmptyBoardDocument } from "@orbmeet/whiteboard-core/document";
import { PDFDocument } from "pdf-lib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createWhiteboardPdfServer } from "./server.ts";

const KEYRING = parseKeyring(JSON.stringify({ "sg1-command-test": "k".repeat(48) }))!;
const WRONG_KEYRING = parseKeyring(JSON.stringify({ "sg1-command-test": "x".repeat(48) }))!;

async function makeSamplePdf(pageCount = 2): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pageCount; i += 1) {
    const page = doc.addPage([300, 200]);
    page.drawText(`Page ${i + 1}`, { x: 24, y: 120, size: 18 });
  }
  return new Uint8Array(await doc.save());
}

describe("whiteboard-pdf HTTP server", () => {
  let baseUrl: string;
  let objects: Map<string, Uint8Array>;
  let closeServer: () => Promise<void>;

  beforeEach(async () => {
    objects = new Map();
    const server = createWhiteboardPdfServer({
      commandKeyring: KEYRING,
      r2Fetch: async (key, init) => {
        const method = (init.method ?? "GET").toUpperCase();
        if (method === "GET") {
          if (key.includes("/simulate-503")) return new Response("Service Unavailable", { status: 503 });
          const data = objects.get(key);
          if (!data) return new Response("Not Found", { status: 404 });
          return new Response(new Uint8Array(data), {
            status: 200,
            headers: { "Content-Type": "application/octet-stream" },
          });
        }
        if (method === "PUT") {
          const buf =
            init.body instanceof Uint8Array
              ? new Uint8Array(init.body)
              : new TextEncoder().encode(String(init.body ?? ""));
          objects.set(key, buf);
          return new Response(null, { status: 200 });
        }
        if (method === "DELETE") {
          objects.delete(key);
          return new Response(null, { status: 204 });
        }
        return new Response("Method Not Allowed", { status: 405 });
      },
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
    closeServer = () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  });

  afterEach(async () => {
    await closeServer();
  });

  it("answers GET /health without auth", async () => {
    const res = await fetch(`${baseUrl}/health`);
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ ok: true });
  });

  it("rejects unsigned and wrongly signed requests with 401", async () => {
    const unsigned = await fetch(`${baseUrl}/rasterize`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ whiteboardId: "wb1", importId: "imp1", sourceKey: "source.pdf" }),
    });
    expect(unsigned.status).toBe(401);

    const badSig = await postSignedJson(
      `${baseUrl}/rasterize`,
      { whiteboardId: "wb1", importId: "imp1", sourceKey: "source.pdf" },
      WRONG_KEYRING,
      { timeoutMs: 5_000 },
    );
    expect(badSig.status).toBe(401);
  });

  it("accepts signed requests directly and behind Caddy's /pdf prefix strip", async () => {
    const sourceKey = "staging/whiteboard-pdf-import/wb_1/imp_1.pdf";
    objects.set(sourceKey, await makeSamplePdf(2));

    const directRes = await postSignedJson(
      `${baseUrl}/rasterize`,
      { whiteboardId: "wb_1", importId: "imp_direct", sourceKey },
      KEYRING,
      { timeoutMs: 30_000 },
    );
    expect(directRes.status).toBe(200);
    const directBody = (await directRes.json()) as {
      ok: boolean;
      totalPages: number;
      pages: Array<{ pageNumber: number; assetKey: string; width: number; height: number; bytes: number }>;
    };
    expect(directBody.ok).toBe(true);
    expect(directBody.totalPages).toBe(2);
    expect(directBody.pages).toHaveLength(2);
    expect(objects.get(directBody.pages[0].assetKey)?.subarray(0, 4)).toEqual(new Uint8Array([0x89, 0x50, 0x4e, 0x47]));

    // Simulate production Worker signing `/pdf/rasterize` while Caddy strips `/pdf` before forwarding.
    const caddyBody = JSON.stringify({ whiteboardId: "wb_1", importId: "imp_caddy", sourceKey });
    const caddySig = await signRequest({
      method: "POST",
      target: "/pdf/rasterize",
      body: caddyBody,
      keyring: KEYRING,
    });
    const caddyRes = await fetch(`${baseUrl}/rasterize`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        [SIGNATURE_HEADER]: caddySig,
      },
      body: caddyBody,
    });
    expect(caddyRes.status).toBe(200);
    const caddyJson = (await caddyRes.json()) as { ok: boolean; totalPages: number; pages: unknown[] };
    expect(caddyJson.ok).toBe(true);
    expect(caddyJson.totalPages).toBe(2);
    expect(caddyJson.pages).toHaveLength(2);
  });

  it("accepts /export-pdf requests signed for /pdf/export-pdf and supports R2 snapshotSources", async () => {
    const destinationKey = "staging/meeting-m1-whiteboard-pdf/out.pdf";
    const body = JSON.stringify({
      documents: [createEmptyBoardDocument("page_1")],
      destinationKey,
      allowedAssetKeys: [],
    });
    const sig = await signRequest({
      method: "POST",
      target: "/pdf/export-pdf",
      body,
      keyring: KEYRING,
    });
    const res = await fetch(`${baseUrl}/export-pdf`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        [SIGNATURE_HEADER]: sig,
      },
      body,
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { ok: boolean; pages: number; size: number };
    expect(json.ok).toBe(true);
    expect(json.pages).toBe(1);
    expect(json.size).toBeGreaterThan(0);
    expect(new TextDecoder().decode(objects.get(destinationKey)?.subarray(0, 5))).toBe("%PDF-");

    // Export directly from R2 snapshotSources without inline document JSON
    const snapKey = "whiteboards/wb_1/revisions/rev_1.json";
    objects.set(snapKey, new TextEncoder().encode(JSON.stringify(createEmptyBoardDocument("page_1"))));
    const snapDest = "staging/meeting-m1-whiteboard-pdf/from-r2.pdf";
    const snapRes = await postSignedJson(
      `${baseUrl}/export-pdf`,
      {
        snapshotSources: [{ r2Key: snapKey, recordedPageIds: [], allowedAssetKeys: [] }],
        destinationKey: snapDest,
      },
      KEYRING,
      { timeoutMs: 30_000 },
    );
    expect(snapRes.status).toBe(200);
    expect(new TextDecoder().decode(objects.get(snapDest)?.subarray(0, 5))).toBe("%PDF-");

    // Rejects non-staging destinationKey
    const badDestRes = await postSignedJson(
      `${baseUrl}/export-pdf`,
      {
        documents: [createEmptyBoardDocument("page_1")],
        destinationKey: "meetings/m1/evil.pdf",
        allowedAssetKeys: [],
      },
      KEYRING,
      { timeoutMs: 5_000 },
    );
    expect(badDestRes.status).toBe(400);

    // Fails with 502 (never silently publishes an incomplete PDF) when a snapshot fetch returns 503
    const partialDest = "staging/meetings/m1/handouts/partial.pdf";
    const partialRes = await postSignedJson(
      `${baseUrl}/export-pdf`,
      {
        snapshotSources: [
          { r2Key: snapKey, recordedPageIds: [], allowedAssetKeys: [] },
          { r2Key: "whiteboards/wb_2/revisions/simulate-503.json", recordedPageIds: [], allowedAssetKeys: [] },
        ],
        destinationKey: partialDest,
      },
      KEYRING,
      { timeoutMs: 10_000 },
    );
    expect(partialRes.status).toBe(502);
    expect(objects.has(partialDest)).toBe(false);
  });
});
