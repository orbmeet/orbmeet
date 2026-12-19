import { beforeEach, describe, expect, it, vi } from "vitest";
import { meetingLinks, meetings, nodeHealth, users } from "@orbmeet/db/schema";
import { createTestDb, type TestDb } from "@/test/db";
import { seedPersonalSpace } from "@/test/fixtures";
import type { MediaNode } from "@/platform/realtime/nodes";
import { liveKitMeetingRoomName } from "@/modules/meetings/contract/livekit-room";

const livekit = vi.hoisted(() => ({
  reachable: new Set<string>(),
  rooms: {} as Record<string, string[]>,
  deleted: [] as string[],
  deleteRoom: null as ((node: MediaNode, room: string) => Promise<void>) | null,
}));

vi.mock("@/platform/realtime/livekit-clients.server", () => ({
  createRoomServiceClient: (node: MediaNode) => ({
    listRooms: async () => {
      if (!livekit.reachable.has(node.id)) throw new Error(`${node.id} unreachable`);
      return (livekit.rooms[node.id] ?? []).map((name) => ({ name }));
    },
    deleteRoom: async (room: string) => {
      if (livekit.deleteRoom) return livekit.deleteRoom(node, room);
      livekit.deleted.push(`${node.id}/${room}`);
    },
  }),
}));

const { checkMediaNodes, choosePlacement, closeDrainedMeetingRooms } = await import("./media-placement.server");

async function placeMeeting(
  database: typeof db,
  config: Pick<Env, "NODES">,
  meetingId: string,
  options: { now: Date },
) {
  const meeting = await database.query.meetings.findFirst({ where: { id: meetingId }, columns: { mediaNodeId: true } });
  const node = await choosePlacement(database, config, meeting?.mediaNodeId ?? null, meetingId, options.now);
  return { node };
}

const NOW = new Date("2026-09-25T10:00:00.000Z");

function mediaNode(id: string, options: { weight?: number; capacity?: number; region?: string } = {}) {
  return {
    ...(options.region === undefined ? {} : { region: options.region }),
    ...(options.weight === undefined ? {} : { weight: options.weight }),
    media: { url: `wss://${id}.rtc.example.com`, capacity: options.capacity ?? 100, keys: { [`${id}-key`]: `${id}-secret` } },
  };
}

const env = {
  NODES: JSON.stringify({
    sg1: mediaNode("sg1", { weight: 2 }),
    my1: mediaNode("my1"),
  }),
};

let db: TestDb;
let linkCount = 0;

beforeEach(async () => {
  livekit.reachable = new Set();
  livekit.rooms = {};
  livekit.deleted = [];
  livekit.deleteRoom = null;
  db = await createTestDb();
  await db.insert(users).values({
    id: "user_1",
    name: "User One",
    email: "user@example.com",
    normalizedEmail: "user@example.com",
    createdAt: NOW,
    updatedAt: NOW,
  });
  await seedPersonalSpace(db, "user_1", { now: NOW });
});

async function seedMeeting(
  id: string,
  mediaNodeId: string | null,
  status: "open" | "ended" = "open",
  drainedAt: Date | null = null,
) {
  linkCount += 1;
  const linkId = `link_${linkCount}`;
  await db.insert(meetingLinks).values({
    id: linkId,
    code: `aaa-bbbb-aa${String.fromCharCode(96 + (linkCount % 26) + 1)}`,
    spaceId: "user_1_space",
    spaceKind: "personal",
    createdAt: NOW,
    updatedAt: NOW,
  });
  await db.insert(meetings).values({
    id,
    meetingLinkId: linkId,
    spaceId: "user_1_space",
    spaceKind: "personal",
    startedByUserId: "user_1",
    status,
    billingPrincipalType: "user",
    billingPrincipalId: "user_1",
    billingPlan: "free",
    mediaNodeId,
    startedAt: NOW,
    endedAt: status === "ended" ? NOW : null,
    drainedAt,
    updatedAt: NOW,
  });
}

async function seedHealth(nodeId: string, failures: number) {
  await db.insert(nodeHealth).values({
    nodeId,
    service: "media",
    checkedAt: NOW,
    failures,
    failingSince: failures > 0 ? NOW : null,
  });
}

describe("choosePlacement", () => {
  it("places a new Meeting on the least loaded healthy node for its weight", async () => {
    await seedHealth("sg1", 0);
    await seedHealth("my1", 0);
    // Load sg1 heavily (weight 2 -> score 3/2 = 1.5) while my1 is idle (score 0).
    await seedMeeting("mtg_load_1", "sg1");
    await seedMeeting("mtg_load_2", "sg1");
    await seedMeeting("mtg_load_3", "sg1");
    await seedMeeting("mtg_1", null);

    const { node } = await placeMeeting(db, env, "mtg_1", { now: NOW });
    expect(node.id).toBe("my1");
  });

  it("keeps a Meeting pinned on its node through one failed probe", async () => {
    await seedHealth("sg1", 1);
    await seedHealth("my1", 0);
    await seedMeeting("mtg_1", "sg1");

    const { node } = await placeMeeting(db, env, "mtg_1", { now: NOW });
    expect(node.id).toBe("sg1");
  });

  it("fails a Meeting over off a node that is down or removed from NODES", async () => {
    await seedHealth("sg1", 2);
    await seedHealth("my1", 0);
    await seedMeeting("mtg_1", "sg1");
    await seedMeeting("mtg_2", "gone1");

    expect((await placeMeeting(db, env, "mtg_1", { now: NOW })).node.id).toBe("my1");
    expect((await placeMeeting(db, env, "mtg_2", { now: NOW })).node.id).toBe("my1");
  });

  it("keeps a down Meeting's node when it answers the probe of last resort", async () => {
    await seedHealth("sg1", 2);
    await seedHealth("my1", 2);
    livekit.reachable.add("sg1");
    livekit.reachable.add("my1");
    await seedMeeting("mtg_1", "sg1");

    const { node } = await placeMeeting(db, env, "mtg_1", { now: NOW });
    expect(node.id).toBe("sg1");
  });

  it("keeps a weight-0 node's Meetings but gives it no new ones", async () => {
    const retiring = {
      NODES: JSON.stringify({
        sg1: mediaNode("sg1", { weight: 0 }),
        my1: mediaNode("my1"),
      }),
    };
    await seedHealth("sg1", 0);
    await seedHealth("my1", 0);
    await seedMeeting("mtg_existing", "sg1");
    await seedMeeting("mtg_new", null);

    expect((await placeMeeting(db, retiring, "mtg_existing", { now: NOW })).node.id).toBe("sg1");
    expect((await placeMeeting(db, retiring, "mtg_new", { now: NOW })).node.id).toBe("my1");
  });

  it("probes every node when none is known to be healthy, and refuses when none answers", async () => {
    await seedMeeting("mtg_1", null);
    await expect(placeMeeting(db, env, "mtg_1", { now: NOW })).rejects.toMatchObject({ code: "MEDIA_UNAVAILABLE" });

    livekit.reachable.add("my1");
    expect((await placeMeeting(db, env, "mtg_1", { now: NOW })).node.id).toBe("my1");
  });

  it("keeps node health monotonic on checkedAt so stale failures never overwrite newer successes", async () => {
    const { recordNodeProbe } = await import("@/platform/realtime/node-health.server");
    const later = new Date(NOW.getTime() + 5_000);
    await recordNodeProbe(db, "sg1", "media", true, later);
    const afterStaleFailure = await recordNodeProbe(db, "sg1", "media", false, NOW);
    expect(afterStaleFailure.failures).toBe(0);
    expect(afterStaleFailure.checkedAt.getTime()).toBe(later.getTime());
  });
});

describe("checkMediaNodes & closeDrainedMeetingRooms", () => {
  it("records probes, tolerates a single blip, and fails once a node is down", async () => {
    livekit.reachable.add("sg1");
    await expect(checkMediaNodes(db, env, NOW)).resolves.toBeUndefined();
    await expect(checkMediaNodes(db, env, new Date(NOW.getTime() + 60_000))).rejects.toThrow("my1");
  });

  it("closes rooms recreated for drained Meetings, leaving active/ending Meetings alone", async () => {
    livekit.reachable.add("sg1");
    livekit.reachable.add("my1");
    await seedMeeting("mtg_open", "sg1", "open", null);
    await seedMeeting("mtg_ending", "sg1", "ended", null);
    await seedMeeting("mtg_drained", "sg1", "ended", NOW);
    livekit.rooms.sg1 = [
      liveKitMeetingRoomName("mtg_open"),
      liveKitMeetingRoomName("mtg_ending"),
      liveKitMeetingRoomName("mtg_drained"),
      liveKitMeetingRoomName("mtg_other_deploy"),
    ];

    await checkMediaNodes(db, env, NOW);
    expect(livekit.deleted).toEqual([`sg1/${liveKitMeetingRoomName("mtg_drained")}`]);
  });

  it("treats LiveKit 404/not_found as already closed in closeDrainedMeetingRooms", async () => {
    await seedMeeting("mtg_drained", "sg1", "ended", NOW);
    livekit.deleteRoom = async () => {
      throw Object.assign(new Error("room not found"), { status: 404, code: "not_found" });
    };
    const node: MediaNode = { id: "sg1", region: "sg1", weight: 1, url: "wss://sg1.rtc.example.com", capacity: 100, apiKey: "k", apiSecret: "s" };
    await expect(closeDrainedMeetingRooms(db, node, [liveKitMeetingRoomName("mtg_drained")])).resolves.toBeUndefined();
  });
});
