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
  const onStatusChangeRef = useRef(onStatusChange);
  const fetchGenRef = useRef(0);
  useEffect(() => {
    authRef.current = auth;
  }, [auth]);
  useEffect(() => {
    onStatusChangeRef.current = onStatusChange;
  }, [onStatusChange]);

  const fetchAuth = useCallback(async (gen?: number): Promise<RecorderAuthState> => {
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
    if (gen === undefined || gen === fetchGenRef.current) {
      setAuth(next);
    }
    return next;
  }, [authUrl, meetingId, recorderToken, whiteboardId]);

  useEffect(() => {
    const gen = ++fetchGenRef.current;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    const retryDelaysMs = [500, 1_000, 2_000, 4_000, 8_000];
    onStatusChangeRef.current?.("loading");

    const attempt = (index: number) => {
      void fetchAuth(gen).catch(() => {
        if (gen !== fetchGenRef.current) return;
        const delay = retryDelaysMs[index];
        if (delay !== undefined) {
          retryTimer = setTimeout(() => {
            retryTimer = null;
            if (gen === fetchGenRef.current) attempt(index + 1);
          }, delay);
          return;
        }
        onStatusChangeRef.current?.("fatal");
      });
    };

    attempt(0);
    return () => {
      fetchGenRef.current += 1;
      if (retryTimer !== null) clearTimeout(retryTimer);
    };
  }, [fetchAuth]);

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
