import { Errors } from "@/lib/app-errors";
import { getTerminalAdmissionError } from "@/modules/meetings/server/lifecycle/join-results";
import {
  MAX_PENDING_ADMISSIONS,
  holdsSeat,
  isOpen,
  roleOnArrival,
  seatAvailable,
  whiteboardAuthorityHash,
  type Admission,
  type Attempt,
  type MeetingState,
} from "./model";
import type { Command, Outcome } from "./protocol";
import {
  bumpRoom,
  isAdmin,
  liveAdmissionOf,
  ownsAdmission,
  touch,
  view,
} from "./state/access";
import {
  decide,
  newestAuthority,
  refuseBarred,
} from "./state/authority";
import { place } from "./state/presence";

function pendingCount(state: MeetingState): number {
  let count = 0;
  for (const admission of Object.values(state.admissions)) if (admission.status === "pending") count += 1;
  return count;
}

export function applyJoin(
  state: MeetingState,
  input: Extract<Command, { kind: "join" }>,
  now: number,
): Outcome["reply"] {
  if (!isOpen(state)) throw Errors.MEETING_ENDED();
  const { meta } = state;
  const rawSubject = input.subject;
  // Enforce the coordinator's recorded authority watermark inside the core so a
  // stale or same-millisecond tied join read can never admit or elevate a user
  // past a newer/stricter authority already applied.
  const subject: typeof rawSubject = rawSubject.kind === "user"
    ? (() => {
        const readAt = Math.min(rawSubject.spaceRoleReadAt ?? now, now);
        const newest = newestAuthority(state, rawSubject.userId, { spaceRole: rawSubject.spaceRole, readAt });
        return { ...rawSubject, spaceRole: newest.spaceRole, spaceRoleReadAt: newest.readAt };
      })()
    : rawSubject;
  if (subject.kind === "system") throw Errors.FORBIDDEN();
  if (subject.kind === "guest" && !meta.allowGuests) throw Errors.UNAUTHORIZED();
  if (subject.kind === "user" && meta.spaceKind === "shared" && subject.spaceRole === "visitor") {
    throw Errors.FORBIDDEN();
  }
  const admin = isAdmin(subject);
  // Whoever will host walks in as a host: past approval and a closed meeting.
  const hosts = (candidate: Admission) => admin || roleOnArrival(state, candidate) === "host";

  // A guest's first join, repeated, carries the secret it brought the first
  // time (the Worker derives it from the client's key for that first join):
  // it is answered with the admission that secret created, and the cookie is
  // set again.
  const repeatedGuest = subject.kind === "guest" && !input.admissionId && input.newGuestSecretHash
    ? Object.values(state.admissions).find(
        (candidate) => candidate.userId === null && candidate.guestSecretHash === input.newGuestSecretHash,
      )
    : undefined;
  // A signed-in user is one participant however many tabs or devices they
  // join from: without a named admission they continue the one they have, so
  // they neither take a second seat nor wait for approval again. A named
  // admission this meeting does not know (a tab's id from an earlier meeting on
  // the same link) is no admission at all.
  const namedAdmission: Admission | undefined = input.admissionId ? state.admissions[input.admissionId] : undefined;
  let admission = repeatedGuest
    ?? namedAdmission
    ?? (subject.kind === "user" ? liveAdmissionOf(state, subject.userId) : undefined);
  let newGuestAdmission = repeatedGuest !== undefined;
  if (admission && !repeatedGuest && !ownsAdmission(subject, admission)) throw Errors.FORBIDDEN();
  // Whatever admission a join names, or none: a bar is on the person, and
  // only the Space's owner and admins are above it.
  if (!admin) refuseBarred(state, subject, admission, input.guestNetworkKey);
  if (!admission) {
    if (subject.kind === "guest" && !input.newGuestSecretHash) throw Errors.UNAUTHORIZED();
    const created: Admission = {
      id: input.newAdmissionId,
      userId: subject.kind === "user" ? subject.userId : null,
      guestSecretHash: subject.kind === "guest" ? input.newGuestSecretHash : null,
      networkKey: subject.kind === "guest" ? input.guestNetworkKey : null,
      displayName: input.displayName,
      status: "pending",
      decidedByUserId: null,
      decidedAt: null,
      decisionReason: null,
      createdAt: now,
      updatedAt: now,
      moderator: false,
      spaceRole: subject.kind === "user" ? subject.spaceRole : "visitor",
      // When that standing was read, not when this join commits: a change read
      // in between, still to be applied, must not be taken for a stale one.
      spaceRoleAt: subject.kind === "user" ? Math.min(subject.spaceRoleReadAt ?? now, now) : now,
      screenShare: "none",
      screenShareRevision: 0,
      screenShareAsk: null,
      boardEdit: false,
      boardEditRequested: false,
      boardRequested: false,
      transcriptionStopRequested: false,
      hand: null,
      whiteboardAuthority: "",
    };
    const hosting = hosts(created);
    if (meta.joinPolicy === "closed" && !hosting) throw Errors.MEETING_CLOSED();
    const approved = hosting || meta.joinPolicy === "open";
    if (!approved && pendingCount(state) >= MAX_PENDING_ADMISSIONS) {
      throw Errors.PLAN_LIMIT_REACHED("Too many people are waiting to join. Try again in a few minutes.");
    }
    if (approved) {
      created.status = "approved";
      created.decidedByUserId = subject.kind === "user" ? subject.userId : null;
      created.decidedAt = now;
    }
    admission = created;
    // A whiteboard token minted from here on reads this authority from D1.
    admission.whiteboardAuthority = state.surface.focus
      ? whiteboardAuthorityHash(state, admission, state.surface.focus.syncRoomId)
      : "";
    state.admissions[admission.id] = admission;
    newGuestAdmission = subject.kind === "guest";
    if (!approved) {
      state.admissionsVersion += 1;
      bumpRoom(state);
    }
  }

  if (admission.status === "pending") {
    // Sync guest display-name corrections made while waiting for approval so
    // moderators and the eventual join see the updated name.
    if (admission.displayName !== input.displayName) {
      admission.displayName = input.displayName;
      touch(admission, now);
      state.admissionsVersion += 1;
      bumpRoom(state);
    }
    if (meta.joinPolicy === "open" || hosts(admission)) {
      decide(state, admission, "approved", null, null, now);
    } else {
      // Closing the door keeps new entrants out, not those already waiting:
      // a host may still admit them (`decideAdmission`), so they keep waiting.
      return { kind: "waiting", admissionId: admission.id, newGuestAdmission };
    }
  }
  const terminal = getTerminalAdmissionError(admission.status);
  if (terminal) throw terminal;

  const replaced = input.replacesAttemptId
    ? state.attempts[input.replacesAttemptId] ?? state.prunedAttempts[input.replacesAttemptId]
    : undefined;
  if (replaced?.admissionId === admission.id) {
    // Reject automatic recovery whenever this connection was superseded OR a
    // newer joined connection is already active for the same admission
    // (e.g., laptop timed out offline, phone joined, then laptop came back —
    // even after the laptop's expired attempt was pruned after 10 minutes).
    const newerActiveConnection = Object.values(state.attempts).some(
      (other) =>
        other.id !== input.replacesAttemptId
        && other.admissionId === admission.id
        && other.endedAt === null
        && other.joinedAt !== null
        && other.issuedAt >= replaced.issuedAt,
    );
    if (replaced.endReason === "superseded" || newerActiveConnection) {
      throw Errors.MEETING_OPEN_ELSEWHERE();
    }
  }

  // Placement goes with the join it came with: this join is let in, so the
  // meeting goes where it said, unless a join committed meanwhile placed or
  // moved it already. A move ends the attempts on the node it leaves, which
  // frees their seats before this one asks for its own. Apply placement before
  // checking idempotent retries so a retry carrying a failover placement moves
  // the meeting rather than handing back an attempt pinned to the dead node.
  if (input.placement && meta.nodeId === input.placement.from) place(state, input.placement.nodeId, now);

  const existing = Object.values(state.attempts).find(
    (attempt) =>
      attempt.admissionId === admission.id &&
      attempt.clientAttemptId === input.clientAttemptId &&
      attempt.nodeId === meta.nodeId &&
      attempt.endReason !== "media_node_moved",
  );
  if (existing) {
    // The same request, repeated on the current placement: hand back the attempt it already created.
    if (existing.endedAt !== null) throw Errors.MEETING_CONNECTION_CLOSED();
    return { kind: "admitted", participant: view(state, admission, existing), newGuestAdmission };
  }

  if (!holdsSeat(state, admission.id) && !seatAvailable(state, admission)) {
    throw Errors.PLAN_LIMIT_REACHED("Meeting is full");
  }
  if (!meta.nodeId) throw Errors.MEDIA_UNAVAILABLE();

  const attempt: Attempt = {
    id: input.newAttemptId,
    identity: admission.userId ? `${admission.userId}_${input.newAttemptId}` : `guest_${input.newAttemptId}`,
    admissionId: admission.id,
    clientAttemptId: input.clientAttemptId,
    nodeId: meta.nodeId,
    issuedAt: now,
    joinedAt: null,
    endedAt: null,
    endReason: null,
    endedRole: null,
    sid: null,
    sessionJoinedAt: null,
    sidKnownSince: null,
    absentSince: null,
    captionLanguage: input.captionLanguage,
    // No session yet. Its join token is minted from the reply below, which
    // states the grant as it is once this attempt holds its seat.
    appliedGrant: null,
    removed: false,
  };
  state.attempts[attempt.id] = attempt;
  state.room.emptySince = null;
  return { kind: "admitted", participant: view(state, admission, attempt), newGuestAdmission };
}

