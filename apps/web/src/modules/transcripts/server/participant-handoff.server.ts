/**
 * Server implementations behind the RPC declarations in this directory.
 * Split from the sibling RPC file so the declaration file carries no
 * DB/Drizzle imports and stays safe to include in client route graphs.
 */

import type { Database } from "@orbmeet/db";
import { meetingSummaries, meetingWhiteboardPages, meetingWhiteboards, whiteboardRevisions, whiteboards } from "@orbmeet/db/schema";
import { filterCapturedHandoutPageIds } from "@/modules/whiteboards/server/handout-pages";
import { Errors } from "@/lib/app-errors";
import { filterBoardDocumentPages } from "@orbmeet/whiteboard-core/snapshot";
import { and, asc, desc, eq } from "drizzle-orm";
import { canAccessMeetingHistory, guestCanAccessMeetingHistory } from "@/modules/meetings/server/access/resource-access";
import { summaryMatchesTranscriptSnapshot } from "./transcript-chunks";
import type { RequestFnContext } from "@/app/bootstrap/middleware";
import { getGuestCookieSecret } from "@/modules/meetings/server/access/guest-cookie.server";
import { enforceRateLimit } from "@/platform/http/rate-limit.server";
import { isSummaryGenerationConfigured } from "@/modules/meetings/server/history/summary-generation-policy";
import { readStoredSnapshot } from "@/modules/whiteboards/server/sync-commands.server";
import type { WhiteboardSnapshotExport } from "@/modules/whiteboards/server/export.server";
import type { ParticipantHandoffInput } from "./participant-handoff.functions";
import type { ParticipantHandoffWhiteboardInput } from "./participant-handoff.functions";
import { NO_SPEECH_GRACE_MS, summaryStateOf, type SummarySkipReason, type SummaryState } from "./summary-state";

async function listParticipantHandoffWhiteboards(db: Database, meetingId: string) {
  const rows = await db
    .select({
      whiteboardId: meetingWhiteboards.whiteboardId,
      title: meetingWhiteboards.titleAtEnd,
      revisionId: meetingWhiteboards.capturedRevisionId,
      capturedAt: meetingWhiteboards.capturedAt,
    })
    .from(meetingWhiteboards)
    .where(
      and(
        eq(meetingWhiteboards.meetingId, meetingId),
        eq(meetingWhiteboards.captureStatus, "captured"),
      ),
    )
    .orderBy(asc(meetingWhiteboards.attachedAt));
  return rows.flatMap((row) =>
    row.revisionId
      ? [
          {
            ...row,
            title: row.title ?? "Whiteboard",
            revisionId: row.revisionId,
            capturedAt: row.capturedAt?.toISOString() ?? null,
          },
        ]
      : [],
  );
}

function projectParticipantHandoffSummary(summary: {
  id: string;
  summary: string;
  durationSeconds: number | null;
  participantCount: number | null;
  transcribedParticipantCount: number | null;
  createdAt: Date;
}) {
  return {
    id: summary.id,
    summary: summary.summary,
    durationSeconds: summary.durationSeconds,
    participantCount: summary.participantCount,
    transcribedParticipantCount: summary.transcribedParticipantCount,
    createdAt: summary.createdAt,
  };
}

export async function assertParticipantHandoffAccess(
  db: Database,
  user: { id: string } | null,
  meetingId: string,
  admissionId: string,
): Promise<void> {
  if (user && (await canAccessMeetingHistory(db, meetingId, user.id))) return;

  // Signing in does not end a guest's claim: someone who joined as a guest and
  // then signed in on the same browser still holds the admission's cookie.
  const guestSecret = getGuestCookieSecret(admissionId);
  if (!guestSecret) throw user ? Errors.FORBIDDEN() : Errors.UNAUTHORIZED();

  if (!(await guestCanAccessMeetingHistory(db, meetingId, admissionId, guestSecret))) throw Errors.FORBIDDEN();
}

/** Why a guest gets no Summary, so the page can say so instead of "try again". */
export type HandoffUnavailableReason = "no_speech" | SummarySkipReason | "failed";

function unavailableReason(state: SummaryState, nobodySpoke: boolean): HandoffUnavailableReason {
  if (nobodySpoke) return "no_speech";
  return state.status === "skipped" ? state.reason : "failed";
}

export async function getParticipantHandoffSummaryImpl({
  data,
  context: { env, db, user, clientNetwork },
}: {
  data: ParticipantHandoffInput;
  context: RequestFnContext;
}) {
  await enforceRateLimit(env, `summary:get:${clientNetwork}`);

  const meeting = await db.query.meetings.findFirst({
    where: { id: data.meetingId },
    columns: {
      id: true,
      status: true,
      summaryStatus: true,
      summarySkipReason: true,
      endedAt: true,
      transcriptSegmentCount: true,
      transcriptLastIngestedAt: true,
    },
  });
  if (!meeting) throw Errors.NOT_FOUND("Meeting");

  await assertParticipantHandoffAccess(db, user, meeting.id, data.admissionId);

  if (meeting.status !== "ended") {
    const whiteboards = await listParticipantHandoffWhiteboards(db, meeting.id);
    return { status: "active" as const, summary: null, whiteboards };
  }

  const [whiteboards, row] = await Promise.all([
    listParticipantHandoffWhiteboards(db, meeting.id),
    db
      .select({
        id: meetingSummaries.id,
        summary: meetingSummaries.summary,
        durationSeconds: meetingSummaries.durationSeconds,
        participantCount: meetingSummaries.participantCount,
        transcribedParticipantCount: meetingSummaries.transcribedParticipantCount,
        transcriptSegmentCount: meetingSummaries.transcriptSegmentCount,
        transcriptLastUpdatedAt: meetingSummaries.transcriptLastUpdatedAt,
        createdAt: meetingSummaries.createdAt,
      })
      .from(meetingSummaries)
      .where(eq(meetingSummaries.meetingId, meeting.id))
      .orderBy(desc(meetingSummaries.createdAt))
      .get(),
  ]);

  // A summary written for an earlier transcript is not this meeting's
  // summary, so a stale row reads exactly as no row: whether one is still
  // coming depends only on the meeting's Summary status.
  const transcript = {
    segmentCount: meeting.transcriptSegmentCount,
    lastUpdatedAt: meeting.transcriptLastIngestedAt,
  };
  const current = row && summaryMatchesTranscriptSnapshot(row, transcript)
    ? row
    : null;
  if (!current) {
    const state = summaryStateOf({
      hasCurrentSummary: false,
      summaryStatus: meeting.summaryStatus,
      summarySkipReason: meeting.summarySkipReason,
      configured: isSummaryGenerationConfigured(env),
    });
    // With no transcript there is nothing for the job to write, however long
    // it takes to settle. The grace is for final lines still being ingested.
    const nobodySpoke = transcript.segmentCount === 0
      && (state.status !== "pending"
        || Date.now() - (meeting.endedAt?.getTime() ?? 0) >= NO_SPEECH_GRACE_MS);
    if (state.status === "pending" && !nobodySpoke) {
      return { status: "pending" as const, summary: null, whiteboards };
    }
    return {
      status: "unavailable" as const,
      reason: unavailableReason(state, nobodySpoke),
      summary: null,
      whiteboards,
    };
  }

  return {
    status: "ready" as const,
    summary: projectParticipantHandoffSummary(current),
    whiteboards,
  };
}

export async function getParticipantHandoffWhiteboardImpl({
  data,
  context: { env, db, user, clientNetwork },
}: {
  data: ParticipantHandoffWhiteboardInput;
  context: RequestFnContext;
}) {
  await enforceRateLimit(env, `whiteboard:get:${clientNetwork}`);
  await assertParticipantHandoffAccess(db, user, data.meetingId, data.admissionId);
  const [captured] = await db
    .select({
      meetingWhiteboardId: meetingWhiteboards.id,
      revisionId: whiteboardRevisions.id,
      r2Key: whiteboardRevisions.snapshotR2Key,
    })
    .from(meetingWhiteboards)
    .innerJoin(
      whiteboardRevisions,
      eq(whiteboardRevisions.id, meetingWhiteboards.capturedRevisionId),
    )
    .innerJoin(whiteboards, eq(whiteboards.id, meetingWhiteboards.whiteboardId))
    .where(
      and(
        eq(meetingWhiteboards.meetingId, data.meetingId),
        eq(meetingWhiteboards.whiteboardId, data.whiteboardId),
      ),
    )
    .limit(1);
  if (!captured) throw Errors.NOT_FOUND("Meeting Whiteboard version");
  const [snapshot, pages] = await Promise.all([
    readStoredSnapshot<WhiteboardSnapshotExport>(env, captured.r2Key),
    db
      .select({ pageId: meetingWhiteboardPages.pageId })
      .from(meetingWhiteboardPages)
      .where(eq(meetingWhiteboardPages.meetingWhiteboardId, captured.meetingWhiteboardId))
      .orderBy(
        asc(meetingWhiteboardPages.handoutOrder),
        asc(meetingWhiteboardPages.firstPresentedAt),
        asc(meetingWhiteboardPages.firstEditedAt),
        asc(meetingWhiteboardPages.pageId),
      ),
  ]);
  if (!snapshot) throw Errors.NOT_FOUND("Meeting Whiteboard version");
  const pageIds = filterCapturedHandoutPageIds(
    snapshot,
    pages.map((page) => page.pageId),
  );
  const filteredSnapshot = pageIds.length > 0 ? filterBoardDocumentPages(snapshot, pageIds) : snapshot;
  return {
    revisionId: captured.revisionId,
    pageIds,
    snapshot: filteredSnapshot,
  };
}

