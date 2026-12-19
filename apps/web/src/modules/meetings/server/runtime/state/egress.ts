import { Errors } from "@/lib/app-errors";
import {
  EGRESS_START_TIMEOUT_MS,
  isOpen,
  placementOf,
  type EgressMode,
  type EgressState,
  type MeetingState,
} from "../model";
import type { ObservedEgress, Outcome } from "../protocol";
import { addStrayEgress, bumpEgress } from "./access";

/**
 * Normalize an RTMP(S) destination to scheme + host + app prefix (dropping the
 * trailing stream key segment) so a LiveKit-redacted stream URL
 * (`rtmps://host/app/{redacted}`) still matches the requested target while
 * refusing egresses pointed at a different platform/endpoint.
 */
function normalizeRtmpPrefix(url: string): string {
  const withoutQuery = url.split(/[?#]/, 1)[0].replace(/\/+$/, "");
  const schemeEnd = withoutQuery.indexOf("://");
  if (schemeEnd === -1) return withoutQuery.toLowerCase();
  const scheme = withoutQuery.slice(0, schemeEnd).toLowerCase();
  const rest = withoutQuery.slice(schemeEnd + 3);
  const slash = rest.indexOf("/");
  if (slash === -1) return `${scheme}://${rest.toLowerCase()}`;
  const host = rest.slice(0, slash).toLowerCase();
  const pathSegments = rest.slice(slash + 1).split("/").filter(Boolean);
  if (pathSegments.length <= 1) return `${scheme}://${host}`;
  return `${scheme}://${host}/${pathSegments.slice(0, -1).join("/")}`;
}

function streamTargetsMatch(observed: string | null, requested: string | null): boolean {
  if (!observed || !requested) return true;
  if (observed === requested) return true;
  return normalizeRtmpPrefix(observed) === normalizeRtmpPrefix(requested);
}

export function setEgress(
  state: MeetingState,
  mode: EgressMode,
  on: boolean,
  target: string | null,
  now: number,
  outcome: Outcome,
): void {
  if (!isOpen(state)) throw Errors.MEETING_ENDED();
  const egress = state.egress;
  const label = mode === "recording" ? "Recording" : "Stream";
  if (on) {
    if (mode === "recording" && !state.meta.recordingEnabled) throw Errors.FORBIDDEN();
    if (egress.desired === mode) {
      // The same request again. A different destination is not: the stream
      // already wanted keeps its own until it is stopped.
      if (egress.target === (mode === "streaming" ? target : null)) return;
      throw Errors.VALIDATION("Stop the current stream before changing its destination.");
    }
    const other = egress.desired ?? egress.mode;
    if (other && other !== mode) {
      throw Errors.VALIDATION(
        mode === "recording"
          ? "Cannot record while streaming is active"
          : "Cannot stream while recording is active",
      );
    }
    if (egress.egressId) throw Errors.VALIDATION(`${label} is still stopping, please try again`);
    if (mode === "streaming" && !target) throw Errors.VALIDATION("Platform and stream key are required");
    egress.desired = mode;
    egress.target = mode === "streaming" ? target : null;
    egress.lastFailure = null;
    planEgressStart(state, now, outcome);
    return;
  }
  // Off already, whether asked before or never on.
  if (egress.desired !== mode && egress.mode !== mode) return;
  egress.desired = null;
  egress.target = null;
}

/**
 * What a look at the room's egresses says. `listedAt` is when a complete
 * listing was asked for, null for a webhook's word on one egress. A listing
 * lands whenever it lands, so what it does not show is taken as gone only
 * when it was asked for after this coordinator knew of it: a listing from
 * before a restart says nothing of the restarted recording.
 */
export function observeEgress(
  state: MeetingState,
  observed: ObservedEgress[],
  listedAt: number | null,
  now: number,
): void {
  const egress = state.egress;
  const complete = listedAt !== null;
  egress.lastPolledAt = now;
  if (complete) state.room.unreachableSince = null;

  // A start whose result never arrived: adopt what it created, or give it up.
  // Only a listing asked for after the start began can know what it created,
  // and only an egress matching the requested mode/destination may be adopted.
  if (egress.op && !egress.egressId && listedAt !== null && listedAt >= egress.op.startedAt) {
    const op = egress.op;
    // One already being stopped is not it.
    const orphan = observed.find(
      (info) =>
        (info.status === "starting" || info.status === "active")
        && !egress.strays.includes(info.egressId)
        && info.mode === op.mode
        && (op.mode !== "streaming" || streamTargetsMatch(info.target, op.target)),
    );
    // One that no longer matches what is wanted is left untracked, and so
    // stopped below.
    const wanted = startStillWanted(egress, op);
    if (orphan && wanted) {
      egress.egressId = orphan.egressId;
      egress.mode = egress.desired;
      egress.status = "starting";
      egress.startedAt = op.startedAt;
      egress.knownSince = listedAt;
    } else if (!wanted) {
      abandonEgressStart(state);
    } else if ((state.retries["egress.start"]?.failures ?? 0) >= 3) {
      failEgress(state, "LiveKit egress could not be started.");
    }
    egress.op = null;
  }

  // While a start is unanswered, the egress it created may already be
  // reported (LiveKit's `egress_started` webhook can beat the start's own
  // reply). Only a complete listing may decide an untracked egress is left
  // over; the orphan adoption above has already cleared the op when it did.
  const startUnanswered = egress.op !== null && !egress.egressId;
  for (const info of observed) {
    if (info.egressId === egress.egressId) continue;
    // A stray that ended on its own needs no stop: LiveKit would refuse one.
    if (info.status === "complete" || info.status === "aborted" || info.status === "failed") {
      egress.strays = egress.strays.filter((egressId) => egressId !== info.egressId);
      continue;
    }
    if (startUnanswered) continue;
    // Every egress in the room is this coordinator's: one it no longer tracks
    // is left over from a lost result or an earlier failure.
    if (info.status === "starting" || info.status === "active") addStrayEgress(state, info.egressId);
  }

  const current = egress.egressId
    ? observed.find((info) => info.egressId === egress.egressId)
    : undefined;
  if (!egress.egressId) return;
  if (!current) {
    if (listedAt !== null && (egress.knownSince === null || listedAt >= egress.knownSince)) {
      settleEgress(state, "The recording service lost track of this egress.");
    }
    return;
  }

  switch (current.status) {
    case "starting":
    case "active": {
      // Already cancelled, stopping, or reported failed: never resurrect to
      // active or repeat failEgress() on every 2s poll while waiting for stop.
      if (egress.desired === null || egress.lastFailure !== null || egress.status === "stopping") {
        return;
      }
      const ready =
        current.status === "active" && (egress.mode !== "streaming" || current.streamActive);
      const failure = current.streamFailure;
      if (failure) {
        failEgress(state, failure);
      } else if (ready && egress.status === "starting") {
        egress.status = "active";
        egress.transition = "started";
        bumpEgress(state);
      } else if (
        egress.status === "starting" &&
        egress.startedAt !== null &&
        now - egress.startedAt > EGRESS_START_TIMEOUT_MS
      ) {
        failEgress(state, "LiveKit egress did not become active in time.");
      }
      return;
    }
    case "ending":
      egress.status = "stopping";
      return;
    case "complete":
    case "aborted":
      settleEgress(state, current.error, false);
      return;
    case "failed":
      settleEgress(state, current.error, true);
      return;
  }
}

/**
 * The tracked egress is over; say whether that was asked for. One already
 * reported failed (`lastFailure`, cleared by every start) was announced when
 * the failure was decided, and teardown still advances the egress revision
 * with `"failed"` so any client whose metadata update coalesced the failure
 * and teardown still receives it while pending Stop clicks settle cleanly.
 */
export function settleEgress(state: MeetingState, error: string | null, providerFailed = false): void {
  const egress = state.egress;
  const announced = egress.lastFailure !== null;
  const expected = egress.desired === null && !providerFailed;
  egress.egressId = null;
  egress.mode = null;
  egress.status = null;
  egress.startedAt = null;
  egress.knownSince = null;
  if (announced) {
    // Keep `transition = "failed"` across teardown so any client whose metadata
    // update coalesced the failure and teardown revisions still receives the
    // failure notice, while clients that already saw the failure (and cleared
    // `seen.active`) settle pending Stop clicks without repeating the toast.
    egress.transition = "failed";
    bumpEgress(state);
    return;
  }
  egress.transition = expected ? "stopped" : "failed";
  if (!expected) {
    egress.desired = null;
    egress.target = null;
    egress.lastFailure = error ?? "The egress ended unexpectedly.";
  }
  bumpEgress(state);
}

/** Whether what a start asked for is still what is wanted. */
export function startStillWanted(egress: EgressState, op: NonNullable<EgressState["op"]>): boolean {
  return egress.desired === op.mode && egress.target === op.target;
}

/** Announce that an in-flight start cancelled by the host has finished standing down. */
export function abandonEgressStart(state: MeetingState): void {
  state.egress.transition = "stopped";
  bumpEgress(state);
}

export function failEgress(state: MeetingState, message: string): void {
  const egress = state.egress;
  egress.desired = null;
  egress.target = null;
  egress.lastFailure = message;
  egress.transition = "failed";
  bumpEgress(state);
}

export function stopEgressWhenEnded(state: MeetingState): void {
  state.egress.desired = null;
  state.egress.target = null;
}

export function planEgressStart(state: MeetingState, now: number, outcome: Outcome): void {
  const egress = state.egress;
  if (!isOpen(state) || !egress.desired || egress.egressId || egress.op) return;
  if (state.retries["egress.start"] && state.retries["egress.start"].retryAt > now) return;
  const anyoneInRoom = Object.values(state.attempts).some(
    (attempt) => attempt.endedAt === null && attempt.joinedAt !== null,
  );
  const placement = placementOf(state);
  if (!anyoneInRoom || !placement) return;
  egress.opSeq += 1;
  egress.op = {
    id: `${state.meta.meetingId}:${egress.opSeq}`,
    kind: "start",
    startedAt: now,
    mode: egress.desired,
    target: egress.target,
  };
  outcome.once.push({
    key: "egress.start",
    kind: "livekit.startEgress",
    placement,
    opId: egress.op.id,
    mode: egress.desired,
    target: egress.target,
  });
}
