import { describe, expect, it } from "vitest";
import {
  authorityClaimKey,
  parseSyncCommandPath,
  parseSyncCommandRequest,
  readPageTarget,
  syncCommandPath,
} from "./sync-commands.ts";

describe("sync-commands", () => {
  it("routes and validates clean v2 commands", () => {
    expect(parseSyncCommandPath(syncCommandPath("updatePermissions"))).toBe("updatePermissions");
    expect(parseSyncCommandPath(syncCommandPath("drain"))).toBe("drain");
    expect(parseSyncCommandPath(syncCommandPath("insertPdfPages"))).toBe("insertPdfPages");
    expect(parseSyncCommandPath(syncCommandPath("applyOps"))).toBe("applyOps");
    expect(parseSyncCommandPath("/commands/copySnapshot")).toBeNull();

    const ok = parseSyncCommandRequest("updatePermissions", {
      whiteboardRoomId: "meet-wb_123",
      principalKey: "user:u_1",
      capabilities: {
        canEditWhiteboard: true,
        canControlSurface: false,
        canManageWhiteboard: false,
      },
    });
    expect("ok" in ok).toBe(false);

    const bad = parseSyncCommandRequest("open", { whiteboardRoomId: "bad" });
    expect("ok" in bad && !bad.ok && bad.reason === "invalid").toBe(true);
  });

  it("reads page targets and hashes authority claim keys unambiguously", () => {
    expect(readPageTarget({ pageId: "page_2", pageNumber: 2 })).toEqual({ pageId: "page_2", pageNumber: 2 });
    expect(readPageTarget({ pageId: "", pageNumber: 1 })).toBeNull();

    const k1 = authorityClaimKey({
      sub: "u1",
      role: "participant",
      connectionId: "c1",
      grantPrincipalKey: "user:u1",
      capabilities: { canEditWhiteboard: true, canControlSurface: false, canManageWhiteboard: false },
    });
    const k2 = authorityClaimKey({
      sub: "u1",
      role: "participant",
      connectionId: "c1",
      grantPrincipalKey: "user:u1",
      capabilities: { canEditWhiteboard: false, canControlSurface: false, canManageWhiteboard: false },
    });
    expect(k1).not.toBe(k2);
  });
});
