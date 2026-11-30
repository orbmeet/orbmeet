// The schedule form's `datetime-local` value is a wall clock in the meeting's
// time zone, not the device's. These convert between that and an instant.

import {
  formatInTimeZone,
  resolveWallClockToIso,
  type WallClock,
} from "@orbmeet/primitives/time-zone";

/**
 * How far ahead a new meeting's default start sits: past an hour, so the
 * default one-hour reminder is still in the future after the start is rounded
 * down to second precision at an exact quarter hour.
 */
export const MIN_START_LEAD_MS = 61 * 60_000;

const WALL_CLOCK = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/;

function wallClockValue(parts: WallClock): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${parts.year}-${pad(parts.month)}-${pad(parts.day)}T${pad(parts.hour)}:${pad(parts.minute)}`;
}

/** An instant as a `datetime-local` value (`YYYY-MM-DDTHH:mm`) in `timeZone`. */
export function isoToWallClock(iso: string, timeZone: string): string {
  return wallClockValue(formatInTimeZone(new Date(iso), timeZone));
}

/**
 * A `datetime-local` value read in `timeZone`, as an ISO instant. Throws, with
 * a message fit for the form, for a malformed value or a local time the zone
 * skips (a spring-forward gap). A time the zone repeats (fall-back) resolves
 * to one of its two occurrences.
 */
export function wallClockToIso(value: string, timeZone: string): string {
  const match = WALL_CLOCK.exec(value);
  if (!match) throw new Error("Choose a valid date and time.");
  const iso = resolveWallClockToIso({
    year: Number(match[1]),
    month: Number(match[2]),
    day: Number(match[3]),
    hour: Number(match[4]),
    minute: Number(match[5]),
  }, timeZone);
  if (iso === null) throw new Error("That local time does not exist in the selected time zone.");
  return iso;
}

const QUARTER_HOUR_MS = 15 * 60_000;

/** A new meeting's default start: the next quarter hour at or past `MIN_START_LEAD_MS`. */
export function defaultStart(timeZone: string, nowMs = Date.now()): string {
  // Round in epoch milliseconds rather than device-local Date fields so
  // non-zero seconds never round backward and a device DST fall-back never
  // pulls the suggested start an hour earlier.
  const roundedMs = Math.ceil((nowMs + MIN_START_LEAD_MS) / QUARTER_HOUR_MS) * QUARTER_HOUR_MS;
  return isoToWallClock(new Date(roundedMs).toISOString(), timeZone);
}

/**
 * Resolve the start instant to submit from the schedule dialog.
 *
 * When rescheduling and neither the wall-clock start nor the time zone was
 * changed, keep the saved instant verbatim so a DST fall-back occurrence or
 * sub-minute API timestamp is never shifted by a minute-only round trip.
 */
export function resolveSubmittedStartIso(input: {
  startsAt: string;
  defaultStartsAt: string;
  timeZone: string;
  schedule: { startsAt: string; timeZone: string } | null | undefined;
}): string {
  const timeZone = input.timeZone.trim();
  if (
    input.schedule &&
    input.startsAt === input.defaultStartsAt &&
    timeZone === input.schedule.timeZone
  ) {
    return input.schedule.startsAt;
  }
  return wallClockToIso(input.startsAt, timeZone);
}
