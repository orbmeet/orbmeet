import type { Database } from "@orbmeet/db";
import {
  meetings,
  meetingWhiteboardSurfaces,
} from "@orbmeet/db/schema";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { MeetingEndReason } from "@orbmeet/domain-model";
import { clampedTimestamp } from "@/platform/database/db-invariants";

/**
 * A meeting's end in D1, in two writes, both issued by the meeting's room:
 *
 * 1. {@link beginMeetingCloseStatement} rides in the projection batch of the
 *    commit that ended the meeting, freezing what its capture reads.
 * 2. {@link finalizeMeetingEnd} is the room's `meeting.finalize` effect: it
 *    flips the meeting to ended, recording why in the same statement.
 */

/** Freeze presentation in the ending command's transaction. */
export function beginMeetingCloseStatement(db: Database, meetingId: string, now: Date) {
  return db
    .update(meetings)
    .set({
      closingAt: now,
      updatedAt: sql`max(${meetings.updatedAt}, ${clampedTimestamp(meetings.startedAt, now)})`,
    })
    .where(and(eq(meetings.id, meetingId), eq(meetings.status, "open"), isNull(meetings.closingAt)));
}

/**
 * End an open meeting and record why, freezing what its history needs in the
 * same transaction. The presented Whiteboard's pin is the room's own effect,
 * so an unreachable sync server never holds the end up. Idempotent: resolves
 * false when the meeting was not open.
 */
export async function finalizeMeetingEnd(
  db: Database,
  { meetingId, reason, now, summaryOwed }: { meetingId: string; reason: MeetingEndReason; now: Date; summaryOwed: boolean },
): Promise<boolean> {
  const meetingFilter = and(eq(meetings.id, meetingId), eq(meetings.status, "open"));
  const openMeeting = sql`(select ${meetings.id} from ${meetings} where ${meetingFilter})`;

  // The status flip is deliberately last: it moves the row out of
  // `meetingFilter`, so every statement that selects through that filter has
  // to run ahead of it.
  const [, finalizedRows] = await db.batch([
    db.delete(meetingWhiteboardSurfaces).where(sql`${meetingWhiteboardSurfaces.meetingId} in ${openMeeting}`),
    db
      .update(meetings)
      .set({
        status: "ended",
        endReason: reason,
        endedAt: clampedTimestamp(meetings.startedAt, now),
        updatedAt: sql`max(${meetings.updatedAt}, ${clampedTimestamp(meetings.startedAt, now)})`,
        activeEgressId: null,
        activeStreamEgressId: null,
        summaryStatus: summaryOwed ? "pending" : null,
      })
      .where(meetingFilter)
      .returning({ id: meetings.id }),
  ]);
  return finalizedRows.length > 0;
}
