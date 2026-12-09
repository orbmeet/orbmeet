// @vitest-environment jsdom
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { EventEmitter } from "events";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { RoomEvent, Track, type RemoteParticipant, type Room } from "livekit-client";
import {
  decideSubscriptionFailureToast,
  describeSubscriptionFailureKind,
  SUBSCRIPTION_FAILURE_TOAST_COOLDOWN_MS,
  useTrackSubscriptionFailures,
} from "./use-track-subscription-failures";

function makeParticipant(opts: {
  identity: string;
  sidKind?: Track.Kind;
}): RemoteParticipant {
  const pub =
    opts.sidKind === undefined
      ? undefined
      : { kind: opts.sidKind };
  return {
    identity: opts.identity,
    getTrackPublicationBySid: () => pub,
  } as unknown as RemoteParticipant;
}

describe("describeSubscriptionFailureKind", () => {
  it("classifies an audio track publication as audio", () => {
    const p = makeParticipant({ identity: "alice", sidKind: Track.Kind.Audio });
    expect(describeSubscriptionFailureKind(p, "TR_abc")).toBe("audio");
  });

  it("classifies a video track publication as video", () => {
    const p = makeParticipant({ identity: "alice", sidKind: Track.Kind.Video });
    expect(describeSubscriptionFailureKind(p, "TR_abc")).toBe("video");
  });

  it("returns unknown when no publication is found for the sid", () => {
    const p = makeParticipant({ identity: "alice" }); // sidKind undefined → no pub
    expect(describeSubscriptionFailureKind(p, "TR_missing")).toBe("unknown");
  });
});

describe("decideSubscriptionFailureToast", () => {
  it("toasts for a first-time failure and records the timestamp", () => {
    const { toast, nextLastToastedAt } = decideSubscriptionFailureToast(
      new Map(),
      "alice:TR_1",
      1_000,
    );
    expect(toast).toBe(true);
    expect(nextLastToastedAt.get("alice:TR_1")).toBe(1_000);
  });

  it("suppresses a repeat failure for the same participant+track within the cooldown", () => {
    const initial = new Map([["alice:TR_1", 1_000]]);
    const { toast } = decideSubscriptionFailureToast(
      initial,
      "alice:TR_1",
      1_000 + SUBSCRIPTION_FAILURE_TOAST_COOLDOWN_MS - 1,
    );
    expect(toast).toBe(false);
  });

  it("toasts again after the cooldown elapses", () => {
    const initial = new Map([["alice:TR_1", 1_000]]);
    const { toast } = decideSubscriptionFailureToast(
      initial,
      "alice:TR_1",
      1_000 + SUBSCRIPTION_FAILURE_TOAST_COOLDOWN_MS,
    );
    expect(toast).toBe(true);
  });

  it("does not conflate failures across participants or tracks", () => {
    const initial = new Map([["alice:TR_1", 1_000]]);
    const { toast } = decideSubscriptionFailureToast(initial, "bob:TR_1", 1_100);
    expect(toast).toBe(true);
  });

  it("does not mutate the input map", () => {
    const initial = new Map<string, number>();
    decideSubscriptionFailureToast(initial, "alice:TR_1", 1_000);
    expect(initial.size).toBe(0);
  });
});

describe("useTrackSubscriptionFailures", () => {
  let root: Root | null = null;
  beforeAll(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  });
  afterEach(() => {
    act(() => root?.unmount());
    root = null;
  });

  it("retries setSubscribed(true) at most once per trackSid and formats unknown kind as media", async () => {
    const emitter = new EventEmitter();
    const room = emitter as unknown as Room;
    const addToast = vi.fn();
    const setSubscribed = vi.fn();

    const participant = {
      identity: "alice",
      name: "Alice",
      getTrackPublicationBySid: (sid: string) =>
        sid === "TR_1" ? { trackSid: "TR_1", isSubscribed: false, setSubscribed } : undefined,
    } as unknown as RemoteParticipant;

    function Probe() {
      useTrackSubscriptionFailures({ roomInstance: room, addToast, code: "abc" });
      return null;
    }

    root = createRoot(document.createElement("div"));
    await act(async () => {
      root!.render(React.createElement(Probe));
    });

    act(() => {
      emitter.emit(RoomEvent.TrackSubscriptionFailed, "TR_1", participant, new Error("timeout"));
      emitter.emit(RoomEvent.TrackSubscriptionFailed, "TR_1", participant, new Error("timeout again"));
    });

    expect(setSubscribed).toHaveBeenCalledTimes(2);
    expect(setSubscribed).toHaveBeenNthCalledWith(1, false);
    expect(setSubscribed).toHaveBeenNthCalledWith(2, true);
    expect(addToast).toHaveBeenCalledTimes(1);
    expect(addToast).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Alice's media is unavailable",
      }),
    );

    // Once the track is unpublished and later fails again, retry budget resets.
    act(() => {
      emitter.emit(RoomEvent.TrackUnpublished, { trackSid: "TR_1" }, participant);
      emitter.emit(RoomEvent.TrackSubscriptionFailed, "TR_1", participant, new Error("timeout 3"));
    });
    expect(setSubscribed).toHaveBeenCalledTimes(4);
  });
});
