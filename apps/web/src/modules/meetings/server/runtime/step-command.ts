import { Errors } from "@/lib/app-errors";
import {
  DURATION_EXTENSION_WINDOW_MS,
  ISSUE_GRACE_MS,
  MEETING_DURATION_EXTENSION_MS,
  isOpen,
  meetingEndsAt,
  roleOf,
  surfaceViewFor,
  type MeetingState,
} from "./model";
import type { Command, Outcome } from "./protocol";
import {
  bumpRoom,
  egressView,
  liveAdmissionOf,
  ownApprovedAdmission,
  ownAttempt,
  ownPrunedAttempt,
  ownsAdmission,
  requireHost,
  requireModerator,
  setScreenShare,
  touch,
} from "./state/access";
import {
  applyAuthority,
  bar,
  decide,
  endAttempt,
  keptOutBy,
  revokeUser,
  strongestRole,
} from "./state/authority";
import { setEgress } from "./state/egress";
import { endMeeting } from "./state/presence";
import { answerAsks, present, setSurface } from "./state/surface";
import { applyJoin } from "./step-join";

/**
 * Whether an admission was approved recently (within `ISSUE_GRACE_MS`) and has
 * not yet created an attempt — e.g. a lobby attendee waiting for their next
 * poll to pick up a token. Protects live approvals from premature reclaim while
 * still letting abandoned approvals expire after `ISSUE_GRACE_MS`.
 */
function hasFreshApprovedAdmission(state: MeetingState, now: number): boolean {
  const withAttempt = new Set<string>();
  for (const attempt of Object.values(state.attempts)) withAttempt.add(attempt.admissionId);
  for (const pruned of Object.values(state.prunedAttempts)) withAttempt.add(pruned.admissionId);
  return Object.values(state.admissions).some(
    (admission) =>
      admission.status === "approved" &&
      !withAttempt.has(admission.id) &&
      now - (admission.decidedAt ?? admission.updatedAt) < ISSUE_GRACE_MS,
  );
}

export function applyCommand(
  state: MeetingState,
  input: Command,
  now: number,
  outcome: Outcome,
): Outcome["reply"] {
  switch (input.kind) {
    case "join":
      return applyJoin(state, input, now);
    case "release": {
      // Forgotten means long over: nothing left to release.
      if (ownPrunedAttempt(state, input.subject, input.attemptId)) return { kind: "ok" };
      const attempt = ownAttempt(state, input.subject, input.attemptId);
      if (attempt.endedAt === null && attempt.joinedAt === null) {
        endAttempt(state, attempt, "released", now);
      }
      return { kind: "ok" };
    }
    case "leave": {
      if (ownPrunedAttempt(state, input.subject, input.attemptId)) return { kind: "left", found: false };
      const attempt = ownAttempt(state, input.subject, input.attemptId);
      endAttempt(state, attempt, "voluntary", now);
      // Found: this leave, or the same one repeated, ended it. An attempt
      // ended otherwise (taken over by another tab) was not this leave's.
      return { kind: "left", found: attempt.endReason === "voluntary" };
    }
    case "authorize": {
      if (input.as === "host") requireHost(state, input.subject);
      else requireModerator(state, input.subject);
      return { kind: "ok" };
    }
    case "listPending": {
      requireModerator(state, input.subject);
      return {
        kind: "pending",
        joinPolicy: state.meta.joinPolicy,
        pending: Object.values(state.admissions)
          .filter((admission) => admission.status === "pending")
          .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
          .map((admission) => ({
            id: admission.id,
            displayName: admission.displayName,
            userId: admission.userId,
            createdAt: admission.createdAt,
          })),
      };
    }
    case "decideAdmission": {
      const actor = requireModerator(state, input.subject);
      const target = state.admissions[input.admissionId];
      // Decided this way already, by this request or another moderator.
      if (target?.status === (input.approve ? "approved" : "denied")) return { kind: "ok" };
      if (!target || target.status !== "pending") {
        throw Errors.CONFLICT("Participant is no longer awaiting approval");
      }
      // `closed` means no new entrants. Only a host, who set the policy,
      // may deliberately admit through it; anyone may clear the queue.
      if (input.approve && state.meta.joinPolicy === "closed" && !actor.host) {
        throw Errors.MEETING_CLOSED();
      }
      decide(state, target, input.approve ? "approved" : "denied", actor.userId, null, now);
      return { kind: "ok" };
    }
    case "setJoinPolicy": {
      const actor = requireHost(state, input.subject);
      if (state.meta.joinPolicy === input.joinPolicy) return { kind: "joinPolicy", joinPolicy: input.joinPolicy };
      state.meta.joinPolicy = input.joinPolicy;
      bumpRoom(state);
      if (input.joinPolicy === "open") {
        for (const admission of Object.values(state.admissions)) {
          if (admission.status === "pending") decide(state, admission, "approved", actor.userId, null, now);
        }
      }
      return { kind: "joinPolicy", joinPolicy: input.joinPolicy };
    }
    case "renameMeeting": {
      requireHost(state, input.subject, { fromOutside: true });
      const { meta } = state;
      // The same rename again is answered, not refused.
      if (meta.title !== input.title) {
        if (meta.title !== input.expectedTitle) {
          throw Errors.CONFLICT("This Meeting title changed elsewhere. Review it and try again.");
        }
        meta.title = input.title;
      }
      return { kind: "title", title: meta.title };
    }
    case "setModerator": {
      requireHost(state, input.subject);
      const attempt = Object.values(state.attempts).find(
        (candidate) => candidate.identity === input.identity && candidate.endedAt === null,
      );
      const target = attempt ? state.admissions[attempt.admissionId] : undefined;
      if (!target || target.status !== "approved") throw Errors.NOT_FOUND("Participant");
      if (roleOf(state, target) === "host") {
        throw Errors.VALIDATION("A host is already above a moderator.");
      }
      if (target.moderator !== input.moderator) {
        target.moderator = input.moderator;
        touch(target, now);
      }
      return { kind: "role", role: roleOf(state, target) };
    }
    case "removeParticipant": {
      const actor = requireModerator(state, input.subject);
      const target = state.admissions[input.admissionId];
      if (!target || (target.status !== "approved" && target.status !== "revoked")) {
        throw Errors.NOT_FOUND("Participant");
      }
      if (ownsAdmission(input.subject, target)) throw Errors.VALIDATION("Leave the meeting to remove yourself.");
      // Keeping someone out reaches everything a bar covers, so the rule
      // reads the strongest role among those, not the one admission named:
      // an admission already revoked must not bar a user seated as moderator.
      const role = strongestRole(state, keptOutBy(state, target));
      if (role === "host") throw Errors.FORBIDDEN("A meeting host can't be removed.");
      if (role === "moderator" && !actor.host) throw Errors.FORBIDDEN("Only a host can remove a moderator.");
      if (target.status === "approved") {
        decide(state, target, "revoked", actor.userId, "removed_by_moderator", now);
      }
      // Out already, by this request, another moderator or their Space: what
      // was asked is that they stay out.
      return { kind: "removed", keptOut: bar(state, target, actor.userId, now) };
    }
    case "raiseHand": {
      const admission = ownApprovedAdmission(state, input.subject, input.attemptId);
      if (roleOf(state, admission) !== "attendee") throw Errors.VALIDATION("Moderators do not raise hands.");
      if (!admission.hand) {
        admission.hand = { raiseId: input.raiseId, raisedAt: now };
        touch(admission, now);
      }
      return { kind: "ok" };
    }
    case "lowerHand": {
      const admission = ownApprovedAdmission(state, input.subject, input.attemptId);
      if (admission.hand) {
        admission.hand = null;
        touch(admission, now);
      }
      return { kind: "ok" };
    }
    case "resolveHand": {
      requireModerator(state, input.subject);
      const target = state.admissions[input.admissionId];
      if (target?.hand && (input.raiseId === undefined || target.hand.raiseId === input.raiseId)) {
        target.hand = null;
        touch(target, now);
      }
      return { kind: "ok" };
    }
    case "requestScreenShare": {
      const admission = ownApprovedAdmission(state, input.subject, input.attemptId);
      if (roleOf(state, admission) === "attendee" && (admission.screenShare === "none" || admission.screenShare === "declined")) {
        setScreenShare(admission, "requested", now, { attemptId: input.attemptId, at: now });
      }
      return { kind: "ok" };
    }
    case "decideScreenShare": {
      requireModerator(state, input.subject);
      const target = state.admissions[input.admissionId];
      if (!target || target.status !== "approved") throw Errors.NOT_FOUND("Participant");
      if (roleOf(state, target) !== "attendee") {
        throw Errors.VALIDATION("Hosts and moderators can always share their screen.");
      }
      // A decision stamped with a revision only applies to that exact state;
      // a delayed click from an earlier request (e.g. before withdraw + re-ask)
      // is stale and ignored.
      if (input.revision !== undefined && target.screenShareRevision !== input.revision) {
        return { kind: "ok" };
      }
      // A decision answers a request that is still open. One that lands after
      // the attendee withdrew changes nothing; refusing a grant takes it back.
      if (target.screenShare === "requested") {
        setScreenShare(target, input.allow ? "granted" : "declined", now);
      } else if (target.screenShare === "granted" && !input.allow) {
        setScreenShare(target, "none", now);
      }
      return { kind: "ok" };
    }
    case "setCaptionLanguage": {
      if (!isOpen(state)) throw Errors.MEETING_ENDED();
      const attempt = ownAttempt(state, input.subject, input.attemptId);
      const admission = state.admissions[attempt.admissionId];
      if (attempt.endedAt !== null || !admission || admission.status !== "approved") {
        throw Errors.MEETING_CONNECTION_CLOSED();
      }
      if (attempt.captionLanguage !== input.language) {
        attempt.captionLanguage = input.language;
      }
      return { kind: "ok" };
    }
    case "grantBoardEdit": {
      requireModerator(state, input.subject);
      const target = input.principal.type === "user"
        ? liveAdmissionOf(state, input.principal.id)
        : state.admissions[input.principal.id];
      if (!target || target.status !== "approved" || (input.principal.type === "guest_admission" && target.userId !== null)) {
        throw Errors.VALIDATION("The grant target is not an admitted participant of this Meeting");
      }
      // Hosts and moderators edit already; there is nothing to grant them.
      const targetRole = roleOf(state, target);
      let changed = false;
      if (targetRole === "attendee" && !target.boardEdit) {
        target.boardEdit = true;
        changed = true;
      }
      if (target.boardEditRequested) {
        target.boardEditRequested = false;
        changed = true;
      }
      if (changed) touch(target, now);
      return { kind: "ok" };
    }
    case "denyBoardEdit": {
      requireModerator(state, input.subject);
      const target = input.principal.type === "user"
        ? liveAdmissionOf(state, input.principal.id)
        : state.admissions[input.principal.id];
      if (target?.boardEditRequested) {
        target.boardEditRequested = false;
        touch(target, now);
      }
      return { kind: "ok" };
    }
    case "revokeBoardEdit": {
      requireModerator(state, input.subject);
      const target = input.principal.type === "user"
        ? liveAdmissionOf(state, input.principal.id)
        : state.admissions[input.principal.id];
      if (!target || target.status !== "approved" || (input.principal.type === "guest_admission" && target.userId !== null)) {
        throw Errors.VALIDATION("The revoke target is not an admitted participant of this Meeting");
      }
      if (target.boardEdit || target.boardEditRequested) {
        target.boardEdit = false;
        target.boardEditRequested = false;
        touch(target, now);
      }
      return { kind: "ok" };
    }
    case "requestBoardEdit": {
      const admission = ownApprovedAdmission(state, input.subject, input.attemptId);
      const requested = input.requested && roleOf(state, admission) === "attendee" && !admission.boardEdit;
      if (admission.boardEditRequested !== requested) {
        admission.boardEditRequested = requested;
        touch(admission, now);
      }
      return { kind: "ok" };
    }
    case "requestBoard": {
      const admission = ownApprovedAdmission(state, input.subject, input.attemptId);
      // A moderator opens it; an open board has nothing to ask for.
      const requested = input.requested && roleOf(state, admission) === "attendee" && !state.surface.open;
      if (admission.boardRequested !== requested) {
        admission.boardRequested = requested;
        touch(admission, now);
      }
      return { kind: "ok" };
    }
    case "declineBoardRequest": {
      requireModerator(state, input.subject);
      const target = state.admissions[input.admissionId];
      if (target?.boardRequested) {
        target.boardRequested = false;
        touch(target, now);
      }
      return { kind: "ok" };
    }
    case "setTranscription": {
      requireModerator(state, input.subject);
      if (state.meta.transcription !== input.on) {
        state.meta.transcription = input.on;
        if (!input.on) answerAsks(state, "transcriptionStopRequested", now);
        bumpRoom(state);
      }
      return { kind: "transcription", on: state.meta.transcription };
    }
    case "requestTranscriptionStop": {
      const admission = ownApprovedAdmission(state, input.subject, input.attemptId);
      // A moderator turns it off themselves; one that is off has nothing to ask for.
      const requested = input.requested && roleOf(state, admission) === "attendee" && state.meta.transcription;
      if (admission.transcriptionStopRequested !== requested) {
        admission.transcriptionStopRequested = requested;
        touch(admission, now);
      }
      return { kind: "ok" };
    }
    case "declineTranscriptionStop": {
      requireModerator(state, input.subject);
      const target = state.admissions[input.admissionId];
      if (target?.transcriptionStopRequested) {
        target.transcriptionStopRequested = false;
        touch(target, now);
      }
      return { kind: "ok" };
    }
    case "stopScreenShare": {
      const admission = ownApprovedAdmission(state, input.subject, input.attemptId);
      setScreenShare(admission, "none", now);
      return { kind: "ok" };
    }
    case "setCountdown": {
      requireModerator(state, input.subject);
      if (state.countdown.endsAt !== input.endsAt) {
        state.countdown = { endsAt: input.endsAt, version: state.countdown.version + 1 };
        bumpRoom(state);
      }
      return { kind: "ok" };
    }
    case "extendDuration": {
      ownApprovedAdmission(state, input.subject, input.attemptId);
      const endsAt = meetingEndsAt(state);
      if (endsAt !== null && endsAt - now <= DURATION_EXTENSION_WINDOW_MS) {
        state.meta.maxDurationMs = state.meta.maxDurationMs! + MEETING_DURATION_EXTENSION_MS;
        bumpRoom(state);
      }
      return { kind: "duration", endsAt: meetingEndsAt(state) };
    }
    case "setEgress": {
      requireHost(state, input.subject);
      setEgress(state, input.mode, input.on, input.target, now, outcome);
      return { kind: "egress", egress: egressView(state, true) };
    }
    case "setSurface": {
      requireModerator(state, input.subject);
      setSurface(state, input.open, input.fallback, now);
      return { kind: "surface", surface: surfaceViewFor(state) };
    }
    case "present": {
      requireModerator(state, input.subject);
      present(state, input.focus, now);
      return { kind: "surface", surface: surfaceViewFor(state) };
    }
    case "end": {
      if (input.subject.kind !== "system") {
        requireHost(state, input.subject, { fromOutside: true, allowEnded: true });
      }
      // Ended already, by this request's retry or another host: what was asked is done.
      if (!isOpen(state)) return { kind: "ok" };
      if (input.onlyIfEmpty) {
        const occupied =
          Object.values(state.attempts).some((attempt) => attempt.endedAt === null) ||
          Object.values(state.admissions).some((admission) => admission.status === "pending") ||
          hasFreshApprovedAdmission(state, now);
        const egressBusy = Boolean(state.egress.egressId || state.egress.op || state.egress.desired);
        if (occupied || egressBusy) {
          throw Errors.CONFLICT("Meeting is still active.");
        }
      }
      if (input.connectionId) {
        const callerAttempt = state.attempts[input.connectionId];
        const callerAdmission = callerAttempt ? state.admissions[callerAttempt.admissionId] : undefined;
        if (
          callerAttempt &&
          callerAdmission &&
          ownsAdmission(input.subject, callerAdmission) &&
          callerAttempt.endReason !== "unused" &&
          callerAttempt.endReason !== "released"
        ) {
          if (callerAttempt.joinedAt === null) {
            const joinedAt = Math.max(now, callerAttempt.issuedAt);
            callerAttempt.joinedAt = joinedAt;
            if (callerAttempt.endedAt !== null) {
              callerAttempt.endedAt = Math.max(callerAttempt.endedAt, joinedAt);
            }
          }
          if (state.meta.firstJoinedAt === null) {
            state.meta.firstJoinedAt = callerAttempt.joinedAt;
            if (state.meta.phase === "provisional") {
              state.meta.phase = "live";
            }
          }
        }
      }
      endMeeting(state, input.reason, now);
      return { kind: "ok" };
    }
    case "authority": {
      applyAuthority(
        state,
        input.userId,
        input.spaceRole,
        input.reason,
        Math.min(input.readAt, now),
        now,
        input.accountDeleted === true,
      );
      return { kind: "ok" };
    }
    case "revoke": {
      revokeUser(state, input.userId, input.reason, now);
      return { kind: "ok" };
    }
  }
}
