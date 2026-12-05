import * as React from "react";
import type { Participant, Room } from "livekit-client";
import { PARTICIPANT_ATTRIBUTE, parseScreenShareAsk } from "@/modules/meetings/contract/live-state";
import { decideScreenShare } from "@/modules/meetings/server/runtime/live.functions";
import { useRoomParticipants } from "./use-meeting-live-state";

export interface PendingScreenShareRequest {
  identity: string;
  userId: string;
  userName: string;
  requestedAt: number;
  revision: number;
}

/**
 * Screen-share requests, as the meeting's coordinator records them. A
 * request and its decision are server-written attributes, so neither is lost
 * to a reconnect on either side.
 */
export function useLiveKitScreenShare({
  room,
  participants: providedParticipants,
  meetingId,
  connectionId,
  isAdmin,
}: {
  room: Room | undefined;
  participants?: Participant[];
  meetingId: string;
  connectionId: string;
  isAdmin: boolean;
}) {
  const participants = useRoomParticipants(room, providedParticipants);
  const ownAsk = parseScreenShareAsk(room?.localParticipant.attributes[PARTICIPANT_ATTRIBUTE.screenShare]);

  // When each request was first seen here, for ordering the moderator's list.
  const [firstSeen, setFirstSeen] = React.useState<ReadonlyMap<string, number>>(new Map());
  const requesters = React.useMemo(
    () => (isAdmin
      ? participants.filter((participant) =>
          participant !== room?.localParticipant
          && parseScreenShareAsk(participant.attributes[PARTICIPANT_ATTRIBUTE.screenShare])?.state === "requested")
      : []),
    [isAdmin, participants, room],
  );
  React.useEffect(() => {
    setFirstSeen((current) => {
      if (current.size === requesters.length && requesters.every((participant) => current.has(participant.identity))) {
        return current;
      }
      const next = new Map<string, number>();
      for (const participant of requesters) {
        next.set(participant.identity, current.get(participant.identity) ?? Date.now());
      }
      return next;
    });
  }, [requesters]);

  const pendingRequests = React.useMemo<PendingScreenShareRequest[]>(
    () => requesters.map((participant) => ({
      identity: participant.identity,
      userId: participant.identity,
      userName: participant.name?.trim() || "Participant",
      requestedAt: firstSeen.get(participant.identity) ?? 0,
      revision: parseScreenShareAsk(participant.attributes[PARTICIPANT_ATTRIBUTE.screenShare])?.revision ?? 0,
    })),
    [firstSeen, requesters],
  );

  const decide = React.useCallback(async (identity: string, allow: boolean, expectedRevision?: number) => {
    const participant = room?.remoteParticipants.get(identity);
    const admissionId = participant?.attributes[PARTICIPANT_ATTRIBUTE.participant];
    if (!admissionId) throw new Error("This participant is no longer in the meeting.");
    const ask = parseScreenShareAsk(participant?.attributes[PARTICIPANT_ATTRIBUTE.screenShare]);
    await decideScreenShare({
      data: { meetingId, connectionId, admissionId, allow, revision: expectedRevision ?? ask?.revision },
    });
  }, [connectionId, meetingId, room]);

  return {
    pendingRequests,
    ownAsk,
    approveRequest: React.useCallback((identity: string, revision?: number) => decide(identity, true, revision), [decide]),
    denyRequest: React.useCallback((identity: string, revision?: number) => decide(identity, false, revision), [decide]),
  };
}
