import { describe, expect, it } from "vitest";
import {
  ADMISSION_PENDING_TTL_MS,
  DURATION_EXTENSION_WINDOW_MS,
  EGRESS_START_RESULT_TIMEOUT_MS,
  EMPTY_MEETING_GRACE_MS,
  END_NOTICE_GRACE_MS,
  ISSUE_GRACE_MS,
  MEDIA_NODE_UNREACHABLE_GRACE_MS,
  MEDIA_TOKEN_TTL_MS,
  MEETING_DURATION_EXTENSION_MS,
  MEETING_DURATION_WARNING_MS,
  PRESENCE_CHECK_MS,
  MAX_PENDING_ADMISSIONS,
  SETTLED_ATTEMPT_RETENTION_MS,
  roomMetadataFor,
  type SurfaceFocus,
} from "./model";
import { nextWakeAt, readyToDrain } from "./plan";
import { applyInputs } from "./step";
import type { Command, Input, Subject } from "./protocol";
import { T0, host, ada, bob, Meeting, kinds } from "./step-test-support";

describe("ending", () => {
  it("never discards a meeting someone joined, however its attempts end (review bug #1)", () => {
    const m = new Meeting();
    const a = m.admitted(ada);
    m.joined(a.identity);
    expect(m.state.meta.phase).toBe("live");

    // The node dies; the participant's recovery issues an attempt that never
    // connects and is released.
    const recovery = m.admitted(ada, { admissionId: a.admissionId, placement: { nodeId: "node-b", from: "node-a" } });
    m.apply({ kind: "release", subject: ada, attemptId: recovery.attemptId });
    m.advance(EMPTY_MEETING_GRACE_MS);

    expect(m.state.meta.phase).toBe("ended");
    expect(m.state.meta.endReason).toBe("natural");
    expect(kinds(m.plan())).toContain("meeting.finalize");
    expect(kinds(m.plan())).not.toContain("meeting.discard");
  });

  it("admits a first join that reaches the room minutes after its row was created", () => {
    const m = new Meeting();
    // The request that created the row failed to reach the room; a retry does.
    m.now += 3 * 60_000;
    expect(m.admitted(host).role).toBe("host");
    expect(m.state.meta.phase).toBe("provisional");
  });

  it("discards an unstarted occurrence immediately so D1 is unlocked, and drains once its tokens expire (N1-18)", () => {
    const m = new Meeting();
    const a = m.admitted(host);
    m.apply({ kind: "release", subject: host, attemptId: a.attemptId });
    m.advance(EMPTY_MEETING_GRACE_MS);
    expect(m.state.meta.endReason).toBe("discarded");
    // Delete the unstarted D1 row immediately so links, Spaces, and plan limits are not locked out.
    expect(kinds(m.plan())).toContain("meeting.discard");
    m.apply({ kind: "finalized" });
    m.apply({ kind: "roomDeleted", placement: m.here() });
    // The host's token still works: keep the coordinator alive (not drained) until it expires.
    expect(readyToDrain(m.state, m.now)).toBe(false);
    expect(kinds(m.plan())).not.toContain("meeting.drain");
    expect(nextWakeAt(m.state, m.now)).toBeLessThanOrEqual(T0 + MEDIA_TOKEN_TTL_MS);

    m.advance(T0 + MEDIA_TOKEN_TTL_MS - m.now);
    expect(readyToDrain(m.state, m.now)).toBe(true);
    expect(kinds(m.plan())).toContain("meeting.drain");
  });

  it("keeps attempts longer than their tokens last, so none still usable is forgotten", () => {
    expect(SETTLED_ATTEMPT_RETENTION_MS).toBeGreaterThan(MEDIA_TOKEN_TTL_MS);
  });

  it("drains only after every outside effect settled", () => {
    const m = new Meeting();
    const a = m.admitted(host);
    m.joined(a.identity);
    m.apply({ kind: "end", subject: host, reason: "host" });
    expect(readyToDrain(m.state)).toBe(false);

    m.apply({ kind: "finalized" });
    m.apply({ kind: "postTasksDone" });
    m.apply({ kind: "whiteboardCaptureStarted" });
    expect(readyToDrain(m.state)).toBe(false);
    m.apply({ kind: "roomDeleted", placement: m.here() });
    expect(readyToDrain(m.state)).toBe(true);
  });

  it("ends a meeting whose media node nobody can reach, once everyone is let go", () => {
    const m = new Meeting();
    const a = m.admitted(ada);
    m.joined(a.identity);
    // Everyone closed their tab while the node was down: no presence check succeeds.
    m.apply({ kind: "effectFailed", key: "presence", error: "connect ECONNREFUSED" });
    m.advance(MEDIA_NODE_UNREACHABLE_GRACE_MS);
    expect(m.state.attempts[a.attemptId]).toMatchObject({ endReason: "media_unreachable", removed: true });

    m.advance(EMPTY_MEETING_GRACE_MS);
    expect(m.state.meta).toMatchObject({ phase: "ended", endReason: "natural" });
  });

  it("keeps a meeting whose node answers again before the grace runs out", () => {
    const m = new Meeting();
    const a = m.admitted(ada);
    m.joined(a.identity);
    m.apply({ kind: "effectFailed", key: "presence", error: "timeout" });
    m.now += MEDIA_NODE_UNREACHABLE_GRACE_MS - 1_000;
    m.apply({ kind: "participantsListed", placement: m.here(), requestedAt: m.now, roomExists: true, participants: [
      { identity: a.identity, sid: `sid-${a.identity}`, joinedAt: null, standard: true },
    ] });
    m.advance(10_000);
    expect(m.state.attempts[a.attemptId].endedAt).toBeNull();
  });

  it("clears unreachableSince on verified participantJoined and roomStarted webhooks (S1-3)", () => {
    const m = new Meeting();
    const a = m.admitted(ada);
    m.joined(a.identity);
    m.apply({ kind: "effectFailed", key: "presence", error: "room api timeout" });
    expect(m.state.room.unreachableSince).not.toBeNull();

    // Near the 5-minute mark, a verified participantJoined webhook proves the media node is live.
    m.now += MEDIA_NODE_UNREACHABLE_GRACE_MS - 1_000;
    const b = m.admitted(bob);
    m.joined(b.identity);
    expect(m.state.room.unreachableSince).toBeNull();

    // Room API fails again; roomStarted also clears unreachableSince on an open meeting.
    m.apply({ kind: "effectFailed", key: "presence", error: "room api timeout" });
    expect(m.state.room.unreachableSince).not.toBeNull();
    m.now += MEDIA_NODE_UNREACHABLE_GRACE_MS - 1_000;
    m.apply({ kind: "roomStarted" });
    expect(m.state.room.unreachableSince).toBeNull();

    m.advance(10_000);
    expect(m.state.attempts[a.attemptId].endedAt).toBeNull();
    expect(m.state.meta.phase).toBe("live");
  });

  it("drains an ended meeting whose media node is gone", () => {
    const m = new Meeting();
    m.joined(m.admitted(host).identity);
    m.apply({ kind: "end", subject: host, reason: "host" });
    m.apply({ kind: "finalized" });
    m.apply({ kind: "postTasksDone" });
    m.apply({ kind: "whiteboardCaptureStarted" });
    m.apply({ kind: "effectFailed", key: "room.delete", error: "no configured media node" });
    expect(readyToDrain(m.state)).toBe(false);

    m.advance(MEDIA_NODE_UNREACHABLE_GRACE_MS);
    expect(readyToDrain(m.state)).toBe(true);
  });

  it("tells the room it ended before removing anyone", () => {
    const m = new Meeting();
    const h = m.admitted(host);
    m.joined(h.identity);
    const a = m.admitted(ada);
    m.joined(a.identity);
    m.apply({ kind: "metadataApplied", placement: m.here(), room: m.state.room.instance, version: m.state.room.version });

    m.apply({ kind: "end", subject: host, reason: "host" });
    const effects = m.plan();
    const write = effects.find((effect) => effect.kind === "livekit.roomMetadata");
    expect(write?.kind === "livekit.roomMetadata" && write.metadata.ended).toBe(true);
    // A participant removed first would take it for a kick and ask to join again.
    // Room deletion must wait for the end notice too so it does not race updateRoomMetadata.
    expect(kinds(effects)).not.toContain("livekit.remove");
    expect(kinds(effects)).not.toContain("livekit.deleteRoom");
    expect(nextWakeAt(m.state, m.now)).toBeLessThanOrEqual(m.now + END_NOTICE_GRACE_MS);

    if (write?.kind !== "livekit.roomMetadata") throw new Error("no metadata write");
    m.apply({ kind: "metadataApplied", placement: write.placement, room: write.room, version: write.version });
    const afterNotice = m.plan();
    expect(afterNotice.filter((effect) => effect.kind === "livekit.remove")).toHaveLength(2);
    expect(kinds(afterNotice)).toContain("livekit.deleteRoom");
  });

  it("removes everyone and deletes the room once the end notice's grace runs out", () => {
    const m = new Meeting();
    const a = m.admitted(ada);
    m.joined(a.identity);
    m.apply({ kind: "end", subject: { kind: "system" }, reason: "system" });
    // The write keeps failing.
    m.apply({ kind: "effectFailed", key: "metadata", error: "timeout", placement: m.here() });
    expect(kinds(m.plan())).not.toContain("livekit.remove");
    expect(kinds(m.plan())).not.toContain("livekit.deleteRoom");

    m.advance(END_NOTICE_GRACE_MS);
    expect(kinds(m.plan())).toContain("livekit.remove");
    expect(kinds(m.plan())).toContain("livekit.deleteRoom");
    expect(kinds(m.plan())).not.toContain("livekit.roomMetadata");
  });

  it("ends at the plan's duration limit", () => {
    const m = new Meeting({ maxDurationMs: 60 * 60_000 });
    const a = m.admitted(ada);
    m.joined(a.identity);
    m.advance(60 * 60_000);
    expect(m.state.meta.endReason).toBe("system");
  });

  it("lets any admitted participant extend a duration-limited meeting by 10 minutes repeatedly", () => {
    const initialLimit = 90 * 60_000;
    const m = new Meeting({ maxDurationMs: initialLimit });
    const a = m.admitted(ada);
    const b = m.admitted(bob);
    m.joined(a.identity);
    m.joined(b.identity);
    expect(roomMetadataFor(m.state).endsAt).toBe(T0 + initialLimit);

    // Outside the warning window: extending is a no-op and does not bump room metadata.
    const versionBefore = m.state.room.version;
    m.advance(30 * 60_000);
    expect(m.apply({ kind: "extendDuration", subject: ada, attemptId: a.attemptId }).reply).toEqual({
      kind: "duration",
      endsAt: T0 + initialLimit,
    });
    expect(m.state.room.version).toBe(versionBefore);

    // Inside the 1-minute warning window: extending adds 10 minutes and pushes updated room metadata.
    m.advance(59 * 60_000); // now at 89m (60s left)
    const firstDeadline = T0 + initialLimit + MEETING_DURATION_EXTENSION_MS;
    expect(m.apply({ kind: "extendDuration", subject: ada, attemptId: a.attemptId }).reply).toEqual({
      kind: "duration",
      endsAt: firstDeadline,
    });
    expect(roomMetadataFor(m.state).endsAt).toBe(firstDeadline);
    expect(m.state.room.version).toBeGreaterThan(versionBefore);

    // A simultaneous click from another participant (or a retry) is a no-op once > window remains.
    const versionAfterFirst = m.state.room.version;
    expect(m.apply({ kind: "extendDuration", subject: bob, attemptId: b.attemptId }).reply).toEqual({
      kind: "duration",
      endsAt: firstDeadline,
    });
    expect(m.state.room.version).toBe(versionAfterFirst);

    // The meeting survives past the original 90-minute mark.
    m.advance(2 * 60_000); // now at 91m
    expect(m.state.meta.phase).toBe("live");

    // Loop continues: 1 minute before the new 100-minute cutoff, another 10 minutes can be added.
    m.advance(8 * 60_000); // now at 99m (60s before 100m)
    const secondDeadline = firstDeadline + MEETING_DURATION_EXTENSION_MS;
    expect(m.apply({ kind: "extendDuration", subject: bob, attemptId: b.attemptId }).reply).toEqual({
      kind: "duration",
      endsAt: secondDeadline,
    });
    expect(roomMetadataFor(m.state).endsAt).toBe(secondDeadline);

    // Without extending again, the meeting ends at the latest deadline (110m).
    m.advance(11 * 60_000); // now at 110m
    expect(m.state.meta.phase).toBe("ended");
    expect(m.state.meta.endReason).toBe("system");
    expect(m.refuse({ kind: "extendDuration", subject: ada, attemptId: a.attemptId }).code).toBe("MEETING_ENDED");
  });

  it("treats extendDuration as a no-op on unlimited meetings and enforces clock-drift boundary", () => {
    const unlimited = new Meeting({ maxDurationMs: null });
    const u = unlimited.admitted(ada);
    unlimited.joined(u.identity);
    expect(roomMetadataFor(unlimited.state).endsAt).toBeNull();
    expect(unlimited.apply({ kind: "extendDuration", subject: ada, attemptId: u.attemptId }).reply).toEqual({
      kind: "duration",
      endsAt: null,
    });

    // Just outside DURATION_EXTENSION_WINDOW_MS (1ms too early) -> no-op; right at boundary -> extends.
    const limit = 10 * 60_000;
    const bounded = new Meeting({ maxDurationMs: limit });
    const p = bounded.admitted(ada);
    bounded.joined(p.identity);
    bounded.advance(limit - DURATION_EXTENSION_WINDOW_MS - 1);
    expect(bounded.apply({ kind: "extendDuration", subject: ada, attemptId: p.attemptId }).reply).toEqual({
      kind: "duration",
      endsAt: T0 + limit,
    });
    bounded.advance(1);
    expect(bounded.apply({ kind: "extendDuration", subject: ada, attemptId: p.attemptId }).reply).toEqual({
      kind: "duration",
      endsAt: T0 + limit + MEETING_DURATION_EXTENSION_MS,
    });
    // Sanity check that the warning window lies inside the acceptance window.
    expect(MEETING_DURATION_WARNING_MS).toBeLessThanOrEqual(DURATION_EXTENSION_WINDOW_MS);
  });

  it("ends an empty room on onlyIfEmpty, and refuses while occupied, waiting, or recording", () => {
    const m = new Meeting({ joinPolicy: "approval_required" });
    const h = m.admitted(host);
    m.joined(h.identity);

    // Occupied by the host: refused.
    expect(m.refuse({ kind: "end", subject: host, reason: "natural", onlyIfEmpty: true }).code).toBe("CONFLICT");

    // Non-host cannot reclaim even if empty.
    m.apply({ kind: "leave", subject: host, attemptId: h.attemptId });
    expect(m.refuse({ kind: "end", subject: ada, reason: "natural", onlyIfEmpty: true }).code).toBe("FORBIDDEN");

    // Someone waiting in the lobby: refused.
    const waiter = m.join(bob);
    expect(waiter.kind).toBe("waiting");
    expect(m.refuse({ kind: "end", subject: host, reason: "natural", onlyIfEmpty: true }).code).toBe("CONFLICT");

    // Once nobody is present or waiting, the host can reclaim it immediately.
    m.advance(ADMISSION_PENDING_TTL_MS);
    expect(m.apply({ kind: "end", subject: host, reason: "natural", onlyIfEmpty: true }).reply).toEqual({ kind: "ok" });
    expect(m.state.meta).toMatchObject({ phase: "ended", endReason: "natural" });
    // Repeating on an already-ended room is a no-op.
    expect(m.apply({ kind: "end", subject: host, reason: "natural", onlyIfEmpty: true }).reply).toEqual({ kind: "ok" });
  });

  it("refuses an outsider trying to end an already-ended meeting", () => {
    const m = new Meeting();
    const h = m.admitted(host);
    m.joined(h.identity);
    m.apply({ kind: "end", subject: host, reason: "host" });
    expect(m.state.meta.phase).toBe("ended");

    // Host repeating end is idempotent.
    expect(m.apply({ kind: "end", subject: host, reason: "host" }).reply).toEqual({ kind: "ok" });
    // Non-host outsider is refused with FORBIDDEN rather than succeeding.
    expect(m.refuse({ kind: "end", subject: ada, reason: "host" }).code).toBe("FORBIDDEN");
  });

  it("drains an ended meeting whose stray egress stop fails on an unreachable media node", () => {
    const m = new Meeting();
    const h = m.admitted(host);
    m.joined(h.identity);
    m.apply({ kind: "end", subject: host, reason: "host" });
    m.state.finalized = true;
    m.state.postMeetingDone = true;
    m.state.surface.captureStarted = true;
    m.state.room.deleted = true;
    m.state.attempts[h.attemptId].removed = true;
    m.state.egress.strays = ["eg_stray_1"];

    // Stopping the stray egress fails repeatedly because the media node is unreachable.
    m.apply({ kind: "effectFailed", key: "egress.stop:eg_stray_1", error: "unreachable", placement: m.here() });
    expect(m.state.room.unreachableSince).toBe(m.now);

    m.advance(10 * 60_000);
    expect(m.state.egress.strays).toEqual([]);
    expect(m.plan()).toContainEqual({ key: "drain", kind: "meeting.drain" });
  });

  it("refuses onlyIfEmpty while a freshly approved lobby attendee has not yet polled, then allows reclaim after ISSUE_GRACE_MS (c#8)", () => {
    const m = new Meeting({ joinPolicy: "approval_required" });
    const h = m.admitted(host);
    m.joined(h.identity);

    const waiter = m.join(bob);
    if (waiter.kind !== "waiting") throw new Error("expected waiter");
    m.apply({ kind: "decideAdmission", subject: host, admissionId: waiter.admissionId, approve: true });
    m.apply({ kind: "leave", subject: host, attemptId: h.attemptId });

    // Bob is approved with no attempt yet: protect him during ISSUE_GRACE_MS.
    expect(m.refuse({ kind: "end", subject: host, reason: "natural", onlyIfEmpty: true }).code).toBe("CONFLICT");

    // Once ISSUE_GRACE_MS passes with Bob never showing up, the empty meeting can be reclaimed.
    m.now += ISSUE_GRACE_MS;
    expect(m.apply({ kind: "end", subject: host, reason: "natural", onlyIfEmpty: true }).reply).toEqual({ kind: "ok" });
    expect(m.state.meta).toMatchObject({ phase: "ended", endReason: "natural" });
  });

  it("never discards when an in-room host ends before the participant_joined webhook arrives (r3 #3)", () => {
    const m = new Meeting();
    const h = m.admitted(host);
    expect(m.state.meta.phase).toBe("provisional");
    expect(m.state.meta.firstJoinedAt).toBeNull();

    // Host ends from inside the meeting (passing their connectionId) before LiveKit webhook lands.
    m.now += 5_000;
    m.apply({ kind: "end", subject: host, reason: "host", connectionId: h.attemptId });
    expect(m.state.meta).toMatchObject({
      phase: "ended",
      endReason: "host",
    });
    expect(m.state.meta.firstJoinedAt).not.toBeNull();
    expect(m.state.attempts[h.attemptId].joinedAt).not.toBeNull();
    expect(kinds(m.plan())).toContain("meeting.finalize");
    expect(kinds(m.plan())).not.toContain("meeting.discard");
  });

  it("upgrades an unfinalized discarded meeting when late participantJoined or participantsListed arrives after leave/end (r3 #4)", () => {
    // Path 1: host joins, leaves before webhook, then delayed participantsListed proves they were in the room.
    const m1 = new Meeting();
    const h1 = m1.admitted(host);
    const listedAt = m1.now + 2_000;
    m1.now += 5_000;
    m1.apply({ kind: "leave", subject: host, attemptId: h1.attemptId });
    expect(m1.state.meta.phase).toBe("provisional");
    expect(m1.state.attempts[h1.attemptId].joinedAt).toBeNull();

    m1.listed([{ identity: h1.identity, sid: "PA_host", joinedAt: listedAt, standard: true }], listedAt);
    expect(m1.state.meta.phase).toBe("live");
    expect(m1.state.meta.firstJoinedAt).toBe(listedAt);
    expect(m1.state.attempts[h1.attemptId].joinedAt).toBe(listedAt);

    m1.advance(EMPTY_MEETING_GRACE_MS);
    expect(m1.state.meta).toMatchObject({ phase: "ended", endReason: "natural" });
    expect(kinds(m1.plan())).toContain("meeting.finalize");
    expect(kinds(m1.plan())).not.toContain("meeting.discard");

    // Path 2: meeting ended as discarded before finalization; late participantsListed upgrades it to its real endReason.
    const m2 = new Meeting();
    const h2 = m2.admitted(host);
    const joinTime = m2.now + 1_000;
    m2.now += 3_000;
    m2.apply({ kind: "end", subject: host, reason: "host" });
    expect(m2.state.meta).toMatchObject({ phase: "ended", endReason: "discarded", firstJoinedAt: null });

    m2.listed([{ identity: h2.identity, sid: "PA_host_2", joinedAt: joinTime, standard: true }], joinTime);
    expect(m2.state.meta).toMatchObject({ phase: "ended", endReason: "host", firstJoinedAt: joinTime });
    expect(m2.state.attempts[h2.attemptId].joinedAt).toBe(joinTime);
    expect(kinds(m2.plan())).toContain("meeting.finalize");
    expect(kinds(m2.plan())).not.toContain("meeting.discard");
  });
});

describe("effect retries", () => {
  it("ends a listing's backoff when the listing succeeds", () => {
    const m = new Meeting();
    m.joined(m.admitted(host).identity);
    m.apply({ kind: "setEgress", subject: host, mode: "recording", on: true, target: null });
    m.now += EGRESS_START_RESULT_TIMEOUT_MS;
    m.apply({ kind: "effectFailed", key: "egress.list", error: "timeout" });
    expect(m.state.retries["egress.list"]).toBeDefined();

    m.now += 5_000;
    m.apply({ kind: "effectSucceeded", key: "egress.list", result: { kind: "egressObserved", complete: true, requestedAt: m.now, egresses: [] } });
    expect(m.state.retries["egress.list"]).toBeUndefined();
  });

  it("forgets the backoff of an effect nothing calls for any more, and never wakes early for it", () => {
    const m = new Meeting();
    m.joined(m.admitted(host).identity);
    const a = m.admitted(ada);
    m.joined(a.identity);
    // Promoting her owes LiveKit a new grant, which then fails to apply.
    m.apply({ kind: "setModerator", subject: host, identity: a.identity, moderator: true });
    m.apply({ kind: "effectFailed", key: `grant:${a.attemptId}`, error: "livekit down" });
    expect(m.state.retries[`grant:${a.attemptId}`]).toBeDefined();

    m.apply({ kind: "leave", subject: ada, attemptId: a.attemptId });
    expect(m.state.retries).toEqual({});
    m.now += 30_000;
    expect(nextWakeAt(m.state, m.now)! - m.now).toBeGreaterThan(1_000);
  });

  it("waits out a failing presence check's backoff instead of spinning", () => {
    const m = new Meeting();
    m.joined(m.admitted(host).identity);
    m.apply({ kind: "participantsListed", placement: m.here(), requestedAt: m.now, roomExists: true, participants: [] });
    m.now += PRESENCE_CHECK_MS;
    m.apply({ kind: "effectFailed", key: "presence", error: "livekit down" });
    m.apply({ kind: "effectFailed", key: "presence", error: "livekit down" });
    expect(nextWakeAt(m.state, m.now)).toBeGreaterThanOrEqual(m.state.retries.presence.retryAt);
  });

  it("does not wake before a due retry's effect has had time to run", () => {
    const m = new Meeting();
    m.joined(m.admitted(host).identity);
    m.apply({ kind: "effectFailed", key: "presence", error: "livekit down" });
    m.now = m.state.retries.presence.retryAt + 1;
    // Due now: this commit plans it, and the wake after it is not 250 ms away.
    expect(kinds(m.plan())).toContain("livekit.listParticipants");
    expect(nextWakeAt(m.state, m.now)! - m.now).toBeGreaterThan(1_000);
  });
});

describe("state size", () => {
  it("forgets an attempt once it has ended, left the room, and settled", () => {
    const m = new Meeting();
    m.admitted(host);
    const a = m.admitted(ada);
    m.joined(a.identity);
    m.apply({ kind: "leave", subject: ada, attemptId: a.attemptId });
    m.apply({ kind: "removed", placement: m.here(), identity: a.identity });
    m.now += SETTLED_ATTEMPT_RETENTION_MS - 1;
    m.apply({ kind: "tick" });
    expect(m.state.attempts[a.attemptId]).toBeDefined();
    m.now += 1;
    m.apply({ kind: "tick" });
    expect(m.state.attempts[a.attemptId]).toBeUndefined();
    // A late event for the forgotten identity only removes it from the room.
    m.apply({ kind: "participantJoined", identity: a.identity, sid: "late", joinedAt: null, at: m.now });
    expect(m.plan()).toContainEqual(expect.objectContaining({ kind: "livekit.remove", identity: a.identity }));
  });

  it("forgets nothing settled while D1 has not caught up, so D1 never keeps a departed participant live", () => {
    const m = new Meeting();
    m.admitted(host);
    const a = m.admitted(ada);
    m.joined(a.identity);
    m.apply({ kind: "leave", subject: ada, attemptId: a.attemptId });
    m.apply({ kind: "removed", placement: m.here(), identity: a.identity });
    m.now += SETTLED_ATTEMPT_RETENTION_MS;

    const behind = applyInputs(m.state, [{ kind: "tick" }], m.now, { forgetSettled: false });
    expect(behind.state.attempts[a.attemptId]).toMatchObject({ endReason: "voluntary" });
    const caughtUp = applyInputs(behind.state, [{ kind: "tick" }], m.now, { forgetSettled: true });
    expect(caughtUp.state.attempts[a.attemptId]).toBeUndefined();
  });

  it("forgets a guest's admission once none of its attempts is remembered", () => {
    const m = new Meeting();
    m.joined(m.admitted(host).identity);
    const g = m.admitted({ kind: "guest", admissionId: null, verified: false });
    m.joined(g.identity);
    m.apply({ kind: "leave", subject: { kind: "guest", admissionId: g.admissionId, verified: true }, attemptId: g.attemptId });
    m.apply({ kind: "removed", placement: m.here(), identity: g.identity });
    m.advance(SETTLED_ATTEMPT_RETENTION_MS);
    expect(m.state.attempts[g.attemptId]).toBeUndefined();

    m.advance(0);
    expect(m.state.admissions[g.admissionId]).toBeUndefined();
  });

  it("keeps the waiting room bounded, and lets a manager in past it", () => {
    const m = new Meeting({ joinPolicy: "approval_required" });
    m.joined(m.admitted(host).identity);
    for (let index = 0; index < MAX_PENDING_ADMISSIONS; index++) {
      expect(m.join({ kind: "guest", admissionId: null, verified: false }, { guestSecretHash: `h${index}` }).kind).toBe("waiting");
    }

    expect(m.refuse({
      kind: "join", subject: { kind: "guest", admissionId: null, verified: false }, admissionId: null,
      clientAttemptId: "one-more", displayName: "Guest", captionLanguage: "en-US", replacesAttemptId: null,
      newAdmissionId: "admission_more", newAttemptId: "connection_more", newGuestSecretHash: "h-more",
      placement: null,
    }).code).toBe("MEETING_LOBBY_FULL");
    expect(m.admitted({ kind: "user", userId: "admin", spaceRole: "admin" })).toBeDefined();
  });

  it("answers a retried leave or release for a forgotten attempt as it would an ended one", () => {
    const m = new Meeting();
    m.admitted(host);
    const a = m.admitted(ada);
    m.joined(a.identity);
    m.apply({ kind: "leave", subject: ada, attemptId: a.attemptId });
    m.apply({ kind: "removed", placement: m.here(), identity: a.identity });
    m.now += SETTLED_ATTEMPT_RETENTION_MS;
    m.apply({ kind: "tick" });
    expect(m.state.attempts[a.attemptId]).toBeUndefined();

    expect(m.apply({ kind: "leave", subject: ada, attemptId: a.attemptId }).reply).toEqual({ kind: "left", found: false });
    expect(m.apply({ kind: "release", subject: ada, attemptId: a.attemptId }).reply).toEqual({ kind: "ok" });
    // Still someone else's to ask about.
    expect(m.refuse({ kind: "leave", subject: bob, attemptId: a.attemptId }).code).toBe("FORBIDDEN");
  });

  it("ends, rather than discards, a joined meeting whose room lost its state", () => {
    const m = new Meeting({ firstJoinedAt: T0 - 60_000 });
    m.advance(0);
    m.advance(EMPTY_MEETING_GRACE_MS);
    expect(m.state.meta.phase).toBe("ended");
    expect(m.state.meta.endReason).toBe("natural");
    expect(kinds(m.plan())).toContain("meeting.finalize");
  });

  it("forgets an expired approval request, and a guest naming it asks again", () => {
    const m = new Meeting({ joinPolicy: "approval_required" });
    m.joined(m.admitted(host).identity);
    const guest: Subject = { kind: "guest", admissionId: null, verified: false };
    const waiting = m.join(guest);
    const admissionId = waiting.kind === "waiting" ? waiting.admissionId : "";
    m.advance(ADMISSION_PENDING_TTL_MS);
    expect(m.state.admissions[admissionId].status).toBe("expired");
    m.advance(SETTLED_ATTEMPT_RETENTION_MS);
    expect(m.state.admissions[admissionId]).toBeUndefined();

    const again = m.join({ kind: "guest", admissionId, verified: false });
    expect(again.kind).toBe("waiting");
    expect(again.kind === "waiting" && again.admissionId).not.toBe(admissionId);
  });

  it("changes nothing for a request that finds the room as it was", () => {
    const m = new Meeting();
    m.joined(m.admitted(host).identity);
    const a = m.admitted(ada);
    m.joined(a.identity);
    const before = JSON.stringify(m.state);
    m.now += 5_000;
    m.apply({ kind: "listPending", subject: host });
    expect(JSON.stringify(m.state)).toBe(before);
  });
});

describe("every command, repeated", () => {
  // A request whose reply is lost is sent again (client.server.ts), so a
  // command applied twice must answer the same and change nothing more.
  // Keyed by every command kind: a new command cannot skip this.
  const guest: Subject = { kind: "guest", admissionId: null, verified: false };
  const board: SurfaceFocus = { usageId: "usage_a", whiteboardId: "wb_a", syncRoomId: "room_a" };

  function scenario() {
    const m = new Meeting();
    const h = m.admitted(host);
    m.joined(h.identity);
    const a = m.admitted(ada);
    m.joined(a.identity);
    const issued = m.admitted(ada, { clientAttemptId: "second-tab" });
    m.apply({ kind: "setJoinPolicy", subject: host, joinPolicy: "approval_required" });
    const waiting = m.join(bob);
    if (waiting.kind !== "waiting") throw new Error(waiting.kind);
    m.apply({ kind: "raiseHand", subject: ada, attemptId: a.attemptId, raiseId: "r1" });
    return { m, h, a, issued, pending: waiting.admissionId };
  }
  type Scenario = ReturnType<typeof scenario>;
  /** One request, as sent the first time or as its retry, which the room gives new ids. */
  type Case = (s: Scenario, retry: boolean) => Input;

  const joinAs = (subject: Subject, clientAttemptId: string): Case => (_, retry) => ({
    kind: "join", subject, admissionId: null, clientAttemptId, displayName: "someone", captionLanguage: "en",
    replacesAttemptId: null, newAdmissionId: retry ? "admission_retry" : "admission_new",
    newAttemptId: retry ? "attempt_retry" : "attempt_new",
    newGuestSecretHash: subject.kind === "guest" ? "guest-secret-hash" : null,
    placement: null,
  });

  const cases: Record<Command["kind"], Record<string, Case>> = {
    join: {
      "a manager's join": joinAs(host, "host-tab-2"),
      "a first join that waits": joinAs({ kind: "user", userId: "carol", spaceRole: "visitor" }, "carol-tab"),
      "a guest's first join": joinAs(guest, "guest-tab"),
    },
    release: { "an unused attempt": ({ issued }) => ({ kind: "release", subject: ada, attemptId: issued.attemptId }) },
    leave: { "a live attempt": ({ a }) => ({ kind: "leave", subject: ada, attemptId: a.attemptId }) },
    listPending: { "the queue": () => ({ kind: "listPending", subject: host }) },
    authorize: {
      "a moderator's question": () => ({ kind: "authorize", subject: host, as: "moderator" }),
      "a host's question": () => ({ kind: "authorize", subject: host, as: "host" }),
    },
    decideAdmission: {
      "an approval": ({ pending }) => ({ kind: "decideAdmission", subject: host, admissionId: pending, approve: true }),
      "a denial": ({ pending }) => ({ kind: "decideAdmission", subject: host, admissionId: pending, approve: false }),
    },
    setJoinPolicy: { "opening the door": () => ({ kind: "setJoinPolicy", subject: host, joinPolicy: "open" }) },
    renameMeeting: {
      "a rename": () => ({ kind: "renameMeeting", subject: host, title: "Standup", expectedTitle: null }),
    },
    setModerator: {
      "a promotion": ({ a }) => ({ kind: "setModerator", subject: host, identity: a.identity, moderator: true }),
    },
    removeParticipant: {
      "a removal": ({ a }) => ({ kind: "removeParticipant", subject: host, admissionId: a.admissionId }),
    },
    raiseHand: { "a raised hand": ({ a }) => ({ kind: "raiseHand", subject: ada, attemptId: a.attemptId, raiseId: "r2" }) },
    lowerHand: { "a lowered hand": ({ a }) => ({ kind: "lowerHand", subject: ada, attemptId: a.attemptId }) },
    resolveHand: { "a resolved hand": ({ a }) => ({ kind: "resolveHand", subject: host, admissionId: a.admissionId }) },
    requestScreenShare: {
      "a request": ({ a }) => ({ kind: "requestScreenShare", subject: ada, attemptId: a.attemptId }),
    },
    decideScreenShare: {
      "a grant": ({ a }) => ({ kind: "decideScreenShare", subject: host, admissionId: a.admissionId, allow: true }),
    },
    setCaptionLanguage: {
      "a language change": ({ a }) => ({ kind: "setCaptionLanguage", subject: ada, attemptId: a.attemptId, language: "fr" }),
    },
    grantBoardEdit: {
      "a grant": () => ({ kind: "grantBoardEdit", subject: host, principal: { type: "user", id: "ada" } }),
    },
    denyBoardEdit: {
      "a denial": () => ({ kind: "denyBoardEdit", subject: host, principal: { type: "user", id: "ada" } }),
    },
    revokeBoardEdit: {
      "a revoke": () => ({ kind: "revokeBoardEdit", subject: host, principal: { type: "user", id: "ada" } }),
    },
    requestBoardEdit: {
      "an edit ask": ({ a }) => ({ kind: "requestBoardEdit", subject: ada, attemptId: a.attemptId, requested: true }),
      "withdrawing an edit ask": ({ a }) => ({ kind: "requestBoardEdit", subject: ada, attemptId: a.attemptId, requested: false }),
    },
    stopScreenShare: { "a stop": ({ a }) => ({ kind: "stopScreenShare", subject: ada, attemptId: a.attemptId }) },
    requestBoard: {
      "an ask": ({ a }) => ({ kind: "requestBoard", subject: ada, attemptId: a.attemptId, requested: true }),
      "taking it back": ({ a }) => ({ kind: "requestBoard", subject: ada, attemptId: a.attemptId, requested: false }),
    },
    declineBoardRequest: {
      "a decline": ({ a }) => ({ kind: "declineBoardRequest", subject: host, admissionId: a.admissionId }),
    },
    setTranscription: {
      "turning it off": () => ({ kind: "setTranscription", subject: host, on: false }),
      "turning it on": () => ({ kind: "setTranscription", subject: host, on: true }),
    },
    requestTranscriptionStop: {
      "an ask": ({ a }) => ({ kind: "requestTranscriptionStop", subject: ada, attemptId: a.attemptId, requested: true }),
    },
    declineTranscriptionStop: {
      "a decline": ({ a }) => ({ kind: "declineTranscriptionStop", subject: host, admissionId: a.admissionId }),
    },
    setCountdown: { "a countdown": () => ({ kind: "setCountdown", subject: host, endsAt: T0 + 60_000 }) },
    extendDuration: {
      "extending a meeting": ({ a }) => ({ kind: "extendDuration", subject: ada, attemptId: a.attemptId }),
    },
    setEgress: {
      "recording on": () => ({ kind: "setEgress", subject: host, mode: "recording", on: true, target: null }),
      "recording off, never on": () => ({ kind: "setEgress", subject: host, mode: "recording", on: false, target: null }),
    },
    setSurface: { "opening the board": () => ({ kind: "setSurface", subject: host, open: true, fallback: board }) },
    present: { "presenting a board": () => ({ kind: "present", subject: host, focus: board }) },
    end: { "the host's end": () => ({ kind: "end", subject: host, reason: "host" }) },
    authority: {
      "a role change": (s) => ({ kind: "authority", userId: "ada", spaceRole: "member", reason: "space_role_changed", readAt: s.m.now }),
    },
    revoke: { "a revocation": () => ({ kind: "revoke", userId: "ada", reason: "account_deleted" }) },
  };

  for (const [kind, named] of Object.entries(cases)) {
    for (const [name, build] of Object.entries(named)) {
      it(`${kind}: ${name}`, () => {
        const s = scenario();
        const first = s.m.apply(build(s, false)).reply;
        const after = structuredClone(s.m.state);
        const again = s.m.apply(build(s, true)).reply;
        expect(again).toEqual(first);
        expect(s.m.state).toEqual(after);
      });
    }
  }
});
