import { describe, expect, it } from "vitest";
import { isWhiteboardConfigured, whiteboardNodes } from "@/modules/whiteboards/server/config.server";
import { TEST_WHITEBOARD_ENV } from "@/test/fake-sync-server";
import { TEST_MEDIA_ENV } from "@/test/nodes";

describe("whiteboardNodes", () => {
  it("lists the nodes that run whiteboard-pdf, and none when NODES is unusable", () => {
    expect(whiteboardNodes(TEST_WHITEBOARD_ENV).map((node) => [node.id, node.whiteboardUrl]))
      .toEqual([["test-node", "https://whiteboard.test"]]);
    expect(whiteboardNodes(TEST_MEDIA_ENV)).toEqual([]);
    expect(whiteboardNodes({ NODES: "" })).toEqual([]);
  });

  it("enables whiteboards whenever AUTH_SECRET is configured, even without self-hosted whiteboard nodes", () => {
    expect(isWhiteboardConfigured(TEST_WHITEBOARD_ENV)).toBe(true);
    expect(isWhiteboardConfigured({ AUTH_SECRET: "secret-at-least-32-chars-long-0000" })).toBe(true);
    expect(isWhiteboardConfigured({})).toBe(false);
  });
});
