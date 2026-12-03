// Best-effort browser diagnostics and error reporting using `keepalive` fetch
// so reports made as a tab closes still leave without a client-side retry queue.

const TAB_KEY = "orbmeet:telemetry-tab";

let memoryTabId: string | undefined;

/** This tab's id: the same across reloads, so its reports join up. */
export function telemetryTabId(): string {
  try {
    const stored = sessionStorage.getItem(TAB_KEY);
    if (stored) return stored;
    const id = crypto.randomUUID();
    sessionStorage.setItem(TAB_KEY, id);
    return id;
  } catch {
    memoryTabId ??= crypto.randomUUID();
    return memoryTabId;
  }
}

/** Send one telemetry report to `endpoint` (fire-and-forget). */
export function postTelemetry(endpoint: string, body: unknown): void {
  if (typeof window === "undefined") return;
  void fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    keepalive: true,
  }).catch(() => {});
}
