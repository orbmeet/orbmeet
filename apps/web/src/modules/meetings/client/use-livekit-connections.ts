import { useMemo } from "react";
import type { Participant, Room } from "livekit-client";
import { ParticipantKind, RoomEvent } from "livekit-client";
import { isGuestIdentity, type MeetingRole } from "@/modules/meetings/contract/constants";
import {
  PARTICIPANT_ATTRIBUTE,
  parseBoardEditRequest,
  parseParticipantRole,
  participantKeyOfAttributes,
} from "@/modules/meetings/contract/live-state";
import { useRoomParticipants } from "./use-meeting-live-state";

/**
 * Connections state for a participant. `role` is the privilege axis
 * (host|moderator|attendee); `isGuest` is the orthogonal auth axis.
 */
export interface ParticipantConnection {
  /** This connection's LiveKit identity: what media, moderation and removal act on. */
  identity: string;
  /** Who they are across reconnects: what the conversation names them by. */
  participantKey: string;
  userName: string;
  role: MeetingRole;
  isGuest: boolean;
  canEditBoard?: boolean;
  boardEditRequested?: boolean;
  joinedAt: number;
  isActive: boolean;
  isCameraEnabled?: boolean;
  isMicrophoneEnabled?: boolean;
}

/** What a connection shows: who is here, their role, and their camera and microphone. */
/** What changes a participant's name, role, or which of their tracks are on. */
export const CONNECTION_EVENTS = [
  RoomEvent.ParticipantActive,
  RoomEvent.ParticipantAttributesChanged,
  RoomEvent.ParticipantNameChanged,
  RoomEvent.TrackMuted,
  RoomEvent.TrackUnmuted,
  RoomEvent.TrackPublished,
  RoomEvent.TrackUnpublished,
  RoomEvent.LocalTrackPublished,
  RoomEvent.LocalTrackUnpublished,
];

function toConnection(participant: Participant): ParticipantConnection {
  const identity = participant.identity || "";
  const name = participant.name?.trim() || "";
  return {
    identity,
    participantKey: participantKeyOfAttributes(participant.attributes) ?? identity,
    userName: name || identity || "Unknown",
    role: parseParticipantRole(participant.attributes[PARTICIPANT_ATTRIBUTE.role]) ?? "attendee",
    isGuest: isGuestIdentity(identity),
    canEditBoard: participant.attributes[PARTICIPANT_ATTRIBUTE.boardEdit] === "1",
    boardEditRequested: parseBoardEditRequest(participant.attributes[PARTICIPANT_ATTRIBUTE.boardEditRequest]),
    joinedAt: participant.joinedAt?.getTime() ?? 0,
    isActive: participant.isActive,
    isCameraEnabled: participant.isCameraEnabled,
    isMicrophoneEnabled: participant.isMicrophoneEnabled,
  };
}

/** The meeting's people, local first; agents and recorders are left out. */
export function useLiveKitConnections(
  room: Room | undefined,
  providedParticipants?: Participant[],
): ParticipantConnection[] {
  const participants = useRoomParticipants(room, providedParticipants, CONNECTION_EVENTS);
  return useMemo(
    () => participants.filter((p) => p.kind === ParticipantKind.STANDARD).map(toConnection),
    [participants],
  );
}
