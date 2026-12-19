import { beforeEach, describe, expect, it, vi } from "vitest";
import { env as testEnv } from "cloudflare:workers";
import { EgressStatus, TwirpError } from "livekit-server-sdk";
import { meetingLinks, meetings, spaceMembers, users } from "@orbmeet/db/schema";
import { eq } from "drizzle-orm";
import { createTestDb, type TestDb } from "@/test/db";
import { seedPersonalSpace, seedSharedSpace } from "@/test/fixtures";
import { TEST_MEDIA_ENV, TEST_MEDIA_NODE } from "@/test/nodes";
import { MemoryStorage } from "@/test/meeting-room-storage";
import { acquireMeetingOccurrence } from "../lifecycle/meeting-occurrence";
import type { CoordinatorReply, CoordinatorRequest, JoinReply } from "./api";
import { spaceRolesFor } from "./client.server";
import type { MeetingWhiteboardEffects } from "./effects.server";
import { EMPTY_MEETING_GRACE_MS } from "./model";

/** The meeting runtime without a whiteboard server: every whiteboard effect is a no-op. */
const noWhiteboardEffects: MeetingWhiteboardEffects = {
  getRecorderCustomBaseUrl: async () => undefined,
  pinSharedState: async () => {},
  refreshAuthority: async () => {},
};

const livekit = vi.hoisted(() => ({
  updateParticipant: vi.fn(async () => ({})),
  removeParticipant: vi.fn(async () => undefined),
  listParticipants: vi.fn(async (_room: string) => [] as Array<{ identity: string; sid: string; kind: number }>),
  listParticipantsForNode: null as ((room: string, nodeId: string) => Promise<Array<{ identity: string; sid: string; kind: number }>>) | null,
  listRooms: vi.fn(async () => []),
  updateRoomMetadata: vi.fn(async () => ({})),
  deleteRoom: vi.fn(async () => undefined),
  listEgress: vi.fn(async () => []),
  stopEgress: vi.fn(async () => ({})),
  startRoomCompositeEgress: vi.fn(async () => ({ egressId: "EG_1" })),
}));
vi.mock("@/platform/realtime/livekit-clients.server", () => ({
  createRoomServiceClient: (node: { id: string }) => ({
    ...livekit,
    listParticipants: (roomName: string) =>
      livekit.listParticipantsForNode
        ? livekit.listParticipantsForNode(roomName, node.id)
        : livekit.listParticipants(roomName),
  }),
  createEgressClient: () => livekit,
}));

/** Holds the next placement until the test lets it go; passes every other one through. */
const placement = vi.hoisted(() => ({
  hold: null as Promise<void> | null,
  calls: 0,
  overrideNode: null as { id: string; url: string; apiKey: string; apiSecret: string; weight: number; capacity: number; region: string | null } | null,
}));
vi.mock("../room/media-placement.server", async (original) => {
  const actual = await original<typeof import("../room/media-placement.server")>();
  return {
    ...actual,
    choosePlacement: async (...args: Parameters<typeof actual.choosePlacement>) => {
      placement.calls += 1;
      const held = placement.hold;
      placement.hold = null;
      if (held) await held;
      if (placement.overrideNode) {
        const chosen = placement.overrideNode;
        placement.overrideNode = null;
        return chosen;
      }
      return actual.choosePlacement(...args);
    },
  };
});

const { MeetingRoomHost } = await import("./room.server");

let db: TestDb;
const T0 = new Date(Math.floor((Date.now() - 60_000) / 1000) * 1000);

beforeEach(async () => {
  db = await createTestDb();
  d1.failures = { batches: 0, afterCommit: false };
  livekit.listParticipantsForNode = null;
  placement.hold = null;
  placement.overrideNode = null;
  livekit.updateParticipant.mockReset().mockResolvedValue({});
  livekit.removeParticipant.mockReset().mockResolvedValue(undefined);
  livekit.listParticipants.mockReset().mockResolvedValue([]);
  livekit.listRooms.mockReset().mockResolvedValue([]);
  livekit.updateRoomMetadata.mockReset().mockResolvedValue({});
  livekit.deleteRoom.mockReset().mockResolvedValue(undefined);
  livekit.listEgress.mockReset().mockResolvedValue([]);
  livekit.stopEgress.mockReset().mockResolvedValue({});
  livekit.startRoomCompositeEgress.mockReset().mockResolvedValue({ egressId: "EG_1" });
  await db.insert(users).values(["host", "ada"].map((id) => ({
    id, name: id, email: `${id}@example.com`, normalizedEmail: `${id}@example.com`,
    role: "user" as const, createdAt: T0, updatedAt: T0,
  })));
  await seedPersonalSpace(db, "host", { now: T0 });
  await db.insert(meetingLinks).values({
    id: "link_1", code: "abc-defg-hij", spaceId: "host_space", spaceKind: "personal",
    allowGuests: true, createdAt: T0, updatedAt: T0,
  });
  await db.insert(meetings).values({
    id: "meeting_1", meetingLinkId: "link_1", spaceId: "host_space", spaceKind: "personal",
    startedByUserId: "host", status: "open", billingPrincipalType: "user", billingPrincipalId: "host",
    billingPlan: "free", allowGuests: true, recordingEnabled: false, joinPolicy: "open",
    startedAt: T0, updatedAt: T0,
  });
});

const workflows = vi.hoisted(() => ({ create: vi.fn(async (_options: { id: string; params: unknown }) => ({})) }));

/**
 * D1, failing the next `failures.batches` batches: before they commit, or
 * after (`afterCommit`), as a reply lost on the way back does.
 */
const d1 = { failures: { batches: 0, afterCommit: false } };
const flakyD1 = () => new Proxy(testEnv.DB, {
  get(target, prop) {
    const value = Reflect.get(target, prop, target) as unknown;
    if (prop === "batch") {
      return async (statements: D1PreparedStatement[]) => {
        if (d1.failures.batches === 0) return target.batch(statements);
        d1.failures.batches -= 1;
        if (d1.failures.afterCommit) await target.batch(statements);
        throw new Error("D1 unavailable");
      };
    }
    return typeof value === "function" ? value.bind(target) : value;
  },
});

const env = () => ({
  ...TEST_MEDIA_ENV,
  JOBS: { create: workflows.create, get: vi.fn(async () => ({})) },
  DB: flakyD1(),
  APP_URL: "https://app.test",
  ENVIRONMENT: "test",
  R2_BUCKET: { delete: vi.fn(async () => undefined) },
}) as unknown as Env;


/** A request to this test's meeting, which it addresses itself. */
type RoomRequest = CoordinatorRequest extends infer R ? R extends unknown ? Omit<R, "meetingId"> : never : never;

function room(storage = new MemoryStorage()) {
  const host = new MeetingRoomHost(env(), "meeting_1", storage, { whiteboardEffects: noWhiteboardEffects });
  const send = (request: RoomRequest): Promise<CoordinatorReply> =>
    host.handle({ ...request, meetingId: "meeting_1" });
  return { host, storage, send };
}

const hostSubject = { kind: "user" as const, userId: "host" };
const ada = { kind: "user" as const, userId: "ada" };

async function join(
  send: ReturnType<typeof room>["send"],
  subject: { kind: "user"; userId: string },
  clientAttemptId: string = crypto.randomUUID(),
) {
  const reply = await send({
    kind: "join",
    join: {
      subject, admissionId: null, clientAttemptId, displayName: subject.userId,
      captionLanguage: "en-US", replacesAttemptId: null, newGuestSecretHash: null,
    },
  });
  if (reply.kind !== "admitted") throw new Error(reply.kind);
  return reply as Extract<JoinReply, { kind: "admitted" }>;
}

const joined = (identity: string, sid: string) => ({
  kind: "observe" as const, nodeId: "test-node",
  observation: { kind: "participantJoined" as const, identity, sid, joinedAt: Date.now(), at: Date.now() },
});

describe("MeetingRoomHost", () => {
  it("runs a meeting from first join to a drained end", async () => {
    const { host, storage, send } = room();

    const hostJoin = await join(send, hostSubject);
    expect(hostJoin.token).toMatch(/^ey/);
    expect(hostJoin.participant.role).toBe("host");
    // D1 shows the attempt by the time the reply arrives.
    await expect(db.query.meetingConnections.findFirst({ where: { id: hostJoin.participant.attemptId } }))
      .resolves.toMatchObject({ connectionStatus: "pending", livekitIdentity: hostJoin.participant.identity });
    await expect(db.query.meetings.findFirst({ where: { id: "meeting_1" } }))
      .resolves.toMatchObject({ mediaNodeId: "test-node" });
    expect(storage.state).not.toBeNull();
    expect(storage.alarm).toEqual(expect.any(Number));

    await send(joined(hostJoin.participant.identity, "PA_h"));
    const adaJoin = await join(send, ada);
    await send(joined(adaJoin.participant.identity, "PA_a"));
    await send({
      kind: "command",
      command: { kind: "raiseHand", subject: ada, attemptId: adaJoin.participant.attemptId, raiseId: "r1" },
    });
    await host.idle();
    expect(livekit.updateParticipant).toHaveBeenCalledWith(
      "meet-meeting_1",
      adaJoin.participant.identity,
      expect.objectContaining({ attributes: expect.objectContaining({ "orbmeet.hand": expect.stringMatching(/^r1:/) }) }),
    );
    await expect(db.query.meetings.findFirst({ where: { id: "meeting_1" } }))
      .resolves.toMatchObject({ firstJoinedAt: expect.any(Date) });

    await send({ kind: "command", command: { kind: "end", subject: hostSubject, reason: "host" } });
    await host.idle();

    expect(livekit.deleteRoom).toHaveBeenCalledWith("meet-meeting_1");
    // What follows the end is handed to the meeting's follow-up jobs.
    expect(workflows.create.mock.calls.map(([options]) => options.id).sort()).toEqual([
      "capture-meeting_1-0",
      "contacts-meeting_1",
      "summary-after-end-meeting_1",
    ]);
    await expect(db.query.meetings.findFirst({ where: { id: "meeting_1" } })).resolves.toMatchObject({
      status: "ended",
      drainedAt: expect.any(Date),
    });
    await expect(db.query.meetingConnections.findMany({ where: { meetingId: "meeting_1" } }))
      .resolves.toSatisfy((rows: Array<{ connectionStatus: string }>) => rows.every((row) => row.connectionStatus === "ended"));
    // Drained: the room forgot the meeting.
    expect(storage.state).toBeNull();
    expect(storage.alarm).toBeNull();
  });

  it("applies concurrent requests one at a time, keeping every join", async () => {
    const { host, storage, send } = room();
    const ids = ["u1", "u2", "u3", "u4", "u5"];
    await db.insert(users).values(ids.map((id) => ({
      id, name: id, email: `${id}@example.com`, normalizedEmail: `${id}@example.com`,
      role: "user" as const, createdAt: T0, updatedAt: T0,
    })));
    const joins = await Promise.all(ids.map((userId) => join(send, { kind: "user", userId })));
    await host.idle();

    const attempts = new Set(joins.map((reply) => reply.participant.attemptId));
    expect(attempts.size).toBe(5);
    const rows = await db.query.meetingConnections.findMany({ where: { meetingId: "meeting_1" } });
    expect(new Set(rows.map((row) => row.id))).toEqual(attempts);
    expect(Object.keys(storage.state!.attempts).sort()).toEqual([...attempts].sort());
  });

  it("keeps nothing new for a request that changes nothing", async () => {
    const { host, storage, send } = room();
    const hostJoin = await join(send, hostSubject);
    await send(joined(hostJoin.participant.identity, "PA_h"));
    await host.idle();
    const saves = storage.saves;
    await send({
      kind: "command",
      command: { kind: "listPending", subject: hostSubject },
    });
    // An event from a node the meeting does not live on is ignored.
    await send({
      kind: "observe", nodeId: "other-node",
      observation: { kind: "participantLeft", identity: hostJoin.participant.identity, sid: "PA_h", at: Date.now() },
    });
    expect(storage.saves).toBe(saves);
  });

  it("keeps removing an identity a webhook names until the removal lands", async () => {
    const { host, storage, send } = room();
    const hostJoin = await join(send, hostSubject);
    await send(joined(hostJoin.participant.identity, "PA_h"));
    await host.idle();
    livekit.removeParticipant.mockRejectedValueOnce(new Error("livekit down"));
    await send(joined("stranger_identity", "PA_x"));
    await host.idle();
    expect(storage.state!.room.strays).toEqual(["stranger_identity"]);

    // Evicted meanwhile: a fresh instance still owes the removal.
    const reloaded = new MeetingRoomHost(env(), "meeting_1", storage, { now: () => Date.now() + 60_000, whiteboardEffects: noWhiteboardEffects });
    await reloaded.alarm();
    await reloaded.idle();
    expect(livekit.removeParticipant).toHaveBeenLastCalledWith("meet-meeting_1", "stranger_identity", expect.anything());
    expect(storage.state!.room.strays).toEqual([]);
  });

  it("keeps a change D1 missed and projects it before anything relies on it", async () => {
    const { host, storage, send } = room();
    d1.failures = { batches: 1, afterCommit: false };
    await expect(join(send, hostSubject, "tab-1")).rejects.toThrow("D1 unavailable");
    // The room kept the join, and what D1 last showed; D1 shows nothing yet.
    const [attemptId] = Object.keys(storage.state!.attempts);
    expect(storage.projectedFrom).toBeNull();
    await expect(db.query.meetingConnections.findFirst({ where: { id: attemptId } })).resolves.toBeUndefined();
    expect(livekit.updateRoomMetadata).not.toHaveBeenCalled();

    // The client's retry is the same attempt, and D1 catches up before the reply.
    const retried = await join(send, hostSubject, "tab-1");
    expect(retried.participant.attemptId).toBe(attemptId);
    await expect(db.query.meetingConnections.findFirst({ where: { id: attemptId } })).resolves.toBeDefined();
    expect(storage.projectedFrom).toBeUndefined();
    await host.idle();
  });

  it("redoes a projection whose reply was lost, after an eviction, without duplicating rows", async () => {
    const { storage, send } = room();
    const hostJoin = await join(send, hostSubject);
    await send(joined(hostJoin.participant.identity, "PA_h"));
    d1.failures = { batches: 1, afterCommit: true };
    await expect(send({ kind: "command", command: { kind: "end", subject: hostSubject, reason: "host" } }))
      .rejects.toThrow("D1 unavailable");
    expect(storage.state!.meta.phase).toBe("ended");
    expect(storage.projectedFrom?.meta.phase).toBe("live");

    const reloaded = new MeetingRoomHost(env(), "meeting_1", storage, { whiteboardEffects: noWhiteboardEffects });
    await reloaded.alarm();
    await reloaded.idle();
    expect(storage.state).toBeNull();
    await expect(db.query.meetings.findFirst({ where: { id: "meeting_1" } }))
      .resolves.toMatchObject({ status: "ended", drainedAt: expect.any(Date) });
    await expect(db.query.meetingConnections.findMany({ where: { meetingId: "meeting_1" } }))
      .resolves.toEqual([expect.objectContaining({ id: hostJoin.participant.attemptId, connectionStatus: "ended" })]);
  });

  it("keeps projectedFrom and schedules retry if storage.projected() fails", async () => {
    const { storage, send } = room();
    const origProjected = storage.projected;
    let failOnce = true;
    storage.projected = async () => {
      if (failOnce) {
        failOnce = false;
        throw new Error("DO storage transient error");
      }
      return origProjected();
    };
    await expect(join(send, hostSubject, "tab-proj-fail")).rejects.toThrow("DO storage transient error");
    expect(storage.projectedFrom).toBeNull();
    expect(storage.alarm).not.toBeNull();
  });

  it("applies the grant a demotion calls for as soon as the grant it overtook lands", async () => {
    const { host, send } = room();
    const hostJoin = await join(send, hostSubject);
    await send(joined(hostJoin.participant.identity, "PA_h"));
    const adaJoin = await join(send, ada);
    await send(joined(adaJoin.participant.identity, "PA_a"));
    await host.idle();
    livekit.updateParticipant.mockClear();

    let land = () => {};
    livekit.updateParticipant.mockImplementationOnce(() => new Promise((resolve) => {
      land = () => resolve({});
    }));
    const moderator = (on: boolean) => send({
      kind: "command",
      command: { kind: "setModerator", subject: hostSubject, identity: adaJoin.participant.identity, moderator: on },
    });
    await moderator(true);
    await moderator(false);
    land();
    await host.idle();

    const grants = livekit.updateParticipant.mock.calls as unknown as Array<[string, string, { attributes: Record<string, string> }]>;
    expect(grants.map(([, , update]) => update.attributes["orbmeet.role"])).toEqual(["moderator", "attendee"]);
  });

  it("runs what came due when its alarm fires, even when nothing else changed", async () => {
    const { host, storage, send } = room();
    await join(send, hostSubject);
    await host.idle();
    livekit.listParticipants.mockClear();

    // A presence check is owed.
    storage.state!.room.lastPresenceCheckAt = 0;
    const reloaded = new MeetingRoomHost(env(), "meeting_1", storage, { whiteboardEffects: noWhiteboardEffects });
    await reloaded.alarm();
    await reloaded.idle();
    expect(livekit.listParticipants).toHaveBeenCalledWith("meet-meeting_1");
  });

  it("creates its state from D1 on first contact, and refuses a meeting that has ended", async () => {
    const { storage, send } = room();
    await send({ kind: "wake" });
    expect(storage.state?.meta.meetingId).toBe("meeting_1");

    await db.update(meetings).set({ status: "ended", endedAt: new Date(), updatedAt: new Date() }).where(eq(meetings.id, "meeting_1"));
    const fresh = room();
    await expect(fresh.send({ kind: "wake" })).rejects.toMatchObject({ code: "MEETING_ENDED" });
    expect(fresh.storage.state).toBeNull();
  });

  it("judges every request by the Space authority it reads itself, not one the caller brought", async () => {
    const { send } = room();
    const hostJoin = await join(send, hostSubject);
    await send(joined(hostJoin.participant.identity, "PA_h"));
    // The host leaves their Space. A request already on its way names only them.
    await db.delete(spaceMembers).where(eq(spaceMembers.userId, "host"));
    await expect(send({
      kind: "command",
      command: { kind: "setCountdown", subject: { kind: "user", userId: "host" }, endsAt: Date.now() + 60_000 },
    })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(db.query.meetingConnections.findFirst({ where: { id: hostJoin.participant.attemptId } }))
      .resolves.toMatchObject({ role: "attendee" });
  });

  it("throws refusals as AppErrors, with their code", async () => {
    const { send } = room();
    await expect(send({
      kind: "command",
      command: { kind: "setEgress", subject: ada, mode: "recording", on: true, target: null },
    })).rejects.toMatchObject({ code: "FORBIDDEN", statusCode: 403 });
  });

  it("records an effect that failed and retries it after its backoff", async () => {
    const { host, storage, send } = room();
    livekit.updateRoomMetadata.mockRejectedValueOnce(new Error("livekit down"));
    const hostJoin = await join(send, hostSubject);
    await send(joined(hostJoin.participant.identity, "PA_h"));
    await send({
      kind: "command",
      command: { kind: "setCountdown", subject: hostSubject, endsAt: Date.now() + 60_000 },
    });
    await host.idle();
    expect(storage.state!.retries.metadata).toMatchObject({ failures: 1 });
    expect(storage.alarm).toBeLessThanOrEqual(storage.state!.retries.metadata.retryAt);
  });

  it("refuses a request still queued past its deadline, applying nothing", async () => {
    const { storage, send } = room();
    await expect(send({
      kind: "join",
      deadline: Date.now() - 1,
      join: {
        subject: hostSubject, admissionId: null, clientAttemptId: "late", displayName: "host",
        captionLanguage: "en-US", replacesAttemptId: null,
        newGuestSecretHash: null,
      },
    })).rejects.toMatchObject({ code: "MEETING_BUSY", statusCode: 503 });
    expect(storage.saves).toBe(0);
  });

  it("places a meeting without holding up what else the meeting hears", async () => {
    const { send } = room();
    await join(send, hostSubject);
    let release!: () => void;
    placement.hold = new Promise<void>((resolve) => (release = resolve));

    // A join from a client that lost the node: placing it may take a probe's timeout.
    const moving = send({
      kind: "join",
      join: {
        subject: ada, admissionId: null, clientAttemptId: "moving", displayName: "ada",
        captionLanguage: "en-US", replacesAttemptId: null,
        newGuestSecretHash: null,
      },
    });
    await vi.waitFor(() => expect(placement.hold).toBeNull());
    await expect(send({
      kind: "command",
      command: { kind: "setCountdown", subject: hostSubject, endsAt: Date.now() + 60_000 },
    })).resolves.toMatchObject({ kind: "ok" });

    release();
    await expect(moving).resolves.toMatchObject({ kind: "admitted" });
  });

  it("does not let a hanging old-node effect block dispatch on the replacement node (N1-16)", async () => {
    const twoNodesEnv: Env = {
      ...env(),
      NODES: JSON.stringify({
        "test-node": { media: { url: TEST_MEDIA_NODE.url, capacity: 100, keys: { [TEST_MEDIA_NODE.apiKey]: TEST_MEDIA_NODE.apiSecret } } },
        "node-b": { media: { url: "wss://node-b.example.test", capacity: 100, keys: { "b-key": "b-secret" } } },
      }),
    };
    const storage = new MemoryStorage();
    const host = new MeetingRoomHost(twoNodesEnv, "meeting_1", storage, { whiteboardEffects: noWhiteboardEffects });
    const send = (request: RoomRequest) => host.handle({ ...request, meetingId: "meeting_1" });

    // Hang listParticipants on test-node indefinitely.
    const listedNodes: string[] = [];
    let resolveDeadNode!: (v: Array<{ identity: string; sid: string; kind: number }>) => void;
    livekit.listParticipantsForNode = (_room: string, nodeId: string) => {
      listedNodes.push(nodeId);
      if (nodeId === "test-node") {
        return new Promise((resolve) => {
          resolveDeadNode = resolve;
        });
      }
      return Promise.resolve([]);
    };

    // Pin the initial join to test-node deterministically so the test does not
    // depend on which equal-weight node the placement hash prefers.
    placement.overrideNode = TEST_MEDIA_NODE;
    await join(send, hostSubject);
    await vi.waitFor(() => expect(listedNodes).toContain("test-node"));

    // Move the meeting to node-b while test-node's presence call is still hanging.
    placement.overrideNode = {
      id: "node-b",
      url: "wss://node-b.example.test",
      apiKey: "b-key",
      apiSecret: "b-secret",
      weight: 1,
      capacity: 100,
      region: null,
    };
    await join(send, ada);

    // node-b immediately dispatches its own presence check without waiting for test-node.
    await vi.waitFor(() => expect(listedNodes).toContain("node-b"));
    resolveDeadNode([]);
    await host.idle();
  });

  it("immediately unlocks reusable links, one-time links, shared Spaces, and Free-plan concurrency after discarding an unstarted meeting (N1-18)", async () => {
    // Seed a shared Space, a one-time link, and a second personal link for Free-plan concurrency check.
    const sharedSpaceId = await seedSharedSpace(db, {
      id: "space_shared_discard",
      ownerUserId: "host",
      slug: "shared-discard",
      members: [{ userId: "host", role: "owner" }],
    });
    await db.insert(meetingLinks).values([
      {
        id: "link_onetime",
        code: "one-time-dsc",
        reusePolicy: "one_time",
        spaceId: "host_space",
        spaceKind: "personal",
        allowGuests: true,
        createdAt: T0,
        updatedAt: T0,
      },
      {
        id: "link_shared",
        code: "shr-spac-dsc",
        reusePolicy: "reusable",
        spaceId: sharedSpaceId,
        spaceKind: "shared",
        allowGuests: false,
        createdAt: T0,
        updatedAt: T0,
      },
      {
        id: "link_other_personal",
        code: "oth-pers-dsc",
        reusePolicy: "reusable",
        spaceId: "host_space",
        spaceKind: "personal",
        allowGuests: true,
        createdAt: T0,
        updatedAt: T0,
      },
    ]);

    const freeEntitlement = {
      billingPrincipal: { type: "user" as const, id: "host" },
      plan: "free" as const,
      limits: { recordingEnabled: false, maxConcurrentMeetings: 1 },
    };

    // Helper: create an unstarted meeting, admit & release host, advance EMPTY_MEETING_GRACE_MS -> discarded.
    const discardMeeting = async (meetingId: string) => {
      let clock = T0.getTime();
      const storage = new MemoryStorage();
      const hostRoom = new MeetingRoomHost(env(), meetingId, storage, {
        now: () => clock,
        whiteboardEffects: noWhiteboardEffects,
      });
      const send = (request: RoomRequest) => hostRoom.handle({ ...request, meetingId });
      const first = await join(send, hostSubject);
      await send({ kind: "command", command: { kind: "release", subject: hostSubject, attemptId: first.participant.attemptId } });
      clock += EMPTY_MEETING_GRACE_MS;
      await hostRoom.alarm();
      await hostRoom.idle();
      return { storage };
    };

    // 1. Reusable personal link + Free-plan maxConcurrentMeetings: 1 (meeting_1 already seeded on link_1).
    const { storage: reusableStorage } = await discardMeeting("meeting_1");
    expect(await db.query.meetings.findFirst({ where: { id: "meeting_1" } })).toBeUndefined();
    // Coordinator stays alive until tokens expire even though D1 is already unlocked.
    expect(reusableStorage.state).not.toBeNull();
    // Immediately start a new meeting on another link under Free plan (maxConcurrentMeetings: 1) AND on the same reusable link!
    const nextOnSameLink = await acquireMeetingOccurrence(db, {
      meetingLink: {
        id: "link_1",
        reusePolicy: "reusable",
        isSpaceDefault: false,
        spaceId: "host_space",
        title: null,
        allowGuests: true,
        joinPolicy: "open",
        expiresAt: null,
      },
      existingMeeting: null,
      starter: { id: "host" },
      entitlement: freeEntitlement,
    });
    expect(nextOnSameLink.createdMeetingId).toBeTruthy();
    await db.delete(meetings).where(eq(meetings.id, nextOnSameLink.meeting.id));

    // 2. One-time link: unstarted meeting discarded restores spentAt and lets it start immediately.
    await db.insert(meetings).values({
      id: "meeting_onetime",
      meetingLinkId: "link_onetime",
      spaceId: "host_space",
      spaceKind: "personal",
      startedByUserId: "host",
      status: "open",
      billingPrincipalType: "user",
      billingPrincipalId: "host",
      billingPlan: "free",
      allowGuests: true,
      recordingEnabled: false,
      joinPolicy: "open",
      startedAt: T0,
      updatedAt: T0,
    });
    await db.update(meetingLinks).set({ spentAt: T0, lastUsedAt: T0 }).where(eq(meetingLinks.id, "link_onetime"));
    await discardMeeting("meeting_onetime");
    const retriedOneTime = await acquireMeetingOccurrence(db, {
      meetingLink: {
        id: "link_onetime",
        reusePolicy: "one_time",
        isSpaceDefault: false,
        spaceId: "host_space",
        title: null,
        allowGuests: true,
        joinPolicy: "open",
        expiresAt: null,
      },
      existingMeeting: null,
      starter: { id: "host" },
      entitlement: freeEntitlement,
    });
    expect(retriedOneTime.createdMeetingId).toBeTruthy();
    await db.delete(meetings).where(eq(meetings.id, retriedOneTime.meeting.id));

    // 3. Shared Space: unstarted meeting discarded immediately frees the Space's single open-meeting slot.
    await db.insert(meetings).values({
      id: "meeting_shared",
      meetingLinkId: "link_shared",
      spaceId: sharedSpaceId,
      spaceKind: "shared",
      startedByUserId: "host",
      status: "open",
      billingPrincipalType: "user",
      billingPrincipalId: "host",
      billingPlan: "free",
      allowGuests: false,
      recordingEnabled: false,
      joinPolicy: "open",
      startedAt: T0,
      updatedAt: T0,
    });
    await discardMeeting("meeting_shared");
    const retriedShared = await acquireMeetingOccurrence(db, {
      meetingLink: {
        id: "link_shared",
        reusePolicy: "reusable",
        isSpaceDefault: true,
        spaceId: sharedSpaceId,
        title: null,
        allowGuests: false,
        joinPolicy: "open",
        expiresAt: null,
      },
      existingMeeting: null,
      starter: { id: "host" },
      entitlement: freeEntitlement,
    });
    expect(retriedShared.createdMeetingId).toBeTruthy();
  });

  it("batches spaceRolesFor across >100 seated users without per-user queries (N1-30)", async () => {
    const sharedSpaceId = await seedSharedSpace(db, {
      id: "space_large",
      ownerUserId: "host",
      slug: "large-space",
      members: [{ userId: "host", role: "owner" }],
    });
    const extraUsers = Array.from({ length: 110 }, (_, i) => `u_batch_${i}`);
    for (let i = 0; i < extraUsers.length; i += 10) {
      await db.insert(users).values(extraUsers.slice(i, i + 10).map((id) => ({
        id,
        name: id,
        email: `${id}@example.com`,
        normalizedEmail: `${id}@example.com`,
        role: "user" as const,
        createdAt: T0,
        updatedAt: T0,
      })));
    }
    const members = extraUsers.slice(0, 105);
    for (let i = 0; i < members.length; i += 15) {
      await db.insert(spaceMembers).values(members.slice(i, i + 15).map((userId, offset) => ({
        id: `sm_${userId}`,
        spaceId: sharedSpaceId,
        userId,
        role: i + offset === 0 ? ("admin" as const) : ("member" as const),
        joinedAt: T0,
      })));
    }

    const roles = await spaceRolesFor(db, { spaceId: sharedSpaceId }, ["host", ...extraUsers]);
    const byId = new Map(roles.map((r) => [r.userId, r.spaceRole]));
    expect(byId.get("host")).toBe("admin");
    expect(byId.get("u_batch_0")).toBe("admin");
    expect(byId.get("u_batch_104")).toBe("member");
    expect(byId.get("u_batch_105")).toBe("visitor");
    expect(byId.get("u_batch_109")).toBe("visitor");
  });

  it("caps concurrent livekit.remove executions instead of fanning out unbounded HTTP calls (N1-30)", async () => {
    const { host, send } = room();
    const hostJoin = await join(send, hostSubject);
    await send(joined(hostJoin.participant.identity, "PA_h"));
    await host.idle();

    let inFlight = 0;
    let maxInFlight = 0;
    const resolvers: Array<() => void> = [];
    livekit.removeParticipant.mockImplementation(() => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      return new Promise<undefined>((resolve) => {
        resolvers.push(() => {
          inFlight -= 1;
          resolve(undefined);
        });
      });
    });

    // Inject 15 strays at once.
    for (let i = 0; i < 15; i += 1) {
      await send(joined(`stray_${i}`, `PA_s_${i}`));
    }

    await vi.waitFor(() => expect(resolvers.length).toBeGreaterThan(0));
    expect(maxInFlight).toBeLessThanOrEqual(6);

    // Drain every batch until idle.
    while (resolvers.length > 0) {
      const batch = resolvers.splice(0);
      for (const done of batch) done();
      await new Promise((r) => setTimeout(r, 10));
    }
    await host.idle();

    expect(maxInFlight).toBeLessThanOrEqual(6);
    expect(livekit.removeParticipant).toHaveBeenCalledTimes(15);
  });

  it("tracks every launched outbound effect with waitUntil (n#2.4)", async () => {
    const tracked: Promise<unknown>[] = [];
    const waitUntil = vi.fn((promise: Promise<unknown>) => {
      tracked.push(promise);
    });
    const storage = new MemoryStorage();
    const hostRoom = new MeetingRoomHost(env(), "meeting_1", storage, {
      whiteboardEffects: noWhiteboardEffects,
      waitUntil,
    });
    const send = (request: RoomRequest) => hostRoom.handle({ ...request, meetingId: "meeting_1" });

    const hostJoin = await join(send, hostSubject);
    await send(joined(hostJoin.participant.identity, "PA_h"));
    await send({
      kind: "command",
      command: { kind: "setCountdown", subject: hostSubject, endsAt: Date.now() + 60_000 },
    });

    expect(waitUntil).toHaveBeenCalled();
    expect(tracked.length).toBeGreaterThan(0);
    await Promise.all(tracked);
    await hostRoom.idle();
  });

  it("keeps egressId alive on EGRESS_ENDING FailedPrecondition and settles only when listEgress confirms completion (n#2.3)", async () => {
    await db.update(meetings).set({ recordingEnabled: true, billingPlan: "pro" }).where(eq(meetings.id, "meeting_1"));
    let clock = Date.now();
    const storage = new MemoryStorage();
    const hostRoom = new MeetingRoomHost(env(), "meeting_1", storage, {
      now: () => clock,
      whiteboardEffects: noWhiteboardEffects,
    });
    const send = (request: RoomRequest) => hostRoom.handle({ ...request, meetingId: "meeting_1" });

    const hostJoin = await join(send, hostSubject);
    await send(joined(hostJoin.participant.identity, "PA_h"));
    await hostRoom.idle();

    livekit.listEgress.mockResolvedValue([
      { egressId: "EG_1", status: EgressStatus.EGRESS_ACTIVE, streamResults: [], error: "" },
    ] as never);
    await send({
      kind: "command",
      command: { kind: "setEgress", subject: hostSubject, mode: "recording", on: true, target: null },
    });
    await hostRoom.idle();
    expect(storage.state!.egress).toMatchObject({ egressId: "EG_1", status: "active" });

    // Host stops recording, and LiveKit answers FailedPrecondition(EGRESS_ENDING) because it is still uploading.
    livekit.stopEgress.mockRejectedValueOnce(
      new TwirpError("Precondition Failed", "egress with status EGRESS_ENDING cannot be stopped", 412, "failed_precondition"),
    );
    livekit.listEgress.mockResolvedValue([
      { egressId: "EG_1", status: EgressStatus.EGRESS_ENDING, streamResults: [], error: "" },
    ] as never);
    await send({
      kind: "command",
      command: { kind: "setEgress", subject: hostSubject, mode: "recording", on: false, target: null },
    });
    await hostRoom.idle();

    // Must NOT prematurely clear egressId while still EGRESS_ENDING!
    expect(storage.state!.egress).toMatchObject({ egressId: "EG_1", status: "stopping" });

    // Next 2s listEgress poll reports EGRESS_COMPLETE -> settles cleanly.
    livekit.listEgress.mockResolvedValue([
      { egressId: "EG_1", status: EgressStatus.EGRESS_COMPLETE, streamResults: [], error: "" },
    ] as never);
    clock += 2_000;
    await hostRoom.alarm();
    await hostRoom.idle();
    expect(storage.state!.egress).toMatchObject({ egressId: null, status: null, transition: "stopped" });
  });

  it("updates caption language through the DO when pending without 500, and preserves it on token re-mint and join (n#4.8)", async () => {
    const { host, send } = room();
    const clientAttemptId = crypto.randomUUID();
    const first = await join(send, ada, clientAttemptId);
    // Attempt is pending (not joined in LiveKit yet): LiveKit would 404 if called directly.
    livekit.updateParticipant.mockRejectedValue(
      Object.assign(new Error("participant not found"), { status: 404, code: "not_found" }),
    );

    await expect(send({
      kind: "command",
      command: { kind: "setCaptionLanguage", subject: ada, attemptId: first.participant.attemptId, language: "fr" },
    })).resolves.toEqual({ kind: "ok" });
    await host.idle();
    // Pending attempt never even hit LiveKit updateParticipant.
    expect(livekit.updateParticipant).not.toHaveBeenCalled();

    // Token re-mint for the same clientAttemptId carries the updated caption language.
    const reminted = await join(send, ada, clientAttemptId);
    const claims = JSON.parse(Buffer.from(reminted.token.split(".")[1], "base64url").toString("utf8")) as {
      attributes?: Record<string, string>;
    };
    expect(reminted.participant.captionLanguage).toBe("fr");
    expect(claims.attributes?.["orbmeet.caption_language"]).toBe("fr");

    // Once joined, livekit.grant pushes the updated caption language to LiveKit.
    livekit.updateParticipant.mockReset().mockResolvedValue({});
    await send(joined(first.participant.identity, "PA_a"));
    await host.idle();
    expect(livekit.updateParticipant).toHaveBeenCalledWith(
      "meet-meeting_1",
      first.participant.identity,
      expect.objectContaining({
        attributes: expect.objectContaining({ "orbmeet.caption_language": "fr" }),
      }),
    );
  });

  it("coalesces concurrent in-flight placementFor probes with matching (from, reconnecting) key", async () => {
    const { send } = room();
    const first = await join(send, hostSubject);
    placement.calls = 0;

    let release!: () => void;
    placement.hold = new Promise<void>((resolve) => {
      release = resolve;
    });

    const j1 = send({
      kind: "join",
      join: {
        subject: hostSubject,
        admissionId: null,
        clientAttemptId: "rejoin-1",
        displayName: "host",
        captionLanguage: "en-US",
        replacesAttemptId: first.participant.attemptId,
        newGuestSecretHash: null,
      },
    });
    const j2 = send({
      kind: "join",
      join: {
        subject: ada,
        admissionId: null,
        clientAttemptId: "rejoin-2",
        displayName: "ada",
        captionLanguage: "en-US",
        replacesAttemptId: "other-attempt",
        newGuestSecretHash: null,
      },
    });

    await vi.waitFor(() => expect(placement.hold).toBeNull());
    release();
    const [r1, r2] = await Promise.all([j1, j2]);
    expect(r1).toMatchObject({ kind: "admitted" });
    expect(r2).toMatchObject({ kind: "admitted" });
    expect(placement.calls).toBe(1);
  });
});
