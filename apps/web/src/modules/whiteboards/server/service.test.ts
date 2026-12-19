import { afterEach, describe, expect, it, vi } from "vitest";
import { toWhiteboardRoomId } from "@orbmeet/whiteboard-core/whiteboard-room-id";
import {
  installFakeSyncServer,
  TEST_WHITEBOARD_ENV,
} from "@/test/fake-sync-server";

vi.mock("@/platform/http/whiteboard-cookies.server", () => ({
  setWhiteboardAssetCookies: vi.fn(),
  clearWhiteboardAssetCookie: vi.fn(),
}));

afterEach(() => {
  vi.restoreAllMocks();
});

describe("buildWhiteboardJoinAccessExtras", () => {
  it("reports an open document directly from D1 without minting a token", async () => {
    const { buildWhiteboardJoinAccessExtras } = await import("@/modules/whiteboards/server/orchestration.server");

    const result = buildWhiteboardJoinAccessExtras(
      {
        ...TEST_WHITEBOARD_ENV,
        APP_URL: "https://app.example.com",
        ENVIRONMENT: "test",
      } as unknown as Env,
      {
        whiteboardDocument: {
          whiteboardId: "whiteboard_1",
          title: "Planning",
          surfaceOpen: true,
        },
      },
    );

    expect(result.surface).toEqual({
      availability: "available",
      surfaceOpen: true,
      documentId: "whiteboard_1",
      documentTitle: "Planning",
    });
  });

  it("exposes a selected closed document without minting a credential", async () => {
    const { buildWhiteboardJoinAccessExtras } = await import("@/modules/whiteboards/server/orchestration.server");

    const result = buildWhiteboardJoinAccessExtras(
      {
        ...TEST_WHITEBOARD_ENV,
        APP_URL: "https://app.example.com",
        ENVIRONMENT: "test",
      } as unknown as Env,
      {
        whiteboardDocument: {
          whiteboardId: "whiteboard_1",
          title: "Planning",
          surfaceOpen: false,
        },
      },
    );

    expect(result.surface).toEqual({
      availability: "available",
      surfaceOpen: false,
      documentId: "whiteboard_1",
      documentTitle: "Planning",
    });
  });

  it("keeps a lazy unprovisioned surface available without creating a document", async () => {
    const { buildWhiteboardJoinAccessExtras } = await import("@/modules/whiteboards/server/orchestration.server");

    const result = buildWhiteboardJoinAccessExtras(
      {
        ...TEST_WHITEBOARD_ENV,
        APP_URL: "https://app.example.com",
        ENVIRONMENT: "test",
      } as unknown as Env,
      {},
    );

    expect(result.surface).toEqual({
      availability: "available",
      surfaceOpen: false,
      documentId: null,
      documentTitle: null,
    });
  });

  it("returns disabled when AUTH_SECRET is not configured", async () => {
    const { buildWhiteboardJoinAccessExtras } = await import("@/modules/whiteboards/server/orchestration.server");

    const result = buildWhiteboardJoinAccessExtras(
      {
        AUTH_SECRET: "",
        APP_URL: "",
        ENVIRONMENT: "test",
      } as unknown as Env,
      {},
    );

    expect(result.surface?.availability).toBe("unavailable");
  });
});

describe("sync command channel (WhiteboardRoom DO RPC)", () => {
  const env = {
    ...TEST_WHITEBOARD_ENV,
  } as unknown as Env;

  it("sends each command directly to the board's Durable Object and returns its typed result", async () => {
    const { runSyncCommand } = await import("@/modules/whiteboards/server/sync-commands.server");
    const { commands } = installFakeSyncServer({
      open: () => ({ ok: true, status: "initialized" }),
    });

    const request = {
      whiteboardRoomId: toWhiteboardRoomId("room_1"),
      whiteboardId: "wb_1",
      commandId: "cmd_1",
    };
    await expect(runSyncCommand(env, "open", request)).resolves.toEqual({
      ok: true,
      status: "initialized",
    });
    expect(commands).toEqual([{ name: "open", request }]);
  });

  it("maps a typed failure to the matching application error", async () => {
    const { runSyncCommand } = await import("@/modules/whiteboards/server/sync-commands.server");
    installFakeSyncServer({
      pageAdd: () => ({
        ok: false,
        reason: "conflict",
        message: "Maximum page limit (100) reached or room is not ready",
      }),
    });

    await expect(
      runSyncCommand(env, "pageAdd", {
        whiteboardRoomId: toWhiteboardRoomId("room_1"),
        commandId: "cmd_page_add_1",
        userId: "usr_1",
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: "CONFLICT" });
  });

  it("treats a Durable Object RPC exception as unavailable", async () => {
    const { sendSyncCommand } = await import("@/modules/whiteboards/server/sync-commands.server");
    installFakeSyncServer({
      refreshAuthority: () => {
        throw new Error("DO evicted");
      },
    });

    await expect(
      sendSyncCommand(env, "refreshAuthority", { whiteboardRoomId: toWhiteboardRoomId("room_1") }),
    ).resolves.toMatchObject({
      ok: false,
      reason: "unavailable",
    });
  });
});
