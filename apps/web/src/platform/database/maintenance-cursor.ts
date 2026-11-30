import type { Database } from "@orbmeet/db";
import { maintenanceCursors } from "@orbmeet/db/schema";
import { eq } from "drizzle-orm";
import { withD1Retry } from "./db-utils";

/**
 * Where a maintenance scan left off, so the next run resumes past it and one
 * row that keeps failing cannot hold back everything ordered after it.
 */
export async function readMaintenanceCursor(db: Database, job: string): Promise<string | null> {
  const saved = await db.query.maintenanceCursors.findFirst({
    where: { job },
    columns: { cursorId: true },
  });
  return saved?.cursorId ?? null;
}

/** Remember the scan's position, or forget it (null) once the scan wrapped. */
export async function writeMaintenanceCursor(
  db: Database,
  job: string,
  cursor: string | null,
): Promise<void> {
  if (cursor === null) {
    await withD1Retry(() => db.delete(maintenanceCursors).where(eq(maintenanceCursors.job, job)), {
      idempotent: true,
    });
    return;
  }
  const row = { cursorId: cursor, updatedAt: new Date() };
  await withD1Retry(
    () =>
      db
        .insert(maintenanceCursors)
        .values({ job, ...row })
        .onConflictDoUpdate({ target: maintenanceCursors.job, set: row }),
    { idempotent: true },
  );
}

/**
 * The next `limit` rows of a set a periodic job works through, taking up where
 * its last run stopped and wrapping to the start: each run reaches rows the
 * one before did not, so rows that stay in the set (still running, or failing
 * every time) cannot keep the rest from ever being reached. `fetch` reads
 * rows of the set in ascending `id` order, after `afterId` when it is given.
 */
export async function readRotatingBatch<T extends { id: string }>(
  db: Database,
  job: string,
  limit: number,
  fetch: (afterId: string | null, limit: number) => Promise<T[]>,
): Promise<T[]> {
  const cursor = await readMaintenanceCursor(db, job);
  const batch = await fetch(cursor, limit);
  if (batch.length < limit && cursor !== null) {
    const seen = new Set(batch.map((row) => row.id));
    for (const row of await fetch(null, limit - batch.length)) {
      if (!seen.has(row.id)) batch.push(row);
    }
  }
  // A short batch covered the whole set: the next run starts over.
  await writeMaintenanceCursor(db, job, batch.length === limit ? batch[batch.length - 1].id : null);
  return batch;
}
