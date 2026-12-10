/**
 * Wire-protocol route paths of the lean whiteboard sync server.
 *
 * Notice what is intentionally NOT here:
 * - PDF rasterization/export lives on the isolated `whiteboard-pdf` container.
 * - URL unfurling, Orb AI, and cold R2 snapshot reads/copies live in the Worker.
 */
export const WHITEBOARD_SYNC_ROUTES = {
  /** WebSocket upgrade endpoint. */
  connect: "/connect",
  /** Health probe endpoint. */
  health: "/health",
} as const;

/** Subprotocol negotiated on the WebSocket handshake alongside the JWT. */
export const WHITEBOARD_WS_SUBPROTOCOL = "orbmeet-wb-v2";

/** Resolve a sync-server wire route against the server's base URL. */
export function whiteboardSyncUrl(baseUrl: string, route: string): string {
  return new URL(route, baseUrl).toString();
}

/**
 * Build the sync server's WebSocket connect URL, upgrading the protocol and
 * carrying the auth token in the fragment (never sent to intermediaries).
 */
export function buildWhiteboardConnectUrl(baseUrl: string, token: string): string {
  const url = new URL(WHITEBOARD_SYNC_ROUTES.connect, baseUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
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
