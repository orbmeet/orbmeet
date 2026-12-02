import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RequestFnContext } from "@/app/bootstrap/middleware";

const mocks = vi.hoisted(() => ({
  clearWhiteboardAssetCookie: vi.fn(),
  callCoordinator: vi.fn(),
  requestSubject: vi.fn(),
  enforceRateLimit: vi.fn(),
}));

vi.mock("@/platform/http/whiteboard-cookies.server", () => ({
  clearWhiteboardAssetCookie: mocks.clearWhiteboardAssetCookie,
}));

vi.mock("@/platform/http/rate-limit.server", () => ({
  enforceRateLimit: mocks.enforceRateLimit,
}));

vi.mock("./client.server", () => ({
  callCoordinator: mocks.callCoordinator,
  requestSubject: mocks.requestSubject,
}));

import { leaveMeeting } from "./live.server";

function makeContext(): RequestFnContext {
  const db = {
    query: {
      meetings: {
        findFirst: vi.fn(async () => ({ id: "meeting_1" })),
      },
    },
    select: vi.fn(() => ({
      from: () => ({
        innerJoin: () => ({
          where: () => ({
            orderBy: () => ({
              limit: async () => [{ whiteboardId: "wb_1", syncRoomId: "sync_1" }],
            }),
          }),
        }),
      }),
    })),
  };
  return {
    env: { APP_URL: "https://orbmeet.test", ENVIRONMENT: "test" } as unknown as Env,
    db: db as never,
    user: { id: "user_1", name: "Ada" },
    clientIP: "203.0.113.10",
    clientNetwork: "net_1",
  } as unknown as RequestFnContext;
}

describe("leaveMeeting whiteboard cookie clearing (o#5)", () => {
  beforeEach(() => {
    mocks.clearWhiteboardAssetCookie.mockReset();
    mocks.callCoordinator.mockReset().mockResolvedValue({ kind: "left", found: true });
    mocks.requestSubject.mockReset().mockResolvedValue({ kind: "user", userId: "user_1" });
    mocks.enforceRateLimit.mockReset().mockResolvedValue(undefined);
  });

  it("clears whiteboard asset cookies on explicit interactive leave when the attempt was found", async () => {
    const result = await leaveMeeting(
      { meetingId: "meeting_1", connectionId: "conn_1" },
      makeContext(),
    );

    expect(result).toEqual({ success: true, found: true });
    expect(mocks.clearWhiteboardAssetCookie).toHaveBeenCalledTimes(3);
    expect(mocks.clearWhiteboardAssetCookie).toHaveBeenCalledWith("meeting_1", {
      appUrl: "https://orbmeet.test",
      environment: "test",
    });
    expect(mocks.clearWhiteboardAssetCookie).toHaveBeenCalledWith("sync_1", {
      appUrl: "https://orbmeet.test",
      environment: "test",
    });
    expect(mocks.clearWhiteboardAssetCookie).toHaveBeenCalledWith("wb_1", {
      appUrl: "https://orbmeet.test",
      environment: "test",
    });
  });

  it("skips clearing shared wb_asset_* cookies when clearWhiteboardCookies is false (keepalive unload)", async () => {
    const result = await leaveMeeting(
      { meetingId: "meeting_1", connectionId: "conn_1" },
      makeContext(),
      { clearWhiteboardCookies: false },
    );

    expect(result).toEqual({ success: true, found: true });
    expect(mocks.clearWhiteboardAssetCookie).not.toHaveBeenCalled();
  });
});
