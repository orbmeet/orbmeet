import { describe, expect, it } from "vitest";
import {
  ADMISSION_PENDING_TTL_MS,
  EMPTY_MEETING_GRACE_MS,
  placementOf,
  type MeetingSnapshot,
  type MeetingState,
  type SpaceRole,
} from "./model";
import { plan } from "./plan";
import type { Input, ObservedParticipant, Subject } from "./protocol";
import { applyInputs, step } from "./step";

/**
 * The rules a meeting's state keeps whatever happens to it, checked after
 * every input of many random runs. Example tests show one path to a state;
 * these hold for every path the vocabulary below can take, including the
 * interleavings nobody thought to write down.
 */

const T0 = 1_800_000_000_000;
const RUNS = 400;
const STEPS = 80;

const snapshot: MeetingSnapshot = {
  meetingId: "meeting_1",
  title: null,
  spaceId: "space_1",
  spaceKind: "shared",
  allowGuests: true,
  startedByUserId: "host",
  organizerUserId: null,
  startedAt: T0,
  joinPolicy: "open",
  transcription: true,
  maxParticipants: null,
  recordingEnabled: true,
  maxDurationMs: 90 * 60_000,
  nodeId: "node-a",
  firstJoinedAt: null,
};

const USERS = ["host", "ada", "bob", "carol"] as const;
const ROLES: SpaceRole[] = ["admin", "member", "visitor"];
const ROLE_RANK: Record<SpaceRole, number> = { visitor: 0, member: 1, admin: 2 };

/** mulberry32: a small seeded generator, so a failing run can be replayed by its seed. */
function random(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    int: (n: number) => Math.floor(next() * n),
    pick: <T,>(items: readonly T[]): T => items[Math.floor(next() * items.length)],
    chance: (p: number) => next() < p,
  };
}

/**
 * One run: the meeting, the world it reads (each user's Space role as of the
 * last change), and the inputs a room would send it — including reads that
 * were taken earlier and arrive late.
 */
class Run {
  state: MeetingState;
  now = T0;
  seq = 0;
  /** What D1 has said each user's Space role is over time, oldest first. */
  history = new Map<string, Array<{ role: SpaceRole; since: number }>>(
    USERS.map((userId) => [userId, [{ role: userId === "host" ? "admin" : "member", since: T0 }]]),
  );

  /** The role D1 shows now, and since when. */
  truth(userId: string) {
    return this.history.get(userId)!.at(-1)!;
  }

  /** The role a read taken at `at` saw. */
  roleAt(userId: string, at: number): SpaceRole {
    const history = this.history.get(userId)!;
    return ([...history].reverse().find((entry) => entry.since <= at) ?? history[0]).role;
  }
  /** Guest admissions this run created. */
  guests: Array<{ admissionId: string }> = [];
  /** Monotonic latch: once LiveKit observes a non-unused/non-released attempt, the meeting can never be discarded. */
  observedJoinEvidence = false;
  /** A presence listing captured earlier and delivered later (delayed `participantsListed`). */
  pendingListing: { requestedAt: number; participants: ObservedParticipant[] } | null = null;
  log: string[] = [];

  constructor(readonly rng: ReturnType<typeof random>) {
    this.state = step(null, { kind: "init", snapshot }, T0).state;
  }

  apply(inputs: Input[]) {
    this.log.push(inputs.map((input) => JSON.stringify(input)).join(" + "));
    const applied = applyInputs(this.state, inputs, this.now);
    this.state = applied.state;
    return applied;
  }

  userSubject(userId: string): { subject: Subject; authority: Input } {
    const { role } = this.truth(userId);
    return {
      subject: { kind: "user", userId, spaceRole: role },
      // The room reads authority inside the commit, just before it applies it.
      authority: { kind: "authority", userId, spaceRole: role, reason: "space_membership_removed", readAt: this.now },
    };
  }

  liveAttempts() {
    return Object.values(this.state.attempts).filter((attempt) => attempt.endedAt === null);
  }

  subjectForAttempt(admissionId: string): { subject: Subject; authority?: Input } | null {
    const admission = this.state.admissions[admissionId];
    if (!admission) return null;
    if (admission.userId) return this.userSubject(admission.userId);
    return { subject: { kind: "guest", admissionId: admission.id, verified: true } };
  }

  private recordObservedAttempt(identity: string): void {
    const attempt = Object.values(this.state.attempts).find((candidate) => candidate.identity === identity);
    if (!attempt) return;
    if (attempt.endReason === "unused" || attempt.endReason === "released") return;
    if (this.state.meta.phase === "drained") return;
    if (this.state.finalized && this.state.meta.firstJoinedAt === null) return;
    this.observedJoinEvidence = true;
  }

  move(): { inputs: Input[]; check?: (before: MeetingState) => void } {
    const { rng } = this;
    this.seq += 1;
    const ids = { newAdmissionId: `adm_${this.seq}`, newAttemptId: `att_${this.seq}`, clientAttemptId: `c_${this.seq}` };
    const base = { displayName: "x", captionLanguage: "en", replacesAttemptId: null };
    switch (rng.int(16)) {
      case 0:
      case 1: {
        const userId = rng.pick(USERS);
        const { subject, authority } = this.userSubject(userId);
        const own = Object.values(this.state.admissions).filter((admission) => admission.userId === userId);
        const admissionId = own.length > 0 && rng.chance(0.4) ? rng.pick(own).id : null;
        return {
          inputs: [authority, { kind: "join", subject, admissionId, ...ids, ...base, newGuestSecretHash: null, placement: null }],
          check: (before) => {
            const reply = this.lastReply;
            if (!reply || (reply.kind !== "admitted" && reply.kind !== "waiting")) return;
            const barred = before.barred?.userIds.includes(userId) ?? false;
            const manager = this.truth(userId).role === "admin";
            if (barred && !manager) throw new Error(`barred user ${userId} was let back in`);
          },
        };
      }
      case 2: {
        const existing = this.guests.length > 0 && rng.chance(0.5) ? rng.pick(this.guests) : null;
        const subject: Subject = existing
          ? { kind: "guest", admissionId: existing.admissionId, verified: true }
          : { kind: "guest", admissionId: null, verified: false };
        if (!existing) this.guests.push({ admissionId: ids.newAdmissionId });
        return {
          inputs: [{
            kind: "join", subject, admissionId: existing?.admissionId ?? null, ...ids, ...base,
            newGuestSecretHash: existing ? null : `secret_${this.seq}`, placement: null,
          }],
          check: (before) => {
            const reply = this.lastReply;
            if (!reply || (reply.kind !== "admitted" && reply.kind !== "waiting") || !existing) return;
            if (before.admissions[existing.admissionId]?.status === "revoked") {
              throw new Error(`revoked guest admission ${existing.admissionId} was let back in`);
            }
          },
        };
      }
      case 3: {
        const attempts = Object.values(this.state.attempts);
        if (attempts.length === 0) return { inputs: [{ kind: "tick" }] };
        const attempt = rng.pick(attempts);
        this.recordObservedAttempt(attempt.identity);
        return { inputs: [{ kind: "participantJoined", identity: attempt.identity, sid: `sid_${attempt.id}`, joinedAt: this.now, at: this.now }] };
      }
      case 4: {
        const admissions = Object.values(this.state.admissions);
        if (admissions.length === 0) return { inputs: [{ kind: "tick" }] };
        const actor = this.userSubject(rng.pick(USERS));
        return { inputs: [actor.authority, { kind: "removeParticipant", subject: actor.subject, admissionId: rng.pick(admissions).id }] };
      }
      case 5: {
        const attempts = this.liveAttempts();
        if (attempts.length === 0) return { inputs: [{ kind: "tick" }] };
        const actor = this.userSubject(rng.pick(USERS));
        return {
          inputs: [actor.authority, { kind: "setModerator", subject: actor.subject, identity: rng.pick(attempts).identity, moderator: rng.chance(0.7) }],
        };
      }
      case 6: {
        // A Space role change: D1 changes now, and the room hears of it now.
        const userId = rng.pick(USERS.slice(1));
        const role = rng.pick(ROLES);
        this.history.get(userId)!.push({ role, since: this.now });
        return { inputs: [{ kind: "authority", userId, spaceRole: role, reason: "space_role_changed", readAt: this.now }] };
      }
      case 7: {
        // A read taken some time ago, of whatever the role was then, lands now.
        const userId = rng.pick(USERS.slice(1));
        const readAt = this.now - rng.int(5_000);
        const role = this.roleAt(userId, readAt);
        return { inputs: [{ kind: "authority", userId, spaceRole: role, reason: "space_membership_removed", readAt }] };
      }
      case 8: {
        const pending = Object.values(this.state.admissions).filter((admission) => admission.status === "pending");
        if (pending.length === 0) {
          const actor = this.userSubject("host");
          return { inputs: [actor.authority, { kind: "setJoinPolicy", subject: actor.subject, joinPolicy: rng.pick(["open", "approval_required", "closed"] as const) }] };
        }
        const actor = this.userSubject(rng.pick(USERS));
        return { inputs: [actor.authority, { kind: "decideAdmission", subject: actor.subject, admissionId: rng.pick(pending).id, approve: rng.chance(0.6) }] };
      }
      case 9: {
        const roomEvent = rng.pick(["roomStarted", "roomFinished"] as const);
        const write = plan(this.state, this.now).find((effect) => effect.kind === "livekit.roomMetadata");
        if (write?.kind === "livekit.roomMetadata" && rng.chance(0.5)) {
          // A write outstanding across a room restart, acknowledged after it.
          this.pendingAck = { kind: "metadataApplied", placement: write.placement, room: write.room, version: write.version };
        }
        return { inputs: [{ kind: roomEvent }] };
      }
      case 10: {
        if (this.pendingAck) {
          const ack = this.pendingAck;
          this.pendingAck = null;
          return { inputs: [{ kind: "effectSucceeded", key: "metadata", result: ack }] };
        }
        const write = plan(this.state, this.now).find((effect) => effect.kind === "livekit.roomMetadata");
        if (write?.kind !== "livekit.roomMetadata") return { inputs: [{ kind: "tick" }] };
        return { inputs: [{ kind: "effectSucceeded", key: "metadata", result: { kind: "metadataApplied", placement: write.placement, room: write.room, version: write.version } }] };
      }
      case 11: {
        // A participant leaves voluntarily (possibly before LiveKit's join webhook landed).
        const attempts = this.liveAttempts();
        if (attempts.length === 0) return { inputs: [{ kind: "tick" }] };
        const attempt = rng.pick(attempts);
        const actor = this.subjectForAttempt(attempt.admissionId);
        if (!actor) return { inputs: [{ kind: "tick" }] };
        return {
          inputs: [
            ...(actor.authority ? [actor.authority] : []),
            { kind: "leave", subject: actor.subject, attemptId: attempt.id },
          ],
        };
      }
      case 12: {
        // Host ends the meeting (occasionally from in-room with connectionId, or out-of-room).
        if (!rng.chance(0.2)) return { inputs: [{ kind: "tick" }] };
        const actor = this.userSubject("host");
        const hostAttempts = Object.values(this.state.attempts).filter(
          (attempt) => this.state.admissions[attempt.admissionId]?.userId === "host",
        );
        const connectionId = hostAttempts.length > 0 && rng.chance(0.5) ? rng.pick(hostAttempts).id : undefined;
        return {
          inputs: [
            actor.authority,
            { kind: "end", subject: actor.subject, reason: "host", ...(connectionId ? { connectionId } : {}) },
          ],
        };
      }
      case 13: {
        // LiveKit participantLeft webhook.
        const attempts = Object.values(this.state.attempts);
        if (attempts.length === 0) return { inputs: [{ kind: "tick" }] };
        const attempt = rng.pick(attempts);
        return { inputs: [{ kind: "participantLeft", identity: attempt.identity, sid: attempt.sid, at: this.now }] };
      }
      case 14: {
        // Delayed or immediate `participantsListed` presence check.
        const placement = placementOf(this.state);
        if (!placement) return { inputs: [{ kind: "tick" }] };
        if (this.pendingListing) {
          const listing = this.pendingListing;
          this.pendingListing = null;
          for (const participant of listing.participants) {
            if (participant.standard) this.recordObservedAttempt(participant.identity);
          }
          return {
            inputs: [{
              kind: "participantsListed",
              placement,
              requestedAt: listing.requestedAt,
              participants: listing.participants,
              roomExists: true,
            }],
          };
        }
        const candidates = Object.values(this.state.attempts).filter(
          (attempt) => attempt.endReason !== "unused" && attempt.endReason !== "released",
        );
        if (candidates.length === 0) return { inputs: [{ kind: "tick" }] };
        const chosen = candidates.filter(() => rng.chance(0.6));
        const participants: ObservedParticipant[] = (chosen.length > 0 ? chosen : [rng.pick(candidates)]).map(
          (attempt) => ({
            identity: attempt.identity,
            sid: attempt.sid ?? `sid_${attempt.id}`,
            joinedAt: this.now,
            standard: true,
          }),
        );
        // Half the time buffer this listing to deliver after later leave/end moves.
        if (rng.chance(0.5)) {
          this.pendingListing = { requestedAt: this.now, participants };
          return { inputs: [{ kind: "tick" }] };
        }
        for (const participant of participants) this.recordObservedAttempt(participant.identity);
        return {
          inputs: [{
            kind: "participantsListed",
            placement,
            requestedAt: this.now,
            participants,
            roomExists: true,
          }],
        };
      }
      default: {
        this.now += rng.pick([1, 1_000, 30_000, ADMISSION_PENDING_TTL_MS, EMPTY_MEETING_GRACE_MS]);
        return { inputs: [{ kind: "tick" }] };
      }
    }
  }

  pendingAck: Extract<Input, { kind: "metadataApplied" }> | null = null;
  lastReply: ReturnType<typeof applyInputs>["reply"];
}

/** Rules about the state alone. */
function checkState(run: Run): void {
  const { state } = run;
  for (const attempt of Object.values(state.attempts)) {
    if (attempt.joinedAt !== null) {
      if (
        state.meta.firstJoinedAt === null ||
        state.meta.phase === "provisional" ||
        state.meta.endReason === "discarded"
      ) {
        throw new Error(
          `attempt ${attempt.id} has joinedAt=${attempt.joinedAt} with phase=${state.meta.phase}, firstJoinedAt=${state.meta.firstJoinedAt}, endReason=${state.meta.endReason}`,
        );
      }
    }
    if (attempt.endedAt !== null) continue;
    const admission = state.admissions[attempt.admissionId];
    if (!admission || admission.status !== "approved") {
      throw new Error(`live attempt ${attempt.id} on a ${admission?.status ?? "missing"} admission`);
    }
    if (state.meta.phase !== "provisional" && state.meta.phase !== "live") {
      throw new Error(`live attempt ${attempt.id} in a ${state.meta.phase} meeting`);
    }
  }
  for (const admission of Object.values(state.admissions)) {
    if (admission.moderator && admission.status !== "approved") {
      throw new Error(`${admission.status} admission ${admission.id} is still a moderator`);
    }
    if (admission.userId && admission.status === "approved") {
      // Strictly newer reads always win; same-ms ties break fail-closed so a
      // stale pre-revocation/pre-demotion read at ms T can never outrank a
      // stricter role at ms T.
      const truth = run.truth(admission.userId);
      const roleAt = admission.spaceRoleAt ?? 0;
      if (roleAt > truth.since && admission.spaceRole !== truth.role) {
        throw new Error(`${admission.userId} holds ${admission.spaceRole}; their Space says ${truth.role}`);
      }
      if (roleAt === truth.since && ROLE_RANK[admission.spaceRole] > ROLE_RANK[truth.role]) {
        throw new Error(`${admission.userId} holds ${admission.spaceRole} on same-ms tie; their Space says ${truth.role}`);
      }
    }
  }
  if (run.observedJoinEvidence) {
    if (state.meta.endReason === "discarded") {
      throw new Error("meeting ended as discarded after LiveKit observed a participant join");
    }
    if (state.meta.firstJoinedAt === null) {
      throw new Error("meeting lost firstJoinedAt after LiveKit observed a participant join");
    }
  }
  if (state.meta.phase === "ended" || state.meta.phase === "drained") {
    if (state.meta.firstJoinedAt === null && state.meta.endReason !== "discarded") {
      throw new Error(`a meeting nobody joined ended as ${state.meta.endReason}`);
    }
  }
  if (state.room.appliedVersion > state.room.version) {
    throw new Error(`applied room version ${state.room.appliedVersion} is ahead of ${state.room.version}`);
  }
}

describe("meeting invariants under random inputs", () => {
  // CPU-bound, so a busy machine running every suite at once can outlast the default timeout.
  it(`hold after every input of ${RUNS} runs`, { timeout: 30_000 }, () => {
    let failure: string | null = null;
    for (let seed = 1; seed <= RUNS && failure === null; seed += 1) {
      const run = new Run(random(seed));
      try {
        for (let i = 0; i < STEPS; i += 1) {
          const before = run.state;
          const { inputs, check } = run.move();
          run.lastReply = run.apply(inputs).reply;
          check?.(before);
          checkState(run);
        }
      } catch (error) {
        // The seed replays the run; the tail shows what led up to the break.
        failure = `seed ${seed}: ${(error as Error).message}\n  …\n  ${run.log.slice(-8).join("\n  ")}`;
      }
    }
    expect(failure).toBeNull();
  });
});
