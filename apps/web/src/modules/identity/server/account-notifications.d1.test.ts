import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { users } from "@orbmeet/db/schema";
import type { AuthFnContext } from "@/app/bootstrap/middleware";
import type { SessionUser } from "@/modules/identity/contract/auth/session-user";
import { createTestDb, type TestDb } from "@/test/db";
import { setMeetingJoinNotificationsImpl } from "./account.server";

let db: TestDb;

beforeEach(async () => {
  db = await createTestDb();
});

describe("setMeetingJoinNotificationsImpl", () => {
  it("persists the host-join email preference on the user record", async () => {
    const now = new Date("2026-08-01T10:00:00.000Z");
    await db.insert(users).values({
      id: "usr_prefs",
      name: "Ada",
      email: "ada@example.com",
      normalizedEmail: "ada@example.com",
      role: "user",
      createdAt: now,
      updatedAt: now,
    });

    const user: SessionUser = {
      id: "usr_prefs",
      name: "Ada",
      email: "ada@example.com",
      image: null,
      timeZone: null,
      appearance: "system",
      notifyOnMeetingJoin: true,
      plan: "free",
      role: "user",
      subscriptionStatus: null,
      hasManagedSubscription: false,
    };
    const context: AuthFnContext = {
      env: {
        ENVIRONMENT: "test",
        RATE_LIMITER: { limit: async () => ({ success: true }) },
      } as unknown as Env,
      db,
      executionCtx: undefined,
      clientIP: "198.51.100.1",
      clientNetwork: "198.51.100.1",
      user,
      authSessionId: "sess_1",
    };

    const disabled = await setMeetingJoinNotificationsImpl({
      data: { enabled: false },
      context,
    });
    expect(disabled).toEqual({ success: true, notifyOnMeetingJoin: false });

    const [afterOff] = await db
      .select({ notifyOnMeetingJoin: users.notifyOnMeetingJoin })
      .from(users)
      .where(eq(users.id, "usr_prefs"));
    expect(afterOff?.notifyOnMeetingJoin).toBe(false);

    const enabled = await setMeetingJoinNotificationsImpl({
      data: { enabled: true },
      context,
    });
    expect(enabled).toEqual({ success: true, notifyOnMeetingJoin: true });

    const [afterOn] = await db
      .select({ notifyOnMeetingJoin: users.notifyOnMeetingJoin })
      .from(users)
      .where(eq(users.id, "usr_prefs"));
    expect(afterOn?.notifyOnMeetingJoin).toBe(true);
  });
});
