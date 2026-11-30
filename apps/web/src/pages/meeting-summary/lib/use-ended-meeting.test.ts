import { describe, expect, it } from "vitest";
import { endedMeetingPollMs } from "./use-ended-meeting";

type PollInput = Parameters<typeof endedMeetingPollMs>[0];
const settled = { summaryState: { status: "ready" }, summary: null } as unknown as NonNullable<PollInput>;

describe("endedMeetingPollMs", () => {
  it("keeps reading a meeting while its Whiteboard capture runs, and stops once it is done", () => {
    expect(endedMeetingPollMs({ ...settled, meeting: { whiteboardCaptureState: "capturing" } }, 50)).toBe(5_000);
    expect(endedMeetingPollMs({ ...settled, meeting: { whiteboardCaptureState: "captured" } }, 51)).toBe(false);
  });

  it("polls at the sooner of a pending Summary and a running capture", () => {
    const pending = { summaryState: { status: "pending" }, summary: null, meeting: { whiteboardCaptureState: "capturing" } } as never;
    expect(endedMeetingPollMs(pending, 0)).toBe(3_000);
    expect(endedMeetingPollMs(pending, 12)).toBe(5_000);
  });
});
