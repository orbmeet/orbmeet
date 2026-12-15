/**
 * The meeting state LiveKit shows every participant, written only by the
 * meeting's coordinator (tokens never grant `canUpdateOwnMetadata`). LiveKit
 * stores both and replays them to late joiners and returning participants, so
 * no client ever reconstructs them from messages.
 *
 * - Participant attributes: one participant's role, raised hand,
 *   screen-share request, request to open the board and request to stop
 *   transcription.
 * - Room metadata: recording/streaming, transcription, the countdown, the join
 *   policy, the shared whiteboard surface, and a version moderators refetch
 *   the waiting list on.
 */

import { whiteboardGrantPrincipalKey } from "@orbmeet/whiteboard-core/whiteboard-grant-principal";
import { MEETING_ROLES, type MeetingRole } from "./constants";
import { roomAllowsTranscription } from "@orbmeet/caption-protocol/room-transcription";

export const PARTICIPANT_ATTRIBUTE = {
  /** The participant's admission id: what moderator decisions name. */
  participant: "orbmeet.participant",
  /** The participant's {@link participantKeyOf key}: what the meeting's conversation names them by. */
  key: "orbmeet.key",
  role: "orbmeet.role",
  /** `<raiseId>:<raisedAt ms>`, or empty. */
  hand: "orbmeet.hand",
  /** `requested`, `granted`, or empty. Only attendees carry it. */
  screenShare: "orbmeet.screenshare",
  /** `requested` while an attendee asks for the board to open, else empty. */
  board: "orbmeet.board",
  /** `1` while an attendee has been granted edit access to the meeting's boards, else empty. */
  boardEdit: "orbmeet.board_edit",
  /** `requested` while an attendee asks for edit access to the meeting's boards, else empty. */
  boardEditRequest: "orbmeet.board_edit_req",
  /** `requested` while an attendee asks for transcription to stop, else empty. */
  transcriptionStop: "orbmeet.transcription_stop",
  captionLanguage: "orbmeet.caption_language",
} as const;

/**
 * Who someone is in a meeting, across their reconnects, tabs and devices: a
 * signed-in user is their account, a guest their admission. Chat threads,
 * Orb's conversations and who said what are keyed by it. A LiveKit identity is
 * one connection's, new on every rejoin, and a conversation keyed by it splits
 * whenever someone reconnects.
 *
 * The same key the board's grant principal names (`user:<id>`,
 * `guest_admission:<id>`), so a private thread holds both the two people's
 * messages and what Orb answered them.
 */
export function participantKeyOf(participant: { userId: string | null; admissionId: string }): string {
  return whiteboardGrantPrincipalKey(
    participant.userId
      ? { type: "user", id: participant.userId }
      : { type: "guest_admission", id: participant.admissionId },
  );
}

/** A LiveKit participant's key, as the coordinator set it; null for agents and recorders. */
export function participantKeyOfAttributes(attributes: Readonly<Record<string, string>> | undefined): string | null {
  return attributes?.[PARTICIPANT_ATTRIBUTE.key] || null;
}

export interface MeetingRoomState {
  /** Grows with every change; an older state is ignored. */
  version: number;
  /**
   * The meeting is over. Written before anyone is removed, so a participant
   * the end removes knows it is the end and does not ask to join again.
   */
  ended: boolean;
  joinPolicy: "open" | "approval_required" | "closed";
  /** Whether speech is being sent to Deepgram for captions, the transcript and the summary. */
  transcription: boolean;
  egressMode: "recording" | "streaming" | null;
  egressRevision: number;
  egressTransition: "started" | "stopped" | "failed" | "sync";
  /** `endsAt` is in the server's clock. */
  countdown: { endsAt: number | null; version: number };
  admissionsVersion: number;
  surface: MeetingSurfaceState;
  /** When a duration-limited meeting ends, in the server's clock; null when unlimited, undefined if absent from older metadata. */
  endsAt?: number | null;
}

/**
 * The shared whiteboard surface: whether it is open for everyone and which
 * board it presents. `revision` versions both together.
 */
export interface MeetingSurfaceState {
  open: boolean;
  /** The presented whiteboard, kept while closed; null before the first. */
  whiteboardId: string | null;
  revision: number;
  /** The revision it was last opened for everyone at. */
  openRevision: number;
}

/**
 * A whiteboard a meeting presents: its use in this meeting and its sync room.
 * What a request to show a board on the surface names.
 */
export interface SurfaceFocus {
  usageId: string;
  whiteboardId: string;
  syncRoomId: string;
}

export const CLOSED_MEETING_SURFACE: MeetingSurfaceState = {
  open: false,
  whiteboardId: null,
  revision: 0,
  openRevision: 0,
};

export function parseMeetingRoomState(metadata: string | undefined): MeetingRoomState | null {
  if (!metadata) return null;
  try {
    const value = JSON.parse(metadata) as Partial<MeetingRoomState>;
    if (!Number.isSafeInteger(value.version)) return null;
    // Metadata written before the surface joined it reads as closed, and
    // before transcription could be turned off, as on: what the agent reads.
    return {
      ...value,
      ended: value.ended === true,
      transcription: roomAllowsTranscription(metadata),
      surface: parseSurface(value.surface),
      endsAt:
        typeof value.endsAt === "number" && Number.isSafeInteger(value.endsAt)
          ? value.endsAt
          : value.endsAt === null
            ? null
            : undefined,
    } as MeetingRoomState;
  } catch {
    return null;
  }
}

function parseSurface(value: unknown): MeetingSurfaceState {
  const surface = value as Partial<MeetingSurfaceState> | null | undefined;
  if (
    !surface ||
    typeof surface.open !== "boolean" ||
    !Number.isSafeInteger(surface.revision) ||
    !Number.isSafeInteger(surface.openRevision) ||
    (surface.whiteboardId !== null && typeof surface.whiteboardId !== "string")
  ) {
    return CLOSED_MEETING_SURFACE;
  }
  return {
    open: surface.open,
    whiteboardId: surface.whiteboardId,
    revision: surface.revision as number,
    openRevision: surface.openRevision as number,
  };
}

/** The role the coordinator wrote, or null before LiveKit has shown it. */
export function parseParticipantRole(value: string | undefined): MeetingRole | null {
  return (MEETING_ROLES as readonly string[]).includes(value ?? "") ? value as MeetingRole : null;
}

export interface RaisedHand {
  raiseId: string;
  raisedAt: number;
}

export function formatRaisedHand(hand: RaisedHand | null): string {
  return hand ? `${hand.raiseId}:${hand.raisedAt}` : "";
}

export function parseRaisedHand(value: string | undefined): RaisedHand | null {
  if (!value) return null;
  const separator = value.lastIndexOf(":");
  const raisedAt = Number(value.slice(separator + 1));
  if (separator <= 0 || !Number.isFinite(raisedAt)) return null;
  return { raiseId: value.slice(0, separator), raisedAt };
}

export type ScreenShareState = "none" | "requested" | "granted" | "declined";

/**
 * An attendee's screen-share standing, as the room last wrote it. The revision
 * rises with every change, so a report older than one already seen is dropped,
 * and a refusal is stated rather than guessed from a request disappearing.
 */
export interface ScreenShareAsk {
  state: ScreenShareState;
  revision: number;
}

/** Revision 0 is an attendee who has never asked: nothing to report. */
export function formatScreenShareAsk(state: ScreenShareState, revision: number): string {
  return revision === 0 ? "" : `${state}:${revision}`;
}

export function parseScreenShareAsk(value: string | undefined): ScreenShareAsk | null {
  const match = /^(none|requested|granted|declined):(\d+)$/.exec(value ?? "");
  return match ? { state: match[1] as ScreenShareState, revision: Number(match[2]) } : null;
}

/** Whether a participant's attributes carry a request to open the board. */
export function parseBoardRequest(value: string | undefined): boolean {
  return value === "requested";
}

/** Whether a participant's attributes carry a request to edit the board. */
export function parseBoardEditRequest(value: string | undefined): boolean {
  return value === "requested";
}

export function parseTranscriptionStopRequest(value: string | undefined): boolean {
  return value === "requested";
}
