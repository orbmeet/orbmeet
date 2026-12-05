import {
  type TrackReference,
  type TrackReferenceOrPlaceholder,
  useTracks,
} from "@/modules/meetings/client/livekit-react";
import {
  byLabel,
  chainComparators,
  isLocalTrack,
  isScreenShareTrack,
  preferFlag,
  trackLabel,
} from "../participant-order";
import { RoomEvent, Track } from "livekit-client";

const VIDEO_TRACK_EVENTS: RoomEvent[] = [
  RoomEvent.TrackPublished,
  RoomEvent.TrackUnpublished,
  RoomEvent.LocalTrackPublished,
  RoomEvent.LocalTrackUnpublished,
  RoomEvent.TrackSubscribed,
  RoomEvent.TrackUnsubscribed,
  RoomEvent.TrackMuted,
  RoomEvent.TrackUnmuted,
  RoomEvent.LocalTrackSubscribed,
  RoomEvent.ParticipantDisconnected,
];

const SCREEN_SHARE_TRACK_EVENTS: RoomEvent[] = [
  RoomEvent.TrackPublished,
  RoomEvent.TrackUnpublished,
  RoomEvent.LocalTrackPublished,
  RoomEvent.LocalTrackUnpublished,
  RoomEvent.TrackSubscribed,
  RoomEvent.TrackUnsubscribed,
  RoomEvent.ParticipantDisconnected,
];

function hasTrackPublication(
  trackRef: TrackReferenceOrPlaceholder,
): trackRef is TrackReference {
  return "publication" in trackRef && trackRef.publication !== undefined;
}

function filterActiveTracks(
  tracks: TrackReferenceOrPlaceholder[],
  options: { includeScreenShare?: boolean } = {},
): TrackReference[] {
  const { includeScreenShare = true } = options;
  return tracks.filter(hasTrackPublication).filter((trackRef) => {
    if (!includeScreenShare && trackRef.source === Track.Source.ScreenShare)
      return false;
    if (trackRef.source === Track.Source.ScreenShare) return true;
    if (trackRef.publication) return !trackRef.publication.isMuted;
    return false;
  });
}

function prioritizeTracks(tracks: TrackReference[]) {
  // Screen share first, then the local user, then alphabetical.
  return [...tracks].sort(
    chainComparators<TrackReference>(
      preferFlag(isScreenShareTrack),
      preferFlag(isLocalTrack),
      byLabel(trackLabel),
    ),
  );
}

export function useActiveVideoTracks(
  options: { includeScreenShare?: boolean } = {},
) {
  const tracks = useTracks([Track.Source.Camera, Track.Source.ScreenShare], {
    onlySubscribed: false,
    updateOnlyOn: VIDEO_TRACK_EVENTS,
  });
  return prioritizeTracks(filterActiveTracks(tracks, options));
}

export function useActiveScreenShareTracks() {
  const tracks = useTracks([Track.Source.ScreenShare], {
    onlySubscribed: false,
    updateOnlyOn: SCREEN_SHARE_TRACK_EVENTS,
  });
  return prioritizeTracks(filterActiveTracks(tracks));
}


export type VideoTrackRef = TrackReference;
export function getTrackRenderKey(track: VideoTrackRef) {
  return (
    track.publication?.trackSid ||
    `${track.participant.identity}-${track.source}`
  );
}
