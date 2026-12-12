import { describe, expect, it } from "vitest";

import {
  defaultStartIso,
  isoToWallClock,
  MIN_START_LEAD_MS,
  resolveSubmittedStartIso,
  wallClockToIso,
} from "./schedule-time-zone";

describe("isoToWallClock", () => {
  it("reads an instant on the meeting's clock, not the device's", () => {
    const iso = "2026-07-21T14:00:00.000Z";
    expect(isoToWallClock(iso, "UTC")).toBe("2026-07-21T14:00");
    expect(isoToWallClock(iso, "Asia/Dhaka")).toBe("2026-07-21T20:00");
    expect(isoToWallClock(iso, "America/Los_Angeles")).toBe("2026-07-21T07:00");
  });

  it("handles zones a quarter hour off the hour", () => {
    expect(isoToWallClock("2026-07-21T14:00:00.000Z", "Asia/Kathmandu")).toBe("2026-07-21T19:45");
  });

  it("crosses the date line with the zone", () => {
    expect(isoToWallClock("2026-07-21T23:30:00.000Z", "Pacific/Auckland")).toBe("2026-07-22T11:30");
  });
});

describe("wallClockToIso", () => {
  it("is the inverse of isoToWallClock outside transitions", () => {
    for (const zone of ["UTC", "Asia/Dhaka", "America/New_York", "Asia/Kathmandu", "Australia/Sydney"]) {
      expect(isoToWallClock(wallClockToIso("2026-07-21T09:15", zone), zone)).toBe("2026-07-21T09:15");
    }
  });

  it("applies the offset in force on that date, not today's", () => {
    // New York is UTC-5 in winter and UTC-4 in summer.
    expect(wallClockToIso("2026-01-15T09:00", "America/New_York")).toBe("2026-01-15T14:00:00.000Z");
    expect(wallClockToIso("2026-07-15T09:00", "America/New_York")).toBe("2026-07-15T13:00:00.000Z");
  });

  it.each([
    ["America/New_York", "2026-03-08T02:30"],
    ["Europe/London", "2026-03-29T01:30"],
    ["Australia/Sydney", "2026-10-04T02:30"],
  ])("refuses a time %s skips when its clocks spring forward (%s)", (zone, value) => {
    expect(() => wallClockToIso(value, zone)).toThrow(
      "That local time does not exist in the selected time zone.",
    );
  });

  it("accepts the minutes either side of a spring-forward gap", () => {
    expect(wallClockToIso("2026-03-08T01:59", "America/New_York")).toBe("2026-03-08T06:59:00.000Z");
    expect(wallClockToIso("2026-03-08T03:00", "America/New_York")).toBe("2026-03-08T07:00:00.000Z");
  });

  it("resolves a time repeated when clocks fall back to one of its two instants", () => {
    // 01:30 happens at 05:30Z (EDT) and again at 06:30Z (EST).
    const iso = wallClockToIso("2026-11-01T01:30", "America/New_York");
    expect(["2026-11-01T05:30:00.000Z", "2026-11-01T06:30:00.000Z"]).toContain(iso);
    expect(isoToWallClock(iso, "America/New_York")).toBe("2026-11-01T01:30");
  });

  it("refuses a calendar day that does not exist rather than rolling it over", () => {
    expect(() => wallClockToIso("2026-02-30T10:00", "UTC")).toThrow(
      "That local time does not exist in the selected time zone.",
    );
  });

  it.each(["", "2026-07-21", "2026-07-21 09:00", "2026-07-21T09:00:00", "2026-07-21T9:00"])(
    "refuses a value that is not a datetime-local wall clock: %j",
    (value) => {
      expect(() => wallClockToIso(value, "UTC")).toThrow("Choose a valid date and time.");
    },
  );
});

const defaultStart = (zone: string, now: number) => isoToWallClock(defaultStartIso(now), zone);

describe("defaultStart", () => {
  const at = (iso: string) => Date.parse(iso);

  it("rounds up to the next quarter hour more than an hour out", () => {
    expect(defaultStart("UTC", at("2026-07-21T14:07:00Z"))).toBe("2026-07-21T15:15");
  });

  it("keeps an exact quarter hour past the lead", () => {
    expect(defaultStart("UTC", at("2026-07-21T14:14:00Z"))).toBe("2026-07-21T15:15");
  });

  it("stays at least MIN_START_LEAD_MS away when seconds are rounded off", () => {
    const now = at("2026-07-21T14:14:30Z");
    const start = Date.parse(wallClockToIso(defaultStart("UTC", now), "UTC"));
    expect(start - now).toBeGreaterThanOrEqual(MIN_START_LEAD_MS);
    expect(start - now).toBeLessThan(MIN_START_LEAD_MS + 15 * 60_000);
  });

  it("preserves MIN_START_LEAD_MS across a DST fall-back transition", () => {
    // 05:01 UTC on Nov 7, 2027 is 01:01 EDT in America/New_York; adding 61m
    // crosses into the second 01:00 hour (06:02 UTC = 01:02 EST).
    const now = at("2027-11-07T05:01:00Z");
    const start = Date.parse(wallClockToIso(defaultStart("UTC", now), "UTC"));
    expect(start - now).toBeGreaterThanOrEqual(MIN_START_LEAD_MS);
    expect(start).toBe(at("2027-11-07T06:15:00Z"));
  });

  it("carries into the next hour and the next day", () => {
    expect(defaultStart("UTC", at("2026-07-21T14:50:00Z"))).toBe("2026-07-21T16:00");
    expect(defaultStart("UTC", at("2026-07-21T22:50:00Z"))).toBe("2026-07-22T00:00");
  });

  it("reads the rounded instant on the meeting's clock", () => {
    expect(defaultStart("Asia/Dhaka", at("2026-07-21T14:07:00Z"))).toBe("2026-07-21T21:15");
    expect(defaultStart("Asia/Kathmandu", at("2026-07-21T14:07:00Z"))).toBe("2026-07-21T21:00");
  });
});

describe("resolveSubmittedStartIso", () => {
  it("keeps the second repeated minute for the default one-hour reminder", () => {
    const timeZone = "America/New_York";
    const startsAt = defaultStartIso(Date.parse("2027-11-07T05:01:00Z"));
    expect(resolveSubmittedStartIso({
      startsAt: isoToWallClock(startsAt, timeZone),
      original: { startsAt, timeZone },
      timeZone,
    })).toBe("2027-11-07T06:15:00.000Z");
  });

  it("preserves the saved instant when rescheduling without changing start or time zone", () => {
    // Second 01:30 during New York fall-back (EST = UTC-5 -> 06:30Z).
    const savedFallBack = { startsAt: "2027-11-07T06:30:00.000Z", timeZone: "America/New_York" };
    const wallClock = isoToWallClock(savedFallBack.startsAt, savedFallBack.timeZone);
    expect(wallClock).toBe("2027-11-07T01:30");
    expect(resolveSubmittedStartIso({
      startsAt: wallClock,
      timeZone: savedFallBack.timeZone,
      original: savedFallBack,
    })).toBe("2027-11-07T06:30:00.000Z");

    // API-created schedule with non-zero seconds.
    const savedWithSeconds = { startsAt: "2026-10-10T10:15:30.000Z", timeZone: "UTC" };
    const secWallClock = isoToWallClock(savedWithSeconds.startsAt, savedWithSeconds.timeZone);
    expect(resolveSubmittedStartIso({
      startsAt: secWallClock,
      timeZone: "UTC",
      original: savedWithSeconds,
    })).toBe("2026-10-10T10:15:30.000Z");
  });

  it("parses the submitted wall clock when creating or when start or time zone changed", () => {
    expect(resolveSubmittedStartIso({
      startsAt: "2026-07-21T15:30",
      timeZone: "UTC",
      original: { startsAt: "2026-07-21T15:00:00.000Z", timeZone: "UTC" },
    })).toBe("2026-07-21T15:30:00.000Z");
  });
});
