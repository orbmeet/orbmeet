import * as React from "react";
import * as stylex from "@stylexjs/stylex";
import { useCommittedRef } from "@orbmeet/ui/react";
import {
  ConnectionQuality,
  ConnectionState,
  ParticipantEvent,
  Room,
  RoomEvent,
  Track,
  type LocalParticipant,
  type Participant,
  type RoomConnectOptions,
  type RoomOptions,
  type TrackPublication,
} from "livekit-client";
import { useRoomParticipants } from "./use-meeting-live-state";

const styles = stylex.create({
  hidden: { display: "none" },
});

export const RoomContext = React.createContext<Room | undefined>(undefined);

export function useMaybeRoomContext(): Room | undefined {
  return React.useContext(RoomContext);
}

export function useRoomContext(): Room {
  const room = React.useContext(RoomContext);
  if (!room) throw new Error("No LiveKit Room found in RoomContext");
  return room;
}

export interface TrackReference {
  participant: Participant;
  publication: TrackPublication;
  source: Track.Source;
}

export interface TrackReferenceOrPlaceholder {
  participant: Participant;
  publication?: TrackPublication;
  source: Track.Source;
}

const DEFAULT_TRACK_EVENTS: readonly RoomEvent[] = [
  RoomEvent.TrackPublished,
  RoomEvent.TrackUnpublished,
  RoomEvent.TrackSubscribed,
  RoomEvent.TrackUnsubscribed,
  RoomEvent.TrackMuted,
  RoomEvent.TrackUnmuted,
  RoomEvent.LocalTrackPublished,
  RoomEvent.LocalTrackUnpublished,
  RoomEvent.LocalTrackSubscribed,
  RoomEvent.ParticipantConnected,
  RoomEvent.ParticipantDisconnected,
  RoomEvent.ConnectionStateChanged,
];

const AUDIO_SOURCES: readonly Track.Source[] = [
  Track.Source.Microphone,
  Track.Source.ScreenShareAudio,
  Track.Source.Unknown,
];

function collectTracks(
  room: Room,
  sources: readonly Track.Source[],
  onlySubscribed: boolean,
): TrackReference[] {
  const participants: Participant[] = [room.localParticipant, ...room.remoteParticipants.values()];
  const tracks: TrackReference[] = [];
  for (const participant of participants) {
    for (const source of sources) {
      for (const publication of participant.trackPublications.values()) {
        if (publication.source === source && (!onlySubscribed || Boolean(publication.track))) {
          tracks.push({ participant, publication, source: publication.source });
        }
      }
    }
  }
  return tracks;
}

export function useConnectionState(room?: Room): ConnectionState {
  const contextRoom = useMaybeRoomContext();
  const target = room ?? contextRoom;
  if (!target) throw new Error("No LiveKit Room found in RoomContext");

  const [state, setState] = React.useState<ConnectionState>(() => target.state);

  React.useEffect(() => {
    setState(target.state);
    const onState = (next: ConnectionState) => setState(next);
    target.on(RoomEvent.ConnectionStateChanged, onState);
    return () => {
      target.off(RoomEvent.ConnectionStateChanged, onState);
    };
  }, [target]);

  return state;
}

export function useLocalParticipant(room?: Room): { localParticipant: LocalParticipant } {
  const contextRoom = useMaybeRoomContext();
  const target = room ?? contextRoom;
  if (!target) throw new Error("No LiveKit Room found in RoomContext");

  const [, setVersion] = React.useState(0);

  React.useEffect(() => {
    const bump = () => setVersion((v) => v + 1);
    const local = target.localParticipant;
    target.on(RoomEvent.ConnectionStateChanged, bump);
    local.on(ParticipantEvent.ParticipantNameChanged, bump);
    local.on(ParticipantEvent.ParticipantPermissionsChanged, bump);
    local.on(ParticipantEvent.LocalTrackPublished, bump);
    local.on(ParticipantEvent.LocalTrackUnpublished, bump);
    local.on(ParticipantEvent.TrackMuted, bump);
    local.on(ParticipantEvent.TrackUnmuted, bump);
    return () => {
      target.off(RoomEvent.ConnectionStateChanged, bump);
      local.off(ParticipantEvent.ParticipantNameChanged, bump);
      local.off(ParticipantEvent.ParticipantPermissionsChanged, bump);
      local.off(ParticipantEvent.LocalTrackPublished, bump);
      local.off(ParticipantEvent.LocalTrackUnpublished, bump);
      local.off(ParticipantEvent.TrackMuted, bump);
      local.off(ParticipantEvent.TrackUnmuted, bump);
    };
  }, [target]);

  return { localParticipant: target.localParticipant };
}

export function useParticipants(options?: {
  room?: Room;
  updateOnlyOn?: readonly RoomEvent[];
}): Participant[] {
  const contextRoom = useMaybeRoomContext();
  const target = options?.room ?? contextRoom;
  return useRoomParticipants(target, undefined, options?.updateOnlyOn);
}

export function useSpeakingParticipants(room?: Room): Participant[] {
  const contextRoom = useMaybeRoomContext();
  const target = room ?? contextRoom;
  if (!target) throw new Error("No LiveKit Room found in RoomContext");

  const [speakers, setSpeakers] = React.useState<Participant[]>(() => [...target.activeSpeakers]);

  React.useEffect(() => {
    const refresh = () => setSpeakers([...target.activeSpeakers]);
    refresh();
    target.on(RoomEvent.ActiveSpeakersChanged, refresh);
    target.on(RoomEvent.ParticipantDisconnected, refresh);
    target.on(RoomEvent.ConnectionStateChanged, refresh);
    return () => {
      target.off(RoomEvent.ActiveSpeakersChanged, refresh);
      target.off(RoomEvent.ParticipantDisconnected, refresh);
      target.off(RoomEvent.ConnectionStateChanged, refresh);
    };
  }, [target]);

  return speakers;
}

export function useIsSpeaking(participant: Participant | undefined): boolean {
  const [speaking, setSpeaking] = React.useState(() => participant?.isSpeaking ?? false);

  React.useEffect(() => {
    if (!participant) {
      setSpeaking(false);
      return;
    }
    setSpeaking(participant.isSpeaking);
    const onSpeaking = (next: boolean) => setSpeaking(next);
    participant.on(ParticipantEvent.IsSpeakingChanged, onSpeaking);
    return () => {
      participant.off(ParticipantEvent.IsSpeakingChanged, onSpeaking);
    };
  }, [participant]);

  return speaking;
}

export function useIsMuted(trackRef: {
  participant: Participant;
  source: Track.Source;
  publication?: TrackPublication;
}): boolean {
  const { participant, source, publication } = trackRef;
  const read = () => (publication ?? participant.getTrackPublication(source))?.isMuted ?? true;
  const [muted, setMuted] = React.useState(read);

  React.useEffect(() => {
    const refresh = () => setMuted((publication ?? participant.getTrackPublication(source))?.isMuted ?? true);
    refresh();
    const events = [
      ParticipantEvent.TrackMuted,
      ParticipantEvent.TrackUnmuted,
      ParticipantEvent.TrackPublished,
      ParticipantEvent.TrackUnpublished,
      ParticipantEvent.LocalTrackPublished,
      ParticipantEvent.LocalTrackUnpublished,
    ] as const;
    for (const event of events) participant.on(event, refresh);
    return () => {
      for (const event of events) participant.off(event, refresh);
    };
  }, [participant, publication, source]);

  return muted;
}

export function useParticipantAttribute(
  attributeKey: string,
  options: { participant: Participant },
): string | undefined {
  const { participant } = options;
  const [value, setValue] = React.useState<string | undefined>(() => participant.attributes[attributeKey]);

  React.useEffect(() => {
    setValue(participant.attributes[attributeKey]);
    const onAttributes = () => setValue(participant.attributes[attributeKey]);
    participant.on(ParticipantEvent.AttributesChanged, onAttributes);
    return () => {
      participant.off(ParticipantEvent.AttributesChanged, onAttributes);
    };
  }, [attributeKey, participant]);

  return value;
}

export function useConnectionQuality(participant: Participant): ConnectionQuality {
  const [quality, setQuality] = React.useState<ConnectionQuality>(() => participant.connectionQuality);

  React.useEffect(() => {
    setQuality(participant.connectionQuality);
    const onQuality = (next: ConnectionQuality) => setQuality(next);
    participant.on(ParticipantEvent.ConnectionQualityChanged, onQuality);
    return () => {
      participant.off(ParticipantEvent.ConnectionQualityChanged, onQuality);
    };
  }, [participant]);

  return quality;
}

export function useTracks(
  sources: readonly Track.Source[],
  options: {
    onlySubscribed?: boolean;
    updateOnlyOn?: readonly RoomEvent[];
    room?: Room;
  } = {},
): TrackReference[] {
  const contextRoom = useMaybeRoomContext();
  const target = options.room ?? contextRoom;
  if (!target) throw new Error("No LiveKit Room found in RoomContext");

  const onlySubscribed = options.onlySubscribed ?? true;
  const sourcesKey = sources.join(",");
  const eventsKey = options.updateOnlyOn ? options.updateOnlyOn.join(",") : "";
  const stableSources = React.useMemo(
    () => (sourcesKey ? (sourcesKey.split(",") as Track.Source[]) : []),
    [sourcesKey],
  );
  const stableEvents = React.useMemo(
    () => (eventsKey ? (eventsKey.split(",") as RoomEvent[]) : DEFAULT_TRACK_EVENTS),
    [eventsKey],
  );

  const [tracks, setTracks] = React.useState<TrackReference[]>(() =>
    collectTracks(target, stableSources, onlySubscribed),
  );

  React.useEffect(() => {
    const refresh = () => setTracks(collectTracks(target, stableSources, onlySubscribed));
    refresh();
    for (const event of stableEvents) target.on(event, refresh);
    return () => {
      for (const event of stableEvents) target.off(event, refresh);
    };
  }, [onlySubscribed, stableEvents, stableSources, target]);

  return tracks;
}

function AttachedAudioTrack({ track }: { track: NonNullable<TrackPublication["track"]> }) {
  const ref = React.useRef<HTMLAudioElement>(null);

  React.useEffect(() => {
    const el = ref.current;
    if (!el) return;
    track.attach(el);
    return () => {
      track.detach(el);
    };
  }, [track]);

  // oxlint-disable-next-line jsx-a11y/media-has-caption -- live remote meeting audio; captions are rendered in LiveCaption/MeetingTimeline
  return <audio ref={ref} autoPlay playsInline {...stylex.props(styles.hidden)} />;
}

/**
 * Attaches every subscribed remote audio track (microphone, screen-share audio,
 * or unknown audio source) to a hidden `<audio>` element.
 */
export function RoomAudioRenderer() {
  const tracks = useTracks(AUDIO_SOURCES, { onlySubscribed: true });

  return (
    <>
      {tracks.map((ref) => {
        if (ref.participant.isLocal) return null;
        if (ref.publication.kind !== Track.Kind.Audio || !ref.publication.track) return null;
        return (
          <AttachedAudioTrack
            key={`${ref.participant.identity}:${ref.publication.trackSid}`}
            track={ref.publication.track}
          />
        );
      })}
    </>
  );
}

/**
 * Lightweight passive LiveKit room connector (used by the recorder page, which
 * subscribes only and never publishes local audio/video).
 */
export function LiveKitRoom({
  serverUrl,
  token,
  options,
  connectOptions,
  onError,
  children,
  ...containerProps
}: {
  serverUrl: string;
  token: string;
  options?: RoomOptions;
  connectOptions?: RoomConnectOptions;
  onError?: (error: unknown) => void;
  children?: React.ReactNode;
} & React.HTMLAttributes<HTMLDivElement>) {
  const [room] = React.useState(() => new Room(options));
  const onErrorRef = useCommittedRef(onError);

  React.useEffect(() => {
    let active = true;
    void room.connect(serverUrl, token, connectOptions).catch((error: unknown) => {
      if (active) onErrorRef.current?.(error);
    });
    return () => {
      active = false;
      void room.disconnect();
    };
  }, [connectOptions, onErrorRef, room, serverUrl, token]);

  return (
    <RoomContext.Provider value={room}>
      <div {...containerProps}>{children}</div>
    </RoomContext.Provider>
  );
}
