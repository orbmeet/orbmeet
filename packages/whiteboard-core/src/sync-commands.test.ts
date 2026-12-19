import { describe, expect, it } from "vitest";
import {
  authorityClaimKey,
  parseSyncCommandRequest,
} from "./sync-commands.ts";

describe("sync-commands", () => {
  it("validates Durable Object whiteboard commands", () => {
    const ok = parseSyncCommandRequest("refreshAuthority", {
      whiteboardRoomId: "meet-wb_123",
      meetingId: "meeting_1",
      principalKey: "user:u_1",
      suspendWrites: false,
    });
    expect("ok" in ok).toBe(false);

    const badPrincipal = parseSyncCommandRequest("refreshAuthority", {
      whiteboardRoomId: "meet-wb_123",
      principalKey: "bad-key",
    });
    expect("ok" in badPrincipal && !badPrincipal.ok && badPrincipal.reason === "invalid").toBe(true);

    const bad = parseSyncCommandRequest("open", { whiteboardRoomId: "bad" });
    expect("ok" in bad && !bad.ok && bad.reason === "invalid").toBe(true);

    const pageAddMissingCmd = parseSyncCommandRequest("pageAdd", {
      whiteboardRoomId: "meet-wb_123",
      userId: "u_1",
    });
    expect("ok" in pageAddMissingCmd && !pageAddMissingCmd.ok && pageAddMissingCmd.reason === "invalid").toBe(true);

    const pageAddOk = parseSyncCommandRequest("pageAdd", {
      whiteboardRoomId: "meet-wb_123",
      commandId: "cmd_12345678",
      userId: "u_1",
    });
    expect("ok" in pageAddOk).toBe(false);
  });

  it("hashes authority claim keys unambiguously", () => {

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
