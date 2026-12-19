import { describe, expect, it } from "vitest";
import { nodeHostnames, parseNodes, placeNode, type PlacementCandidate } from "./index.ts";

const key = (seed: string) => `${seed}-${"k".repeat(40)}`;

function node(overrides: Record<string, unknown> = {}) {
  return {
    media: { url: "wss://sg1.rtc.example.com", capacity: 60, keys: { "sg1-a": "secret" } },
    whiteboard: {
      url: "https://sg1.whiteboard.example.com/",
      command: { "sg1-cmd": key("cmd") },
    },
    ...overrides,
  };
}

describe("parseNodes", () => {
  it("reads each node's services and indexes every key by the node that holds it", () => {
    const config = parseNodes(JSON.stringify({
      sg1: node(),
      ams1: {
        weight: 0,
        media: { url: "wss://ams1.rtc.example.com", capacity: 120, keys: { "ams1-a": "s1", "ams1-b": "s2" } },
      },
    }));
    const sg1 = config.nodes.get("sg1")!;
    expect(sg1.weight).toBe(1);
    // No region named: the node is a region of its own.
    expect(sg1.region).toBe("sg1");
    expect(parseNodes(JSON.stringify({ sg1: { ...node(), region: "sin" } })).nodes.get("sg1")!.region).toBe("sin");
    expect(sg1.media).toEqual({ url: "wss://sg1.rtc.example.com", capacity: 60, apiKey: "sg1-a", apiSecret: "secret" });
    expect(sg1.whiteboard!.url).toBe("https://sg1.whiteboard.example.com");
    expect(config.nodes.get("ams1")!.whiteboard).toBeNull();
    expect(config.liveKitKeys.get("ams1-b")).toEqual({ node: config.nodes.get("ams1"), secret: "s2" });
    expect([...sg1.whiteboard!.commandKeyring.keys()]).toEqual(["sg1-cmd"]);
  });

  it.each([
    ["an unknown field", { sg1: node({ location: [1.29, 103.85] }) }, "NODES is invalid at sg1.location"],
    ["a region that is not a name", { sg1: node({ region: "South East Asia" }) }, "NODES is invalid at sg1.region"],
    ["a node running nothing", { sg1: node({ media: undefined, whiteboard: undefined }) }, "must run media, the whiteboard or both"],
    ["a short whiteboard secret", { sg1: node({ whiteboard: { ...node().whiteboard, command: { c: "short" } } }) }, "secrets of 32-512"],
    ["a numeric key id", { sg1: node({ media: { ...node().media, keys: { 1: "s" } } }) }, "plain numbers"],
    ["a shared token key id", { sg1: node(), my1: node() }, "LiveKit key id must be unique"],
    ["no nodes", {}, "between 1 and 16 nodes"],
  ])("refuses %s", (_, value, message) => {
    expect(() => parseNodes(JSON.stringify(value))).toThrow(message);
  });

  it("never echoes a secret in its errors", () => {
    expect(() => parseNodes(JSON.stringify({ sg1: node({ media: { url: "nope", capacity: 1, keys: { a: "TOPSECRET" } } }) })))
      .toThrow(/^(?!.*TOPSECRET)/);
  });
});

describe("placeNode", () => {
  const sg1: PlacementCandidate = { id: "sg1", weight: 1 };
  const sg2: PlacementCandidate = { id: "sg2", weight: 1 };
  const ams1: PlacementCandidate = { id: "ams1", weight: 1 };

  it("picks the least loaded node for its weight", () => {
    const load = new Map([["sg1", 10], ["sg2", 4], ["ams1", 8]]);
    expect(placeNode([sg1, sg2, ams1], { load: (n) => load.get(n.id)! })).toBe(sg2);
    expect(placeNode([sg1, { ...sg2, weight: 3 }, ams1], { load: () => 6 })?.id).toBe("sg2");
  });

  it("spills over to nodes with room before full ones, and still places when every node is full", () => {
    const load = new Map([["sg1", 60], ["sg2", 60], ["ams1", 5]]);
    const options = { load: (n: PlacementCandidate) => load.get(n.id)!, capacity: () => 60 };
    expect(placeNode([sg1, sg2, ams1], options)).toBe(ams1);
    // Every node full: still placed on the least loaded node.
    expect(placeNode([sg1, sg2, ams1], { ...options, capacity: () => 1 })).toBe(ams1);
  });

  it("sends nothing to a retiring node while another answers", () => {
    expect(placeNode([{ ...sg1, weight: 0 }, ams1])).toBe(ams1);
    expect(placeNode([{ ...sg1, weight: 0 }])?.id).toBe("sg1");
    expect(placeNode([])).toBeNull();
  });

  it("spreads ties proportionally by weight rather than starving lighter nodes", () => {
    const chosen = new Set(Array.from({ length: 40 }, (_, i) => placeNode([sg1, ams1], { spreadKey: `board-${i}` })!.id));
    expect(chosen).toEqual(new Set(["sg1", "ams1"]));
    expect(placeNode([sg1, ams1], { spreadKey: "b" })).toBe(placeNode([ams1, sg1], { spreadKey: "b" }));

    // Unequal weights with sequential node IDs (e.g. sg1 vs sg2) must distribute
    // proportionally (~66.7% / ~33.3%) with full hash avalanche, not ~99%/1%.
    const heavy: PlacementCandidate = { id: "sg1", weight: 2 };
    const light: PlacementCandidate = { id: "sg2", weight: 1 };
    let heavyCount = 0;
    let lightCount = 0;
    for (let i = 0; i < 10_000; i += 1) {
      const picked = placeNode([heavy, light], { spreadKey: `m-${i}` })!;
      if (picked.id === "sg1") heavyCount += 1;
      else lightCount += 1;
    }
    expect(heavyCount).toBeGreaterThan(6_200);
    expect(heavyCount).toBeLessThan(7_100);
    expect(lightCount).toBeGreaterThan(2_900);
    expect(lightCount).toBeLessThan(3_800);
  });
});

it("names a node's hosts under the app's domain", () => {
  expect(nodeHostnames("example.com", "sg1")).toEqual({
    rtc: "sg1.rtc.example.com", turn: "sg1.turn.example.com", whiteboard: "sg1.whiteboard.example.com",
  });
});
