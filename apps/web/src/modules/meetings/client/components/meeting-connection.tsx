import * as React from "react";
import { RoomContext } from "@/modules/meetings/client/livekit-react";
import {
  ConnectionState,
  MediaDeviceFailure,
  Room,
  RoomEvent,
  Track,
  type DisconnectReason,
  type LocalAudioTrack,
  type LocalVideoTrack,
  type RoomConnectOptions,
  type RoomOptions,
} from "livekit-client";
import type { BackgroundProcessorWrapper } from "@livekit/track-processors";
import { emitMeetingEntryDiagnostic } from "@/modules/meetings/client/entry/diagnostics";
import {
  disposeUnconnectedRoom,
  type MeetingAudioSession,
} from "@/modules/meetings/client/audio/audio-session";
import { installMeetingMicrophoneSpeechHint } from "@/modules/meetings/client/audio/speech-content-hint";
import { useCommittedRef } from "@orbmeet/ui/react";
import {
  InitialMeetingMediaContext,
  type InitialMeetingMediaResult,
} from "@/modules/meetings/client/initial-meeting-media";
import { isPageVisible } from "@/modules/meetings/client/page-visibility";
import {
  AUDIO_PUBLISH_OPTIONS,
  getCameraPublishOptions,
} from "@/modules/meetings/client/media-quality";
import type { PreJoinMediaHandoff, StagedPreJoinMedia } from "@/modules/meetings/client/media-handoff";
import {
  enableCameraWithBackground,
  isBackgroundEffectActive,
  processorMatchesEffect,
  rawCameraTrack,
  type BackgroundMode,
  type CameraEnableParticipant,
} from "@/modules/meetings/client/camera-background";

type InitialMediaParticipant = CameraEnableParticipant &
  Pick<Room["localParticipant"], "setMicrophoneEnabled"> &
  Partial<Pick<Room["localParticipant"], "publishTrack">>;

function stopUnusedTrack(track: LocalAudioTrack | LocalVideoTrack | null | undefined): void {
  if (!track) return;
  const processed = track.mediaStreamTrack;
  try {
    track.stop();
  } catch {
    // Ignore stop errors during cleanup.
  }
  try {
    processed?.stop();
  } catch {
    // Ignore already-stopped track errors.
  }
}

function stagedVideoMatchesBackground(
  videoTrack: LocalVideoTrack,
  backgroundEffect?: { mode: BackgroundMode; imagePath: string | null },
): boolean {
  const existingProcessor = videoTrack.getProcessor?.() as BackgroundProcessorWrapper | undefined;
  if (!isBackgroundEffectActive(backgroundEffect)) {
    return !existingProcessor;
  }
  return Boolean(existingProcessor && processorMatchesEffect(existingProcessor, backgroundEffect));
}

/**
 * Publishes the participant's initial microphone and camera.
 *
 * When live tracks were handed off from PreJoinScreen, they are published
 * directly without re-calling `getUserMedia` or re-initializing MediaPipe:
 * - A handed-off mic track is published muted if the participant chose to join
 *   muted, keeping WebKit's active-capture permission grant alive so unmuting
 *   later never triggers a permission prompt or "Enable audio" banner.
 * - A handed-off camera track keeps its attached background processor.
 */
export async function publishInitialMeetingMedia(
  participant: InitialMediaParticipant,
  settings: {
    audioEnabled: boolean;
    videoEnabled: boolean;
    backgroundEffect?: { mode: BackgroundMode; imagePath: string | null };
    stagedMedia?: StagedPreJoinMedia;
    signal?: AbortSignal;
  },
): Promise<InitialMeetingMediaResult> {
  const hiddenAtStart = !isPageVisible();
  const { stagedMedia, signal } = settings;

  const publishAudio = async () => {
    const stagedAudio = stagedMedia?.audioTrack ?? null;
    if (signal?.aborted) {
      stopUnusedTrack(stagedAudio);
      return;
    }
    if (
      settings.audioEnabled &&
      stagedAudio &&
      stagedAudio.mediaStreamTrack?.readyState === "live" &&
      typeof participant.publishTrack === "function"
    ) {
      try {
        if (stagedAudio.isMuted) {
          await stagedAudio.unmute();
        }
        if (signal?.aborted) {
          stopUnusedTrack(stagedAudio);
          return;
        }
        await participant.publishTrack(stagedAudio, {
          ...AUDIO_PUBLISH_OPTIONS,
          source: Track.Source.Microphone,
        });
        return;
      } catch (error) {
        stopUnusedTrack(stagedAudio);
        throw error;
      }
    }
    stopUnusedTrack(stagedAudio);
    if (signal?.aborted) return;
    if (settings.audioEnabled) {
      await participant.setMicrophoneEnabled(true);
    } else {
      await participant.setMicrophoneEnabled(false);
    }
  };

  const publishCamera = async () => {
    const stagedVideo = stagedMedia?.videoTrack ?? null;
    if (signal?.aborted) {
      stopUnusedTrack(stagedVideo);
      return;
    }
    if (
      settings.videoEnabled &&
      stagedVideo &&
      rawCameraTrack(stagedVideo)?.readyState === "live" &&
      stagedVideoMatchesBackground(stagedVideo, settings.backgroundEffect) &&
      typeof participant.publishTrack === "function"
    ) {
      try {
        await participant.publishTrack(stagedVideo, {
          ...getCameraPublishOptions(),
          source: Track.Source.Camera,
        });
        return;
      } catch (error) {
        stopUnusedTrack(stagedVideo);
        throw error;
      }
    }
    stopUnusedTrack(stagedVideo);
    if (signal?.aborted) return;
    if (settings.videoEnabled) {
      await enableCameraWithBackground(participant, {
        backgroundEffect: settings.backgroundEffect,
        signal,
      });
    } else {
      await participant.setCameraEnabled(false);
    }
  };

  const [audio, video] = await Promise.allSettled([publishAudio(), publishCamera()]);

  return {
    audioError: audio.status === "rejected" ? audio.reason : null,
    videoError: video.status === "rejected" ? video.reason : null,
    wasHidden: hiddenAtStart || !isPageVisible(),
  };
}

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
  /** Route audio session owning the Join-tap pre-unlocked Room. */
  audioSession?: MeetingAudioSession;
  /** Optional live pre-join tracks staged on PreJoinScreen unmount. */
  handoff?: PreJoinMediaHandoff;
  audioEnabled: boolean;
  videoEnabled: boolean;
  backgroundEffect?: { mode: BackgroundMode; imagePath: string | null };
  fallback: React.ReactNode;
  children: React.ReactNode;
  onConnected: () => void;
  onInitialMediaSettled?: (result: InitialMeetingMediaResult) => void;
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
 * The meeting UI is intentionally not mounted until RoomEvent.Connected. This
 * keeps tldraw, captions, panels, and their effects out of the critical path
 * between receiving credentials and opening the LiveKit signaling socket.
 */
export function MeetingConnection({
  linkId,
  serverUrl,
  token,
  connectOptions,
  options,
  audioSession,
  handoff,
  audioEnabled,
  videoEnabled,
  backgroundEffect,
  fallback,
  children,
  onConnected,
  onInitialMediaSettled,
  onDisconnected,
  onPageUnload,
  onError,
  onMediaDeviceFailure,
}: MeetingConnectionProps) {
  const [room] = React.useState(() =>
    audioSession && linkId !== undefined
      ? audioSession.claimRoomForLink(linkId, options)
      : new Room(options),
  );
  const [connection] = React.useState(() => ({
    serverUrl,
    token,
    connectOptions,
  }));
  const [initialMedia] = React.useState(() => ({
    audioEnabled,
    videoEnabled,
    backgroundEffect,
  }));
  const [connected, setConnected] = React.useState(false);
  const [initialMediaSettled, setInitialMediaSettled] =
    React.useState<Promise<InitialMeetingMediaResult> | null>(null);
  const disconnectPromiseRef = React.useRef<Promise<void>>(Promise.resolve());
  const handoffRef = useCommittedRef(handoff);

  const callbacksRef = useCommittedRef({
    onConnected,
    onInitialMediaSettled,
    onDisconnected,
    onPageUnload,
    onError,
    onMediaDeviceFailure,
  });
  const initialMediaPromiseRef = React.useRef<Promise<InitialMeetingMediaResult> | null>(null);
  const reconnectStartedAtRef = React.useRef<number | null>(null);
  const bfcacheSuspendedRef = React.useRef(false);

  React.useEffect(() => {
    const disposeSpeechHint = installMeetingMicrophoneSpeechHint(room);
    const publishAbort = new AbortController();

    const handleSignalConnected = () => {
      const stagedMedia = handoffRef.current ? handoffRef.current.take() : undefined;
      initialMediaPromiseRef.current = publishInitialMeetingMedia(
        room.localParticipant,
        {
          ...initialMedia,
          stagedMedia,
          signal: publishAbort.signal,
        },
      );
    };
    const handleConnected = () => {
      setConnected(true);
      callbacksRef.current.onConnected();
      const pending =
        initialMediaPromiseRef.current ??
        Promise.resolve<InitialMeetingMediaResult>({ audioError: null, videoError: null });
      setInitialMediaSettled(pending);
      void pending.then((result) => callbacksRef.current.onInitialMediaSettled?.(result));
    };
    const handleDisconnected = (reason?: DisconnectReason) => {
      setConnected(false);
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
      publishAbort.abort();
      disposeSpeechHint();
      room
        .off(RoomEvent.SignalConnected, handleSignalConnected)
        .off(RoomEvent.Connected, handleConnected)
        .off(RoomEvent.Reconnecting, handleReconnecting)
        .off(RoomEvent.Reconnected, handleReconnected)
        .off(RoomEvent.Disconnected, handleDisconnected)
        .off(RoomEvent.MediaDevicesError, handleMediaDeviceError);
    };
  }, [callbacksRef, handoffRef, initialMedia, room]);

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
        <InitialMeetingMediaContext.Provider value={initialMediaSettled}>
          {connected ? children : fallback}
        </InitialMeetingMediaContext.Provider>
      </RoomContext.Provider>
    </div>
  );
}
