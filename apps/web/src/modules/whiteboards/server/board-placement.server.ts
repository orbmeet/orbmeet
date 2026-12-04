import "@tanstack/react-start/server-only";
import { placeNode, type NodeLatencies } from "@orbmeet/nodes";
import type { Database } from "@orbmeet/db";
import { whiteboards } from "@orbmeet/db/schema";
import { and, eq, sql } from "drizzle-orm";
import { Errors } from "@/lib/app-errors";
import {
  isServiceDown,
  isServiceHealthy,
  probeWhiteboardNode,
  readNodeHealth,
  recordNodeProbe,
} from "@/platform/realtime/node-health.server";
import { whiteboardNodes, type WhiteboardNode } from "./config.server";

/**
 * Which node holds each board (pinned-while-up, cold-failover-only).
 *
 * A board lives on the node its row names at the generation its row gives it.
 * While that node is up (and not retired for a fresh open), the board stays
 * pinned there — we never live-migrate an active board across nodes. Only when
 * its node is absent, down, or retired does D1 reassign `syncNodeId` and bump
 * `syncGeneration`, and the surviving node cold-loads the latest R2 backup.
 */

export interface BoardPlacement {
  node: WhiteboardNode;
  generation: number;
}

export type PlacementIntent =
  | { kind: "meeting"; meetingId: string; mediaNodeId: string | null }
  | { kind: "editor"; latencies: NodeLatencies }
  | { kind: "service" };

function pickNode(
  nodes: readonly WhiteboardNode[],
  up: (node: WhiteboardNode) => boolean,
  latencies: NodeLatencies,
  spreadKey: string,
): WhiteboardNode | null {
  return placeNode(nodes.filter(up), { latency: (node) => latencies[node.id], spreadKey });
}

function chooseBoardNode(
  board: { id: string },
  nodes: readonly WhiteboardNode[],
  holder: WhiteboardNode | null,
  isHealthy: (node: WhiteboardNode) => boolean,
  isNotDown: (node: WhiteboardNode) => boolean,
  intent: PlacementIntent,
): WhiteboardNode | null {
  // Pinned-while-up: never live-migrate an active board off a reachable node,
  // even while retiring (`weight: 0`). Retiring nodes flush and close cleanly
  // on graceful shutdown; cold failover runs only once `holder` is gone or down.
  if (holder !== null && isNotDown(holder)) {
    return holder;
  }
  const latencies = intent.kind === "editor" ? intent.latencies : {};
  // Cold placement / failover: keep active (`weight > 0`) nodes ahead of
  // draining (`weight === 0`) ones, preferring healthy (`failures === 0`)
  // nodes over not-yet-down nodes within each tier.
  if (intent.kind === "meeting" && intent.mediaNodeId) {
    const meetingNode = nodes.find((node) => node.id === intent.mediaNodeId);
    if (meetingNode && isHealthy(meetingNode) && meetingNode.weight > 0) return meetingNode;
  }
  const healthyActive = pickNode(nodes, (node) => isHealthy(node) && node.weight > 0, latencies, board.id);
  if (healthyActive) return healthyActive;
  if (intent.kind === "meeting" && intent.mediaNodeId) {
    const meetingNode = nodes.find((node) => node.id === intent.mediaNodeId);
    if (meetingNode && isNotDown(meetingNode) && meetingNode.weight > 0) return meetingNode;
  }
  return (
    pickNode(nodes, (node) => isNotDown(node) && node.weight > 0, latencies, board.id)
    ?? pickNode(nodes, isHealthy, latencies, board.id)
    ?? pickNode(nodes, isNotDown, latencies, board.id)
    ?? holder
  );
}

/**
 * Where the board whose sync room is `syncRoomId` lives for `intent`,
 * reassigning it in D1 only when its current node is missing, down, or retired.
 */
export async function placeBoard(
  db: Database,
  env: Env,
  syncRoomId: string,
  intent: PlacementIntent,
): Promise<BoardPlacement | null> {
  const nodes = whiteboardNodes(env);
  if (nodes.length === 0) throw Errors.CONFIG_ERROR("Whiteboard not configured");
  for (let attempt = 0; attempt < 3; attempt++) {
    const board = await db.query.whiteboards.findFirst({
      where: { syncRoomId },
      columns: { id: true, syncNodeId: true, syncGeneration: true },
    });
    if (!board) return null;
    const health = await readNodeHealth(db, "whiteboard");
    const isHealthy = (node: WhiteboardNode) => isServiceHealthy(health.get(node.id));
    const isNotDown = (node: WhiteboardNode) => !isServiceDown(health.get(node.id));
    const holder = nodes.find((node) => node.id === board.syncNodeId) ?? null;
    const target = chooseBoardNode(board, nodes, holder, isHealthy, isNotDown, intent);
    if (!target) throw Errors.CONFIG_ERROR("Whiteboard not configured");
    if (target.id === holder?.id) return { node: holder, generation: board.syncGeneration };

    const generation = board.syncGeneration + 1;
    const [moved] = await db
      .update(whiteboards)
      // A failover is not an edit: keep the board's place in "recently updated".
      .set({ syncNodeId: target.id, syncGeneration: generation, updatedAt: sql`${whiteboards.updatedAt}` })
      .where(and(eq(whiteboards.id, board.id), eq(whiteboards.syncGeneration, board.syncGeneration)))
      .returning({ id: whiteboards.id });
    if (moved) return { node: target, generation };
  }
  throw Errors.CONFLICT("The whiteboard is moving; try again");
}

/**
 * Where a board that does not exist yet is created: of the nodes whose sync
 * servers answer, the one fastest for whoever it is for, ties spread by `spreadKey`.
 */
export async function nodeForNewBoard(
  db: Database,
  env: Env,
  latencies: NodeLatencies,
  spreadKey: string,
): Promise<WhiteboardNode> {
  const nodes = whiteboardNodes(env);
  const health = await readNodeHealth(db, "whiteboard");
  const node =
    pickNode(nodes, (candidate) => isServiceHealthy(health.get(candidate.id)) && candidate.weight > 0, latencies, spreadKey)
    ?? pickNode(nodes, (candidate) => !isServiceDown(health.get(candidate.id)) && candidate.weight > 0, latencies, spreadKey)
    ?? pickNode(nodes, (candidate) => isServiceHealthy(health.get(candidate.id)), latencies, spreadKey)
    ?? pickNode(nodes, (candidate) => !isServiceDown(health.get(candidate.id)), latencies, spreadKey)
    ?? pickNode(nodes, () => true, latencies, spreadKey);
  if (!node) throw Errors.CONFIG_ERROR("Whiteboard not configured");
  return node;
}

/**
 * The minutely check of every sync server, at its public URL: boards fail over
 * off one that keeps failing.
 */
export async function checkWhiteboardNodes(db: Database, env: Pick<Env, "NODES">, now = new Date()): Promise<void> {
  const down: string[] = [];
  await Promise.all(whiteboardNodes(env).map(async (node) => {
    const ok = await probeWhiteboardNode(node);
    const health = await recordNodeProbe(db, node.id, "whiteboard", ok, now);
    if (isServiceDown(health)) down.push(node.id);
  }));
  if (down.length > 0) {
    throw new Error(`Whiteboard nodes failed their probe: ${down.sort().join(", ")}`);
  }
}
