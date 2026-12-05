import * as React from "react";
import type { Room } from "livekit-client";
import { useNow } from "@/lib/hooks/use-now";
import { logError } from "@/lib/logger";
import type { MeetingRoomState } from "@/modules/meetings/contract/live-state";
import { setCountdown } from "@/modules/meetings/server/runtime/live.functions";
import type { MeetingClockSync } from "./meeting-clock";
import { useMeetingRoomState } from "./use-meeting-live-state";

/** The longest countdown a moderator can start. */
const MAX_COUNTDOWN_MINUTES = 999;

export interface SharedCountdownState {
  endsAtMs: number | null;
  serverClockOffsetMs: number;
  active: boolean;
  done: boolean;
  canControl: boolean;
  start: (minutes: number) => boolean;
  stop: () => boolean;
}

/**
 * Samples remaining countdown seconds inside a leaf display component so the
 * 2 Hz clock tick never re-renders the root `LiveMeeting` or whiteboard tree.
 */
export function useCountdownRemainingSeconds(
  countdown: Pick<SharedCountdownState, "endsAtMs" | "serverClockOffsetMs" | "active">,
  enabled = true,
): number {
  const ticking = enabled && countdown.active && countdown.endsAtMs !== null;
  const now = useNow(500, ticking);
  if (countdown.endsAtMs === null) return 0;
  return Math.max(0, Math.ceil((countdown.endsAtMs - (now + countdown.serverClockOffsetMs)) / 1_000));
}

/**
 * The meeting's countdown, kept by its coordinator in room metadata. Its end
 * is in the server's clock, which `meetingClock` reconciles this client to.
 */
export function useSharedCountdown({
  room,
  roomState: providedRoomState,
  meetingId,
  connectionId,
  canControl,
  meetingClock,
}: {
  room: Room | undefined;
  roomState?: MeetingRoomState | null;
  meetingId: string;
  connectionId: string;
  canControl: boolean;
  meetingClock: MeetingClockSync;
}): SharedCountdownState {
  const roomState = useMeetingRoomState(room, providedRoomState);
  const endsAtMs = roomState?.countdown.endsAt ?? null;
  const offsetMs = meetingClock.serverClockOffsetMs;
  const [expiredForEndsAt, setExpiredForEndsAt] = React.useState<number | null>(null);

  // Schedule a single wake-up at expiry instead of polling at 2 Hz at the root
  // of LiveMeeting. Leaf clock displays sample `useCountdownRemainingSeconds`.
  React.useLayoutEffect(() => {
    if (endsAtMs === null) return;
    let timer: number | undefined;
    const schedule = () => {
      if (timer !== undefined) window.clearTimeout(timer);
      const remainingMs = endsAtMs - (Date.now() + offsetMs);
      if (remainingMs <= 0) {
        setExpiredForEndsAt(endsAtMs);
        return;
      }
      timer = window.setTimeout(schedule, Math.min(remainingMs, 60_000));
    };
    const handleVisibility = () => {
      if (document.visibilityState === "visible") schedule();
    };
    schedule();
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      if (timer !== undefined) window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, [endsAtMs, offsetMs]);

  const expired = endsAtMs !== null && expiredForEndsAt === endsAtMs;

  const send = React.useCallback((endsAt: number | null) => {
    if (!canControl) return false;
    setCountdown({ data: { meetingId, connectionId, endsAtMs: endsAt } }).catch((error: unknown) => {
      logError("[Meeting] Countdown update failed:", error);
    });
    return true;
  }, [canControl, connectionId, meetingId]);

  return {
    endsAtMs,
    serverClockOffsetMs: offsetMs,
    active: endsAtMs !== null && !expired,
    done: endsAtMs !== null && expired,
    canControl,
    start: React.useCallback((minutes: number) => {
      if (!Number.isFinite(minutes) || minutes <= 0 || minutes > MAX_COUNTDOWN_MINUTES) return false;
      return send(Date.now() + offsetMs + Math.round(minutes * 60_000));
    }, [offsetMs, send]),
    stop: React.useCallback(() => send(null), [send]),
  };
}
