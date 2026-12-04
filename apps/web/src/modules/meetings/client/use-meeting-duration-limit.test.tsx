// @vitest-environment jsdom
import { EventEmitter } from "node:events";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { RoomEvent, type Room } from "livekit-client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MEETING_DURATION_EXTENSION_MS,
  MEETING_DURATION_WARNING_MS,
} from "@/modules/meetings/contract/constants";
import type { MeetingClockSync } from "./meeting-clock";

const extendMeetingDuration = vi.fn();
vi.mock("@/modules/meetings/server/runtime/live.functions", () => ({
  extendMeetingDuration,
}));

const { useMeetingDurationLimit } = await import("./use-meeting-duration-limit");

let root: Root | null = null;

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-04T12:00:00.000Z"));
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  vi.useRealTimers();
  vi.clearAllMocks();
});

function fakeRoom(initialEndsAt: number | null) {
  let version = 1;
  const encode = (endsAt: number | null, ended = false) =>
    JSON.stringify({
      version,
      ended,
      joinPolicy: "open",
      transcription: true,
      egressMode: null,
      egressRevision: 0,
      egressTransition: "sync",
      countdown: { endsAt: null, version: 0 },
      admissionsVersion: 0,
      surface: { open: false, whiteboardId: null, revision: 0, openRevision: 0 },
      endsAt,
    });
  const emitter = Object.assign(new EventEmitter(), {
    metadata: encode(initialEndsAt),
  });
  return {
    room: emitter as unknown as Room,
    setEndsAt(endsAt: number | null, ended = false) {
      version += 1;
      emitter.metadata = encode(endsAt, ended);
      emitter.emit(RoomEvent.RoomMetadataChanged, emitter.metadata);
    },
  };
}

function mountHook({
  room,
  initialEndsAtMs,
  serverClockOffsetMs = 0,
}: {
  room?: Room;
  initialEndsAtMs: number | null;
  serverClockOffsetMs?: number;
}) {
  const addToast = vi.fn();
  const meetingClock: MeetingClockSync = {
    meetingStartedAtMs: Date.now() - 88 * 60_000,
    serverClockOffsetMs,
    receivedAtMs: Date.now(),
  };
  let latest: ReturnType<typeof useMeetingDurationLimit> | null = null;
  function Probe() {
    latest = useMeetingDurationLimit({
      room,
      initialEndsAtMs,
      meetingId: "meeting_1",
      connectionId: "conn_1",
      meetingClock,
      addToast,
    });
    return null;
  }
  root = createRoot(document.createElement("div"));
  act(() => root!.render(<Probe />));
  return {
    current: () => latest!,
    addToast,
  };
}

describe("useMeetingDurationLimit", () => {
  it("never opens for unlimited meetings", () => {
    const { room } = fakeRoom(null);
    const { current } = mountHook({ room, initialEndsAtMs: null });
    expect(current().open).toBe(false);
    act(() => {
      vi.advanceTimersByTime(120 * 60_000);
    });
    expect(current().open).toBe(false);
  });

  it("opens 60 seconds before cutoff, counts down 60 -> 59 -> 58, extends by 10m, and repeats on the next cutoff", async () => {
    const startNow = Date.now();
    const firstEndsAt = startNow + 90_000; // 1m 30s left (outside 60s window)
    const secondEndsAt = firstEndsAt + MEETING_DURATION_EXTENSION_MS;
    const { room, setEndsAt } = fakeRoom(firstEndsAt);
    const { current, addToast } = mountHook({ room, initialEndsAtMs: firstEndsAt });

    expect(current().open).toBe(false);

    // 29 seconds later: 61s left -> still closed.
    act(() => {
      vi.advanceTimersByTime(29_000);
    });
    expect(current().open).toBe(false);

    // 1 more second: exactly 60s left -> opens showing 60s.
    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(current().open).toBe(true);
    expect(current().remainingSeconds).toBe(60);

    // Next two seconds count down smoothly: 59s, then 58s.
    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(current().remainingSeconds).toBe(59);

    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(current().remainingSeconds).toBe(58);

    // Extend by 10 minutes: dialog closes immediately and notifies once.
    extendMeetingDuration.mockResolvedValueOnce({ success: true, endsAtMs: secondEndsAt });
    await act(async () => {
      await current().extend();
    });
    expect(extendMeetingDuration).toHaveBeenCalledExactlyOnceWith({
      data: { meetingId: "meeting_1", connectionId: "conn_1" },
    });
    expect(current().open).toBe(false);
    expect(addToast).toHaveBeenCalledTimes(1);

    // LiveKit broadcast catches up with the same deadline -> no duplicate toast.
    act(() => {
      setEndsAt(secondEndsAt);
    });
    expect(addToast).toHaveBeenCalledTimes(1);

    // Advance 9 minutes (still > 60s before secondEndsAt: 58s + 10m - 9m = 1m 58s left).
    act(() => {
      vi.advanceTimersByTime(9 * 60_000);
    });
    expect(current().open).toBe(false);

    // Advance 58s -> now 60s before secondEndsAt -> dialog opens again!
    act(() => {
      vi.advanceTimersByTime(58_000);
    });
    expect(current().open).toBe(true);
    expect(current().remainingSeconds).toBe(60);
  });

  it("closes automatically and notifies when another participant extends the call", () => {
    const startNow = Date.now();
    const firstEndsAt = startNow + 45_000;
    const secondEndsAt = firstEndsAt + MEETING_DURATION_EXTENSION_MS;
    const { room, setEndsAt } = fakeRoom(firstEndsAt);
    const { current, addToast } = mountHook({ room, initialEndsAtMs: firstEndsAt });

    expect(current().open).toBe(true);
    expect(current().remainingSeconds).toBe(45);

    // Another participant clicks Extend -> room metadata updates.
    act(() => {
      setEndsAt(secondEndsAt);
    });
    expect(current().open).toBe(false);
    expect(addToast).toHaveBeenCalledExactlyOnceWith({
      title: "Call extended by 10 minutes",
      data: { variant: "success" },
    });
  });

  it("respects dismiss for the current cycle and reopens on the next cycle after an extension", () => {
    const startNow = Date.now();
    const firstEndsAt = startNow + MEETING_DURATION_WARNING_MS;
    const secondEndsAt = firstEndsAt + MEETING_DURATION_EXTENSION_MS;
    const { room, setEndsAt } = fakeRoom(firstEndsAt);
    const { current } = mountHook({ room, initialEndsAtMs: firstEndsAt });

    expect(current().open).toBe(true);
    act(() => {
      current().dismiss();
    });
    expect(current().open).toBe(false);

    // Someone else extends -> 10 minutes later, the warning reopens cleanly.
    act(() => {
      setEndsAt(secondEndsAt);
    });
    act(() => {
      vi.advanceTimersByTime(MEETING_DURATION_EXTENSION_MS);
    });
    expect(current().open).toBe(true);
    expect(current().remainingSeconds).toBe(60);
  });

  it("accounts for server clock offset", () => {
    // Client clock is 15s behind the server clock; server is already 45s from endsAt.
    const serverNow = Date.now() + 15_000;
    const endsAt = serverNow + 45_000;
    const { room } = fakeRoom(endsAt);
    const { current } = mountHook({
      room,
      initialEndsAtMs: endsAt,
      serverClockOffsetMs: 15_000,
    });

    expect(current().open).toBe(true);
    expect(current().remainingSeconds).toBe(45);
  });

  it("preserves initialEndsAtMs when older LiveKit metadata omits endsAt", () => {
    const endsAt = Date.now() + 40_000;
    const legacyRoom = Object.assign(new EventEmitter(), {
      metadata: JSON.stringify({
        version: 1,
        ended: false,
        joinPolicy: "open",
        transcription: true,
        egressMode: null,
        egressRevision: 0,
        egressTransition: "sync",
        countdown: { endsAt: null, version: 0 },
        admissionsVersion: 0,
        surface: { open: false, whiteboardId: null, revision: 0, openRevision: 0 },
      }),
    }) as unknown as Room;

    const { current } = mountHook({ room: legacyRoom, initialEndsAtMs: endsAt });
    expect(current().open).toBe(true);
    expect(current().remainingSeconds).toBe(40);
  });
});
