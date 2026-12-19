import "@tanstack/react-start/server-only";
import { createDb } from "@orbmeet/db";
import { meetings } from "@orbmeet/db/schema";
import { and, eq, gt, isNull, lt, sql } from "drizzle-orm";
import { logError } from "@/lib/logger";
import { startMeetingFollowUp, startMeetingWhiteboardCapture } from "../lifecycle/follow-up.server";
import { callCoordinator } from "./client.server";

/** How long an open meeting's row may stay unchanged before it is checked on. */
const QUIET_MS = 10 * 60_000;
/** How long an ended meeting may remain undrained before the sweep wakes its room. */
const UNDRAINED_MS = 5 * 60_000;
/** Stop sweeping ended meetings that have remained undrained past the purge give-up window. */
const UNDRAINED_GIVE_UP_MS = 7 * 24 * 60 * 60_000;
const SWEEP_EVERY_MINUTES = 10;
const QUIET_OPEN_SWEEP_LIMIT = 50;
const UNDRAINED_ENDED_SWEEP_LIMIT = 25;

/**
 * The safety net under every open meeting whose row has gone quiet AND every
 * recently ended meeting whose post-meeting drain stalled (`drainedAt IS NULL`).
 * A room keeps its own durable alarm, but a meeting whose creating request
 * failed before the first join has no room yet, and a room can lose its alarm
 * or its state. Waking one creates or ticks its room: a meeting nobody joined
 * is discarded, one that emptied ends, an ended-undrained one finishes draining,
 * and a healthy one only ticks. A room that cannot be woken is logged every
 * sweep, so a stuck meeting is visible.
 *
 * Open meetings and recently ended undrained meetings are drawn in separate
 * random batches so stuck ended meetings (e.g. on a retired media node) can
 * never crowd out live open meetings, and ended meetings older than
 * `UNDRAINED_GIVE_UP_MS` age out of the sweep.
 */
export async function sweepQuietMeetings(env: Env, now: Date): Promise<void> {
  if (now.getUTCMinutes() % SWEEP_EVERY_MINUTES !== 0) return;
  const db = createDb(env.DB);
  const quietCutoff = new Date(now.getTime() - QUIET_MS);
  const undrainedCutoff = new Date(now.getTime() - UNDRAINED_MS);
  const undrainedGiveUpCutoff = new Date(now.getTime() - UNDRAINED_GIVE_UP_MS);
  const [quietOpenRows, undrainedEndedRows] = await Promise.all([
    db
      .select({ id: meetings.id })
      .from(meetings)
      .where(and(eq(meetings.status, "open"), lt(meetings.updatedAt, quietCutoff)))
      .orderBy(sql`random()`)
      .limit(QUIET_OPEN_SWEEP_LIMIT),
    db
      .select({ id: meetings.id })
      .from(meetings)
      .where(and(
        eq(meetings.status, "ended"),
        isNull(meetings.drainedAt),
        lt(meetings.endedAt, undrainedCutoff),
        gt(meetings.endedAt, undrainedGiveUpCutoff),
      ))
      .orderBy(sql`random()`)
      .limit(UNDRAINED_ENDED_SWEEP_LIMIT),
  ]);
  const undrainedEndedIds = new Set(undrainedEndedRows.map((row) => row.id));
  const ids = [...new Set([...quietOpenRows, ...undrainedEndedRows].map((row) => row.id))];
  await Promise.all(ids.map(async (id) => {
    try {
      await callCoordinator(env, { kind: "wake", meetingId: id });
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (code === "MEETING_ENDED" && undrainedEndedIds.has(id)) {
        // The Durable Object lost its storage after D1 finalized the meeting
        // as ended (`drainedAt IS NULL`). Run the idempotent post-meeting tail
        // directly so follow-up jobs, whiteboard capture, and drainage finish.
        try {
          await Promise.all([
            startMeetingFollowUp(env, id),
            startMeetingWhiteboardCapture(env, id),
          ]);
          const nowSeconds = Math.floor(now.getTime() / 1000);
          await db
            .update(meetings)
            .set({
              drainedAt: now,
              updatedAt: sql`max(${meetings.updatedAt}, max(${meetings.startedAt}, ${nowSeconds}))`,
            })
            .where(and(eq(meetings.id, id), eq(meetings.status, "ended"), isNull(meetings.drainedAt)));
        } catch (recoveryError) {
          logError("[meetings] Could not recover undrained ended meeting", { meetingId: id }, recoveryError);
        }
        return;
      }
      if (code === "MEETING_ENDED" || code === "NOT_FOUND") return;
      logError("[meetings] Could not wake a meeting", { meetingId: id }, error);
    }
  }));
}
