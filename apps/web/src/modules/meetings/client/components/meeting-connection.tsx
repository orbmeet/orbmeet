import * as React from "react";
import {
  ConnectionState,
  MediaDeviceFailure,
  Room,
  RoomEvent,
  type DisconnectReason,
  type RoomConnectOptions,
  type RoomOptions,
} from "livekit-client";
import { useCommittedRef } from "@orbmeet/ui/react";
import { RoomContext } from "@/modules/meetings/client/livekit-react";
import { emitMeetingEntryDiagnostic } from "@/modules/meetings/client/entry/diagnostics";
import { disposeUnconnectedRoom } from "@/modules/meetings/client/media/audio-session";
import type { MeetingMedia } from "@/modules/meetings/client/media/meeting-media";

/**
 * Leave the room when the page is hidden for good or put in the back/forward
 * cache. Only `pagehide` is trusted to mean that.
 */
export function leaveRoomOnPageHide(
  room: Pick<Room, "disconnect">,
  onPageUnload: () => void,
  onBfcacheSuspend?: () => void,
): () => void {
  const handlePageHide = (event: PageTransitionEvent) => {
    if (!event.persisted) onPageUnload();
    else onBfcacheSuspend?.();
    void room.disconnect().catch(() => undefined);
  };
  window.addEventListener("pagehide", handlePageHide);
  return () => window.removeEventListener("pagehide", handlePageHide);
}

interface MeetingConnectionProps {
  linkId?: string | number;
  serverUrl: string;
  token: string;
  connectOptions?: RoomConnectOptions;
  options: RoomOptions;
  /** Route-scoped media engine that publishes its owned tracks on SignalConnected. */
  media?: MeetingMedia;
  fallback: React.ReactNode;
  children: React.ReactNode;
  onConnected: () => void;
  onDisconnected: (reason?: DisconnectReason) => void;
  /** The page is going away for good; the room is left right after. */
  onPageUnload: () => void;
  onError: (error: unknown) => void;
  onMediaDeviceFailure: (
    failure?: MediaDeviceFailure,
    kind?: MediaDeviceKind,
  ) => void;
}

/**
 * Owns one immutable LiveKit connection attempt.
 *
 * The meeting UI stays unmounted until `RoomEvent.Connected` so heavy surfaces
 * (whiteboard, captions, panels) stay off the signaling critical path. Local
 * capture lives in `MeetingMedia` above this component, so `SignalConnected`
 * simply attaches the room and publishes already-warm tracks.
 */
export function MeetingConnection({
  linkId,
  serverUrl,
  token,
  connectOptions,
  options,
  media,
  fallback,
  children,
  onConnected,
  onDisconnected,
  onPageUnload,
  onError,
  onMediaDeviceFailure,
}: MeetingConnectionProps) {
  const [room] = React.useState(() =>
    media && linkId !== undefined
      ? media.audioSession.claimRoomForLink(linkId, options)
      : new Room(options),
  );
  const [connection] = React.useState(() => ({
    serverUrl,
    token,
    connectOptions,
  }));
  const [connected, setConnected] = React.useState(false);
  const disconnectPromiseRef = React.useRef<Promise<void>>(Promise.resolve());

  const callbacksRef = useCommittedRef({
    onConnected,
    onDisconnected,
    onPageUnload,
    onError,
    onMediaDeviceFailure,
  });
  const reconnectStartedAtRef = React.useRef<number | null>(null);
  const bfcacheSuspendedRef = React.useRef(false);

  React.useEffect(() => {
    const handleSignalConnected = () => {
      media?.attachRoom(room);
    };
    const handleConnected = () => {
      setConnected(true);
      callbacksRef.current.onConnected();
    };
    const handleDisconnected = (reason?: DisconnectReason) => {
      setConnected(false);
      media?.detachRoom(room);
      emitMeetingEntryDiagnostic("livekit_disconnected", {
        reason: reason === undefined ? "unknown" : String(reason),
        reconnectDurationMs:
          reconnectStartedAtRef.current === null
            ? undefined
            : Math.round(performance.now() - reconnectStartedAtRef.current),
      });
      reconnectStartedAtRef.current = null;
      if (bfcacheSuspendedRef.current) return;
      callbacksRef.current.onDisconnected(reason);
    };
    const handleReconnecting = () => {
      if (reconnectStartedAtRef.current !== null) return;
      reconnectStartedAtRef.current = performance.now();
      emitMeetingEntryDiagnostic("livekit_reconnecting");
    };
    const handleReconnected = () => {
      const startedAt = reconnectStartedAtRef.current;
      reconnectStartedAtRef.current = null;
      emitMeetingEntryDiagnostic("livekit_reconnected", {
        reconnectDurationMs:
          startedAt === null ? undefined : Math.round(performance.now() - startedAt),
      });
    };
    const handleMediaDeviceError = (error: Error, kind?: MediaDeviceKind) => {
      callbacksRef.current.onMediaDeviceFailure(
        MediaDeviceFailure.getFailure(error),
        kind,
      );
    };

    room
      .on(RoomEvent.SignalConnected, handleSignalConnected)
      .on(RoomEvent.Connected, handleConnected)
      .on(RoomEvent.Reconnecting, handleReconnecting)
      .on(RoomEvent.Reconnected, handleReconnected)
      .on(RoomEvent.Disconnected, handleDisconnected)
      .on(RoomEvent.MediaDevicesError, handleMediaDeviceError);

    return () => {
      media?.detachRoom(room);
      room
        .off(RoomEvent.SignalConnected, handleSignalConnected)
        .off(RoomEvent.Connected, handleConnected)
        .off(RoomEvent.Reconnecting, handleReconnecting)
        .off(RoomEvent.Reconnected, handleReconnected)
        .off(RoomEvent.Disconnected, handleDisconnected)
        .off(RoomEvent.MediaDevicesError, handleMediaDeviceError);
    };
  }, [callbacksRef, media, room]);

  React.useEffect(
    () =>
      leaveRoomOnPageHide(
        room,
        () => callbacksRef.current.onPageUnload(),
        () => {
          bfcacheSuspendedRef.current = true;
        },
      ),
    [callbacksRef, room],
  );

  React.useEffect(() => {
    let hiddenAt: number | null = null;
    const handleVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        hiddenAt = performance.now();
        emitMeetingEntryDiagnostic("page_hidden", { connectionState: room.state });
        return;
      }
      emitMeetingEntryDiagnostic("page_visible", {
        connectionState: room.state,
        hiddenForMs: hiddenAt === null ? undefined : Math.round(performance.now() - hiddenAt),
      });
      hiddenAt = null;
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => document.removeEventListener("visibilitychange", handleVisibilityChange);
  }, [room]);

  React.useEffect(() => {
    let active = true;

    void disconnectPromiseRef.current
      .then(() => {
        if (!active) return;
        return room.connect(
          connection.serverUrl,
          connection.token,
          connection.connectOptions,
        );
      })
      .catch((error) => {
        if (active) callbacksRef.current.onError(error);
      });

    return () => {
      active = false;
      const wasDisconnected = room.state === ConnectionState.Disconnected;
      disconnectPromiseRef.current = room.disconnect().catch(() => undefined);
      if (wasDisconnected) {
        disposeUnconnectedRoom(room);
      }
    };
  }, [callbacksRef, connection, room]);

  return (
    <div>
      <RoomContext.Provider value={room}>
        {connected ? children : fallback}
      </RoomContext.Provider>
    </div>
  );
}
