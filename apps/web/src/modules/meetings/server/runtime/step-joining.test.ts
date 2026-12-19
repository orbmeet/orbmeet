import { describe, expect, it } from "vitest";
import {
  ABSENT_GRACE_MS,
  ADMISSION_PENDING_TTL_MS,
  EMPTY_MEETING_GRACE_MS,
  ISSUE_GRACE_MS,
  PRESENCE_CHECK_MS,
  SETTLED_ATTEMPT_RETENTION_MS,
} from "./model";
import { nextWakeAt } from "./plan";
import { newestAuthority } from "./state/authority";
import type { Subject } from "./protocol";
import { T0, host, ada, bob, Meeting, kinds } from "./step-test-support";

describe("joining", () => {
  it("admits into an open meeting and repeats the same request idempotently", () => {
    const m = new Meeting();
    const first = m.admitted(ada, { clientAttemptId: "c1" });
    const again = m.admitted(ada, { admissionId: first.admissionId, clientAttemptId: "c1" });
    expect(again.attemptId).toBe(first.attemptId);
    expect(Object.keys(m.state.attempts)).toHaveLength(1);
    expect(first.identity).toBe(`ada_${first.attemptId}`);
    expect(first.role).toBe("attendee");
  });

  it("continues a user's admission when the one a tab names is from an earlier meeting", () => {
    const m = new Meeting();
    const first = m.admitted(ada);
    const again = m.admitted(ada, { admissionId: "admission_from_an_earlier_meeting" });
    expect(again.admissionId).toBe(first.admissionId);
    expect(Object.keys(m.state.admissions)).toHaveLength(1);
  });

  it("gives every rejoin its own attempt and identity, and the newest joined one wins", () => {
    const m = new Meeting();
    const first = m.admitted(ada);
    m.joined(first.identity);
    const second = m.admitted(ada, { admissionId: first.admissionId });
    expect(second.identity).not.toBe(first.identity);

    m.joined(second.identity);
    expect(m.state.attempts[first.attemptId].endReason).toBe("superseded");
    expect(m.plan()).toContainEqual(expect.objectContaining({ kind: "livekit.remove", identity: first.identity }));
    expect(m.plan()).not.toContainEqual(expect.objectContaining({ kind: "livekit.remove", identity: second.identity }));
  });

  it("keeps the newest attempt when one listing is the first to report both", () => {
    const m = new Meeting();
    const older = m.admitted(ada);
    m.now += 5_000;
    const newer = m.admitted(ada, { admissionId: older.admissionId });
    m.listed([
      { identity: older.identity, sid: "s_old", joinedAt: m.now - 5_000, standard: true },
      { identity: newer.identity, sid: "s_new", joinedAt: m.now, standard: true },
    ]);

    expect(m.state.attempts[newer.attemptId].endedAt).toBeNull();
    expect(m.state.attempts[older.attemptId].endReason).toBe("superseded");
    const removals = m.plan().filter((effect) => effect.kind === "livekit.remove");
    expect(removals).toEqual([expect.objectContaining({ identity: older.identity })]);
  });

  it("does not let an earlier attempt that joins late end a newer one", () => {
    const m = new Meeting();
    const older = m.admitted(ada);
    const newer = m.admitted(ada, { admissionId: older.admissionId });
    m.joined(older.identity);
    expect(m.state.attempts[newer.attemptId].endedAt).toBeNull();

    m.joined(newer.identity);
    expect(m.state.attempts[older.attemptId].endReason).toBe("superseded");
    expect(m.state.attempts[newer.attemptId].endedAt).toBeNull();
  });

  it("releasing a stale attempt never touches the adopted one (review bug #2)", () => {
    const m = new Meeting();
    const a = m.admitted(ada);
    m.joined(a.identity);
    // Recovery: two requests reach the server; the client adopts the older.
    const older = m.admitted(ada, { admissionId: a.admissionId });
    const newer = m.admitted(ada, { admissionId: a.admissionId });
    m.apply({ kind: "release", subject: ada, attemptId: newer.attemptId });
    m.joined(older.identity);

    expect(m.state.attempts[older.attemptId].endedAt).toBeNull();
    expect(m.state.attempts[newer.attemptId].endReason).toBe("released");
    expect(m.state.admissions[older.admissionId].status).toBe("approved");
  });

  it("waits for approval, then admits", () => {
    const m = new Meeting({ joinPolicy: "approval_required" });
    const createdAt = m.now;
    const waiting = m.join(ada);
    expect(waiting.kind).toBe("waiting");
    const admissionId = waiting.kind === "waiting" ? waiting.admissionId : "";
    expect(waiting).toEqual(
      expect.objectContaining({
        kind: "waiting",
        admissionId,
        expiresAt: createdAt + ADMISSION_PENDING_TTL_MS,
      }),
    );
    m.now += 60_000;
    // Repeated polls keep the original server-anchored expiresAt rather than resetting it.
    expect(m.join(ada, { admissionId })).toEqual(
      expect.objectContaining({
        kind: "waiting",
        admissionId,
        expiresAt: createdAt + ADMISSION_PENDING_TTL_MS,
      }),
    );

    const hostView = m.admitted(host);
    m.joined(hostView.identity);
    m.apply({ kind: "decideAdmission", subject: host, admissionId, approve: true });
    expect(m.admitted(ada, { admissionId }).admissionId).toBe(admissionId);
  });

  it("continues a signed-in user's admission from another tab instead of queueing again", () => {
    const m = new Meeting({ joinPolicy: "approval_required", maxParticipants: 3 });
    const hostView = m.admitted(host);
    m.joined(hostView.identity);
    const waiting = m.join(ada);
    const admissionId = waiting.kind === "waiting" ? waiting.admissionId : "";
    // A second tab knows no admission id; it joins the same request.
    expect(m.join(ada)).toEqual(expect.objectContaining({ kind: "waiting", admissionId }));

    m.apply({ kind: "decideAdmission", subject: host, admissionId, approve: true });
    const first = m.admitted(ada);
    m.joined(first.identity);
    const second = m.admitted(ada);
    expect(second.admissionId).toBe(admissionId);
    m.joined(second.identity);
    // One person, one seat: the newer tab is the participant.
    expect(m.state.attempts[first.attemptId].endReason).toBe("superseded");
    expect(Object.values(m.state.admissions).filter((a) => a.userId === "ada")).toHaveLength(1);
  });

  it("does not let a tab another tab took over take the seat back when it asks why it was removed", () => {
    const m = new Meeting();
    const older = m.admitted(ada);
    m.joined(older.identity);
    const newer = m.admitted(ada);
    m.joined(newer.identity);
    expect(m.state.attempts[older.attemptId].endReason).toBe("superseded");

    expect(m.refuse({
      kind: "join", subject: ada, admissionId: older.admissionId, clientAttemptId: "recheck", displayName: "ada",
      captionLanguage: "en", replacesAttemptId: older.attemptId, newAdmissionId: "x", newAttemptId: "y", newGuestSecretHash: null, placement: null,
    }).code).toBe("MEETING_OPEN_ELSEWHERE");
    expect(m.state.attempts[newer.attemptId].endedAt).toBeNull();

    // Removed for any other reason, the same recheck is answered as before.
    m.apply({ kind: "leave", subject: ada, attemptId: newer.attemptId });
    expect(m.join(ada, { replacesAttemptId: newer.attemptId }).kind).toBe("admitted");
  });

  it("keeps refusing a tab that was taken over after its attempt is forgotten", () => {
    const m = new Meeting();
    const older = m.admitted(ada);
    m.joined(older.identity);
    const newer = m.admitted(ada);
    m.joined(newer.identity);
    m.apply({ kind: "removed", placement: m.here(), identity: older.identity });
    m.advance(SETTLED_ATTEMPT_RETENTION_MS);
    expect(m.state.attempts[older.attemptId]).toBeUndefined();

    expect(m.refuse({
      kind: "join", subject: ada, admissionId: older.admissionId, clientAttemptId: "recheck", displayName: "ada",
      captionLanguage: "en", replacesAttemptId: older.attemptId, newAdmissionId: "x", newAttemptId: "y", newGuestSecretHash: null, placement: null,
    }).code).toBe("MEETING_OPEN_ELSEWHERE");
    expect(m.state.attempts[newer.attemptId].endedAt).toBeNull();
  });

  it("recognizes pruned guest attempts via saved guestSecretHash after admission pruning", () => {
    const m = new Meeting({ allowGuests: true });
    const h = m.admitted(host);
    m.joined(h.identity);

    const guestJoined = m.admitted(
      { kind: "guest", admissionId: null, verified: false },
      { guestSecretHash: "hashed_secret" },
    );
    m.joined(guestJoined.identity);
    const verifiedGuest: Subject = {
      kind: "guest",
      admissionId: guestJoined.admissionId,
      verified: true,
    };
    m.apply({ kind: "leave", subject: verifiedGuest, attemptId: guestJoined.attemptId });
    m.apply({ kind: "removed", placement: m.here(), identity: guestJoined.identity });

    // Advance past retention so both the attempt and guest admission are pruned.
    m.advance(SETTLED_ATTEMPT_RETENTION_MS + 1_000);
    m.advance(1_000);
    expect(m.state.attempts[guestJoined.attemptId]).toBeUndefined();
    expect(m.state.admissions[guestJoined.admissionId]).toBeUndefined();
    expect(m.state.prunedAttempts[guestJoined.attemptId]?.guestSecretHash).toBe("hashed_secret");

    // Delayed leave / raiseHand from the verified guest is recognized rather than NOT_FOUND.
    expect(m.apply({ kind: "leave", subject: verifiedGuest, attemptId: guestJoined.attemptId }).reply).toEqual({
      kind: "left",
      found: false,
    });
    expect(
      m.refuse({ kind: "raiseHand", subject: verifiedGuest, attemptId: guestJoined.attemptId, raiseId: "r1" }).code,
    ).toBe("MEETING_CONNECTION_CLOSED");

    // An unverified caller naming that pruned guest attempt receives FORBIDDEN.
    expect(
      m.refuse({
        kind: "leave",
        subject: { kind: "guest", admissionId: guestJoined.admissionId, verified: false },
        attemptId: guestJoined.attemptId,
      }).code,
    ).toBe("FORBIDDEN");
  });

  it("moves the meeting only for a join it lets in", () => {
    const m = new Meeting({ allowGuests: false, spaceKind: "shared" });
    const h = m.admitted(host);
    m.joined(h.identity);
    const placement = { nodeId: "node-b", from: "node-a" };

    // Refused: the guest's report of an unreachable node moves no one.
    m.refuse({
      kind: "join", subject: { kind: "guest", admissionId: null, verified: false }, admissionId: null,
      clientAttemptId: "guest", displayName: "Guest", captionLanguage: "en-US", replacesAttemptId: null,
      newAdmissionId: "admission_guest", newAttemptId: "connection_guest", newGuestSecretHash: "hash",
      placement,
    });
    expect(m.state.meta.nodeId).toBe("node-a");
    expect(m.state.attempts[h.attemptId].endedAt).toBeNull();

    // Left waiting: no seat yet, so no move either.
    const lobby = new Meeting({ joinPolicy: "approval_required" });
    expect(lobby.join(ada, { placement }).kind).toBe("waiting");
    expect(lobby.state.meta.nodeId).toBe("node-a");

    // Let in: the meeting goes where placement said.
    const back = m.admitted(host, { admissionId: h.admissionId, placement });
    expect(m.state.meta.nodeId).toBe("node-b");
    expect(back.nodeId).toBe("node-b");
  });

  it("moves the meeting and issues a new attempt when a retry carries a failover placement", () => {
    const m = new Meeting();
    const first = m.admitted(ada, { clientAttemptId: "c-failover" });
    expect(first.nodeId).toBe("node-a");

    // Same clientAttemptId retried with failover placement moves to node-b and issues a new attempt.
    const moved = m.admitted(ada, {
      admissionId: first.admissionId,
      clientAttemptId: "c-failover",
      placement: { nodeId: "node-b", from: "node-a" },
    });
    expect(m.state.meta.nodeId).toBe("node-b");
    expect(moved.nodeId).toBe("node-b");
    expect(moved.attemptId).not.toBe(first.attemptId);
    expect(m.state.attempts[first.attemptId].endReason).toBe("media_node_moved");

    // A duplicate delivery of the same failover request is idempotent on node-b.
    const dup = m.admitted(ada, {
      admissionId: first.admissionId,
      clientAttemptId: "c-failover",
      placement: { nodeId: "node-b", from: "node-a" },
    });
    expect(dup.attemptId).toBe(moved.attemptId);
  });

  it("clamps a future LiveKit webhook timestamp to coordinator time so presence reconciliation does not stall", () => {
    const m = new Meeting();
    const a = m.admitted(ada);
    // Remote LiveKit node clock is 10 minutes ahead of coordinator clock.
    m.apply({
      kind: "participantJoined",
      identity: a.identity,
      sid: "s1",
      joinedAt: m.now + 10 * 60_000,
      at: m.now + 10 * 60_000,
    });
    expect(m.state.attempts[a.attemptId].joinedAt).toBe(m.now);

    // Presence listing right after departure immediately starts absence grace instead of being skipped.
    m.advance(1_000);
    m.listed([]);
    expect(m.state.attempts[a.attemptId].absentSince).toBe(m.now);
    m.advance(ABSENT_GRACE_MS);
    m.listed([]);
    expect(m.state.attempts[a.attemptId].endReason).toBe("participant_left");
  });

  it("keeps a closed door closed except to a manager", () => {
    const m = new Meeting({ joinPolicy: "closed" });
    expect(m.refuse({
      kind: "join", subject: ada, admissionId: null, clientAttemptId: "c", displayName: "Ada",
      captionLanguage: "en", replacesAttemptId: null, newAdmissionId: "x", newAttemptId: "y", newGuestSecretHash: null, placement: null,
    }).code).toBe("MEETING_CLOSED");
    expect(m.admitted(host).role).toBe("host");
  });

  it("keeps someone already waiting in the lobby when the door closes, for a host to let in", () => {
    const m = new Meeting({ joinPolicy: "approval_required" });
    m.admitted(host);
    const waiting = m.join(ada);
    if (waiting.kind !== "waiting") throw new Error(waiting.kind);
    m.apply({ kind: "setJoinPolicy", subject: host, joinPolicy: "closed" });

    // The lobby's next poll is still a wait, not a refusal that ends it.
    expect(m.join(ada, { admissionId: waiting.admissionId }).kind).toBe("waiting");
    m.apply({ kind: "decideAdmission", subject: host, admissionId: waiting.admissionId, approve: true });
    expect(m.join(ada, { admissionId: waiting.admissionId }).kind).toBe("admitted");
  });

  it("refuses someone else's admission", () => {
    const m = new Meeting();
    const a = m.admitted(ada);
    expect(m.refuse({
      kind: "join", subject: bob, admissionId: a.admissionId, clientAttemptId: "c", displayName: "Bob",
      captionLanguage: "en", replacesAttemptId: null, newAdmissionId: "x", newAttemptId: "y", newGuestSecretHash: null, placement: null,
    }).code).toBe("FORBIDDEN");
  });

  it("holds one seat free for a manager until one is present", () => {
    const m = new Meeting({ maxParticipants: 2 });
    m.admitted(ada);
    expect(m.refuse({
      kind: "join", subject: bob, admissionId: null, clientAttemptId: "c", displayName: "Bob",
      captionLanguage: "en", replacesAttemptId: null, newAdmissionId: "x", newAttemptId: "y", newGuestSecretHash: null, placement: null,
    }).code).toBe("MEETING_FULL");
    expect(m.admitted(host).role).toBe("host");
  });

  it("keeps no admission for a join turned away from a full meeting", () => {
    const m = new Meeting({ maxParticipants: 1 });
    m.joined(m.admitted(host).identity);
    const guest: Subject = { kind: "guest", admissionId: null, verified: false };
    for (const attempt of ["g1", "g2", "g3"]) {
      expect(m.refuse({
        kind: "join", subject: guest, admissionId: null, clientAttemptId: attempt, displayName: "Guest",
        captionLanguage: "en", replacesAttemptId: null, newAdmissionId: `adm-${attempt}`, newAttemptId: `att-${attempt}`, newGuestSecretHash: "hash", placement: null,
      }).code).toBe("MEETING_FULL");
    }
    expect(Object.keys(m.state.admissions)).toHaveLength(1);
  });

  it("answers a guest's repeated first join with the admission it already made", () => {
    const m = new Meeting({ maxParticipants: 2 });
    m.joined(m.admitted(host).identity);
    const guest: Subject = { kind: "guest", admissionId: null, verified: false };
    // The first answer was lost; the retry brings the same secret.
    const first = m.admitted(guest, { guestSecretHash: "first-join" });
    const retry = m.admitted(guest, { guestSecretHash: "first-join" });
    expect(retry.admissionId).toBe(first.admissionId);
    expect(Object.keys(m.state.admissions)).toHaveLength(2);
  });

  it("keeps one waiting admission however often a guest's first join is retried", () => {
    const m = new Meeting({ joinPolicy: "approval_required" });
    const guest: Subject = { kind: "guest", admissionId: null, verified: false };
    const answers = [1, 2, 3].map(() => m.join(guest, { guestSecretHash: "first-join" }));
    expect(new Set(answers.map((answer) => answer.kind === "waiting" && answer.admissionId)).size).toBe(1);
    expect(Object.values(m.state.admissions).filter((admission) => admission.status === "pending")).toHaveLength(1);
  });

  it("does not seat a token that arrives after a look found it missing", () => {
    const m = new Meeting();
    const a = m.admitted(ada);
    m.advance(ISSUE_GRACE_MS);
    m.listed([]);
    expect(m.state.attempts[a.attemptId].endReason).toBe("unused");
    m.joined(a.identity);
    expect(m.plan()).toContainEqual(expect.objectContaining({ kind: "livekit.remove", identity: a.identity }));
  });
});

describe("a token whose join was never reported", () => {
  it("keeps its seat however long the grace has passed, until a look shows it is not there", () => {
    const m = new Meeting();
    const a = m.admitted(ada);
    m.advance(ISSUE_GRACE_MS * 10);
    expect(m.state.attempts[a.attemptId].endedAt).toBeNull();
  });

  it("asks for a look at the grace's end, between the regular ones, and wakes for it", () => {
    const m = new Meeting();
    const h = m.admitted(host);
    m.joined(h.identity);
    const seenHost = { identity: h.identity, sid: `sid-${h.identity}`, joinedAt: m.now, standard: true };
    m.listed([seenHost]);
    m.now += PRESENCE_CHECK_MS / 2;
    const a = m.admitted(ada);
    const graceEnd = m.state.attempts[a.attemptId].issuedAt + ISSUE_GRACE_MS;
    // The regular look comes first and is too early to end it.
    m.now = T0 + PRESENCE_CHECK_MS;
    m.listed([seenHost]);
    expect(m.state.attempts[a.attemptId].endedAt).toBeNull();
    expect(graceEnd).toBeLessThan(T0 + 2 * PRESENCE_CHECK_MS);
    expect(nextWakeAt(m.state, m.now)).toBe(graceEnd);
    m.now = graceEnd - 1;
    expect(kinds(m.plan())).not.toContain("livekit.listParticipants");
    m.now = graceEnd;
    expect(m.plan()).toContainEqual(
      expect.objectContaining({ kind: "livekit.listParticipants", requestedAt: graceEnd }),
    );
    m.listed([seenHost]);
    expect(m.state.attempts[a.attemptId].endReason).toBe("unused");
  });

  it("is not ended by a look requested before its grace ended, whenever that look lands", () => {
    const m = new Meeting();
    const a = m.admitted(ada);
    const requestedAt = m.now;
    m.advance(ISSUE_GRACE_MS + 5_000);
    m.listed([], requestedAt);
    expect(m.state.attempts[a.attemptId].endedAt).toBeNull();
    // ...and that look does not count as the one the grace asks for.
    expect(kinds(m.plan())).toContain("livekit.listParticipants");
  });

  it("joins the participant a look finds, so a lost webhook never discards a meeting people are in", () => {
    const m = new Meeting();
    const a = m.admitted(host);
    m.listed([]);
    m.advance(ISSUE_GRACE_MS);
    m.listed([{ identity: a.identity, sid: "PA_1", joinedAt: m.now - 50_000, standard: true }]);
    expect(m.state.attempts[a.attemptId]).toMatchObject({ endedAt: null, sid: "PA_1" });
    expect(m.state.meta.phase).toBe("live");
    m.advance(EMPTY_MEETING_GRACE_MS * 2);
    expect(m.state.meta.phase).toBe("live");
    expect(kinds(m.plan())).not.toContain("meeting.discard");
  });
});

describe("presence", () => {
  it("treats a departure as absence until a presence check confirms it", () => {
    const m = new Meeting();
    const a = m.admitted(ada);
    m.joined(a.identity);
    m.apply({ kind: "participantLeft", identity: a.identity, sid: null, at: m.now });
    expect(m.state.attempts[a.attemptId].endedAt).toBeNull();

    // A full client reconnect reports the same identity back.
    m.apply({ kind: "participantsListed", placement: m.here(), requestedAt: m.now, participants: [{ identity: a.identity, sid: "s2", joinedAt: null, standard: true }], roomExists: true });
    expect(m.state.attempts[a.attemptId].absentSince).toBeNull();

    m.apply({ kind: "participantLeft", identity: a.identity, sid: null, at: m.now });
    m.apply({ kind: "participantsListed", placement: m.here(), requestedAt: m.now, participants: [], roomExists: true });
    m.now += ABSENT_GRACE_MS;
    m.apply({ kind: "participantsListed", placement: m.here(), requestedAt: m.now, participants: [], roomExists: true });
    expect(m.state.attempts[a.attemptId].endReason).toBe("participant_left");
  });

  it("does not let a listing asked for before a departure undo it", () => {
    const m = new Meeting();
    const a = m.admitted(ada);
    m.joined(a.identity);
    const listingAskedAt = m.now;
    m.now += 1_000;
    m.apply({ kind: "participantLeft", identity: a.identity, sid: `sid-${a.identity}`, at: m.now });
    const absentSince = m.state.attempts[a.attemptId].absentSince;
    expect(absentSince).not.toBeNull();

    // The listing lands after the departure, still showing the same session.
    m.now += 1_000;
    m.listed([{ identity: a.identity, sid: `sid-${a.identity}`, joinedAt: null, standard: true }], listingAskedAt);
    expect(m.state.attempts[a.attemptId].absentSince).toBe(absentSince);
    // A look requested after the departure is still owed.
    expect(m.state.room.lastPresenceCheckAt).toBeNull();

    // One asked for after the departure decides.
    m.listed([{ identity: a.identity, sid: `sid-${a.identity}`, joinedAt: null, standard: true }]);
    expect(m.state.attempts[a.attemptId].absentSince).toBeNull();
    expect(m.state.room.lastPresenceCheckAt).toBe(m.now);
  });

  it("removes standard participants it does not know, and leaves agents alone", () => {
    const m = new Meeting();
    const a = m.admitted(ada);
    m.joined(a.identity);
    m.apply({
      kind: "participantsListed",
      placement: m.here(),
      requestedAt: m.now,
      participants: [
        { identity: a.identity, sid: "s", joinedAt: null, standard: true },
        { identity: "intruder", sid: "i", joinedAt: null, standard: true },
        { identity: "agent-1", sid: "g", joinedAt: null, standard: false },
      ],
      roomExists: true,
    });
    const removals = () => m.plan().filter((effect) => effect.kind === "livekit.remove");
    expect(removals()).toEqual([expect.objectContaining({ identity: "intruder" })]);

    // A removal that failed is kept, and retried after its backoff.
    m.apply({ kind: "effectFailed", key: "remove:intruder", error: "livekit down" });
    expect(removals()).toEqual([]);
    m.advance(60_000);
    expect(removals()).toEqual([expect.objectContaining({ identity: "intruder" })]);
    m.apply({ kind: "effectSucceeded", key: "remove:intruder", result: { kind: "removed", placement: m.here(), identity: "intruder" } });
    expect(removals()).toEqual([]);
  });

  it("evaluates absence grace against requestedAt rather than now so a slow listing cannot prematurely end an attempt (n#2.1)", () => {
    const m = new Meeting();
    const a = m.admitted(ada);
    m.joined(a.identity);
    m.apply({ kind: "participantLeft", identity: a.identity, sid: `sid-${a.identity}`, at: m.now });
    const absentSince = m.state.attempts[a.attemptId].absentSince!;

    // Listing requested at t=18s (only 18s after departure) resolves late at t=31s.
    const slowRequestedAt = absentSince + 18_000;
    m.now = absentSince + ABSENT_GRACE_MS + 1_000;
    m.listed([], slowRequestedAt);
    expect(m.state.attempts[a.attemptId].endedAt).toBeNull();

    // A listing requested once ABSENT_GRACE_MS has actually elapsed ends the attempt.
    m.listed([], absentSince + ABSENT_GRACE_MS);
    expect(m.state.attempts[a.attemptId].endReason).toBe("participant_left");
  });

  it("skips absence updates for a stale listing requested before the attempt joined or reconnected (n#2.1)", () => {
    const m = new Meeting();
    const a = m.admitted(ada);
    const beforeJoinAt = m.now;
    m.now += 22_000;
    m.apply({ kind: "participantJoined", identity: a.identity, sid: "PA_1", joinedAt: m.now, at: m.now });

    // Slow listing requested before the initial join resolves later showing empty room.
    m.now += 10_000;
    m.listed([], beforeJoinAt);
    expect(m.state.attempts[a.attemptId].absentSince).toBeNull();
    expect(m.state.attempts[a.attemptId].endedAt).toBeNull();

    // Now participant leaves at t=32s, listing requested at t=50s, participant reconnects at t=54s.
    m.apply({ kind: "participantLeft", identity: a.identity, sid: "PA_1", at: m.now });
    const listingDuringGapAt = m.now + 18_000;
    m.now += 22_000;
    m.apply({ kind: "participantJoined", identity: a.identity, sid: "PA_2", joinedAt: m.now, at: m.now });
    expect(m.state.attempts[a.attemptId].absentSince).toBeNull();

    // Slow listing from t=50s arrives at t=63s (31s after departure): must not mark absent or end PA_2.
    m.now += 9_000;
    m.listed([], listingDuringGapAt);
    expect(m.state.attempts[a.attemptId].absentSince).toBeNull();
    expect(m.state.attempts[a.attemptId].endedAt).toBeNull();
  });

  it("does not set absentSince on participantLeft when the attempt never joined (n#4.5)", () => {
    const m = new Meeting();
    const a = m.admitted(ada);
    expect(m.state.attempts[a.attemptId].joinedAt).toBeNull();

    m.apply({ kind: "participantLeft", identity: a.identity, sid: null, at: m.now });
    expect(m.state.attempts[a.attemptId].absentSince).toBeNull();

    // One presence check runs immediately, then it falls back to normal cadence (not 2s polling storm).
    m.listed([]);
    m.now += 5_000;
    expect(kinds(m.plan())).not.toContain("livekit.listParticipants");
  });
});

describe("LiveKit sessions", () => {
  it("does not take an earlier session, reported late, for the current one", () => {
    const m = new Meeting();
    const a = m.admitted(ada);
    m.apply({ kind: "participantJoined", identity: a.identity, sid: "PA_old", joinedAt: m.now, at: m.now });
    m.now += 10_000;
    m.apply({ kind: "participantJoined", identity: a.identity, sid: "PA_new", joinedAt: m.now, at: m.now });
    // A listing taken before the reconnect lands after it.
    m.listed([{ identity: a.identity, sid: "PA_old", joinedAt: m.now - 10_000, standard: true }], m.now - 5_000);
    expect(m.state.attempts[a.attemptId].sid).toBe("PA_new");
    // So the current session's departure is still heard.
    m.apply({ kind: "participantLeft", identity: a.identity, sid: "PA_new", at: m.now });
    expect(m.state.attempts[a.attemptId].absentSince).not.toBeNull();
  });

  it("does not take a late report of an earlier session for the current one when it omits the join time", () => {
    const m = new Meeting();
    const a = m.admitted(ada);
    m.apply({ kind: "participantJoined", identity: a.identity, sid: "PA_old", joinedAt: m.now, at: m.now });
    m.now += 10_000;
    m.apply({ kind: "participantJoined", identity: a.identity, sid: "PA_new", joinedAt: m.now, at: m.now });
    const grant = m.state.attempts[a.attemptId].appliedGrant;
    // Taken before the reconnect, and LiveKit did not say when PA_old joined.
    m.listed([{ identity: a.identity, sid: "PA_old", joinedAt: null, standard: true }], m.now - 5_000);
    expect(m.state.attempts[a.attemptId]).toMatchObject({ sid: "PA_new", appliedGrant: grant });
    m.apply({ kind: "grantApplied", placement: m.here(), attemptId: a.attemptId, sid: "PA_new", hash: "applied" });
    expect(m.state.attempts[a.attemptId].appliedGrant).toBe("applied");
  });

  it("orders sessions by when their listings were asked for when LiveKit never says when they joined", () => {
    const m = new Meeting();
    const a = m.admitted(ada);
    const t0 = m.now;
    m.listed([{ identity: a.identity, sid: "PA_1", joinedAt: null, standard: true }], t0);
    m.now += 10_000;
    m.listed([{ identity: a.identity, sid: "PA_2", joinedAt: null, standard: true }], m.now);
    m.listed([{ identity: a.identity, sid: "PA_1", joinedAt: null, standard: true }], t0 + 5_000);
    expect(m.state.attempts[a.attemptId].sid).toBe("PA_2");

    // A session the room has since moved on to is taken from the next report.
    m.now += 10_000;
    m.listed([{ identity: a.identity, sid: "PA_3", joinedAt: null, standard: true }], m.now);
    expect(m.state.attempts[a.attemptId].sid).toBe("PA_3");
  });
});

describe("a meeting nobody joined", () => {
  it("is discarded, not finalized, when it reaches its duration limit", () => {
    const m = new Meeting({ joinPolicy: "approval_required", maxDurationMs: 30 * 60_000 });
    // Someone keeps asking and nobody admits them, so it never empties.
    for (let i = 0; m.state.meta.phase !== "ended"; i += 1) {
      m.join({ kind: "user", userId: `asker-${i}`, spaceRole: "visitor" });
      m.advance(ADMISSION_PENDING_TTL_MS);
    }
    expect(m.state.meta).toMatchObject({ phase: "ended", endReason: "discarded", firstJoinedAt: null });
    expect(kinds(m.plan())).toContain("meeting.discard");
    expect(kinds(m.plan())).not.toContain("meeting.finalize");
  });

  it("is discarded however it is ended", () => {
    const m = new Meeting();
    m.admitted(host);
    m.apply({ kind: "end", subject: host, reason: "host" });
    expect(m.state.meta.endReason).toBe("discarded");
  });
});

describe("Space authority read while a join is on its way", () => {
  const eve = (m: Meeting) => Object.values(m.state.admissions).find((admission) => admission.userId === "eve")!;

  it("applies a demotion read after the join's read, even when it commits after the join", () => {
    const m = new Meeting({ spaceKind: "shared", startedByUserId: "starter" });
    m.now = T0 + 500;
    m.apply({ kind: "authority", userId: "eve", spaceRole: "admin", reason: "joining", readAt: T0 });
    m.admitted({ kind: "user", userId: "eve", spaceRole: "admin", spaceRoleReadAt: T0 });
    expect(eve(m).spaceRoleAt).toBe(T0);

    m.now = T0 + 600;
    m.apply({ kind: "authority", userId: "eve", spaceRole: "member", reason: "space_role_changed", readAt: T0 + 200 });
    expect(eve(m).spaceRole).toBe("member");
  });

  it("remembers a removal applied before the user had an admission", () => {
    const m = new Meeting({ spaceKind: "shared", startedByUserId: "starter" });
    m.now = T0 + 300;
    m.apply({ kind: "authority", userId: "eve", spaceRole: "visitor", reason: "space_membership_removed", readAt: T0 + 200 });
    // The join read "member" at T0, before the removal; the newer read wins.
    expect(newestAuthority(m.state, "eve", { spaceRole: "member", readAt: T0 })).toEqual({
      spaceRole: "visitor",
      readAt: T0 + 200,
    });
    // A read newer than the removal (re-added since) wins in turn.
    expect(newestAuthority(m.state, "eve", { spaceRole: "member", readAt: T0 + 400 }).spaceRole).toBe("member");
  });

  it("fences pre-eviction D1 authority reads after revokeUser (N1-17)", () => {
    const m = new Meeting({ spaceKind: "shared", startedByUserId: "starter" });
    m.now = T0 + 100;
    const joined = m.admitted({ kind: "user", userId: "eve", spaceRole: "member", spaceRoleReadAt: T0 + 100 });
    expect(m.state.admissions[joined.admissionId].status).toBe("approved");

    // A concurrent D1 read started at T0 + 200 before eviction.
    const preEvictionReadAt = T0 + 200;
    // Eviction commits at T0 + 300 via revoke.
    m.now = T0 + 300;
    m.apply({ kind: "revoke", userId: "eve", reason: "space_membership_removed" });
    expect(m.state.admissions[joined.admissionId].status).toBe("revoked");
    expect(m.state.authorityReads.eve).toEqual({ spaceRole: "visitor", readAt: T0 + 300 });

    // The stale pre-eviction read lands afterwards and must be fenced.
    m.now = T0 + 350;
    m.apply({ kind: "authority", userId: "eve", spaceRole: "member", reason: "joining", readAt: preEvictionReadAt });
    expect(m.state.authorityReads.eve).toEqual({ spaceRole: "visitor", readAt: T0 + 300 });
    expect(newestAuthority(m.state, "eve", { spaceRole: "member", readAt: preEvictionReadAt })).toEqual({
      spaceRole: "visitor",
      readAt: T0 + 300,
    });
  });
});
