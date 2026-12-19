import { beforeEach, describe, expect, it, vi } from "vitest";
import { env as testEnv } from "cloudflare:workers";
import { meetingLinks, meetings, users } from "@orbmeet/db/schema";
import { eq } from "drizzle-orm";
import { Errors } from "@/lib/app-errors";
import { createTestDb, type TestDb } from "@/test/db";
import { seedPersonalSpace } from "@/test/fixtures";

const mocks = vi.hoisted(() => ({
  woken: [] as string[],
  wakeErrorById: new Map<string, Error>(),
  followUpStarted: [] as string[],
  captureStarted: [] as string[],
}));
vi.mock("./client.server", () => ({
  callCoordinator: async (_env: unknown, request: { meetingId: string }) => {
    mocks.woken.push(request.meetingId);
    const err = mocks.wakeErrorById.get(request.meetingId);
    if (err) throw err;
    return { kind: "ok" };
  },
}));
vi.mock("../lifecycle/follow-up.server", () => ({
  startMeetingFollowUp: async (_env: unknown, meetingId: string) => {
    mocks.followUpStarted.push(meetingId);
  },
  startMeetingWhiteboardCapture: async (_env: unknown, meetingId: string) => {
    mocks.captureStarted.push(meetingId);
  },
}));

const { sweepQuietMeetings } = await import("./sweep.server");

// A sweep tick: minutes divisible by ten.
const NOW = new Date("2026-07-01T12:00:00.000Z");
const LONG_AGO = new Date(NOW.getTime() - 60 * 60_000);
let db: TestDb;

beforeEach(async () => {
  db = await createTestDb();
  mocks.woken.length = 0;
  mocks.wakeErrorById.clear();
  mocks.followUpStarted.length = 0;
  mocks.captureStarted.length = 0;
  await db.insert(users).values({
    id: "host", name: "Host", email: "host@example.com", normalizedEmail: "host@example.com",
    role: "user", createdAt: LONG_AGO, updatedAt: LONG_AGO,
  });
  await seedPersonalSpace(db, "host", { now: LONG_AGO });
});

let links = 0;
/** A distinct meeting-link code, letters only. */
function nextCode(): string {
  const n = links++;
  const letter = (value: number) => String.fromCharCode(97 + (value % 26));
  return `abc-d${letter(Math.floor(n / 26))}${letter(n)}g-hij`;
}

async function seedOpenMeetings(ids: string[], firstJoinedAt: Date | null) {
  for (const id of ids) {
    await db.insert(meetingLinks).values({
      id: `link_${id}`, code: nextCode(), spaceId: "host_space", spaceKind: "personal",
      allowGuests: true, createdAt: LONG_AGO, updatedAt: LONG_AGO,
    });
    await db.insert(meetings).values({
      id, meetingLinkId: `link_${id}`, spaceId: "host_space", spaceKind: "personal",
      startedByUserId: "host", status: "open", billingPrincipalType: "user", billingPrincipalId: "host",
      billingPlan: "free", allowGuests: true, recordingEnabled: false, joinPolicy: "open",
      startedAt: LONG_AGO, firstJoinedAt, updatedAt: LONG_AGO,
    });
  }
}

describe("sweepQuietMeetings", () => {
  it("wakes every quiet open meeting, joined or not, and nothing recently active", async () => {
    await seedOpenMeetings(["meeting_live"], new Date(LONG_AGO.getTime() + 1_000));
    await seedOpenMeetings(["meeting_orphan"], null);
    await db.update(meetings).set({ updatedAt: NOW }).where(eq(meetings.id, "meeting_orphan"));
    await seedOpenMeetings(["meeting_quiet_orphan"], null);

    await sweepQuietMeetings({ DB: testEnv.DB } as unknown as Env, NOW);

    expect(new Set(mocks.woken)).toEqual(new Set(["meeting_live", "meeting_quiet_orphan"]));
  });

  it("reaches every orphan over successive ticks, however many rows cannot be woken", async () => {
    const orphans = Array.from({ length: 60 }, (_, index) => `meeting_${String(index).padStart(4, "0")}`);
    await seedOpenMeetings(orphans, null);

    // None of these wakes ends a meeting, the worst case for a fixed order.
    for (let tick = 0; tick < 20; tick += 1) {
      await sweepQuietMeetings({ DB: testEnv.DB } as unknown as Env, NOW);
    }

    expect(new Set(mocks.woken)).toEqual(new Set(orphans));
  });

  it("recovers and drains an ended undrained meeting when its lost DO rejects wake with MEETING_ENDED", async () => {
    await db.insert(meetingLinks).values({
      id: "link_lost_do",
      code: nextCode(),
      spaceId: "host_space",
      spaceKind: "personal",
      allowGuests: true,
      createdAt: LONG_AGO,
      updatedAt: LONG_AGO,
    });
    const endedAt = new Date(NOW.getTime() - 10 * 60_000);
    await db.insert(meetings).values({
      id: "meeting_lost_do",
      meetingLinkId: "link_lost_do",
      spaceId: "host_space",
      spaceKind: "personal",
      startedByUserId: "host",
      status: "ended",
      billingPrincipalType: "user",
      billingPrincipalId: "host",
      billingPlan: "free",
      allowGuests: true,
      recordingEnabled: false,
      joinPolicy: "open",
      startedAt: LONG_AGO,
      firstJoinedAt: LONG_AGO,
      endedAt,
      drainedAt: null,
      updatedAt: endedAt,
    });
    mocks.wakeErrorById.set("meeting_lost_do", Errors.MEETING_ENDED());

    await sweepQuietMeetings({ DB: testEnv.DB } as unknown as Env, NOW);

    expect(mocks.followUpStarted).toEqual(["meeting_lost_do"]);
    expect(mocks.captureStarted).toEqual(["meeting_lost_do"]);
    const row = await db.query.meetings.findFirst({
      where: { id: "meeting_lost_do" },
      columns: { drainedAt: true },
    });
    expect(row?.drainedAt).not.toBeNull();
  });
});
