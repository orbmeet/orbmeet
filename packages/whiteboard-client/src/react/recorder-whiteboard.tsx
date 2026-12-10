import "./whiteboard-canvas.css";
import { useCallback, useEffect, useRef, useState } from "react";
import { buildWhiteboardConnectUrl } from "@orbmeet/whiteboard-core/protocol";
import { SyncedWhiteboard } from "./synced-whiteboard.tsx";

export interface RecorderWhiteboardProps {
  meetingId?: string;
  recorderToken: string;
  whiteboardId?: string | null;
  authUrl?: string;
  onStatusChange?: (status: "loading" | "ready" | "fatal") => void;
  onContentStateChange?: (hasContent: boolean) => void;
}

interface RecorderAuthState {
  whiteboardUrl: string;
  token: string;
  documentId: string;
  expiresAt: number;
}

const RECORDER_AUTH_PATH = "/api/whiteboard/recorder-auth";

/**
 * Self-contained headless LiveKit Egress recorder board surface.
 * Imports `whiteboard-canvas.css` directly so `/recorder` never drops styles!
 */
export function RecorderWhiteboard({
  meetingId,
  recorderToken,
  whiteboardId,
  authUrl = RECORDER_AUTH_PATH,
  onStatusChange,
  onContentStateChange,
}: RecorderWhiteboardProps) {
  const [auth, setAuth] = useState<RecorderAuthState | null>(null);
  const authRef = useRef<RecorderAuthState | null>(null);
  useEffect(() => {
    authRef.current = auth;
  }, [auth]);

  const fetchAuth = useCallback(async (): Promise<RecorderAuthState> => {
    const res = await fetch(authUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify({
        ...(meetingId ? { meetingId } : {}),
        recorderToken,
        ...(whiteboardId ? { whiteboardId } : {}),
      }),
    });
    if (!res.ok) {
      throw new Error(`Recorder auth failed (${res.status})`);
    }
    const data = (await res.json()) as {
      whiteboardUrl: string;
      token: string;
      documentId: string;
      expiresIn?: number;
      expiresInSeconds?: number;
    };
    const next: RecorderAuthState = {
      whiteboardUrl: data.whiteboardUrl,
      token: data.token,
      documentId: data.documentId,
      expiresAt: Date.now() + (data.expiresIn ?? data.expiresInSeconds ?? 3600) * 1000,
    };
    setAuth(next);
    return next;
  }, [authUrl, meetingId, recorderToken, whiteboardId]);

  useEffect(() => {
    let cancelled = false;
    onStatusChange?.("loading");
    void fetchAuth().catch(() => {
      if (!cancelled) onStatusChange?.("fatal");
    });
    return () => {
      cancelled = true;
    };
  }, [fetchAuth, onStatusChange]);

  const getWebSocketUri = useCallback(
    async ({ tokenRejected }: { tokenRejected: boolean }) => {
      const current = authRef.current;
      const fresh = !current || tokenRejected || Date.now() > current.expiresAt - 60_000
        ? await fetchAuth()
        : current;
      return buildWhiteboardConnectUrl(fresh.whiteboardUrl, fresh.token);
    },
    [fetchAuth],
  );

  if (!auth) return null;

  return (
    <SyncedWhiteboard
      key={auth.documentId}
      whiteboardId={auth.documentId}
      whiteboardUrl={auth.whiteboardUrl}
      token={auth.token}
      getWebSocketUri={getWebSocketUri}
      presents
      readOnlySurface
      onStatusChange={onStatusChange}
      onContentStateChange={onContentStateChange}
    />
  );
}
