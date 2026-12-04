import { describe, expect, it } from "vitest";
import { RoomPresenceState } from "./room-presence.ts";

const SESSION = "user-1:tab-1";

describe("RoomPresenceState", () => {
  it("tracks equal-length array patches against live believed state", () => {
    const state = new RoomPresenceState();

    const first = state.prepareForward(SESSION, [
      "put",
      { id: "instance_presence:1", selectedShapeIds: ["shape:a"], scribbles: [], brush: null, meta: {} },
    ]);
    expect(first?.[0]).toBe("put");

    const patched = state.prepareForward(SESSION, [
      "patch",
      { selectedShapeIds: ["patch", { "0": ["put", "shape:b"] }] },
    ]);
    expect(patched).toEqual(["patch", { selectedShapeIds: ["patch", { "0": ["put", "shape:b"] }] }]);
    expect(state.getBelieved(SESSION)?.selectedShapeIds).toEqual(["shape:b"]);
  });

  it("trims oversized Ctrl+A patches into a safe put and resyncs peers on the next small patch", () => {
    const state = new RoomPresenceState();
    state.prepareForward(SESSION, [
      "put",
      { id: "instance_presence:1", selectedShapeIds: [], scribbles: [], brush: null, meta: {} },
    ]);

    const hugeSelection = Array.from({ length: 1_200 }, (_, i) => `shape:item_${i.toString().padStart(6, "0")}`);
    const oversized = state.prepareForward(SESSION, [
      "patch",
      { selectedShapeIds: ["put", hugeSelection] },
    ]);

    expect(oversized).not.toBeNull();
    expect(oversized?.[0]).toBe("put");
    expect((oversized?.[1] as { selectedShapeIds?: unknown } | undefined)?.selectedShapeIds).toEqual([]);
    expect((state.getBelieved(SESSION)?.selectedShapeIds as string[] | undefined)?.length).toBe(1_200);

    // Clearing selection brings peers cleanly back in step via a full put.
    const cleared = state.prepareForward(SESSION, [
      "patch",
      { selectedShapeIds: ["put", ["shape:only"]] },
    ]);
    expect(cleared?.[0]).toBe("put");
    expect((cleared?.[1] as { selectedShapeIds?: unknown } | undefined)?.selectedShapeIds).toEqual(["shape:only"]);
  });

  it("evicts sessions that grow retained non-trimmable presence past the 32 KiB ceiling", () => {
    const state = new RoomPresenceState();
    state.prepareForward(SESSION, [
      "put",
      { id: "instance_presence:1", selectedShapeIds: [], scribbles: [], brush: null, meta: { log: "" } },
    ]);

    const chunk = "a".repeat(8 * 1024);
    let result: ReturnType<RoomPresenceState["prepareForward"]> = null;
    for (let i = 0; i < 6; i += 1) {
      result = state.prepareForward(SESSION, [
        "patch",
        { meta: ["patch", { log: ["append", chunk, i * chunk.length] }] },
      ]);
      if (result === null) break;
    }

    expect(result).toBeNull();
    expect(state.getBelieved(SESSION)).toBeUndefined();
  });
});
