// @vitest-environment jsdom
import { EventEmitter } from "node:events";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  ConnectionQuality,
  ConnectionState,
  ParticipantEvent,
  RoomEvent,
  Track,
  type Participant,
  type Room,
  type TrackPublication,
} from "livekit-client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  RoomAudioRenderer,
  RoomContext,
  useConnectionQuality,
  useConnectionState,
  useIsMuted,
  useIsSpeaking,
  useParticipantAttribute,
  useTracks,
} from "./livekit-react";
import { MeetingVideoTrack } from "./components/meeting-video-track";

let root: Root | null = null;

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
});

function makeParticipant(
  identity: string,
  opts: {
    isLocal?: boolean;
    isSpeaking?: boolean;
    attributes?: Record<string, string>;
    connectionQuality?: ConnectionQuality;
    publications?: TrackPublication[];
  } = {},
) {
  const emitter = new EventEmitter();
  const trackPublications = new Map<string, TrackPublication>(
    (opts.publications ?? []).map((pub) => [pub.trackSid, pub]),
  );
  const participant = Object.assign(emitter, {
    identity,
    name: identity,
    isLocal: opts.isLocal ?? false,
    isSpeaking: opts.isSpeaking ?? false,
    attributes: { ...opts.attributes },
    connectionQuality: opts.connectionQuality ?? ConnectionQuality.Excellent,
    trackPublications,
    getTrackPublication(source: Track.Source) {
      for (const pub of trackPublications.values()) {
        if (pub.source === source) return pub;
      }
      return undefined;
    },
  });
  return participant as unknown as Participant & EventEmitter & {
    isSpeaking: boolean;
    attributes: Record<string, string>;
    connectionQuality: ConnectionQuality;
  };
}

function makePublication(opts: {
  trackSid: string;
  source: Track.Source;
  kind: Track.Kind;
  isMuted?: boolean;
  track?: { attach: ReturnType<typeof vi.fn>; detach: ReturnType<typeof vi.fn> };
}) {
  return {
    trackSid: opts.trackSid,
    source: opts.source,
    kind: opts.kind,
    isMuted: opts.isMuted ?? false,
    track: opts.track,
  } as unknown as TrackPublication;
}

function makeRoom(local: Participant, remotes: Participant[] = []) {
  const emitter = new EventEmitter();
  const remoteParticipants = new Map(remotes.map((p) => [p.identity, p]));
  return Object.assign(emitter, {
    state: ConnectionState.Connected,
    localParticipant: local,
    remoteParticipants,
    activeSpeakers: [] as Participant[],
  }) as unknown as Room & EventEmitter & { state: ConnectionState };
}

describe("livekit-react", () => {
  it("RoomAudioRenderer attaches only remote subscribed audio tracks and detaches on unmount", () => {
    const localAttach = vi.fn();
    const localDetach = vi.fn();
    const remoteAttach = vi.fn();
    const remoteDetach = vi.fn();

    const localPub = makePublication({
      trackSid: "TR_local",
      source: Track.Source.Microphone,
      kind: Track.Kind.Audio,
      track: { attach: localAttach, detach: localDetach },
    });
    const remotePub = makePublication({
      trackSid: "TR_remote",
      source: Track.Source.Microphone,
      kind: Track.Kind.Audio,
      track: { attach: remoteAttach, detach: remoteDetach },
    });
    const remoteVideoPub = makePublication({
      trackSid: "TR_video",
      source: Track.Source.Camera,
      kind: Track.Kind.Video,
      track: { attach: vi.fn(), detach: vi.fn() },
    });

    const local = makeParticipant("self", { isLocal: true, publications: [localPub] });
    const remote = makeParticipant("alice", { publications: [remotePub, remoteVideoPub] });
    const room = makeRoom(local, [remote]);

    const container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() =>
      root!.render(
        <RoomContext.Provider value={room}>
          <RoomAudioRenderer />
        </RoomContext.Provider>,
      ),
    );

    expect(localAttach).not.toHaveBeenCalled();
    expect(remoteAttach).toHaveBeenCalledTimes(1);
    expect(container.querySelectorAll("audio")).toHaveLength(1);

    act(() => root!.unmount());
    root = null;
    expect(remoteDetach).toHaveBeenCalledTimes(1);
  });

  it("reactive participant & room hooks reflect live LiveKit events", () => {
    const micPub = makePublication({
      trackSid: "TR_mic",
      source: Track.Source.Microphone,
      kind: Track.Kind.Audio,
      isMuted: true,
    });
    const local = makeParticipant("self", {
      isLocal: true,
      isSpeaking: false,
      attributes: { role: "attendee" },
      connectionQuality: ConnectionQuality.Good,
      publications: [micPub],
    });
    const room = makeRoom(local);

    let snapshot!: {
      state: ConnectionState;
      speaking: boolean;
      muted: boolean;
      role: string | undefined;
      quality: ConnectionQuality;
      trackCount: number;
    };

    function Probe() {
      const state = useConnectionState();
      const speaking = useIsSpeaking(local);
      const muted = useIsMuted({ participant: local, source: Track.Source.Microphone });
      const role = useParticipantAttribute("role", { participant: local });
      const quality = useConnectionQuality(local);
      const tracks = useTracks([Track.Source.Microphone], { onlySubscribed: false });
      snapshot = { state, speaking, muted, role, quality, trackCount: tracks.length };
      return null;
    }

    const container = document.createElement("div");
    root = createRoot(container);
    act(() =>
      root!.render(
        <RoomContext.Provider value={room}>
          <Probe />
        </RoomContext.Provider>,
      ),
    );

    expect(snapshot).toEqual({
      state: ConnectionState.Connected,
      speaking: false,
      muted: true,
      role: "attendee",
      quality: ConnectionQuality.Good,
      trackCount: 1,
    });

    act(() => {
      room.state = ConnectionState.Reconnecting;
      room.emit(RoomEvent.ConnectionStateChanged, ConnectionState.Reconnecting);
      local.isSpeaking = true;
      local.emit(ParticipantEvent.IsSpeakingChanged, true);
      (micPub as unknown as { isMuted: boolean }).isMuted = false;
      local.emit(ParticipantEvent.TrackUnmuted, micPub);
      local.attributes = { role: "moderator" };
      local.emit(ParticipantEvent.AttributesChanged, local.attributes);
      local.connectionQuality = ConnectionQuality.Poor;
      local.emit(ParticipantEvent.ConnectionQualityChanged, ConnectionQuality.Poor);
    });

    expect(snapshot).toEqual({
      state: ConnectionState.Reconnecting,
      speaking: true,
      muted: false,
      role: "moderator",
      quality: ConnectionQuality.Poor,
      trackCount: 1,
    });
  });

  it("MeetingVideoTrack attaches and detaches the video track when subscribed later", () => {
    const attach = vi.fn();
    const detach = vi.fn();
    const videoPub = makePublication({
      trackSid: "TR_cam",
      source: Track.Source.Camera,
      kind: Track.Kind.Video,
      track: undefined,
    });
    const participant = makeParticipant("bob", { publications: [videoPub] });

    const container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() =>
      root!.render(
        <MeetingVideoTrack
          trackRef={{ participant, publication: videoPub, source: Track.Source.Camera }}
        />,
      ),
    );

    expect(attach).not.toHaveBeenCalled();

    act(() => {
      (videoPub as unknown as { track: { attach: typeof attach; detach: typeof detach } }).track = {
        attach,
        detach,
      };
      participant.emit(ParticipantEvent.TrackSubscribed, videoPub.track, videoPub);
    });

    expect(attach).toHaveBeenCalledTimes(1);
    expect(container.querySelector("video")?.hasAttribute("disablepictureinpicture")).toBe(true);

    act(() => root!.unmount());
    root = null;
    expect(detach).toHaveBeenCalledTimes(1);
  });
});
