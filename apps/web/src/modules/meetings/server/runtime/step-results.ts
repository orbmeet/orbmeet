import {
  EFFECT_RETRY_BASE_MS,
  EFFECT_RETRY_MAX_MS,
  isCurrentPlacement,
  type MeetingState,
} from "./model";
import { readyToDrain } from "./plan";
import type { EffectResult } from "./protocol";
import { addStrayEgress } from "./state/access";
import { applyAuthority } from "./state/authority";
import { abandonEgressStart, failEgress, settleEgress, startStillWanted } from "./state/egress";
import { isMediaNodeEffectKey, reconcilePresence } from "./state/presence";
import { giveUpStalePins, giveUpStaleRevocations } from "./state/surface";

/** Effects whose failure indicates the meeting's media node may be unreachable. */
function countsTowardNodeUnreachable(key: string): boolean {
  return isMediaNodeEffectKey(key) && key !== "egress.start";
}

export function applyResult(state: MeetingState, input: EffectResult, now: number): void {
  // What an effect saw or did on a placement the meeting has since left is
  // about a room it no longer uses.
  if ("placement" in input && input.placement && !isCurrentPlacement(state, input.placement)) {
    return;
  }
  switch (input.kind) {
    case "grantApplied": {
      // Applied to the session it was planned for. A session that has
      // replaced it since holds an unknown grant, which is planned anew.
      state.room.unreachableSince = null;
      const attempt = state.attempts[input.attemptId];
      if (attempt && attempt.sid === input.sid) attempt.appliedGrant = input.hash;
      return;
    }
    case "removed":
      state.room.unreachableSince = null;
      for (const attempt of Object.values(state.attempts)) {
        if (attempt.identity === input.identity) attempt.removed = true;
      }
      state.room.strays = state.room.strays.filter((identity) => identity !== input.identity);
      return;
    case "participantsListed":
      reconcilePresence(state, input.participants, input.roomExists, input.requestedAt, now);
      return;
    case "authorityChecked":
      state.room.lastAuthorityCheckAt = now;
      for (const { userId, spaceRole, accountDeleted } of input.roles) {
        applyAuthority(
          state,
          userId,
          spaceRole,
          accountDeleted ? "account_deleted" : "space_membership_removed",
          input.requestedAt,
          now,
          accountDeleted === true,
        );
      }
      return;
    case "metadataApplied":
      state.room.unreachableSince = null;
      // Written to a room that has since gone: the current one holds none of it.
      if (input.room !== state.room.instance) return;
      state.room.appliedVersion = Math.max(state.room.appliedVersion, input.version);
      return;
    case "egressStartResult": {
      const egress = state.egress;
      if (egress.op?.id !== input.opId) {
        if (input.egressId) addStrayEgress(state, input.egressId);
        return;
      }
      const op = egress.op;
      egress.op = null;
      // Asked for before the host changed their mind: a refusal of it says
      // nothing about what is wanted now, and what it started is not that.
      // Bump egress revision with `transition = "stopped"` so clients waiting
      // on a cancel revision clear their pending state instead of wedging.
      const wanted = startStillWanted(egress, op);
      if (!input.egressId) {
        if (wanted) failEgress(state, input.error ?? "LiveKit egress did not start.");
        else abandonEgressStart(state);
        return;
      }
      if (!wanted) {
        addStrayEgress(state, input.egressId);
        abandonEgressStart(state);
        return;
      }
      const startedAt = op.startedAt;
      egress.egressId = input.egressId;
      egress.mode = egress.desired;
      egress.status = "starting";
      egress.startedAt = startedAt;
      egress.knownSince = now;
      return;
    }
    case "egressStopped":
      state.room.unreachableSince = null;
      state.egress.strays = state.egress.strays.filter((egressId) => egressId !== input.egressId);
      if (state.egress.egressId === input.egressId) {
        if (input.missing) settleEgress(state, null);
        else state.egress.status = "stopping";
      }
      return;
    case "roomDeleted":
      // Nobody is left in a deleted room.
      for (const attempt of Object.values(state.attempts)) attempt.removed = true;
      state.room.strays = [];
      state.room.deleted = true;
      state.room.unreachableSince = null;
      return;
    case "finalized":
      state.finalized = true;
      return;
    case "postTasksDone":
      state.postMeetingDone = true;
      return;
    case "whiteboardPinned": {
      // A newer boundary of the same board replaced this pin meanwhile; that
      // one still has to land.
      if (state.surface.pins[input.usageId]?.commandId === input.commandId) {
        delete state.surface.pins[input.usageId];
      }
      return;
    }
    case "whiteboardAuthorityApplied": {
      if (state.surface.focus?.syncRoomId === input.syncRoomId) {
        for (const entry of input.applied) {
          const admission = state.admissions[entry.admissionId];
          if (admission) admission.whiteboardAuthority = entry.hash;
        }
        if (input.suspendAll && state.surface.authoritySuspendSyncRoomId === input.syncRoomId) {
          state.surface.authoritySuspendSyncRoomId = null;
        }
      }
      return;
    }
    case "whiteboardMeetingRevoked": {
      if (state.surface.pendingRevocations[input.syncRoomId] === input.revision) {
        delete state.surface.pendingRevocations[input.syncRoomId];
        if (state.surface.focus?.syncRoomId !== input.syncRoomId) {
          state.surface.presentedSyncRoomIds = state.surface.presentedSyncRoomIds.filter(
            (id) => id !== input.syncRoomId,
          );
        }
      }
      return;
    }
    case "whiteboardCaptureStarted":
      state.surface.captureStarted = true;
      return;
    case "drained":
      if (readyToDrain(state, now)) state.meta.phase = "drained";
      return;
    case "effectFailed": {
      recordFailure(state, input.key, now);
      giveUpStalePins(state, now);
      giveUpStaleRevocations(state, now);
      if (countsTowardNodeUnreachable(input.key)) state.room.unreachableSince ??= now;
      // A start that failed without an answer may still have created an
      // egress: its op stays, and the room lookup adopts or clears it.
      return;
    }
  }
}

/** Back the effect off: base delay, doubled per failure, capped. */
function recordFailure(state: MeetingState, key: string, now: number): void {
  const failures = (state.retries[key]?.failures ?? 0) + 1;
  state.retries[key] = {
    failures,
    retryAt: now + Math.min(EFFECT_RETRY_BASE_MS * 2 ** (failures - 1), EFFECT_RETRY_MAX_MS),
  };
}

