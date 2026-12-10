import { describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { meetingWhiteboardPages } from "@orbmeet/db/schema";
import { seedMeeting } from "@/test/documents-test-support";
import { seedMeetingWhiteboard } from "@/test/fixtures";
import { recordMeetingWhiteboardPage } from "./meeting-actions.server";

describe("recordMeetingWhiteboardPage (D1)", () => {
  it("records presented and edited timestamps in D1 without clobbering earlier markers", async () => {
    const { db, now } = await seedMeeting("open");
    const seeded = await seedMeetingWhiteboard(db, {
      meetingId: "meeting_1",
      spaceId: "user_host_space",
      focused: true,
      now,
    });

    await recordMeetingWhiteboardPage(db, seeded.meetingWhiteboardId, "shape:page-1", "presented");
    const [afterPresent] = await db
      .select()
      .from(meetingWhiteboardPages)
      .where(
        and(
          eq(meetingWhiteboardPages.meetingWhiteboardId, seeded.meetingWhiteboardId),
          eq(meetingWhiteboardPages.pageId, "shape:page-1"),
        ),
      );
    expect(afterPresent?.firstPresentedAt).toBeInstanceOf(Date);
    expect(afterPresent?.firstEditedAt).toBeNull();

    // Second write on the existing row hits the UPDATE COALESCE path (which previously crashed D1 on raw Date bindings).
    await recordMeetingWhiteboardPage(db, seeded.meetingWhiteboardId, "shape:page-1", "edited");
    await recordMeetingWhiteboardPage(db, seeded.meetingWhiteboardId, "shape:page-1", "presented");

    const [afterBoth] = await db
      .select()
      .from(meetingWhiteboardPages)
      .where(
        and(
          eq(meetingWhiteboardPages.meetingWhiteboardId, seeded.meetingWhiteboardId),
          eq(meetingWhiteboardPages.pageId, "shape:page-1"),
        ),
      );
    expect(afterBoth?.firstPresentedAt).toEqual(afterPresent?.firstPresentedAt);
    expect(afterBoth?.firstEditedAt).toBeInstanceOf(Date);
  });
});
