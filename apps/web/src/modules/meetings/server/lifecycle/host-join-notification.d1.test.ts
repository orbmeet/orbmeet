import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import {
  emailSuppressions,
  meetingLinks,
  meetings,
  meetingSchedules,
  spaceDefaultMeetingLinks,
  users,
} from "@orbmeet/db/schema";
import type { RequestFnContext } from "@/app/bootstrap/middleware";
import type { SessionUser } from "@/modules/identity/contract/auth/session-user";
import { createTestDb, type TestDb } from "@/test/db";
import { seedPersonalSpace, seedSharedSpace } from "@/test/fixtures";
import type { JoinReply } from "../runtime/api";

const mocks = vi.hoisted(() => ({
  deliverEmail: vi.fn(),
  callCoordinator: vi.fn(),
}));

vi.mock("@/platform/email/delivery", async (original) => ({
  ...(await original<typeof import("@/platform/email/delivery")>()),
  deliverEmail: mocks.deliverEmail,
}));

vi.mock("../runtime/client.server", async (original) => ({
  ...(await original<typeof import("../runtime/client.server")>()),
  callCoordinator: mocks.callCoordinator,
}));

import {
  buildHostJoinEmail,
  HOST_JOIN_NOTIFICATION_COOLDOWN_MS,
  notifyHostOfMeetingJoin,
} from "./host-join-notification.server";
import { joinMeetingImpl } from "./join.server";

let db: TestDb;
const BASE_NOW = new Date("2026-08-01T10:00:00.000Z");

function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    APP_URL: "https://orbmeet.test",
    ENVIRONMENT: "test",
    AUTH_SECRET: "x".repeat(32),
    EMAIL: { send: vi.fn() },
    EMAIL_FROM_ADDRESS: "Orb Meet <noreply@orbmeet.test>",
    ...overrides,
  } as unknown as Env;
}

function makeSessionUser(id: string, name: string, email: string): SessionUser {
  return {
    id,
    name,
    email,
    image: null,
    timeZone: null,
    appearance: "system",
    notifyOnMeetingJoin: true,
    plan: "free",
    role: "user",
    subscriptionStatus: null,
    hasManagedSubscription: false,
  };
}

function makeExecutionCtx(): { ctx: ExecutionContext; flush: () => Promise<void> } {
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil: (promise: Promise<unknown>) => {
      pending.push(promise);
    },
  } as unknown as ExecutionContext;
  return {
    ctx,
    flush: async () => {
      await Promise.all(pending);
    },
  };
}

function admittedReply(input: { meetingId: string; userId: string; displayName: string; role: "host" | "attendee" }): JoinReply {
  return {
    kind: "admitted",
    token: "lk_token",
    expiresIn: 300,
    serverUrl: "wss://lk.test",
    newGuestAdmission: false,
    participant: {
      meetingId: input.meetingId,
      meetingStartedAt: Date.now(),
      admissionId: "adm_1",
      attemptId: "conn_1",
      identity: `${input.userId}_conn_1`,
      displayName: input.displayName,
      userId: input.userId,
      role: input.role,
      canModerate: input.role === "host",
      canManageMeeting: input.role === "host",
      joinPolicy: "open",
      recordingEnabled: false,
      captionLanguage: "en",
      nodeId: "node_1",
      tokenExpiresAt: Date.now() + 300_000,
      grant: { role: input.role, canScreenShare: true, attributes: {} },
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

async function seedUser(input: {
  id: string;
  name: string;
  email: string;
  notifyOnMeetingJoin?: boolean;
  deletionStartedAt?: Date | null;
}) {
  await db.insert(users).values({
    id: input.id,
    name: input.name,
    email: input.email,
    normalizedEmail: input.email.toLowerCase(),
    role: "user",
    notifyOnMeetingJoin: input.notifyOnMeetingJoin ?? true,
    deletionStartedAt: input.deletionStartedAt ?? null,
    createdAt: BASE_NOW,
    updatedAt: BASE_NOW,
  });
}

beforeEach(async () => {
  db = await createTestDb();
  mocks.deliverEmail.mockReset();
  mocks.deliverEmail.mockResolvedValue({
    accepted: true,
    retryable: false,
    failure: null,
    suppression: null,
    code: null,
    error: null,
  });
  mocks.callCoordinator.mockReset();
});

describe("buildHostJoinEmail", () => {
  it("formats personal waiting emails for guests and signed-in visitors", () => {
    const guestMail = buildHostJoinEmail({
      reason: "personal_host",
      code: "abc-defg-hij",
      appUrl: "https://orbmeet.com/",
      title: "Office Hours",
      joinerName: "Sam",
      joinerIsGuest: true,
    });
    expect(guestMail.subject).toBe("Sam is waiting in Office Hours");
    expect(guestMail.html).toContain("<strong>Sam</strong> (guest)");
    expect(guestMail.html).toContain("https://orbmeet.com/abc-defg-hij");
    expect(guestMail.html).toContain("https://orbmeet.com/settings#settings-meetings");
    expect(guestMail.text).toContain("Sam (guest) is waiting for you to start Office Hours.");

    const defaultGuestMail = buildHostJoinEmail({
      reason: "personal_host",
      code: "abc-defg-hij",
      appUrl: "https://orbmeet.com",
      title: null,
      joinerName: "A guest",
      joinerIsGuest: true,
    });
    expect(defaultGuestMail.subject).toBe("A guest is waiting in your meeting");
    expect(defaultGuestMail.html).not.toContain("(guest)");
  });

  it("formats shared Space emails for admins and schedule organizers", () => {
    const adminMail = buildHostJoinEmail({
      reason: "space_admin",
      code: "abc-defg-hij",
      appUrl: "https://orbmeet.com",
      title: "Design Sync",
      spaceName: "Product",
      joinerName: "Maya",
      joinerIsGuest: false,
    });
    expect(adminMail.subject).toBe("Maya joined Design Sync in Product");
    expect(adminMail.html).toContain("you host meetings in Product");

    const organizerMail = buildHostJoinEmail({
      reason: "schedule_organizer",
      code: "abc-defg-hij",
      appUrl: "https://orbmeet.com",
      title: "Product",
      spaceName: "Product",
      joinerName: "Maya",
      joinerIsGuest: false,
    });
    expect(organizerMail.subject).toBe("Maya joined Product");
    expect(organizerMail.html).toContain("you organized this meeting");
  });
});

describe("notifyHostOfMeetingJoin (personal links)", () => {
  async function seedPersonalLink(options: {
    allowGuests?: boolean;
    joinPolicy?: "open" | "approval_required" | "closed";
    title?: string | null;
    notifyOnMeetingJoin?: boolean;
    reusePolicy?: "reusable" | "one_time";
  } = {}) {
    await seedUser({
      id: "usr_host",
      name: "Atiq",
      email: "atiq@example.com",
      notifyOnMeetingJoin: options.notifyOnMeetingJoin ?? true,
    });
    const spaceId = await seedPersonalSpace(db, "usr_host", { now: BASE_NOW });
    await db.insert(meetingLinks).values({
      id: "link_personal",
      code: "abc-defg-hij",
      reusePolicy: options.reusePolicy ?? "reusable",
      spaceId,
      spaceKind: "personal",
      title: options.title ?? null,
      allowGuests: options.allowGuests ?? true,
      joinPolicy: options.joinPolicy ?? "open",
      createdAt: BASE_NOW,
      updatedAt: BASE_NOW,
    });
    return { spaceId };
  }

  it("emails the host once within the cooldown window and again after cooldown expires", async () => {
    await seedPersonalLink({ title: "1:1 Room" });
    const env = makeEnv();

    const first = await notifyHostOfMeetingJoin(
      db,
      env,
      {
        kind: "personal_waiting",
        meetingLinkId: "link_personal",
        reusePolicy: "reusable",
        code: "abc-defg-hij",
        ownerUserId: "usr_host",
        title: "1:1 Room",
        joinPolicy: "open",
        joinerName: "Alex",
        joinerIsGuest: true,
      },
      BASE_NOW,
    );
    expect(first).toBe(1);
    expect(mocks.deliverEmail).toHaveBeenCalledTimes(1);
    expect(mocks.deliverEmail).toHaveBeenCalledWith(
      env.EMAIL,
      expect.objectContaining({
        to: "atiq@example.com",
        subject: "Alex is waiting in 1:1 Room",
        headers: { "Auto-Submitted": "auto-generated" },
      }),
    );

    // Polling 5 seconds later is suppressed by the cooldown.
    const poll = await notifyHostOfMeetingJoin(
      db,
      env,
      {
        kind: "personal_waiting",
        meetingLinkId: "link_personal",
        reusePolicy: "reusable",
        code: "abc-defg-hij",
        ownerUserId: "usr_host",
        title: "1:1 Room",
        joinPolicy: "open",
        joinerName: "Alex",
        joinerIsGuest: true,
      },
      new Date(BASE_NOW.getTime() + 5_000),
    );
    expect(poll).toBe(0);
    expect(mocks.deliverEmail).toHaveBeenCalledTimes(1);

    // After the cooldown elapses, a new arrival emails again.
    const later = await notifyHostOfMeetingJoin(
      db,
      env,
      {
        kind: "personal_waiting",
        meetingLinkId: "link_personal",
        reusePolicy: "reusable",
        code: "abc-defg-hij",
        ownerUserId: "usr_host",
        title: "1:1 Room",
        joinPolicy: "open",
        joinerName: "Jordan",
        joinerIsGuest: true,
      },
      new Date(BASE_NOW.getTime() + HOST_JOIN_NOTIFICATION_COOLDOWN_MS),
    );
    expect(later).toBe(1);
    expect(mocks.deliverEmail).toHaveBeenCalledTimes(2);
  });

  it("skips sending when the host opted out, email is suppressed, link is closed, or meeting already opened", async () => {
    const { spaceId } = await seedPersonalLink({ notifyOnMeetingJoin: false });
    const env = makeEnv();

    const optedOut = await notifyHostOfMeetingJoin(
      db,
      env,
      {
        kind: "personal_waiting",
        meetingLinkId: "link_personal",
        reusePolicy: "reusable",
        code: "abc-defg-hij",
        ownerUserId: "usr_host",
        title: null,
        joinPolicy: "open",
        joinerName: "Alex",
        joinerIsGuest: true,
      },
      BASE_NOW,
    );
    expect(optedOut).toBe(0);

    // Re-enable preference, but suppress the email address.
    await db.update(users).set({ notifyOnMeetingJoin: true }).where(eq(users.id, "usr_host"));
    await db.insert(emailSuppressions).values({
      normalizedEmail: "atiq@example.com",
      reason: "bounced",
      createdAt: BASE_NOW,
    });
    const suppressed = await notifyHostOfMeetingJoin(
      db,
      env,
      {
        kind: "personal_waiting",
        meetingLinkId: "link_personal",
        reusePolicy: "reusable",
        code: "abc-defg-hij",
        ownerUserId: "usr_host",
        title: null,
        joinPolicy: "open",
        joinerName: "Alex",
        joinerIsGuest: true,
      },
      BASE_NOW,
    );
    expect(suppressed).toBe(0);

    // Clear suppression, test closed link policy.
    await db
      .delete(emailSuppressions)
      .where(eq(emailSuppressions.normalizedEmail, "atiq@example.com"));
    const closed = await notifyHostOfMeetingJoin(
      db,
      env,
      {
        kind: "personal_waiting",
        meetingLinkId: "link_personal",
        reusePolicy: "reusable",
        code: "abc-defg-hij",
        ownerUserId: "usr_host",
        title: null,
        joinPolicy: "closed",
        joinerName: "Alex",
        joinerIsGuest: true,
      },
      BASE_NOW,
    );
    expect(closed).toBe(0);

    // Open a meeting before the notification claims the link: stale waiting email is skipped.
    await db.insert(meetings).values({
      id: "meet_open",
      meetingLinkId: "link_personal",
      spaceId,
      spaceKind: "personal",
      title: null,
      startedByUserId: "usr_host",
      status: "open",
      billingPrincipalType: "user",
      billingPrincipalId: "usr_host",
      billingPlan: "free",
      allowGuests: true,
      recordingEnabled: false,
      joinPolicy: "open",
      startedAt: BASE_NOW,
      updatedAt: BASE_NOW,
    });
    const race = await notifyHostOfMeetingJoin(
      db,
      env,
      {
        kind: "personal_waiting",
        meetingLinkId: "link_personal",
        reusePolicy: "reusable",
        code: "abc-defg-hij",
        ownerUserId: "usr_host",
        title: null,
        joinPolicy: "open",
        joinerName: "Alex",
        joinerIsGuest: true,
      },
      BASE_NOW,
    );
    expect(race).toBe(0);
    expect(mocks.deliverEmail).not.toHaveBeenCalled();
  });

  it("picks up an upcoming claimable schedule title on a reusable personal link", async () => {
    const { spaceId } = await seedPersonalLink({ title: null });
    await db.insert(meetingSchedules).values({
      id: "sched_1",
      meetingLinkId: "link_personal",
      organizerUserId: "usr_host",
      spaceId,
      title: "Architecture Review",
      joinPolicy: "open",
      startsAt: new Date(BASE_NOW.getTime() + 5 * 60_000),
      endsAt: new Date(BASE_NOW.getTime() + 35 * 60_000),
      timeZone: "UTC",
      createdAt: BASE_NOW,
      updatedAt: BASE_NOW,
    });

    const sent = await notifyHostOfMeetingJoin(
      db,
      makeEnv(),
      {
        kind: "personal_waiting",
        meetingLinkId: "link_personal",
        reusePolicy: "reusable",
        code: "abc-defg-hij",
        ownerUserId: "usr_host",
        title: null,
        joinPolicy: "open",
        joinerName: "Guest User",
        joinerIsGuest: true,
      },
      BASE_NOW,
    );
    expect(sent).toBe(1);
    expect(mocks.deliverEmail).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        subject: "Guest User is waiting in Architecture Review",
      }),
    );
  });

  it("records local suppression when the email provider reports a bounce", async () => {
    await seedPersonalLink();
    mocks.deliverEmail.mockResolvedValue({
      accepted: false,
      retryable: false,
      failure: "recipient",
      suppression: "bounced",
      code: "E_DELIVERY_FAILED",
      error: "bounced",
    });

    const sent = await notifyHostOfMeetingJoin(
      db,
      makeEnv(),
      {
        kind: "personal_waiting",
        meetingLinkId: "link_personal",
        reusePolicy: "reusable",
        code: "abc-defg-hij",
        ownerUserId: "usr_host",
        title: null,
        joinPolicy: "open",
        joinerName: "Alex",
        joinerIsGuest: true,
      },
      BASE_NOW,
    );
    expect(sent).toBe(0);
    const rows = await db.select().from(emailSuppressions);
    expect(rows).toMatchObject([
      { normalizedEmail: "atiq@example.com", reason: "bounced", providerCode: "E_DELIVERY_FAILED" },
    ]);
  });

  it("triggers through joinMeetingImpl for guests on guest-enabled links, resets cooldown when host starts, and skips guest-disabled links", async () => {
    await seedPersonalLink({ allowGuests: true, title: "Atiq's Room" });
    const env = makeEnv();
    const { ctx, flush } = makeExecutionCtx();

    const guestResult = await joinMeetingImpl({
      data: {
        code: "abc-defg-hij",
        displayName: "Visiting Guest",
        clientAttemptId: "attempt_1",
      },
      context: {
        env,
        db,
        executionCtx: ctx,
        clientIP: "198.51.100.1",
        clientNetwork: "198.51.100.1",
        user: null,
      } satisfies RequestFnContext,
      resolveJoinSurface: async () => ({}),
    });
    expect(guestResult).toEqual({
      state: "waiting",
      reason: "meeting-start",
      message: "Meeting hasn't started yet.",
    });
    await flush();
    expect(mocks.deliverEmail).toHaveBeenCalledTimes(1);
    expect(mocks.deliverEmail).toHaveBeenCalledWith(
      env.EMAIL,
      expect.objectContaining({
        to: "atiq@example.com",
        subject: "Visiting Guest is waiting in Atiq's Room",
      }),
    );

    const [notifiedLink] = await db.select().from(meetingLinks).where(eq(meetingLinks.id, "link_personal"));
    expect(notifiedLink?.hostNotifiedAt).not.toBeNull();

    // Host starts the meeting: hostNotifiedAt is cleared so future sessions can notify immediately.
    mocks.callCoordinator.mockResolvedValueOnce(
      admittedReply({ meetingId: "meet_started", userId: "usr_host", displayName: "Atiq", role: "host" }),
    );
    const hostResult = await joinMeetingImpl({
      data: {
        code: "abc-defg-hij",
        displayName: "Atiq",
        clientAttemptId: "attempt_host",
      },
      context: {
        env,
        db,
        executionCtx: ctx,
        clientIP: "198.51.100.2",
        clientNetwork: "198.51.100.2",
        user: makeSessionUser("usr_host", "Atiq", "atiq@example.com"),
      } satisfies RequestFnContext,
      resolveJoinSurface: async () => ({}),
    });
    expect(hostResult.state).toBe("joined");

    const [clearedLink] = await db.select().from(meetingLinks).where(eq(meetingLinks.id, "link_personal"));
    expect(clearedLink?.hostNotifiedAt).toBeNull();

    // Close the meeting, disable guests, and verify a guest cannot trigger an email.
    await db
      .update(meetings)
      .set({ status: "ended", endedAt: new Date() })
      .where(eq(meetings.meetingLinkId, "link_personal"));
    await db.update(meetingLinks).set({ allowGuests: false }).where(eq(meetingLinks.id, "link_personal"));

    const { ctx: ctx2, flush: flush2 } = makeExecutionCtx();
    await joinMeetingImpl({
      data: {
        code: "abc-defg-hij",
        displayName: "Blocked Guest",
        clientAttemptId: "attempt_2",
      },
      context: {
        env,
        db,
        executionCtx: ctx2,
        clientIP: "198.51.100.3",
        clientNetwork: "198.51.100.3",
        user: null,
      } satisfies RequestFnContext,
      resolveJoinSurface: async () => ({}),
    });
    await flush2();
    expect(mocks.deliverEmail).toHaveBeenCalledTimes(1);
  });
});

describe("notifyHostOfMeetingJoin (shared Spaces)", () => {
  async function seedSharedSpaceLink(options: {
    admin2Notify?: boolean;
    organizerNotify?: boolean;
  } = {}) {
    await seedUser({ id: "usr_owner", name: "Owner", email: "owner@example.com" });
    await seedUser({
      id: "usr_admin2",
      name: "Admin Two",
      email: "admin2@example.com",
      notifyOnMeetingJoin: options.admin2Notify ?? true,
    });
    await seedUser({
      id: "usr_member1",
      name: "Member One",
      email: "member1@example.com",
      notifyOnMeetingJoin: options.organizerNotify ?? true,
    });
    await seedUser({ id: "usr_member2", name: "Member Two", email: "member2@example.com" });
    await seedUser({ id: "usr_outsider", name: "Outsider", email: "outsider@example.com" });

    await seedSharedSpace(db, {
      id: "spc_team",
      name: "Design Team",
      ownerUserId: "usr_owner",
      now: BASE_NOW,
      members: [
        { userId: "usr_owner", role: "owner" },
        { userId: "usr_admin2", role: "admin" },
        { userId: "usr_member1", role: "member" },
        { userId: "usr_member2", role: "member" },
      ],
    });

    await db.insert(meetingLinks).values({
      id: "link_space",
      code: "spc-team-lnk",
      reusePolicy: "reusable",
      spaceId: "spc_team",
      spaceKind: "shared",
      title: null,
      allowGuests: false,
      joinPolicy: "open",
      createdAt: BASE_NOW,
      updatedAt: BASE_NOW,
    });
    await db.insert(spaceDefaultMeetingLinks).values({
      spaceId: "spc_team",
      spaceKind: "shared",
      meetingLinkId: "link_space",
      linkReusePolicy: "reusable",
    });
  }

  it("emails opted-in Space admins when a regular member starts an ad-hoc Space meeting, and skips when an admin starts", async () => {
    await seedSharedSpaceLink({ admin2Notify: false });
    const env = makeEnv();
    const { ctx, flush } = makeExecutionCtx();

    mocks.callCoordinator.mockResolvedValueOnce(
      admittedReply({ meetingId: "meet_space_1", userId: "usr_member1", displayName: "Member One", role: "host" }),
    );
    const result = await joinMeetingImpl({
      data: {
        code: "spc-team-lnk",
        displayName: "Member One",
        clientAttemptId: "attempt_m1",
      },
      context: {
        env,
        db,
        executionCtx: ctx,
        clientIP: "198.51.100.10",
        clientNetwork: "198.51.100.10",
        user: makeSessionUser("usr_member1", "Member One", "member1@example.com"),
      } satisfies RequestFnContext,
      resolveJoinSurface: async () => ({}),
    });
    expect(result.state).toBe("joined");
    await flush();

    // Only usr_owner gets emailed (usr_admin2 opted out).
    expect(mocks.deliverEmail).toHaveBeenCalledTimes(1);
    expect(mocks.deliverEmail).toHaveBeenCalledWith(
      env.EMAIL,
      expect.objectContaining({
        to: "owner@example.com",
        subject: "Member One joined Design Team",
      }),
    );

    // An admin starting a meeting sends no email.
    const adminSent = await notifyHostOfMeetingJoin(
      db,
      env,
      {
        kind: "shared_started",
        meetingId: "meet_admin_started",
        meetingLinkId: "link_space",
        code: "spc-team-lnk",
        spaceId: "spc_team",
        spaceName: "Design Team",
        ownerUserId: "usr_owner",
        organizerUserId: null,
        starterUserId: "usr_owner",
        title: null,
        joinerName: "Owner",
      },
      new Date(BASE_NOW.getTime() + HOST_JOIN_NOTIFICATION_COOLDOWN_MS),
    );
    expect(adminSent).toBe(0);
  });

  it("emails the schedule organizer when another member starts their scheduled Space meeting, and respects organizer opt-out", async () => {
    await seedSharedSpaceLink({ organizerNotify: true });
    const env = makeEnv();
    await db.insert(meetings).values({
      id: "meet_sched_1",
      meetingLinkId: "link_space",
      spaceId: "spc_team",
      spaceKind: "shared",
      title: "Critique",
      startedByUserId: "usr_member2",
      organizerUserId: "usr_member1",
      status: "open",
      billingPrincipalType: "user",
      billingPrincipalId: "usr_owner",
      billingPlan: "free",
      allowGuests: false,
      recordingEnabled: false,
      joinPolicy: "open",
      startedAt: BASE_NOW,
      updatedAt: BASE_NOW,
    });

    // Member Two starts Member One's scheduled meeting → notifies Member One only.
    const sent = await notifyHostOfMeetingJoin(
      db,
      env,
      {
        kind: "shared_started",
        meetingId: "meet_sched_1",
        meetingLinkId: "link_space",
        code: "spc-team-lnk",
        spaceId: "spc_team",
        spaceName: "Design Team",
        ownerUserId: "usr_owner",
        organizerUserId: "usr_member1",
        starterUserId: "usr_member2",
        title: "Critique",
        joinerName: "Member Two",
      },
      BASE_NOW,
    );
    expect(sent).toBe(1);
    expect(mocks.deliverEmail).toHaveBeenCalledTimes(1);
    expect(mocks.deliverEmail).toHaveBeenCalledWith(
      env.EMAIL,
      expect.objectContaining({
        to: "member1@example.com",
        subject: "Member Two joined Critique in Design Team",
      }),
    );

    // If the organizer starts it themselves, nobody is emailed.
    const selfStart = await notifyHostOfMeetingJoin(
      db,
      env,
      {
        kind: "shared_started",
        meetingId: "meet_sched_2",
        meetingLinkId: "link_space",
        code: "spc-team-lnk",
        spaceId: "spc_team",
        spaceName: "Design Team",
        ownerUserId: "usr_owner",
        organizerUserId: "usr_member1",
        starterUserId: "usr_member1",
        title: "Critique",
        joinerName: "Member One",
      },
      new Date(BASE_NOW.getTime() + HOST_JOIN_NOTIFICATION_COOLDOWN_MS),
    );
    expect(selfStart).toBe(0);

    // If the organizer opted out, do not fall back to Space admins.
    await db.update(users).set({ notifyOnMeetingJoin: false }).where(eq(users.id, "usr_member1"));
    const optedOut = await notifyHostOfMeetingJoin(
      db,
      env,
      {
        kind: "shared_started",
        meetingId: "meet_sched_3",
        meetingLinkId: "link_space",
        code: "spc-team-lnk",
        spaceId: "spc_team",
        spaceName: "Design Team",
        ownerUserId: "usr_owner",
        organizerUserId: "usr_member1",
        starterUserId: "usr_member2",
        title: "Critique",
        joinerName: "Member Two",
      },
      new Date(BASE_NOW.getTime() + HOST_JOIN_NOTIFICATION_COOLDOWN_MS * 2),
    );
    expect(optedOut).toBe(0);
  });

  it("notifies once per waiting tab, releases claim on retryable send failure, survives first-join failure, and scopes Space notifications per meeting", async () => {
    await seedSharedSpaceLink();
    const env = makeEnv();

    // 1. Personal link: one waiting guest tab polling across multiple cooldown windows sends only once.
    const personalSpaceId = await seedPersonalSpace(db, "usr_owner", { now: BASE_NOW });
    await db.insert(meetingLinks).values({
      id: "link_wait_once",
      code: "aaa-bbbb-ccc",
      reusePolicy: "reusable",
      spaceId: personalSpaceId,
      spaceKind: "personal",
      title: "Office Hours",
      allowGuests: true,
      joinPolicy: "open",
      createdAt: BASE_NOW,
      updatedAt: BASE_NOW,
    });

    // Transient provider failure releases cooldown so the next poll immediately retries.
    mocks.deliverEmail.mockResolvedValueOnce({
      accepted: false,
      retryable: true,
      failure: "transient",
      suppression: null,
      code: "E_TEMP",
      error: "temp",
    });
    const failedFirst = await notifyHostOfMeetingJoin(
      db,
      env,
      {
        kind: "personal_waiting",
        meetingLinkId: "link_wait_once",
        reusePolicy: "reusable",
        code: "aaa-bbbb-ccc",
        ownerUserId: "usr_owner",
        title: "Office Hours",
        joinPolicy: "open",
        joinerName: "Alex",
        joinerIsGuest: true,
        waitKey: "wait-tab-1",
      },
      BASE_NOW,
    );
    expect(failedFirst).toBe(0);

    const retryFiveSecondsLater = await notifyHostOfMeetingJoin(
      db,
      env,
      {
        kind: "personal_waiting",
        meetingLinkId: "link_wait_once",
        reusePolicy: "reusable",
        code: "aaa-bbbb-ccc",
        ownerUserId: "usr_owner",
        title: "Office Hours",
        joinPolicy: "open",
        joinerName: "Alex",
        joinerIsGuest: true,
        waitKey: "wait-tab-1",
      },
      new Date(BASE_NOW.getTime() + 5_000),
    );
    expect(retryFiveSecondsLater).toBe(1);

    // Same waiting tab still open 30 minutes later must NOT email again.
    const sameTabLater = await notifyHostOfMeetingJoin(
      db,
      env,
      {
        kind: "personal_waiting",
        meetingLinkId: "link_wait_once",
        reusePolicy: "reusable",
        code: "aaa-bbbb-ccc",
        ownerUserId: "usr_owner",
        title: "Office Hours",
        joinPolicy: "open",
        joinerName: "Alex",
        joinerIsGuest: true,
        waitKey: "wait-tab-1",
      },
      new Date(BASE_NOW.getTime() + HOST_JOIN_NOTIFICATION_COOLDOWN_MS * 2),
    );
    expect(sameTabLater).toBe(0);

    // 2. Shared Space: if the creating request fails before admission, the retry still notifies Space admins.
    mocks.deliverEmail.mockClear();
    mocks.callCoordinator.mockRejectedValueOnce(new Error("MEDIA_UNAVAILABLE"));
    const { ctx: ctxFail, flush: flushFail } = makeExecutionCtx();
    await expect(
      joinMeetingImpl({
        data: {
          code: "spc-team-lnk",
          displayName: "Member One",
          clientAttemptId: "attempt_fail_1",
        },
        context: {
          env,
          db,
          executionCtx: ctxFail,
          clientIP: "198.51.100.11",
          clientNetwork: "198.51.100.11",
          user: makeSessionUser("usr_member1", "Member One", "member1@example.com"),
        } satisfies RequestFnContext,
        resolveJoinSurface: async () => ({}),
      }),
    ).rejects.toThrow("MEDIA_UNAVAILABLE");
    await flushFail();
    expect(mocks.deliverEmail).not.toHaveBeenCalled();

    // Retry finds the open meeting already in D1 and notifies admins once.
    const [openSpaceMeeting] = await db.select().from(meetings).where(eq(meetings.meetingLinkId, "link_space"));
    expect(openSpaceMeeting).toBeDefined();
    mocks.callCoordinator.mockResolvedValueOnce(
      admittedReply({
        meetingId: openSpaceMeeting.id,
        userId: "usr_member1",
        displayName: "Member One",
        role: "host",
      }),
    );
    const { ctx: ctxRetry, flush: flushRetry } = makeExecutionCtx();
    const retryResult = await joinMeetingImpl({
      data: {
        code: "spc-team-lnk",
        displayName: "Member One",
        clientAttemptId: "attempt_fail_2",
      },
      context: {
        env,
        db,
        executionCtx: ctxRetry,
        clientIP: "198.51.100.11",
        clientNetwork: "198.51.100.11",
        user: makeSessionUser("usr_member1", "Member One", "member1@example.com"),
      } satisfies RequestFnContext,
      resolveJoinSurface: async () => ({}),
    });
    expect(retryResult.state).toBe("joined");
    await flushRetry();
    expect(mocks.deliverEmail).toHaveBeenCalledTimes(2);

    // 3. A second meeting 5 minutes later on the same Space link still notifies its organizer.
    const endedNow = new Date(Math.max(Date.now(), openSpaceMeeting.startedAt.getTime()) + 60_000);
    await db
      .update(meetings)
      .set({ status: "ended", endedAt: endedNow, updatedAt: endedNow })
      .where(eq(meetings.id, openSpaceMeeting.id));
    await db.insert(meetings).values({
      id: "meet_space_scheduled_next",
      meetingLinkId: "link_space",
      spaceId: "spc_team",
      spaceKind: "shared",
      title: "10am Standup",
      startedByUserId: "usr_member2",
      organizerUserId: "usr_member1",
      status: "open",
      billingPrincipalType: "user",
      billingPrincipalId: "usr_owner",
      billingPlan: "free",
      allowGuests: false,
      recordingEnabled: false,
      joinPolicy: "open",
      startedAt: new Date(BASE_NOW.getTime() + 5 * 60_000),
      updatedAt: new Date(BASE_NOW.getTime() + 5 * 60_000),
    });
    mocks.deliverEmail.mockClear();
    const organizerSent = await notifyHostOfMeetingJoin(
      db,
      env,
      {
        kind: "shared_started",
        meetingId: "meet_space_scheduled_next",
        meetingLinkId: "link_space",
        code: "spc-team-lnk",
        spaceId: "spc_team",
        spaceName: "Design Team",
        ownerUserId: "usr_owner",
        organizerUserId: "usr_member1",
        starterUserId: "usr_member2",
        title: "10am Standup",
        joinerName: "Member Two",
      },
      new Date(BASE_NOW.getTime() + 5 * 60_000),
    );
    expect(organizerSent).toBe(1);
    expect(mocks.deliverEmail).toHaveBeenCalledWith(
      env.EMAIL,
      expect.objectContaining({ to: "member1@example.com" }),
    );
  });

  it("never notifies Space admins when a non-member tries to join a shared Space link", async () => {
    await seedSharedSpaceLink();
    const env = makeEnv();
    const { ctx, flush } = makeExecutionCtx();

    const result = await joinMeetingImpl({
      data: {
        code: "spc-team-lnk",
        displayName: "Outsider",
        clientAttemptId: "attempt_out",
      },
      context: {
        env,
        db,
        executionCtx: ctx,
        clientIP: "198.51.100.99",
        clientNetwork: "198.51.100.99",
        user: makeSessionUser("usr_outsider", "Outsider", "outsider@example.com"),
      } satisfies RequestFnContext,
      resolveJoinSurface: async () => ({}),
    });
    expect(result).toEqual({
      state: "waiting",
      reason: "meeting-start",
      message: "Meeting hasn't started yet.",
    });
    await flush();
    expect(mocks.deliverEmail).not.toHaveBeenCalled();
  });
});
