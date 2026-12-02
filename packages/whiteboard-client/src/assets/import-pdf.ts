import type { TLShapeId } from "tldraw";
import type { PageManager } from "../pages/page-manager";
import { WHITEBOARD_CONFIG } from "@orbmeet/whiteboard-core/config";
import { PDF_MAX_IMPORT_SIZE, PDF_MAX_RENDER_PAGES } from "@orbmeet/whiteboard-core/pdf-geometry";
import { WHITEBOARD_SYNC_ROUTES, whiteboardPdfImportRoute, whiteboardSyncUrl } from "@orbmeet/whiteboard-core/protocol";

/**
 * An import that stopped partway with pages already on the whiteboard.
 *
 * Cleanup deliberately keeps pages that were placed — they are live shapes the
 * board owns now, not staged bytes to roll back — so "Import failed" was a lie
 * that cost the user real work: they retried, and the retry placed a second
 * copy of everything the first run had landed. The count travels with the
 * error so the caller can say what is already there and let the user decide.
 */
export class PdfImportPartialError extends Error {
  constructor(readonly pagesImported: number, cause: Error) {
    super(
      `${cause.message} ${pagesImported} page${pagesImported === 1 ? "" : "s"} ` +
      `already landed on the whiteboard — remove them before importing again.`,
    );
    this.name = "PdfImportPartialError";
    this.cause = cause;
  }
}

/**
 * Import a PDF onto the whiteboard.
 *
 * The whiteboard server does the whole import (whiteboard-server
 * pdf-import.ts): it renders the pages and places them on the board in
 * batches, so they appear for everyone, this client included, through sync.
 * This only starts the import, reports its progress, and cancels it if the
 * caller aborts.
 */

type PdfInsertPosition =
  | { type: "before"; page: number }
  | { type: "after"; page: number }
  | { type: "on"; page: number };

export interface PdfImportResult {
  pagesImported: number;
  pagesFailed: number;
}

interface PdfPageRange {
  start: number;
  end: number;
}

interface PdfImportBaseOptions {
  pageManager: PageManager;
  whiteboardUrl: string;
  /** Current whiteboard bearer JWT, or a getter returning the newest token after reconnects. */
  token: string | (() => string);
  onProgress?: (current: number, total: number) => void;
  insertPosition?: PdfInsertPosition;
  pageRange?: PdfPageRange;
  signal?: AbortSignal;
}

export type PdfImportOptions = PdfImportBaseOptions & (
  | { file: File; sourceFileId?: never }
  | {
      /** Render an authorized Space file directly from R2. */
      sourceFileId: string;
      file?: never;
    }
);

interface ImportStatus {
  state: "importing" | "done" | "failed";
  pageCount: number;
  placedCount: number;
  error?: string;
}

const POLL_MS = 400;
const POLL_REQUEST_TIMEOUT_MS = 15_000;
const IMPORT_DEADLINE_MS = 5 * 60 * 1000;
const TERMINAL_POLL_STATUSES: ReadonlySet<number> = new Set([401, 403, 404, 410]);

class TerminalPollError extends Error {}

/** How many more pages the board can take at `insertPosition`. */
function getPdfImportPageCapacity(pageManager: PageManager, insertPosition?: PdfInsertPosition): number {
  const existingPages = pageManager.getPages();
  const availableNewPages = Math.max(0, WHITEBOARD_CONFIG.MAX_PAGES - existingPages.length);
  if (insertPosition?.type === "on" && existingPages[Math.max(0, insertPosition.page - 1)]) {
    return availableNewPages + 1;
  }
  return availableNewPages;
}

/** Where the first page goes: an index to insert before, or a page frame to replace. */
function resolveInsertPlacement(
  pageManager: PageManager,
  insertPosition?: PdfInsertPosition,
): { insertIndex: number; reuseFrameId: TLShapeId | null } {
  const existingPages = pageManager.getPages();
  if (!insertPosition) return { insertIndex: existingPages.length, reuseFrameId: null };
  if (insertPosition.type === "before") {
    return { insertIndex: Math.max(0, insertPosition.page - 1), reuseFrameId: null };
  }
  if (insertPosition.type === "after") {
    return { insertIndex: Math.min(existingPages.length, insertPosition.page), reuseFrameId: null };
  }
  const targetPage = existingPages[Math.max(0, insertPosition.page - 1)];
  return targetPage
    ? { insertIndex: insertPosition.page, reuseFrameId: targetPage.id }
    : { insertIndex: existingPages.length, reuseFrameId: null };
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason instanceof Error ? signal!.reason : new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new DOMException("Aborted", "AbortError");
}

function withAbortSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortReason(signal));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortReason(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

async function readStatus(
  url: string,
  token: string,
  remainingMs: number,
  signal?: AbortSignal,
): Promise<ImportStatus | null> {
  const timeoutController = new AbortController();
  const timeoutMs = Math.min(POLL_REQUEST_TIMEOUT_MS, Math.max(1, remainingMs));
  const timer = setTimeout(
    () => timeoutController.abort(new DOMException("PDF status request timed out", "TimeoutError")),
    timeoutMs,
  );
  const requestSignal = signal
    ? AbortSignal.any([signal, timeoutController.signal])
    : timeoutController.signal;
  try {
    const response = await withAbortSignal(
      fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: requestSignal }),
      requestSignal,
    );
    if (TERMINAL_POLL_STATUSES.has(response.status)) {
      const body = await withAbortSignal(
        response.json().catch(() => null),
        requestSignal,
      ) as { error?: unknown } | null;
      const message = typeof body?.error === "string" && body.error
        ? body.error
        : `PDF import failed (${response.status})`;
      throw new TerminalPollError(message);
    }
    if (!response.ok) return null;
    return await withAbortSignal(response.json() as Promise<ImportStatus>, requestSignal);
  } catch (error) {
    if (error instanceof TerminalPollError) throw error;
    if (signal?.aborted) throw error;
    // A dropped or timed-out poll is not a failed import; the outer loop enforces the deadline.
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function importPdfToWhiteboard(opts: PdfImportOptions): Promise<PdfImportResult> {
  const { file, pageManager, whiteboardUrl, token, sourceFileId, onProgress, insertPosition, pageRange, signal } = opts;
  const currentToken = () => (typeof token === "function" ? token() : token);

  if (pageRange) {
    if (
      !Number.isSafeInteger(pageRange.start) ||
      !Number.isSafeInteger(pageRange.end) ||
      pageRange.start < 1 ||
      pageRange.end < pageRange.start
    ) {
      throw new Error("Choose a valid PDF page range.");
    }
    if (pageRange.end - pageRange.start + 1 > PDF_MAX_RENDER_PAGES) {
      throw new Error(`Select at most ${PDF_MAX_RENDER_PAGES} PDF pages at a time.`);
    }
  }
  if (file) {
    if (file.type !== "application/pdf" && !file.name.toLowerCase().endsWith(".pdf")) {
      throw new Error("File must be a PDF");
    }
    if (file.size > PDF_MAX_IMPORT_SIZE) throw new Error("PDF must be smaller than 50MB");
  }

  const capacity = getPdfImportPageCapacity(pageManager, insertPosition);
  if (capacity <= 0) throw new Error("No pages could be inserted (whiteboard page limit reached).");
  const placement = resolveInsertPlacement(pageManager, insertPosition);

  const startUrl = new URL(whiteboardSyncUrl(whiteboardUrl, WHITEBOARD_SYNC_ROUTES.pdfImport));
  startUrl.searchParams.set("insertIndex", String(placement.insertIndex));
  if (placement.reuseFrameId) startUrl.searchParams.set("reuseFrameId", placement.reuseFrameId);
  startUrl.searchParams.set("maxPages", String(Math.min(capacity, PDF_MAX_RENDER_PAGES)));
  if (pageRange) {
    startUrl.searchParams.set("pageStart", String(pageRange.start));
    startUrl.searchParams.set("pageEnd", String(pageRange.end));
  }

  const started = await fetch(startUrl.toString(), {
    method: "POST",
    headers: {
      Authorization: `Bearer ${currentToken()}`,
      "Content-Type": sourceFileId ? "application/json" : "application/pdf",
    },
    body: sourceFileId ? JSON.stringify({ sourceFileId }) : file,
    signal,
  });
  const start = await started.json().catch(() => null) as { id?: string; pageCount?: number; error?: string } | null;
  if (!started.ok || !start?.id || typeof start.pageCount !== "number") {
    throw new Error(start?.error ?? `Server import failed (${started.status})`);
  }

  const statusUrl = whiteboardSyncUrl(whiteboardUrl, whiteboardPdfImportRoute(start.id));
  const deadline = Date.now() + IMPORT_DEADLINE_MS;
  let placed = 0;
  let timedOut = false;
  try {
    for (;;) {
      const sleepMs = Math.min(POLL_MS, Math.max(0, deadline - Date.now()));
      if (sleepMs > 0) await sleep(sleepMs, signal);
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        timedOut = true;
        const error = new Error("PDF import timed out.");
        throw placed > 0 ? new PdfImportPartialError(placed, error) : error;
      }
      let status: ImportStatus | null;
      try {
        status = await readStatus(statusUrl, currentToken(), remainingMs, signal);
      } catch (error) {
        if (error instanceof TerminalPollError) {
          throw placed > 0 ? new PdfImportPartialError(placed, error) : error;
        }
        throw error;
      }
      if (status) {
        placed = status.placedCount;
        onProgress?.(placed, status.pageCount);
        if (status.state === "done") {
          return { pagesImported: placed, pagesFailed: Math.max(0, start.pageCount - placed) };
        }
        if (status.state === "failed") {
          const error = new Error(status.error ?? "Failed to import PDF");
          throw placed > 0 ? new PdfImportPartialError(placed, error) : error;
        }
      }
      if (Date.now() >= deadline) {
        timedOut = true;
        const error = new Error("PDF import timed out.");
        throw placed > 0 ? new PdfImportPartialError(placed, error) : error;
      }
    }
  } catch (error) {
    if (signal?.aborted || timedOut) {
      // The server stops before its next batch; pages already placed stay.
      void fetch(statusUrl, { method: "DELETE", headers: { Authorization: `Bearer ${currentToken()}` } }).catch(() => {});
    }
    if (signal?.aborted && placed > 0 && !(error instanceof PdfImportPartialError)) {
      throw new PdfImportPartialError(placed, error instanceof Error ? error : new DOMException("Aborted", "AbortError"));
    }
    throw error;
  }
}
