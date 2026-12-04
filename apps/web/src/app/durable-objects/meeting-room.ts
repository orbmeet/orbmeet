import { DurableObject } from "cloudflare:workers";
import { withLogContext } from "@/platform/runtime/log-context";
import { rpcResultOf, type RpcResult } from "@/platform/runtime/rpc-result";
import type { CoordinatorReply, CoordinatorRequest } from "@/modules/meetings/server/runtime/api";
import type { MeetingState } from "@/modules/meetings/server/runtime/model";
import type { MeetingRoomHost } from "@/modules/meetings/server/runtime/room.server";

export type RoomResult = RpcResult<CoordinatorReply>;

const MEETING_ID_KEY = "meetingId";
const STATE_KEY = "state";
const PROJECTED_FROM_KEY = "projectedFrom";

/**
 * One open meeting, addressed by its id. The Durable Object only adapts the
 * runtime to {@link MeetingRoomHost}, which holds the logic; the host loads on
 * first use, for the same reason the Worker's server graphs do (see
 * worker-entry.ts).
 */
export class MeetingRoom extends DurableObject<Env> {
  private host: Promise<MeetingRoomHost> | null = null;

  handle(request: CoordinatorRequest): Promise<RoomResult> {
    return withLogContext({ meetingId: request.meetingId }, () =>
      rpcResultOf("meetings", async () => (await this.hostFor(request.meetingId)).handle(request)));
  }

  async alarm(): Promise<void> {
    const meetingId = await this.ctx.storage.get<string>(MEETING_ID_KEY);
    if (!meetingId) {
      await this.ctx.storage.deleteAll();
      return;
    }
    await withLogContext({ meetingId }, async () => (await this.hostFor(meetingId)).alarm());
  }

  /** Test and operator hook: resolves once running effects have settled. */
  async idle(): Promise<void> {
    if (this.host) await (await this.host).idle();
  }

  private hostFor(meetingId: string): Promise<MeetingRoomHost> {
    this.host ??= (async () => {
      const [{ MeetingRoomHost }, { meetingWhiteboardEffects }] = await Promise.all([
        import("@/modules/meetings/server/runtime/room.server"),
        import("@/app/adapters/meeting-whiteboard.server"),
      ]);
      const storage = this.ctx.storage;
      // The meeting's id is kept with its state, for the alarm: an object whose
      // meeting was refused on first contact keeps nothing at all.
      return new MeetingRoomHost(this.env, meetingId, {
        load: async () => {
          const stored = await storage.get([STATE_KEY, PROJECTED_FROM_KEY, "head", "slot:a", "slot:b"]);
          const state = stored.get(STATE_KEY) as MeetingState | undefined;
          if (state) {
            return stored.has(PROJECTED_FROM_KEY)
              ? { state, projectedFrom: stored.get(PROJECTED_FROM_KEY) as MeetingState | null }
              : { state };
          }
          // Read-compat for any live room written by the previous 2-slot layout.
          // Persist the migrated `state` key immediately so a subsequent
          // `projected()` after an unchanged commit can never delete the legacy
          // slots before `state` is durable.
          const head = stored.get("head") as { current: "a" | "b"; projectedFrom?: "a" | "b" | null } | undefined;
          if (!head) return null;
          const slotState = stored.get(`slot:${head.current}`) as MeetingState | undefined;
          if (!slotState) return null;
          const migrated: Record<string, unknown> = {
            [MEETING_ID_KEY]: meetingId,
            [STATE_KEY]: slotState,
          };
          if (head.projectedFrom === undefined) {
            await storage.put(migrated);
            await storage.delete(["head", "slot:a", "slot:b"]);
            return { state: slotState };
          }
          const projectedFrom = head.projectedFrom === null
            ? null
            : (stored.get(`slot:${head.projectedFrom}`) as MeetingState | undefined) ?? null;
          migrated[PROJECTED_FROM_KEY] = projectedFrom;
          await storage.put(migrated);
          return { state: slotState, projectedFrom };
        },
        save: async (state, projectedFrom) => {
          await storage.put({
            [MEETING_ID_KEY]: meetingId,
            [STATE_KEY]: state,
            [PROJECTED_FROM_KEY]: projectedFrom,
          });
        },
        projected: async () => {
          await storage.delete([PROJECTED_FROM_KEY, "head", "slot:a", "slot:b"]);
        },
        clear: async () => {
          await storage.deleteAlarm();
          await storage.deleteAll();
        },
        setAlarm: async (at) => {
          if (at === null) await storage.deleteAlarm();
          else await storage.setAlarm(at);
        },
      }, {
        whiteboardEffects: meetingWhiteboardEffects,
        waitUntil: (promise) => this.ctx.waitUntil(promise),
      });
    })().catch((error: unknown) => {
      // Let the next request load it again rather than keep the failure.
      this.host = null;
      throw error;
    });
    return this.host;
  }
}
