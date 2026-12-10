import * as v from "valibot";
import { WHITEBOARD_CONFIG } from "./config.ts";
import {
  boardDocumentSchema,
  elementPlainText,
  hasUnsafeObjectKeyDeep,
  pageElements,
  type BoardAsset,
  type BoardDocument,
  type BoardElement,
  type PageId,
} from "./document.ts";
import { whiteboardAssetKeyOfSrc } from "./whiteboard-asset-key.ts";

const UTF8_ENCODER = new TextEncoder();

export interface ValidatedSnapshot {
  document: BoardDocument;
  bytes: Uint8Array;
  size: number;
  hash: string;
  assetKeys: string[];
}

function toHex(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

/** 32-hex truncated SHA-256 of raw snapshot bytes (matches D1 schema CHECK). */
export async function computeBoardSnapshotHash(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return toHex(digest).slice(0, 32);
}

function canonicalize(value: unknown): unknown {
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(canonicalize);
  const out: Record<string, unknown> = Object.create(null);
  for (const key of Object.keys(value).sort()) {
    const val = (value as Record<string, unknown>)[key];
    if (val !== undefined) out[key] = canonicalize(val);
  }
  return out;
}

/**
 * Deterministic content hash that ignores ephemeral `nav` state so two boards
 * with identical pages, elements, and assets produce the exact same hash
 * (used for revision deduplication and no-op restore detection).
 */
export async function computeBoardContentHash(doc: BoardDocument): Promise<string> {
  const payload = canonicalize({
    version: doc.version,
    pages: doc.pages,
    elements: doc.elements,
    assets: doc.assets,
  });
  const bytes = UTF8_ENCODER.encode(JSON.stringify(payload));
  return computeBoardSnapshotHash(bytes);
}

/** Unique, sorted R2 object keys referenced by a document's assets. */
export function extractBoardAssetKeys(doc: BoardDocument): string[] {
  const keys = new Set<string>();
  for (const asset of Object.values(doc.assets)) {
    const key = whiteboardAssetKeyOfSrc(asset.src);
    if (key) keys.add(key);
  }
  return [...keys].sort();
}

/** Parse and validate an untrusted snapshot JSON payload (string, Uint8Array, or object). */
export function validateBoardDocument(
  raw: unknown,
  maxBytes = WHITEBOARD_CONFIG.MAX_SNAPSHOT_BYTES,
): { ok: true; document: BoardDocument; bytes: Uint8Array } | { ok: false; message: string } {
  let bytes: Uint8Array;
  let parsedJson: unknown;

  if (typeof raw === "string") {
    bytes = UTF8_ENCODER.encode(raw);
    if (bytes.byteLength > maxBytes) {
      return { ok: false, message: `Snapshot exceeds ${maxBytes} bytes` };
    }
    try {
      parsedJson = JSON.parse(raw);
    } catch {
      return { ok: false, message: "Malformed snapshot JSON" };
    }
  } else if (raw instanceof Uint8Array) {
    bytes = raw;
    if (bytes.byteLength > maxBytes) {
      return { ok: false, message: `Snapshot exceeds ${maxBytes} bytes` };
    }
    try {
      parsedJson = JSON.parse(new TextDecoder().decode(raw));
    } catch {
      return { ok: false, message: "Malformed snapshot JSON" };
    }
  } else {
    parsedJson = raw;
    bytes = UTF8_ENCODER.encode(JSON.stringify(raw ?? null));
    if (bytes.byteLength > maxBytes) {
      return { ok: false, message: `Snapshot exceeds ${maxBytes} bytes` };
    }
  }

  if (hasUnsafeObjectKeyDeep(parsedJson)) {
    return { ok: false, message: "Snapshot contains unsafe object keys" };
  }

  const parsed = v.safeParse(boardDocumentSchema, parsedJson);
  if (!parsed.success) {
    const issue = parsed.issues[0];
    const path = issue?.path?.map((p) => String(p.key)).join(".");
    return {
      ok: false,
      message: path ? `Invalid snapshot at ${path}: ${issue?.message}` : (issue?.message ?? "Invalid board snapshot"),
    };
  }

  return { ok: true, document: parsed.output, bytes };
}

/**
 * Server-side handout page filtering!
 *
 * Returns a clean `BoardDocument` containing ONLY pages whose IDs are in
 * `allowedPageIds` (preserving `allowedPageIds` order if specified, otherwise
 * document order), plus ONLY elements on those pages and assets referenced by
 * those elements. Prevents unpresented pages on reused Space boards from ever
 * leaking over the wire to meeting guests or recap viewers.
 */
export function filterBoardDocumentPages(
  doc: BoardDocument,
  allowedPageIds: readonly PageId[],
): BoardDocument {
  if (allowedPageIds.length === 0) return doc;
  const allowedSet = new Set(allowedPageIds);
  const filteredPages = doc.pages.filter((page) => allowedSet.has(page.id));
  if (filteredPages.length === 0) return doc;

  const keptPageIds = new Set(filteredPages.map((p) => p.id));
  const elements: Record<string, BoardElement> = {};
  const referencedAssetIds = new Set<string>();

  for (const [id, el] of Object.entries(doc.elements)) {
    if (!keptPageIds.has(el.pageId)) continue;
    elements[id] = el;
    if (el.type === "image") {
      referencedAssetIds.add(el.assetId);
    }
  }

  const assets: Record<string, BoardAsset> = {};
  for (const assetId of referencedAssetIds) {
    const asset = doc.assets[assetId];
    if (asset) assets[assetId] = asset;
  }

  const navPageId = keptPageIds.has(doc.nav.pageId) ? doc.nav.pageId : filteredPages[0].id;
  return {
    version: 1,
    pages: filteredPages,
    elements,
    assets,
    nav: {
      ...doc.nav,
      pageId: navPageId,
    },
  };
}

/**
 * One-line plain-text summary per page (words + LaTeX math + tables + ink/image
 * counts) for meeting AI recaps and Orb page outlines.
 */
const PAGE_TEXT_MAX_CHARS = 300;

export function extractBoardOutline(doc: BoardDocument, title: string): string[] {
  return doc.pages.map((page, index) => {
    const elements = pageElements(doc, page.id);
    const words: string[] = [];
    let strokes = 0;
    let images = 0;

    for (const el of elements) {
      if (el.type === "stroke") {
        strokes += 1;
      } else if (el.type === "image") {
        images += 1;
      }
      const text = elementPlainText(el);
      if (text) words.push(text.replace(/\s+/g, " "));
    }

    const joined = words.join(" · ");
    const clipped = joined.length > PAGE_TEXT_MAX_CHARS
      ? `${joined.slice(0, PAGE_TEXT_MAX_CHARS - 1)}…`
      : joined;
    const extras = [
      strokes > 0 ? `${strokes} drawing${strokes === 1 ? "" : "s"}` : "",
      images > 0 ? `${images} image${images === 1 ? "" : "s"}` : "",
    ].filter(Boolean).join(", ");
    const body = [clipped ? `“${clipped}”` : "", extras ? `(${extras})` : ""].filter(Boolean).join(" ");
    return `${title}, page ${index + 1}: ${body || "empty"}`;
  });
}
