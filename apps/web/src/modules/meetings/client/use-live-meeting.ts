import * as React from "react";
import { useNavigate } from "@tanstack/react-router";
import {
  ConnectionQuality,
  ConnectionState,
  RoomEvent,
  Track,
  type Participant,
} from "livekit-client";
import {
  useConnectionQuality,
  useConnectionState,
  useLocalParticipant,
  useMaybeRoomContext,
  useParticipantAttribute,
  useTracks,
} from "./livekit-react";
import { isModerationRole } from "@/modules/meetings/contract/constants";
import { PARTICIPANT_ATTRIBUTE, parseParticipantRole } from "@/modules/meetings/contract/live-state";

import {
  useLiveKitChat,
  useLiveKitConnections,
  useHandRaises,
  type ParticipantConnection,
  type LiveKitChatMessage,
  type HandRaise,
} from "@/modules/meetings/client";
import type { BackgroundMode } from "@/modules/meetings/client/media/background";
import type { MicrophoneInterruptionCause } from "@/modules/meetings/client/media/mic-channel";
import { MeetingMedia } from "@/modules/meetings/client/media/meeting-media";
import { useMeetingMediaSnapshot } from "@/modules/meetings/client/media/use-meeting-media";
import { logError } from "@/lib/logger";
import { useResponsive } from "@/lib/hooks/use-responsive";
import { useToast } from "@orbmeet/ui/react";
import { useMeetingUI } from "@/modules/meetings/client/use-meeting-ui";
import { useMeetingScreenShare } from "@/modules/meetings/client/use-meeting-screen-share";
import { useMeetingAdmissions } from "@/modules/meetings/client/use-meeting-admissions";
import { setMeetingJoinPolicy } from "@/modules/meetings/server/runtime/live.functions";

const SCREEN_SHARE_TRACK_EVENTS: RoomEvent[] = [
  RoomEvent.TrackPublished,
  RoomEvent.TrackUnpublished,
  RoomEvent.LocalTrackPublished,
  RoomEvent.LocalTrackUnpublished,
  RoomEvent.TrackSubscribed,
  RoomEvent.TrackUnsubscribed,
  RoomEvent.ParticipantDisconnected,
];
import { useMeetingRoomState, useRoomParticipants } from "@/modules/meetings/client/use-meeting-live-state";
import { CONNECTION_EVENTS } from "@/modules/meetings/client/use-livekit-connections";
import { useMeetingRecording, useMeetingStreaming } from "@/modules/meetings/client/use-egress-control";
import { useMeetingCaptions } from "@/modules/meetings/client/captions/use-meeting-captions";
import { useTrackSubscriptionFailures } from "@/modules/meetings/client/use-track-subscription-failures";
import { useMeetingLeaveEnd } from "@/modules/meetings/client/use-meeting-leave-end";
import { useMeetingTranscription } from "@/modules/meetings/client/use-meeting-transcription";
import { useSharedCountdown } from "@/modules/meetings/client/use-shared-countdown";
import { useMeetingDurationLimit } from "@/modules/meetings/client/use-meeting-duration-limit";
import { useMeetingModerators } from "@/modules/meetings/client/use-meeting-moderators";
import { useMeetingRemovals } from "@/modules/meetings/client/use-meeting-removals";
import { configureLiveKitLogging } from "@/modules/meetings/client/livekit-logging";
import type { MeetingClockSync } from "@/modules/meetings/client/meeting-clock";
import type { JoinResult } from "@/modules/meetings/contract/types";
import type { MeetingLifecycleHooks, HostPermissionRequest } from "@/modules/meetings/client/types";
import type { MeetingEntrySession } from "@/modules/meetings/client/entry/meeting-entry-session";
import type { LocalMediaIntent } from "@/modules/meetings/client/entry/local-media-intent";
import type { Room } from "livekit-client";

configureLiveKitLogging();

// Re-export types consumed by components that import from this module
export type { MeetingLifecycleHooks, HostPermissionRequest };

export interface LiveMeetingProps {
  code: string;
  joinResult: JoinResult;
  entry: MeetingEntrySession;
  /** Route-scoped media engine shared with PreJoinScreen and MeetingConnection. */
  media?: MeetingMedia;
  meetingClock: MeetingClockSync;
  isAuthenticated: boolean;
}

export interface LiveMeetingState {
  // ── Route/context props ──
  code: string;
  meetingClock: MeetingClockSync;
  recordingEnabled: boolean;
  meetingTitle: string | null;
  spaceName: string | null;
  /** The Space's transcription default, when this participant may change it. */
  spaceTranscription: { spaceId: string; on: boolean } | null;
  joinPolicy: "open" | "approval_required" | "closed";
  admissionPolicyPending: boolean;
  isEgress?: boolean;

  // ── Core lifecycle ──
  roomInstance: Room | undefined;
  mediaScope: (element: HTMLDivElement | null) => void;
  /** This connection's LiveKit identity: what media, moderation and removal act on. */
  currentIdentity: string;
  /** Who this viewer is in the conversation, across reconnects (`participantKeyOf`). */
  participantKey: string;
  currentUserName: string;
  connectionQuality: "excellent" | "good" | "poor" | "disconnected";
  disconnectMeetingNow: () => Promise<void>;

  // ── Responsive ──
  isPhone: boolean;
  isTablet: boolean;
  isLandscape: boolean;
  isNarrow: boolean;
  controlBarAutoHide: boolean;
  useBottomSheet: boolean;

  // ── Connection / auth ──
  canModerate: boolean;
  canManageMeeting: boolean;
  countdown?: ReturnType<typeof useSharedCountdown>;
  durationLimit?: ReturnType<typeof useMeetingDurationLimit>;

  // ── Connections & participants ──
  connectedParticipants: ParticipantConnection[];
  moderators?: ReturnType<typeof useMeetingModerators>;
  removals?: ReturnType<typeof useMeetingRemovals>;

  // ── Chat ──
  chatMessages: readonly LiveKitChatMessage[];
  /** Per Timeline thread, the newest time read up to; kept with the messages. */
  chatReadUpTo: Readonly<Record<string, number>>;
  markChatRead: (threadKey: string, upTo: number) => void;
  /**
   * Sends to everyone, or — with `to` — only to that one person. Anything
   * that wraps this must pass `to` on: dropping it would send a private
   * message to the whole room.
   */
  sendChatMessage: (text: string, to: { id: string; name: string } | undefined) => Promise<boolean>;

  // ── Hand raises ──
  handRaiseQueue: HandRaise[];
  isHandRaised: boolean;
  raiseHand: () => void;
  lowerHand: () => void;
  resolveHandRaise: (identity: string) => void;

  // ── Screen share (slice from useMeetingScreenShare) ──
  screenShare: ReturnType<typeof useMeetingScreenShare>;

  // ── Admissions / security ──
  handleApproveAdmission: (admissionId: string) => Promise<void>;
  handleDenyAdmission: (admissionId: string) => Promise<void>;
  handleToggleMeetingSecurity: () => Promise<void>;
  hostPermissionRequests: HostPermissionRequest[];

  // ── Recording / Streaming / Captions / Camera / Leave-End slices ──
  recording: ReturnType<typeof useMeetingRecording>;
  streaming: ReturnType<typeof useMeetingStreaming>;
  captions: ReturnType<typeof useMeetingCaptions>;
  transcription: ReturnType<typeof useMeetingTranscription>;

  // ── Track state from LiveKit ──
  hasScreenShare: boolean;
  /**
   * Who is sharing their screen: their name, or null while it is this
   * participant's own screen, or nobody's.
   */
  screenSharerName: string | null;
  isMicOn: boolean;
  isMicPending: boolean;
  handleToggleMic: () => void;
  /** Why the microphone that is on is not reaching the meeting, or null while it is. */
  micInterruption: MicrophoneInterruptionCause | null;
  /** Restart a stopped microphone from inside a click. */
  resumeMic: () => void;
  isCameraOn: boolean;
  isScreenSharing: boolean;

  // ── Connection overlay ──
  isLiveKitConnecting: boolean;
  isLiveKitReconnecting: boolean;
  connectionOverlayLabel: string;

  // ── UI state (from useMeetingUI) ──
  ui: ReturnType<typeof useMeetingUI>;

  // ── Background effect ──
  bgEffect: {
    mode: BackgroundMode;
    imagePath: string | null;
    isSupported: boolean;
    isProcessing: boolean;
    lastError: string | null;
    setBlur: () => void;
    setImage: (path: string) => void;
    clearEffect: () => void;
  };

  // ── Media device switching (slices) ──
  audioDevice: {
    audioDevices: MediaDeviceInfo[];
    currentAudioDeviceId: string | undefined;
    handleSelectAudioDevice: (deviceId: string | undefined) => Promise<void>;
    audioOutputDevices: MediaDeviceInfo[];
    currentAudioOutputDeviceId: string | undefined;
    handleSelectAudioOutputDevice: (deviceId: string | undefined) => Promise<void>;
  };
  camera: {
    videoDevices: MediaDeviceInfo[];
    currentVideoDeviceId: string | undefined;
    refreshVideoDevices: () => Promise<void>;
    handleSelectVideoDevice: (deviceId: string | undefined) => Promise<void>;
    handleToggleCamera: () => Promise<void>;
  };

  // ── Leave / End (slice) ──
  leaveEnd: ReturnType<typeof useMeetingLeaveEnd>;

  // ── Toast helper ──
  addToast: ReturnType<typeof useToast>["add"];
}

// ---------------------------------------------------------------------------
// Hook implementation
// ---------------------------------------------------------------------------

export function useLiveMeeting(
  props: LiveMeetingProps,
  lifecycleHooks?: MeetingLifecycleHooks,
): LiveMeetingState {
  const {
    code,
    joinResult,
    entry,
    media: providedMedia,
    meetingClock,
    isAuthenticated,
  } = props;

  const [fallbackMedia] = React.useState(() => (providedMedia ? null : new MeetingMedia({ code })));
  const media = providedMedia ?? (fallbackMedia as MeetingMedia);
  React.useEffect(() => {
    if (!fallbackMedia) return;
    return () => fallbackMedia.dispose();
  }, [fallbackMedia]);

  // What this connection starts from (captions language).
  const [initialIntent] = React.useState(() => requireIntent(entry));
  const recordChoice = React.useCallback(
    (choice: Partial<LocalMediaIntent>) => entry.intent.update(choice),
    [entry],
  );
  const onJoinResultUpdate = React.useCallback(
    (updates: Partial<JoinResult>) => entry.accessUpdated(updates),
    [entry],
  );
  const onCaptionLanguageConfirmed = React.useCallback(
    (language: string) => recordChoice({ captionLanguage: language }),
    [recordChoice],
  );
  const onIntentionalDisconnect = React.useCallback(() => entry.beginLeave(), [entry]);

  const navigate = useNavigate();
  const { add: addToast } = useToast();
  const {
    isPhone,
    isTablet,
    isLandscape,
    isNarrow,
    controlBarAutoHide,
    useBottomSheet,
  } = useResponsive();

  // ── Core lifecycle & unified local media ──
  const contextRoom = useMaybeRoomContext();
  const [disconnected, setDisconnected] = React.useState(false);
  const roomInstance = disconnected ? undefined : contextRoom;
  const mediaScopeRef = React.useRef<HTMLDivElement | null>(null);
  const mediaScope = React.useCallback((element: HTMLDivElement | null) => {
    mediaScopeRef.current = element;
  }, []);

  React.useEffect(() => {
    media.setCode(code);
    media.setToastHandler(addToast);
    return () => media.setToastHandler(null);
  }, [addToast, code, media]);

  const mediaSnapshot = useMeetingMediaSnapshot(media);

  const disconnectMeetingNow = React.useCallback(async () => {
    setDisconnected(true);
    await media.disconnectAndStopAll();
    const scope = mediaScopeRef.current;
    if (typeof document !== "undefined" && scope) {
      scope.querySelectorAll<HTMLVideoElement | HTMLAudioElement>("video, audio").forEach((el) => {
        if (el.srcObject instanceof MediaStream) {
          el.srcObject.getTracks().forEach((t) => t.stop());
          el.srcObject = null;
        }
      });
    }
  }, [media]);
  const { localParticipant } = useLocalParticipant();
  const currentIdentity = localParticipant.identity;
  const participantKey = joinResult.participantKey;
  const currentUserName = localParticipant.name || localParticipant.identity;
  const connectionQuality = useLocalConnectionQuality(localParticipant);

  // ── Captions ──
  const captions = useMeetingCaptions({
    roomInstance,
    meetingId: joinResult.meetingId,
    connectionId: joinResult.connectionId,
    initialCaptionLanguage: initialIntent.captionLanguage,
    onCaptionLanguageConfirmed,
  });

  // ── Live authority projection ──
  // Once LiveKit shows the coordinator's role attribute it is the authority,
  // so a revoked moderator loses controls the moment the room says so. Until
  // then the join response stands in.
  const liveRole = parseParticipantRole(
    useParticipantAttribute(PARTICIPANT_ATTRIBUTE.role, { participant: localParticipant }),
  );
  const canModerate = liveRole ? isModerationRole(liveRole) : joinResult.canModerate;
  const canManageMeeting = liveRole ? liveRole === "host" : joinResult.canManageMeeting;
  // Subscribe once to room metadata and room participants and fan out to sub-hooks.
  const roomState = useMeetingRoomState(roomInstance);
  const roomParticipants = useRoomParticipants(roomInstance, undefined, CONNECTION_EVENTS);
  const joinPolicy = roomState?.joinPolicy ?? joinResult.joinPolicy;
  // The coordinator says the meeting ended before it removes anyone, so the
  // removal that follows is never taken for a kick to rejoin from.
  const meetingEnded = roomState?.ended ?? false;
  React.useEffect(() => {
    if (meetingEnded) entry.meetingEnded();
  }, [entry, meetingEnded]);
  const [admissionPolicyPending, setAdmissionPolicyPending] = React.useState(false);

  // ── Connections, chat, hand raises, reactions ──
  const connectedParticipants = useLiveKitConnections(roomInstance, roomParticipants);

  const handleSendError = React.useCallback(() => {
    logError("[Meeting] Failed to send message");
  }, []);

  const countdown = useSharedCountdown({
    room: roomInstance,
    roomState,
    meetingId: joinResult.meetingId,
    connectionId: joinResult.connectionId,
    canControl: canModerate,
    meetingClock,
  });

  const durationLimit = useMeetingDurationLimit({
    room: roomInstance,
    roomState,
    initialEndsAtMs: joinResult.meetingEndsAtMs ?? null,
    meetingId: joinResult.meetingId,
    connectionId: joinResult.connectionId,
    meetingClock,
    addToast,
  });

  const {
    messages: chatMessages,
    remoteMessageCount: remoteChatMessageCount,
    readUpTo: chatReadUpTo,
    markRead: markChatRead,
    sendMessage: sendChatMessage,
  } = useLiveKitChat(roomInstance, entry.conversation, handleSendError);

  const {
    handRaiseQueue,
    isHandRaised,
    raiseHand,
    lowerHand,
    resolveHandRaise,
  } = useHandRaises({
    room: roomInstance,
    participants: roomParticipants,
    meetingId: joinResult.meetingId,
    connectionId: joinResult.connectionId,
    canModerate,
    serverClockOffsetMs: meetingClock.serverClockOffsetMs,
  });

  // ── Screen share ──
  const screenShare = useMeetingScreenShare({
    roomInstance,
    participants: roomParticipants,
    canModerate,
    meetingId: joinResult.meetingId,
    connectionId: joinResult.connectionId,
    addToast,
  });

  const admissions = useMeetingAdmissions({
    meetingId: joinResult.meetingId,
    managerConnectionId: joinResult.connectionId,
    canModerate,
    room: roomInstance,
    roomState,
    addToast,
  });
  const moderators = useMeetingModerators({
    meetingId: joinResult.meetingId,
    canManageMeeting,
    addToast,
  });
  const removals = useMeetingRemovals({
    meetingId: joinResult.meetingId,
    connectionId: joinResult.connectionId,
    canModerate,
    room: roomInstance,
    addToast,
  });

  const handleToggleMeetingSecurity = React.useCallback(async () => {
    if (!canManageMeeting || admissionPolicyPending) return;
    const nextJoinPolicy = joinPolicy === "approval_required" ? "open" : "approval_required";
    setAdmissionPolicyPending(true);
    try {
      const result = await setMeetingJoinPolicy({
        data: { meetingId: joinResult.meetingId, joinPolicy: nextJoinPolicy },
      });
      onJoinResultUpdate({ joinPolicy: result.joinPolicy });
      addToast({
        title: result.joinPolicy === "approval_required" ? "Approval required" : "Meeting active",
        description: result.joinPolicy === "approval_required"
          ? "New joiners now need host approval."
          : "New joiners can enter without approval.",
        data: { variant: "success" },
      });
    } catch (err) {
      logError("[Meeting] Failed to update meeting admission policy:", err);
      addToast({
        title: "Security update failed",
        description: "Could not update who needs approval to join.",
        data: { variant: "error" },
      });
    } finally {
      setAdmissionPolicyPending(false);
    }
  }, [
    addToast,
    admissionPolicyPending,
    canManageMeeting,
    joinResult.meetingId,
    joinPolicy,
    onJoinResultUpdate,
  ]);

  // ── LiveKit track state ──
  const screenShareTracks = useTracks([Track.Source.ScreenShare], {
    onlySubscribed: false,
    updateOnlyOn: SCREEN_SHARE_TRACK_EVENTS,
  });
  const hasScreenShare = screenShareTracks.length > 0;
  const remoteSharer = screenShareTracks.find((track) => !track.participant.isLocal)?.participant;
  const screenSharerName = remoteSharer ? remoteSharer.name || remoteSharer.identity : null;

  const liveKitConnectionState = useConnectionState();
  const isLiveKitConnecting = liveKitConnectionState === ConnectionState.Connecting;
  const isLiveKitReconnecting =
    liveKitConnectionState === ConnectionState.Reconnecting ||
    liveKitConnectionState === ConnectionState.SignalReconnecting;
  const connectionOverlayLabel = isLiveKitReconnecting ? "Reconnecting meeting..." : "Joining meeting...";

  const isCameraOn = mediaSnapshot.isCameraOn;
  const isScreenSharing = localParticipant.isScreenShareEnabled;
  const isMicOn = mediaSnapshot.isMicOn;

  // ── Recording ──
  const recording = useMeetingRecording({
    meetingId: joinResult.meetingId,
    recordingActive: joinResult.recordingActive ?? false,
    egressStateRevision: joinResult.egressStateRevision,
    roomInstance,
    roomState,
    addToast,
  });

  // ── Streaming ──
  const streaming = useMeetingStreaming({
    meetingId: joinResult.meetingId,
    streamingActive: joinResult.streamingActive ?? false,
    egressStateRevision: joinResult.egressStateRevision,
    roomInstance,
    roomState,
    addToast,
  });

  // ── UI state ──
  const ui = useMeetingUI({
    room: roomInstance,
    remoteChatMessageCount,
    controlBarAutoHide,
    canModerate,
    isHandRaised,
    raiseHand,
    lowerHand,
  });

  /*
   * Announce a raised hand to the people who can act on it.
   *
   * The queue recorded raises correctly, but nothing outside the queue panel
   * ever mentioned them — no toast, no tile marker, no count. A host had to
   * open the panel on a hunch to discover someone had been waiting, which in a
   * real meeting means the hand is never seen at all. The dock badge covers the
   * steady state; this covers the moment of arrival.
   */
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
      // Suppress the toast while the queue is on screen — the entry lands there
      // in the same tick, so a toast would only repeat it.
      if (ui.panel === "timeline") continue;
      addToast({
        title: `${raise.userName} raised their hand`,
        description: "It is waiting at the top of the conversation.",
      });
    }
  }, [handRaiseQueue, canModerate, ui.panel, addToast]);

  // ── Local media slices (projected from the unified MeetingMedia store) ──
  const bgEffect = React.useMemo(
    () => ({
      mode: mediaSnapshot.bgMode,
      imagePath: mediaSnapshot.bgImagePath,
      isSupported: mediaSnapshot.bgSupported,
      isProcessing: mediaSnapshot.bgProcessing,
      lastError: mediaSnapshot.bgError,
      setBlur: media.setBlur,
      setImage: media.setImage,
      clearEffect: media.clearBackground,
    }),
    [
      media,
      mediaSnapshot.bgError,
      mediaSnapshot.bgImagePath,
      mediaSnapshot.bgMode,
      mediaSnapshot.bgProcessing,
      mediaSnapshot.bgSupported,
    ],
  );

  const camera = React.useMemo(
    () => ({
      videoDevices: mediaSnapshot.videoDevices,
      currentVideoDeviceId: mediaSnapshot.selectedVideoDevice,
      refreshVideoDevices: media.refreshDevices,
      handleSelectVideoDevice: media.selectVideoDevice,
      handleToggleCamera: () => media.camera.toggle(),
    }),
    [media, mediaSnapshot.selectedVideoDevice, mediaSnapshot.videoDevices],
  );

  const audioDevice = React.useMemo(
    () => ({
      audioDevices: mediaSnapshot.audioDevices,
      currentAudioDeviceId: mediaSnapshot.selectedAudioDevice,
      handleSelectAudioDevice: media.selectAudioDevice,
      audioOutputDevices: mediaSnapshot.audioOutputDevices,
      currentAudioOutputDeviceId: mediaSnapshot.selectedAudioOutputDevice,
      handleSelectAudioOutputDevice: media.selectAudioOutputDevice,
      micTrack: mediaSnapshot.micMediaTrack,
    }),
    [
      media,
      mediaSnapshot.audioDevices,
      mediaSnapshot.audioOutputDevices,
      mediaSnapshot.micMediaTrack,
      mediaSnapshot.selectedAudioDevice,
      mediaSnapshot.selectedAudioOutputDevice,
    ],
  );

  // ── Remote track subscription failures ──
  // Surfaces + best-effort recovers when a remote participant's audio/video
  // track fails to subscribe (server-side "track not bound after timeout").
  useTrackSubscriptionFailures({ roomInstance, addToast, code });

  // ── Leave / End ──
  const leaveEnd = useMeetingLeaveEnd({
    meetingId: joinResult.meetingId,
    connectionId: joinResult.connectionId,
    admissionId: joinResult.admissionId,
    code,
    isAuthenticated,
    navigate,
    onIntentionalDisconnect,
    lifecycleHooks,
    disconnectMeetingNow,
    addToast,
  });

  // ── Derived ──
  const transcription = useMeetingTranscription({
    room: roomInstance,
    roomState,
    participants: roomParticipants,
    meetingId: joinResult.meetingId,
    connectionId: joinResult.connectionId,
    canModerate,
    initiallyOn: joinResult.transcription ?? true,
    addToast,
  });
  const hostPermissionRequests = React.useMemo(
    () => [
      ...screenShare.hostPermissionRequests,
      ...admissions.hostPermissionRequests,
      ...transcription.requests,
    ],
    [screenShare.hostPermissionRequests, admissions.hostPermissionRequests, transcription.requests],
  );

  // ---------------------------------------------------------------------------
  // Return
  // ---------------------------------------------------------------------------
  return {
    // Route/context props
    code,
    meetingClock,
    recordingEnabled: joinResult.recordingEnabled ?? false,
    meetingTitle: joinResult.meetingTitle,
    spaceName: joinResult.spaceName ?? null,
    spaceTranscription: joinResult.spaceTranscription ?? null,
    joinPolicy,
    admissionPolicyPending,

    // Core lifecycle
    roomInstance,
    mediaScope,
    currentIdentity,
    participantKey,
    currentUserName,
    connectionQuality,
    disconnectMeetingNow,

    // Responsive
    isPhone,
    isTablet,
    isLandscape,
    isNarrow,
    controlBarAutoHide,
    useBottomSheet,

    // Connection / auth
    canModerate,
    canManageMeeting,
    countdown,
    durationLimit,

    // Connections & participants
    connectedParticipants,
    moderators,
    removals,

    // Chat
    chatMessages,
    chatReadUpTo,
    markChatRead,
    sendChatMessage,

    // Hand raises
    handRaiseQueue,
    isHandRaised,
    raiseHand,
    lowerHand,
    resolveHandRaise,

    // Cohesive sub-hook slices (exposed directly, matching ui/bgEffect)
    screenShare,
    recording,
    streaming,
    captions,
    transcription,

    // Admissions / security
    handleApproveAdmission: admissions.handleApproveAdmission,
    handleDenyAdmission: admissions.handleDenyAdmission,
    handleToggleMeetingSecurity,
    hostPermissionRequests,

    // Track state from LiveKit
    hasScreenShare,
    screenSharerName,
    isMicOn,
    isMicPending: mediaSnapshot.isMicPending,
    handleToggleMic: media.toggleMic,
    micInterruption: mediaSnapshot.micInterruption,
    resumeMic: media.resumeMic,
    isCameraOn,
    isScreenSharing,

    // Connection overlay
    isLiveKitConnecting,
    isLiveKitReconnecting,
    connectionOverlayLabel,

    // UI state
    ui,

    // Audio cancellation

    // Background effect
    bgEffect,

    // Media device switching + Leave/End slices
    audioDevice,
    camera,
    leaveEnd,

    // Toast helper
    addToast,
  };
}

/**
 * The local connection's quality as the meeting shows it. LiveKit reports
 * Unknown until its first stats report, a few seconds after join; showing
 * that as poor flashed the unstable banner at everyone on entry, so the last
 * known value is held instead.
 */
function useLocalConnectionQuality(participant: Participant): LiveMeetingState["connectionQuality"] {
  const quality = useConnectionQuality(participant);
  const [known, setKnown] = React.useState(ConnectionQuality.Excellent);
  if (quality !== ConnectionQuality.Unknown && quality !== known) setKnown(quality);
  switch (known) {
    case ConnectionQuality.Excellent:
      return "excellent";
    case ConnectionQuality.Good:
      return "good";
    case ConnectionQuality.Lost:
      return "disconnected";
    default:
      return "poor";
  }
}

function requireIntent(entry: MeetingEntrySession): LocalMediaIntent {
  const intent = entry.intent.get();
  // The session records the pre-join choices before it can issue access, so
  // a mounted meeting always has them.
  if (!intent) throw new Error("A meeting connection was mounted before the participant joined");
  return intent;
}
