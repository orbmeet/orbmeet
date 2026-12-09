import * as React from "react";
import { useCommittedRef } from "@orbmeet/ui/react";
import { RoomEvent, type Room } from "livekit-client";
import { useRoomContext } from "@/modules/meetings/client/livekit-react";
import { PlaybackUnlock, type PlaybackUnlockPort } from "./playback-unlock";
import { onNextUserGesture } from "./user-gesture";
import { emitMeetingEntryDiagnostic } from "@/modules/meetings/client/entry/diagnostics";

/** What the browser is refusing to play, audio first: it is what a call cannot do without. */
type BlockedPlayback = "audio" | "video" | null;

export interface PlaybackUnlockState {
  blocked: BlockedPlayback;
  /** Retry from inside a click handler. */
  unlock: () => void;
}

function blockedPlayback(room: Room): BlockedPlayback {
  if (!room.canPlaybackAudio) return "audio";
  if (!room.canPlaybackVideo) return "video";
  return null;
}

const PLAYBACK_EVENTS = [RoomEvent.AudioPlaybackStatusChanged, RoomEvent.VideoPlaybackStatusChanged] as const;

export function usePlaybackUnlock(onUnlockAttempt?: () => void): PlaybackUnlockState {
  const room = useRoomContext();
  const controllerRef = React.useRef<PlaybackUnlock | null>(null);
  const onUnlockAttemptRef = useCommittedRef(onUnlockAttempt);
  const snapshotListenersRef = React.useRef(new Set<() => void>());

  const notifySnapshotChanged = React.useCallback(() => {
    for (const listener of snapshotListenersRef.current) listener();
  }, []);

  const subscribe = React.useCallback(
    (listener: () => void) => {
      snapshotListenersRef.current.add(listener);
      for (const event of PLAYBACK_EVENTS) room?.on(event, listener);
      return () => {
        snapshotListenersRef.current.delete(listener);
        for (const event of PLAYBACK_EVENTS) room?.off(event, listener);
      };
    },
    [room],
  );
  const getSnapshot = React.useCallback(() => (room ? blockedPlayback(room) : null), [room]);
  const blocked = React.useSyncExternalStore(subscribe, getSnapshot, () => null);

  React.useEffect(() => {
    if (!room) return;

    const port: PlaybackUnlockPort = {
      canPlay: () => blockedPlayback(room) === null,
      // Issue both `play()` calls synchronously inside the gesture and wait
      // for both to settle, then surface the first error for diagnostics.
      play: async () => {
        onUnlockAttemptRef.current?.();
        const results = await Promise.allSettled([room.startAudio(), room.startVideo()]);
        const rejected = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
        if (rejected) throw rejected.reason;
      },
      onNextUserGesture,
    };

    const unlock = new PlaybackUnlock(port, {
      onStateChange: notifySnapshotChanged,
      onDiagnostic: (event, data) => {
        emitMeetingEntryDiagnostic(
          event === "unlocked" ? "playback_unlocked" : "playback_blocked",
          {
            trigger: data.trigger,
            blocked: blockedPlayback(room) ?? undefined,
            attempts: data.attempts,
            errorName: data.error instanceof Error ? data.error.name : undefined,
          },
        );
      },
    });

    const handlePlaybackChanged = () => {
      if (blockedPlayback(room)) unlock.start();
    };
    for (const event of PLAYBACK_EVENTS) room.on(event, handlePlaybackChanged);

    controllerRef.current = unlock;
    unlock.start();

    return () => {
      for (const event of PLAYBACK_EVENTS) room.off(event, handlePlaybackChanged);
      unlock.dispose();
      if (controllerRef.current === unlock) controllerRef.current = null;
    };
  }, [notifySnapshotChanged, onUnlockAttemptRef, room]);

  const unlock = React.useCallback(() => {
    controllerRef.current?.unlockFromUserGesture();
  }, []);

  return React.useMemo(() => ({ blocked, unlock }), [blocked, unlock]);
}
