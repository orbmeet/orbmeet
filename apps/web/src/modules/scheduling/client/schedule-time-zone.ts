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

/** Keep the instant until display. A repeated wall-clock minute has two possible instants. */
export function defaultStartIso(nowMs = Date.now()): string {
  const rounded = Math.ceil((nowMs + MIN_START_LEAD_MS) / QUARTER_HOUR_MS) * QUARTER_HOUR_MS;
  return new Date(rounded).toISOString();
}

/** Only interpret wall-clock text when the user edits the time or changes its zone. */
export function resolveSubmittedStartIso(input: {
  startsAt: string;
  timeZone: string;
  original: { startsAt: string; timeZone: string };
}): string {
  const { original, startsAt } = input;
  const zone = input.timeZone.trim();
  if (original.timeZone === zone && startsAt === isoToWallClock(original.startsAt, zone)) {
    return original.startsAt;
  }
  return wallClockToIso(startsAt, zone);
}
