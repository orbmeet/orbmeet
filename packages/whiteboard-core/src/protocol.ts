/**
 * Wire-protocol route paths for the Cloudflare Durable Object whiteboard room.
 *
 * PDF rasterization/export lives on the isolated `whiteboard-pdf` container.
 */
export const WHITEBOARD_SYNC_ROUTES = {
  /** WebSocket upgrade endpoint served by the Worker and routed to `WhiteboardRoom`. */
  connect: "/api/whiteboard/connect",
} as const;

/** Subprotocol negotiated on the WebSocket handshake alongside the JWT. */
export const WHITEBOARD_WS_SUBPROTOCOL = "orbmeet-wb-v2";

/**
 * Build the WebSocket connect URL against the app's origin, upgrading the
 * protocol and carrying the auth token in the fragment (never sent to
 * intermediaries).
 */
export function buildWhiteboardConnectUrl(baseUrl: string, token: string): string {
  const url = new URL(WHITEBOARD_SYNC_ROUTES.connect, baseUrl);
  url.protocol = url.protocol === "https:" || url.protocol === "wss:" ? "wss:" : "ws:";
  url.hash = new URLSearchParams({ token }).toString();
  return url.toString();
}

/** Authoritative reconciliation for the viewer's local access-request UI. */
export function reconcileEditAccessRequestPending(
  canEditWhiteboard: boolean,
  serverPending: unknown,
): boolean {
  return !canEditWhiteboard && serverPending === true;
}
