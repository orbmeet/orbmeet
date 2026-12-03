import { afterEach, describe, expect, it, vi } from "vitest";
import type { WhiteboardNode } from "./nodes";

vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logWarn: vi.fn() }));
vi.mock("./livekit-clients.server", () => ({ createRoomServiceClient: vi.fn() }));

const { probeWhiteboardNode } = await import("./node-health.server");

const node = { id: "sg1", whiteboardUrl: "https://sg1.wb.example" } as WhiteboardNode;

function answering(body: unknown, status = 200) {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json(body, { status })));
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("probeWhiteboardNode", () => {
  it("is healthy when the node answers ok: true", async () => {
    answering({ ok: true });
    await expect(probeWhiteboardNode(node)).resolves.toBe(true);
  });

  it("is not healthy when the node is not answering", async () => {
    answering({ ok: false }, 503);
    await expect(probeWhiteboardNode(node)).resolves.toBe(false);
  });
});
