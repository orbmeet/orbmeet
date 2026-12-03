import "@tanstack/react-start/server-only";

import type { Database } from "@orbmeet/db";
import { files } from "@orbmeet/db/schema";
import { and, asc, eq, lte } from "drizzle-orm";
import { mapWithConcurrency } from "@orbmeet/primitives";
import { withD1Retry } from "@/platform/database/db-utils";

const FILE_DELETE_BATCH_SIZE = 40;
const FILE_DELETE_CONCURRENCY = 6;

/** Advance durable File deletions from D1 intent to R2 and metadata removal. */
export async function cleanupFileOperations(
  db: Database,
  env: Env,
  now = new Date(),
): Promise<void> {
  const deleting = await db
    .select({
      id: files.id,
      r2Key: files.r2Key,
    })
    .from(files)
    .where(and(eq(files.status, "deleting"), lte(files.expiresAt, now)))
    .orderBy(asc(files.expiresAt), asc(files.id))
    .limit(FILE_DELETE_BATCH_SIZE);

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
