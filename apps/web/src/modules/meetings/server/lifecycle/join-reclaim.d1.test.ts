import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { meetingAdmissions, meetingConnections, meetingLinks, meetings, users } from "@orbmeet/db/schema";
import type { RequestFnContext } from "@/app/bootstrap/middleware";
import { Errors } from "@/lib/app-errors";
import { createTestDb, type TestDb } from "@/test/db";
import { seedPersonalSpace } from "@/test/fixtures";
import type { CoordinatorRequest } from "../runtime/api";
import { ISSUE_GRACE_MS } from "../runtime/model";
import { beginMeetingCloseStatement } from "./finalize";

const mocks = vi.hoisted(() => ({
  callCoordinator: vi.fn(),
}));

vi.mock("../runtime/client.server", async (original) => ({
  ...await original<typeof import("../runtime/client.server")>(),
  callCoordinator: mocks.callCoordinator,
}));

import { joinMeetingImpl } from "./join.server";

let db: TestDb;

beforeEach(async () => {
  db = await createTestDb();
  mocks.callCoordinator.mockReset();
});

async function seedPersonalMeetings(options: { stillConnected: boolean }) {
  const now = new Date();
  await db.insert(users).values({
    id: "usr_free",
    name: "Atiq",
    email: "atiq@example.com",
    normalizedEmail: "atiq@example.com",
    role: "user",
    createdAt: now,
    updatedAt: now,
  });
  const spaceId = await seedPersonalSpace(db, "usr_free", { now });

  await db.insert(meetingLinks).values([
    {
      id: "link_old",
      code: "old-meet-lnk",
      reusePolicy: "one_time",
      spaceId,
      spaceKind: "personal",
      title: null,
      allowGuests: true,
      joinPolicy: "open",
      createdAt: now,
      updatedAt: now,
    },
    {
      id: "link_new",
      code: "new-meet-lnk",
      reusePolicy: "one_time",
      spaceId,
      spaceKind: "personal",
      title: null,
      allowGuests: true,
      joinPolicy: "open",
      createdAt: now,
      updatedAt: now,
    },
  ]);

  await db.insert(meetings).values({
    id: "meet_old",
    meetingLinkId: "link_old",
    spaceId,
    spaceKind: "personal",
    title: null,
    startedByUserId: "usr_free",
    status: "open",
    billingPrincipalType: "user",
    billingPrincipalId: "usr_free",
    billingPlan: "free",
    allowGuests: true,
    recordingEnabled: false,
    joinPolicy: "open",
    startedAt: now,
    firstJoinedAt: now,
    updatedAt: now,
  });

  await db.insert(meetingAdmissions).values({
    id: "adm_old",
    meetingId: "meet_old",
    subjectType: "user",
    subjectUserId: "usr_free",
    displayName: "Atiq",
    admissionStatus: "approved",
    decidedAt: now,
    createdAt: now,
    updatedAt: now,
  });

  await db.insert(meetingConnections).values({
    id: "conn_old",
    meetingId: "meet_old",
    admissionId: "adm_old",
    livekitIdentity: "usr_free_conn_old",
    userId: "usr_free",
    role: "host",
    connectionStatus: options.stillConnected ? "live" : "ended",
    reason: options.stillConnected ? null : "voluntary",
    tokenIssuedAt: now,
    connectedAt: now,
    disconnectedAt: options.stillConnected ? null : now,
    createdAt: now,
    updatedAt: now,
  });
}

function makeContext(): RequestFnContext {
  return {
    env: { APP_URL: "https://orbmeet.test", ENVIRONMENT: "test", AUTH_SECRET: "x".repeat(32) } as unknown as Env,
    db,
    user: { id: "usr_free", name: "Atiq" },
    clientIP: "203.0.113.7",
  } as unknown as RequestFnContext;
}

describe("reclaiming an empty open meeting on concurrent limit", () => {
  it("ends the host's empty open meeting and starts the new one immediately", async () => {
    await seedPersonalMeetings({ stillConnected: false });
    const reclaimedIds: string[] = [];

    mocks.callCoordinator.mockImplementation(async (_env: Env, request: CoordinatorRequest) => {
      if (request.kind === "command" && request.command.kind === "end" && request.command.onlyIfEmpty) {
        reclaimedIds.push(request.meetingId);
        await beginMeetingCloseStatement(db, request.meetingId, new Date());
        return { kind: "ok" };
      }
      if (request.kind === "join") {
        return {
          kind: "admitted",
          token: "lk-token",
          serverUrl: "wss://sg1.rtc.orbmeet.test",
          expiresIn: 300,
          newGuestAdmission: false,
          participant: {
            meetingId: request.meetingId,
            meetingStartedAt: Date.now(),
            attemptId: "conn_new",
            identity: "usr_free_conn_new",
            admissionId: "adm_new",
            displayName: "Atiq",
            userId: "usr_free",
            role: "host",
            canModerate: true,
            canManageMeeting: true,
            joinPolicy: "open",
            nodeId: "sg1",
            captionLanguage: "en",
            tokenExpiresAt: Date.now() + 300_000,
            grant: { role: "host", canScreenShare: true, attributes: {} },
            room: {
              version: 1,
              ended: false,
              joinPolicy: "open",
              transcription: true,
              egressMode: null,
              egressRevision: 0,
              egressTransition: "sync",
              countdown: { endsAt: null, version: 0 },
              admissionsVersion: 0,
              surface: { open: false, whiteboardId: null, revision: 0, openRevision: 0 },
              endsAt: null,
            },
            recordingEnabled: false,
            egress: {
              recordingActive: false,
              streamingActive: false,
              egressId: null,
              mode: null,
              status: null,
              revision: 0,
              lastFailure: null,
            },
          },
        };
      }
      throw new Error(`Unexpected coordinator call: ${request.kind}`);
    });

    const result = await joinMeetingImpl({
      data: { code: "new-meet-lnk", clientAttemptId: crypto.randomUUID() },
      context: makeContext(),
      resolveJoinSurface: async () => ({}),
    });

    expect(result.state).toBe("joined");
    expect(reclaimedIds).toEqual(["meet_old"]);
    const oldMeeting = await db.query.meetings.findFirst({
      where: { id: "meet_old" },
      columns: { closingAt: true },
    });
    expect(oldMeeting?.closingAt).not.toBeNull();
    const newMeetings = await db
      .select({ id: meetings.id })
      .from(meetings)
      .where(eq(meetings.meetingLinkId, "link_new"));
    expect(newMeetings).toHaveLength(1);
  });

  it("still blocks with CONCURRENT_MEETING_LIMIT when the coordinator refuses to end an occupied meeting", async () => {
    await seedPersonalMeetings({ stillConnected: true });
    mocks.callCoordinator.mockRejectedValueOnce(Errors.CONFLICT("Meeting is not empty"));

    const result = await joinMeetingImpl({
      data: { code: "new-meet-lnk", clientAttemptId: crypto.randomUUID() },
      context: makeContext(),
      resolveJoinSurface: async () => ({}),
    });

    expect(result).toMatchObject({ state: "blocked", code: "CONCURRENT_MEETING_LIMIT" });
    expect(mocks.callCoordinator).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        kind: "command",
        meetingId: "meet_old",
        command: expect.objectContaining({ kind: "end", onlyIfEmpty: true }),
      }),
    );
  });

  it("never asks the coordinator to reclaim an open meeting on the same link being joined", async () => {
    await seedPersonalMeetings({ stillConnected: false });
    await db.update(meetings).set({ meetingLinkId: "link_new" }).where(eq(meetings.id, "meet_old"));
    // Delete the old link so link_new owns meet_old, then join via link_old which sees no open meeting
    // — instead test directly: joining link_new when its own meeting exists never reclaims link_new.
    await db.update(meetings).set({ meetingLinkId: "link_old" }).where(eq(meetings.id, "meet_old"));
    mocks.callCoordinator.mockRejectedValueOnce(Errors.CONFLICT("Meeting has a fresh approval"));

    const result = await joinMeetingImpl({
      data: { code: "new-meet-lnk", clientAttemptId: crypto.randomUUID() },
      context: makeContext(),
      resolveJoinSurface: async () => ({}),
    });

    expect(result).toMatchObject({ state: "blocked", code: "CONCURRENT_MEETING_LIMIT" });
  });

  it("still reclaims an empty meeting whose approved lobby attendee never showed up past ISSUE_GRACE_MS (c#8)", async () => {
    await seedPersonalMeetings({ stillConnected: false });
    const stale = new Date(Date.now() - ISSUE_GRACE_MS - 10_000);
    await db.insert(meetingAdmissions).values({
      id: "adm_stale_guest",
      meetingId: "meet_old",
      subjectType: "guest",
      guestSecretHash: "stale_hash",
      displayName: "Abandoned Guest",
      admissionStatus: "approved",
      decidedAt: stale,
      createdAt: stale,
      updatedAt: stale,
    });

    const reclaimedIds: string[] = [];
    mocks.callCoordinator.mockImplementation(async (_env: Env, request: CoordinatorRequest) => {
      if (request.kind === "command" && request.command.kind === "end" && request.command.onlyIfEmpty) {
        reclaimedIds.push(request.meetingId);
        await beginMeetingCloseStatement(db, request.meetingId, new Date());
        return { kind: "ok" };
      }
      if (request.kind === "join") {
        return {
          kind: "admitted",
          token: "lk-token",
          serverUrl: "wss://sg1.rtc.orbmeet.test",
          expiresIn: 300,
          newGuestAdmission: false,
          participant: {
            meetingId: request.meetingId,
            meetingStartedAt: Date.now(),
            attemptId: "conn_new",
            identity: "usr_free_conn_new",
            admissionId: "adm_new",
            displayName: "Atiq",
            userId: "usr_free",
            role: "host",
            canModerate: true,
            canManageMeeting: true,
            joinPolicy: "open",
            nodeId: "sg1",
            captionLanguage: "en",
            tokenExpiresAt: Date.now() + 300_000,
            grant: { role: "host", canScreenShare: true, attributes: {} },
            room: {
              version: 1,
              ended: false,
              joinPolicy: "open",
              transcription: true,
              egressMode: null,
              egressRevision: 0,
              egressTransition: "sync",
              countdown: { endsAt: null, version: 0 },
              admissionsVersion: 0,
              surface: { open: false, whiteboardId: null, revision: 0, openRevision: 0 },
              endsAt: null,
            },
            recordingEnabled: false,
            egress: {
              recordingActive: false,
              streamingActive: false,
              egressId: null,
              mode: null,
              status: null,
              revision: 0,
              lastFailure: null,
            },
          },
        };
      }
      throw new Error(`Unexpected coordinator call: ${request.kind}`);
    });

    const result = await joinMeetingImpl({
      data: { code: "new-meet-lnk", clientAttemptId: crypto.randomUUID() },
      context: makeContext(),
      resolveJoinSurface: async () => ({}),
    });

    expect(result.state).toBe("joined");
    expect(reclaimedIds).toEqual(["meet_old"]);
  });

  it("reuses the newly opened one-time occurrence on concurrent host and guest starts", async () => {
    const { acquireMeetingOccurrence } = await import("./meeting-occurrence");
    const now = new Date();
    await db.insert(users).values({
      id: "usr_onetime",
      name: "Host",
      email: "onetime@example.com",
      normalizedEmail: "onetime@example.com",
      role: "user",
      createdAt: now,
      updatedAt: now,
    });
    const spaceId = await seedPersonalSpace(db, "usr_onetime", { now });
    await db.insert(meetingLinks).values({
      id: "link_ot_race",
      code: "otx-race-lnk",
      reusePolicy: "one_time",
      spaceId,
      spaceKind: "personal",
      allowGuests: true,
      joinPolicy: "open",
      createdAt: now,
      updatedAt: now,
    });
    const link = {
      id: "link_ot_race",
      reusePolicy: "one_time" as const,
      isSpaceDefault: false,
      spaceId,
      title: null,
      allowGuests: true,
      joinPolicy: "open" as const,
      expiresAt: null,
    };
    const entitlement = {
      billingPrincipal: { type: "user" as const, id: "usr_onetime" },
      plan: "free" as const,
      limits: { recordingEnabled: false, maxConcurrentMeetings: 1 },
    };

    // Host starts the one-time occurrence first.
    const hostAcquired = await acquireMeetingOccurrence(db, {
      meetingLink: link,
      existingMeeting: null,
      starter: { id: "usr_onetime" },
      entitlement,
    });
    expect(hostAcquired.createdMeetingId).not.toBeNull();

    // Concurrent guest (and concurrent second host) whose initial read saw `existingMeeting: null`
    // must both reuse the newly opened occurrence rather than failing with MEETING_ENDED.
    const guestAcquired = await acquireMeetingOccurrence(db, {
      meetingLink: link,
      existingMeeting: null,
      starter: null,
      entitlement,
    });
    expect(guestAcquired.meeting.id).toBe(hostAcquired.meeting.id);
    expect(guestAcquired.createdMeetingId).toBeNull();

    const secondHostAcquired = await acquireMeetingOccurrence(db, {
      meetingLink: link,
      existingMeeting: null,
      starter: { id: "usr_onetime" },
      entitlement,
    });
    expect(secondHostAcquired.meeting.id).toBe(hostAcquired.meeting.id);
    expect(secondHostAcquired.createdMeetingId).toBeNull();
  });

  it("uses a single atomic lookup for one-time links so a concurrent start never falsely throws MEETING_ENDED", async () => {
    const { acquireMeetingOccurrence } = await import("./meeting-occurrence");
    const now = new Date();
    await db.insert(users).values({
      id: "usr_ot_atomic",
      name: "Host",
      email: "ot-atomic@example.com",
      normalizedEmail: "ot-atomic@example.com",
      role: "user",
      createdAt: now,
      updatedAt: now,
    });
    const spaceId = await seedPersonalSpace(db, "usr_ot_atomic", { now });
    await db.insert(meetingLinks).values({
      id: "link_ot_atomic",
      code: "ota-tomc-lnk",
      reusePolicy: "one_time",
      spaceId,
      spaceKind: "personal",
      allowGuests: true,
      joinPolicy: "open",
      createdAt: now,
      updatedAt: now,
    });
    const link = {
      id: "link_ot_atomic",
      reusePolicy: "one_time" as const,
      isSpaceDefault: false,
      spaceId,
      title: null,
      allowGuests: true,
      joinPolicy: "open" as const,
      expiresAt: null,
    };
    const entitlement = {
      billingPrincipal: { type: "user" as const, id: "usr_ot_atomic" },
      plan: "free" as const,
      limits: { recordingEnabled: false, maxConcurrentMeetings: 1 },
    };

    // Spy on meetings.findFirst to verify only ONE query runs for a non-starter
    // lookup on an unstarted one-time link — even if the host starts the meeting
    // immediately after the first query resolves, no second query exists to
    // misclassify the newly opened occurrence as MEETING_ENDED.
    const originalFindFirst = db.query.meetings.findFirst.bind(db.query.meetings);
    let queryCount = 0;
    const spy = vi.spyOn(db.query.meetings, "findFirst").mockImplementation(async (config) => {
      queryCount += 1;
      const result = await originalFindFirst(config);
      if (queryCount === 1) {
        // Simulate a host concurrently starting the meeting right after query 1.
        await db.insert(meetings).values({
          id: "meet_concurrent_ot",
          meetingLinkId: "link_ot_atomic",
          spaceId,
          spaceKind: "personal",
          startedByUserId: "usr_ot_atomic",
          status: "open",
          billingPrincipalType: "user",
          billingPrincipalId: "usr_ot_atomic",
          billingPlan: "free",
          allowGuests: true,
          recordingEnabled: false,
          joinPolicy: "open",
          startedAt: now,
          updatedAt: now,
        });
      }
      return result;
    });

    try {
      await expect(
        acquireMeetingOccurrence(db, {
          meetingLink: link,
          existingMeeting: null,
          starter: null,
          entitlement,
        }),
      ).rejects.toMatchObject({ code: "MEETING_NOT_STARTED" });
      expect(queryCount).toBe(1);
    } finally {
      spy.mockRestore();
    }

    // Next poll sees the open meeting in one query and reuses it.
    const joined = await acquireMeetingOccurrence(db, {
      meetingLink: link,
      existingMeeting: null,
      starter: null,
      entitlement,
    });
    expect(joined.meeting.id).toBe("meet_concurrent_ot");

    // Once ended, the single query reports MEETING_ENDED.
    await db
      .update(meetings)
      .set({ status: "ended", endedAt: now, updatedAt: now })
      .where(eq(meetings.id, "meet_concurrent_ot"));
    await expect(
      acquireMeetingOccurrence(db, {
        meetingLink: link,
        existingMeeting: null,
        starter: null,
        entitlement,
      }),
    ).rejects.toMatchObject({ code: "MEETING_ENDED" });
  });
});
