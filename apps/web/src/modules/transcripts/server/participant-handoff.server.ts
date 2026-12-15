/**
 * Server implementations behind the RPC declarations in this directory.
 * Split from the sibling RPC file so the declaration file carries no
 * DB/Drizzle imports and stays safe to include in client route graphs.
 */

import type { Database } from "@orbmeet/db";
import { meetingSummaries, meetingWhiteboards } from "@orbmeet/db/schema";
import { Errors } from "@/lib/app-errors";
import { asc, desc, eq } from "drizzle-orm";
import { canAccessMeetingHistory, guestCanAccessMeetingHistory } from "@/modules/meetings/server/access/resource-access";
import { findCapturedWhiteboardRevisions, findMeetingHandoutPages, loadAuthorizedCapturedDocument } from "@/modules/whiteboards/server/handouts.server";
import { summaryMatchesTranscriptSnapshot } from "./transcript-chunks";
import type { RequestFnContext } from "@/app/bootstrap/middleware";
import { getGuestCookieSecret } from "@/modules/meetings/server/access/guest-cookie.server";
import { enforceRateLimit } from "@/platform/http/rate-limit.server";
import { isSummaryGenerationConfigured } from "@/modules/meetings/server/history/summary-generation-policy";
import type { ParticipantHandoffInput } from "./participant-handoff.functions";
import type { ParticipantHandoffWhiteboardInput } from "./participant-handoff.functions";
import { NO_SPEECH_GRACE_MS, summaryStateOf, type SummarySkipReason, type SummaryState } from "./summary-state";

async function listParticipantHandoffWhiteboards(db: Database, meetingId: string) {
  const rows = await db
    .select({
      whiteboardId: meetingWhiteboards.whiteboardId,
      title: meetingWhiteboards.titleAtEnd,
      captureStatus: meetingWhiteboards.captureStatus,
      revisionId: meetingWhiteboards.capturedRevisionId,
      capturedAt: meetingWhiteboards.capturedAt,
    })
    .from(meetingWhiteboards)
    .where(eq(meetingWhiteboards.meetingId, meetingId))
    .orderBy(asc(meetingWhiteboards.attachedAt));
  const whiteboardsCapturing = rows.some(
    (row) => row.captureStatus === "live" || row.captureStatus === "capturing",
  );
  const whiteboards = rows.flatMap((row) =>
    row.captureStatus === "captured" && row.revisionId
      ? [
          {
            whiteboardId: row.whiteboardId,
            title: row.title ?? "Whiteboard",
            revisionId: row.revisionId,
            capturedAt: row.capturedAt?.toISOString() ?? null,
          },
        ]
      : [],
  );
  return { whiteboards, whiteboardsCapturing };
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
  await assertParticipantHandoffAccess(db, user, data.meetingId, data.admissionId);
  await enforceRateLimit(env, `summary:get:${user?.id ?? data.admissionId ?? clientNetwork}`);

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

  if (meeting.status !== "ended") {
    const { whiteboards, whiteboardsCapturing } = await listParticipantHandoffWhiteboards(db, meeting.id);
    return { status: "active" as const, summary: null, whiteboards, whiteboardsCapturing };
  }

  const [{ whiteboards, whiteboardsCapturing }, row] = await Promise.all([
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
      return { status: "pending" as const, summary: null, whiteboards, whiteboardsCapturing };
    }
    return {
      status: "unavailable" as const,
      reason: unavailableReason(state, nobodySpoke),
      summary: null,
      whiteboards,
      whiteboardsCapturing,
    };
  }

  return {
    status: "ready" as const,
    summary: projectParticipantHandoffSummary(current),
    whiteboards,
    whiteboardsCapturing,
  };
}

export async function getParticipantHandoffWhiteboardImpl({
  data,
  context: { env, db, user, clientNetwork },
}: {
  data: ParticipantHandoffWhiteboardInput;
  context: RequestFnContext;
}) {
  await assertParticipantHandoffAccess(db, user, data.meetingId, data.admissionId);
  await enforceRateLimit(env, `whiteboard:get:${user?.id ?? data.admissionId ?? clientNetwork}`);
  const [captured] = await findCapturedWhiteboardRevisions(db, data.meetingId, data.whiteboardId);
  if (!captured) throw Errors.NOT_FOUND("Meeting Whiteboard version");
  const handoutPages = await findMeetingHandoutPages(db, [captured.meetingWhiteboardId]);
  const selected = await loadAuthorizedCapturedDocument(env, {
    r2Key: captured.r2Key,
    recordedPageIds: handoutPages.get(captured.meetingWhiteboardId) ?? [],
    assetManifest: captured.assetManifest,
  });
  if (!selected.document) throw Errors.NOT_FOUND("Meeting Whiteboard version");
  return {
    revisionId: captured.revisionId,
    pageIds: selected.pageIds,
    snapshot: selected.document,
  };
}

