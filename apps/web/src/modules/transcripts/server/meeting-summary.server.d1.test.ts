import { beforeEach, describe, expect, it } from "vitest";
import { meetingArtifacts, meetingLinks, meetings, users } from "@orbmeet/db/schema";
import { createTestDb, type TestDb } from "@/test/db";
import { seedPersonalSpace } from "@/test/fixtures";
import { meetingWhiteboardHandoutKey } from "@/platform/storage/r2-keys";
import { getEndedMeetingImpl } from "./meeting-summary.server";
import type { AuthFnContext } from "@/app/bootstrap/middleware";

let db: TestDb;

beforeEach(async () => {
  db = await createTestDb();
});

describe("getEndedMeetingImpl recordings", () => {
  it("returns every recording clip in chronological order", async () => {
    const startedAt = new Date("2026-10-01T10:00:00Z");
    const endedAt = new Date("2026-10-01T11:00:00Z");
    await db.insert(users).values({
      id: "host",
      name: "Host",
      email: "host@example.com",
      normalizedEmail: "host@example.com",
      image: null,
      role: "user",
      createdAt: startedAt,
      updatedAt: startedAt,
    });
    const spaceId = await seedPersonalSpace(db, "host", { now: startedAt });
    await db.insert(meetingLinks).values({
      id: "link_1",
      code: "abc-defg-hij",
      spaceId,
      spaceKind: "personal",
      title: "Session",
      allowGuests: false,
      createdAt: startedAt,
      updatedAt: startedAt,
    });
    await db.insert(meetings).values({
      id: "mtg_1",
      meetingLinkId: "link_1",
      spaceId,
      spaceKind: "personal",
      startedByUserId: "host",
      title: "Session",
      status: "ended",
      billingPrincipalType: "user",
      billingPrincipalId: "host",
      billingPlan: "pro",
      allowGuests: false,
      recordingEnabled: true,
      startedAt,
      endedAt,
      updatedAt: endedAt,
    });

    // Seed out of chronological order to verify deterministic ordering.
    await db.insert(meetingArtifacts).values([
      {
        id: "art_rec_2",
        meetingId: "mtg_1",
        spaceId,
        type: "recording",
        r2Key: "meetings/mtg_1/recordings/part-2.mp4",
        filename: "part-2.mp4",
        mimeType: "video/mp4",
        size: 2048,
        createdAt: new Date("2026-10-01T10:45:00Z"),
      },
      {
        id: "art_pdf",
        meetingId: "mtg_1",
        spaceId,
        type: "whiteboard_pdf",
        r2Key: meetingWhiteboardHandoutKey("mtg_1", "00000000-0000-4000-8000-000000000001"),
        filename: "whiteboard-export.pdf",
        mimeType: "application/pdf",
        size: 512,
        createdAt: new Date("2026-10-01T10:30:00Z"),
      },
      {
        id: "art_rec_1",
        meetingId: "mtg_1",
        spaceId,
        type: "recording",
        r2Key: "meetings/mtg_1/recordings/part-1.mp4",
        filename: "part-1.mp4",
        mimeType: "video/mp4",
        size: 1024,
        createdAt: new Date("2026-10-01T10:15:00Z"),
      },
    ]);

    const context = {
      user: { id: "host" },
      db,
      env: {} as Env,
    } as unknown as AuthFnContext;

    const result = await getEndedMeetingImpl({ data: { meetingId: "mtg_1" }, context });
    expect(result.meeting?.hasRecording).toBe(true);
    expect(result.meeting?.recordings.map((clip) => clip.id)).toEqual(["art_rec_1", "art_rec_2"]);
  });
});
