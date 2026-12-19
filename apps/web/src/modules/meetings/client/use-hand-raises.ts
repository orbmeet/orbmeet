import * as React from "react";
import { useCommittedRef, type useToast } from "@orbmeet/ui/react";
import type { Participant, Room } from "livekit-client";
import { logError } from "@/lib/logger";
import { PARTICIPANT_ATTRIBUTE, parseRaisedHand } from "@/modules/meetings/contract/live-state";
import {
  lowerHand as lowerHandRpc,
  raiseHand as raiseHandRpc,
  resolveHandRaise as resolveHandRaiseRpc,
} from "@/modules/meetings/server/runtime/live.functions";
import { useRoomParticipants } from "./use-meeting-live-state";

export interface HandRaise {
  /** The participant's identity; what the queue's actions take. */
  userId: string;
  userName: string;
  raisedAt: number;
  nonce: string;
  /** Already raised when this client started watching, rather than raised now. */
  replayed: boolean;
}

/**
 * Raised hands, as the meeting's coordinator records them. Each participant's
 * hand is a server-written attribute, so a hand raised or resolved while
 * anyone was reconnecting is still right when they return.
 */
export function useHandRaises({
  room,
  participants: providedParticipants,
  meetingId,
  connectionId,
  canModerate,
  serverClockOffsetMs,
}: {
  room: Room | undefined;
  participants?: Participant[];
  meetingId: string;
  connectionId: string;
  canModerate: boolean;
  /** Hands are stamped by the server, so they are compared in its time. */
  serverClockOffsetMs: number;
}) {
  const participants = useRoomParticipants(room, providedParticipants);
  // When this participant began watching hands, in the server's time: hands
  // raised before then are already waiting, not news. It starts over when a
  // participant is promoted, so a promotion does not replay every hand.
  const serverNow = () => Date.now() + serverClockOffsetMs;
  const [watchingSince, setWatchingSince] = React.useState<number | null>(
    () => (canModerate ? serverNow() : null),
  );
  if (canModerate && watchingSince === null) setWatchingSince(serverNow());
  if (!canModerate && watchingSince !== null) setWatchingSince(null);
  const [localPending, setLocalPending] = React.useState<boolean | null>(null);
  const handQueueRef = React.useRef<Promise<void>>(Promise.resolve());
  const handCallIdRef = React.useRef(0);

  const local = room?.localParticipant;
  const localHand = parseRaisedHand(local?.attributes[PARTICIPANT_ATTRIBUTE.hand]);
  const localHandRaisedRef = useCommittedRef(localHand !== null);
  // The attribute confirms a toggle a moment after the request returns.
  const isHandRaised = localPending ?? localHand !== null;
  React.useEffect(() => setLocalPending(null), [localHand?.raiseId]);

  const handRaiseQueue = React.useMemo<HandRaise[]>(() => {
    if (!canModerate) return [];
    return participants
      .flatMap((participant) => {
        if (participant === room?.localParticipant) return [];
        const hand = parseRaisedHand(participant.attributes[PARTICIPANT_ATTRIBUTE.hand]);
        if (!hand) return [];
        return [{
          userId: participant.identity,
          userName: participant.name?.trim() || "Participant",
          raisedAt: hand.raisedAt,
          nonce: hand.raiseId,
          replayed: watchingSince === null || hand.raisedAt < watchingSince,
        }];
      })
      .sort((a, b) => a.raisedAt - b.raisedAt || a.userId.localeCompare(b.userId));
  }, [canModerate, participants, room, watchingSince]);

  const setHand = React.useCallback((raised: boolean) => {
    const callId = ++handCallIdRef.current;
    setLocalPending(raised);
    handQueueRef.current = handQueueRef.current.then(async () => {
      if (callId !== handCallIdRef.current) return;
      try {
        await (raised ? raiseHandRpc : lowerHandRpc)({ data: { meetingId, connectionId } });
        // If the server already agreed with `raised` (e.g. a no-op toggle),
        // `localHand?.raiseId` will not change, so clear optimistic state here.
        if (callId === handCallIdRef.current && localHandRaisedRef.current === raised) {
          setLocalPending(null);
        }
      } catch (error) {
        if (callId === handCallIdRef.current) setLocalPending(null);
        logError("[Meeting] Hand raise failed:", error);
      }
    });
    return handQueueRef.current;
  }, [connectionId, localHandRaisedRef, meetingId]);

  const resolve = React.useCallback(async (identity: string, raiseId?: string) => {
    const admissionId = room?.remoteParticipants.get(identity)?.attributes[PARTICIPANT_ATTRIBUTE.participant];
    if (!admissionId) return;
    try {
      await resolveHandRaiseRpc({
        data: {
          meetingId,
          connectionId,
          admissionId,
          ...(raiseId !== undefined ? { raiseId } : {}),
        },
      });
    } catch (error) {
      logError("[Meeting] Resolving a raised hand failed:", error);
    }
  }, [connectionId, meetingId, room]);

  return {
    handRaiseQueue,
    isHandRaised,
    raiseHand: React.useCallback(() => void setHand(true), [setHand]),
    lowerHand: React.useCallback(() => void setHand(false), [setHand]),
    resolveHandRaise: React.useCallback(
      (identity: string, raiseId?: string) => void resolve(identity, raiseId),
      [resolve],
    ),
  };
}

/**
 * Announces newly raised hands to moderators with a toast, suppressed only when
 * the room conversation (where the raised-hands queue renders) is already open.
 */
export function useRaisedHandAnnouncements({
  canModerate,
  handRaiseQueue,
  suppressToasts,
  addToast,
}: {
  canModerate: boolean;
  handRaiseQueue: readonly HandRaise[];
  suppressToasts: boolean;
  addToast: ReturnType<typeof useToast>["add"];
}) {
  // Raises already announced, never forgotten: every raise has its own id, so
  // raising again is news, while a hand that only vanished and came back —
  // LiveKit drops and re-adds everyone in a full reconnect — is not.
  const announcedRaisesRef = React.useRef<Set<string>>(new Set());
  React.useEffect(() => {
    if (!canModerate) return;
    const seen = announcedRaisesRef.current;

    for (const raise of handRaiseQueue) {
      if (seen.has(raise.nonce)) continue;
      seen.add(raise.nonce);
      // Sync replies reconstruct existing participant-owned state when a
      // moderator joins or is promoted. The queue badge is sufficient for
      // that snapshot; treating every replay as a new event causes a toast
      // storm proportional to the number of waiting hands.
      if (raise.replayed) continue;
      // Suppress the toast only while the room queue itself is on screen —
      // viewing a DM or Orb thread hides RaisedHands, so the moderator still
      // needs the notification.
      if (suppressToasts) continue;
      addToast({
        title: `${raise.userName} raised their hand`,
        description: "It is waiting at the top of the conversation.",
      });
    }
  }, [handRaiseQueue, canModerate, suppressToasts, addToast]);
}
