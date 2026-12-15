import { describe, expect, it } from "vitest";
import {
  authorityClaimKey,
  parseSyncCommandRequest,
  readPageTarget,
} from "./sync-commands.ts";

describe("sync-commands", () => {
  it("validates Durable Object whiteboard commands", () => {
    const ok = parseSyncCommandRequest("updatePermissions", {
      whiteboardRoomId: "meet-wb_123",
      meetingId: "meeting_1",
      principalKey: "user:u_1",
      capabilities: {
        canEditWhiteboard: true,
        canControlSurface: false,
        canManageWhiteboard: false,
      },
    });
    expect("ok" in ok).toBe(false);

    const missingMeeting = parseSyncCommandRequest("updatePermissions", {
      whiteboardRoomId: "meet-wb_123",
      principalKey: "user:u_1",
      capabilities: {
        canEditWhiteboard: true,
        canControlSurface: false,
        canManageWhiteboard: false,
      },
    });
    expect("ok" in missingMeeting && !missingMeeting.ok && missingMeeting.reason === "invalid").toBe(true);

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
      service: "meeting",
      documentId: "wb_1",
      meetingId: "m_1",
    });
    const k2 = authorityClaimKey({
      sub: "u1",
      role: "participant",
      connectionId: "c1",
      grantPrincipalKey: "user:u1",
      capabilities: { canEditWhiteboard: false, canControlSurface: false, canManageWhiteboard: false },
      service: "meeting",
      documentId: "wb_1",
      meetingId: "m_1",
    });
    const k3 = authorityClaimKey({
      sub: "u1",
      role: "participant",
      connectionId: "c1",
      grantPrincipalKey: "user:u1",
      capabilities: { canEditWhiteboard: true, canControlSurface: false, canManageWhiteboard: false },
      service: "meeting",
      documentId: "wb_1",
      meetingId: "m_2",
    });
    expect(k1).not.toBe(k2);
    expect(k1).not.toBe(k3);
  });
});
