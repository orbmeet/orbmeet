import "@tanstack/react-start/server-only";
import type { Database } from "@orbmeet/db";
import { meetings } from "@orbmeet/db/schema";
import { placeNode, type NodeLatencies } from "@orbmeet/nodes";
import { and, eq, inArray, isNotNull, ne } from "drizzle-orm";
import { Errors } from "@/lib/app-errors";
import { logError, logWarn } from "@/lib/logger";
import { boundedStatements } from "@/platform/database/db-batching";
import { createRoomServiceClient } from "@/platform/realtime/livekit-clients.server";
import { mediaNodes, type MediaNode } from "@/platform/realtime/nodes";
import {
  isServiceDown,
  isServiceHealthy,
  probeMediaNode,
  readNodeHealth,
  recordNodeProbe,
  type NodeHealthRow,
} from "@/platform/realtime/node-health.server";
import { isLiveKitMissingError } from "../media/livekit-removal";
import { meetingIdFromLiveKitRoom } from "@/modules/meetings/contract/livekit-room";

function chooseMediaNode(
  nodes: readonly MediaNode[],
  health: ReadonlyMap<string, NodeHealthRow>,
  latencies: NodeLatencies,
  spreadKey: string,
): MediaNode | null {
  return placeNode(nodes.filter((node) => isServiceHealthy(health.get(node.id))), {
    latency: (node) => latencies[node.id],
    spreadKey,
  });
}

async function probeNow(
  db: Database,
  nodes: readonly MediaNode[],
  health: ReadonlyMap<string, NodeHealthRow>,
  now: Date,
): Promise<ReadonlyMap<string, NodeHealthRow>> {
  const rows = await Promise.all(
    nodes.map(async (node) => recordNodeProbe(db, node.id, "media", (await probeMediaNode(node)) !== null, now)),
  );
  return new Map([...health, ...rows.map((row) => [row.nodeId, row] as const)]);
}

/**
 * The node a Meeting uses (pinned-while-up).
 *
 * A Meeting stays pinned to its node while that node is configured and not
 * marked down by health probes. Only when a Meeting has no node yet, its node
 * was removed from NODES, or health probes marked it down do we choose another
 * healthy node.
 */
export async function choosePlacement(
  db: Database,
  env: Pick<Env, "NODES">,
  currentNodeId: string | null,
  latencies: NodeLatencies,
  spreadKey = "",
  now = new Date(),
): Promise<MediaNode> {
  const nodes = [...mediaNodes(env).values()];
  let health = await readNodeHealth(db, "media");
  const current = currentNodeId ? mediaNodes(env).get(currentNodeId) : undefined;
  if (current && !isServiceDown(health.get(current.id))) return current;

  let target = chooseMediaNode(nodes, health, latencies, spreadKey);
  if (!target) {
    const askable = nodes.filter((node) => node.weight > 0 || node.id === current?.id);
    health = await probeNow(db, askable, health, now);
    target = chooseMediaNode(nodes, health, latencies, spreadKey);
  }
  if (current && isServiceHealthy(health.get(current.id))) return current;
  if (!target) throw Errors.MEDIA_UNAVAILABLE();
  return target;
}

/**
 * Rooms the node still hosts for open Meetings placed on another node: the
 * node was taken for down and its Meetings moved, but it kept running. Rooms
 * of ended Meetings are left to teardown.
 */
async function abandonedRooms(db: Database, node: MediaNode, rooms: readonly string[]): Promise<string[]> {
  const byMeeting = new Map<string, string>();
  for (const room of rooms) {
    const meetingId = meetingIdFromLiveKitRoom(room);
    if (meetingId) byMeeting.set(meetingId, room);
  }
  const abandoned: string[] = [];
  const lookups = boundedStatements([...byMeeting.keys()], (ids) =>
    db
      .select({ id: meetings.id })
      .from(meetings)
      .where(and(
        inArray(meetings.id, ids),
        eq(meetings.status, "open"),
        ne(meetings.mediaNodeId, node.id),
      )));
  for (const lookup of lookups) {
    abandoned.push(...(await lookup).map(({ id }) => byMeeting.get(id)!));
  }
  return abandoned;
}

const MAX_ABANDONED_ROOM_DRAIN_PASSES = 3;

async function isRoomStillAbandoned(db: Database, meetingId: string, nodeId: string): Promise<boolean> {
  const row = await db.query.meetings.findFirst({
    where: { id: meetingId },
    columns: { status: true, mediaNodeId: true },
  });
  return Boolean(row && row.status === "open" && row.mediaNodeId !== nodeId);
}

/**
 * Close a room its Meeting has left. Re-checks D1 placement before kicking and
 * before deleting so a Meeting that returned to this node is never torn down,
 * and drains reconnecting participants across bounded passes before deleting.
 */
async function closeAbandonedRoom(db: Database, node: MediaNode, room: string): Promise<boolean> {
  const meetingId = meetingIdFromLiveKitRoom(room);
  if (!meetingId) return false;
  const roomService = createRoomServiceClient(node);

  for (let pass = 0; pass < MAX_ABANDONED_ROOM_DRAIN_PASSES; pass++) {
    if (!(await isRoomStillAbandoned(db, meetingId, node.id))) return false;
    let participants;
    try {
      participants = await roomService.listParticipants(room);
    } catch (error) {
      if (isLiveKitMissingError(error)) return true;
      throw error;
    }
    if (participants.length === 0) break;
    if (!(await isRoomStillAbandoned(db, meetingId, node.id))) return false;
    const removals = await Promise.allSettled(
      participants.map((p) => roomService.removeParticipant(room, p.identity)),
    );
    const unexpected = removals.find(
      (result): result is PromiseRejectedResult =>
        result.status === "rejected" && !isLiveKitMissingError(result.reason),
    );
    if (unexpected) throw unexpected.reason;
  }

  if (!(await isRoomStillAbandoned(db, meetingId, node.id))) return false;
  try {
    await roomService.deleteRoom(room);
  } catch (error) {
    if (!isLiveKitMissingError(error)) throw error;
  }
  return true;
}

/**
 * Rooms a node holds for Meetings that are over and drained.
 */
async function drainedMeetingRooms(db: Database, rooms: readonly string[]): Promise<string[]> {
  const byMeeting = new Map<string, string>();
  for (const room of rooms) {
    const meetingId = meetingIdFromLiveKitRoom(room);
    if (meetingId) byMeeting.set(meetingId, room);
  }
  const drained: string[] = [];
  const lookups = boundedStatements([...byMeeting.keys()], (ids) =>
    db
      .select({ id: meetings.id })
      .from(meetings)
      .where(and(inArray(meetings.id, ids), isNotNull(meetings.drainedAt))));
  for (const lookup of lookups) {
    drained.push(...(await lookup).map(({ id }) => byMeeting.get(id)!));
  }
  return drained;
}

/** Close whichever of `rooms` on `node` belong to drained Meetings. */
export async function closeDrainedMeetingRooms(
  db: Database,
  node: MediaNode,
  rooms: readonly string[],
): Promise<void> {
  const drained = await drainedMeetingRooms(db, rooms);
  if (drained.length === 0) return;
  const roomService = createRoomServiceClient(node);
  const results = await Promise.allSettled(drained.map((room) => roomService.deleteRoom(room)));
  const failures: unknown[] = [];
  results.forEach((result, index) => {
    if (result.status === "fulfilled") {
      logWarn("[media-nodes] Closed a room whose Meeting is over", { room: drained[index], node: node.id });
    } else if (!isLiveKitMissingError(result.reason)) {
      failures.push(result.reason);
    }
  });
  if (failures.length > 0) {
    throw new AggregateError(failures, `Could not close ${failures.length} room(s) of drained Meetings on ${node.id}`);
  }
}

/** Minutely check: probe every configured media node and close rooms of drained Meetings. */
export async function checkMediaNodes(
  db: Database,
  env: Pick<Env, "NODES">,
  now = new Date(),
): Promise<void> {
  const down: string[] = [];
  await Promise.all([...mediaNodes(env).values()].map(async (node) => {
    const rooms = await probeMediaNode(node);
    const health = await recordNodeProbe(db, node.id, "media", rooms !== null, now);
    if (rooms === null) {
      if (isServiceDown(health)) down.push(node.id);
      return;
    }
    await closeDrainedMeetingRooms(db, node, rooms).catch((error: unknown) => {
      logError("[media-nodes] Could not close rooms of drained Meetings", { node: node.id }, error);
    });
    const abandoned = await abandonedRooms(db, node, rooms);
    const results = await Promise.allSettled(abandoned.map((room) => closeAbandonedRoom(db, node, room)));
    results.forEach((result, index) => {
      if (result.status === "fulfilled") {
        if (result.value) {
          logWarn("[media-nodes] Closed a room whose Meeting moved to another node", { room: abandoned[index], node: node.id });
        }
      } else {
        logError("[media-nodes] Could not close a room whose Meeting moved", { room: abandoned[index], node: node.id }, result.reason);
      }
    });
  }));
  if (down.length > 0) {
    throw new Error(`Media nodes failed their probe: ${down.sort().join(", ")}`);
  }
}
