import { mkdir, rm } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { join } from "node:path";
import {
  PDF_MAX_RENDER_PAGES,
  estimatePdfImportReserveBytes,
} from "@orbmeet/whiteboard-core/pdf-geometry";
import type { ImportedPdfPageSpec } from "../rooms/room-page-mutations.ts";
import type { ImportedPagesApplyResult } from "../rooms/room-page-commands.ts";
import {
  CLEANUP_INTERVAL_MS,
  type ImportJob,
  type PdfImportGrantConfig,
  PdfImportState,
  type R2UploadConfig,
  hasR2Config,
} from "./pdf-import-jobs.ts";
import { ImportReservation } from "./import-reservation.ts";
import {
  GrantRefused,
  deletePages,
  requestPdfImportCommit,
  requestPdfImportPreflight,
  requestPdfImportRelease,
  uploadPages,
} from "./pdf-import-control-plane.ts";
import { type ImportPlacement, importedPageSpec, parseImportPlacement, parsePdfPageRange } from "./pdf-import-contract.ts";
import { PageRender, RenderFailure, readPdfPageCount, readRenderInput, stagePdfInput } from "./pdf-render.ts";
import { Reply, isSuccess } from "../http/reply.ts";
import { logError } from "../lib/log.ts";

/**
 * A PDF import, run on this node from start to finish.
 *
 * The client starts one with a single request (the PDF, or a stored Space
 * file, and where its pages go) and polls its progress. Here, as mutool
 * finishes pages in order, each batch is uploaded to R2, registered with the
 * app as the board's assets, and inserted into the room, so the pages appear
 * for everyone while later ones still render. Registering before inserting is
 * what keeps every page on the board inside the asset registry, whatever
 * happens to this process afterwards; a crash costs at most a batch registered
 * but never shown. When the import ends, however it ends, one release retires
 * registered pages the board does not hold and frees the quota reservation.
 */

/** The part of a Room an import uses. */
export interface ImportRoom {
  canPrincipalAddPages(principalKey: string): boolean;
  canPrincipalReplaceExistingPage(principalKey: string): boolean;
  activeUserIdForPrincipal?(principalKey: string, options?: { requireManager?: boolean }): string | null;
  insertImportedPages(
    userId: string,
    spec: {
      importId: string;
      insertIndex: number;
      pages: ImportedPdfPageSpec[];
      reuse?: { frameId: string; height: number };
      after?: { pageIndex: number };
    },
  ): ImportedPagesApplyResult;
}

export interface PdfImportDeps {
  r2Config?: R2UploadConfig;
  /** The import's room, while it is open. */
  findRoom(): ImportRoom | null;
}

export interface PdfImportServiceOptions {
  scratchDir?: string;
}

/** A reason the import stopped, worded for the person importing. */
class ImportStopped extends Error {}

interface ActiveImportRun {
  job: ImportJob;
  render: PageRender;
  abortController: AbortController;
  done: Promise<void>;
}

/** Default time budget for `shutdown()` to cancel renders and finish quota releases. */
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 20_000;

/**
 * Instance-scoped owner of PDF import state, background render jobs, mutool
 * child processes, and cleanup timers. Owned by `WhiteboardSyncApp` so every
 * app instance (and test) is isolated and `shutdown()` cleanly cancels
 * in-flight work, kills mutool processes, and awaits quota releases.
 */
export class PdfImportService {
  readonly state: PdfImportState;
  private cleanupInterval: ReturnType<typeof setInterval> | null;
  private readonly activeRuns = new Map<string, ActiveImportRun>();
  private readonly activeStarts = new Set<Promise<unknown>>();
  private readonly shutdownController = new AbortController();
  private shuttingDown = false;
  private shutdownDone: Promise<void> | null = null;

  constructor(options: PdfImportServiceOptions = {}) {
    this.state = new PdfImportState(options.scratchDir);
    this.cleanupInterval = setInterval(() => this.state.expireFinishedJobs(), CLEANUP_INTERVAL_MS);
    this.cleanupInterval.unref?.();
  }

  /** Point this instance at its render scratch root and reap orphaned dirs from earlier runs. */
  async initialize(dir?: string): Promise<void> {
    await this.state.initializeScratchDir(dir);
  }

  /** Number of background PDF import runs currently in flight. */
  get activeImportCount(): number {
    return this.activeRuns.size;
  }

  handleStart(
    req: IncomingMessage,
    url: URL,
    grant: PdfImportGrantConfig,
    deps: PdfImportDeps,
  ): Promise<Reply> {
    if (this.shuttingDown) {
      return Promise.resolve(Reply.text("Service shutting down", 503));
    }
    const run = this.startNow(req, url, grant, deps);
    this.activeStarts.add(run);
    void run.finally(() => this.activeStarts.delete(run));
    return run;
  }

  private async startNow(
    req: IncomingMessage,
    url: URL,
    grant: PdfImportGrantConfig,
    deps: PdfImportDeps,
  ): Promise<Reply> {
    if (req.method !== "POST") return Reply.text("Method not allowed", 405);
    const userId = grant.participantIdentity;
    const principalKey = grant.grantPrincipalKey;
    // Every later read or cancel is gated on this stable principal key; an
    // unowned import would be open to any authenticated caller.
    if (!userId || !principalKey) return Reply.text("Unauthorized", 401);

    const placement = parseImportPlacement(url);
    if (!placement) return Reply.json({ error: "Invalid import placement" }, 400);
    // Asked here, not only when the first batch is placed: refused there, the
    // whole PDF would already have been received, rendered and uploaded.
    if (placement.reuseFrameId && !deps.findRoom()?.canPrincipalReplaceExistingPage(principalKey)) {
      return Reply.json({ error: "Only a whiteboard manager can import onto an existing page" }, 403);
    }
    if (!hasR2Config(deps.r2Config)) {
      return Reply.json({ error: "PDF import storage is not configured" }, 503);
    }
    const r2Config = deps.r2Config;

    const input = await readRenderInput(
      req,
      principalKey,
      r2Config,
      (uid) => this.state.checkUploadAttemptRateLimit(uid),
    );
    if ("status" in input) return input;
    if (this.shuttingDown) return Reply.text("Service shutting down", 503);

    const reservation = ImportReservation.admit(principalKey, this.state);
    if (!(reservation instanceof ImportReservation)) return reservation;

    // Whether the app holds a quota reservation, which every refusal from here
    // on gives back (release with no placed pages also retires nothing).
    let reserved = false;
    let handedOff = false;
    const refuse = async (reply: Reply): Promise<Reply> => {
      if (reserved) await requestPdfImportRelease(reservation.id, grant, []).catch(() => {});
      return reply;
    };

    try {
      let preflight: Awaited<ReturnType<typeof requestPdfImportPreflight>>;
      try {
        preflight = await requestPdfImportPreflight(
          reservation.id,
          input.type === "stored"
            ? { sourceFileId: input.fileId }
            : { reserveBytes: estimatePdfImportReserveBytes(input.contentLength) },
          grant,
        );
        reserved = true;
      } catch (error) {
        // A timeout, a 5xx or an unreadable grant may hide a reservation the
        // app did make: release it anyway. Only a 4xx refusal reserved nothing.
        reserved = !(error instanceof GrantRefused) || error.mayHaveApplied;
        return await refuse(error instanceof GrantRefused
          ? Reply.json({ error: error.message }, error.status)
          : Reply.json({ error: "Could not authorize PDF import" }, 502));
      }

      if (this.shuttingDown) return await refuse(Reply.text("Service shutting down", 503));

      await mkdir(reservation.dir, { recursive: true });
      const pdfPath = join(reservation.dir, "input.pdf");
      const staged = await stagePdfInput(req, input, preflight.source, pdfPath, this.shutdownController.signal);
      if (this.shuttingDown) return await refuse(Reply.text("Service shutting down", 503));
      if (staged) return await refuse(staged);
      reservation.startRendering();

      // Consumed only after quota accepted the import and the body proved to be
      // a PDF: every refusal before this is work the user never got to start.
      if (!this.state.checkUserRateLimit(principalKey)) {
        return await refuse(Reply.json(
          { error: "Too many PDF imports. Please wait a minute." },
          429,
        ));
      }

      // Gives the real bounds a selected range is checked against. Without it,
      // mutool silently duplicates the last page when asked to render past the end.
      const sourcePageCount = await readPdfPageCount(pdfPath, this.shutdownController.signal);
      if (this.shuttingDown) return await refuse(Reply.text("Service shutting down", 503));
      if (sourcePageCount === null || sourcePageCount <= 0) {
        return await refuse(Reply.json({ error: "Not a valid PDF" }, 400));
      }
      const range = parsePdfPageRange(url, sourcePageCount);
      if (!range) {
        return await refuse(Reply.json(
          {
            error: sourcePageCount > PDF_MAX_RENDER_PAGES && !url.searchParams.has("pageStart")
              ? `PDF has ${sourcePageCount} pages. Select a range of at most ${PDF_MAX_RENDER_PAGES} pages.`
              : `Choose a valid page range within this ${sourcePageCount}-page PDF (maximum ${PDF_MAX_RENDER_PAGES} pages).`,
          },
          400,
        ));
      }

      // Only the pages the board will take are rendered: the rest of a selected
      // range would spend mutool's time and output budget on pages never placed.
      const pageCount = Math.min(range.count, placement.maxPages ?? range.count);
      const renderRange = { ...range, end: range.start + pageCount - 1, count: pageCount };
      // Started before the job is registered: a render that cannot start is
      // refused below like any other failure, and leaves no job that reads as
      // importing forever.
      const render = new PageRender(pdfPath, reservation.dir, renderRange, this.state.capacity.activeRenders);
      const job: ImportJob = {
        id: reservation.id,
        principalKey,
        userId,
        meetingSid: grant.meetingSid,
        grant,
        state: "importing",
        pageCount,
        placedCount: 0,
        cancelled: false,
      };
      this.state.jobs.set(job.id, job);
      const abortController = new AbortController();
      handedOff = true;
      const done = this.runImport({
        job,
        deps: { ...deps, r2Config },
        render,
        reservation,
        placement,
        uploadPrefix: preflight.uploadPrefix,
        abortController,
        source: input.type === "stored" ? { fileId: input.fileId, firstPage: range.start } : undefined,
      }).finally(() => {
        this.activeRuns.delete(job.id);
      });
      this.activeRuns.set(job.id, { job, render, abortController, done });

      return {
        ...Reply.json({
          id: job.id,
          pageCount: job.pageCount,
          sourcePageStart: range.start,
          sourcePageCount,
        }),
        // A client that gave up while this request ran (its cancel pressed
        // before the id came back) never learns the id it would cancel by.
        onUndelivered: () => this.cancelJob(job),
      };
    } catch (error) {
      if (this.shuttingDown) {
        return await refuse(Reply.text("Service shutting down", 503));
      }
      logError("[pdf-import] unexpected error:", error);
      return await refuse(Reply.json({ error: "Internal error" }, 500));
    } finally {
      if (!handedOff) {
        await rm(reservation.dir, { recursive: true, force: true }).catch(() => {});
        reservation.release();
      }
    }
  }

  /** The import `id` as its owner may see it, or why not. */
  private ownedJob(id: string, principalKey: string, meetingSid: string): ImportJob | Reply {
    const job = this.state.jobs.get(id);
    if (!job) return Reply.text("Not found", 404);
    if (job.principalKey !== principalKey || job.meetingSid !== meetingSid) return Reply.text("Forbidden", 403);
    return job;
  }

  handleStatus(id: string, grant: PdfImportGrantConfig): Reply {
    const job = this.ownedJob(id, grant.grantPrincipalKey, grant.meetingSid);
    if ("status" in job) return job;
    job.grant = grant;
    job.userId = grant.participantIdentity;
    return Reply.json({
      state: job.state,
      pageCount: job.pageCount,
      placedCount: job.placedCount,
      ...(job.error ? { error: job.error } : {}),
    });
  }

  /** Stop before the next batch; pages already on the board stay. */
  handleCancel(id: string, principalKey: string, meetingSid: string): Reply {
    const job = this.ownedJob(id, principalKey, meetingSid);
    if ("status" in job) return job;
    this.cancelJob(job);
    return Reply.empty(204);
  }

  private cancelJob(job: ImportJob): void {
    job.cancelled = true;
    const active = this.activeRuns.get(job.id);
    if (active) {
      active.abortController.abort();
      active.render.stop();
    }
  }

  /**
   * Graceful shutdown: refuse new imports, stop the cleanup timer, cancel all
   * in-flight imports, kill active mutool child processes, and await quota
   * releases within `timeoutMs`. Idempotent.
   */
  shutdown(timeoutMs = DEFAULT_SHUTDOWN_TIMEOUT_MS): Promise<void> {
    if (this.shutdownDone) return this.shutdownDone;
    this.shuttingDown = true;
    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval);
      this.cleanupInterval = null;
    }
    this.shutdownController.abort();
    for (const active of this.activeRuns.values()) {
      active.job.cancelled = true;
      active.abortController.abort();
      active.render.stop();
    }

    const pending: Promise<unknown>[] = [
      ...this.activeStarts,
      ...Array.from(this.activeRuns.values(), (entry) => entry.done),
    ];
    if (pending.length === 0) {
      this.shutdownDone = Promise.resolve();
      return this.shutdownDone;
    }

    this.shutdownDone = (async () => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const timeout = new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          logError(`[pdf-import] Shutdown timed out after ${timeoutMs}ms with ${this.activeRuns.size} active import(s)`);
          resolve();
        }, timeoutMs);
        timer.unref?.();
      });
      try {
        await Promise.race([Promise.allSettled(pending), timeout]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    })();
    return this.shutdownDone;
  }

  private async runImport(run: {
    job: ImportJob;
    deps: PdfImportDeps & { r2Config: R2UploadConfig };
    render: PageRender;
    reservation: ImportReservation;
    placement: ImportPlacement;
    uploadPrefix: string;
    abortController: AbortController;
    source?: { fileId: string; firstPage: number };
  }): Promise<void> {
    const { job, deps, render, reservation, placement, uploadPrefix, abortController, source } = run;
    const keyOf = (index: number) => `${uploadPrefix}page-${index + 1}.png`;
    const placedKeys: string[] = [];
    let lastPlaced: number | null = null;
    void render.finished.then(() => reservation.finishRendering(), () => reservation.finishRendering());

    try {
      while (job.placedCount < job.pageCount) {
        await render.waitForMore(job.placedCount);
        if (job.cancelled) throw new ImportStopped("PDF import was cancelled");
        const available = Math.min(render.ready.length, job.pageCount);
        // Settled with nothing new: the render failed before the next page.
        if (available <= job.placedCount) {
          await render.finished;
          throw new ImportStopped("PDF render ended early");
        }

        const batch = Array.from({ length: available - job.placedCount }, (_, offset) => job.placedCount + offset);
        const uploaded = await uploadPages(
          batch.map((index) => ({ path: render.ready[index].path, r2Key: keyOf(index) })),
          deps.r2Config,
          abortController.signal,
        );
        if (job.cancelled) {
          await deletePages(uploaded.map((page) => page.r2Key), deps.r2Config).catch(() => {});
          throw new ImportStopped("PDF import was cancelled");
        }
        try {
          await requestPdfImportCommit(job.id, job.grant, uploaded);
        } catch (error) {
          // Nothing registers these objects, so nothing else would remove them.
          await deletePages(uploaded.map((page) => page.r2Key), deps.r2Config).catch(() => {});
          throw error;
        }
        // A cancel that arrived while the commit was in flight stops before the
        // batch is placed. Its pages are registered now, and the release in
        // `finally` retires every registered page the board does not hold.
        if (job.cancelled) throw new ImportStopped("PDF import was cancelled");

        const room = deps.findRoom();
        if (!room?.canPrincipalAddPages(job.principalKey)) {
          throw new ImportStopped("Whiteboard edit access is required");
        }
        const pages = batch.map((index, offset) => importedPageSpec(
          job.id,
          index,
          render.ready[index],
          uploaded[offset],
          source ? { fileId: source.fileId, pageNumber: source.firstPage + index } : undefined,
        ));
        if (pages.some((page) => page === null)) throw new ImportStopped("Rendered PDF page dimensions are invalid");
        const specs = pages as ImportedPdfPageSpec[];

        // Only the first batch is positioned by number. Every later one follows
        // the page this import placed last, which the room finds wherever it now
        // is, so pages inserted by someone else meanwhile cannot split the import.
        const needsManager = lastPlaced === null && Boolean(placement.reuseFrameId);
        const actorUserId = room.activeUserIdForPrincipal?.(job.principalKey, { requireManager: needsManager }) ?? job.userId;
        const result = room.insertImportedPages(actorUserId, {
          importId: job.id,
          insertIndex: placement.insertIndex,
          pages: specs,
          ...(lastPlaced === null && placement.reuseFrameId
            ? { reuse: { frameId: placement.reuseFrameId, height: specs[0].frameHeight } }
            : {}),
          ...(lastPlaced === null ? {} : { after: { pageIndex: lastPlaced } }),
        });
        // What the room says is on the board decides, not the status code: a
        // partial apply is a rejection that still placed pages.
        for (const index of result.placedPageIndices) placedKeys.push(keyOf(index));
        job.placedCount += result.placedPageIndices.length;
        if (result.placedPageIndices.length > 0) lastPlaced = result.placedPageIndices.at(-1)!;
        if (!isSuccess(result.reply)) {
          const error = (result.reply.json as { error?: unknown } | undefined)?.error;
          throw new ImportStopped(typeof error === "string" ? error : "Could not add the PDF pages to the whiteboard");
        }
      }
      job.state = "done";
    } catch (error) {
      job.state = "failed";
      if (job.cancelled) {
        job.error = "PDF import was cancelled";
      } else {
        job.error = error instanceof ImportStopped || error instanceof RenderFailure || error instanceof GrantRefused
          ? error.message
          : "Failed to import PDF";
        if (!(error instanceof ImportStopped)) logError(`[pdf-import] Import ${job.id} failed:`, error);
      }
    } finally {
      render.stop();
      await render.finished.catch(() => {});
      try {
        await requestPdfImportRelease(job.id, job.grant, placedKeys, placedKeys.length > 0 ? source?.fileId : undefined);
      } catch (error) {
        // The reservation lapses on its own; unplaced registered pages stay
        // until the board is deleted.
        logError(`[pdf-import] Release for ${job.id} failed:`, error);
      }
      await rm(reservation.dir, { recursive: true, force: true }).catch(() => {});
      reservation.release();
      job.finishedAt = Date.now();
    }
  }
}
