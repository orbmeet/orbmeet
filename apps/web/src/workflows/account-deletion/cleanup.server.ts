import "@tanstack/react-start/server-only";
import type { Database } from "@orbmeet/db";
import {
  meetingAdmissions,
  meetingArtifacts,
  meetings,
  files,
  transcripts,
  whiteboardAssets,
  whiteboards,
} from "@orbmeet/db/schema";
import { and, eq, inArray, sql } from "drizzle-orm";
import { boundedStatements, chunkArray } from "@/platform/database/db-batching";
import {
  internalMeetingPrefix,
  internalWhiteboardPrefix,
  meetingPrefix,
  spacePrefix,
  whiteboardPrefix,
} from "@/platform/storage/r2-keys";
import { getRunChanges, withD1Retry } from "@/platform/database/db-utils";
import type { JobStep, JobStepConfig } from "@/platform/jobs/jobs";
import {
  assertNoForeignWhiteboardUsage,
  consumeR2CleanupOperation,
  createR2CleanupBudget,
  deleteMeetingR2Namespaces,
  deleteR2Prefix,
  purgeSpaceWhiteboardR2Objects,
  R2CleanupBudgetExhaustedError,
  type R2CleanupBudget,
} from "@/modules/assets/server/r2-cleanup.server";

const R2_DELETE_BATCH_SIZE = 1000;
const TRANSCRIPT_DELETE_BATCH_SIZE = 500;
const ADMISSION_DELETE_BATCH_SIZE = 90;

/** A prefix is paged in budgeted steps; one that runs out resumes from its cursor. */
const PREFIX_STEP: JobStepConfig = {
  retries: { limit: 20, delay: 60_000, backoff: "exponential" },
  timeout: 10 * 60_000,
};
export const ACCOUNT_UPLOAD_URL_GRACE_MS = 65 * 60_000;

interface AccountMeeting {
  id: string;
}

async function loadAccountMeetings(
  db: Database,
  meetingLinkIds: string[],
): Promise<AccountMeeting[]> {
  if (meetingLinkIds.length === 0) return [];

  const rows = new Map<string, AccountMeeting>();
  for (const lookup of boundedStatements(meetingLinkIds, (ids) =>
    db.select({ id: meetings.id }).from(meetings).where(inArray(meetings.meetingLinkId, ids)))) {
    for (const meeting of await lookup) rows.set(meeting.id, meeting);
  }
  return [...rows.values()];
}

async function deleteR2Keys(
  bucket: R2Bucket,
  keys: Iterable<string>,
  budget: R2CleanupBudget,
): Promise<void> {
  const uniqueKeys = [...new Set(keys)];
  for (const chunk of chunkArray(uniqueKeys, R2_DELETE_BATCH_SIZE)) {
    consumeR2CleanupOperation(budget);
    await bucket.delete(chunk);
  }
}

/** The meetings and personal boards an account's deletion removes. */
export interface AccountStorageScope {
  meetingIds: string[];
  whiteboardIds: string[];
}

/**
 * What an account's deletion removes from storage. Read once, before any of
 * it is deleted, and kept by the caller: the cleanup deletes the rows it is
 * read from, so a retry that read it again would find nothing, and leave the
 * boards' rooms and every late upload behind.
 */
export async function loadAccountStorageScope(
  db: Database,
  { meetingLinkIds, personalSpaceId }: { meetingLinkIds: string[]; personalSpaceId: string | null },
): Promise<AccountStorageScope> {
  const accountMeetings = await loadAccountMeetings(db, meetingLinkIds);
  const personalWhiteboards = personalSpaceId
    ? await db
        .select({ id: whiteboards.id })
        .from(whiteboards)
        .where(eq(whiteboards.spaceId, personalSpaceId))
    : [];
  return {
    meetingIds: accountMeetings.map((meeting) => meeting.id),
    whiteboardIds: personalWhiteboards.map((board) => board.id),
  };
}

/**
 * Delete all R2 data that account deletion intentionally removes while the
 * relational ownership metadata still exists, then the meetings and personal
 * boards of `scope`. Any failure aborts account deletion so a later attempt
 * can retry; it is given the same scope, and every part repeats safely.
 */
export async function cleanupAccountR2Objects(
  db: Database,
  env: Pick<Env, "R2_BUCKET">,
  userId: string,
  {
    meetingIds,
    whiteboardIds,
    personalSpaceId,
    includePersonalSpaceAssets = true,
  }: AccountStorageScope & { personalSpaceId: string | null; includePersonalSpaceAssets?: boolean },
): Promise<void> {
  const artifactKeys = new Set<string>();
  if (whiteboardIds.length > 0 && personalSpaceId) {
    await assertNoForeignWhiteboardUsage(db, personalSpaceId, whiteboardIds);
  }

  const uploadedFiles = personalSpaceId && includePersonalSpaceAssets
    ? await db
      .select({ r2Key: files.r2Key })
      .from(files)
      .where(and(
        eq(files.uploadedByUserId, userId),
        eq(files.spaceId, personalSpaceId),
      ))
    : [];
  for (const asset of uploadedFiles) {
    artifactKeys.add(asset.r2Key);
  }
  // Recordings not yet registered live under the meeting's own prefix, which
  // is deleted with it.
  for (const lookup of boundedStatements(meetingIds, (ids) =>
    db.select({ r2Key: meetingArtifacts.r2Key }).from(meetingArtifacts).where(inArray(meetingArtifacts.meetingId, ids)))) {
    for (const artifact of await lookup) artifactKeys.add(artifact.r2Key);
  }

  const pendingWhiteboardAssets = personalSpaceId && includePersonalSpaceAssets
    ? await db
      .select({ id: whiteboardAssets.id, r2Key: whiteboardAssets.r2Key })
      .from(whiteboardAssets)
      .where(and(
        eq(whiteboardAssets.uploadedByUserId, userId),
        eq(whiteboardAssets.spaceId, personalSpaceId),
        eq(whiteboardAssets.status, "pending"),
      ))
    : [];
  for (const asset of pendingWhiteboardAssets) artifactKeys.add(asset.r2Key);

  // Each prefix normally costs one list plus one batch delete. Size the shared
  // budget to the account being deleted so several meetings cannot exhaust the
  // fixed maintenance-job default before cleanup reaches their namespaces.
  const prefixCount =
    (meetingIds.length + whiteboardIds.length) * 2;
  const keyDeleteCount = Math.ceil(artifactKeys.size / R2_DELETE_BATCH_SIZE);
  const r2Budget = createR2CleanupBudget(
    Math.max(16, keyDeleteCount + prefixCount * 2),
  );
  await deleteR2Keys(env.R2_BUCKET, artifactKeys, r2Budget);
  for (const meetingId of meetingIds) {
    await deleteMeetingR2Namespaces(db, env.R2_BUCKET, meetingId, r2Budget);
  }
  if (personalSpaceId) {
    for (const whiteboardId of whiteboardIds) {
      await purgeSpaceWhiteboardR2Objects(db, env.R2_BUCKET, {
        spaceId: personalSpaceId,
        whiteboardId,
        budget: r2Budget,
      });
    }
  }
  for (const deletion of boundedStatements(pendingWhiteboardAssets.map((asset) => asset.id), (ids) =>
    db.delete(whiteboardAssets).where(and(
      inArray(whiteboardAssets.id, ids),
      eq(whiteboardAssets.status, "pending"),
    )))) {
    await withD1Retry(() => deletion, { idempotent: true });
  }

  for (const deletion of boundedStatements(meetingIds, (ids) =>
    db.delete(meetingArtifacts).where(inArray(meetingArtifacts.meetingId, ids)))) {
    await withD1Retry(() => deletion, { idempotent: true });
  }
  // Chunk-delete transcripts and admissions before deleting meetings so large
  // meeting histories never trigger an unbatched ON DELETE CASCADE or SET NULL
  // storm in D1.
  for (const meetingId of meetingIds) {
    while (true) {
      const deletedTranscripts = await withD1Retry(
        () =>
          db.run(sql`
            delete from ${transcripts}
            where ${transcripts.id} in (
              select ${transcripts.id}
              from ${transcripts}
              where ${transcripts.meetingId} = ${meetingId}
              limit ${TRANSCRIPT_DELETE_BATCH_SIZE}
            )
          `),
        { idempotent: true },
      );
      if (getRunChanges(deletedTranscripts) < TRANSCRIPT_DELETE_BATCH_SIZE) break;
    }
    while (true) {
      const deletedAdmissions = await withD1Retry(
        () =>
          db.run(sql`
            delete from ${meetingAdmissions}
            where ${meetingAdmissions.id} in (
              select ${meetingAdmissions.id}
              from ${meetingAdmissions}
              where ${meetingAdmissions.meetingId} = ${meetingId}
              limit ${ADMISSION_DELETE_BATCH_SIZE}
            )
          `),
        { idempotent: true },
      );
      if (getRunChanges(deletedAdmissions) < ADMISSION_DELETE_BATCH_SIZE) break;
    }
  }
  // Meeting links are origin lineage, not history owners. Remove the Meetings
  // explicitly after their objects are gone; the caller may delete the now-
  // unreferenced personal Links afterward without relying on an FK cascade.
  // The Meetings go before the boards: a Meeting's uses of a board
  // (meeting_whiteboards) cascade with the Meeting but RESTRICT the board's
  // own deletion, so a board shown in a personal Meeting can only be deleted
  // once that Meeting is.
  for (const deletion of boundedStatements(meetingIds, (ids) => db.delete(meetings).where(inArray(meetings.id, ids)))) {
    await withD1Retry(() => deletion, { idempotent: true });
  }
  if (personalSpaceId) {
    for (const deletion of boundedStatements(whiteboardIds, (ids) =>
      db.delete(whiteboards).where(and(inArray(whiteboards.id, ids), eq(whiteboards.spaceId, personalSpaceId))))) {
      await withD1Retry(() => deletion, { idempotent: true });
    }
  }
}

/**
 * The most prefix batches the cleanup creates, however large the account: far
 * below a Workflow's step limit (10,000 by default), whatever the plan allows.
 */
const MAX_PREFIX_STEPS = 1_000;
/**
 * Prefixes per step for an ordinary account. Kept small alongside a shared
 * per-step R2 budget so one step never nears Workers' 1,000-subrequest limit
 * even when every prefix spans multiple pages.
 */
const MIN_PREFIXES_PER_STEP = 15;
const ACCOUNT_CLEANUP_R2_OPS_PER_STEP = 40;
const MAX_PASSES_PER_PREFIX_BATCH = 64;

/**
 * Delete what a deleted account's upload URLs could still write, once they
 * have all expired: its personal Space's, meetings' and whiteboards' R2
 * prefixes. Prefixes are deleted in batches, one step per budgeted pass. A
 * pass that exhausts its shared R2 budget yields cleanly to a follow-up step
 * instead of burning failure retries: a finished prefix lists empty at once,
 * and an unfinished one resumes from its saved cursor.
 */
export async function runAccountCleanup(
  step: JobStep,
  db: Database,
  env: Pick<Env, "R2_BUCKET">,
  input: {
    personalSpaceId: string | null;
    meetingIds: string[];
    whiteboardIds: string[];
    requestedAt: number;
  },
  /** Delete a board's room database on the whiteboard node (the board itself). */
  purgeWhiteboardRoom: (whiteboardId: string) => Promise<void>,
): Promise<void> {
  await step.sleepUntil("let upload URLs expire", input.requestedAt + ACCOUNT_UPLOAD_URL_GRACE_MS);

  for (const [index, batch] of chunkArray([...new Set(input.whiteboardIds)], 50).entries()) {
    await step.do(`whiteboard rooms, batch ${index + 1}`, PREFIX_STEP, async () => {
      for (const whiteboardId of batch) await purgeWhiteboardRoom(whiteboardId);
      return null;
    });
  }

  const prefixes: Array<{ key: string; whiteboardId?: string }> = [];
  if (input.personalSpaceId) prefixes.push({ key: spacePrefix(input.personalSpaceId) });
  for (const meetingId of new Set(input.meetingIds)) {
    prefixes.push({ key: meetingPrefix(meetingId) }, { key: internalMeetingPrefix(meetingId) });
  }
  for (const whiteboardId of new Set(input.whiteboardIds)) {
    // Assets another Space's copy still references stay.
    prefixes.push({ key: internalWhiteboardPrefix(whiteboardId) }, { key: whiteboardPrefix(whiteboardId), whiteboardId });
  }

  const perStep = Math.max(MIN_PREFIXES_PER_STEP, Math.ceil(prefixes.length / MAX_PREFIX_STEPS));
  for (const [index, batch] of chunkArray(prefixes, perStep).entries()) {
    let batchDone = false;
    for (let pass = 1; pass <= MAX_PASSES_PER_PREFIX_BATCH; pass += 1) {
      const stepName = pass === 1
        ? `R2 prefixes, batch ${index + 1}`
        : `R2 prefixes, batch ${index + 1} (pass ${pass})`;
      const status = await step.do(stepName, PREFIX_STEP, async (): Promise<"done" | "more"> => {
        const budget = createR2CleanupBudget(ACCOUNT_CLEANUP_R2_OPS_PER_STEP);
        try {
          for (const prefix of batch) {
            await deleteR2Prefix(
              db,
              env.R2_BUCKET,
              prefix.key,
              budget,
              prefix.whiteboardId
                ? { kind: "whiteboard_references", sourceWhiteboardId: prefix.whiteboardId }
                : undefined,
            );
          }
          return "done";
        } catch (error) {
          if (error instanceof R2CleanupBudgetExhaustedError) return "more";
          throw error;
        }
      });
      if (status === "done") {
        batchDone = true;
        break;
      }
    }
    if (!batchDone) {
      throw new Error(`Account cleanup prefix batch ${index + 1} exceeded ${MAX_PASSES_PER_PREFIX_BATCH} passes`);
    }
  }
}

