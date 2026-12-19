// @vitest-environment jsdom
import { EventEmitter } from "node:events";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Room } from "livekit-client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { PARTICIPANT_ATTRIBUTE, formatRaisedHand } from "@/modules/meetings/contract/live-state";

vi.mock("@/modules/meetings/server/runtime/live.functions", () => ({
  raiseHand: vi.fn(),
  lowerHand: vi.fn(),
  resolveHandRaise: vi.fn(),
}));

const liveFunctions = await import("@/modules/meetings/server/runtime/live.functions");
const { useHandRaises, useRaisedHandAnnouncements } = await import("./use-hand-raises");

let root: Root | null = null;
beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
});

function roomWithHands(entries: Array<{ identity: string; name: string; admissionId?: string; raiseId: string; raisedAt: number }>) {
  const room = new EventEmitter() as EventEmitter & Record<string, unknown>;
  const remoteParticipants = new Map(
    entries.map((entry) => {
      const participant = Object.assign(new EventEmitter(), {
        identity: entry.identity,
        name: entry.name,
        attributes: {
          [PARTICIPANT_ATTRIBUTE.hand]: formatRaisedHand({ raiseId: entry.raiseId, raisedAt: entry.raisedAt }),
          ...(entry.admissionId ? { [PARTICIPANT_ATTRIBUTE.participant]: entry.admissionId } : {}),
        },
        getTrackPublication: () => undefined,
      });
      return [entry.identity, participant];
    }),
  );
  Object.assign(room, {
    localParticipant: Object.assign(new EventEmitter(), {
      identity: "ada_connection_1",
      attributes: {},
      getTrackPublication: () => undefined,
    }),
    remoteParticipants,
  });
  return room as unknown as Room;
}

/** A room where one attendee raised their hand at `raisedAt`, in the server's time. */
function roomWithHand(raisedAt: number) {
  return roomWithHands([{ identity: "bob_connection_1", name: "Bob", admissionId: "adm_bob", raiseId: "raise_1", raisedAt }]);
}

function watch(room: Room, props: { canModerate: boolean; serverClockOffsetMs: number }) {
  let latest: ReturnType<typeof useHandRaises> | null = null;
  function Probe(current: typeof props) {
    latest = useHandRaises({ room, meetingId: "meeting_1", connectionId: "connection_1", ...current });
    return null;
  }
  root ??= createRoot(document.createElement("div"));
  act(() => root!.render(<Probe {...props} />));
  return () => latest!;
}

describe("useHandRaises", () => {
  it("announces a hand raised after a moderator with a fast clock started watching", () => {
    // The moderator's clock runs two minutes ahead of the server's.
    const offset = -2 * 60_000;
    const serverNow = Date.now() + offset;
    const hands = watch(roomWithHand(serverNow + 1_000), { canModerate: true, serverClockOffsetMs: offset });
    expect(hands().handRaiseQueue[0]?.replayed).toBe(false);
  });

  it("treats hands already waiting when an attendee is promoted as waiting, not news", () => {
    const room = roomWithHand(Date.now() + 1_000);
    watch(room, { canModerate: false, serverClockOffsetMs: 0 });
    const hands = watch(room, { canModerate: true, serverClockOffsetMs: 5_000 });
    expect(hands().handRaiseQueue[0]?.replayed).toBe(true);
  });

  it("sorts handRaiseQueue oldest-first and forwards raiseId when resolving a raised hand", () => {
    vi.mocked(liveFunctions.resolveHandRaise).mockClear();
    const now = Date.now();
    const room = roomWithHands([
      { identity: "carol_conn", name: "Carol", admissionId: "adm_carol", raiseId: "r_late", raisedAt: now + 5_000 },
      { identity: "bob_conn", name: "Bob", admissionId: "adm_bob", raiseId: "r_early", raisedAt: now + 1_000 },
    ]);
    const hands = watch(room, { canModerate: true, serverClockOffsetMs: 0 });

    expect(hands().handRaiseQueue.map((item) => item.userName)).toEqual(["Bob", "Carol"]);

    act(() => {
      hands().resolveHandRaise("bob_conn", "r_early");
    });
    expect(liveFunctions.resolveHandRaise).toHaveBeenCalledWith({
      data: {
        meetingId: "meeting_1",
        connectionId: "connection_1",
        admissionId: "adm_bob",
        raiseId: "r_early",
      },
    });
  });
});

describe("useRaisedHandAnnouncements", () => {
  it("notifies moderators when viewing a DM or Orb thread (room queue not visible), and suppresses only when the room thread is open (r3 #12)", () => {
    const addToast = vi.fn();
    const raise = {
      userId: "bob_conn",
      userName: "Bob",
      raisedAt: Date.now(),
      nonce: "raise_dm_1",
      replayed: false,
    };

    function Probe(props: { openPanel: "timeline" | null; activeThreadKind: "room" | "private" | "orb"; queue: typeof raise[] }) {
      const roomThreadOpen = props.openPanel === "timeline" && props.activeThreadKind === "room";
      useRaisedHandAnnouncements({
        canModerate: true,
        handRaiseQueue: props.queue,
        suppressToasts: roomThreadOpen,
        addToast,
      });
      return null;
    }

    root = createRoot(document.createElement("div"));
    // Timeline is open on a private DM tab -> roomThreadOpen is false -> toast MUST fire!
    act(() => root!.render(<Probe openPanel="timeline" activeThreadKind="private" queue={[raise]} />));
    expect(addToast).toHaveBeenCalledTimes(1);
    expect(addToast).toHaveBeenCalledWith(expect.objectContaining({ title: "Bob raised their hand" }));

    // Timeline open on Orb tab -> another raise MUST also toast!
    const raise2 = { ...raise, userId: "carol_conn", userName: "Carol", nonce: "raise_orb_2" };
    act(() => root!.render(<Probe openPanel="timeline" activeThreadKind="orb" queue={[raise, raise2]} />));
    expect(addToast).toHaveBeenCalledTimes(2);

    // Timeline open on the room tab -> roomThreadOpen is true -> toast is suppressed.
    const raise3 = { ...raise, userId: "dave_conn", userName: "Dave", nonce: "raise_room_3" };
    act(() => root!.render(<Probe openPanel="timeline" activeThreadKind="room" queue={[raise, raise2, raise3]} />));
    expect(addToast).toHaveBeenCalledTimes(2);
  });
});
