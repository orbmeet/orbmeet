import { beforeEach, describe, expect, it, vi } from "vitest";
import { meetingLinks, users } from "@orbmeet/db/schema";
import type { RequestFnContext } from "@/app/bootstrap/middleware";
import { createTestDb, type TestDb } from "@/test/db";
import { seedPersonalSpace } from "@/test/fixtures";

const mocks = vi.hoisted(() => ({
  callCoordinator: vi.fn(),
  currentNodeLatencies: vi.fn(async () => ({})),
  browserNodeLatencies: vi.fn(() => null),
}));

vi.mock("../runtime/client.server", async (original) => {
  const actual = await original<typeof import("../runtime/client.server")>();
  return {
    ...actual,
    callCoordinator: mocks.callCoordinator,
  };
});

vi.mock("@/platform/realtime/node-latency.server", () => ({
  currentNodeLatencies: mocks.currentNodeLatencies,
  browserNodeLatencies: mocks.browserNodeLatencies,
}));

const { joinMeetingImpl } = await import("./join.server");

let db: TestDb;

beforeEach(async () => {
  db = await createTestDb();
  mocks.callCoordinator.mockReset();
  const now = new Date();
  await db.insert(users).values({
    id: "usr_host",
    name: "Host",
    email: "host@example.com",
    normalizedEmail: "host@example.com",
    role: "user",
    createdAt: now,
    updatedAt: now,
  });
  await seedPersonalSpace(db, "usr_host", { now });
  await db.insert(meetingLinks).values({
    id: "link_surface",
    code: "srf-test-lnk",
    reusePolicy: "reusable",
    spaceId: "usr_host_space",
    spaceKind: "personal",
    title: "Surface Test",
    allowGuests: true,
    joinPolicy: "open",
    createdAt: now,
    updatedAt: now,
  });
});

describe("joinMeetingImpl join-surface degradation (S2-1)", () => {
  it("still returns joined with valid media credentials when resolveJoinSurface throws", async () => {
    const nowMs = Date.now();
    mocks.callCoordinator.mockResolvedValueOnce({
      kind: "admitted",
      token: "lk-token-valid",
      serverUrl: "wss://media.example.test",
      expiresIn: 300,
      newGuestAdmission: false,
      participant: {
        meetingId: "meeting_1",
        meetingStartedAt: nowMs,
        attemptId: "attempt_1",
        admissionId: "adm_1",
        identity: "usr_host_attempt_1",
        userId: "usr_host",
        displayName: "Host",
        role: "host",
        canModerate: true,
        canManageMeeting: true,
        joinPolicy: "open",
        recordingEnabled: false,
        nodeId: "node-a",
        captionLanguage: "en-US",
        tokenExpiresAt: nowMs + 300_000,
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
        },
        egress: {
          activeEgressId: null,
          activeStreamEgressId: null,
          egressStateRevision: 0,
          egressTransition: "sync",
          egressLastFailure: null,
        },
      },
    });

    const context = {
      env: { AUTH_SECRET: "secret", APP_URL: "https://app.test", ENVIRONMENT: "test" } as unknown as Env,
      db,
      user: { id: "usr_host", name: "Host" },
      clientIP: "203.0.113.10",
    } as unknown as RequestFnContext;

    const result = await joinMeetingImpl({
      data: { code: "srf-test-lnk", clientAttemptId: crypto.randomUUID() },
      context,
      resolveJoinSurface: async () => {
        throw new Error("whiteboard sync server unreachable");
      },
    });

    expect(result).toMatchObject({
      state: "joined",
      result: {
        token: "lk-token-valid",
        serverUrl: "wss://media.example.test",
        admissionId: "adm_1",
        connectionId: "attempt_1",
      },
    });
  });
});
