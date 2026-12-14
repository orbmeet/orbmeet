import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { SyncedWhiteboardHandle } from "@orbmeet/whiteboard-client/react";
import {
  MAX_ASSISTANT_SCREENSHOT_LENGTH,
  MAX_ASSISTANT_SELECTED_IDS,
  orbLiveKitPacketSchema,
  privateAudience,
  WHITEBOARD_ORB_PATH,
  type AssistantAudience,
  type AssistantAudienceRequest,
  type AssistantEntry,
  type AssistantRun,
  type OrbLiveKitPacket,
} from "@orbmeet/whiteboard-core/assistant";
import { elementPlainText, pageElements } from "@orbmeet/whiteboard-core/document";
import { DataPacket_Kind, RoomEvent, type RemoteParticipant, type Room } from "livekit-client";
import * as v from "valibot";
import { ReceiverRateLimiter } from "@/lib/receiver-rate-limiter";
import type { MeetingAssistant } from "@/modules/meetings/client/orb";
import { decodeBoundedPacket, encodeBoundedPacket } from "@/modules/meetings/client/use-livekit-chat";
import { LIVEKIT_TOPICS } from "@/modules/meetings/contract/constants";
import { participantKeyOfAttributes } from "@/modules/meetings/contract/live-state";

const ORB_PACKET_MAX_BYTES = 24 * 1024;
export const MAX_ORB_ENTRIES = 200;
const ORB_RUN_STALE_MS = 90_000;
const ORB_RUN_SWEEP_MS = 15_000;

function isAudienceVisibleTo(
  audience: AssistantAudience | undefined,
  selfKey: string,
  senderKey?: string,
): boolean {
  if (!audience || audience.kind === "room") return true;
  if (!audience.members.includes(selfKey)) return false;
  // A private packet relayed by a peer must actually include that peer.
  if (senderKey !== undefined && !audience.members.includes(senderKey)) return false;
  return true;
}

function mergeEntriesById(
  prev: AssistantEntry[],
  incoming: readonly AssistantEntry[],
): AssistantEntry[] {
  if (incoming.length === 0) return prev;
  const seen = new Set(prev.map((e) => e.id));
  const toAdd = incoming.filter((e) => !seen.has(e.id));
  if (toAdd.length === 0) return prev;
  const merged = [...prev, ...toAdd];
  return merged.length > MAX_ORB_ENTRIES ? merged.slice(merged.length - MAX_ORB_ENTRIES) : merged;
}

export type ParsedPeerOrbEvent =
  | { type: "entries"; entries: AssistantEntry[] }
  | { type: "run"; run: AssistantRun; done: boolean };

/**
 * Validate and authenticate an incoming LiveKit Orb packet.
 *
 * Sender identity and display name always come from the LiveKit participant
 * rather than the untrusted JSON payload, timestamps use the local clock,
 * IDs are namespaced by sender to prevent cross-sender collisions, and
 * peer-relayed entries are marked `relayed: true` so they are never fed back
 * into another participant's LLM prompt context.
 */
export function parsePeerOrbPacket(
  rawText: string,
  sender: { key: string; name: string },
  selfKey: string,
  now = Date.now(),
): ParsedPeerOrbEvent | null {
  let raw: unknown;
  try {
    raw = JSON.parse(rawText);
  } catch {
    return null;
  }
  const parsed = v.safeParse(orbLiveKitPacketSchema, raw);
  if (!parsed.success) return null;
  const msg: OrbLiveKitPacket = parsed.output;
  const senderName = sender.name.trim() || "Participant";

  if (msg.type === "orb.entries") {
    const visible: AssistantEntry[] = [];
    for (const entry of msg.entries) {
      if (!isAudienceVisibleTo(entry.audience, selfKey, sender.key)) continue;
      const scopedId = `${sender.key}:${entry.id}`;
      if (entry.kind === "prompt") {
        // Prompts must come from the claimed author; overwrite with verified LiveKit sender.
        if (entry.authorId !== sender.key) continue;
        visible.push({
          ...entry,
          id: scopedId,
          at: now,
          author: senderName,
          authorId: sender.key,
          relayed: true,
        });
      } else {
        visible.push({
          ...entry,
          id: scopedId,
          at: now,
          relayed: true,
        });
      }
    }
    return visible.length > 0 ? { type: "entries", entries: visible } : null;
  }

  if (!isAudienceVisibleTo(msg.run.audience, selfKey, sender.key)) return null;
  // A peer may only start or finish runs they own.
  if (msg.run.requesterUserId !== sender.key) return null;
  return {
    type: "run",
    done: Boolean(msg.done),
    run: {
      ...msg.run,
      id: `${sender.key}:${msg.run.id}`,
      requesterUserId: sender.key,
      requesterName: senderName,
      startedAt: now,
    },
  };
}

function resolveParticipantKey(
  room: Room | null,
  fallbackUserId: string,
): string {
  const fromAttrs = participantKeyOfAttributes(room?.localParticipant.attributes);
  return fromAttrs || fallbackUserId;
}

function resolveParticipantName(
  room: Room | null,
  fallbackUserName: string,
): string {
  return room?.localParticipant.name?.trim() || fallbackUserName || "You";
}

export interface UseMeetingOrbParams {
  boardRef: RefObject<SyncedWhiteboardHandle | null>;
  whiteboardId: string;
  getToken: () => string;
  fallbackUserId: string;
  fallbackUserName: string;
  room: Room | null;
  aiEnabled: boolean;
  live: boolean;
  canMutate: boolean;
  initialEntries?: readonly AssistantEntry[];
}

/**
 * Owns Orb's client-side meeting protocol: Worker `/api/whiteboard/orb` calls,
 * cancellation/abort handling, authenticated LiveKit peer relay keyed on stable
 * participant keys, disconnect cleanup, and stale-run recovery.
 */
export function useMeetingOrb({
  boardRef,
  whiteboardId,
  getToken,
  fallbackUserId,
  fallbackUserName,
  room,
  aiEnabled,
  live,
  canMutate,
  initialEntries,
}: UseMeetingOrbParams): MeetingAssistant {
  const [entries, setEntries] = useState<AssistantEntry[]>(() =>
    initialEntries ? [...initialEntries].slice(-MAX_ORB_ENTRIES) : [],
  );
  const [runs, setRuns] = useState<AssistantRun[]>([]);
  const [selfKey, setSelfKey] = useState(() => resolveParticipantKey(room, fallbackUserId));
  const [selfName, setSelfName] = useState(() => resolveParticipantName(room, fallbackUserName));

  const receiverLimiter = useMemo(() => new ReceiverRateLimiter(12, 5_000, 200), []);
  const activeControllersRef = useRef(new Map<string, { controller: AbortController; run: AssistantRun; audience: AssistantAudience }>());

  // Track stable participant key across LiveKit attribute updates and room swaps.
  useEffect(() => {
    const syncIdentity = () => {
      setSelfKey(resolveParticipantKey(room, fallbackUserId));
      setSelfName(resolveParticipantName(room, fallbackUserName));
    };
    syncIdentity();
    if (!room) return;
    room.on(RoomEvent.Connected, syncIdentity);
    room.on(RoomEvent.ParticipantAttributesChanged, syncIdentity);
    room.on(RoomEvent.ParticipantNameChanged, syncIdentity);
    return () => {
      room.off(RoomEvent.Connected, syncIdentity);
      room.off(RoomEvent.ParticipantAttributesChanged, syncIdentity);
      room.off(RoomEvent.ParticipantNameChanged, syncIdentity);
    };
  }, [room, fallbackUserId, fallbackUserName]);

  const broadcastOrbPacket = useCallback(
    (packet: OrbLiveKitPacket, audience: AssistantAudience) => {
      if (!room) return;
      // 1-person private Orb threads never leave this browser.
      if (audience.kind === "private" && audience.members.length < 2) return;
      const bytes = encodeBoundedPacket(JSON.stringify(packet), ORB_PACKET_MAX_BYTES);
      if (!bytes) return;

      let destinationIdentities: string[] | undefined;
      if (audience.kind === "private") {
        const targetKeys = new Set(audience.members.filter((m) => m !== selfKey));
        if (targetKeys.size === 0) return;
        destinationIdentities = [...room.remoteParticipants.values()]
          .filter((participant) => {
            const key = participantKeyOfAttributes(participant.attributes);
            return key !== null && targetKeys.has(key);
          })
          .map((participant) => participant.identity);
        if (destinationIdentities.length === 0) return;
      }

      void room.localParticipant
        .publishData(bytes, {
          reliable: true,
          topic: LIVEKIT_TOPICS.ORB,
          ...(destinationIdentities ? { destinationIdentities } : {}),
        })
        .catch(() => undefined);
    },
    [room, selfKey],
  );

  // Receive validated, sender-authenticated Orb packets and clear runs if a requester leaves.
  useEffect(() => {
    if (!room) return;
    const onData = (
      payload: Uint8Array,
      participant?: RemoteParticipant,
      kind?: DataPacket_Kind,
      topic?: string,
    ) => {
      if (topic !== LIVEKIT_TOPICS.ORB) return;
      if (kind !== undefined && kind !== DataPacket_Kind.RELIABLE) return;
      const senderIdentity = participant?.identity;
      if (!senderIdentity) return;
      const senderKey = participantKeyOfAttributes(participant.attributes);
      if (!senderKey) return;
      if (!receiverLimiter.shouldAllow(senderKey)) return;

      const text = decodeBoundedPacket(payload, ORB_PACKET_MAX_BYTES);
      if (text === null) return;
      const event = parsePeerOrbPacket(
        text,
        { key: senderKey, name: participant.name ?? "" },
        selfKey,
      );
      if (!event) return;

      if (event.type === "entries") {
        setEntries((prev) => mergeEntriesById(prev, event.entries));
      } else if (event.done) {
        setRuns((prev) => prev.filter((r) => r.id !== event.run.id));
      } else {
        setRuns((prev) => (prev.some((r) => r.id === event.run.id) ? prev : [...prev, event.run]));
      }
    };

    const onParticipantDisconnected = (participant: RemoteParticipant) => {
      const departedKey = participantKeyOfAttributes(participant.attributes);
      if (!departedKey) return;
      // Only clear if the participant has no remaining overlapping connection in the room.
      const stillPresent = [...room.remoteParticipants.values()].some(
        (other) =>
          other.identity !== participant.identity
          && participantKeyOfAttributes(other.attributes) === departedKey,
      );
      if (stillPresent) return;
      setRuns((prev) => prev.filter((r) => r.requesterUserId !== departedKey));
    };

    room.on(RoomEvent.DataReceived, onData);
    room.on(RoomEvent.ParticipantDisconnected, onParticipantDisconnected);
    return () => {
      room.off(RoomEvent.DataReceived, onData);
      room.off(RoomEvent.ParticipantDisconnected, onParticipantDisconnected);
    };
  }, [room, selfKey, receiverLimiter]);

  // Expire orphaned remote runs if a peer vanished without a disconnect event.
  useEffect(() => {
    if (runs.length === 0) return;
    const timer = window.setInterval(() => {
      const cutoff = Date.now() - ORB_RUN_STALE_MS;
      setRuns((prev) =>
        prev.filter((r) => activeControllersRef.current.has(r.id) || (r.startedAt ?? 0) > cutoff),
      );
    }, ORB_RUN_SWEEP_MS);
    return () => window.clearInterval(timer);
  }, [runs.length]);

  const broadcastOrbPacketRef = useRef(broadcastOrbPacket);
  useEffect(() => {
    broadcastOrbPacketRef.current = broadcastOrbPacket;
  }, [broadcastOrbPacket]);

  // Abort in-flight requests and notify peers ONLY if the whiteboard truly unmounts mid-run.
  useEffect(() => {
    const controllers = activeControllersRef.current;
    return () => {
      for (const { controller, run, audience } of controllers.values()) {
        controller.abort();
        broadcastOrbPacketRef.current({ type: "orb.run", run, done: true }, audience);
      }
      controllers.clear();
    };
  }, []);

  const cancelRun = useCallback(
    (runId: string) => {
      const active = activeControllersRef.current.get(runId);
      if (active) {
        activeControllersRef.current.delete(runId);
        active.controller.abort();
        broadcastOrbPacket({ type: "orb.run", run: active.run, done: true }, active.audience);
      }
      setRuns((prev) => prev.filter((r) => r.id !== runId));
    },
    [broadcastOrbPacket],
  );

  const askOrb = useCallback(
    async (
      text: string,
      options?: { audience?: AssistantAudienceRequest; said?: string },
    ): Promise<string | null> => {
      const handle = boardRef.current;
      if (!handle) return "Whiteboard is not ready yet.";
      const pageId = handle.controller.ui.activePageId;
      const runId = `run_${crypto.randomUUID().slice(0, 10)}`;
      const audience: AssistantAudience =
        options?.audience?.kind === "private"
          ? privateAudience(
              options.audience.members ?? [
                selfKey,
                ...(options.audience.with ? [options.audience.with] : []),
              ],
            )
          : { kind: "room" };
      const canDraw = handle.controller.canMutate && audience.kind === "room";

      const now = Date.now();
      const promptEntry: AssistantEntry = {
        id: `p_${runId}`,
        kind: "prompt",
        at: now,
        author: selfName,
        authorId: selfKey,
        text,
        audience,
      };
      const run: AssistantRun = {
        id: runId,
        requesterUserId: selfKey,
        requesterName: selfName,
        audience,
        status: "thinking",
        startedAt: now,
      };
      const controller = new AbortController();
      activeControllersRef.current.set(runId, { controller, run, audience });

      setEntries((prev) => mergeEntriesById(prev, [promptEntry]));
      setRuns((prev) => [...prev, run]);
      broadcastOrbPacket({ type: "orb.entries", entries: [promptEntry] }, audience);
      broadcastOrbPacket({ type: "orb.run", run }, audience);

      try {
        const rawScreenshot = await handle.capturePagePng(pageId).catch(() => null);
        if (controller.signal.aborted) return null;
        const screenshot =
          rawScreenshot && rawScreenshot.length <= MAX_ASSISTANT_SCREENSHOT_LENGTH
            ? rawScreenshot
            : null;
        const doc = handle.getDocument();
        const activePage = doc.pages.find((p) => p.id === pageId);
        const selectedSet = handle.controller.ui.selectedIds;
        const selectedIds = [...selectedSet].slice(0, MAX_ASSISTANT_SELECTED_IDS);
        const els = pageElements(doc, pageId);
        const topZIndex = els.at(-1)?.zIndex;
        const pageContext = els
          .slice(0, 60)
          .map((el) => {
            const label = elementPlainText(el).replace(/\s+/g, " ").slice(0, 160);
            const tag = selectedSet.has(el.id) ? "[SELECTED] " : "";
            const kind = el.type === "shape" ? `shape:${el.kind}` : el.type;
            return `${tag}${kind} (${Math.round(el.x)},${Math.round(el.y)},${Math.round(el.w)}x${Math.round(el.h)})${label ? `: ${label}` : ""}`;
          })
          .join("\n")
          .slice(0, 14_000);

        const res = await fetch(WHITEBOARD_ORB_PATH, {
          method: "POST",
          signal: controller.signal,
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${getToken()}`,
          },
          body: JSON.stringify({
            whiteboardId,
            text,
            pageId,
            selectedIds,
            ...(pageContext ? { pageContext } : {}),
            ...(topZIndex ? { topZIndex } : {}),
            ...(activePage ? { pageWidth: activePage.width, pageHeight: activePage.height } : {}),
            audience,
            said: options?.said,
            ...(screenshot ? { pageScreenshotDataUrl: screenshot } : {}),
            canDraw,
          }),
        });
        if (controller.signal.aborted) return null;
        if (!res.ok) {
          const errBody = (await res.json().catch(() => ({}))) as { error?: string };
          throw new Error(errBody.error ?? `Orb failed (${res.status})`);
        }
        const data = await res.json<{
          reply: string;
          pageId: string;
          createdIds: string[];
          drawError?: string;
        }>();
        if (controller.signal.aborted) return null;

        const nextEntries: AssistantEntry[] = [];
        if (data.createdIds.length > 0) {
          nextEntries.push({
            id: `t_${runId}`,
            kind: "tool",
            at: Date.now(),
            label: `Added ${data.createdIds.length} item${data.createdIds.length === 1 ? "" : "s"} to board`,
            status: "done",
            pageId: data.pageId,
            created: data.createdIds,
            audience,
          });
        }
        if (data.drawError) {
          nextEntries.push({
            id: `d_${runId}`,
            kind: "notice",
            at: Date.now(),
            text: data.drawError,
            audience,
          });
        }
        nextEntries.push({
          id: `r_${runId}`,
          kind: "reply",
          at: Date.now(),
          text: data.reply,
          done: true,
          audience,
        });
        setEntries((prev) => mergeEntriesById(prev, nextEntries));
        broadcastOrbPacket({ type: "orb.entries", entries: nextEntries }, audience);
        return null;
      } catch (error) {
        if (controller.signal.aborted) return null;
        const message = error instanceof Error ? error.message : "Orb request failed";
        const noticeEntry: AssistantEntry = {
          id: `e_${runId}`,
          kind: "notice",
          at: Date.now(),
          text: message,
          audience,
        };
        setEntries((prev) => mergeEntriesById(prev, [noticeEntry]));
        broadcastOrbPacket({ type: "orb.entries", entries: [noticeEntry] }, audience);
        return message;
      } finally {
        const stillOwned = activeControllersRef.current.delete(runId);
        setRuns((prev) => prev.filter((r) => r.id !== runId));
        if (stillOwned) {
          broadcastOrbPacket({ type: "orb.run", run, done: true }, audience);
        }
      }
    },
    [boardRef, broadcastOrbPacket, getToken, selfKey, selfName, whiteboardId],
  );

  return useMemo<MeetingAssistant>(
    () => ({
      available: aiEnabled,
      live,
      canDraw: live && canMutate,
      entries,
      runs,
      prompt: askOrb,
      cancel: cancelRun,
      mayCancel: (run) => run.requesterUserId === selfKey,
      showShapes: (pageId, ids) => boardRef.current?.focusElements(pageId, ids),
      removeShapes: (ids) => {
        const ok = boardRef.current?.controller.dispatchOp({
          op: "element.delete",
          elementIds: [...ids],
        });
        return ok ? null : "Could not remove items from board";
      },
    }),
    [aiEnabled, live, canMutate, entries, runs, askOrb, cancelRun, selfKey, boardRef],
  );
}
