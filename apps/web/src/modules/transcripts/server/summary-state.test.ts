import { describe, expect, it } from "vitest";
import { NO_SPEECH_GRACE_MS, summaryStateOf } from "./summary-state";

const base = { hasCurrentSummary: false, summarySkipReason: null, configured: true } as const;

describe("summaryStateOf", () => {
  it("is ready whenever a Summary of the transcript as it stands exists", () => {
    expect(summaryStateOf({ ...base, hasCurrentSummary: true, summaryStatus: "pending" }))
      .toEqual({ status: "ready" });
  });

  it("follows the summary job while it owes or gave up on a Summary", () => {
    expect(summaryStateOf({ ...base, summaryStatus: "pending" })).toEqual({ status: "pending" });
    expect(summaryStateOf({ ...base, summaryStatus: "failed" })).toEqual({ status: "failed" });
  });

  it("short-circuits pending to skipped once the no-speech grace period passes without a transcript", () => {
    const endedAt = new Date(1_000_000);
    expect(
      summaryStateOf({
        ...base,
        summaryStatus: "pending",
        hasTranscript: false,
        endedAt,
        now: endedAt.getTime() + NO_SPEECH_GRACE_MS - 1,
      }),
    ).toEqual({ status: "pending" });

    expect(
      summaryStateOf({
        ...base,
        summaryStatus: "pending",
        hasTranscript: false,
        endedAt,
        now: endedAt.getTime() + NO_SPEECH_GRACE_MS,
      }),
    ).toEqual({ status: "skipped", reason: "no_transcript" });
  });

  it("reports why a settled Summary has no text", () => {
    expect(summaryStateOf({ ...base, summaryStatus: "settled", summarySkipReason: "transcript_too_large" }))
      .toEqual({ status: "skipped", reason: "transcript_too_large" });
  });

  it("explains a meeting that was never owed a Summary", () => {
    expect(summaryStateOf({ ...base, summaryStatus: null }))
      .toEqual({ status: "skipped", reason: "no_transcript" });
    expect(summaryStateOf({ ...base, summaryStatus: null, configured: false }))
      .toEqual({ status: "skipped", reason: "ai_not_configured" });
  });
});
