import type { Database } from "@orbmeet/db";
import { meetingWhiteboards, whiteboardRevisions, whiteboards } from "@orbmeet/db/schema";
import { and, asc, eq, isNotNull, sql } from "drizzle-orm";

import { logError } from "@/lib/logger";
import { findMeetingHandoutPages, loadAuthorizedCapturedDocument } from "@/modules/whiteboards/server/handouts.server";
import { joinBoardOutlines, outlineFromSnapshot } from "./board-outline";

/**
 * How many bytes of captured snapshots one summary reads. Well under the
 * export's budget: the summary needs words, and a board over this is read
 * without its later captures rather than at the isolate's expense.
 */
const SUMMARY_SNAPSHOT_BUDGET_BYTES = 4 * 1024 * 1024;

/**
 * The boards the meeting presented, as words a summary can read: one line a
 * page. Strictly filtered to each board's recorded handout pages so unpresented
 * pages on reused Space whiteboards never leak into attendee-visible recaps.
 */
export async function boardOutlineForMeeting(db: Database, env: Env, meetingId: string): Promise<string> {
  try {
    const snapshotKey = sql<string | null>`coalesce(${whiteboardRevisions.snapshotR2Key}, ${meetingWhiteboards.lastSharedSnapshotR2Key})`;
    const snapshotSize = sql<number | null>`coalesce(${whiteboardRevisions.snapshotSize}, ${meetingWhiteboards.lastSharedSnapshotSize})`;
    const captured = await db
      .select({
        meetingWhiteboardId: meetingWhiteboards.id,
        title: sql<string>`coalesce(${meetingWhiteboards.titleAtEnd}, ${whiteboards.title}, 'Whiteboard')`,
        r2Key: snapshotKey,
        snapshotSize,
        assetManifest: whiteboardRevisions.assetManifest,
      })
      .from(meetingWhiteboards)
      .innerJoin(whiteboards, eq(whiteboards.id, meetingWhiteboards.whiteboardId))
      .leftJoin(whiteboardRevisions, eq(whiteboardRevisions.id, meetingWhiteboards.capturedRevisionId))
      .where(and(eq(meetingWhiteboards.meetingId, meetingId), isNotNull(snapshotKey)))
      .orderBy(asc(meetingWhiteboards.attachedAt), asc(meetingWhiteboards.id));

    const handoutPagesByUsage = await findMeetingHandoutPages(
      db,
      captured.map((b) => b.meetingWhiteboardId),
    );

    let remaining = SUMMARY_SNAPSHOT_BUDGET_BYTES;
    const lines: string[] = [];
    for (const board of captured) {
      if (!board.r2Key) continue;
      if (board.snapshotSize !== null && board.snapshotSize > remaining) break;
      const loaded = await loadAuthorizedCapturedDocument(env, {
        r2Key: board.r2Key,
        assetManifest: board.assetManifest,
        recordedPageIds: handoutPagesByUsage.get(board.meetingWhiteboardId) ?? [],
      });
      if (loaded.document) {
        const size = board.snapshotSize ?? JSON.stringify(loaded.document).length;
        if (size > remaining) break;
        remaining -= size;
        lines.push(...outlineFromSnapshot(loaded.document, board.title));
      }
    }
    return joinBoardOutlines(lines);
  } catch (error) {
    logError("[generateMeetingSummary] could not read the meeting's boards:", error);
    return "";
  }
}
