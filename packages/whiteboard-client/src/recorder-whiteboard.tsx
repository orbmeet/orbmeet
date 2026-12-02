import { useCallback, useEffect, useRef, useState } from "react";
import { SyncedWhiteboard } from "./synced-whiteboard";
import { WB_ASSET_URLS } from "./assets/engine-asset-urls";
import { useCommittedRef } from "@orbmeet/ui/react";
import { buildWhiteboardConnectUrl } from "@orbmeet/whiteboard-core/protocol";
import { decodeUnverifiedWhiteboardJwtPayload } from "@orbmeet/whiteboard-core/whiteboard-jwt";
import type { WhiteboardConnectAttempt } from "./sync/whiteboard-socket-adapter";
import type { WhiteboardClientCapabilities } from "./editor/client-capabilities";
import { isAbortError } from "./editor/abort-signals";

const RECORDER_TOKEN_REFRESH_BUFFER_MS = 60 * 1000;
const RECORDER_TOKEN_MIN_REFRESH_DELAY_MS = 30 * 1000;
const RECORDER_TOKEN_RETRY_INITIAL_MS = 2 * 1000;
const RECORDER_TOKEN_RETRY_MAX_MS = 30 * 1000;
const RECORDER_OFFLINE_REMINT_MS = 30 * 1000;
const FOLLOW_RETRY_INITIAL_MS = 500;
const FOLLOW_RETRY_MAX_MS = 10 * 1000;

export interface RecorderWhiteboardProps {
  capabilities: WhiteboardClientCapabilities;
  licenseKey?: string;
  whiteboardUrl: string;
  recorderToken: string;
  /**
   * The board the meeting presents, from its room state. The recorder follows
   * a switch by asking for access to the board the meeting presents now.
   */
  whiteboardId: string | null;
  /** Host-supplied recorder auth exchange endpoint (POST). */
  recorderAuthUrl: string;
  onStatusChange?: (status: "loading" | "ready" | "error") => void;
  onContentStateChange?: (hasContent: boolean) => void;
}

interface RecorderWhiteboardAuth {
  recorderToken: string;
  token: string;
  whiteboardUrl: string;
  /** The board this access is for. */
  documentId: string | null;
  expiresAt: number | null;
  mintedAt: number;
}

function getTokenExpiresAt(token: string): number | null {
  const decoded = decodeUnverifiedWhiteboardJwtPayload(token);
  return typeof decoded?.exp === "number" ? decoded.exp * 1000 : null;
}

async function requestRecorderWhiteboardAuth(
  recorderToken: string,
  recorderAuthUrl: string,
  signal: AbortSignal,
): Promise<RecorderWhiteboardAuth> {
  const response = await fetch(recorderAuthUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ recorderToken }),
    signal,
  });
  if (!response.ok) {
    throw new Error(`Recorder whiteboard auth failed (${response.status})`);
  }
  const payload = await response.json() as {
    token?: unknown;
    whiteboardUrl?: unknown;
    documentId?: unknown;
  };
  if (typeof payload.token !== "string" || typeof payload.whiteboardUrl !== "string") {
    throw new Error("Recorder whiteboard auth returned an invalid payload");
  }
  return {
    recorderToken,
    token: payload.token,
    whiteboardUrl: payload.whiteboardUrl,
    documentId: typeof payload.documentId === "string" ? payload.documentId : null,
    expiresAt: getTokenExpiresAt(payload.token),
    mintedAt: Date.now(),
  };
}

interface RecorderAuthRequest {
  generation: number;
  recorderToken: string;
  controller: AbortController;
  promise: Promise<RecorderWhiteboardAuth>;
}

/**
 * Recorder-side whiteboard viewer.
 *
 * Connects to the whiteboard sync server via WebSocket, exactly like a regular
 * read-only meeting participant, and follows the presenter as one does: the
 * room's navigation arrives with the document it names, so the recording
 * turns pages with the presenter.
 *
 * We deliberately avoid HTTP snapshot polling. Polling bypasses the live event
 * stream, so the recorder never receives page-change signals and the camera
 * doesn't track the host's navigation. WebSocket sync already delivers the
 * full document state on connect, making the HTTP poll entirely redundant.
 */
export function RecorderWhiteboard({
  capabilities,
  licenseKey,
  whiteboardUrl,
  recorderToken,
  whiteboardId,
  recorderAuthUrl,
  onStatusChange,
  onContentStateChange,
}: RecorderWhiteboardProps) {
  const [auth, setAuth] = useState<RecorderWhiteboardAuth | null>(null);
  const authRef = useRef<RecorderWhiteboardAuth | null>(null);
  const generationRef = useRef(0);
  const refreshInFlightRef = useRef<RecorderAuthRequest | null>(null);
  const wasOnlineRef = useRef(false);
  const droppedSinceMintRef = useRef(false);
  // Late-bound like the status callbacks in synced-whiteboard.tsx, and for a
  // sharper reason: the auth effect below aborts the in-flight request and
  // clears `auth`, and this component renders nothing without `auth`. Keying it
  // on an unmemoized `onStatusChange` — which is what a host passing an inline
  // arrow gives us — unmounted and remounted the whole canvas on every
  // unrelated host re-render, so a recording reconnected its socket and refit
  // its camera continuously. The refresh timer keyed on the same prop was
  // rescheduled from zero just as often and could never reach its ~60min
  // deadline, so the recorder token silently aged out mid-recording.
  const onStatusChangeRef = useCommittedRef(onStatusChange);

  const refreshAuth = useCallback(async () => {
    const generation = generationRef.current;
    const inFlight = refreshInFlightRef.current;
    if (
      inFlight &&
      inFlight.generation === generation &&
      inFlight.recorderToken === recorderToken
    ) {
      return inFlight.promise;
    }

    const controller = new AbortController();
    let request: RecorderAuthRequest;
    const promise = requestRecorderWhiteboardAuth(
      recorderToken,
      recorderAuthUrl,
      controller.signal,
    )
      .then((next) => {
        if (controller.signal.aborted || generationRef.current !== generation) {
          throw new DOMException("Recorder auth request is stale", "AbortError");
        }
        if (authRef.current?.documentId !== next.documentId) {
          wasOnlineRef.current = false;
        }
        droppedSinceMintRef.current = false;
        authRef.current = next;
        setAuth(next);
        return next;
      })
      .finally(() => {
        if (refreshInFlightRef.current === request) {
          refreshInFlightRef.current = null;
        }
      });
    request = { generation, recorderToken, controller, promise };
    refreshInFlightRef.current = request;
    return promise;
  }, [recorderAuthUrl, recorderToken]);

  const handleConnectionStatusChange = useCallback((status: "online" | "offline") => {
    if (status === "online") {
      wasOnlineRef.current = true;
      return;
    }
    if (!wasOnlineRef.current) return;
    wasOnlineRef.current = false;
    droppedSinceMintRef.current = true;
  }, []);

  /**
   * The access to connect with: the one held while it is not near expiry and
   * its socket has not dropped, else a new one. Any disconnect after coming
   * online (e.g. a node failover or restart) or a server rejection forces a
   * fresh exchange so the recorder discovers the board's new `whiteboardUrl`.
   */
  const getFreshAuth = useCallback(async (attempt?: WhiteboardConnectAttempt) => {
    const current = authRef.current;
    const now = Date.now();
    if (
      !attempt?.tokenRejected &&
      !droppedSinceMintRef.current &&
      current &&
      current.recorderToken === recorderToken &&
      current.expiresAt &&
      now < current.expiresAt - RECORDER_TOKEN_REFRESH_BUFFER_MS &&
      (wasOnlineRef.current || now - current.mintedAt < RECORDER_OFFLINE_REMINT_MS)
    ) {
      return current;
    }
    return refreshAuth();
  }, [recorderToken, refreshAuth]);

  useEffect(() => {
    generationRef.current += 1;
    const generation = generationRef.current;
    wasOnlineRef.current = false;
    droppedSinceMintRef.current = false;
    authRef.current = null;
    setAuth(null);
    onStatusChangeRef.current?.("loading");

    void refreshAuth().catch((error: unknown) => {
      if (generationRef.current !== generation || isAbortError(error)) return;
      onStatusChangeRef.current?.("error");
    });

    return () => {
      if (generationRef.current === generation) {
        generationRef.current += 1;
      }
      const inFlight = refreshInFlightRef.current;
      if (inFlight?.generation === generation) {
        inFlight.controller.abort();
        refreshInFlightRef.current = null;
      }
    };
  }, [onStatusChangeRef, recorderToken, refreshAuth]);

  useEffect(() => {
    if (!auth?.expiresAt || auth.recorderToken !== recorderToken) return;
    let stopped = false;
    let retryDelayMs = RECORDER_TOKEN_RETRY_INITIAL_MS;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const schedule = (delayMs: number) => {
      timer = setTimeout(() => void attemptRefresh(), delayMs);
    };
    const attemptRefresh = async () => {
      try {
        await refreshAuth();
      } catch (error) {
        if (stopped || isAbortError(error)) return;
        const current = authRef.current;
        const remainingMs = current?.expiresAt
          ? current.expiresAt - Date.now()
          : 0;
        if (remainingMs <= 0) {
          onStatusChangeRef.current?.("error");
          return;
        }
        // A proactive refresh failure does not invalidate the connected JWT.
        // Keep the live recorder mounted and retry within the token's remaining
        // lifetime. Only expiry makes the failure terminal.
        schedule(Math.min(retryDelayMs, remainingMs));
        retryDelayMs = Math.min(
          retryDelayMs * 2,
          RECORDER_TOKEN_RETRY_MAX_MS,
        );
      }
    };

    schedule(Math.max(
      auth.expiresAt - Date.now() - RECORDER_TOKEN_REFRESH_BUFFER_MS,
      RECORDER_TOKEN_MIN_REFRESH_DELAY_MS,
    ));
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [auth?.expiresAt, auth?.recorderToken, onStatusChangeRef, recorderToken, refreshAuth]);

  // The meeting switched boards: keep asking for access with bounded backoff
  // until the exchange returns the board the meeting presents now, recovering
  // from both transient auth failures and lagging replies naming the old board.
  const currentDocumentId = auth?.documentId ?? null;
  const hasMatchingAuth = Boolean(auth && auth.recorderToken === recorderToken);
  useEffect(() => {
    if (!hasMatchingAuth || !whiteboardId || currentDocumentId === whiteboardId) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let delayMs = FOLLOW_RETRY_INITIAL_MS;

    const attemptFollow = async () => {
      try {
        const next = await refreshAuth();
        if (cancelled || next.documentId === whiteboardId) return;
      } catch (error: unknown) {
        if (cancelled || isAbortError(error)) return;
        console.warn("[Recorder] Could not follow the presented whiteboard:", error);
      }
      if (cancelled) return;
      const waitMs = delayMs;
      delayMs = Math.min(delayMs * 2, FOLLOW_RETRY_MAX_MS);
      timer = setTimeout(() => {
        timer = null;
        void attemptFollow();
      }, waitMs);
    };

    void attemptFollow();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [currentDocumentId, hasMatchingAuth, refreshAuth, whiteboardId]);

  const getWebSocketUri = useCallback(async (attempt: WhiteboardConnectAttempt) => {
    const next = await getFreshAuth(attempt);
    const url = buildWhiteboardConnectUrl(
      next.whiteboardUrl || whiteboardUrl,
      next.token,
    );
    return url;
  }, [getFreshAuth, whiteboardUrl]);

  if (!auth || auth.recorderToken !== recorderToken) return null;

  return (
    <SyncedWhiteboard
      key={auth.documentId ?? "whiteboard"}
      capabilities={capabilities}
      licenseKey={licenseKey}
      whiteboardUrl={auth.whiteboardUrl || whiteboardUrl}
      token={auth.token}
      getWebSocketUri={getWebSocketUri}
      assetUrls={WB_ASSET_URLS}
      onStatusChange={(status) => {
        onStatusChange?.(status === "fatal" ? "error" : status);
      }}
      onConnectionStatusChange={handleConnectionStatusChange}
      onContentStateChange={onContentStateChange}
      aiEnabled={false}
      // The recording shows what the room is shown: it follows the presenter.
      presents
      readOnlySurface
    />
  );
}
