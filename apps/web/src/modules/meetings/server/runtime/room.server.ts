import { createDb, type Database } from "@orbmeet/db";
import { DEFAULT_SPEECH_LANGUAGE, normalizeSpeechLanguageTag } from "@orbmeet/caption-protocol";
import { Errors } from "@/lib/app-errors";
import { generateId } from "@/lib/ids";
import { logError } from "@/lib/logger";
import { getPlanLimits } from "@/modules/billing/contract/plan-limits";
import { liveKitMeetingRoomName } from "@/modules/meetings/contract/livekit-room";
import { verifyGuestSecret } from "@/platform/crypto/tokens.server";
import { mediaNodes, type MediaNode } from "@/platform/realtime/nodes";
import { createLiveKitAccess } from "../livekit-token.server";
import { choosePlacement } from "../room/media-placement.server";
import type {
  CoordinatorCommand,
  CoordinatorReply,
  CoordinatorRequest,
  JoinReply,
  JoinRequest,
  SubjectInput,
} from "./api";
import { spaceAuthorityFor } from "./client.server";
import { executeEffect, publishSources, type MeetingWhiteboardEffects } from "./effects.server";
import {
  EFFECT_RETRY_BASE_MS,
  initialState,
  isOpen,
  placementOf,
  type MeetingSnapshot,
  type MeetingState,
} from "./model";
import { nextWakeAt, plan } from "./plan";
import { projectMeetingChanges } from "./projection.server";
import type { Effect, Input, Reply, Subject } from "./protocol";
import { newestAuthority } from "./state/authority";
import { applyInputs } from "./step";

/**
 * While effects are running, the room wakes at least this often, so an
 * effect lost to an eviction is planned again rather than waiting on a timer.
 */
const EFFECT_WATCHDOG_MS = 30_000;

/** Bound concurrent LiveKit participant removals so large rooms don't fan out unbounded HTTP calls. */
const MAX_CONCURRENT_REMOVALS = 6;

/** A meeting's kept state, and the state D1 last showed while D1 may lag it. */
export interface StoredMeeting {
  state: MeetingState;
  /**
   * Present only while D1 may not show `state` yet: the state D1 last showed
   * (null when D1 shows none of it). The next commit projects from it.
   */
  projectedFrom?: MeetingState | null;
}

/** Where a meeting's state lives between requests: its Durable Object's storage. */
export interface MeetingRoomStorage {
  load(): Promise<StoredMeeting | null>;
  /**
   * Keep `state`, and — when `projectedFrom` is passed — what D1 last showed
   * until {@link projected} says D1 caught up. Atomic. Omit `projectedFrom`
   * when D1 already matches `state` so internal ticks do not rewrite two copies.
   */
  save(state: MeetingState, projectedFrom?: MeetingState | null): Promise<void>;
  /** D1 shows the kept state. */
  projected(): Promise<void>;
  /** Forget the meeting: its storage and its alarm. */
  clear(): Promise<void>;
  setAlarm(at: number | null): Promise<void>;
}

export interface MeetingRoomOptions {
  now?: () => number;
  /** Required: a host without it would skip whiteboard effects and still report them done. */
  whiteboardEffects: MeetingWhiteboardEffects;
  /** Track outbound effects on the Durable Object's lifetime so they are not dropped after reply. */
  waitUntil?: (promise: Promise<unknown>) => void;
}

/**
 * The single writer of one open meeting's live state.
 *
 * Every change runs one at a time: load the state, step it with the pure core
 * (./step.ts), keep the new state, then write the D1 rows that differ from
 * what D1 last showed. The state is kept first, together with what D1 last
 * showed, so D1 may lag the room but never lead it: a projection lost to a
 * failure or an eviction is redone by the next commit or the alarm. A reply
 * waits for the projection, so it never promises what D1 does not yet show.
 *
 * Effects are what `plan` derives from the kept state, plus the egress start
 * an input issued. They run once D1 shows the state that called for them,
 * after the reply; each result is the next input. `plan` is idempotent, so an
 * effect lost with the instance is planned again when the alarm next wakes
 * the room.
 */
export class MeetingRoomHost {
  private readonly db: Database;
  private readonly now: () => number;
  private readonly whiteboardEffects: MeetingWhiteboardEffects;
  private readonly waitUntil: ((promise: Promise<unknown>) => void) | undefined;
  /** Undefined until loaded; null for a meeting with no state. */
  private state: MeetingState | null | undefined;
  private loadPromise: Promise<MeetingState | null> | null = null;
  /**
   * What D1 last showed while it may lag `state` (null: none of it);
   * undefined once D1 shows `state`.
   */
  private projectedFrom: MeetingState | null | undefined;
  private tail: Promise<unknown> = Promise.resolve();
  private readonly running = new Map<string, Promise<void>>();
  /** In-flight placement probes coalesced by `(from, reconnecting)` so reconnect storms probe once. */
  private readonly placementProbes = new Map<string, Promise<{ nodeId: string; from: string | null } | null>>();
  /** The alarm this instance last set; undefined until it has set one. */
  private alarmAt: number | null | undefined;

  constructor(
    private readonly env: Env,
    private readonly meetingId: string,
    private readonly storage: MeetingRoomStorage,
    options: MeetingRoomOptions,
  ) {
    this.db = createDb(env.DB);
    this.now = options.now ?? Date.now;
    this.whiteboardEffects = options.whiteboardEffects;
    this.waitUntil = options.waitUntil;
  }

  async handle(request: CoordinatorRequest): Promise<CoordinatorReply> {
    switch (request.kind) {
      case "wake":
        await this.apply(() => [{ kind: "tick" }]);
        return { kind: "ok" };
      case "join":
        return this.join(request.join, request.deadline);
      case "command":
        return this.command(request.command, request.deadline);
      case "observe":
        await this.apply((state) =>
          // A meeting that moved no longer hears from the node it left.
          state.meta.nodeId === request.nodeId ? [request.observation] : []);
        return { kind: "ok" };
      case "recorderStatus":
        return this.peek((state) => {
          if (!state || !isOpen(state)) {
            return { kind: "recorderStatus" as const, activeEgress: false, surfaceOpen: false, focus: null };
          }
          const activeEgress = Boolean(
            state.egress.op !== null
            || state.egress.egressId !== null
            || state.egress.desired !== null,
          );
          return {
            kind: "recorderStatus" as const,
            activeEgress,
            surfaceOpen: state.surface.open,
            focus: state.surface.focus
              ? { whiteboardId: state.surface.focus.whiteboardId, syncRoomId: state.surface.focus.syncRoomId }
              : null,
          };
        });
    }
  }

  /** The alarm: let time pass, then keep effects moving. */
  async alarm(): Promise<void> {
    // The runtime cleared the alarm that fired.
    this.alarmAt = undefined;
    try {
      await this.apply(() => [{ kind: "tick" }]);
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (code === "MEETING_ENDED" || code === "NOT_FOUND") return;
      logError("[meetings] Alarm failed", error);
      // Unless the failure already asked for a sooner retry.
      if (this.alarmAt == null) await this.setAlarm(this.now() + EFFECT_WATCHDOG_MS);
    }
  }

  /** Resolves once every effect started so far, and every result it led to, has settled. */
  async idle(): Promise<void> {
    // A settling commit may start the next effect, so both are re-checked
    // until neither has anything left.
    do {
      while (this.running.size > 0) await Promise.allSettled(this.running.values());
      await this.tail;
    } while (this.running.size > 0);
  }

  // ─── Requests ──────────────────────────────────────────────────────────────

  private async join(join: JoinRequest, deadline: number | undefined): Promise<JoinReply> {
    if (deadline !== undefined && this.now() > deadline) throw Errors.MEETING_BUSY();
    const newAdmissionId = generateId("MEETING_ADMISSION");
    const newAttemptId = generateId("MEETING_CONNECTION");
    const [placement, preloadedAuthority] = await Promise.all([
      this.placementFor(join),
      join.subject.kind === "user"
        ? this.readAuthorityOutsideLock(join.subject.userId, "space_membership_removed")
        : Promise.resolve(null),
    ]);

    const reply = await this.apply(async (state) => {
      const { subject, inputs } = await this.resolveSubject(
        state,
        join.subject,
        join.admissionId,
        preloadedAuthority,
      );
      inputs.push({
        kind: "join",
        subject,
        admissionId: join.admissionId,
        clientAttemptId: join.clientAttemptId,
        displayName: join.displayName,
        captionLanguage: normalizeSpeechLanguageTag(join.captionLanguage) ?? DEFAULT_SPEECH_LANGUAGE,
        replacesAttemptId: join.replacesAttemptId,
        newAdmissionId,
        newAttemptId,
        newGuestSecretHash: join.newGuestSecretHash,
        placement,
      });
      return inputs;
    }, { deadline });

    if (reply?.kind === "waiting") return reply;
    if (reply?.kind !== "admitted") throw Errors.INTERNAL();
    const { participant } = reply;
    const node = mediaNodes(this.env).get(participant.nodeId);
    if (!node) throw Errors.MEDIA_UNAVAILABLE();
    return { ...await accessFor(node, participant), newGuestAdmission: reply.newGuestAdmission };
  }

  /**
   * Where the meeting should be for this join, decided outside the room's
   * queue: placement reads node health and load from D1 and may probe a node,
   * for up to seconds when the node is down, and nothing else the meeting
   * hears should wait on that. It is decided from the node the meeting was on
   * when it looked; the join carries it, and moves the meeting only if the
   * join is let in and the meeting is still there when it commits. A meeting
   * with no state yet is where D1 has it, which is where its first commit
   * starts it.
   *
   * Every join asks, not only a rejoin that names a node it could not reach:
   * a node the minutely probe has found down is left by the next join, rather
   * than handed to every newcomer until each of them fails to reach it too.
   */
  private async placementFor(join: JoinRequest): Promise<{ nodeId: string; from: string | null } | null> {
    const seen = await this.peek((state) => (state === null ? null : { open: isOpen(state), nodeId: state.meta.nodeId }));
    if (seen && !seen.open) return null;
    const from = seen ? seen.nodeId : (await this.snapshot()).nodeId;
    const reconnecting = Boolean(join.replacesAttemptId);
    const key = `${from ?? ""}:${reconnecting ? 1 : 0}`;
    const existing = this.placementProbes.get(key);
    if (existing) return existing;
    const probe = choosePlacement(
      this.db,
      this.env,
      from,
      this.meetingId,
      new Date(this.now()),
      { reconnecting },
    )
      .then((node) => (node.id === from ? null : { nodeId: node.id, from }))
      .finally(() => {
        if (this.placementProbes.get(key) === probe) {
          this.placementProbes.delete(key);
        }
      });
    this.placementProbes.set(key, probe);
    return probe;
  }

  private async command(command: CoordinatorCommand, deadline: number | undefined): Promise<CoordinatorReply> {
    const preloadedAuthority = command.kind === "refreshAuthority"
      ? await this.readAuthorityOutsideLock(command.userId, command.reason)
      : "subject" in command && command.subject.kind === "user"
        ? await this.readAuthorityOutsideLock(command.subject.userId, "space_membership_removed")
        : null;
    const reply = await this.apply(async (state) => {
      if (command.kind === "refreshAuthority") {
        return [preloadedAuthority ?? await this.readAuthority(state.meta, command.userId, command.reason)];
      }
      if (!("subject" in command)) return [command];
      const attemptAdmission = "attemptId" in command && command.attemptId
        ? (state.attempts[command.attemptId]?.admissionId ?? state.prunedAttempts[command.attemptId]?.admissionId ?? null)
        : null;
      const attemptId = "attemptId" in command ? command.attemptId : null;
      const { subject, inputs } = await this.resolveSubject(
        state,
        command.subject,
        attemptAdmission,
        preloadedAuthority,
        attemptId,
      );
      return [...inputs, { ...command, subject }];
    }, { deadline });
    return reply ?? { kind: "ok" };
  }

  // ─── Commit ────────────────────────────────────────────────────────────────

  /**
   * Apply the inputs `build` returns as one change and resolve with the last
   * input's reply. When an input is refused, what the inputs before it did is
   * still kept, then the refusal is thrown. `release` names the running
   * effect whose result this is: its slot is freed once the result is kept,
   * so the effects this commit plans include its successor. A change whose
   * `deadline` passed while it waited its turn is refused unapplied.
   */
  private apply(
    build: (state: MeetingState) => Input[] | Promise<Input[]>,
    { release, deadline }: { release?: string; deadline?: number } = {},
  ): Promise<Reply | undefined> {
    const run = this.tail.then(() => {
      if (deadline !== undefined && this.now() > deadline) throw Errors.MEETING_BUSY();
      return this.commit(build, release);
    });
    this.tail = run.catch(() => undefined);
    return run;
  }

  /** Look at the state as the commits queued before this have left it, changing nothing. */
  private peek<T>(look: (state: MeetingState | null) => T): Promise<T> {
    const run = this.tail.then(async () => look(await this.load()));
    this.tail = run.catch(() => undefined);
    return run;
  }

  private async commit(
    build: (state: MeetingState) => Input[] | Promise<Input[]>,
    release: string | undefined,
  ): Promise<Reply | undefined> {
    const before = await this.load();
    const base = before ?? initialState(await this.snapshot(), this.now());
    const inputs = await build(base);
    const now = this.now();
    // With D1 behind, nothing settled is forgotten until it catches up.
    const { state: draft, reply, once, refusal } = applyInputs(base, inputs, now, {
      forgetSettled: this.projectedFrom === undefined,
    });

    // A request that finds the room as it was keeps nothing on disk, while
    // still keeping newer authority-read watermarks in memory for the life of
    // this instance (any eviction cancels every earlier in-flight read).
    let pendingStatements: ReturnType<typeof projectMeetingChanges> | undefined;
    if (!before || durableStateSignature(before) !== durableStateSignature(draft)) {
      if (this.projectedFrom !== undefined || !before) {
        const nextProjectedFrom = this.projectedFrom === undefined ? null : this.projectedFrom;
        await this.storage.save(draft, nextProjectedFrom);
        this.projectedFrom = nextProjectedFrom;
      } else {
        // Internal-only transitions (grant acks, presence/authority poll stamps,
        // egress poll stamps, retry bookkeeping) change no D1-projected rows.
        // Avoid writing a second full copy of state (`projectedFrom`) and
        // running a follow-up `storage.projected()` delete on every tick.
        const statements = projectMeetingChanges(this.db, before, draft, now);
        if (statements.length > 0) {
          await this.storage.save(draft, before);
          this.projectedFrom = before;
          pendingStatements = statements;
        } else {
          await this.storage.save(draft);
        }
      }
      this.state = draft;
    } else {
      this.state = draft;
    }
    if (release) this.running.delete(release);
    const state = this.state;
    // Start non-idempotent `once` effects (such as `livekit.startEgress`) before
    // `project()` so a transient D1 batch error never discards a persisted
    // `egress.op` start while leaving `egress.op` stuck in storage. Planned
    // effects depend on D1 reflecting `state` (e.g. `whiteboard.authority`) and
    // run strictly after `project()`.
    if (once.length > 0 && state.meta.phase !== "drained") {
      this.startOnce(state, once);
    }
    await this.project(now, pendingStatements);

    if (state.meta.phase === "drained") {
      await this.storage.clear();
      this.state = null;
      this.alarmAt = null;
    } else {
      this.startPlanned(state);
      await this.schedule(state, now);
    }
    if (refusal !== undefined) throw refusal;
    return reply;
  }

  /** Bring D1 up to the kept state. A failure is retried by the alarm, and the request fails. */
  private async project(
    now: number,
    precomputedStatements?: ReturnType<typeof projectMeetingChanges>,
  ): Promise<void> {
    if (this.projectedFrom === undefined) return;
    const statements = precomputedStatements ?? projectMeetingChanges(this.db, this.projectedFrom, this.state!, now);
    try {
      if (statements.length > 0) await this.db.batch(statements as [typeof statements[number], ...typeof statements]);
      await this.storage.projected();
    } catch (error) {
      await this.setAlarm(now + EFFECT_RETRY_BASE_MS);
      throw error;
    }
    this.projectedFrom = undefined;
  }

  private async load(): Promise<MeetingState | null> {
    if (this.state !== undefined) return this.state;
    this.loadPromise ??= (async () => {
      const stored = await this.storage.load();
      this.state = stored?.state ? upgradeMeetingState(stored.state) : null;
      this.projectedFrom = stored?.projectedFrom
        ? upgradeMeetingState(stored.projectedFrom)
        : stored?.projectedFrom;
      return this.state;
    })().finally(() => {
      this.loadPromise = null;
    });
    return this.loadPromise;
  }

  private async schedule(state: MeetingState, now: number): Promise<void> {
    let at = nextWakeAt(state, now);
    if (this.running.size > 0) at = Math.min(at ?? Infinity, now + EFFECT_WATCHDOG_MS);
    await this.setAlarm(at);
  }

  private async setAlarm(at: number | null): Promise<void> {
    if (at === this.alarmAt) return;
    await this.storage.setAlarm(at);
    this.alarmAt = at;
  }

  // ─── Effects ───────────────────────────────────────────────────────────────

  /**
   * Start non-idempotent `once` effects immediately: nothing plans them again,
   * so waiting for an earlier run of the same key would lose them.
   */
  private startOnce(state: MeetingState, once: readonly Effect[]): void {
    for (const effect of once) this.run(`${effect.key}#${crypto.randomUUID()}`, effect, state);
  }

  /**
   * Start what the state calls for and is not already running. Placement-scoped
   * effects are keyed by `(key, placement)` so a hanging call on an abandoned
   * node never blocks dispatch on its replacement.
   */
  private startPlanned(state: MeetingState): void {
    const currentPlacement = placementOf(state);
    const currentSuffix = currentPlacement
      ? `@${currentPlacement.nodeId}:${currentPlacement.generation}`
      : null;
    let runningRemovals = 0;
    for (const slot of this.running.keys()) {
      if (slot.startsWith("remove:") && (!currentSuffix || slot.endsWith(currentSuffix))) {
        runningRemovals += 1;
      }
    }
    for (const effect of plan(state, this.now())) {
      const slot = effectSlot(effect);
      if (this.running.has(slot)) continue;
      if (effect.kind === "livekit.remove") {
        if (runningRemovals >= MAX_CONCURRENT_REMOVALS) continue;
        runningRemovals += 1;
      }
      this.run(slot, effect, state);
    }
  }

  private run(slot: string, effect: Effect, state: MeetingState): void {
    const work: Promise<void> = this.settle(slot, effect, state).finally(() => {
      // A commit that failed before keeping the result left the slot held;
      // the effect is then planned again.
      if (this.running.get(slot) === work) this.running.delete(slot);
    });
    this.running.set(slot, work);
    this.waitUntil?.(work);
  }

  /** Run an effect and keep its result as the next input. */
  private async settle(slot: string, effect: Effect, state: MeetingState): Promise<void> {
    let result: Input;
    try {
      result = {
        kind: "effectSucceeded",
        key: effect.key,
        result: await executeEffect(effect, {
          env: this.env,
          db: this.db,
          state,
          whiteboardEffects: this.whiteboardEffects,
        }),
      };
    } catch (error) {
      logError("[meetings] Effect failed", { effect: effect.key }, error);
      result = {
        kind: "effectFailed",
        key: effect.key,
        error: error instanceof Error ? error.message : String(error),
        ...("placement" in effect && { placement: effect.placement }),
      };
    }
    // The slot is held until the commit that keeps the result frees it:
    // freed earlier, another commit in between would find the effect neither
    // running nor done and start it again; freed later, that commit would not
    // start the effect's successor (a newer grant).
    await this.apply(() => [result], { release: slot }).catch((error: unknown) => {
      const code = (error as { code?: unknown } | null)?.code;
      if (code !== "MEETING_ENDED" && code !== "NOT_FOUND") {
        logError("[meetings] Could not apply an effect's result", { effect: effect.key }, error);
      }
    });
  }

  // ─── Inputs ────────────────────────────────────────────────────────────────

  /** The meeting as D1 has it, for state created on first contact. */
  private async snapshot(): Promise<MeetingSnapshot> {
    const meeting = await this.db.query.meetings.findFirst({
      where: { id: this.meetingId },
      columns: {
        id: true,
        title: true,
        spaceId: true,
        spaceKind: true,
        allowGuests: true,
        startedByUserId: true,
        organizerUserId: true,
        startedAt: true,
        joinPolicy: true,
        recordingEnabled: true,
        transcriptionEnabled: true,
        billingPlan: true,
        status: true,
        mediaNodeId: true,
        firstJoinedAt: true,
      },
    });
    if (!meeting) throw Errors.NOT_FOUND("Meeting");
    if (meeting.status !== "open") throw Errors.MEETING_ENDED();
    const limits = getPlanLimits(meeting.billingPlan);
    return {
      meetingId: meeting.id,
      title: meeting.title,
      spaceId: meeting.spaceId,
      spaceKind: meeting.spaceKind,
      allowGuests: meeting.allowGuests,
      startedByUserId: meeting.startedByUserId,
      organizerUserId: meeting.organizerUserId,
      startedAt: meeting.startedAt.getTime(),
      joinPolicy: meeting.joinPolicy,
      maxParticipants: limits.maxParticipants,
      recordingEnabled: meeting.recordingEnabled && limits.recordingEnabled,
      transcription: meeting.transcriptionEnabled,
      maxDurationMs: limits.maxMeetingDurationMinutes === null ? null : limits.maxMeetingDurationMinutes * 60_000,
      nodeId: meeting.mediaNodeId,
      firstJoinedAt: meeting.firstJoinedAt?.getTime() ?? null,
    };
  }

  /**
   * Who is asking, and the inputs to apply before their request. A user's
   * Space authority is read outside the commit queue with `readAt` stamped
   * before the D1 read starts; the meeting keeps the newest read it applied
   * per user (`authorityReads`), and both the request and any admission it
   * creates act on that, whatever order reads arrive in.
   */
  private async resolveSubject(
    state: MeetingState,
    input: SubjectInput,
    admissionId: string | null,
    preloadedAuthority: Extract<Input, { kind: "authority" }> | null,
    attemptId: string | null = null,
  ): Promise<{ subject: Subject; inputs: Input[] }> {
    switch (input.kind) {
      case "system":
        return { subject: input, inputs: [] };
      case "user": {
        const authority = preloadedAuthority ?? await this.readAuthority(state.meta, input.userId, "space_membership_removed");
        // Read outside the commit queue, so a newer read may have been applied
        // meanwhile; the request acts on whichever is newest.
        const newest = newestAuthority(state, input.userId, authority);
        return {
          subject: { kind: "user", userId: input.userId, spaceRole: newest.spaceRole, spaceRoleReadAt: newest.readAt },
          inputs: [authority],
        };
      }
      case "guest": {
        const named = input.admissionId ?? admissionId;
        const admission = named ? state.admissions[named] : undefined;
        const secretHash = admission?.guestSecretHash
          ?? (attemptId ? state.prunedAttempts[attemptId]?.guestSecretHash : undefined);
        const verified = Boolean(
          secretHash && input.secret && await verifyGuestSecret(secretHash, input.secret),
        );
        return { subject: { kind: "guest", admissionId: named, verified }, inputs: [] };
      }
    }
  }

  /**
   * Read a user's Space authority from D1 outside `this.tail` so concurrent
   * commands in a busy meeting — including a cold-start reconnect storm — do
   * not head-of-line block behind serial D1 reads inside the commit queue.
   */
  private async readAuthorityOutsideLock(
    userId: string,
    reason: string,
  ): Promise<Extract<Input, { kind: "authority" }> | null> {
    const loaded = this.state !== undefined ? this.state : await this.load();
    const meta = loaded?.meta;
    if (!meta) return null;
    return this.readAuthority(meta, userId, reason);
  }

  /**
   * Read a user's Space authority from D1, stamping `readAt` on the room's own
   * clock before the read starts so `applyAuthority` can order it against
   * concurrent updates.
   */
  private async readAuthority(
    meta: MeetingState["meta"],
    userId: string,
    reason: string,
  ): Promise<Extract<Input, { kind: "authority" }>> {
    const readAt = this.now();
    const { spaceRole, accountDeleted } = await spaceAuthorityFor(this.db, meta, userId);
    return {
      kind: "authority",
      userId,
      spaceRole,
      ...(accountDeleted ? { accountDeleted: true } : {}),
      reason: accountDeleted ? "account_deleted" : reason,
      readAt,
    };
  }
}

function upgradeMeetingState(state: MeetingState): MeetingState {
  state.surface.pendingRevocations ??= {};
  state.surface.presentedSyncRoomIds ??= [];
  for (const admission of Object.values(state.admissions)) {
    admission.boardEditRequested ??= false;
  }
  return state;
}

function effectSlot(effect: Effect): string {
  return "placement" in effect
    ? `${effect.key}@${effect.placement.nodeId}:${effect.placement.generation}`
    : effect.key;
}

function durableStateSignature(state: MeetingState): string {
  return JSON.stringify({
    ...state,
    authorityReads: Object.fromEntries(
      Object.entries(state.authorityReads).map(([userId, entry]) => [userId, entry.spaceRole]),
    ),
    admissions: Object.fromEntries(
      Object.entries(state.admissions).map(([id, admission]) => [id, { ...admission, spaceRoleAt: 0 }]),
    ),
  });
}

async function accessFor(
  node: MediaNode,
  participant: Extract<Reply, { kind: "admitted" }>["participant"],
): Promise<Omit<Extract<JoinReply, { kind: "admitted" }>, "newGuestAdmission">> {
  const { token, expiresIn } = await createLiveKitAccess({
    apiKey: node.apiKey,
    apiSecret: node.apiSecret,
    identity: participant.identity,
    name: participant.displayName,
    roomName: liveKitMeetingRoomName(participant.meetingId),
    expiresAt: participant.tokenExpiresAt,
    attributes: {
      ...participant.grant.attributes,
      "orbmeet.caption_language": participant.captionLanguage,
    },
    canPublishSources: publishSources(participant.grant),
  });
  return { kind: "admitted", participant, token, expiresIn, serverUrl: node.url };
}
