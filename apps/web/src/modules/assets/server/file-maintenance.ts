import "@tanstack/react-start/server-only";

import type { Database } from "@orbmeet/db";
import { files } from "@orbmeet/db/schema";
import { and, asc, eq, gt, lte } from "drizzle-orm";
import { mapWithConcurrency } from "@orbmeet/primitives";
import { withD1Retry } from "@/platform/database/db-utils";
import { readRotatingBatch } from "@/platform/database/maintenance-cursor";

const FILE_DELETE_BATCH_SIZE = 40;
const FILE_DELETE_CONCURRENCY = 6;
const FILE_DELETE_CURSOR_JOB = "cleanup-file-operations";

/** Advance durable File deletions from D1 intent to R2 and metadata removal. */
export async function cleanupFileOperations(
  db: Database,
  env: Env,
  now = new Date(),
): Promise<void> {
  // Rotate across eligible deleting rows by id so a cohort of failing deletes
  // cannot head-of-line starve healthy rows queued behind them.
  const deleting = await readRotatingBatch(
    db,
    FILE_DELETE_CURSOR_JOB,
    FILE_DELETE_BATCH_SIZE,
    (afterId, limit) =>
      db
        .select({
          id: files.id,
          r2Key: files.r2Key,
        })
        .from(files)
        .where(and(
          eq(files.status, "deleting"),
          lte(files.expiresAt, now),
          afterId === null ? undefined : gt(files.id, afterId),
        ))
        .orderBy(asc(files.id))
        .limit(limit),
  );

  const outcomes = await mapWithConcurrency(
    deleting,
    FILE_DELETE_CONCURRENCY,
    async (file) => {
      try {
        await env.R2_BUCKET.delete(file.r2Key);
        await withD1Retry(
          () => db.delete(files).where(and(eq(files.id, file.id), eq(files.status, "deleting"))),
          { idempotent: true },
        );
        return null;
      } catch (error) {
        return error;
      }
    },
  );

  const failures = outcomes.filter((error) => error !== null);
  if (failures.length > 0) {
    throw new AggregateError(failures, "File cleanup failed");
  }
}
