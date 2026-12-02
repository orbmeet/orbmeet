import type { Keyring } from "@orbmeet/primitives";
import { mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { PDF_MAX_IMPORT_SIZE } from "@orbmeet/whiteboard-core/pdf-geometry";
import type { R2Config } from "../persistence/r2.ts";

const DEFAULT_RENDER_SCRATCH_DIR = "/tmp/pdf-render";

/** How long a finished import's outcome stays readable for the client's last poll. */
const FINISHED_JOB_TTL_MS = 10 * 60 * 1000;
export const CLEANUP_INTERVAL_MS = 60 * 1000;

export const MAX_ACTIVE_IMPORTS = 24;
export const MAX_IMPORTS_PER_USER = 3;
export const MAX_RENDER_BYTES_PER_JOB = 256 * 1024 * 1024;

// infra/ops/node/compose.yaml mounts /tmp as 1 GiB. Reserve at most 700 MiB
// for PDF inputs and rendered pages, leaving 324 MiB for process scratch and
// filesystem metadata. Every admitted import reserves the maximum accepted
// input (not the caller-controlled Content-Length) plus the full per-render
// output cap before writing a byte, and holds it until the import finishes.
const MAX_PDF_SCRATCH_BYTES = 700 * 1024 * 1024;

export const MAX_CONCURRENT_RENDERS = 3;
export const MAX_CONCURRENT_UPLOADS = 6;
export const MAX_UPLOADS_PER_USER = 1;

export function pdfScratchReservationFits(reservedBytes: number): boolean {
  return reservedBytes + PDF_MAX_IMPORT_SIZE + MAX_RENDER_BYTES_PER_JOB <= MAX_PDF_SCRATCH_BYTES;
}

const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_MAX_REQUESTS = 5;
const UPLOAD_ATTEMPT_LIMIT = 10;

export type R2UploadConfig = R2Config;
export { hasR2Config } from "../persistence/r2.ts";

/** Who an import acts for, as the app's grant callbacks identify them. */
export interface PdfImportGrantConfig {
  meetingSid: string;
  connectionId: string;
  participantIdentity: string;
  /** Stable participant identity across meeting rejoins (`whiteboardGrantPrincipalKey`). */
  grantPrincipalKey: string;
  appUrl: string;
  callbackKeyring: Keyring;
}

/** What the client can read about an import while it runs and shortly after. */
export interface ImportJob {
  id: string;
  /** Stable owner key so status polls, grant renewal, and cancellation survive meeting rejoins. */
  principalKey: string;
  /** Latest session identity of the owner; refreshed whenever `grant` is renewed. */
  userId: string;
  meetingSid: string;
  /**
   * Who the grant calls act for. The connection is a renewable lease, not the
   * import's identity: each status poll carries the participant's newest one
   * forward, so an import survives its owner reconnecting.
   */
  grant: PdfImportGrantConfig;
  state: "importing" | "done" | "failed";
  /** Pages the import will place (the selected range, capped by the client). */
  pageCount: number;
  /** Pages on the board so far. */
  placedCount: number;
  error?: string;
  /** Set by the client's cancel or server shutdown; the import stops before its next batch. */
  cancelled: boolean;
  finishedAt?: number;
}

export interface StoredPdfSource {
  r2Key: string;
  size: number;
}

/**
 * Instance-scoped import budgets. Slots are reserved synchronously before the
 * first await so concurrent requests cannot all pass the check and then all
 * discover the slots were already taken (see ImportReservation).
 */
export interface PdfImportCapacity {
  activeImports: number;
  activeRenders: number;
  reservedRenderSlots: number;
  activeUploads: number;
  reservedScratchBytes: number;
  activeImportsByUser: Map<string, number>;
  activeUploadsByUser: Map<string, number>;
}

/**
 * Instance-scoped state for a `PdfImportService`: scratch directory, capacity
 * counters, job table, reserved render directories, and per-user rate-limit
 * windows. Keeping this per-instance lets each `WhiteboardSyncApp` (and each
 * test) isolate its own state and clean it up on shutdown.
 */
export class PdfImportState {
  /**
   * Root for render output, configurable so each instance or test can be
   * pointed at a private scratch directory. `cleanupOrphanedRenderDirs`
   * deletes every entry this instance does not own.
   */
  scratchDir: string;
  readonly capacity: PdfImportCapacity = {
    activeImports: 0,
    activeRenders: 0,
    reservedRenderSlots: 0,
    activeUploads: 0,
    reservedScratchBytes: 0,
    activeImportsByUser: new Map<string, number>(),
    activeUploadsByUser: new Map<string, number>(),
  };
  readonly jobs = new Map<string, ImportJob>();
  // Render directories in use. A render creates its directory before mutool
  // runs, so orphan cleanup must skip every directory an import has claimed.
  readonly reservedRenderDirs = new Set<string>();
  private readonly userRenderTimestamps = new Map<string, number[]>();
  private readonly userUploadAttemptTimestamps = new Map<string, number[]>();

  constructor(scratchDir: string = DEFAULT_RENDER_SCRATCH_DIR) {
    this.scratchDir = scratchDir;
  }

  checkUserRateLimit(userId: string): boolean {
    const now = Date.now();
    const timestamps = this.userRenderTimestamps.get(userId) ?? [];
    const recent = timestamps.filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
    if (recent.length >= RATE_LIMIT_MAX_REQUESTS) return false;
    recent.push(now);
    this.userRenderTimestamps.set(userId, recent);
    return true;
  }

  checkUploadAttemptRateLimit(userId: string): boolean {
    const now = Date.now();
    const timestamps = this.userUploadAttemptTimestamps.get(userId) ?? [];
    const recent = timestamps.filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
    if (recent.length >= UPLOAD_ATTEMPT_LIMIT) return false;
    recent.push(now);
    this.userUploadAttemptTimestamps.set(userId, recent);
    return true;
  }

  /** Forget finished imports nobody polled, and rate-limit windows that have passed. */
  expireFinishedJobs(now = Date.now()): void {
    for (const [id, job] of this.jobs) {
      if (job.finishedAt !== undefined && now - job.finishedAt > FINISHED_JOB_TTL_MS) this.jobs.delete(id);
    }
    for (const timestamps of [this.userRenderTimestamps, this.userUploadAttemptTimestamps]) {
      for (const [userId, times] of timestamps) {
        const fresh = times.filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
        if (fresh.length === 0) timestamps.delete(userId);
        else timestamps.set(userId, fresh);
      }
    }
  }

  /**
   * Drop render directories left behind by a previous process: every entry no
   * in-flight import has claimed.
   */
  private async cleanupOrphanedRenderDirs(): Promise<void> {
    try {
      const entries = await readdir(this.scratchDir);
      await Promise.all(entries
        .filter((entry) => !this.reservedRenderDirs.has(entry))
        .map((entry) => rm(join(this.scratchDir, entry), { recursive: true, force: true }).catch(() => {})));
    } catch {
      // The scratch root may not exist yet.
    }
  }

  /**
   * Point this instance at its render scratch root and reap what a previous
   * run left there. Awaited at startup, so an import can never start against a
   * half-reaped root.
   */
  async initializeScratchDir(dir?: string): Promise<void> {
    if (dir !== undefined) this.scratchDir = dir;
    await mkdir(this.scratchDir, { recursive: true });
    await this.cleanupOrphanedRenderDirs();
  }
}
