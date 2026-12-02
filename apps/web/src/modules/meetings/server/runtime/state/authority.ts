import { Errors } from "@/lib/app-errors";
import type { MeetingRole } from "@/modules/meetings/contract/constants";
import {
  AUTHORITY_MEMORY,
  BARRED_MEMORY,
  roleOf,
  type Admission,
  type Attempt,
  type MeetingState,
} from "../model";
import type { KeptOut, Subject } from "../protocol";
import { admissionTime, bumpRoom, setScreenShare, touch } from "./access";

/**
 * Each live attempt's role as the meeting stands now. A change that ends
 * several attempts reads them first: ending one before reading the next could
 * move the stand-in to an attempt ending in the same change, and record it as
 * the host it never was.
 */
export function liveRoles(state: MeetingState): Map<string, MeetingRole> {
  return new Map(Object.values(state.attempts)
    .filter((attempt) => attempt.endedAt === null)
    .map((attempt) => [attempt.id, roleOf(state, state.admissions[attempt.admissionId])]));
}

export function endAttempt(
  state: MeetingState,
  attempt: Attempt,
  reason: string,
  now: number,
  role: MeetingRole = roleOf(state, state.admissions[attempt.admissionId]),
): void {
  if (attempt.endedAt !== null) return;
  attempt.endedRole = role;
  attempt.endedAt = Math.max(now, attempt.joinedAt ?? attempt.issuedAt);
  attempt.endReason = reason;
  // Only an attempt that reached the room has anything to remove from it.
  attempt.removed = attempt.joinedAt === null;
}

export function decide(
  state: MeetingState,
  admission: Admission,
  status: "approved" | "denied" | "revoked" | "expired",
  decidedByUserId: string | null,
  reason: string | null,
  now: number,
): void {
  const wasPending = admission.status === "pending";
  // What its connections were, before this decision changes what it resolves to.
  const roleBefore = roleOf(state, admission);
  admission.status = status;
  admission.decidedByUserId = decidedByUserId;
  admission.decidedAt = admissionTime(admission, now);
  admission.decisionReason = reason;
  if (status !== "approved") {
    admission.moderator = false;
    setScreenShare(admission, "none", now);
    admission.boardEdit = false;
    admission.boardRequested = false;
    admission.transcriptionStopRequested = false;
    admission.hand = null;
    for (const attempt of Object.values(state.attempts)) {
      if (attempt.admissionId === admission.id && attempt.endedAt === null) {
        endAttempt(state, attempt, reason ?? status, now, roleBefore);
      }
    }
  }
  touch(admission, now);
  if (wasPending) {
    state.admissionsVersion += 1;
    bumpRoom(state);
  }
}

const SPACE_ROLE_RANK: Record<Admission["spaceRole"], number> = {
  visitor: 0,
  member: 1,
  admin: 2,
};

/**
 * Whether an incoming read at `incomingAt` with `incomingRole` is superseded
 * by an existing observation at `existingAt` with `existingRole`.
 *
 * Strictly older reads always lose. On a same-millisecond tie (e.g. Cloudflare
 * Workers freezing `Date.now()` between I/O), ties break fail-closed so the
 * stricter (lower-privilege) role wins and a stale pre-revocation or
 * pre-demotion read at ms `T` can never overwrite a revocation/demotion at `T`.
 */
function isSupersededAuthority(
  existingRole: Admission["spaceRole"],
  existingAt: number,
  incomingRole: Admission["spaceRole"],
  incomingAt: number,
): boolean {
  if (existingAt > incomingAt) return true;
  if (existingAt === incomingAt) {
    return SPACE_ROLE_RANK[incomingRole] > SPACE_ROLE_RANK[existingRole];
  }
  return false;
}

/**
 * Apply a user's Space authority as read no earlier than `readAt`. A read
 * requested before a newer read already applied for the user (a periodic check
 * or slow command that was in flight when a newer read landed) is ignored.
 * Every accepted read advances the observation timestamp — even when the role
 * is unchanged — so an older out-of-order read can never overwrite it.
 */
export function applyAuthority(
  state: MeetingState,
  userId: string,
  spaceRole: Admission["spaceRole"],
  reason: string,
  readAt: number,
  now: number,
): void {
  if (!rememberAuthority(state, userId, spaceRole, readAt)) return;
  const revoked = state.meta.spaceKind === "shared" && spaceRole === "visitor";
  for (const admission of Object.values(state.admissions)) {
    if (
      admission.userId !== userId ||
      isSupersededAuthority(admission.spaceRole, admission.spaceRoleAt, spaceRole, readAt)
    ) {
      continue;
    }
    if (revoked) {
      if (admission.status === "approved" || admission.status === "pending") {
        decide(state, admission, "revoked", null, reason, now);
        admission.spaceRole = spaceRole;
      }
      admission.spaceRoleAt = readAt;
      continue;
    }
    if (admission.spaceRole !== spaceRole) {
      admission.spaceRole = spaceRole;
      admission.spaceRoleAt = readAt;
      touch(admission, now);
    } else if (admission.spaceRoleAt < readAt) {
      admission.spaceRoleAt = readAt;
    }
  }
}

/**
 * Record the newest authority read applied for `userId`, kept whether or not
 * they have an admission yet (see `MeetingState.authorityReads`). Returns
 * `false` when a newer (or same-millisecond stricter) read has already been
 * applied for `userId`.
 */
function rememberAuthority(
  state: MeetingState,
  userId: string,
  spaceRole: Admission["spaceRole"],
  readAt: number,
): boolean {
  const known = state.authorityReads[userId];
  if (known && isSupersededAuthority(known.spaceRole, known.readAt, spaceRole, readAt)) return false;
  if (known && known.readAt === readAt && known.spaceRole === spaceRole) return true;
  state.authorityReads[userId] = { spaceRole, readAt };
  const entries = Object.entries(state.authorityReads);
  if (entries.length <= AUTHORITY_MEMORY) return true;
  // Users this meeting admitted are kept: their admissions are ordered against
  // these reads. Of the rest, the stalest are forgotten first.
  const admitted = new Set(Object.values(state.admissions).map((admission) => admission.userId));
  const forgettable = entries
    .filter(([id]) => !admitted.has(id))
    .sort(([, a], [, b]) => a.readAt - b.readAt);
  for (const [id] of forgettable.slice(0, entries.length - AUTHORITY_MEMORY)) {
    delete state.authorityReads[id];
  }
  return true;
}

/**
 * The Space role to act on for `userId`: `read`, unless this meeting has
 * already applied a newer (or same-millisecond stricter) read for them.
 */
export function newestAuthority(
  state: MeetingState,
  userId: string,
  read: { spaceRole: Admission["spaceRole"]; readAt: number },
): { spaceRole: Admission["spaceRole"]; readAt: number } {
  const known = state.authorityReads[userId];
  if (known && isSupersededAuthority(known.spaceRole, known.readAt, read.spaceRole, read.readAt)) {
    return known;
  }
  return read;
}

export function revokeUser(state: MeetingState, userId: string, reason: string, now: number): void {
  const effectiveAt = Math.max(now, state.authorityReads[userId]?.readAt ?? now);
  rememberAuthority(state, userId, "visitor", effectiveAt);
  for (const admission of Object.values(state.admissions)) {
    if (admission.userId !== userId) continue;
    if (admission.status === "approved" || admission.status === "pending") {
      decide(state, admission, "revoked", null, reason, now);
    }
    admission.spaceRole = "visitor";
    if (admission.spaceRoleAt < effectiveAt) admission.spaceRoleAt = effectiveAt;
  }
}

/**
 * Keep out whoever `admission` belongs to, for the rest of the meeting: a
 * user by account, a guest by the network they joined from.
 */
export function bar(state: MeetingState, admission: Admission, decidedByUserId: string | null, now: number): KeptOut {
  const { barred } = state;
  let keptOut: KeptOut = "none";
  if (admission.userId) {
    remember(barred.userIds, admission.userId);
    keptOut = "account";
  } else if (admission.networkKey) {
    remember(barred.guestNetworks, admission.networkKey);
    keptOut = "network";
  }
  for (const covered of keptOutBy(state, admission)) {
    if (covered.status === "approved" || covered.status === "pending") {
      decide(state, covered, "revoked", decidedByUserId, "removed_by_moderator", now);
    }
  }
  return keptOut;
}

/** The admissions a bar on `admission`'s owner reaches. */
/**
 * The admissions a bar on `admission`'s owner reaches: every one of the
 * user's, or every guest's that came from the same network. A guest a
 * moderator made a moderator was let in deliberately and is not reached
 * through a network they share.
 */
export function keptOutBy(state: MeetingState, admission: Admission): Admission[] {
  return Object.values(state.admissions).filter((candidate) => {
    if (candidate.id === admission.id) return true;
    if (admission.userId) return candidate.userId === admission.userId;
    return admission.networkKey !== null &&
      candidate.userId === null &&
      candidate.networkKey === admission.networkKey &&
      roleOf(state, candidate) === "attendee";
  });
}

/** The strongest role any of `admissions` holds in the meeting now. */
export function strongestRole(state: MeetingState, admissions: readonly Admission[]): MeetingRole {
  let strongest: MeetingRole = "attendee";
  for (const admission of admissions) {
    if (admission.status !== "approved") continue;
    const role = roleOf(state, admission);
    if (role === "host") return role;
    if (role === "moderator") strongest = role;
  }
  return strongest;
}

function remember(list: string[], value: string): void {
  if (list.includes(value)) return;
  list.push(value);
  if (list.length > BARRED_MEMORY) list.shift();
}

/**
 * Refuse a join by someone a moderator removed, whichever admission it names.
 * A barred network turns away only attendee guests: whoever signs in is known
 * by their own account, and a guest made moderator was let in deliberately.
 */
export function refuseBarred(
  state: MeetingState,
  subject: Subject,
  admission: Admission | undefined,
  guestNetworkKey: string | null,
): void {
  const { barred } = state;
  if (subject.kind === "user" && barred.userIds.includes(subject.userId)) {
    throw Errors.MEETING_ADMISSION_DENIED("A moderator removed you from this meeting.");
  }
  if (
    subject.kind === "guest" &&
    guestNetworkKey &&
    barred.guestNetworks.includes(guestNetworkKey) &&
    (!admission || roleOf(state, admission) === "attendee")
  ) {
    throw Errors.MEETING_ADMISSION_DENIED(
      "This meeting isn't accepting guests from your network. Sign in to ask to join.",
    );
  }
}
