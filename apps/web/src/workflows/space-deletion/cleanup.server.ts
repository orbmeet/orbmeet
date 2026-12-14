import "@tanstack/react-start/server-only";

import type { Database } from "@orbmeet/db";
import {
  whiteboardFileReferences,
  meetingAdmissions,
  meetingArtifacts,
  meetings,
  files,
  spaces,
  transcripts,
  whiteboards,
} from "@orbmeet/db/schema";
import { and, asc, eq, gt, inArray, isNotNull, lte, or, sql } from "drizzle-orm";
import {
  readMaintenanceCursor,
  readRotatingBatch,
  writeMaintenanceCursor,
} from "@/platform/database/maintenance-cursor";
import { getRunChanges } from "@/platform/database/db-utils";
import {
  assertNoForeignWhiteboardUsage,
  consumeR2CleanupOperation,
  createR2CleanupBudget,
  deleteMeetingR2Namespaces,
  purgeSpaceWhiteboardR2Objects,
  R2CleanupBudgetExhaustedError,
  type R2CleanupBudget,
} from "@/modules/assets/server/r2-cleanup.server";
import { callCoordinator } from "@/modules/meetings/server/runtime/client.server";
import { logError } from "@/lib/logger";
import { settleAllOrThrow } from "@/lib/settle-all-or-throw";
import { whiteboardCapturesSettled } from "@/modules/whiteboards/server/meeting/capture";
import { purgeWhiteboardRoom } from "@/modules/whiteboards/server/purge.server";
import { startJob, type Job, type JobStep } from "@/platform/jobs/jobs";
import { runSerially } from "@/app/serial/serial";

const METADATA_BATCH_LIMIT = 90;
/** How long a purge waits for an ended meeting's coordinator to drain. */
const DRAIN_GIVE_UP_MS = 7 * 24 * 60 * 60_000;

function drainGiveUpCutoff(now: Date): Date {
  return new Date(now.getTime() - DRAIN_GIVE_UP_MS);
}
const ADMISSION_BATCH_LIMIT = 90;
const TRANSCRIPT_BATCH_LIMIT = 500;
const SESSION_BATCH_LIMIT = 10;

function spacePurgeMeetingCursorJob(spaceId: string): string {
  return `space-purge-meetings:${spaceId}`;
}


/** What one pass did: finished, removed something and can go on, or must wait. */
export type CleanupPass = "done" | "progress" | "waiting";

async function cleanupMeeting(
  db: Database,
  env: Env,
  meeting: typeof meetings.$inferSelect,
  r2Budget: R2CleanupBudget,
): Promise<CleanupPass> {
  const current = meeting;
  if (current.status === "open") {
    // The coordinator ends it and tears down its room; the purge resumes once
    // it has drained.
    await callCoordinator(env, {
      kind: "command",
      meetingId: current.id,
      command: { kind: "end", subject: { kind: "system" }, reason: "system" },
    }).catch((error: unknown) => logError("[spaces] Could not end a meeting", { meetingId: current.id }, error));
    return "waiting";
  }
  // A recording may still be uploading after the end. A media plane that has
  // been unreachable for the whole give-up window must not block deletion.
  if (!current.drainedAt && current.endedAt && current.endedAt > drainGiveUpCutoff(new Date())) {
    await callCoordinator(env, { kind: "wake", meetingId: current.id }).catch(() => undefined);
    return "waiting";
  }

  // The meeting's capture job pins the history of the Whiteboards it
  // presented; a purge waits for it, within the same give-up window.
  if (
    current.endedAt && current.endedAt > drainGiveUpCutoff(new Date())
    && !(await whiteboardCapturesSettled(db, current.id))
  ) return "waiting";

  const artifacts = await db
    .select({ id: meetingArtifacts.id, r2Key: meetingArtifacts.r2Key })
    .from(meetingArtifacts)
    .where(eq(meetingArtifacts.meetingId, current.id))
    .limit(METADATA_BATCH_LIMIT);
  if (artifacts.length > 0) {
    consumeR2CleanupOperation(r2Budget);
    await env.R2_BUCKET.delete(artifacts.map((artifact) => artifact.r2Key));
    await db.delete(meetingArtifacts).where(
      inArray(
        meetingArtifacts.id,
        artifacts.map((artifact) => artifact.id),
      ),
    );
    return "progress";
  }

  // Chunk-delete transcripts BEFORE deleting meeting_admissions or meetings so
  // large transcripts never trigger an unbatched ON DELETE SET NULL index storm
  // or a single giant ON DELETE CASCADE transaction in D1.
  const deletedTranscripts = await db.run(sql`
    delete from ${transcripts}
    where ${transcripts.id} in (
      select ${transcripts.id}
      from ${transcripts}
      where ${transcripts.meetingId} = ${current.id}
      limit ${TRANSCRIPT_BATCH_LIMIT}
    )
  `);
  if (getRunChanges(deletedTranscripts) > 0) {
    return "progress";
  }

  const admissions = await db
    .select({ id: meetingAdmissions.id })
    .from(meetingAdmissions)
    .where(eq(meetingAdmissions.meetingId, current.id))
    .limit(ADMISSION_BATCH_LIMIT);
  if (admissions.length > 0) {
    await db.delete(meetingAdmissions).where(
      inArray(
        meetingAdmissions.id,
        admissions.map((item) => item.id),
      ),
    );
    return "progress";
  }

  // Delete the whole per-Meeting namespace so unregistered recorder output and
  // internal Whiteboard state cannot be orphaned after the Meeting row is gone.
  // Whiteboards belong to the Space and may be used by other Meetings. A
  // Meeting purge removes only Meeting-scoped objects; Space deletion later
  // purges each durable board aggregate explicitly.
  await deleteMeetingR2Namespaces(db, env.R2_BUCKET, current.id, r2Budget);
  const deleted = await db.delete(meetings).where(
    and(
      eq(meetings.id, current.id),
      eq(meetings.status, "ended"),
      or(isNotNull(meetings.drainedAt), lte(meetings.endedAt, drainGiveUpCutoff(new Date()))),
    ),
  );
  return getRunChanges(deleted) > 0 ? "done" : "waiting";
}

export async function cleanupArchivedSpace(
  db: Database,
  env: Env,
  spaceId: string,
): Promise<CleanupPass> {
  const r2Budget = createR2CleanupBudget();
  try {
    return await cleanupArchivedSpaceWithinBudget(db, env, spaceId, r2Budget);
  } catch (error) {
    // Exhausting the per-pass R2 budget means a large prefix saved its cursor
    // and made progress; yield cleanly so the next Workflow step continues
    // instead of burning retries.
    if (error instanceof R2CleanupBudgetExhaustedError) return "progress";
    throw error;
  }
}

async function cleanupArchivedSpaceWithinBudget(
  db: Database,
  env: Env,
  spaceId: string,
  r2Budget: R2CleanupBudget,
): Promise<CleanupPass> {
  const archived = await db.query.spaces.findFirst({
    where: { RAW: (row) => and(eq(row.id, spaceId), isNotNull(row.archivedAt))! },
    columns: { id: true },
  });
  if (!archived) return "done";

  // End every open meeting first so an earlier ended meeting waiting on drain
  // or whiteboard capture can never head-of-line block terminating a live room.
  const openMeetings = await db
    .select()
    .from(meetings)
    .where(and(eq(meetings.spaceId, spaceId), eq(meetings.status, "open")))
    .limit(SESSION_BATCH_LIMIT);
  if (openMeetings.length > 0) {
    for (const meeting of openMeetings) {
      await cleanupMeeting(db, env, meeting, r2Budget);
    }
    return "waiting";
  }

  // Process ended meetings in durable cursor-paged batches, continuing past any
  // that are still waiting on drain/capture so a large cohort of waiting
  // meetings (>50) cannot head-of-line starve ready meetings behind them.
  const cursorJob = spacePurgeMeetingCursorJob(spaceId);
  const startedWithCursor = (await readMaintenanceCursor(db, cursorJob));
  let afterId = startedWithCursor;
  let inspected = 0;
  let handled = 0;
  let madeProgress = false;
  let sawWaiting = false;
  let reachedEnd = false;
  const maxInspect = SESSION_BATCH_LIMIT * 5;
  while (handled < SESSION_BATCH_LIMIT && inspected < maxInspect) {
    // Request one extra row so we know immediately whether any rows remain
    // past this page (avoiding an extra wrap-around pass on multiples of 50).
    const fetched = await db
      .select()
      .from(meetings)
      .where(
        afterId
          ? and(eq(meetings.spaceId, spaceId), gt(meetings.id, afterId))
          : eq(meetings.spaceId, spaceId),
      )
      .orderBy(asc(meetings.id))
      .limit(SESSION_BATCH_LIMIT + 1);
    const hasMore = fetched.length > SESSION_BATCH_LIMIT;
    const endedMeetings = hasMore ? fetched.slice(0, SESSION_BATCH_LIMIT) : fetched;
    if (endedMeetings.length === 0) {
      reachedEnd = true;
      break;
    }
    for (const meeting of endedMeetings) {
      inspected += 1;
      const pass = await cleanupMeeting(db, env, meeting, r2Budget);
      if (pass === "progress") {
        // Leave the cursor before this meeting so the next pass resumes on it
        // rather than skipping past an unfinished meeting until wrap-around.
        await writeMaintenanceCursor(db, cursorJob, afterId);
        return "progress";
      }
      afterId = meeting.id;
      if (pass === "done") {
        madeProgress = true;
        handled += 1;
        if (handled >= SESSION_BATCH_LIMIT) {
          await writeMaintenanceCursor(db, cursorJob, afterId);
          return "progress";
        }
      } else {
        sawWaiting = true;
      }
    }
    if (!hasMore) {
      reachedEnd = true;
      break;
    }
  }
  await writeMaintenanceCursor(db, cursorJob, reachedEnd ? null : afterId);
  if (!reachedEnd && inspected >= maxInspect) {
    // Verified that at least one more meeting exists past `afterId`; continue
    // scanning immediately on the next pass rather than sleeping behind waiting ones.
    return "progress";
  }
  if (sawWaiting) return madeProgress ? "progress" : "waiting";

  const remainingMeeting = await db.query.meetings.findFirst({
    where: { spaceId: spaceId },
    columns: { id: true },
  });
  if (remainingMeeting) {
    // If we resumed from a cursor near the end of the table and hit EOF with
    // zero progress, every remaining meeting was already seen as waiting in
    // earlier passes of this cycle — sleep before starting a fresh scan.
    return startedWithCursor !== null && !madeProgress ? "waiting" : "progress";
  }

  await db.run(sql`
    delete from ${whiteboardFileReferences}
    where ${whiteboardFileReferences.spaceId} = ${spaceId}
  `);

  const assets = await db
    .select({ id: files.id, r2Key: files.r2Key })
    .from(files)
    .where(eq(files.spaceId, spaceId))
    .limit(METADATA_BATCH_LIMIT);
  if (assets.length > 0) {
    consumeR2CleanupOperation(r2Budget);
    await env.R2_BUCKET.delete(assets.map((asset) => asset.r2Key));
    await db.delete(files).where(
      inArray(
        files.id,
        assets.map((asset) => asset.id),
      ),
    );
    return "progress";
  }

  const boards = await db
    .select({ id: whiteboards.id })
    .from(whiteboards)
    .where(eq(whiteboards.spaceId, spaceId))
    .orderBy(asc(whiteboards.id))
    .limit(METADATA_BATCH_LIMIT);
  if (boards.length > 0) {
    for (const board of boards) {
      // Reserve enough capacity for the normal one-page case before starting
      // another board. Larger prefixes persist their own cursor and resume.
      if (r2Budget.remainingOperations < 4) break;
      const { remainingOperations } = await runSerially(env, {
        kind: "purgeSpaceWhiteboard",
        spaceId,
        whiteboardId: board.id,
        r2Operations: r2Budget.remainingOperations,
      });
      r2Budget.remainingOperations = remainingOperations;
    }
    return "progress";
  }

  const deleted = await db.delete(spaces).where(
    and(
      eq(spaces.id, spaceId),
      isNotNull(spaces.archivedAt),
      sql`not exists (
          select 1 from ${meetings}
          where ${meetings.spaceId} = ${spaceId}
        )`,
      sql`not exists (
          select 1 from ${meetingArtifacts}
          where ${meetingArtifacts.spaceId} = ${spaceId}
        )`,
      sql`not exists (
          select 1 from ${files}
          where ${files.spaceId} = ${spaceId}
        )`,
      sql`not exists (
          select 1 from ${whiteboards}
          where ${whiteboards.spaceId} = ${spaceId}
        )`,
    ),
  );
  // Something still references the Space (an artifact whose meeting is gone
  // waits on its own cleanup); look again later rather than spin.
  return getRunChanges(deleted) > 0 ? "done" : "waiting";
}

/**
 * Remove one of a deleted Space's boards: its room, its R2 namespace (less
 * what other Spaces' copies still reference) and its row. Runs in the board's
 * serial scope, so no copy of it is in progress; the R2 operation budget
 * comes in and goes back as a count.
 */
export async function purgeSpaceWhiteboard(
  db: Database,
  env: Env,
  { spaceId, whiteboardId, r2Operations }: { spaceId: string; whiteboardId: string; r2Operations: number },
): Promise<{ remainingOperations: number }> {
  const r2Budget = createR2CleanupBudget(r2Operations);
  const current = await db
    .select({ id: whiteboards.id })
    .from(whiteboards)
    .where(and(eq(whiteboards.id, whiteboardId), eq(whiteboards.spaceId, spaceId)))
    .get();
  if (!current) return { remainingOperations: r2Budget.remainingOperations };

  await assertNoForeignWhiteboardUsage(db, spaceId, [whiteboardId]);

  // Incoming references are stable here: duplication runs in this same
  // serial scope before it reads the source.
  try {
    await purgeSpaceWhiteboardR2Objects(db, env.R2_BUCKET, {
      spaceId,
      whiteboardId,
      budget: r2Budget,
      beforePrefixDelete: () => purgeWhiteboardRoom(env, whiteboardId),
    });
  } catch (error) {
    // Answered as a spent budget, not thrown: this runs behind Durable Object
    // RPC, where only an AppError keeps its identity, and the caller must see
    // progress rather than a failure to retry. The prefix saved its cursor;
    // the row stays until a later pass finishes it.
    if (error instanceof R2CleanupBudgetExhaustedError) return { remainingOperations: 0 };
    throw error;
  }
  await db
    .delete(whiteboards)
    .where(and(eq(whiteboards.id, whiteboardId), eq(whiteboards.spaceId, spaceId)));
  return { remainingOperations: r2Budget.remainingOperations };
}

type SpacePurge = Extract<Job, { kind: "purgeSpace" }>;

const WAIT_MIN_MS = 60_000;
const WAIT_MAX_MS = 60 * 60_000;
// Keep each Workflow run well below Cloudflare Workflows' 1,024-step limit.
// If a massive Space needs more passes, ending the run in an errored state
// lets `resumeStrandedSpacePurges` restart it cleanly from the next sweep.
const MAX_PASSES_PER_RUN = 400;

/**
 * Remove an archived Space and everything in it, a bounded pass per step.
 * A pass that removed something is followed at once; one that must wait (a
 * meeting draining, a capture pending) sleeps, backing off from a minute to
 * an hour. Sleeps do not count toward the Workflow's step limit.
 */
export async function purgeSpace(step: JobStep, db: Database, env: Env, job: SpacePurge): Promise<void> {
  let wait = WAIT_MIN_MS;
  for (let pass = 1; pass <= MAX_PASSES_PER_RUN; pass += 1) {
    const { result, completedAtMs } = await step.do(`pass ${pass}`, async () => ({
      result: await cleanupArchivedSpace(db, env, job.spaceId),
      completedAtMs: Date.now(),
    }));
    if (result === "done") return;
    if (result === "progress") {
      wait = WAIT_MIN_MS;
      continue;
    }
    await step.sleepUntil(`wait ${pass}`, completedAtMs + wait);
    wait = Math.min(wait * 2, WAIT_MAX_MS);
  }
  throw new Error(`Space purge ${job.spaceId} reached ${MAX_PASSES_PER_RUN} passes; awaiting stranded-purge resume`);
}

/** A purge normally starts with the deletion request; see resumeStrandedSpacePurges. */
const STRANDED_PURGE_GRACE_MS = 60 * 60_000;
const STRANDED_PURGE_BATCH_LIMIT = 25;

const STRANDED_PURGE_CURSOR_JOB = "resume-stranded-space-purges";

/**
 * Start again the purges that failed for good or never started: archived
 * Spaces past the grace period. Starting is idempotent (the job id names the
 * Space), so a purge still running is left alone — and still counts against
 * the batch, which is why each run continues where the last stopped: one that
 * always took the oldest would spend every run on purges still waiting for
 * their meetings to drain, and never reach a newer one that had failed.
 */
export async function resumeStrandedSpacePurges(
  db: Database,
  env: Pick<Env, "JOBS">,
  now = new Date(),
): Promise<number> {
  const stranded = await readRotatingBatch(db, STRANDED_PURGE_CURSOR_JOB, STRANDED_PURGE_BATCH_LIMIT, (afterId, limit) =>
    db
      .select({ id: spaces.id, archivedAt: spaces.archivedAt })
      .from(spaces)
      .where(and(
        isNotNull(spaces.archivedAt),
        lte(spaces.archivedAt, new Date(now.getTime() - STRANDED_PURGE_GRACE_MS)),
        afterId === null ? undefined : gt(spaces.id, afterId),
      ))
      .orderBy(asc(spaces.id))
      .limit(limit));
  await settleAllOrThrow(
    "Could not resume stranded space purges",
    stranded.map((space) => ({
      label: space.id,
      promise: startJob(env, {
        kind: "purgeSpace",
        spaceId: space.id,
        requestedAt: space.archivedAt!.getTime(),
      }, { restartFailed: true }),
    })),
  );
  return stranded.length;
}
