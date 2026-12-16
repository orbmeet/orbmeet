import { meetingLinks, spaces, users } from "@orbmeet/db/schema";
import { and, gt, isNull, or, sql, type AnyColumn, type SQL } from "drizzle-orm";

/** Convert a Date to integer Unix epoch seconds matching Drizzle `timestamp` columns. */
function toEpochSeconds(at: Date): number {
  return Math.floor(at.getTime() / 1000);
}

/** Clamp a JavaScript Date upward to at least `floor` (prevents cross-isolate clock skew). */
export function clampDateToFloor(at: Date, floor: Date): Date {
  return at.getTime() < floor.getTime() ? floor : at;
}

/**
 * SQL expression returning `max(floorColumn, unixSeconds(at))` for Drizzle
 * `integer(..., { mode: "timestamp" })` columns.
 *
 * Cloudflare Worker isolates can disagree on wall-clock time by 1-2 seconds.
 * Tables with `CHECK(updated_at >= created_at)` (or similar) will reject a
 * write whose `now` falls behind the row's floor timestamp unless clamped in SQL.
 * Pass a NOT NULL floor column (SQLite `max(a, b)` yields NULL if any arg is NULL).
 */
export function clampedTimestamp(floorColumn: AnyColumn | SQL, at: Date): SQL<Date> {
  return sql<Date>`max(${floorColumn}, ${toEpochSeconds(at)})`;
}

/**
 * Active-account predicate (`users.deletion_started_at IS NULL`).
 * Centralizes the tombstone filter so queries do not accidentally include
 * accounts already in the asynchronous deletion pipeline.
 */
export function activeUserWhere(table: Pick<typeof users, "deletionStartedAt"> = users): SQL {
  return isNull(table.deletionStartedAt);
}

/**
 * Active-space predicate (`spaces.archived_at IS NULL`).
 * Archived Spaces are awaiting asynchronous purge and must be excluded from
 * live membership, billing-offboarding, and scheduling queries.
 */
export function activeSpaceWhere(table: Pick<typeof spaces, "archivedAt"> = spaces): SQL {
  return isNull(table.archivedAt);
}

/**
 * Unarchived meeting link predicate (`meeting_links.archived_at IS NULL`).
 */
export function unarchivedMeetingLinkWhere(
  table: Pick<typeof meetingLinks, "archivedAt"> = meetingLinks,
): SQL {
  return isNull(table.archivedAt);
}

/**
 * Usable meeting link predicate: not archived and not expired as of `now`.
 */
export function activeMeetingLinkWhere(
  now: Date,
  table: Pick<typeof meetingLinks, "archivedAt" | "expiresAt"> = meetingLinks,
): SQL {
  return and(
    isNull(table.archivedAt),
    or(isNull(table.expiresAt), gt(table.expiresAt, now)),
  )!;
}
