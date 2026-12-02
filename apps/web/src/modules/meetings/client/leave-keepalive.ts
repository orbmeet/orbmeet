/**
 * Tell the server this tab's connection has left as the page unloads.
 * Uses `keepalive: true` so the browser delivers the POST after the tab closes.
 */
export function sendLeaveKeepalive(meetingId: string, connectionId: string): void {
  if (typeof fetch !== "function") return;
  void fetch("/api/meetings/leave", {
    method: "POST",
    credentials: "same-origin",
    keepalive: true,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ meetingId, connectionId }),
  }).catch(() => undefined);
}
