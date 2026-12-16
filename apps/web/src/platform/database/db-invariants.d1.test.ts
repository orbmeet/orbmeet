import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import {
  meetingAdmissions,
  meetingConnections,
  meetingLinks,
  meetings,
  meetingScheduleAttendees,
  meetingScheduleNotifications,
  meetingSchedules,
  organizationMembers,
  organizations,
  spaceDefaultMeetingLinks,
  spaceMembers,
  users,
} from "@orbmeet/db/schema";
import { createTestDb, type TestDb } from "@/test/db";
import { seedPersonalSpace, seedSharedSpace } from "@/test/fixtures";
import { seedSubscription } from "@/test/billing";
import { immediateJobStep } from "@/test/jobs";
import { insertMeetingForLinkWithinLimit } from "@/modules/meetings/server/lifecycle/meeting-occurrence";
import { ingestDeepgramTranscripts } from "@/modules/transcripts/server/ingest";
import { indexMeetingContacts, rememberInvitedContacts } from "@/modules/contacts/server/contact-index";
import { removeOrganizationMember } from "@/modules/organizations/server/membership.server";
import { requestSpaceDeletion } from "@/workflows/space-deletion/request-deletion.server";
import { createSpaceImpl } from "@/modules/spaces/server/crud.server";
import { addMemberByEmailImpl, updateMemberRoleImpl } from "@/modules/spaces/server/membership.server";
import { getSpaceAccess } from "@/modules/spaces/server/helpers";
import { createMeetingScheduleRecord } from "@/modules/scheduling/server/schedule-create";
import { rescheduleMeetingScheduleRecord } from "@/modules/scheduling/server/schedule-mutations";
import { formatScheduledTime, runMeetingScheduleNotificationMaintenance } from "@/modules/scheduling/server/notifications.server";
import type { AuthFnContext } from "@/app/bootstrap/middleware";

const deliverEmailMock = vi.hoisted(() => vi.fn());

vi.mock("@/platform/email/delivery", async (original) => ({
  ...(await original<typeof import("@/platform/email/delivery")>()),
  deliverEmail: deliverEmailMock,
}));

let db: TestDb;
const BASE = new Date("2026-08-01T10:00:00.000Z");

function makeEnv(): Env {
  return {
    DB: {} as D1Database,
    APP_URL: "https://orbmeet.test",
    ENVIRONMENT: "test",
    AUTH_SECRET: "x".repeat(32),
    RATE_LIMITER: { limit: async () => ({ success: true }) },
    EMAIL: { send: vi.fn() },
    EMAIL_FROM_ADDRESS: "Orb Meet <noreply@orbmeet.test>",
  } as unknown as Env;
}

async function seedUser(id: string, name: string, email: string, deletionStartedAt: Date | null = null) {
  await db.insert(users).values({
    id,
    name,
    email,
    normalizedEmail: email.toLowerCase(),
    role: "user",
    deletionStartedAt,
    createdAt: BASE,
    updatedAt: BASE,
  });
}

function authCtx(userId: string, name: string, email: string): AuthFnContext {
  return {
    db,
    env: makeEnv(),
    executionCtx: undefined,
    clientIP: "198.51.100.1",
    clientNetwork: "198.51.100.1",
    authSessionId: `sess_${userId}`,
    user: {
      id: userId,
      name,
      email,
      image: null,
      timeZone: "UTC",
      appearance: "system",
      notifyOnMeetingJoin: true,
      plan: "pro",
      role: "user",
      subscriptionStatus: "active",
      hasManagedSubscription: false,
    },
  };
}

beforeEach(async () => {
  db = await createTestDb();
  deliverEmailMock.mockReset();
  deliverEmailMock.mockResolvedValue({
    accepted: true,
    retryable: false,
    failure: null,
    suppression: null,
    code: null,
    error: null,
  });
});

describe("D1 invariants, clock-skew safety, tombstones, and governance", () => {
  it("clamps transcript updatedAt under cross-isolate clock skew instead of failing CHECK", async () => {
    await seedUser("usr_host", "Host", "host@example.com");
    const spaceId = await seedPersonalSpace(db, "usr_host", { now: BASE });
    await db.insert(meetingLinks).values({
      id: "link_skew",
      code: "aaa-bbbb-ccc",
      reusePolicy: "reusable",
      spaceId,
      spaceKind: "personal",
      createdAt: BASE,
      updatedAt: BASE,
    });
    // Simulate a creating isolate 5 seconds ahead of the ingesting isolate.
    const futureStart = new Date(Date.now() + 5_000);
    await db.insert(meetings).values({
      id: "mtg_skew",
      meetingLinkId: "link_skew",
      spaceId,
      spaceKind: "personal",
      startedByUserId: "usr_host",
      status: "open",
      billingPrincipalType: "user",
      billingPrincipalId: "usr_host",
      billingPlan: "free",
      startedAt: futureStart,
      updatedAt: futureStart,
    });
    await db.insert(meetingAdmissions).values({
      id: "adm_skew",
      meetingId: "mtg_skew",
      subjectType: "user",
      subjectUserId: "usr_host",
      displayName: "Host",
      admissionStatus: "approved",
      decidedAt: futureStart,
      createdAt: futureStart,
      updatedAt: futureStart,
    });
    await db.insert(meetingConnections).values({
      id: "conn_skew",
      meetingId: "mtg_skew",
      admissionId: "adm_skew",
      userId: "usr_host",
      role: "host",
      livekitIdentity: "usr_host_conn_skew",
      connectionStatus: "live",
      tokenIssuedAt: futureStart,
      connectedAt: futureStart,
      createdAt: futureStart,
      updatedAt: futureStart,
    });

    const result = await ingestDeepgramTranscripts(db, makeEnv(), {
      meetingId: "mtg_skew",
      participantIdentity: "usr_host_conn_skew",
      segments: [{ segmentId: "seg_1", text: "Hello across skew", startedAt: Date.now() }],
    });
    expect(result.submitted).toBe(1);
  });

  it("clamps meeting_links timestamps under clock skew and preserves rescheduled expiresAt", async () => {
    await seedUser("usr_host", "Host", "host@example.com");
    const spaceId = await seedPersonalSpace(db, "usr_host", { now: BASE });
    const createdAt = new Date("2026-08-01T10:00:05.000Z");
    const rescheduledExpiry = new Date("2026-08-01T12:00:00.000Z");
    await db.insert(meetingLinks).values({
      id: "link_ot",
      code: "bbb-cccc-ddd",
      reusePolicy: "one_time",
      spaceId,
      spaceKind: "personal",
      expiresAt: rescheduledExpiry,
      createdAt,
      updatedAt: createdAt,
    });

    const inserted = await insertMeetingForLinkWithinLimit(db, {
      meetingId: "mtg_skew_link",
      meetingLinkId: "link_ot",
      title: "Skewed Start",
      startedByUserId: "usr_host",
      billingPrincipal: { type: "user", id: "usr_host" },
      billingPlan: "free",
      spaceId,
      spaceKind: "personal",
      allowGuests: true,
      recordingEnabled: false,
      joinPolicy: "open",
      // 3 seconds behind link.createdAt (cross-isolate skew)
      startedAt: new Date("2026-08-01T10:00:02.000Z"),
      maxConcurrentMeetings: null,
      requireLinkUnused: true,
    });
    expect(inserted).toBe(true);

    const link = await db.query.meetingLinks.findFirst({ where: { id: "link_ot" } });
    expect(link?.expiresAt?.toISOString()).toBe(rescheduledExpiry.toISOString());
    expect(link!.lastUsedAt!.getTime()).toBeGreaterThanOrEqual(createdAt.getTime());
  });

  it("indexes meeting contacts safely when user_contacts.created_at is newer than meeting.endedAt", async () => {
    await seedUser("usr_host", "Host", "host@example.com");
    await seedUser("usr_bob", "Bob", "bob@example.com");
    const spaceId = await seedPersonalSpace(db, "usr_host", { now: BASE });
    await db.insert(meetingLinks).values({
      id: "link_contacts",
      code: "ccc-dddd-eee",
      reusePolicy: "reusable",
      spaceId,
      spaceKind: "personal",
      createdAt: BASE,
      updatedAt: BASE,
    });
    const endedAt = new Date("2026-08-01T10:00:00.000Z");
    await db.insert(meetings).values({
      id: "mtg_old",
      meetingLinkId: "link_contacts",
      spaceId,
      spaceKind: "personal",
      startedByUserId: "usr_host",
      status: "ended",
      billingPrincipalType: "user",
      billingPrincipalId: "usr_host",
      billingPlan: "free",
      startedAt: new Date("2026-08-01T09:30:00.000Z"),
      endedAt,
      updatedAt: endedAt,
    });
    await db.insert(meetingAdmissions).values({
      id: "adm_bob",
      meetingId: "mtg_old",
      subjectType: "user",
      subjectUserId: "usr_bob",
      displayName: "Bob",
      admissionStatus: "approved",
      decidedAt: endedAt,
      createdAt: endedAt,
      updatedAt: endedAt,
    });
    await db.insert(meetingConnections).values({
      id: "conn_bob",
      meetingId: "mtg_old",
      admissionId: "adm_bob",
      userId: "usr_bob",
      role: "attendee",
      livekitIdentity: "usr_bob_conn_bob",
      connectionStatus: "ended",
      tokenIssuedAt: endedAt,
      connectedAt: endedAt,
      disconnectedAt: endedAt,
      createdAt: endedAt,
      updatedAt: endedAt,
    });

    // Follow-up invite creates the contact row 5 seconds AFTER meeting endedAt.
    await rememberInvitedContacts(
      db,
      { id: "usr_host", email: "host@example.com" },
      [{ email: "bob@example.com" }],
      new Date("2026-08-01T10:00:05.000Z"),
    );

    await expect(indexMeetingContacts(immediateJobStep(), db, "mtg_old")).resolves.toBeUndefined();
    const row = await db.query.userContacts.findFirst({
      where: { ownerUserId: "usr_host", contactUserId: "usr_bob" },
    });
    expect(row?.meetingCount).toBe(1);
    expect(row?.firstMetAt?.toISOString()).toBe(endedAt.toISOString());
    expect(row!.updatedAt.getTime()).toBeGreaterThanOrEqual(row!.createdAt.getTime());
  });

  it("allows Organization owner to break canGrantAdmins deadlock and offboard members from archived Spaces", async () => {
    await seedUser("usr_org_owner", "Alice", "alice@example.com");
    await seedUser("usr_org_admin", "Bob", "bob@example.com");
    await seedUser("usr_org_member", "Carol", "carol@example.com");
    await db.insert(organizations).values({
      id: "org_1",
      name: "Acme",
      ownerId: "usr_org_owner",
      createdAt: BASE,
      updatedAt: BASE,
    });
    await seedSubscription(db, { organizationId: "org_1", seats: 5 }, { id: "sub_org" });
    await db.insert(organizationMembers).values([
      { id: "om_owner", organizationId: "org_1", userId: "usr_org_owner", role: "admin", joinedAt: BASE },
      { id: "om_admin", organizationId: "org_1", userId: "usr_org_admin", role: "admin", joinedAt: BASE },
      { id: "om_member", organizationId: "org_1", userId: "usr_org_member", role: "member", joinedAt: BASE },
    ]);

    // Org admin (not owner) creates an Organization-funded Space.
    const created = await createSpaceImpl({
      data: { name: "Eng Space", organizationId: "org_1", timeZone: "UTC" },
      context: authCtx("usr_org_admin", "Bob", "bob@example.com"),
    });

    // Org owner stays non-viewer (`canView: false`) yet holds `canGrantAdmins: true`.
    const ownerAccess = await getSpaceAccess(db, created.spaceId, "usr_org_owner");
    expect(ownerAccess?.capabilities.canView).toBe(false);
    expect(ownerAccess?.capabilities.canGrantAdmins).toBe(true);

    // Org owner can appoint Carol as a second Space admin without deadlock.
    await expect(
      addMemberByEmailImpl({
        data: { spaceId: created.spaceId, email: "carol@example.com", role: "admin" },
        context: authCtx("usr_org_owner", "Alice", "alice@example.com"),
      }),
    ).resolves.toMatchObject({ success: true });

    // Org owner can demote Bob now that Carol is also an admin.
    await expect(
      updateMemberRoleImpl({
        data: { spaceId: created.spaceId, userId: "usr_org_admin", role: "member" },
        context: authCtx("usr_org_owner", "Alice", "alice@example.com"),
      }),
    ).resolves.toMatchObject({ success: true });

    // Archiving the Space unblocks removing Bob from the Organization immediately.
    await requestSpaceDeletion(db, created.spaceId, "usr_org_owner");
    const removed = await removeOrganizationMember(db, makeEnv(), {
      kind: "removeOrganizationMember",
      organizationId: "org_1",
      actorUserId: "usr_org_owner",
      memberUserId: "usr_org_admin",
    });
    expect(removed).toEqual({ success: true, removed: true });
  });

  it("excludes deleting users from scheduling, notifies new Space members on reschedule, and formats overnight emails", async () => {
    await seedUser("usr_admin", "Admin", "admin@example.com");
    await seedUser("usr_deleting", "Leaving", "leaving@example.com", BASE);
    await seedUser("usr_new_member", "Newbie", "newbie@example.com");

    await seedSharedSpace(db, {
      id: "spc_sched",
      name: "Team",
      ownerUserId: "usr_admin",
      now: BASE,
      members: [
        { userId: "usr_admin", role: "owner" },
        { userId: "usr_deleting", role: "member" },
      ],
    });
    await db.insert(meetingLinks).values({
      id: "link_spc_sched",
      code: "ddd-eeee-fff",
      reusePolicy: "reusable",
      spaceId: "spc_sched",
      spaceKind: "shared",
      createdAt: BASE,
      updatedAt: BASE,
    });
    await db.insert(spaceDefaultMeetingLinks).values({
      spaceId: "spc_sched",
      spaceKind: "shared",
      meetingLinkId: "link_spc_sched",
      linkReusePolicy: "reusable",
    });

    const created = await createMeetingScheduleRecord(
      db,
      authCtx("usr_admin", "Admin", "admin@example.com").user,
      {
        spaceId: "spc_sched",
        title: "Weekly",
        startsAt: "2026-08-02T10:00:00.000Z",
        durationMinutes: 60,
        timeZone: "UTC",
        joinPolicy: "open",
        reminderMinutesBefore: null,
        attendees: [],
      },
      {
        spaceMeetingLink: { id: "link_spc_sched", code: "ddd-eeee-fff" },
        now: BASE,
      },
    );
    // Deleting member was excluded from attendees.
    const initialAttendees = await db
      .select()
      .from(meetingScheduleAttendees)
      .where(eq(meetingScheduleAttendees.scheduleId, created.id));
    expect(initialAttendees).toHaveLength(0);

    // Add a new Space member and reschedule: new member gets added and notified!
    await db.insert(spaceMembers).values({
      id: "sm_newbie",
      spaceId: "spc_sched",
      userId: "usr_new_member",
      role: "member",
      joinedAt: BASE,
    });
    await rescheduleMeetingScheduleRecord(
      db,
      "usr_admin",
      {
        scheduleId: created.id,
        expectedRevision: 1,
        startsAt: "2026-08-03T10:00:00.000Z",
        durationMinutes: 60,
        timeZone: "UTC",
      },
      BASE,
    );
    const updatedAttendees = await db
      .select()
      .from(meetingScheduleAttendees)
      .where(eq(meetingScheduleAttendees.scheduleId, created.id));
    expect(updatedAttendees.map((a) => a.userId)).toEqual(["usr_new_member"]);
    const queuedReschedule = await db
      .select()
      .from(meetingScheduleNotifications)
      .where(eq(meetingScheduleNotifications.scheduleId, created.id));
    expect(queuedReschedule.some((n) => n.kind === "rescheduled" && n.status === "pending")).toBe(true);

    // Overnight formatter includes both calendar dates.
    const overnight = formatScheduledTime(
      new Date("2026-07-14T12:00:00.000Z"),
      new Date("2026-07-15T12:00:00.000Z"),
      "UTC",
    );
    expect(overnight).toContain("July 14, 2026");
    expect(overnight).toContain("July 15, 2026");

    // Expired one-time link notifications are not delivered.
    const personalSpaceId = await seedPersonalSpace(db, "usr_admin", { now: BASE });
    await db.insert(meetingLinks).values({
      id: "link_expired",
      code: "eee-ffff-ggg",
      reusePolicy: "one_time",
      spaceId: personalSpaceId,
      spaceKind: "personal",
      expiresAt: new Date("2026-08-01T11:00:00.000Z"),
      createdAt: BASE,
      updatedAt: BASE,
    });
    await db.insert(meetingSchedules).values({
      id: "sched_expired",
      meetingLinkId: "link_expired",
      organizerUserId: "usr_admin",
      spaceId: personalSpaceId,
      title: "Expired One",
      joinPolicy: "open",
      startsAt: new Date("2026-08-01T10:15:00.000Z"),
      endsAt: new Date("2026-08-01T10:45:00.000Z"),
      timeZone: "UTC",
      createdAt: BASE,
      updatedAt: BASE,
    });
    await db.insert(meetingScheduleAttendees).values({
      id: "att_exp",
      scheduleId: "sched_expired",
      email: "guest@example.com",
      normalizedEmail: "guest@example.com",
      invitedAt: BASE,
    });
    await db.insert(meetingScheduleNotifications).values({
      id: "not_exp",
      scheduleId: "sched_expired",
      attendeeId: "att_exp",
      kind: "invitation",
      revision: 1,
      status: "pending",
      nextAttemptAt: BASE,
      createdAt: BASE,
    });
    const sent = await runMeetingScheduleNotificationMaintenance(
      { ...makeEnv(), DB: (db as unknown as { $client: D1Database }).$client },
      new Date("2026-08-01T12:00:00.000Z"),
    );
    // Only the live rescheduled Space member (newbie@example.com) was emailed;
    // the expired one-time link invitation (guest@example.com) was suppressed.
    expect(sent).toBe(1);
    expect(deliverEmailMock).toHaveBeenCalledTimes(1);
    expect(deliverEmailMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ to: "newbie@example.com" }),
    );
  });
});
