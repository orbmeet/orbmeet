import * as React from "react";
import {
  RoomEvent,
  Track,
  type Participant,
  type Room,
  type LocalTrack,
  type LocalTrackPublication,
  type TrackPublishOptions,
} from "livekit-client";
import { logError } from "@/lib/logger";
import { getErrorMessage } from "@/lib/error-inspection";
import {
  getScreenShareCaptureOptions,
  SCREEN_SHARE_AUDIO_PUBLISH_OPTIONS,
  SCREEN_SHARE_PUBLISH_OPTIONS,
} from "./media/constraints";
import { ScreenShareCapture, type ScreenShareNotice } from "./screen-share-capture";
import { useLiveKitScreenShare } from "./use-livekit-screen-share";
import {
  requestScreenShare,
  stopScreenShare,
} from "@/modules/meetings/server/runtime/live.functions";
import type { HostPermissionRequest } from "./types";
import { useCommittedRef, type useToast } from "@orbmeet/ui/react";
import {
  canCaptureDisplay,
  getPlatformEnvironment,
  hasAmbiguousCaptureRefusal,
} from "@/lib/browser-capabilities";

type AddToast = ReturnType<typeof useToast>["add"];

const NOTICES: Record<ScreenShareNotice, Parameters<AddToast>[0]> = {
  unsupported: {
    title: "Screen sharing not available on this device",
    description: "Phones and tablets can't share their screen from a browser. Use a computer to share your screen.",
    data: { variant: "info" },
  },
  "system-denied": {
    title: "Screen recording is blocked",
    description: "Your computer isn't letting this browser record the screen. Allow it in your privacy settings (on a Mac: System Settings, Privacy & Security, Screen & System Audio Recording), then restart the browser and try again.",
    data: { variant: "error" },
  },
  "start-failed": {
    title: "Screen share failed",
    description: "Could not start screen sharing. Try again.",
    data: { variant: "error" },
  },
  "capture-failed": {
    title: "Screen share failed",
    description: "Could not capture your screen. Try again.",
    data: { variant: "error" },
  },
  "publish-failed": {
    title: "Screen share failed",
    description: "Could not start sharing your screen. Try again.",
    data: { variant: "error" },
  },
  "request-failed": {
    title: "Screen share request failed",
    description: "Could not send the request. Check your connection and try again.",
    data: { variant: "error" },
  },
  "decision-timed-out": {
    title: "Screen share request timed out",
    description: "No moderator responded. Request screen share again.",
    data: { variant: "error" },
  },
  "permission-timed-out": {
    title: "Screen share approval timed out",
    description: "The grant did not reach your browser. Request screen share again.",
    data: { variant: "error" },
  },
  refused: {
    title: "Screen sharing didn't start",
    description: "If you didn't cancel it, your browser may be set to deny screen sharing for this site. Check its website settings, then try again.",
    data: { variant: "info" },
  },
};

function hasScreenSharePublishPermission(
  participant: { permissions?: { canPublish?: boolean; canPublishSources?: number[] } } | null | undefined,
) {
  if (participant?.permissions?.canPublish === false) return false;
  return (
    participant?.permissions?.canPublishSources?.includes(
      Track.sourceToProto(Track.Source.ScreenShare),
    ) ?? false
  );
}

/**
 * Publish a set of screen-share tracks with the correct per-kind options.
 *
 * Screen-share audio is media (a video's soundtrack, slide audio), not voice,
 * so it must use the music preset (48 kbps, RED, no DTX) — distinct from the
 * video track's options. `setScreenShareEnabled(enabled, capture, publishOpts)`
 * applies a *single* `publishOpts` to every track, which would force the audio
 * track onto the speech preset. Publishing tracks individually lets each kind
 * get its intended options. This is the single source of truth used by both the
 * prepared (host-approved) and direct (immediate) screen-share start paths.
 *
 * On failure any tracks that were published are unpublished and all are stopped
 * so no orphaned `getDisplayMedia` track lingers.
 */
export async function publishScreenTracksPerKind(
  participant: {
    publishTrack: (track: LocalTrack, options?: TrackPublishOptions) => Promise<LocalTrackPublication>;
    unpublishTrack: (track: LocalTrack, stopOnUnpublish?: boolean) => void | Promise<unknown>;
  },
  tracks: LocalTrack[],
): Promise<void> {
  const published: LocalTrack[] = [];
  const videoTrack = tracks.find((t) => t.kind === Track.Kind.Video);
  let videoEndedDuringPublish = videoTrack?.mediaStreamTrack.readyState === "ended";
  const onVideoEnded = () => {
    videoEndedDuringPublish = true;
  };
  videoTrack?.mediaStreamTrack.addEventListener("ended", onVideoEnded, { once: true });

  try {
    for (const track of tracks) {
      if (videoEndedDuringPublish && track !== videoTrack) {
        track.stop();
        continue;
      }
      const options =
        track.kind === Track.Kind.Video
          ? SCREEN_SHARE_PUBLISH_OPTIONS
          : SCREEN_SHARE_AUDIO_PUBLISH_OPTIONS;
      await participant.publishTrack(track, options);
      published.push(track);

      // If the picture ended while screen-share audio was publishing, tear down
      // the orphaned audio immediately so it cannot broadcast without a Stop control.
      if (
        track.kind !== Track.Kind.Video &&
        (videoEndedDuringPublish || videoTrack?.mediaStreamTrack.readyState === "ended")
      ) {
        await participant.unpublishTrack(track, true);
        track.stop();
      }
    }
  } catch (err) {
    await Promise.allSettled(
      published.map(async (track) => {
        try {
          await participant.unpublishTrack(track, true);
        } catch {
          /* best-effort cleanup */
        }
      }),
    );
    throw err;
  } finally {
    videoTrack?.mediaStreamTrack.removeEventListener("ended", onVideoEnded);
  }
}

/**
 * One share, published as two tracks that the browser and LiveKit end one at
 * a time. The picture ending (its window closed, its display unplugged) ends
 * the share, so its sound is stopped too rather than left playing to the room
 * with no control to stop it. The sound ending alone (a loopback device reset)
 * leaves the picture showing. Only when neither is left is the share over.
 *
 * A part is over when its capture is. LiveKit also unpublishes every track to
 * publish it again after a full reconnect, and leaves the capture running for
 * that; such an unpublish is not an ending.
 */
export function settleEndedScreenSharePart(
  participant: {
    getTrackPublication: (source: Track.Source) => { track?: LocalTrack } | undefined;
    unpublishTrack: (track: LocalTrack, stopOnUnpublish?: boolean) => Promise<unknown>;
  },
  publication: { source: Track.Source; track?: LocalTrack },
  onShareOver: () => void,
): void {
  const { source } = publication;
  if (source !== Track.Source.ScreenShare && source !== Track.Source.ScreenShareAudio) return;
  if (publication.track?.mediaStreamTrack.readyState === "live") return;
  const sound = participant.getTrackPublication(Track.Source.ScreenShareAudio)?.track;
  if (source === Track.Source.ScreenShare && sound) {
    // Explicitly stop + unpublish the sibling screen-share audio track; its own
    // unpublish comes back here with nothing left, ending the share.
    void participant.unpublishTrack(sound, true).catch((error: unknown) => {
      logError("[Meeting] Failed to stop screen share sound:", error);
      if (!participant.getTrackPublication(Track.Source.ScreenShare)) {
        onShareOver();
      }
    });
    return;
  }
  if (participant.getTrackPublication(Track.Source.ScreenShare)) return;
  onShareOver();
}

function createCapture(
  room: Room | undefined,
  meetingId: string,
  connectionId: string,
  addToast: React.RefObject<AddToast>,
): ScreenShareCapture {
  const participant = () => {
    if (!room) throw new Error("Not connected to the meeting room.");
    return room.localParticipant;
  };
  const data = { meetingId, connectionId };
  return new ScreenShareCapture({
    isSharing: () => room?.localParticipant.isScreenShareEnabled ?? false,
    stopSharing: async () => {
      await participant().setScreenShareEnabled(false);
    },
    canCaptureDisplay: () => canCaptureDisplay(getPlatformEnvironment()),
    refusalIsAmbiguous: () => hasAmbiguousCaptureRefusal(getPlatformEnvironment()),
    capture: () => participant().createScreenTracks(getScreenShareCaptureOptions()),
    publish: (tracks) => publishScreenTracksPerKind(participant(), tracks),
    unpublish: async (tracks) => {
      const local = participant();
      await Promise.all(tracks.map((track) => local.unpublishTrack(track, true)));
    },
    request: () => requestScreenShare({ data }),
    withdraw: () => stopScreenShare({ data }),
    notify: (notice) => addToast.current(NOTICES[notice]),
    logError,
  });
}

export function useMeetingScreenShare({
  roomInstance,
  participants,
  canModerate,
  meetingId,
  connectionId,
  addToast,
}: {
  roomInstance: Room | undefined;
  participants?: Participant[];
  canModerate: boolean;
  meetingId: string;
  connectionId: string;
  addToast: AddToast;
}) {
  const {
    pendingRequests: screenShareRequests,
    ownAsk,
    approveRequest: approveScreenShareRequest,
    denyRequest: denyScreenShareRequest,
  } = useLiveKitScreenShare({ room: roomInstance, participants, meetingId, connectionId, isAdmin: canModerate });

  const addToastRef = useCommittedRef(addToast);
  // One capture per room connection; later props reach it through the setters
  // below. A new connection replaces it during render, React's pattern for
  // state derived from a changed prop.
  const [current, setCurrent] = React.useState(() => ({
    room: roomInstance,
    capture: createCapture(roomInstance, meetingId, connectionId, addToastRef),
  }));
  let capture = current.capture;
  if (current.room !== roomInstance) {
    capture = createCapture(roomInstance, meetingId, connectionId, addToastRef);
    setCurrent({ room: roomInstance, capture });
  }

  // Everything the capture reads is set before it starts converging on it.
  React.useEffect(() => capture.setCanModerate(canModerate), [capture, canModerate]);
  const ownAskState = ownAsk?.state ?? null;
  const ownAskRevision = ownAsk?.revision ?? null;
  React.useEffect(() => {
    capture.setAsk(ownAskState === null || ownAskRevision === null ? null : { state: ownAskState, revision: ownAskRevision });
  }, [capture, ownAskRevision, ownAskState]);
  React.useEffect(() => {
    if (!roomInstance) {
      capture.setPermission(false);
      return;
    }
    const local = roomInstance.localParticipant;
    const sync = () => capture.setPermission(hasScreenSharePublishPermission(local));
    const handlePermissionsChanged = (_previous: unknown, participant: { identity: string }) => {
      if (participant.identity === local.identity) sync();
    };
    sync();
    roomInstance.on(RoomEvent.ParticipantPermissionsChanged, handlePermissionsChanged);
    return () => {
      roomInstance.off(RoomEvent.ParticipantPermissionsChanged, handlePermissionsChanged);
    };
  }, [capture, roomInstance]);
  React.useEffect(() => {
    capture.activate();
    return () => capture.deactivate();
  }, [capture]);

  React.useEffect(() => {
    if (!roomInstance) return;
    const handleLocalTrackUnpublished = (publication: LocalTrackPublication) => {
      settleEndedScreenSharePart(roomInstance.localParticipant, publication, () => capture.giveBack());
    };
    const handleDisconnected = () => capture.disconnected();
    roomInstance.on(RoomEvent.LocalTrackUnpublished, handleLocalTrackUnpublished);
    roomInstance.on(RoomEvent.Disconnected, handleDisconnected);
    return () => {
      roomInstance.off(RoomEvent.LocalTrackUnpublished, handleLocalTrackUnpublished);
      roomInstance.off(RoomEvent.Disconnected, handleDisconnected);
    };
  }, [capture, roomInstance]);

  const snapshot = React.useSyncExternalStore(capture.subscribe, capture.getSnapshot, capture.getSnapshot);

  const [pendingDecisionIdentities, setPendingDecisionIdentities] = React.useState<Set<string>>(
    () => new Set(),
  );
  const pendingDecisionIdentitiesRef = React.useRef<Set<string>>(new Set());
  const setDecisionPending = React.useCallback((identity: string, pending: boolean) => {
    if (pending) pendingDecisionIdentitiesRef.current.add(identity);
    else pendingDecisionIdentitiesRef.current.delete(identity);
    setPendingDecisionIdentities(new Set(pendingDecisionIdentitiesRef.current));
  }, []);
  React.useEffect(() => {
    if (canModerate) return;
    pendingDecisionIdentitiesRef.current.clear();
    setPendingDecisionIdentities(new Set());
  }, [canModerate]);

  const hostPermissionRequests = React.useMemo<HostPermissionRequest[]>(
    () =>
      screenShareRequests.map((request) => ({
        kind: "screen-share" as const,
        id: `screen-${request.identity}`,
        userId: request.identity,
        userName: request.userName,
        revision: request.revision,
        decisionPending: pendingDecisionIdentities.has(request.identity),
      })),
    [pendingDecisionIdentities, screenShareRequests],
  );

  const handleToggleScreenShare = React.useCallback(
    () => (roomInstance ? capture.toggle() : Promise.resolve()),
    [capture, roomInstance],
  );

  const handleApproveScreenShare = React.useCallback(
    async (targetUserIdentity: string, revision?: number) => {
      if (pendingDecisionIdentitiesRef.current.has(targetUserIdentity)) return;
      setDecisionPending(targetUserIdentity, true);
      try {
        await approveScreenShareRequest(targetUserIdentity, revision);
      } catch (err) {
        logError("[Meeting] Failed to grant screen share:", err);
        addToast({
          title: "Screen share decision failed",
          description: getErrorMessage(err, "Could not approve this request."),
          data: { variant: "error" },
        });
      } finally {
        setDecisionPending(targetUserIdentity, false);
      }
    },
    [addToast, approveScreenShareRequest, setDecisionPending],
  );

  const handleDenyScreenShare = React.useCallback(
    async (targetUserIdentity: string, revision?: number) => {
      if (pendingDecisionIdentitiesRef.current.has(targetUserIdentity)) return;
      setDecisionPending(targetUserIdentity, true);
      try {
        await denyScreenShareRequest(targetUserIdentity, revision);
      } catch (err) {
        logError("[Meeting] Failed to revoke screen share:", err);
        addToast({
          title: "Screen share decision failed",
          description: getErrorMessage(err, "Could not deny this request."),
          data: { variant: "error" },
        });
      } finally {
        setDecisionPending(targetUserIdentity, false);
      }
    },
    [addToast, denyScreenShareRequest, setDecisionPending],
  );

  return {
    screenShareRequestState: snapshot.requestState,
    isPreparingScreenShare: snapshot.isPreparing,
    hasPreparedScreenShare: snapshot.hasPrepared,
    hasScreenSharePermission: snapshot.hasPermission,
    handleToggleScreenShare,
    handleCancelScreenShareRequest: capture.cancel,
    handleDismissScreenShareDenied: capture.dismissDenied,
    handleApproveScreenShare,
    handleDenyScreenShare,
    hostPermissionRequests,
  };
}
