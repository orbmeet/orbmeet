import type { MEETING_SUMMARY_SKIP_REASONS, MEETING_SUMMARY_STATUSES } from "@orbmeet/domain-model";

export type SummarySkipReason = (typeof MEETING_SUMMARY_SKIP_REASONS)[number];

/**
 * Where an ended Meeting's Summary stands for its current transcript. The
 * meeting's summary job is the only writer; both summary pages read this.
 */
export type SummaryState =
  | { status: "ready" }
  | { status: "pending" }
  | { status: "failed" }
  | { status: "skipped"; reason: SummarySkipReason };

/**
 * Grace window after a meeting ends for final transcript lines to arrive before
 * treating a zero-segment meeting as having no speech to summarize.
 */
export const NO_SPEECH_GRACE_MS = 60_000;

export function summaryStateOf(input: {
  /** A Summary written for the transcript as it stands now. */
  hasCurrentSummary: boolean;
  summaryStatus: (typeof MEETING_SUMMARY_STATUSES)[number] | null;
  summarySkipReason: SummarySkipReason | null;
  /** Whether summaries are configured at all. */
  configured: boolean;
  /** Optional silence check: avoids polling forever when a meeting ended with no speech. */
  hasTranscript?: boolean;
  endedAt?: Date | null;
  now?: number;
}): SummaryState {
  if (input.hasCurrentSummary) return { status: "ready" };
  switch (input.summaryStatus) {
    case "pending": {
      if (
        input.hasTranscript === false &&
        input.endedAt != null &&
        (input.now ?? Date.now()) - input.endedAt.getTime() >= NO_SPEECH_GRACE_MS
      ) {
        return { status: "skipped", reason: "no_transcript" };
      }
      return { status: "pending" };
    }
    case "failed":
      return { status: "failed" };
    case "settled":
      return { status: "skipped", reason: input.summarySkipReason ?? "no_transcript" };
    case null:
      // No Summary was owed when the meeting ended.
      return { status: "skipped", reason: input.configured ? "no_transcript" : "ai_not_configured" };
  }
}
