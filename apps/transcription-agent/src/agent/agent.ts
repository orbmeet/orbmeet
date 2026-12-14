import { AutoSubscribe, defineAgent, type JobContext } from "@livekit/agents";
import {
  RemoteAudioTrack,
  RoomEvent,
  TrackSource,
  type Participant,
  type RemoteParticipant,
  type RemoteTrack,
  type RemoteTrackPublication,
  type Room,
  type TrackPublication,
} from "@livekit/rtc-node";
import { CAPTION_ATTRIBUTE, normalizeSpeechLanguage } from "@orbmeet/caption-protocol";
import { RoomServiceClient, ServerError } from "livekit-server-sdk";
import { loadAgentConfig, type AgentConfig } from "../config.js";
import { TranscriptJournal } from "../outbox/transcript-journal.js";
import { recordTranscriptionResultLoss } from "../outbox/transcription-health.js";
import { AudioSource } from "./audio-source.js";
import { CaptionPublisher } from "./caption-publisher.js";
import { deepgramSocketFactory } from "./deepgram-socket.js";
import { waitForDeparture, type PublisherPresence } from "./departure.js";
import { getPublisherJobTarget } from "./publisher-job.js";
import {
  initialAssemblerState,
  reduceTranscript,
  type TranscriptEvent,
} from "./transcript-assembler.js";
import { roomAllowsTranscription } from "@orbmeet/caption-protocol/room-transcription";
import { TranscriptionSupervisor } from "./transcription-supervisor.js";
import { logError, logInfo, logWarn } from "../log.js";

const LANGUAGE_ATTRIBUTE = CAPTION_ATTRIBUTE.language;
const PUBLISHER_WAIT_MS = 10_000;
/** How long captions already offered may take to go out when the job stops. */
const CAPTION_SHUTDOWN_GRACE_MS = 2_000;

export function waitForPublisher(
  room: Room,
  identity: string,
  timeoutMs = PUBLISHER_WAIT_MS,
): Promise<RemoteParticipant | null> {
  const present = room.remoteParticipants.get(identity);
  if (present) return Promise.resolve(present);

  return new Promise((resolve) => {
    let settled = false;
    const finish = (participant: RemoteParticipant | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      room.off(RoomEvent.ParticipantConnected, onConnected);
      room.off(RoomEvent.ParticipantDisconnected, onDisconnected);
      room.off(RoomEvent.Disconnected, onRoomDisconnected);
      resolve(participant);
    };
    const onConnected = (participant: RemoteParticipant) => {
      if (participant.identity === identity) finish(participant);
    };
    const onDisconnected = (participant: RemoteParticipant) => {
      if (participant.identity === identity) finish(null);
    };
    const onRoomDisconnected = () => finish(null);
    const timer = setTimeout(() => finish(null), timeoutMs);
    timer.unref?.();

    room.on(RoomEvent.ParticipantConnected, onConnected);
    room.on(RoomEvent.ParticipantDisconnected, onDisconnected);
    room.on(RoomEvent.Disconnected, onRoomDisconnected);
    // Close the gap between the initial lookup and listener registration.
    const connected = room.remoteParticipants.get(identity);
    if (connected) finish(connected);
  });
}

/** Ask the LiveKit server whether `identity` is in `roomName`. */
function serverPresence(config: AgentConfig, roomName: string, identity: string): PublisherPresence {
  const rooms = new RoomServiceClient(
    config.livekitUrl.replace(/^ws(s?):/, "http$1:"),
    config.livekitApiKey,
    config.livekitApiSecret,
  );
  return async () => {
    try {
      const participants = await rooms.listParticipants(roomName);
      return participants.some((participant) => participant.identity === identity);
    } catch (error) {
      // The room itself is gone: so is the publisher.
      if (error instanceof ServerError && error.status === 404) return false;
      logWarn("Could not ask LiveKit whether the publisher is still in the room", { error });
      return null;
    }
  };
}

function isMicrophone(publication: TrackPublication): boolean {
  return publication.source === TrackSource.SOURCE_MICROPHONE;
}

/**
 * Per-job graceful flush invoked from `onSessionEnd` (while the room is still
 * connected so final captions publish) with an idempotent fallback in
 * `ctx.addShutdownCallback` for abnormal teardown.
 */
const sessionFlushes = new WeakMap<JobContext, () => Promise<void>>();

/**
 * One publisher's transcription, for the life of their LiveKit session.
 *
 * The job owns four parts, each with one job of its own: the audio source
 * (the publisher's microphone, whichever track currently carries it), the
 * supervisor (one Deepgram connection at a time), the assembler (Deepgram
 * results into utterances) and two sinks. The journal is the durable record
 * and is written synchronously as each final arrives; the caption publisher is
 * the live view and never holds the journal up.
 */
export default defineAgent({
  entry: async (ctx: JobContext) => {
    const config = loadAgentConfig();
    const target = getPublisherJobTarget(ctx.job);
    if (!target) {
      ctx.shutdown("publisher job is missing its meeting or participant identity");
      return;
    }
    const { meetingId, roomName, participantIdentity } = target;
    const jobId = ctx.job.id;
    // Health status files are named by this id, which admits no other characters.
    const healthId = jobId.replace(/[^0-9A-Za-z-]/g, "-");
    logInfo("Publisher transcription job starting", { jobId, meetingId, participantIdentity });

    const journal = new TranscriptJournal(config.transcriptJournalPath);
    const source = new AudioSource();
    const captions = new CaptionPublisher({
      transport: () => ctx.agent,
      senderIdentity: participantIdentity,
    });
    let assembler = initialAssemblerState();
    const MAX_PENDING_FINALS = 200;
    const pendingFinals: Array<Parameters<typeof journal.append>[2]> = [];
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    const flushPendingFinals = (): boolean => {
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      while (pendingFinals.length > 0) {
        const next = pendingFinals[0];
        if (!next) break;
        try {
          journal.append(meetingId, participantIdentity, next);
          pendingFinals.shift();
        } catch (error) {
          logError("Transcript final retry could not be journaled yet", {
            jobId,
            segmentId: next.segmentId,
            pendingCount: pendingFinals.length,
            error,
          });
          return false;
        }
      }
      return true;
    };
    const scheduleRetryFlush = () => {
      if (retryTimer || pendingFinals.length === 0) return;
      retryTimer = setTimeout(() => {
        retryTimer = null;
        if (!flushPendingFinals()) scheduleRetryFlush();
      }, 1_000);
      retryTimer.unref?.();
    };
    const handleEvent = (event: TranscriptEvent) => {
      const step = reduceTranscript(assembler, event, jobId);
      assembler = step.state;
      if (pendingFinals.length > 0 && !flushPendingFinals()) scheduleRetryFlush();
      for (const final of step.finals) {
        if (pendingFinals.length > 0) {
          if (pendingFinals.length >= MAX_PENDING_FINALS) {
            const dropped = pendingFinals.shift();
            if (dropped) {
              recordTranscriptionResultLoss(healthId, `${dropped.segmentId}: journal buffer overflow`);
            }
          }
          pendingFinals.push(final);
          scheduleRetryFlush();
          continue;
        }
        try {
          journal.append(meetingId, participantIdentity, final);
        } catch (error) {
          // Ids only: the text is participants' speech.
          logError("Transcript final could not be journaled; buffering for retry", {
            jobId,
            segmentId: final.segmentId,
            error,
          });
          pendingFinals.push(final);
          scheduleRetryFlush();
        }
      }
      for (const caption of step.captions) captions.offer(caption);
    };
    const supervisor = new TranscriptionSupervisor({
      source,
      open: deepgramSocketFactory(config),
      language: normalizeSpeechLanguage(ctx.job.participant?.attributes[LANGUAGE_ATTRIBUTE]),
      // Until the room says otherwise, nothing is sent (roomAllowsTranscription).
      enabled: roomAllowsTranscription(ctx.room.metadata),
      onEvent: handleEvent,
      id: healthId,
    });

    const onTrackPublished = (publication: RemoteTrackPublication, participant: RemoteParticipant) => {
      if (participant.identity === participantIdentity && isMicrophone(publication)) {
        publication.setSubscribed(true);
      }
    };
    const onTrackSubscribed = (
      track: RemoteTrack,
      publication: RemoteTrackPublication,
      participant: RemoteParticipant,
    ) => {
      if (
        participant.identity !== participantIdentity ||
        !isMicrophone(publication) ||
        !(track instanceof RemoteAudioTrack) ||
        !publication.sid
      ) return;
      source.attach(track, publication.sid);
      // Transcription starts with the first microphone: a publisher who only
      // shares their screen never holds a Deepgram stream open.
      supervisor.start();
    };
    const onTrackUnsubscribed = (
      _track: RemoteTrack,
      publication: RemoteTrackPublication,
      participant: RemoteParticipant,
    ) => {
      if (participant.identity === participantIdentity && isMicrophone(publication) && publication.sid) {
        source.detach(publication.sid);
      }
    };
    const onTrackMuted = (publication: TrackPublication, participant: Participant) => {
      if (participant.identity === participantIdentity && publication.sid === source.trackSid) {
        supervisor.finalize();
      }
    };
    const onTrackUnmuted = (publication: TrackPublication, participant: Participant) => {
      if (participant.identity === participantIdentity && publication.sid === source.trackSid) {
        supervisor.cancelFinalize();
      }
    };
    // The meeting's host or co-host turns transcription on and off; the
    // coordinator writes it to the room metadata.
    const onRoomMetadataChanged = (metadata: string) => {
      supervisor.setEnabled(roomAllowsTranscription(metadata));
    };
    const onAttributesChanged = (changed: Record<string, string>, participant: Participant) => {
      if (participant.identity !== participantIdentity || !(LANGUAGE_ATTRIBUTE in changed)) return;
      supervisor.setLanguage(normalizeSpeechLanguage(participant.attributes[LANGUAGE_ATTRIBUTE]));
    };

    const departureAbort = new AbortController();
    let flushPromise: Promise<void> | null = null;
    const flushAndClose = () => {
      flushPromise ??= (async () => {
        departureAbort.abort();
        ctx.room.off(RoomEvent.TrackPublished, onTrackPublished);
        ctx.room.off(RoomEvent.TrackSubscribed, onTrackSubscribed);
        ctx.room.off(RoomEvent.TrackUnsubscribed, onTrackUnsubscribed);
        ctx.room.off(RoomEvent.TrackMuted, onTrackMuted);
        ctx.room.off(RoomEvent.TrackUnmuted, onTrackUnmuted);
        ctx.room.off(RoomEvent.ParticipantAttributesChanged, onAttributesChanged);
        ctx.room.off(RoomEvent.RoomMetadataChanged, onRoomMetadataChanged);
        // Stop listening first: Deepgram drains what was buffered and returns
        // its final results, which are journaled and offered as captions while
        // the room is still connected.
        await supervisor.close();
        handleEvent({ kind: "interrupt" });
        if (retryTimer) {
          clearTimeout(retryTimer);
          retryTimer = null;
        }
        // Final attempt to persist any finals that hit transient SQLITE_BUSY.
        if (pendingFinals.length > 0 && !flushPendingFinals()) {
          for (const lost of pendingFinals.splice(0)) {
            logError("Dropped final transcript segment during shutdown", {
              meetingId,
              participantIdentity,
              segmentId: lost.segmentId,
            });
            recordTranscriptionResultLoss(healthId, `${lost.segmentId}: journal write failed`);
          }
        }
        await captions.close(CAPTION_SHUTDOWN_GRACE_MS);
        await source.close();
        journal.close();
      })();
      return flushPromise;
    };

    ctx.room.on(RoomEvent.TrackPublished, onTrackPublished);
    ctx.room.on(RoomEvent.TrackSubscribed, onTrackSubscribed);
    ctx.room.on(RoomEvent.TrackUnsubscribed, onTrackUnsubscribed);
    ctx.room.on(RoomEvent.TrackMuted, onTrackMuted);
    ctx.room.on(RoomEvent.TrackUnmuted, onTrackUnmuted);
    ctx.room.on(RoomEvent.ParticipantAttributesChanged, onAttributesChanged);
    ctx.room.on(RoomEvent.RoomMetadataChanged, onRoomMetadataChanged);
    sessionFlushes.set(ctx, flushAndClose);
    ctx.addShutdownCallback(flushAndClose);

    // Only the publisher's microphone: every other track in the room is
    // someone else's job, and receiving it would cost media for nothing.
    await ctx.connect(undefined, AutoSubscribe.SUBSCRIBE_NONE);
    logInfo("Publisher transcription agent connected", { jobId, meetingId, participantIdentity });
    const publisher = await waitForPublisher(ctx.room, participantIdentity);
    if (!publisher) {
      ctx.shutdown("publisher left before the transcription agent connected");
      return;
    }
    supervisor.setLanguage(normalizeSpeechLanguage(publisher.attributes[LANGUAGE_ATTRIBUTE]));
    // The room's metadata is only known once connected.
    supervisor.setEnabled(roomAllowsTranscription(ctx.room.metadata));
    for (const publication of publisher.trackPublications.values()) {
      if (!isMicrophone(publication)) continue;
      if (publication.track) onTrackSubscribed(publication.track, publication, publisher);
      else publication.setSubscribed(true);
    }

    // Do not block `entry()` on `waitForDeparture`: `@livekit/agents` waits
    // for `entry()` to return before running `onSessionEnd`, so returning here
    // avoids a 15s ENTRYPOINT_SHUTDOWN_TIMEOUT stall on SIGTERM while keeping
    // the job alive until either the publisher departs or shutdown arrives.
    void waitForDeparture(ctx.room, participantIdentity, {
      checkPresence: serverPresence(config, roomName, participantIdentity),
      signal: departureAbort.signal,
    }).then((reason) => {
      if (!departureAbort.signal.aborted) ctx.shutdown(reason);
    });
  },
  onSessionEnd: async (ctx: JobContext) => {
    await sessionFlushes.get(ctx)?.();
  },
});
