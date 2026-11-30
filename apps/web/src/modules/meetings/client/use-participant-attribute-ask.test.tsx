// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { Participant, Room } from "livekit-client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useParticipantAttributeAsk } from "./use-participant-attribute-ask";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

afterEach(() => {
  vi.useRealTimers();
});

describe("useParticipantAttributeAsk", () => {
  it("still reports the host's decline after a take-back that failed to send", async () => {
    vi.useFakeTimers();
    const attributes: Record<string, string> = { ask: "1" };
    const room = { localParticipant: { attributes } } as unknown as Room;
    const onDeclined = vi.fn();
    const sendRequest = vi.fn(async (requested: boolean) => {
      if (!requested) throw new Error("offline");
    });
    let api: ReturnType<typeof useParticipantAttributeAsk> | undefined;
    function Probe({ revision }: { revision: number }) {
      void revision;
      api = useParticipantAttributeAsk({
        room,
        participants: [] as Participant[],
        attribute: "ask",
        parse: (value) => value === "1",
        canAsk: true,
        canListRequests: false,
        isStillUnresolved: () => true,
        onDeclined,
        sendRequest,
      });
      return null;
    }
    const container = document.createElement("div");
    const root = createRoot(container);
    await act(async () => root.render(<Probe revision={0} />));

    await act(async () => {
      await expect(api!.takeBack()).rejects.toThrow("offline");
    });
    // The host declines: the coordinator clears the attribute.
    delete attributes.ask;
    await act(async () => root.render(<Probe revision={1} />));
    await act(async () => {
      vi.advanceTimersByTime(5_000);
    });

    expect(onDeclined).toHaveBeenCalledOnce();
    act(() => root.unmount());
  });
});
