import { Errors } from "@/lib/app-errors";
import {
  ADMISSION_PENDING_TTL_MS,
  EMPTY_MEETING_GRACE_MS,
  PRUNED_ATTEMPT_MEMORY,
  SCREEN_SHARE_ASK_TTL_MS,
  SETTLED_ATTEMPT_RETENTION_MS,
  holdsSeat,
  initialState,
  isCurrentPlacement,
  isOpen,
  type MeetingState,
} from "./model";
import { wantedEffectKeys } from "./plan";
import type { EgressStartEffect, Input, Outcome, Reply } from "./protocol";
import { setScreenShare } from "./state/access";
import { decide } from "./state/authority";
import { planEgressStart, stopEgressWhenEnded } from "./state/egress";
import { abandonNode, endMeeting, nodeUnreachable, observe } from "./state/presence";
import { applyCommand } from "./step-command";
import { applyResult } from "./step-results";

export interface Applied {
  state: MeetingState;
  /** The last kept input's reply. */
  reply?: Reply;
  once: EgressStartEffect[];
  /** What refused the input that stopped the run, if one did. */
  refusal?: unknown;
}

/** How a change is applied, as the room's storage allows. */
export interface StepOptions {
  /**
   * Whether settled records may be forgotten (`pruneSettled`): only while D1
   * shows the state the change starts from. A record forgotten while D1 lags
   * would never reach it, and D1 would keep showing it as it last saw it — a
   * departed participant still live, for good.
   */
  forgetSettled: boolean;
}

const DEFAULT_STEP_OPTIONS: StepOptions = { forgetSettled: true };

/**
 * Apply a request's inputs in order, the way the room commits them. Each input
 * steps its own copy, kept only when it returns, so a refused input keeps
 * nothing it did before refusing; the inputs before it are kept, and time
 * still moves on. `state` itself is never changed.
 */
export function applyInputs(
  state: MeetingState,
  inputs: readonly Input[],
  now: number,
  options: StepOptions = DEFAULT_STEP_OPTIONS,
): Applied {
  const applied: Applied = { state, once: [] };
  for (const input of inputs) {
    try {
      const stepped = step(structuredClone(applied.state), input, now, options);
      applied.state = stepped.state;
      applied.reply = stepped.outcome.reply;
      applied.once.push(...stepped.outcome.once);
    } catch (error) {
      applied.refusal = error;
      const ticked = step(structuredClone(applied.state), { kind: "tick" }, now, options);
      applied.state = ticked.state;
      applied.once.push(...ticked.outcome.once);
      break;
    }
  }
  return applied;
}

/**
 * Apply one input. Mutates `state` even when it then refuses, so callers go
 * through {@link applyInputs}, which steps a copy.
 *
 * Time moves first (`advance`), so every input sees expired waiters, lapsed
 * seats and a reached duration limit before it acts.
 */
export function step(
  state: MeetingState | null,
  input: Input,
  now: number,
  options: StepOptions = DEFAULT_STEP_OPTIONS,
): {
  state: MeetingState;
  outcome: Outcome;
} {
  if (input.kind === "init") {
    return { state: state ?? initialState(input.snapshot, now), outcome: { once: [] } };
  }
  if (!state) throw Errors.NOT_FOUND("Meeting");
  const outcome: Outcome = { once: [] };
  advance(state, now, outcome, options);
  dispatch(state, input, now, outcome);
  advance(state, now, outcome, options);
  pruneRetries(state, now);
  return { state, outcome };
}

function dispatch(
  state: MeetingState,
  input: Exclude<Input, { kind: "init" }>,
  now: number,
  outcome: Outcome,
): void {
  switch (input.kind) {
    case "tick":
      break;
    case "effectSucceeded":
      if (!("placement" in input.result && input.result.placement && !isCurrentPlacement(state, input.result.placement))) {
        delete state.retries[input.key];
      }
      dispatch(state, input.result, now, outcome);
      break;
    case "participantJoined":
    case "participantLeft":
    case "roomStarted":
    case "roomFinished":
    case "egressObserved":
      observe(state, input, now);
      break;
    case "grantApplied":
    case "removed":
    case "participantsListed":
    case "authorityChecked":
    case "metadataApplied":
    case "egressStartResult":
    case "egressStopped":
    case "roomDeleted":
    case "finalized":
    case "postTasksDone":
    case "whiteboardPinned":
    case "whiteboardAuthorityApplied":
    case "whiteboardMeetingRevoked":
    case "whiteboardCaptureStarted":
    case "drained":
    case "effectFailed":
      applyResult(state, input, now);
      break;
    default:
      outcome.reply = applyCommand(state, input, now, outcome);
  }
}

/**
 * Keep retry backoff only for effects the state still calls for. An effect
 * whose subject went away (an attempt that left, an egress no longer wanted)
 * is never planned again, so nothing else would clear its entry.
 */
function pruneRetries(state: MeetingState, now: number): void {
  const keys = Object.keys(state.retries);
  if (keys.length === 0) return;
  const wanted = wantedEffectKeys(state, now);
  for (const key of keys) {
    if (!wanted.has(key)) delete state.retries[key];
  }
}

// ─── Time ────────────────────────────────────────────────────────────────────

function advance(state: MeetingState, now: number, outcome: Outcome, options: StepOptions): void {
  if (options.forgetSettled) pruneSettled(state, now);
  if (!isOpen(state)) {
    stopEgressWhenEnded(state);
    // An ended meeting's room dies with its node; waiting for it would
    // keep the meeting from ever draining.
    if (state.meta.phase === "ended" && nodeUnreachable(state, now)) {
      abandonNode(state, "media_unreachable", now);
      state.room.deleted = true;
    }
    return;
  }
  const { meta } = state;

  // Nobody can be seen in a room nobody can reach. Their attempts end, so the
  // meeting empties and ends unless someone rejoins, which moves it.
  if (nodeUnreachable(state, now)) abandonNode(state, "media_unreachable", now);

  if (meta.maxDurationMs !== null && now - meta.startedAt >= meta.maxDurationMs) {
    endMeeting(state, "system", now);
    return;
  }

  for (const admission of Object.values(state.admissions)) {
    if (admission.status === "pending" && now - admission.createdAt >= ADMISSION_PENDING_TTL_MS) {
      decide(state, admission, "expired", null, "expired", now);
    }
    // Screen-share grants and requests only live while the admission holds a
    // seat; a request also lives no longer than its asking attempt or ask TTL.
    if (admission.screenShare !== "none" && !holdsSeat(state, admission.id)) {
      setScreenShare(admission, "none", now);
    } else if (admission.screenShare === "requested") {
      const ask = admission.screenShareAsk;
      const asker = ask ? state.attempts[ask.attemptId] : undefined;
      if (!ask || !asker || asker.endedAt !== null || now - ask.at >= SCREEN_SHARE_ASK_TTL_MS) {
        setScreenShare(admission, "none", now);
      }
    }
  }

  const occupied =
    Object.values(state.attempts).some((attempt) => attempt.endedAt === null) ||
    Object.values(state.admissions).some((admission) => admission.status === "pending");
  if (occupied) {
    state.room.emptySince = null;
  } else if (state.room.emptySince === null) {
    state.room.emptySince = now;
  } else if (now - state.room.emptySince >= EMPTY_MEETING_GRACE_MS) {
    // Nobody is present, on the way in, or waiting.
    endMeeting(state, "natural", now);
    return;
  }

  planEgressStart(state, now, outcome);
}

/**
 * Forget what is over: attempts that ended and left the room, approval
 * requests that expired (a pending admission never has attempts), and
 * guests' admissions none of whose attempts is remembered. Their rows are
 * final in D1, so keeping them would only grow the state for as long as the
 * meeting runs — with every request anyone ever made. A late webhook for a
 * forgotten identity is treated like any unknown one: removed from the room;
 * a guest naming a forgotten request asks again, as a signed-in user does.
 */
function pruneSettled(state: MeetingState, now: number): void {
  const withAttempts = new Set(Object.values(state.attempts).map((attempt) => attempt.admissionId));
  for (const [id, admission] of Object.entries(state.admissions)) {
    if (now - admission.updatedAt < SETTLED_ATTEMPT_RETENTION_MS) continue;
    if (admission.status === "expired") delete state.admissions[id];
    // A guest's admission is a cookie's, and every first join with a new
    // cookie makes one: kept for good, they would grow the state with every
    // visit for as long as the meeting runs. Once none of its attempts is
    // remembered it is forgotten like an expired request; the guest asks
    // again.
    else if (admission.userId === null && admission.status !== "pending" && !withAttempts.has(id)) {
      delete state.admissions[id];
    }
  }
  for (const [id, attempt] of Object.entries(state.attempts)) {
    if (attempt.endedAt !== null && attempt.removed && now - attempt.endedAt >= SETTLED_ATTEMPT_RETENTION_MS) {
      const admission = state.admissions[attempt.admissionId];
      delete state.attempts[id];
      state.prunedAttempts[id] = {
        admissionId: attempt.admissionId,
        issuedAt: attempt.issuedAt,
        endReason: attempt.endReason,
        ...(admission?.userId === null && admission.guestSecretHash
          ? { guestSecretHash: admission.guestSecretHash }
          : {}),
      };
    }
  }
  const pruned = Object.keys(state.prunedAttempts);
  for (const id of pruned.slice(0, Math.max(0, pruned.length - PRUNED_ATTEMPT_MEMORY))) {
    delete state.prunedAttempts[id];
  }
}
