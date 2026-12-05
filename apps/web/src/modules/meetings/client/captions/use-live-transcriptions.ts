import { useEffect, useMemo, useSyncExternalStore } from "react";
import {
  CAPTION_TOPIC,
  MAX_CAPTION_TEXT_LENGTH,
  parseCaptionStreamAttributes,
} from "@orbmeet/caption-protocol";
import {
  Track,
  type Participant,
  type Room,
  type TextStreamReader,
} from "livekit-client";
import { ReceiverRateLimiter } from "@/lib/receiver-rate-limiter";
import {
  emptyCaptionBoard,
  nextCaptionExpiry,
  reduceCaptionBoard,
  type CaptionBoardEvent,
  type CaptionBoardState,
  type CaptionTranscriptEntry,
} from "./board";
import { participantKeyOfAttributes } from "@/modules/meetings/contract/live-state";

const EMPTY_CAPTION_ENTRIES: readonly CaptionTranscriptEntry[] = [];
const NOOP_SUBSCRIBE = () => () => {};

/**
 * External store for live transcriptions so 10–30 Hz interim Deepgram updates
 * re-render only the leaf caption/timeline components that are actually
 * mounted and displaying speech — never `useLiveMeeting`, `LiveMeetingLayout`,
 * or the whiteboard.
 */
export interface CaptionTranscriptStore {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => readonly CaptionTranscriptEntry[];
  hasInterim: () => boolean;
}

export type CaptionTranscriptSource =
  | readonly CaptionTranscriptEntry[]
  | CaptionTranscriptStore;

function isCaptionStore(source: CaptionTranscriptSource): source is CaptionTranscriptStore {
  return !Array.isArray(source);
}

export function readCaptionEntries(source: CaptionTranscriptSource): readonly CaptionTranscriptEntry[] {
  return isCaptionStore(source) ? source.getSnapshot() : source;
}

export function useCaptionEntries(
  source: CaptionTranscriptSource,
  enabled = true,
): readonly CaptionTranscriptEntry[] {
  const subscribe = enabled && isCaptionStore(source) ? source.subscribe : NOOP_SUBSCRIBE;
  const getSnapshot = () =>
    !enabled ? EMPTY_CAPTION_ENTRIES : isCaptionStore(source) ? source.getSnapshot() : source;
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useHasInterimCaption(
  source: boolean | CaptionTranscriptSource,
  enabled = true,
): boolean {
  const isStore = typeof source !== "boolean" && isCaptionStore(source);
  const subscribe = enabled && isStore ? source.subscribe : NOOP_SUBSCRIBE;
  const getSnapshot = () => {
    if (!enabled) return false;
    if (typeof source === "boolean") return source;
    return isCaptionStore(source)
      ? source.hasInterim()
      : source.some((entry) => !entry.isFinal);
  };
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export interface ValidatedCaptionStream {
  speaker: Participant;
}

function findParticipantForTrack(room: Room, trackId: string): Participant | null {
  const participants: Participant[] = [
    room.localParticipant,
    ...room.remoteParticipants.values(),
  ];
  return participants.find((participant) => {
    const publication = participant.getTrackPublication(Track.Source.Microphone);
    return publication?.trackSid === trackId;
  }) ?? null;
}

/**
 * Resolve a caption stream to its speaker: the sender, and only when the
 * microphone the caption names is theirs.
 *
 * LiveKit asserts a stream's sender, except that an agent may publish on
 * someone's behalf, which is how the transcription agent sends captions. So
 * a participant can only ever caption their own microphone.
 */
export function validateCaptionStream(
  room: Room,
  caption: { trackId: string; participantIdentity: string; isFinal?: boolean },
): ValidatedCaptionStream | null {
  const speaker = findParticipantForTrack(room, caption.trackId);
  if (speaker?.identity === caption.participantIdentity) return { speaker };
  if (speaker) return null;

  // A microphone republish replaces the publication SID before the old
  // transcriber's interrupted final can arrive. The sender is still the
  // speaker, so fall back to them when the retired track is no longer present.
  if (!caption.isFinal) return null;
  const participant = [room.localParticipant, ...room.remoteParticipants.values()]
    .find((candidate) => candidate.identity === caption.participantIdentity);
  return participant ? { speaker: participant } : null;
}

/**
 * Read a caption stream's text, giving up (null) once it outgrows a caption.
 * A text stream has no size limit of its own, and anyone can open one on this
 * topic. An empty result is meaningful: a final with no text withdraws its
 * segment.
 */
export async function readBoundedCaption(reader: TextStreamReader): Promise<string | null> {
  // A UTF-16 code unit is at most 3 bytes of UTF-8.
  if (reader.info.size !== undefined && reader.info.size > MAX_CAPTION_TEXT_LENGTH * 3) return null;
  let text = "";
  for await (const chunk of reader) {
    text += chunk;
    if (text.length > MAX_CAPTION_TEXT_LENGTH) return null;
  }
  return text.trim();
}

function createCaptionTranscriptController() {
  let board: CaptionBoardState = emptyCaptionBoard();
  let hasInterimCached = false;
  let expiryTimer: ReturnType<typeof setTimeout> | null = null;
  const listeners = new Set<() => void>();

  const clearExpiry = () => {
    if (expiryTimer !== null) {
      clearTimeout(expiryTimer);
      expiryTimer = null;
    }
  };

  const scheduleExpiry = () => {
    clearExpiry();
    const expiresAt = nextCaptionExpiry(board);
    if (expiresAt === null) return;
    expiryTimer = setTimeout(
      () => {
        expiryTimer = null;
        dispatch({ type: "expire", now: Date.now() });
      },
      Math.max(0, expiresAt - Date.now()) + 10,
    );
  };

  const dispatch = (event: CaptionBoardEvent) => {
    const next = reduceCaptionBoard(board, event);
    if (next === board) return;
    board = next;
    hasInterimCached = board.transcript.some((entry) => !entry.isFinal);
    scheduleExpiry();
    for (const listener of listeners) listener();
  };

  const store: CaptionTranscriptStore = {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => board.transcript,
    hasInterim: () => hasInterimCached,
  };

  return { store, dispatch, clearExpiry };
}

/**
 * Receives server-generated Deepgram transcripts as LiveKit transcription
 * streams (`lk.transcription`), publishing updates to a stable external store
 * so callers holding the store do not re-render on every interim caption.
 */
export function useLiveTranscriptionsStore({ room }: { room: Room | undefined }): CaptionTranscriptStore {
  const controller = useMemo(() => createCaptionTranscriptController(), []);

  // Budget spent before a stream is read, keyed on the sender LiveKit asserts.
  // Interim updates, the bulk of the traffic, get a smaller share of it, so a
  // burst of them cannot starve the finals. The interim budget is checked
  // first: an interim it refuses must not also spend the shared budget.
  const streamLimiter = useMemo(() => new ReceiverRateLimiter(60, 1_000), []);
  const interimLimiter = useMemo(() => new ReceiverRateLimiter(30, 1_000), []);

  useEffect(() => {
    if (!room) return;
    let active = true;
    room.registerTextStreamHandler(CAPTION_TOPIC, (reader, { identity }) => {
      const caption = parseCaptionStreamAttributes(reader.info.attributes);
      if (
        !caption ||
        (!caption.isFinal && !interimLimiter.shouldAllow(identity)) ||
        !streamLimiter.shouldAllow(identity)
      ) {
        return;
      }
      void readBoundedCaption(reader).then((text) => {
        if (!active || text === null) return;
        const validated = validateCaptionStream(room, {
          trackId: caption.trackId,
          participantIdentity: identity,
          isFinal: caption.isFinal,
        });
        if (!validated) return;
        controller.dispatch({
          type: "caption",
          update: {
            segmentId: caption.segmentId,
            revision: caption.revision,
            // Who spoke across their reconnects; a connection without a key
            // (none is expected to speak) is still shown, as itself.
            participant: participantKeyOfAttributes(validated.speaker.attributes) ?? validated.speaker.identity,
            userName: validated.speaker.name?.trim() || "Participant",
            text,
            isFinal: caption.isFinal,
            receivedAt: Date.now(),
          },
        });
      }, () => undefined);
    });
    return () => {
      active = false;
      room.unregisterTextStreamHandler(CAPTION_TOPIC);
      controller.clearExpiry();
      controller.dispatch({ type: "clear" });
    };
  }, [controller, interimLimiter, room, streamLimiter]);

  return controller.store;
}

/**
 * Convenience wrapper returning reactive transcript entries directly.
 */
export function useLiveTranscriptions({ room }: { room: Room | undefined }) {
  const store = useLiveTranscriptionsStore({ room });
  return useCaptionEntries(store);
}
