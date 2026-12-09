import * as React from "react";
import { useCommittedRef } from "@orbmeet/ui/react";
import { RoomEvent, type Room } from "livekit-client";
import { useRoomContext } from "@/modules/meetings/client/livekit-react";
import { emitMeetingEntryDiagnostic } from "@/modules/meetings/client/entry/diagnostics";
import { onNextUserGesture } from "./user-gesture";

export type PlaybackUnlockTrigger = "auto" | "gesture" | "explicit";

export interface PlaybackUnlockPort {
  canPlay: () => boolean;
  play: () => Promise<void>;
  onNextUserGesture: (handler: () => void) => () => void;
}

export interface PlaybackUnlockOptions {
  onStateChange?: () => void;
  onDiagnostic?: (
    event: "unlocked" | "blocked" | "failed",
    data: { trigger: PlaybackUnlockTrigger; attempts: number; error?: unknown },
  ) => void;
}

export class PlaybackUnlock {
  private disposed = false;
  private disarmGesture: (() => void) | null = null;
  private attempts = 0;
  private inFlightTrigger: PlaybackUnlockTrigger | null = null;
  private attemptSeq = 0;

  constructor(
    private readonly port: PlaybackUnlockPort,
    private readonly options: PlaybackUnlockOptions = {},
  ) {}

  get blocked(): boolean {
    return !this.port.canPlay();
  }

  start(): void {
    void this.attempt("auto");
  }

  unlockFromUserGesture(): void {
    void this.attempt("explicit");
  }

  dispose(): void {
    this.disposed = true;
    this.disarm();
  }

  private async attempt(trigger: PlaybackUnlockTrigger): Promise<void> {
    if (this.disposed) return;
    if (this.inFlightTrigger !== null) {
      if (trigger === "auto" || this.inFlightTrigger !== "auto") return;
    }
    if (this.port.canPlay()) {
      this.disarm();
      return;
    }

    const seq = ++this.attemptSeq;
    this.inFlightTrigger = trigger;
    this.attempts += 1;
    const attempts = this.attempts;
    let error: unknown;
    try {
      await this.port.play();
    } catch (caught) {
      error = caught;
    } finally {
      if (this.attemptSeq === seq) this.inFlightTrigger = null;
    }
    if (this.disposed || this.attemptSeq !== seq) return;
    if (this.port.canPlay()) {
      this.disarm();
      this.options.onDiagnostic?.("unlocked", { trigger, attempts });
    } else {
      this.options.onDiagnostic?.(trigger === "auto" ? "blocked" : "failed", { trigger, attempts, error });
      this.arm();
    }
    this.options.onStateChange?.();
  }

  private arm(): void {
    if (this.disposed || this.disarmGesture) return;
    this.disarmGesture = this.port.onNextUserGesture(() => {
      this.disarmGesture = null;
      void this.attempt("gesture");
    });
  }

  private disarm(): void {
    this.disarmGesture?.();
    this.disarmGesture = null;
  }
}

type BlockedPlayback = "audio" | "video" | null;

const PLAYBACK_EVENTS = [
  RoomEvent.AudioPlaybackStatusChanged,
  RoomEvent.VideoPlaybackStatusChanged,
] as const;

function blockedPlayback(room: Room): BlockedPlayback {
  if (!room.canPlaybackAudio) return "audio";
  if (!room.canPlaybackVideo) return "video";
  return null;
}

export function usePlaybackUnlock(onUnlockAttempt?: () => void): {
  blocked: BlockedPlayback;
  unlock: () => void;
} {
  const room = useRoomContext();
  const controllerRef = React.useRef<PlaybackUnlock | null>(null);
  const onUnlockAttemptRef = useCommittedRef(onUnlockAttempt);
  const listenersRef = React.useRef(new Set<() => void>());

  const notify = React.useCallback(() => {
    for (const listener of listenersRef.current) listener();
  }, []);

  const subscribe = React.useCallback(
    (listener: () => void) => {
      listenersRef.current.add(listener);
      for (const event of PLAYBACK_EVENTS) room?.on(event, listener);
      return () => {
        listenersRef.current.delete(listener);
        for (const event of PLAYBACK_EVENTS) room?.off(event, listener);
      };
    },
    [room],
  );
  const getSnapshot = React.useCallback(() => (room ? blockedPlayback(room) : null), [room]);
  const blocked = React.useSyncExternalStore(subscribe, getSnapshot, () => null);

  React.useEffect(() => {
    if (!room) return;
    const unlock = new PlaybackUnlock(
      {
        canPlay: () => blockedPlayback(room) === null,
        play: async () => {
          onUnlockAttemptRef.current?.();
          const results = await Promise.allSettled([room.startAudio(), room.startVideo()]);
          const rejected = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
          if (rejected) throw rejected.reason;
        },
        onNextUserGesture,
      },
      {
        onStateChange: notify,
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
      },
    );

    const handleChanged = () => {
      if (blockedPlayback(room)) unlock.start();
    };
    for (const event of PLAYBACK_EVENTS) room.on(event, handleChanged);
    controllerRef.current = unlock;
    unlock.start();

    return () => {
      for (const event of PLAYBACK_EVENTS) room.off(event, handleChanged);
      unlock.dispose();
      if (controllerRef.current === unlock) controllerRef.current = null;
    };
  }, [notify, onUnlockAttemptRef, room]);

  const unlock = React.useCallback(() => {
    controllerRef.current?.unlockFromUserGesture();
  }, []);

  return React.useMemo(() => ({ blocked, unlock }), [blocked, unlock]);
}
