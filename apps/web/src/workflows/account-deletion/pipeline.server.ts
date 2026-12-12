import "@tanstack/react-start/server-only";

import type { Database } from "@orbmeet/db";
import { meetingLinks, meetings, spaces, users } from "@orbmeet/db/schema";
import { and, asc, eq, gt, inArray, isNotNull, isNull, lte, sql } from "drizzle-orm";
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

  // Chunk personal meeting & whiteboard R2/DB cleanup across bounded workflow
  // steps so large accounts never blow Cloudflare Workers' 1,000-subrequest
  // ceiling in a single step and strand behind `deletionStartedAt`.
  // Delete ALL meetings before ANY whiteboards: `meeting_whiteboards` cascades
  // on `meeting_id` but `ON DELETE RESTRICT`s `whiteboard_id`, so deleting a
  // board while a later chunk's meeting still references it would deadlock.
  const ACCOUNT_CLEANUP_CHUNK = 25;
  const cleanupSteps: Array<{
    meetingIds: string[];
    whiteboardIds: string[];
    includePersonalSpaceAssets: boolean;
  }> = [];
  for (let offset = 0; offset < storageScope.meetingIds.length; offset += ACCOUNT_CLEANUP_CHUNK) {
    cleanupSteps.push({
      meetingIds: storageScope.meetingIds.slice(offset, offset + ACCOUNT_CLEANUP_CHUNK),
      whiteboardIds: [],
      includePersonalSpaceAssets: cleanupSteps.length === 0,
    });
  }
  for (let offset = 0; offset < storageScope.whiteboardIds.length; offset += ACCOUNT_CLEANUP_CHUNK) {
    cleanupSteps.push({
      meetingIds: [],
      whiteboardIds: storageScope.whiteboardIds.slice(offset, offset + ACCOUNT_CLEANUP_CHUNK),
      includePersonalSpaceAssets: cleanupSteps.length === 0,
    });
  }
  if (cleanupSteps.length === 0) {
    cleanupSteps.push({ meetingIds: [], whiteboardIds: [], includePersonalSpaceAssets: true });
  }

  for (let i = 0; i < cleanupSteps.length; i += 1) {
    const chunk = cleanupSteps[i];
    const stepName = cleanupSteps.length === 1
      ? "release stored files"
      : `release stored files (${i + 1}/${cleanupSteps.length})`;
    await step.do(stepName, () =>
      cleanupAccountR2Objects(db, env, userId, {
        meetingIds: chunk.meetingIds,
        whiteboardIds: chunk.whiteboardIds,
        personalSpaceId,
        includePersonalSpaceAssets: chunk.includePersonalSpaceAssets,
      }));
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
