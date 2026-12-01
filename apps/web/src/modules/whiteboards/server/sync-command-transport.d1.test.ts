import { afterEach, describe, expect, it, vi } from "vitest";
import { parseKeyring } from "@orbmeet/primitives";
import { toWhiteboardRoomId } from "@orbmeet/whiteboard-core/whiteboard-room-id";
import type { WhiteboardNode } from "./config.server";
import { postSyncCommand } from "./sync-command-transport.server";

const COMMAND_KEYRING = parseKeyring(JSON.stringify({ "sg1-cmd": "k".repeat(48) }))!;

const NODE: WhiteboardNode = {
  id: "sg1",
  region: "sin",
  weight: 1,
  whiteboardUrl: "https://sg1.whiteboard.example",
  commandKeyring: COMMAND_KEYRING,
  jwtKeyring: COMMAND_KEYRING,
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("postSyncCommand in Workers runtime", () => {
  it("constructs a fetch Request accepted by workerd (no unsupported redirect mode)", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      // Constructing a real workerd Request validates `init` (including `redirect`)
      // against the Worker's configured compatibility date and flags.
      const request = new Request(input, init);
      expect(request.redirect).toBe("manual");
      return Response.json({
        ok: true,
        status: "page_added",
        page: { pageId: "shape:page-2", pageNumber: 2 },
      });
    }));

    const result = await postSyncCommand(NODE, "pageAdd", {
      whiteboardRoomId: toWhiteboardRoomId("meet-whiteboard_01m8qkqhtjegztmnazpc12cbtx"),
      userId: "user_1",
    });

    expect(result).toEqual({
      ok: true,
      status: "page_added",
      page: { pageId: "shape:page-2", pageNumber: 2 },
    });
  });

  it("treats unexpected 3xx redirects as unreachable without following them", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      new Request(input, init);
      return new Response(null, {
        status: 302,
        headers: { Location: "https://attacker.example/" },
      });
    }));

    const result = await postSyncCommand(NODE, "pageAdd", {
      whiteboardRoomId: toWhiteboardRoomId("meet-whiteboard_01m8qkqhtjegztmnazpc12cbtx"),
      userId: "user_1",
    });

    expect(result).toMatchObject({
      ok: false,
      reason: "unavailable",
      details: { unreachable: true },
    });
  });
});
