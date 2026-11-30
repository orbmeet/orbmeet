import { useEffect } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  endedMeetingQueryOptions,
} from "@/modules/transcripts/client/transcripts.queries";
import { queryKeys } from "@/lib/query-keys";
import type { getEndedMeeting } from "@/modules/transcripts/server/meeting-summary.functions";

export type EndedMeeting = NonNullable<
  Awaited<ReturnType<typeof getEndedMeeting>>["meeting"]
>;

/** How often a meeting whose Whiteboard capture is running is read again. */
const CAPTURE_POLL_MS = 5_000;

/** Bounded backoff while a meeting's summary job owes a Summary. */
const MAX_PENDING_POLLS = 20;

function nextPendingPollMs(updateCount: number): number | false {
  if (updateCount > MAX_PENDING_POLLS) return false;
  if (updateCount <= 2) return 3_000;
  if (updateCount <= 5) return 5_000;
  if (updateCount <= 10) return 10_000;
  return 20_000;
}

type EndedMeetingData = Awaited<ReturnType<typeof getEndedMeeting>>;

/**
 * How soon to read an ended Meeting again, or false to stop: while the server
 * still owes something the page shows — a Summary being written or replaced,
 * a Whiteboard capture running — at the soonest any of them asks.
 */
export function endedMeetingPollMs(
  data: Pick<EndedMeetingData, "summaryState" | "summary"> & { meeting?: Pick<EndedMeeting, "whiteboardCaptureState"> | null } | undefined,
  updateCount: number,
  now = Date.now(),
): number | false {
  const intervals: Array<number | false> = [
    data?.meeting?.whiteboardCaptureState === "capturing" ? CAPTURE_POLL_MS : false,
  ];
  if (data?.summaryState?.status === "pending") {
    intervals.push(nextPendingPollMs(updateCount));
  } else {
    // A Summary that just appeared can still be replaced by one covering
    // the last transcript segments; keep watching it for a minute.
    const createdAt = data?.summary?.createdAt;
    intervals.push(createdAt && now - new Date(createdAt).getTime() < 60_000 ? 5_000 : false);
  }
  const active = intervals.filter((interval): interval is number => interval !== false);
  return active.length > 0 ? Math.min(...active) : false;
}

/**
 * Loads an ended Meeting and watches for its server-written Summary, and any
 * Whiteboard capture, to arrive.
 */
export function useEndedMeeting({ meetingId }: { meetingId: string }) {
  const queryClient = useQueryClient();
  const meetingQuery = useQuery({
    ...endedMeetingQueryOptions(meetingId),
    refetchInterval: (query) => endedMeetingPollMs(query.state.data, query.state.dataUpdateCount),
  });

  const summaryReady = meetingQuery.data?.summaryState?.status === "ready";
  // Meeting lists show whether a summary exists.
  useEffect(() => {
    if (summaryReady) void queryClient.invalidateQueries({ queryKey: queryKeys.meetings.lists() });
  }, [queryClient, summaryReady]);

  const meeting = meetingQuery.data?.meeting ?? null;
  return {
    meetingError: meetingQuery.error,
    meeting,
    hasTranscript: Boolean(meeting?.hasTranscript),
    retryMeetingLoad: () =>
      queryClient.invalidateQueries({
        queryKey: queryKeys.meetings.summary(meetingId),
      }),
  };
}
