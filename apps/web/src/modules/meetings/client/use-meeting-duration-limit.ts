import * as React from "react";
import type { Room } from "livekit-client";
import type { useToast } from "@orbmeet/ui/react";
import { logError } from "@/lib/logger";
import { MEETING_DURATION_WARNING_MS } from "@/modules/meetings/contract/constants";
import type { MeetingRoomState } from "@/modules/meetings/contract/live-state";
import { extendMeetingDuration } from "@/modules/meetings/server/runtime/live.functions";
import type { MeetingClockSync } from "./meeting-clock";
import { useMeetingRoomState } from "./use-meeting-live-state";

/** How often to sample the clock while the 60-second warning dialog is active. */
const WARNING_TICK_MS = 250;
/** Upper bound on sleep timers while waiting for the warning window, so laptop wake-ups stay accurate. */
const MAX_WAIT_TIMEOUT_MS = 60_000;

export interface MeetingDurationLimitState {
  /** Whether the 60-second warning dialog should be shown. */
  open: boolean;
  /** Whole seconds left before the meeting ends (60..0). */
  remainingSeconds: number;
  /** Fraction of the 60-second warning window left (1..0), for smooth progress indicators. */
  remainingFraction: number;
  /** Whether an extension request is currently in flight. */
  pending: boolean;
  /** Request a 10-minute extension for everyone in the meeting. */
  extend: () => Promise<void>;
  /** Dismiss the dialog for the current deadline (it reopens if extended again). */
  dismiss: () => void;
}

/**
 * Tracks a duration-limited meeting's cutoff in the server's clock, opens the
 * 60-second warning dialog when the cutoff approaches, and lets any participant
 * extend the call by 10 minutes — repeating on every subsequent cutoff.
 */
export function useMeetingDurationLimit({
  room,
  roomState: providedRoomState,
  initialEndsAtMs,
  meetingId,
  connectionId,
  meetingClock,
  addToast,
}: {
  room: Room | undefined;
  roomState?: MeetingRoomState | null;
  initialEndsAtMs: number | null;
  meetingId: string;
  connectionId: string;
  meetingClock: MeetingClockSync;
  addToast: ReturnType<typeof useToast>["add"];
}): MeetingDurationLimitState {
  const roomState = useMeetingRoomState(room, providedRoomState);
  const [now, setNow] = React.useState(() => Date.now());
  const [confirmedEndsAtMs, setConfirmedEndsAtMs] = React.useState<number | null>(null);
  const [dismissedForEndsAtMs, setDismissedForEndsAtMs] = React.useState<number | null>(null);
  const [pending, setPending] = React.useState(false);

  // Room metadata is authoritative once it carries `endsAt`; until then (or when
  // reading older metadata written before `endsAt` existed) fall back to the
  // join response, and take any newer locally-confirmed extension immediately
  // so the clicker's dialog closes without waiting for the LiveKit broadcast.
  const serverEndsAtMs = roomState?.endsAt !== undefined ? roomState.endsAt : initialEndsAtMs;
  const endsAtMs =
    serverEndsAtMs === null
      ? null
      : Math.max(serverEndsAtMs, confirmedEndsAtMs ?? 0);
  const meetingEnded = roomState?.ended ?? false;

  // Sleep quietly until the 60-second warning window opens, then tick at 4 Hz
  // so each second flips right on the boundary. Also resync on tab wake-up.
  React.useEffect(() => {
    if (endsAtMs === null || meetingEnded) return;
    let timer: number | undefined;
    const schedule = () => {
      if (timer !== undefined) window.clearTimeout(timer);
      const currentNow = Date.now();
      setNow(currentNow);
      const remaining = endsAtMs - (currentNow + meetingClock.serverClockOffsetMs);
      if (remaining <= 0) return;
      if (remaining <= MEETING_DURATION_WARNING_MS) {
        timer = window.setTimeout(schedule, Math.min(WARNING_TICK_MS, remaining));
        return;
      }
      const waitMs = Math.min(remaining - MEETING_DURATION_WARNING_MS, MAX_WAIT_TIMEOUT_MS);
      timer = window.setTimeout(schedule, Math.max(50, waitMs));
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
  }, [endsAtMs, meetingClock.serverClockOffsetMs, meetingEnded]);

  // Notify everyone once whenever the cutoff moves forward (whether this
  // participant clicked Extend or someone else in the room did).
  const lastSeenEndsAtRef = React.useRef<number | null>(null);
  const toastedEndsAtRef = React.useRef<number | null>(null);
  React.useEffect(() => {
    const previous = lastSeenEndsAtRef.current;
    lastSeenEndsAtRef.current = endsAtMs;
    if (
      previous !== null &&
      endsAtMs !== null &&
      endsAtMs > previous &&
      toastedEndsAtRef.current !== endsAtMs
    ) {
      toastedEndsAtRef.current = endsAtMs;
      addToast({
        title: "Call extended by 10 minutes",
        data: { variant: "success" },
      });
    }
  }, [addToast, endsAtMs]);

  const remainingMs =
    endsAtMs === null ? null : endsAtMs - (now + meetingClock.serverClockOffsetMs);
  const inWarningWindow =
    !meetingEnded &&
    endsAtMs !== null &&
    remainingMs !== null &&
    remainingMs <= MEETING_DURATION_WARNING_MS;

  const remainingSeconds =
    remainingMs === null ? 0 : Math.max(0, Math.ceil(remainingMs / 1_000));
  const remainingFraction =
    remainingMs === null
      ? 0
      : Math.max(0, Math.min(1, remainingMs / MEETING_DURATION_WARNING_MS));

  const extend = React.useCallback(async () => {
    if (pending || endsAtMs === null) return;
    setPending(true);
    try {
      const result = await extendMeetingDuration({
        data: { meetingId, connectionId },
      });
      if (typeof result.endsAtMs === "number") {
        setConfirmedEndsAtMs((current) =>
          current === null ? result.endsAtMs : Math.max(current, result.endsAtMs!),
        );
      }
    } catch (error: unknown) {
      if ((error as { code?: unknown } | null)?.code === "MEETING_ENDED") return;
      logError("[Meeting] Failed to extend meeting duration:", error);
      addToast({
        title: "Couldn’t extend the call",
        description: "Please try again.",
        data: { variant: "error" },
      });
    } finally {
      setPending(false);
    }
  }, [addToast, connectionId, endsAtMs, meetingId, pending]);

  const dismiss = React.useCallback(() => {
    if (endsAtMs !== null) setDismissedForEndsAtMs(endsAtMs);
  }, [endsAtMs]);

  return {
    open: inWarningWindow && dismissedForEndsAtMs !== endsAtMs,
    remainingSeconds,
    remainingFraction,
    pending,
    extend,
    dismiss,
  };
}
