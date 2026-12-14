import "@tanstack/react-start/server-only";
import type { Database } from "@orbmeet/db";
import {
  files,
  meetingArtifacts,
  meetingWhiteboards,
  meetings,
  r2ObjectCleanupTasks,
  whiteboardAssetReferences,
  whiteboardAssets,
  whiteboardRevisionAssetReferences,
  whiteboardRevisions,
  whiteboards,
} from "@orbmeet/db/schema";
import {
  internalMeetingPrefix,
  internalWhiteboardPrefix,
  meetingPrefix,
  whiteboardPrefix,
} from "@/platform/storage/r2-keys";
import { and, asc, eq, inArray, isNotNull, isNull, lte, ne, or, sql, type SQL } from "drizzle-orm";
import type { BatchStatement } from "@/platform/database/db-batching";
import { boundedStatements } from "@/platform/database/db-batching";
import { getRunChanges, withD1Retry } from "@/platform/database/db-utils";
import { readMaintenanceCursor, writeMaintenanceCursor } from "@/platform/database/maintenance-cursor";

const DEFAULT_R2_CLEANUP_OPERATIONS = 16;
const R2_OBJECT_CLEANUP_BATCH_SIZE = 50;
const R2_PREFIX_DELETE_PAGE_SIZE = 1000;
const R2_OBJECT_CLEANUP_GRACE_MS = 10 * 60_000;
const R2_OBJECT_REFERENCED_RECHECK_BASE_MS = 24 * 60 * 60_000;
const R2_OBJECT_REFERENCED_RECHECK_JITTER_MS = 6 * 60 * 60_000;
const R2_OBJECT_CLEANUP_RETRY_BASE_MS = 60_000;
const R2_OBJECT_CLEANUP_RETRY_MAX_MS = 24 * 60 * 60_000;
/**
 * Lease duration for an active `deletingAt` claim so overlapping minutely cron
 * passes do not race on the same keys while a crashed pass is still reclaimed
 * promptly (matches `R2_OBJECT_CLEANUP_RETRY_BASE_MS`).
 */
const R2_DELETION_LEASE_MS = 60_000;
export function r2CleanupRetryDelayMs(attempt: number): number {
  const exponent = Math.max(0, Math.min(attempt - 1, 20));
  return Math.min(R2_OBJECT_CLEANUP_RETRY_BASE_MS * 2 ** exponent, R2_OBJECT_CLEANUP_RETRY_MAX_MS);
}

export function r2ReferencedRecheckDelayMs(r2Key: string): number {
  // Stable jitter spreads long-lived referenced keys across the day so a large
  // cohort cannot repeatedly monopolize the head of the due queue.
  let hash = 0;
  for (const character of r2Key) hash = (hash * 31 + character.charCodeAt(0)) >>> 0;
  return R2_OBJECT_REFERENCED_RECHECK_BASE_MS + (hash % R2_OBJECT_REFERENCED_RECHECK_JITTER_MS);
}

/** How an object is owed to the cleanup queue. */
export interface R2ObjectDebt {
  /**
   * How long the row that will refer to the object may still take to be
   * written. Owing an object before its reference lands is safe only while
   * the queue cannot find it unreferenced in between, so the queue first
   * looks this long after its usual grace. Zero for an object that is
   * garbage already, or whose reference lands within the grace.
   */
  referenceWithinMs?: number;
}

/**
 * The statements that owe `r2Keys`' objects to the cleanup queue, for a caller
 * to run in the batch whose commit makes them garbage. The queue deletes each
 * object once nothing refers to it when it looks, so an object whose reference
 * is still to come is owed with `referenceWithinMs`.
 */
export function r2ObjectCleanupStatements(
  db: Database,
  r2Keys: readonly string[],
  now = new Date(),
  { referenceWithinMs = 0 }: R2ObjectDebt = {},
): BatchStatement[] {
  const notBefore = new Date(now.getTime() + R2_OBJECT_CLEANUP_GRACE_MS + referenceWithinMs);
  return [...new Set(r2Keys)].map((r2Key) =>
    db
      .insert(r2ObjectCleanupTasks)
      .values({ r2Key, notBefore, attempts: 0, lastError: null, createdAt: now, updatedAt: now })
      .onConflictDoUpdate({
        target: r2ObjectCleanupTasks.r2Key,
        set: { notBefore, attempts: 0, lastError: null, updatedAt: now },
      }));
}

export async function enqueueR2ObjectCleanup(
  db: Database,
  r2Keys: readonly string[],
  now = new Date(),
  debt: R2ObjectDebt = {},
): Promise<void> {
  const statements = r2ObjectCleanupStatements(db, r2Keys, now, debt);
  for (let offset = 0; offset < statements.length; offset += R2_OBJECT_CLEANUP_BATCH_SIZE) {
    const [first, ...rest] = statements.slice(offset, offset + R2_OBJECT_CLEANUP_BATCH_SIZE);
    await withD1Retry(() => db.batch([first, ...rest]), { idempotent: true });
  }
}

/**
 * Take back an object owed to the cleanup queue, for the batch that commits
 * the row referring to it: written before the object, the debt covers every
 * way the commit can fail to happen, and this settles it when it does. It
 * takes the object back only if a row refers to it once the statements before
 * it have run, so a commit that changed nothing leaves the debt standing. A
 * key the queue has started deleting is left alone; the statement that adds
 * the reference must refuse it (`r2KeyBeingDeletedSql`).
 */
export function keepR2ObjectStatement(db: Database, r2Key: string) {
  return db
    .delete(r2ObjectCleanupTasks)
    .where(and(
      eq(r2ObjectCleanupTasks.r2Key, r2Key),
      isNull(r2ObjectCleanupTasks.deletingAt),
      sql`not (${unreferencedR2KeySql(r2Key)})`,
    ));
}

/**
 * Whether the cleanup queue is deleting `r2Key`'s object. A statement that
 * gives an existing object a new reference must refuse while this holds, and
 * check the object still exists once it has committed: a deletion is marked in
 * the same statement that finds the key unreferenced, so a reference either
 * lands first (and the key is kept) or is refused here.
 */
export function r2KeyBeingDeletedSql(r2Key: SQL | string): SQL {
  return sql`exists (
    select 1 from ${r2ObjectCleanupTasks}
    where ${r2ObjectCleanupTasks.r2Key} = ${r2Key}
      and ${r2ObjectCleanupTasks.deletingAt} is not null
  )`;
}

/**
 * No row of any kind refers to `r2Key`. A Meeting's capture slot refers to
 * its object only until the usage is captured: the revision then holds its
 * own copy, and the slot's key stays on the row only as a record that the
 * board was shared.
 */
function unreferencedR2KeySql(r2Key: string): SQL {
  return sql`not exists (select 1 from ${files} where ${files.r2Key} = ${r2Key})
    and not exists (select 1 from ${meetingArtifacts} where ${meetingArtifacts.r2Key} = ${r2Key})
    and not exists (
      select 1 from ${whiteboardAssets}
      where ${whiteboardAssets.r2Key} = ${r2Key}
        and ${whiteboardAssets.status} <> 'deleting'
    )
    and not exists (select 1 from ${whiteboardAssetReferences} where ${whiteboardAssetReferences.r2Key} = ${r2Key})
    and not exists (
      select 1 from ${whiteboardRevisionAssetReferences}
      where ${whiteboardRevisionAssetReferences.r2Key} = ${r2Key}
    )
    and not exists (select 1 from ${whiteboardRevisions} where ${whiteboardRevisions.snapshotR2Key} = ${r2Key})
    and not exists (
      select 1 from ${meetingWhiteboards}
      where ${meetingWhiteboards.lastSharedSnapshotR2Key} = ${r2Key}
        and ${meetingWhiteboards.capturedRevisionId} is null
    )`;
}

/**
 * Delete the due keys no row references any more. Each is marked deleting by
 * the statement that finds it unreferenced — one decision, so no reference can
 * slip between the check and the mark — and only then is its object deleted
 * and its task removed. A marked key that crashed mid-deletion is finished by
 * the next pass.
 */
export async function cleanupQueuedR2Objects(
  db: Database,
  bucket: R2Bucket,
  now = new Date(),
  /** Test hook invoked between candidate selection and the atomic deletion claim. */
  onBeforeMark?: () => Promise<void>,
): Promise<number> {
  const leaseCutoff = new Date(now.getTime() - R2_DELETION_LEASE_MS);
  const claimableDeletingLease = or(
    isNull(r2ObjectCleanupTasks.deletingAt),
    lte(r2ObjectCleanupTasks.deletingAt, leaseCutoff),
  );
  const tasks = await db
    .select({
      r2Key: r2ObjectCleanupTasks.r2Key,
      attempts: r2ObjectCleanupTasks.attempts,
    })
    .from(r2ObjectCleanupTasks)
    .where(and(lte(r2ObjectCleanupTasks.notBefore, now), claimableDeletingLease))
    .orderBy(asc(r2ObjectCleanupTasks.notBefore), asc(r2ObjectCleanupTasks.r2Key))
    .limit(R2_OBJECT_CLEANUP_BATCH_SIZE);
  if (tasks.length === 0) return 0;

  if (onBeforeMark) await onBeforeMark();

  // Step 1: Atomically claim every still-due, unreferenced key whose deletion
  // lease is unclaimed or expired. Rechecking `notBefore <= now` ensures an
  // upload retry that renewed its grace window after candidate selection is
  // never deleted out from under it, and checking the lease prevents two
  // overlapping cron invocations from racing on the same R2 object.
  const markStatements = tasks.map((task) =>
    db
      .update(r2ObjectCleanupTasks)
      .set({ deletingAt: now, updatedAt: now })
      .where(and(
        eq(r2ObjectCleanupTasks.r2Key, task.r2Key),
        lte(r2ObjectCleanupTasks.notBefore, now),
        claimableDeletingLease,
        unreferencedR2KeySql(task.r2Key),
      ))
      .returning({ r2Key: r2ObjectCleanupTasks.r2Key }),
  );
  const [firstMark, ...restMarks] = markStatements;
  const markResults = await withD1Retry(
    () => db.batch([firstMark, ...restMarks]),
    { idempotent: true },
  );

  const markedTasks: typeof tasks = [];
  const skippedTasks: typeof tasks = [];
  for (let i = 0; i < tasks.length; i += 1) {
    if ((markResults[i] as Array<{ r2Key: string }>).length > 0) {
      markedTasks.push(tasks[i]);
    } else {
      skippedTasks.push(tasks[i]);
    }
  }

  // Step 2: Delete all marked keys in one R2 batch call, falling back to
  // per-key deletes only if the batch call fails so one bad key doesn't block
  // the rest.
  const deletedKeys: string[] = [];
  const failedTasks: Array<{ task: (typeof tasks)[number]; message: string }> = [];
  if (markedTasks.length > 0) {
    try {
      await bucket.delete(
        markedTasks.length === 1 ? markedTasks[0].r2Key : markedTasks.map((task) => task.r2Key),
      );
      for (const task of markedTasks) deletedKeys.push(task.r2Key);
    } catch {
      for (const task of markedTasks) {
        try {
          await bucket.delete(task.r2Key);
          deletedKeys.push(task.r2Key);
        } catch (error) {
          failedTasks.push({
            task,
            message: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
  }

  // Step 3: Finalize deleted, still-referenced, and failed tasks in one D1 batch.
  // Each update is fenced to rows this pass owns: rescheduled tasks (notBefore > now)
  // are left untouched rather than overwritten with a 24h referenced-recheck delay.
  const finalizeStatements: BatchStatement[] = [
    ...deletedKeys.map((r2Key) =>
      db
        .delete(r2ObjectCleanupTasks)
        .where(and(
          eq(r2ObjectCleanupTasks.r2Key, r2Key),
          isNotNull(r2ObjectCleanupTasks.deletingAt),
        )),
    ),
    ...skippedTasks.map((task) =>
      db
        .update(r2ObjectCleanupTasks)
        .set({
          notBefore: new Date(now.getTime() + r2ReferencedRecheckDelayMs(task.r2Key)),
          lastError: null,
          updatedAt: now,
        })
        .where(and(
          eq(r2ObjectCleanupTasks.r2Key, task.r2Key),
          lte(r2ObjectCleanupTasks.notBefore, now),
          isNull(r2ObjectCleanupTasks.deletingAt),
        )),
    ),
    ...failedTasks.map(({ task, message }) => {
      const nextAttempt = task.attempts + 1;
      return db
        .update(r2ObjectCleanupTasks)
        .set({
          attempts: nextAttempt,
          notBefore: new Date(now.getTime() + r2CleanupRetryDelayMs(nextAttempt)),
          lastError: message.slice(0, 1000),
          updatedAt: now,
        })
        .where(and(
          eq(r2ObjectCleanupTasks.r2Key, task.r2Key),
          isNotNull(r2ObjectCleanupTasks.deletingAt),
        ));
    }),
  ];
  if (finalizeStatements.length > 0) {
    const [firstFinalize, ...restFinalizes] = finalizeStatements;
    await withD1Retry(() => db.batch([firstFinalize, ...restFinalizes]), { idempotent: true });
  }
  return deletedKeys.length;
}

/**
 * Delete `r2Key`'s object immediately, fenced by `r2_object_cleanup_tasks.deleting_at`.
 *
 * The key is marked deleting in the same statement that finds no row referencing
 * it, so a concurrent registration either commits its reference first (and this
 * deletes nothing) or observes the mark via `r2KeyBeingDeletedSql` and refuses to
 * commit. If `bucket.delete` fails after marking, the row remains marked for
 * `cleanupQueuedR2Objects` to finish on a later pass.
 */
export async function deleteUnreferencedR2ObjectNow(
  db: Database,
  bucket: R2Bucket,
  r2Key: string,
  now = new Date(),
): Promise<boolean> {
  const nowSeconds = Math.floor(now.getTime() / 1000);
  const marked = await withD1Retry(
    () =>
      db.run(sql`
        insert into ${r2ObjectCleanupTasks}
          (r2_key, not_before, attempts, last_error, deleting_at, created_at, updated_at)
        select
          ${r2Key}, ${nowSeconds}, 0, null, ${nowSeconds}, ${nowSeconds}, ${nowSeconds}
        where ${unreferencedR2KeySql(r2Key)}
        on conflict (r2_key) do update set
          deleting_at = coalesce(${r2ObjectCleanupTasks.deletingAt}, excluded.deleting_at),
          not_before = min(${r2ObjectCleanupTasks.notBefore}, excluded.not_before),
          updated_at = excluded.updated_at
        where ${unreferencedR2KeySql(r2Key)}
      `),
    { idempotent: true },
  );
  if (getRunChanges(marked) === 0) return false;
  await bucket.delete(r2Key);
  await withD1Retry(
    () => db.delete(r2ObjectCleanupTasks).where(eq(r2ObjectCleanupTasks.r2Key, r2Key)),
    { idempotent: true },
  );
  return true;
}

/**
 * Atomic SQL retention rule checked inside the same statement that marks each
 * prefix key as `deleting_at`: a concurrent reference commit either lands first
 * (so the key is skipped here) or runs second and is refused by `r2KeyBeingDeletedSql`.
 */
export type R2PrefixRetainPolicy = {
  kind: "whiteboard_references";
  sourceWhiteboardId: string;
  /** When purging a whole Space, only references from other Spaces retain the key. */
  excludeSpaceId?: string;
};

function prefixKeyRetainedSql(policy: R2PrefixRetainPolicy, keyExpr: SQL): SQL {
  if (policy.excludeSpaceId) {
    return sql`(
      exists (
        select 1 from ${whiteboardAssetReferences}
        inner join ${whiteboards} on ${whiteboards.id} = ${whiteboardAssetReferences.whiteboardId}
        where ${whiteboardAssetReferences.sourceWhiteboardId} = ${policy.sourceWhiteboardId}
          and ${whiteboardAssetReferences.r2Key} = ${keyExpr}
          and ${whiteboards.spaceId} != ${policy.excludeSpaceId}
      )
      or exists (
        select 1 from ${whiteboardRevisionAssetReferences}
        inner join ${whiteboardRevisions} on ${whiteboardRevisions.id} = ${whiteboardRevisionAssetReferences.revisionId}
        where ${whiteboardRevisionAssetReferences.r2Key} = ${keyExpr}
          and ${whiteboardRevisions.spaceId} != ${policy.excludeSpaceId}
      )
    )`;
  }
  return sql`(
    exists (
      select 1 from ${whiteboardAssetReferences}
      where ${whiteboardAssetReferences.sourceWhiteboardId} = ${policy.sourceWhiteboardId}
        and ${whiteboardAssetReferences.r2Key} = ${keyExpr}
    )
    or exists (
      select 1 from ${whiteboardRevisionAssetReferences}
      inner join ${whiteboardRevisions} on ${whiteboardRevisions.id} = ${whiteboardRevisionAssetReferences.revisionId}
      where ${whiteboardRevisionAssetReferences.r2Key} = ${keyExpr}
        and ${whiteboardRevisions.whiteboardId} != ${policy.sourceWhiteboardId}
    )
  )`;
}

/**
 * Mark keys deleting outright, for a purge that has already decided their
 * owner is gone (see `r2KeyBeingDeletedSql`). When `retain` is given, keys
 * matching a surviving reference are skipped atomically in the same SQL
 * statement, and only the keys actually marked are returned for R2 deletion.
 */
async function markR2KeysDeleting(
  db: Database,
  r2Keys: readonly string[],
  now: Date,
  retain?: R2PrefixRetainPolicy,
): Promise<string[]> {
  if (!retain) {
    const marks = boundedStatements(r2Keys, (chunk) =>
      db
        .insert(r2ObjectCleanupTasks)
        .values(chunk.map((r2Key) => ({
          r2Key,
          notBefore: now,
          attempts: 0,
          deletingAt: now,
          createdAt: now,
          updatedAt: now,
        })))
        .onConflictDoUpdate({
          target: r2ObjectCleanupTasks.r2Key,
          set: {
            deletingAt: sql`coalesce(${r2ObjectCleanupTasks.deletingAt}, excluded.deleting_at)`,
            updatedAt: now,
          },
        }));
    for (const mark of marks) await withD1Retry(() => mark, { idempotent: true });
    return [...r2Keys];
  }

  const nowSeconds = Math.floor(now.getTime() / 1000);
  const marked: string[] = [];
  const marks = boundedStatements(r2Keys, (chunk) =>
    db.all<{ r2_key: string }>(sql`
      insert into ${r2ObjectCleanupTasks}
        (r2_key, not_before, attempts, last_error, deleting_at, created_at, updated_at)
      select column1, ${nowSeconds}, 0, null, ${nowSeconds}, ${nowSeconds}, ${nowSeconds}
      from (values ${sql.join(chunk.map((key) => sql`(${key})`), sql`, `)})
      where not ${prefixKeyRetainedSql(retain, sql`column1`)}
      on conflict (r2_key) do update set
        deleting_at = coalesce(${r2ObjectCleanupTasks.deletingAt}, excluded.deleting_at),
        updated_at = excluded.updated_at
      where not ${prefixKeyRetainedSql(retain, sql`excluded.r2_key`)}
      returning r2_key
    `));
  for (const mark of marks) {
    const rows = await withD1Retry(() => mark, { idempotent: true });
    for (const row of rows) marked.push(row.r2_key);
  }
  return marked;
}

async function forgetR2Keys(db: Database, r2Keys: readonly string[]): Promise<void> {
  const deletions = boundedStatements(r2Keys, (chunk) =>
    db.delete(r2ObjectCleanupTasks).where(inArray(r2ObjectCleanupTasks.r2Key, chunk)));
  for (const deletion of deletions) await withD1Retry(() => deletion, { idempotent: true });
}

export interface R2CleanupBudget {
  remainingOperations: number;
}

export function createR2CleanupBudget(operations = DEFAULT_R2_CLEANUP_OPERATIONS): R2CleanupBudget {
  return { remainingOperations: operations };
}

export class R2CleanupBudgetExhaustedError extends Error {
  constructor() {
    super("R2 cleanup operation budget exhausted; retry cleanup in a new invocation");
    this.name = "R2CleanupBudgetExhaustedError";
  }
}

export function consumeR2CleanupOperation(budget: R2CleanupBudget): void {
  if (budget.remainingOperations <= 0) {
    throw new R2CleanupBudgetExhaustedError();
  }
  budget.remainingOperations -= 1;
}

export async function deleteR2Prefix(
  db: Database,
  bucket: R2Bucket,
  prefix: string,
  budget = createR2CleanupBudget(),
  retain?: R2PrefixRetainPolicy,
): Promise<void> {
  const cursorJob = `r2:${prefix}`;
  if (cursorJob.length > 100) {
    throw new Error(`R2 cleanup cursor key is too long for prefix: ${prefix}`);
  }
  let cursor = (await readMaintenanceCursor(db, cursorJob)) ?? undefined;
  while (true) {
    consumeR2CleanupOperation(budget);
    const listed = await bucket.list({
      prefix,
      limit: R2_PREFIX_DELETE_PAGE_SIZE,
      ...(cursor ? { cursor } : {}),
    });
    const candidateKeys = listed.objects.map((object) => object.key);
    if (candidateKeys.length > 0) {
      // Marked first (atomically excluding retained keys), so nothing starts
      // referencing a key while its object goes; a crash leaves the marks for
      // the cleanup queue to finish.
      const deletableKeys = await markR2KeysDeleting(db, candidateKeys, new Date(), retain);
      if (deletableKeys.length > 0) {
        consumeR2CleanupOperation(budget);
        await bucket.delete(deletableKeys);
        await forgetR2Keys(db, deletableKeys);
      }
    }
    if (!listed.truncated) {
      await writeMaintenanceCursor(db, cursorJob, null);
      return;
    }
    if (!listed.cursor) {
      throw new Error(`R2 returned a truncated page without a cursor for ${prefix}`);
    }
    cursor = listed.cursor;
    await writeMaintenanceCursor(db, cursorJob, cursor);
  }
}

/**
 * Delete every namespace a Meeting owns. Whiteboards are durable Space objects
 * and never belong to the occurrence, so their namespaces are intentionally
 * left alone.
 */
export async function deleteMeetingR2Namespaces(
  db: Database,
  bucket: R2Bucket,
  meetingId: string,
  budget = createR2CleanupBudget(),
): Promise<void> {
  await deleteR2Prefix(db, bucket, meetingPrefix(meetingId), budget);
  await deleteR2Prefix(db, bucket, internalMeetingPrefix(meetingId), budget);
}

/**
 * Verify that none of `whiteboardIds` are attached to a meeting belonging to
 * another Space before deleting their R2 prefixes.
 */
export async function assertNoForeignWhiteboardUsage(
  db: Database,
  spaceId: string,
  whiteboardIds: readonly string[],
): Promise<void> {
  for (const lookup of boundedStatements(whiteboardIds, (ids) =>
    db
      .select({ id: meetingWhiteboards.id })
      .from(meetingWhiteboards)
      .innerJoin(meetings, eq(meetings.id, meetingWhiteboards.meetingId))
      .where(and(
        inArray(meetingWhiteboards.whiteboardId, ids),
        ne(meetings.spaceId, spaceId),
      ))
      .limit(1))) {
    const [foreignUsage] = await lookup;
    if (foreignUsage) {
      throw new Error(
        "Whiteboard ownership invariant violated: refusing to delete R2 data referenced by another Space",
      );
    }
  }
}

/**
 * Purge a Space-owned whiteboard's R2 namespaces while preserving cross-Space
 * asset references:
 * - Queues assets this board borrowed so the cleanup worker removes them once
 *   no remaining owner references them after this board's rows cascade.
 * - Retains objects under this board's prefix that boards in other Spaces
 *   still reference.
 */
export async function purgeSpaceWhiteboardR2Objects(
  db: Database,
  bucket: R2Bucket,
  options: {
    spaceId: string;
    whiteboardId: string;
    budget: R2CleanupBudget;
    beforePrefixDelete?: () => Promise<void>;
  },
): Promise<void> {
  const borrowedAssets = await db
    .select({ r2Key: whiteboardAssetReferences.r2Key })
    .from(whiteboardAssetReferences)
    .where(eq(whiteboardAssetReferences.whiteboardId, options.whiteboardId));
  await enqueueR2ObjectCleanup(
    db,
    borrowedAssets.map((row) => row.r2Key),
  );

  if (options.beforePrefixDelete) {
    await options.beforePrefixDelete();
  }
  await deleteR2Prefix(
    db,
    bucket,
    internalWhiteboardPrefix(options.whiteboardId),
    options.budget,
  );
  await deleteR2Prefix(
    db,
    bucket,
    whiteboardPrefix(options.whiteboardId),
    options.budget,
    {
      kind: "whiteboard_references",
      sourceWhiteboardId: options.whiteboardId,
      excludeSpaceId: options.spaceId,
    },
  );
}
