import { beforeEach, describe, expect, it } from "vitest";
import { meetingLinks, users } from "@orbmeet/db/schema";
import { createTestDb, type TestDb } from "@/test/db";
import { seedPersonalSpace } from "@/test/fixtures";
import { insertMeetingForLinkWithinLimit } from "../lifecycle/meeting-occurrence";
import {
  archiveMeetingLinkIfIdle,
  archiveMeetingLinkImpl,
  updateMeetingLinkImpl,
} from "@/modules/meetings/server/history/dashboard.server";
import { createMeetingLinkImpl } from "@/modules/meetings/server/lifecycle/create.server";
import type { AuthFnContext } from "@/app/bootstrap/middleware";
import { seedSubscription } from "@/test/billing";

let db: TestDb;
const appDb = () => db;

beforeEach(async () => {
  db = await createTestDb();
  const now = new Date("2026-08-03T10:00:00.000Z");
  await db.insert(users).values({
    id: "host",
    name: "Host",
    email: "host@example.com",
    normalizedEmail: "host@example.com",
    role: "user",
    createdAt: now,
    updatedAt: now,
  });
  await seedSubscription(db, { userId: "host" });
  await seedPersonalSpace(appDb(), "host", { now });
  await db.insert(meetingLinks).values({
    id: "personal_room",
    code: "abc-defg-hij",
    reusePolicy: "reusable",
    spaceId: "host_space",
    spaceKind: "personal",
    title: null,
    allowGuests: true,
    joinPolicy: "open",
    createdAt: now,
    updatedAt: now,
  });
});

describe("archiveMeetingLinkIfIdle", () => {
  it("archives an idle personal reusable link", async () => {
    const archivedAt = new Date("2026-08-03T10:05:00.000Z");

    await expect(
      archiveMeetingLinkIfIdle(appDb(), "personal_room", "host_space", archivedAt),
    ).resolves.toBe(true);
    await expect(
      db.query.meetingLinks.findFirst({ where: { id: "personal_room" } }),
    ).resolves.toMatchObject({ archivedAt });
  });

  it("atomically refuses to archive a link with an open meeting", async () => {
    const startedAt = new Date("2026-08-03T10:04:00.000Z");
    await expect(
      insertMeetingForLinkWithinLimit(appDb(), {
        meetingId: "open_meeting",
        meetingLinkId: "personal_room",
        title: null,
        startedByUserId: "host",
        billingPrincipal: { type: "user", id: "host" },
        billingPlan: "pro",
        spaceId: "host_space",
        spaceKind: "personal",
        allowGuests: true,
        recordingEnabled: true,
        joinPolicy: "open",
        startedAt,
        maxConcurrentMeetings: 1,
      }),
    ).resolves.toBe(true);

    await expect(
      archiveMeetingLinkIfIdle(
        appDb(),
        "personal_room",
        "host_space",
        new Date("2026-08-03T10:05:00.000Z"),
      ),
    ).resolves.toBe(false);
    await expect(
      db.query.meetingLinks.findFirst({ where: { id: "personal_room" } }),
    ).resolves.toMatchObject({ archivedAt: null });
  });
});

describe("an account without a personal Space", () => {
  it("has no meeting links to update or archive", async () => {
    const now = new Date("2026-08-03T10:00:00.000Z");
    await db.insert(users).values({
      id: "newcomer",
      name: "Newcomer",
      email: "newcomer@example.com",
      normalizedEmail: "newcomer@example.com",
      role: "user",
      createdAt: now,
      updatedAt: now,
    });
    const context = {
      user: { id: "newcomer" },
      env: { RATE_LIMITER: { limit: async () => ({ success: true }) } },
      db: appDb(),
    } as unknown as AuthFnContext;

    await expect(updateMeetingLinkImpl({
      data: { meetingLinkId: "personal_room", title: "Mine now" },
      context,
    })).rejects.toThrow("Meeting link not found");
    await expect(archiveMeetingLinkImpl({
      data: { meetingLinkId: "personal_room" },
      context,
    })).rejects.toThrow("Meeting link not found");
    await expect(
      db.query.meetingLinks.findFirst({ where: { id: "personal_room" } }),
    ).resolves.toMatchObject({ title: null, archivedAt: null });
  });
});

describe("multiple custom personal meeting links", () => {
  it("allows Pro users to create multiple custom links, rejects duplicate codes, and supports archiving individually", async () => {
    const proContext = {
      user: { id: "host", name: "Host", plan: "pro" },
      env: { RATE_LIMITER: { limit: async () => ({ success: true }) } },
      db: appDb(),
    } as unknown as AuthFnContext;

    const second = await createMeetingLinkImpl({
      data: {
        title: "BDMO Class",
        allowGuests: true,
        joinPolicy: "open",
        linkType: "reusable",
        customCode: "bdo-math-fun",
      },
      context: proContext,
    });
    expect(second.code).toBe("bdo-math-fun");
    expect(second.existing).toBe(false);

    // Same code with different settings must be rejected
    await expect(
      createMeetingLinkImpl({
        data: {
          title: "Other Class",
          allowGuests: true,
          joinPolicy: "open",
          linkType: "reusable",
          customCode: "bdo-math-fun",
        },
        context: proContext,
      }),
    ).rejects.toThrow("already taken");

    // Archiving one link leaves the other active
    await archiveMeetingLinkImpl({
      data: { meetingLinkId: second.meetingLinkId },
      context: proContext,
    });
    const active = await db.query.meetingLinks.findMany({
      where: { spaceId: "host_space", reusePolicy: "reusable", archivedAt: { isNull: true } },
    });
    expect(active.map((l) => l.code)).toEqual(["abc-defg-hij"]);
  });

  it("keeps Free users capped at one personal reusable link without custom codes", async () => {
    const freeContext = {
      user: { id: "host", name: "Host", plan: "free" },
      env: { RATE_LIMITER: { limit: async () => ({ success: true }) } },
      db: appDb(),
    } as unknown as AuthFnContext;

    await expect(
      createMeetingLinkImpl({
        data: {
          title: "Second link",
          allowGuests: true,
          joinPolicy: "open",
          linkType: "reusable",
        },
        context: freeContext,
      }),
    ).rejects.toThrow("already have a permanent meeting link");
  });
});
