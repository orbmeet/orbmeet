import "@tanstack/react-start/server-only";

import type { Database } from "@orbmeet/db";
import { meetingLinks, meetings, meetingWhiteboards, spaces, users } from "@orbmeet/db/schema";
import { and, asc, eq, exists, gt, inArray, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import { readRotatingBatch } from "@/platform/database/maintenance-cursor";
import { boundedStatements } from "@/platform/database/db-batching";
import { withD1Retry } from "@/platform/database/db-utils";
import { logInfo } from "@/lib/logger";
import { settleAllOrThrow } from "@/lib/settle-all-or-throw";
import { closeUserBilling } from "@/modules/billing/server/account-closure.server";
import { revokeAccountAuthenticationExceptCurrent } from "@/modules/identity/server/account-deletion-auth.server";
import { findPersonalSpaceId } from "@/modules/spaces/server/personal";
import { callCoordinator } from "@/modules/meetings/server/runtime/client.server";
import { revokeFromOpenMeetings } from "@/modules/meetings/server/runtime/revoke.server";
import { cleanupAccountR2Objects, loadAccountStorageScope } from "@/modules/identity/server/account-deletion.server";
import { R2CleanupBudgetExhaustedError } from "@/modules/assets/server/r2-cleanup.server";
import { runSerially } from "@/app/serial/serial";
import { startJob, type Job, type JobStep } from "@/platform/jobs/jobs";

/**
 * A deletion job normally finishes within seconds of its gate closing. One
 * whose gate closed longer ago than this and whose account still exists has a
 * job that failed for good, or never started (the Workflow was unreachable),
 * and the daily sweep starts it again.
 */
const STRANDED_DELETION_GRACE_MS = 60 * 60_000;
const STRANDED_DELETION_BATCH_LIMIT = 10;
const STRANDED_DELETION_CURSOR_JOB = "resume-stranded-account-deletions";
/** Bounded wait for recently ended personal meetings to finish draining/capturing before deletion. */
const MEETING_DRAIN_WAIT_PASSES = 6;
const MEETING_DRAIN_WAIT_MIN_MS = 5_000;
const MEETING_DRAIN_WAIT_MAX_MS = 60_000;
/** Ancient undrained meetings older than this give-up window must not stall account deletion. */
const MEETING_DRAIN_GIVE_UP_MS = 7 * 24 * 60 * 60_000;
const MAX_STORAGE_RELEASE_PASSES_PER_CHUNK = 32;
const PERSONAL_WHITEBOARD_R2_OPS_PER_STEP = 40;


type AccountDeletion = Extract<Job, { kind: "deleteAccount" }>;

/**
 * Erase an account whose deletion gate (`users.deletion_started_at`) is
 * closed: billing cancel → auth revocation → meeting eviction → archival →
 * erasure, each a Workflow step retried on its own.
 *
 * Every step is idempotent, so a retry, a restart or a second start repeats
 * nothing harmful:
 * - deleting the Polar customer treats one already gone as done;
 * - revocation, eviction and archival UPDATE/DELETE by predicate;
 * - erasure deletes by id and tolerates a missing row.
 * The gate is never cleared — clearing it would reopen the ownership races it
 * closed — and the user row going away is what marks the deletion complete.
 */
export async function deleteAccount(
  step: JobStep,
  db: Database,
  env: Env,
  job: AccountDeletion,
): Promise<void> {
  const { userId, exceptSessionId } = job;
  const deletionStartedAt = new Date(job.deletionStartedAt);

  // This must precede every destructive local step. It deletes the Polar
  // customer keyed by this user's id, which ends every subscription at once
  // and anonymizes what Polar holds. Once the user row is gone, nothing
  // in-product can reach that customer any more.
  await step.do("cancel billing", () => closeUserBilling(db, env, userId));

  await step.do("revoke authentication", () =>
    revokeAccountAuthenticationExceptCurrent(db, userId, exceptSessionId));

  // Revoke every active meeting lineage before the user row cascades it away.
  await step.do("leave open meetings", () => revokeFromOpenMeetings(db, env, userId, "account_deleted"));

  const { personalSpaceId, meetingLinkIds } = await step.do("archive links", async () => {
    // Close the creation gate before enumerating occurrences. The occurrence
    // INSERT re-checks archivedAt in the same statement, so no join that raced
    // this update can create an untracked LiveKit room after the cleanup scan.
    // The personal space is the account's erasure boundary: its links,
    // meetings, whiteboards, and files are removed with the account. An
    // account that never created anything has none.
    const deletionStartedSeconds = Math.floor(deletionStartedAt.getTime() / 1000);
    const monotonicArchivedAt = sql`max(${meetingLinks.createdAt}, ${deletionStartedSeconds})`;
    const personalSpaceId = await findPersonalSpaceId(db, userId);
    if (personalSpaceId) {
      await withD1Retry(
        () =>
          db
            .update(meetingLinks)
            .set({ archivedAt: monotonicArchivedAt, updatedAt: monotonicArchivedAt })
            .where(and(eq(meetingLinks.spaceId, personalSpaceId), isNull(meetingLinks.archivedAt))),
        { idempotent: true },
      );
    }

    // A scheduled Space link is Space-owned rather than user-owned. Archive
    // schedules organized by this account before its user row cascades away,
    // otherwise the surviving one-time Space link would lose its time gate and
    // become an unscheduled startable room.
    const organizedSchedules = await db.query.meetingSchedules.findMany({
      where: { organizerUserId: userId },
      columns: { meetingLinkId: true },
    });
    const archivals = boundedStatements(organizedSchedules.map((item) => item.meetingLinkId), (ids) =>
      db
        .update(meetingLinks)
        .set({ archivedAt: monotonicArchivedAt, updatedAt: monotonicArchivedAt })
        .where(and(
          inArray(meetingLinks.id, ids),
          eq(meetingLinks.reusePolicy, "one_time"),
          isNull(meetingLinks.archivedAt),
        )));
    for (const archival of archivals) await withD1Retry(() => archival, { idempotent: true });

    // Links in the personal space are removed with their meeting data; links
    // in shared spaces are Space-owned and survive the account.
    const links = personalSpaceId
      ? await db.query.meetingLinks.findMany({ where: { spaceId: personalSpaceId }, columns: { id: true } })
      : [];
    return { personalSpaceId, meetingLinkIds: links.map((link) => link.id) };
  });

  if (meetingLinkIds.length > 0) {
    await step.do("end open meetings", async () => {
      // Defensive: the endpoint refuses while the account hosts an open
      // meeting, but one may have opened in the interim.
      const openMeetings: { id: string }[] = [];
      for (const lookup of boundedStatements(meetingLinkIds, (ids) =>
        db
          .select({ id: meetings.id })
          .from(meetings)
          .where(and(inArray(meetings.meetingLinkId, ids), eq(meetings.status, "open"))))) {
        openMeetings.push(...await lookup);
      }

      // Each coordinator ends its meeting and tears down its room. Propagate
      // failures so the workflow retries before hard-deleting `meetings` rows.
      await Promise.all(openMeetings.map((meeting) =>
        callCoordinator(env, {
          kind: "command",
          meetingId: meeting.id,
          command: { kind: "end", subject: { kind: "system" }, reason: "system" },
        }),
      ));
    });

    // Wait briefly for recently ended personal meetings to drain recordings and
    // settle whiteboard captures before hard-deleting their rows, with a single
    // bounded set-based query per link chunk (no per-meeting N+1 queries) and a
    // give-up cutoff so ancient undrained meetings never stall account deletion.
    let drainWaitMs = MEETING_DRAIN_WAIT_MIN_MS;
    for (let pass = 1; pass <= MEETING_DRAIN_WAIT_PASSES; pass += 1) {
      const { settled, completedAtMs } = await step.do(
        pass === 1 ? "wait for meetings to drain" : `wait for meetings to drain (${pass})`,
        async () => {
          const drainCutoff = new Date(Date.now() - MEETING_DRAIN_GIVE_UP_MS);
          const unsettled: string[] = [];
          for (const lookup of boundedStatements(meetingLinkIds, (ids) =>
            db
              .select({ id: meetings.id })
              .from(meetings)
              .where(and(
                inArray(meetings.meetingLinkId, ids),
                or(
                  eq(meetings.status, "open"),
                  and(
                    gt(meetings.endedAt, drainCutoff),
                    or(
                      isNull(meetings.drainedAt),
                      exists(
                        db
                          .select({ id: meetingWhiteboards.id })
                          .from(meetingWhiteboards)
                          .where(and(
                            eq(meetingWhiteboards.meetingId, meetings.id),
                            inArray(meetingWhiteboards.captureStatus, ["live", "capturing"]),
                          )),
                      ),
                    ),
                  ),
                ),
              ))
              .limit(10))) {
            const rows = await lookup;
            for (const row of rows) {
              unsettled.push(row.id);
              if (unsettled.length >= 10) break;
            }
            if (unsettled.length >= 10) break;
          }
          if (unsettled.length > 0) {
            await Promise.allSettled(
              unsettled.map((meetingId) =>
                callCoordinator(env, { kind: "wake", meetingId }),
              ),
            );
          }
          return { settled: unsettled.length === 0, completedAtMs: Date.now() };
        },
      );
      if (settled || pass === MEETING_DRAIN_WAIT_PASSES) break;
      await step.sleepUntil(`wait for meetings to drain sleep ${pass}`, completedAtMs + drainWaitMs);
      drainWaitMs = Math.min(drainWaitMs * 2, MEETING_DRAIN_WAIT_MAX_MS);
    }
  }

  // Read before anything is deleted, and handed to the late cleanup before
  // the release deletes the rows it is read from. A retried step keeps its
  // result, but a deletion restarted after failing starts over with no step
  // results at all, and would read the scope again from rows already gone:
  // the job started first (once per account, `startJob` being idempotent)
  // still holds the whole of it. The job waits out the upload grace before it
  // does anything, so starting it before the release changes nothing it does.
  const storageScope = await step.do("list stored files", () =>
    loadAccountStorageScope(db, { meetingLinkIds, personalSpaceId }));

  await step.do("schedule late file cleanup", () =>
    startJob(env, {
      kind: "accountCleanup",
      userId,
      personalSpaceId,
      ...storageScope,
      requestedAt: deletionStartedAt.getTime(),
    }));

  // Chunk personal meeting R2/DB cleanup across bounded workflow steps so large
  // accounts never blow Cloudflare Workers' 1,000-subrequest ceiling in a single
  // step. Delete ALL meetings before ANY whiteboards: `meeting_whiteboards`
  // cascades on `meeting_id` but `ON DELETE RESTRICT`s `whiteboard_id`.
  const ACCOUNT_CLEANUP_CHUNK = 25;
  const meetingChunks: Array<{ meetingIds: string[]; includePersonalSpaceAssets: boolean }> = [];
  for (let offset = 0; offset < storageScope.meetingIds.length; offset += ACCOUNT_CLEANUP_CHUNK) {
    meetingChunks.push({
      meetingIds: storageScope.meetingIds.slice(offset, offset + ACCOUNT_CLEANUP_CHUNK),
      includePersonalSpaceAssets: meetingChunks.length === 0,
    });
  }
  if (meetingChunks.length === 0) {
    meetingChunks.push({ meetingIds: [], includePersonalSpaceAssets: true });
  }

  for (let i = 0; i < meetingChunks.length; i += 1) {
    const chunk = meetingChunks[i];
    let chunkDone = false;
    for (let pass = 1; pass <= MAX_STORAGE_RELEASE_PASSES_PER_CHUNK; pass += 1) {
      const baseName = meetingChunks.length === 1
        ? "release stored files"
        : `release stored files (${i + 1}/${meetingChunks.length})`;
      const stepName = pass === 1 ? baseName : `${baseName} (pass ${pass})`;
      const status = await step.do(stepName, async (): Promise<"done" | "more"> => {
        try {
          await cleanupAccountR2Objects(db, env, userId, {
            meetingIds: chunk.meetingIds,
            whiteboardIds: [],
            personalSpaceId,
            includePersonalSpaceAssets: chunk.includePersonalSpaceAssets,
          });
          return "done";
        } catch (error) {
          if (error instanceof R2CleanupBudgetExhaustedError) return "more";
          throw error;
        }
      });
      if (status === "done") {
        chunkDone = true;
        break;
      }
    }
    if (!chunkDone) {
      throw new Error(`Account storage release chunk ${i + 1} exceeded ${MAX_STORAGE_RELEASE_PASSES_PER_CHUNK} passes`);
    }
  }

  // Purge personal whiteboards through each board's SerialScope
  // (`purgeSpaceWhiteboard`), matching Space deletion so concurrent
  // `duplicateWhiteboard` copies can never race prefix deletion.
  if (personalSpaceId && storageScope.whiteboardIds.length > 0) {
    const boardChunks: string[][] = [];
    for (let i = 0; i < storageScope.whiteboardIds.length; i += ACCOUNT_CLEANUP_CHUNK) {
      boardChunks.push(storageScope.whiteboardIds.slice(i, i + ACCOUNT_CLEANUP_CHUNK));
    }
    for (let c = 0; c < boardChunks.length; c += 1) {
      const boardChunk = boardChunks[c];
      let chunkDone = false;
      for (let pass = 1; pass <= MAX_STORAGE_RELEASE_PASSES_PER_CHUNK; pass += 1) {
        const baseName = boardChunks.length === 1
          ? "purge personal whiteboards"
          : `purge personal whiteboards (${c + 1}/${boardChunks.length})`;
        const stepName = pass === 1 ? baseName : `${baseName} (pass ${pass})`;
        const status = await step.do(stepName, async (): Promise<"done" | "more"> => {
          let remaining = PERSONAL_WHITEBOARD_R2_OPS_PER_STEP;
          let exhausted = false;
          for (const whiteboardId of boardChunk) {
            if (remaining < 4) {
              exhausted = true;
              break;
            }
            const result = await runSerially(env, {
              kind: "purgeSpaceWhiteboard",
              spaceId: personalSpaceId,
              whiteboardId,
              r2Operations: remaining,
            });
            remaining = result.remainingOperations;
            if (remaining === 0) {
              exhausted = true;
              break;
            }
          }
          return exhausted ? "more" : "done";
        });
        if (status === "done") {
          chunkDone = true;
          break;
        }
      }
      if (!chunkDone) {
        throw new Error(`Personal whiteboard purge chunk ${c + 1} exceeded ${MAX_STORAGE_RELEASE_PASSES_PER_CHUNK} passes`);
      }
    }
  }

  await step.do("erase", async () => {
    for (const deletion of boundedStatements(meetingLinkIds, (ids) =>
      db.delete(meetingLinks).where(inArray(meetingLinks.id, ids)))) {
      await withD1Retry(() => deletion, { idempotent: true });
    }

    // Delete the personal space last among content: remaining personal rows
    // (schedules, empty links, whiteboard shells) cascade with it, and the
    // ownerUserId restrict FK would otherwise block the user delete.
    if (personalSpaceId) {
      await withD1Retry(
        () =>
          db
            .delete(spaces)
            .where(and(eq(spaces.id, personalSpaceId), eq(spaces.kind, "personal"), eq(spaces.ownerUserId, userId))),
        { idempotent: true },
      );
    }

    // Space meeting host snapshots and user-authored shared data use set-null
    // FKs, so shared history remains intact.
    await withD1Retry(() => db.delete(users).where(eq(users.id, userId)), { idempotent: true });
  });

  logInfo("[auth] Account deletion completed", { userId });
}

/**
 * Start again the deletions whose job failed for good or never started: every
 * account still behind its gate past the grace period. Starting is idempotent
 * (the job id names the account), so a deletion still running is left alone.
 * Returns how many were started or restarted.
 */
export async function resumeStrandedAccountDeletions(
  db: Database,
  env: Pick<Env, "JOBS">,
  now = new Date(),
): Promise<number> {
  const graceCutoff = new Date(now.getTime() - STRANDED_DELETION_GRACE_MS);
  // Each run continues where the last stopped (see `readRotatingBatch`): a
  // deletion still running, or failing every time, stays in the set and must
  // not keep a newer stranded one from ever being restarted.
  const stranded = await readRotatingBatch(db, STRANDED_DELETION_CURSOR_JOB, STRANDED_DELETION_BATCH_LIMIT, (afterId, limit) =>
    db
      .select({ id: users.id, deletionStartedAt: users.deletionStartedAt })
      .from(users)
      .where(and(
        isNotNull(users.deletionStartedAt),
        lte(users.deletionStartedAt, graceCutoff),
        afterId === null ? undefined : gt(users.id, afterId),
      ))
      .orderBy(asc(users.id))
      .limit(limit));

  await settleAllOrThrow(
    "Could not resume stranded account deletions",
    stranded.map((account) => ({
      label: account.id,
      promise: startJob(env, {
        kind: "deleteAccount",
        userId: account.id,
        deletionStartedAt: account.deletionStartedAt!.getTime(),
        exceptSessionId: null,
      }, { restartFailed: true }).then(() => {
        logInfo("[auth] Restarted a stranded account deletion", { userId: account.id });
      }),
    })),
  );
  return stranded.length;
}
