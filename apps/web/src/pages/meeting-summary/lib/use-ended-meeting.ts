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

/** Bounded backoff while a meeting's summary job owes a Summary. */
const MAX_PENDING_POLLS = 20;

function nextPendingPollMs(updateCount: number): number | false {
  if (updateCount > MAX_PENDING_POLLS) return false;
  if (updateCount <= 2) return 3_000;
  if (updateCount <= 5) return 5_000;
  if (updateCount <= 10) return 10_000;
  return 20_000;
}

/**
 * Loads an ended Meeting and watches for its server-written Summary to arrive.
 */
export function useEndedMeeting({ meetingId }: { meetingId: string }) {
  const queryClient = useQueryClient();
  const meetingQuery = useQuery({
    ...endedMeetingQueryOptions(meetingId),
    refetchInterval: (query) => {
      const data = query.state.data;
      if (data?.summaryState?.status === "pending") {
        return nextPendingPollMs(query.state.dataUpdateCount);
      }
      // A Summary that just appeared can still be replaced by one covering
      // the last transcript segments; keep watching it for a minute.
      const createdAt = data?.summary?.createdAt;
      return createdAt && Date.now() - new Date(createdAt).getTime() < 60_000 ? 5_000 : false;
    },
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
