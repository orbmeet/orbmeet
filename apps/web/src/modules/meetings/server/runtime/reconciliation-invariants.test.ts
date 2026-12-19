import { describe, expect, it } from "vitest";
import { ABSENT_GRACE_MS, EMPTY_MEETING_GRACE_MS, roomMetadataFor } from "./model";
import type { ObservedEgress } from "./protocol";
import { ada, bob, host, Meeting } from "./step-test-support";

function egressObs(
  egressId: string,
  overrides: Partial<ObservedEgress> = {},
): ObservedEgress {
  return {
    egressId,
    status: "active",
    mode: "recording",
    target: null,
    streamActive: false,
    streamFailure: null,
    error: null,
    ...overrides,
  };
}

describe("meeting runtime reconciliation invariants", () => {
  it("never adopts a delayed livestream as a recording after cancel + mode switch", () => {
    const m = new Meeting();
    const h = m.admitted(host);
    m.joined(h.identity);

    // Start streaming, lose its start response, cancel streaming, request recording
    m.apply({
      kind: "setEgress",
      subject: host,
      mode: "streaming",
      on: true,
      target: "rtmps://live.example/stream-key",
    });
    m.apply({ kind: "setEgress", subject: host, mode: "streaming", on: false, target: null });
    m.apply({ kind: "setEgress", subject: host, mode: "recording", on: true, target: null });

    // First listing finds nothing -> abandons cancelled stream op and starts recording
    m.advance(30_000);
    m.apply({ kind: "egressObserved", placement: m.here(), complete: true, requestedAt: m.now, egresses: [] });
    expect(m.state.egress.op?.mode).toBe("recording");

    // Subsequent listing discovers both the delayed stream AND the new recording
    m.advance(30_000);
    m.apply({
      kind: "egressObserved",
      placement: m.here(),
      complete: true,
      requestedAt: m.now,
      egresses: [
        egressObs("EG_STREAM", { mode: "streaming", target: "rtmps://live.example/stream-key", streamActive: true }),
        egressObs("EG_REC", { mode: "recording" }),
      ],
    });

    // Must adopt the recording and schedule the stray livestream to stop!
    expect(m.state.egress.egressId).toBe("EG_REC");
    expect(m.state.egress.mode).toBe("recording");
    expect(m.state.egress.strays).toContain("EG_STREAM");
    expect(m.state.egress.strays).not.toContain("EG_REC");
  });

  it("preserves provider failure when a recording fails during a requested stop", () => {
    const m = new Meeting();
    const h = m.admitted(host);
    m.joined(h.identity);
    const outcome = m.apply({
      kind: "setEgress",
      subject: host,
      mode: "recording",
      on: true,
      target: null,
    });
    const startEff = outcome.once.find((e) => e.kind === "livekit.startEgress")!;
    if (startEff.kind !== "livekit.startEgress") throw new Error("expected startEgress");

    m.apply({ kind: "egressStartResult", placement: m.here(), opId: startEff.opId, egressId: "EG_1", error: null });
    m.apply({ kind: "egressObserved", placement: m.here(), complete: true, requestedAt: m.now, egresses: [egressObs("EG_1")] });

    // Host requests stop, but provider reports the recording failed during shutdown
    m.apply({ kind: "setEgress", subject: host, mode: "recording", on: false, target: null });
    m.apply({
      kind: "egressObserved",
      complete: false,
      egresses: [egressObs("EG_1", { status: "failed", error: "Upload to R2 failed" })],
    });

    expect(m.state.egress.transition).toBe("failed");
    expect(m.state.egress.lastFailure).toContain("Upload to R2 failed");
  });

  it("prevents a late same-session join webhook from clearing newer absence evidence", () => {
    const m = new Meeting();
    const h = m.admitted(host);
    m.joined(h.identity);
    const a = m.admitted(ada);
    const sid = `sid-${a.identity}`;

    // Ada confirmed present via listing
    m.listed([
      { identity: h.identity, sid: `sid-${h.identity}`, joinedAt: m.now, standard: true },
      { identity: a.identity, sid, joinedAt: m.now, standard: true },
    ]);

    // Listing confirms Ada is absent
    m.advance(5_000);
    m.listed([{ identity: h.identity, sid: `sid-${h.identity}`, joinedAt: m.now - 5_000, standard: true }]);
    expect(m.state.attempts[a.attemptId].absentSince).not.toBeNull();

    // Delayed original join webhook for the SAME session arrives late
    m.advance(10_000);
    m.apply({
      kind: "participantJoined",
      identity: a.identity,
      sid,
      joinedAt: m.now - 15_000,
      at: m.now - 15_000,
    });
    expect(m.state.attempts[a.attemptId].absentSince).not.toBeNull();

    // After grace period, another listing still sees Ada absent -> attempt ends cleanly
    m.advance(ABSENT_GRACE_MS);
    m.listed([{ identity: h.identity, sid: `sid-${h.identity}`, joinedAt: m.now - ABSENT_GRACE_MS - 15_000, standard: true }]);
    expect(m.state.attempts[a.attemptId].endedAt).not.toBeNull();
    expect(m.state.attempts[a.attemptId].endReason).toBe("participant_left");
  });

  it("rejects automatic reconnect when a newer joined connection exists on the same admission", () => {
    const m = new Meeting();
    const h = m.admitted(host);
    m.joined(h.identity);

    // Laptop joins and disconnects (participant_left, not superseded)
    const laptop = m.admitted(ada);
    m.joined(laptop.identity);
    m.advance(5_000);
    m.apply({
      kind: "participantLeft",
      identity: laptop.identity,
      sid: m.state.attempts[laptop.attemptId].sid,
      at: m.now,
    });

    // Phone joins the same admission and is active in the room
    m.advance(1_000);
    const phone = m.admitted(ada, { admissionId: laptop.admissionId });
    m.joined(phone.identity);

    // Laptop automatically attempts recovery naming its expired attempt -> must be rejected!
    m.advance(1_000);
    expect(() =>
      m.join(ada, {
        admissionId: laptop.admissionId,
        replacesAttemptId: laptop.attemptId,
      }),
    ).toThrow(/another tab or device|elsewhere/i);
  });

  it("syncs guest display-name edits made while waiting in the lobby", () => {
    const m = new Meeting({ joinPolicy: "approval_required" });
    const h = m.admitted(host);
    m.joined(h.identity);

    const first = m.apply({
      kind: "join",
      subject: { kind: "guest", admissionId: null, verified: false },
      admissionId: null,
      clientAttemptId: "c1",
      displayName: "Alce",
      captionLanguage: "en-US",
      replacesAttemptId: null,
      newAdmissionId: "adm_guest_1",
      newAttemptId: "conn_guest_1",
      newGuestSecretHash: "secret-1",
      placement: null,
    });
    expect(first.reply?.kind).toBe("waiting");
    expect(m.state.admissions.adm_guest_1.displayName).toBe("Alce");

    const updated = m.apply({
      kind: "join",
      subject: { kind: "guest", admissionId: "adm_guest_1", verified: true },
      admissionId: "adm_guest_1",
      clientAttemptId: "c2",
      displayName: "Alice",
      captionLanguage: "en-US",
      replacesAttemptId: null,
      newAdmissionId: "adm_guest_2",
      newAttemptId: "conn_guest_2",
      newGuestSecretHash: "secret-1",
      placement: null,
    });
    expect(updated.reply?.kind).toBe("waiting");
    expect(m.state.admissions.adm_guest_1.displayName).toBe("Alice");
  });

  it("pushes missed board permission changes when returning to a previously presented board", () => {
    const m = new Meeting();
    const h = m.admitted(host);
    m.joined(h.identity);
    const a = m.admitted(ada);
    m.joined(a.identity);

    const boardA = { usageId: "u-a", whiteboardId: "wb-a", syncRoomId: "room-a" };
    const boardB = { usageId: "u-b", whiteboardId: "wb-b", syncRoomId: "room-b" };

    m.apply({ kind: "present", subject: host, focus: boardA });
    m.apply({ kind: "present", subject: host, focus: boardB });
    // Grant Ada edit access while on board B
    m.apply({
      kind: "grantBoardEdit",
      subject: host,
      principal: { type: "user", id: "ada" },
    });
    // Return to board A -> planner must emit ONE coalesced whiteboard.authority sync for room-a covering Ada
    m.apply({ kind: "present", subject: host, focus: boardA });

    const authorityEffects = m.plan().filter((eff) => eff.kind === "whiteboard.authority");
    expect(authorityEffects).toHaveLength(1);
    expect(authorityEffects[0]).toMatchObject({
      kind: "whiteboard.authority",
      syncRoomId: "room-a",
      suspendAll: true,
    });
    if (authorityEffects[0].kind !== "whiteboard.authority") throw new Error("expected authority");
    expect(authorityEffects[0].applied.map((entry) => entry.admissionId)).toContain(a.admissionId);
  });

  it("holds stray removals behind the meeting-ended notice", () => {
    const m = new Meeting();
    const h = m.admitted(host);
    m.joined(h.identity);
    const a = m.admitted(ada);
    m.joined(a.identity);

    // End the meeting while a stray identity is queued
    m.state.room.strays.push("guest_stray_1");
    m.apply({ kind: "end", subject: host, reason: "host" });

    // While metadata notice (`ended: true`) hasn't been acknowledged yet, no removals are planned
    expect(roomMetadataFor(m.state).ended).toBe(true);
    expect(m.plan().some((eff) => eff.kind === "livekit.remove")).toBe(false);
  });

  it("still rejects reconnect of an expired laptop attempt after it has been pruned", () => {
    const m = new Meeting();
    const h = m.admitted(host);
    m.joined(h.identity);

    const laptop = m.admitted(ada);
    m.joined(laptop.identity);
    m.advance(5_000);
    m.apply({
      kind: "participantLeft",
      identity: laptop.identity,
      sid: m.state.attempts[laptop.attemptId].sid,
      at: m.now,
    });
    // Let the laptop's absence expire with `participant_left` before Phone joins
    m.advance(ABSENT_GRACE_MS + 1_000);
    m.listed([
      { identity: h.identity, sid: m.state.attempts[h.attemptId].sid!, joinedAt: m.now, standard: true },
    ]);
    expect(m.state.attempts[laptop.attemptId]?.endReason).toBe("participant_left");

    // Phone joins the same admission
    m.advance(1_000);
    const phone = m.admitted(ada, { admissionId: laptop.admissionId });
    m.joined(phone.identity);

    // Advance past the 10-minute prune window so laptop's attempt moves to prunedAttempts
    m.advance(11 * 60_000);
    m.apply({ kind: "tick" });
    expect(m.state.attempts[laptop.attemptId]).toBeUndefined();
    expect(m.state.prunedAttempts[laptop.attemptId]?.endReason).toBe("participant_left");

    // Laptop automatically reconnects naming its pruned attempt -> must still be rejected!
    expect(() =>
      m.join(ada, {
        admissionId: laptop.admissionId,
        replacesAttemptId: laptop.attemptId,
      }),
    ).toThrow(/another tab or device|elsewhere/i);
  });

  it("adopts a lost livestream start even when LiveKit redacts the stream key in URL", () => {
    const m = new Meeting();
    const h = m.admitted(host);
    m.joined(h.identity);

    m.apply({
      kind: "setEgress",
      subject: host,
      mode: "streaming",
      on: true,
      target: "rtmps://a.rtmp.youtube.com/live2/secret-stream-key",
    });

    m.advance(30_000);
    m.apply({
      kind: "egressObserved",
      placement: m.here(),
      complete: true,
      requestedAt: m.now,
      egresses: [
        egressObs("EG_YT", {
          mode: "streaming",
          status: "active",
          target: "rtmps://a.rtmp.youtube.com/live2/{redacted}",
          streamActive: true,
        }),
      ],
    });

    expect(m.state.egress.egressId).toBe("EG_YT");
    expect(m.state.egress.mode).toBe("streaming");
    expect(m.state.egress.strays).not.toContain("EG_YT");
  });

  it("settles an aborted starting recording as stopped rather than failed when stop was requested", () => {
    const m = new Meeting();
    const h = m.admitted(host);
    m.joined(h.identity);

    const outcome = m.apply({
      kind: "setEgress",
      subject: host,
      mode: "recording",
      on: true,
      target: null,
    });
    const startEff = outcome.once.find((e) => e.kind === "livekit.startEgress")!;
    if (startEff.kind !== "livekit.startEgress") throw new Error("expected startEgress");
    m.apply({ kind: "egressStartResult", placement: m.here(), opId: startEff.opId, egressId: "EG_ABORT", error: null });

    // Host cancels while starting; LiveKit ends it as EGRESS_ABORTED ("aborted")
    m.apply({ kind: "setEgress", subject: host, mode: "recording", on: false, target: null });
    m.apply({
      kind: "egressObserved",
      complete: false,
      egresses: [egressObs("EG_ABORT", { status: "aborted", error: null })],
    });

    expect(m.state.egress.transition).toBe("stopped");
    expect(m.state.egress.lastFailure).toBeNull();
  });

  it("keeps transition as failed on teardown after a mid-stream failure so coalesced clients still see it", () => {
    const m = new Meeting();
    const h = m.admitted(host);
    m.joined(h.identity);

    const outcome = m.apply({
      kind: "setEgress",
      subject: host,
      mode: "streaming",
      on: true,
      target: "rtmps://live.example/app/key",
    });
    const startEff = outcome.once.find((e) => e.kind === "livekit.startEgress")!;
    if (startEff.kind !== "livekit.startEgress") throw new Error("expected startEgress");
    m.apply({ kind: "egressStartResult", placement: m.here(), opId: startEff.opId, egressId: "EG_S", error: null });
    m.apply({
      kind: "egressObserved",
      complete: false,
      egresses: [egressObs("EG_S", { mode: "streaming", status: "active", streamActive: true })],
    });

    // Stream fails while still active, then LiveKit finishes stopping it
    m.apply({
      kind: "egressObserved",
      complete: false,
      egresses: [egressObs("EG_S", { mode: "streaming", status: "active", streamFailure: "RTMP refused" })],
    });
    expect(m.state.egress.transition).toBe("failed");

    m.apply({
      kind: "egressObserved",
      complete: false,
      egresses: [egressObs("EG_S", { mode: "streaming", status: "complete" })],
    });
    expect(m.state.egress.egressId).toBeNull();
    expect(m.state.egress.transition).toBe("failed");
  });

  it("still pushes whiteboard.authority revocations when the board panel is closed", () => {
    const m = new Meeting();
    const h = m.admitted(host);
    m.joined(h.identity);
    const a = m.admitted(ada);
    m.joined(a.identity);

    const boardA = { usageId: "u-a", whiteboardId: "wb-a", syncRoomId: "room-a" };
    m.apply({ kind: "present", subject: host, focus: boardA });
    // Acknowledge initial authority sync
    for (const eff of m.plan()) {
      if (eff.kind === "whiteboard.authority") {
        m.apply({
          kind: "whiteboardAuthorityApplied",
          syncRoomId: eff.syncRoomId,
          applied: eff.applied,
          ...(eff.suspendAll ? { suspendAll: true } : {}),
        });
      }
    }

    // Close the whiteboard panel, then remove Ada
    m.apply({ kind: "setSurface", subject: host, open: false, fallback: null });
    m.apply({ kind: "removeParticipant", subject: host, admissionId: a.admissionId });

    expect(m.plan()).toContainEqual(
      expect.objectContaining({
        kind: "whiteboard.authority",
        syncRoomId: "room-a",
        narrowedPrincipalKeys: ["user:ada"],
      }),
    );
  });

  it("backfills joinedAt and preserves meeting history when a delayed participantJoined arrives after voluntary leave", () => {
    const m = new Meeting();
    const h = m.admitted(host);
    // Host connects to LiveKit then immediately leaves before participant_joined webhook arrives.
    m.now += 1_000;
    m.apply({ kind: "leave", subject: host, attemptId: h.attemptId });
    expect(m.state.meta.phase).toBe("provisional");
    expect(m.state.attempts[h.attemptId].joinedAt).toBeNull();

    // Delayed webhook arrives 500ms later.
    m.now += 500;
    m.apply({
      kind: "participantJoined",
      identity: h.identity,
      sid: "PA_delayed",
      joinedAt: m.now - 1_000,
      at: m.now - 1_000,
    });

    expect(m.state.meta.phase).toBe("live");
    expect(m.state.meta.firstJoinedAt).toBe(m.now - 1_000);
    expect(m.state.attempts[h.attemptId].joinedAt).toBe(m.now - 1_000);
    expect(m.state.attempts[h.attemptId].endedAt).toBeGreaterThanOrEqual(m.state.attempts[h.attemptId].joinedAt!);
    expect(m.state.room.strays).toContain(h.identity);

    // When the meeting ends naturally after empty grace, it finalizes (NOT discarded).
    m.advance(EMPTY_MEETING_GRACE_MS);
    expect(m.state.meta.phase).toBe("ended");
    expect(m.state.meta.endReason).toBe("natural");
  });

  it("rejects stale same-second listings via requestedAt < sidKnownSince", () => {
    const m = new Meeting();
    const a = m.admitted(ada);
    const sameSecond = Math.floor(m.now / 1_000) * 1_000;

    // Session 1 joins at sameSecond.
    m.apply({ kind: "participantJoined", identity: a.identity, sid: "PA_1", joinedAt: sameSecond, at: sameSecond });
    const listingRequestedAt = m.now;

    // Reconnect within the same second produces PA_2 with equal joinedAt timestamp.
    m.now += 50;
    m.apply({ kind: "participantJoined", identity: a.identity, sid: "PA_2", joinedAt: sameSecond, at: m.now });
    expect(m.state.attempts[a.attemptId].sid).toBe("PA_2");

    // Pre-reconnect listing (same joinedAt second, older requestedAt) must NOT overwrite PA_2.
    m.now += 20;
    m.listed([{ identity: a.identity, sid: "PA_1", joinedAt: sameSecond, standard: true }], listingRequestedAt);
    expect(m.state.attempts[a.attemptId].sid).toBe("PA_2");
  });

  it("clears screenShare grant uniformly on leave, disconnect, and media_node_moved", () => {
    // 1. media_node_moved
    const m1 = new Meeting();
    const h1 = m1.admitted(host);
    m1.joined(h1.identity);
    const a1 = m1.admitted(ada);
    m1.joined(a1.identity);
    m1.apply({ kind: "requestScreenShare", subject: ada, attemptId: a1.attemptId });
    m1.apply({ kind: "decideScreenShare", subject: host, admissionId: a1.admissionId, allow: true });
    expect(m1.state.admissions[a1.admissionId].screenShare).toBe("granted");

    // Rejoin moves meeting to node-b -> abandons node-a attempts -> screenShare cleared.
    m1.admitted(ada, { placement: { nodeId: "node-b", from: "node-a" } });
    expect(m1.state.admissions[a1.admissionId].screenShare).toBe("none");

    // 2. voluntary leave
    const m2 = new Meeting();
    const h2 = m2.admitted(host);
    m2.joined(h2.identity);
    const a2 = m2.admitted(ada);
    m2.joined(a2.identity);
    m2.apply({ kind: "requestScreenShare", subject: ada, attemptId: a2.attemptId });
    m2.apply({ kind: "decideScreenShare", subject: host, admissionId: a2.admissionId, allow: true });
    m2.apply({ kind: "leave", subject: ada, attemptId: a2.attemptId });
    expect(m2.state.admissions[a2.admissionId].screenShare).toBe("none");

    // 3. disconnect (absent past grace)
    const m3 = new Meeting();
    const h3 = m3.admitted(host);
    m3.joined(h3.identity);
    const a3 = m3.admitted(ada);
    m3.joined(a3.identity);
    m3.apply({ kind: "requestScreenShare", subject: ada, attemptId: a3.attemptId });
    m3.apply({ kind: "decideScreenShare", subject: host, admissionId: a3.admissionId, allow: true });
    m3.listed([{ identity: h3.identity, sid: "sid-h", joinedAt: m3.now, standard: true }]);
    m3.advance(ABSENT_GRACE_MS);
    m3.listed([{ identity: h3.identity, sid: "sid-h", joinedAt: m3.now, standard: true }]);
    expect(m3.state.admissions[a3.admissionId].screenShare).toBe("none");
  });

  it("coalesces board return into O(1) effect, skips dead admissions, and never suspends writes on grantBoardEdit", () => {
    const m = new Meeting();
    const h = m.admitted(host);
    m.joined(h.identity);
    const a = m.admitted(ada);
    m.joined(a.identity);
    // Create dead admission (denied)
    m.apply({ kind: "setJoinPolicy", subject: host, joinPolicy: "approval_required" });
    const pending = m.join(bob);
    if (pending.kind !== "waiting") throw new Error("expected waiting");
    m.apply({ kind: "decideAdmission", subject: host, admissionId: pending.admissionId, approve: false });

    const boardA = { usageId: "u-a", whiteboardId: "wb-a", syncRoomId: "room-a" };
    const boardB = { usageId: "u-b", whiteboardId: "wb-b", syncRoomId: "room-b" };
    m.apply({ kind: "present", subject: host, focus: boardA });
    expect(m.plan().filter((e) => e.kind === "whiteboard.authority")).toEqual([]);

    // Promoting Ada via grantBoardEdit must NOT suspend writes
    m.apply({ kind: "grantBoardEdit", subject: host, principal: { type: "user", id: "ada" } });
    const [grantEff] = m.plan().filter((e) => e.kind === "whiteboard.authority");
    expect(grantEff).toMatchObject({
      kind: "whiteboard.authority",
      syncRoomId: "room-a",
      narrowedPrincipalKeys: [],
    });
    if (grantEff.kind !== "whiteboard.authority") throw new Error("expected authority");
    m.apply({ kind: "whiteboardAuthorityApplied", syncRoomId: grantEff.syncRoomId, applied: grantEff.applied });

    // Revoking Ada's edit access MUST narrow ONLY Ada
    m.apply({ kind: "revokeBoardEdit", subject: host, principal: { type: "user", id: "ada" } });
    const [revokeEff] = m.plan().filter((e) => e.kind === "whiteboard.authority");
    expect(revokeEff).toMatchObject({
      kind: "whiteboard.authority",
      syncRoomId: "room-a",
      narrowedPrincipalKeys: ["user:ada"],
    });
    if (revokeEff.kind !== "whiteboard.authority") throw new Error("expected authority");
    m.apply({ kind: "whiteboardAuthorityApplied", syncRoomId: revokeEff.syncRoomId, applied: revokeEff.applied });

    // Switch A -> B -> A without settling revokeMeeting:A -> exactly 1 authority effect for room-a, skipping dead Bob
    m.apply({ kind: "present", subject: host, focus: boardB });
    expect(m.plan()).toContainEqual(expect.objectContaining({ kind: "whiteboard.revokeMeeting", syncRoomId: "room-a" }));
    m.apply({ kind: "present", subject: host, focus: boardA });
    const returnEffs = m.plan().filter((e) => e.kind === "whiteboard.authority");
    expect(returnEffs).toHaveLength(1);
    if (returnEffs[0].kind !== "whiteboard.authority") throw new Error("expected authority");
    expect(returnEffs[0].applied.map((entry) => entry.admissionId)).not.toContain(pending.admissionId);
  });
});
