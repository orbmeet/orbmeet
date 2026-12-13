import "@tanstack/react-start/server-only";
import { whiteboardNodes as nodesRunningWhiteboardPdf, type WhiteboardNode } from "@/platform/realtime/nodes";

export type { WhiteboardNode };

/**
 * The self-hosted nodes running the isolated `whiteboard-pdf` sidecar, from
 * `NODES`. Empty when `NODES` is unusable or no node runs PDF export.
 */
export function whiteboardNodes(env: Pick<Env, "NODES">): WhiteboardNode[] {
  try {
    return [...nodesRunningWhiteboardPdf(env).values()];
  } catch {
    return [];
  }
}

/**
 * Whether collaborative whiteboards are configured. Whiteboards run natively
 * on Cloudflare Durable Objects (`WHITEBOARD_ROOM`) using `AUTH_SECRET` for
 * JWT signing — no self-hosted whiteboard sync node is required.
 */
export function isWhiteboardConfigured(env: Partial<Pick<Env, "AUTH_SECRET" | "WHITEBOARD_ROOM">>): boolean {
  return Boolean(env.AUTH_SECRET?.trim());
}
