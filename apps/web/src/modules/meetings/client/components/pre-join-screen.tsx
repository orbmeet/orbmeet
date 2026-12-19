import * as React from "react";
import { isKey } from "@orbmeet/ui/keyboard";
import { Avatar, BottomSheet, BrandMark, Button, useCommittedRef } from "@orbmeet/ui/react";
import { spinner as spinnerRing } from "@orbmeet/ui/styles/animations";
import { focus, layout, motion, pressable } from "@orbmeet/ui/styles/atoms";
import * as stylex from "@stylexjs/stylex";
import { CameraOff, Mic, MicOff, Settings2, Sparkles, Video } from "lucide-react";
import { useCopyToClipboard } from "@/lib/hooks/use-copy-to-clipboard";
import { formatInstant } from "@/lib/time-zone";
import {
  loadSavedSpokenLanguage,
  pickSpeechLanguage,
  saveSpokenLanguage,
  SPEECH_LANGUAGE_OPTIONS,
  speechLanguageDisplayName,
} from "@/modules/meetings/client/captions/languages";
import { BackgroundEffectPicker } from "@/modules/meetings/client/components/background-effect-picker";
import { CopyLinkButton } from "@/modules/meetings/client/components/meeting-identity";
import { useRotationRepaintRef } from "@/modules/meetings/client/components/meeting-video-track";
import { PreJoinCaptionRow } from "@/modules/meetings/client/components/pre-join-caption-row";
import { PreJoinDeviceForm, PreJoinDeviceNotice } from "@/modules/meetings/client/components/pre-join-device-form";
import {
  loadStoredMeetingDisplayName,
  saveStoredMeetingDisplayName,
} from "@/modules/meetings/client/display-name-storage";
import type { MeetingWaitingReason } from "@/modules/meetings/client/entry/join-outcome";
import { selectedDeviceLabel } from "@/modules/meetings/client/media/devices";
import type { MeetingMedia } from "@/modules/meetings/client/media/meeting-media";
import { usePreJoinMedia } from "@/modules/meetings/client/media/use-meeting-media";
import { videoTrack } from "@/modules/meetings/client/meeting-styles";
import { getDevicePickerPlaceholder, getToggleBlockedReason } from "@/modules/meetings/client/pre-join-device-status";
import type { PreJoinSubmission } from "@/modules/meetings/client/types";
import { ADMISSION_PENDING_TTL_MS, SCHEDULED_MEETING_EARLY_JOIN_MS } from "@/modules/meetings/contract/constants";
import { PreJoinHardwareStrip, PreviewToggle } from "./pre-join-hardware-strip";
import { preJoinStyles as styles } from "./pre-join-styles";

export interface PreJoinScreenProps {
  meetingCode?: string;
  meetingTitle?: string;
  spaceName?: string | null;
  /** Whose personal room this is, for a meeting with neither title nor Space. */
  hostName?: string | null;
  waitingForHost?: boolean;
  waitingReason?: MeetingWaitingReason | null;
  waitingRequestId?: string | null;
  /** Local-clock epoch ms when the current approval request expires on the server. */
  waitingExpiresAtMs?: number | null;
  /** True when no occurrence is currently open for this link. */
  noOpenMeeting?: boolean;
  /** Whether this principal is allowed to open the occurrence. */
  canStartMeeting?: boolean;
  /**
   * Whether you are in this meeting right now on another tab or device.
   * Joining here moves you, and the screen says so before you press it.
   */
  alreadyInMeeting?: boolean;
  scheduledStartsAt?: string | null;
  scheduledTimeZone?: string | null;
  scheduledNotOpenYet?: boolean;
  /** True once the user clicked join and the admission request is in flight. */
  isJoining?: boolean;
  /** Authenticated user — name is pre-filled and locked (non-editable). */
  user?: { name: string };
  onJoin: (submission: PreJoinSubmission) => void;
  /** Runs synchronously inside the Join click handler to unlock audio/session. */
  onPrepareJoin?: (submission: PreJoinSubmission) => void;
  /** Device/caption changes made while waiting in the lobby or while joining. */
  onWaitingSettingsChange?: (submission: PreJoinSubmission) => void;
  /** Fires when a scheduled meeting's early-join window opens while the user is on pre-join. */
  onScheduledWindowOpen?: () => void;
  /** Route-scoped media engine shared with MeetingConnection and LiveMeeting. */
  media?: MeetingMedia;
}

/**
 * The screen between "I have a link" and "I am in the meeting".
 *
 * On a phone this has to fit in one viewport. The previous version could not:
 * it nested `min-h-[calc(100dvh-56px)]` inside a `min-h-[100dvh]` parent *below*
 * a header, which made the page taller than the screen by construction — on
 * every device — and then centred content that was already overflowing, so the
 * camera preview was scrolled out of reach before you ever saw it.
 *
 * The layout here is a viewport-minimum column instead: header and footer take
 * what they need and the preview absorbs the slack at normal text sizes. If
 * browser zoom or large accessibility text makes the controls taller than the
 * viewport, the document can scroll instead of clipping the join action. That forces a
 * useful editorial decision — only the three things you actually decide before
 * joining stay on screen (your name, camera on/off, mic on/off, and the join
 * button). Device pickers are real but secondary, so on phones they move into a
 * settings sheet; from `sm:` up there is room for them beside the preview and
 * they are shown inline.
 *
 * One tree, switched by CSS rather than by a JS breakpoint, so there is no
 * first-paint flash between layouts.
 */
/* oxlint-disable react/immutability, react/refs -- oxlint 1.85 still reports the device controller's refs inside an explicitly opted-out component. */
export function PreJoinScreen({
  meetingCode,
  meetingTitle,
  spaceName,
  hostName = null,
  waitingForHost = false,
  waitingReason = null,
  waitingRequestId = null,
  waitingExpiresAtMs = null,
  noOpenMeeting = false,
  canStartMeeting = false,
  alreadyInMeeting = false,
  scheduledStartsAt = null,
  scheduledTimeZone = null,
  scheduledNotOpenYet = false,
  isJoining = false,
  user,
  onJoin,
  onPrepareJoin,
  onWaitingSettingsChange,
  onScheduledWindowOpen,
  media,
}: PreJoinScreenProps) {
  const devices = usePreJoinMedia(media);
  // Measure media devices before join.
  // Read out before use: a value handed to a JSX `ref` makes React Compiler
  // treat the object it came from as a ref, which would bail out this screen.
  const { previewVideo, bgPicker } = devices;
  const rotationRepaintRef = useRotationRepaintRef();
  const previewVideoRef = React.useCallback(
    (el: HTMLVideoElement | null) => {
      previewVideo(el);
      rotationRepaintRef(el);
      // Returning a cleanup means React never calls this ref with null, so the
      // detach is reported to both hooks here.
      return () => {
        rotationRepaintRef(null);
        previewVideo(null);
      };
    },
    [previewVideo, rotationRepaintRef],
  );

  const userName = user?.name;
  const [captionLanguage, setCaptionLanguage] = React.useState(() =>
    pickSpeechLanguage({
      savedLanguage: loadSavedSpokenLanguage(),
      navigatorLanguage: typeof navigator === "undefined" ? null : navigator.language,
    }),
  );
  const [displayName, setDisplayName] = React.useState(userName ?? "");
  const { copy: copyToClipboard } = useCopyToClipboard();
  const [nameError, setNameError] = React.useState<string | null>(null);
  const [showSettings, setShowSettings] = React.useState(false);
  const nameInputRef = React.useRef<HTMLInputElement>(null);
  const submissionLockedRef = React.useRef(false);

  React.useEffect(() => {
    if (userName) {
      setDisplayName(userName);
      return;
    }
    setDisplayName(loadStoredMeetingDisplayName() || "");
  }, [userName]);

  React.useEffect(() => {
    saveSpokenLanguage(captionLanguage);
  }, [captionLanguage]);

  // Release the synchronous double-submit lock if the join failed or returned
  // to idle so the user can retry without reloading the page.
  React.useEffect(() => {
    if (!isJoining && !waitingForHost) {
      submissionLockedRef.current = false;
    }
  }, [isJoining, waitingForHost]);

  // What Join submits (and what waiting-room updates report), or null while a
  // device verdict is still pending. The camera preview stays open after Join
  // while waiting to be admitted; unmounting hands the camera to the room.
  const allowMedia = (typeof window === "undefined" || window.isSecureContext) && !!navigator.mediaDevices;
  const videoDecision = devices.isLoadingDevices ? null : allowMedia && devices.videoEnabled && devices.videoAvailable;
  const audioDecision = devices.isLoadingDevices ? null : allowMedia && devices.audioEnabled && devices.audioAvailable;
  const resolvedDisplayName = (user ? user.name : displayName.trim()) || undefined;
  const currentSubmission = React.useMemo<PreJoinSubmission | null>(() => {
    if (videoDecision === null || audioDecision === null) return null;
    return {
      // The device choice travels independently of the on/off decision: it
      // seeds RoomOptions capture defaults and the in-meeting device pickers,
      // so someone who picks a microphone and then joins muted still unmutes
      // onto that microphone.
      videoDeviceId: devices.effectiveVideoDeviceId,
      audioDeviceId: devices.effectiveAudioDeviceId,
      audioOutputDeviceId: devices.selectedAudioOutputDevice,
      videoEnabled: videoDecision,
      audioEnabled: audioDecision,
      displayName: resolvedDisplayName,
      captionLanguage,
      bgMode: devices.bgMode,
      bgImagePath: devices.bgImagePath,
    };
  }, [
    videoDecision,
    audioDecision,
    devices.effectiveVideoDeviceId,
    devices.effectiveAudioDeviceId,
    devices.selectedAudioOutputDevice,
    resolvedDisplayName,
    captionLanguage,
    devices.bgMode,
    devices.bgImagePath,
  ]);
  React.useEffect(() => {
    if ((!waitingForHost && !isJoining) || currentSubmission === null) return;
    if (!user && currentSubmission.displayName) saveStoredMeetingDisplayName(currentSubmission.displayName);
    onWaitingSettingsChange?.(currentSubmission);
  }, [waitingForHost, isJoining, user, onWaitingSettingsChange, currentSubmission]);

  // Unlock scheduled meetings automatically the moment the early-join window opens.
  const earlyJoinOpensAtMs = React.useMemo(() => {
    if (!scheduledStartsAt) return null;
    const startsAtMs = new Date(scheduledStartsAt).getTime();
    return Number.isNaN(startsAtMs) ? null : startsAtMs - SCHEDULED_MEETING_EARLY_JOIN_MS;
  }, [scheduledStartsAt]);
  const [earlyJoinWindowOpen, setEarlyJoinWindowOpen] = React.useState(
    () => !scheduledNotOpenYet || (earlyJoinOpensAtMs !== null && Date.now() >= earlyJoinOpensAtMs),
  );
  const onScheduledWindowOpenRef = useCommittedRef(onScheduledWindowOpen);
  React.useEffect(() => {
    if (!scheduledNotOpenYet || earlyJoinOpensAtMs === null) {
      setEarlyJoinWindowOpen(!scheduledNotOpenYet);
      return;
    }
    const MAX_TIMER_MS = 2_147_483_647;
    let timerId: number | null = null;
    const arm = () => {
      const remaining = earlyJoinOpensAtMs - Date.now();
      if (remaining <= 0) {
        setEarlyJoinWindowOpen(true);
        onScheduledWindowOpenRef.current?.();
        return;
      }
      setEarlyJoinWindowOpen(false);
      timerId = window.setTimeout(arm, Math.min(remaining, MAX_TIMER_MS));
    };
    arm();
    return () => {
      if (timerId !== null) window.clearTimeout(timerId);
    };
  }, [scheduledNotOpenYet, earlyJoinOpensAtMs, onScheduledWindowOpenRef]);

  const isScheduledNotOpenYet = scheduledNotOpenYet && !earlyJoinWindowOpen;

  const handleJoin = () => {
    // This is a synchronous ownership gate, not just button styling. React can
    // receive multiple key events before the parent has rendered `isJoining`;
    // only the first event is allowed to create a server-side join attempt.
    if (
      submissionLockedRef.current ||
      isJoining ||
      waitingForHost ||
      isScheduledNotOpenYet ||
      devices.isLoadingDevices
    ) {
      return;
    }
    if (!user && !displayName.trim()) {
      setNameError("Please enter your name to join");
      nameInputRef.current?.focus();
      return;
    }

    if (!currentSubmission) return;

    submissionLockedRef.current = true;
    if (!user && currentSubmission.displayName) saveStoredMeetingDisplayName(currentSubmission.displayName);
    onPrepareJoin?.(currentSubmission);
    onJoin(currentSubmission);
  };

  const cameraBlockedReason = getToggleBlockedReason("camera", devices.cameraStatus);
  const microphoneBlockedReason = getToggleBlockedReason("microphone", devices.microphoneStatus);

  const cameraPreviewLabel = devices.isLoadingDevices
    ? "Looking for camera…"
    : !devices.videoAvailable
      ? getDevicePickerPlaceholder("camera", devices.cameraStatus)
      : devices.videoEnabled
        ? "Starting camera…"
        : "Camera is off";

  const [approvalCountdown, setApprovalCountdown] = React.useState(ADMISSION_PENDING_TTL_MS);
  React.useEffect(() => {
    if (waitingReason !== "approval") {
      setApprovalCountdown(ADMISSION_PENDING_TTL_MS);
      return;
    }
    const targetMs = waitingExpiresAtMs ?? Date.now() + ADMISSION_PENDING_TTL_MS;
    const tick = () => setApprovalCountdown(Math.max(0, targetMs - Date.now()));
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, [waitingReason, waitingRequestId, waitingExpiresAtMs]);

  const countdownText = `${Math.floor(approvalCountdown / 60_000)}:${String(
    Math.floor((approvalCountdown % 60_000) / 1000),
  ).padStart(2, "0")}`;

  const scheduledTimeLabel = React.useMemo(() => {
    if (!scheduledStartsAt) return null;
    const startsAt = new Date(scheduledStartsAt);
    if (Number.isNaN(startsAt.getTime())) return null;
    return formatInstant(startsAt, scheduledTimeZone, { dateStyle: "medium", timeStyle: "short" });
  }, [scheduledStartsAt, scheduledTimeZone]);

  const joinLabel = isScheduledNotOpenYet
    ? "Not open yet"
    : devices.isLoadingDevices
      ? "Checking devices"
      : isJoining
        ? alreadyInMeeting
          ? "Moving here"
          : canStartMeeting
            ? "Starting meeting"
            : "Joining"
        : alreadyInMeeting
          ? "Move the meeting here"
          : canStartMeeting
            ? "Start meeting"
            : "Join meeting";

  const shownName = (user ? user.name : displayName.trim()) || "Guest";
  // The most human name this room has — its title, its Space, whose room it
  // is — and the Space it belongs to when that is a different name.
  const heading =
    meetingTitle ||
    spaceName ||
    (hostName && user?.name === hostName
      ? "Your meeting"
      : hostName
        ? `${hostName}\u2019s meeting`
        : "Ready to join?");
  const eyebrow = spaceName && spaceName !== heading ? spaceName : null;
  // Waiting for moderator approval implies an occurrence is already open, even
  // if the initial route loader snapshot saw no open meeting before the host started.
  const effectiveNoOpenMeeting = noOpenMeeting && waitingReason !== "approval";
  const status = isScheduledNotOpenYet
    ? `Opens 15 minutes before ${scheduledTimeLabel ?? "it starts"}`
    : effectiveNoOpenMeeting
      ? canStartMeeting
        ? "Not started yet. Joining starts it."
        : "Not started yet. You'll wait here for the host."
      : alreadyInMeeting
        ? "You’re in this meeting on another tab or device"
        : "In progress";
  const statusTone: "live" | "closed" | "idle" = isScheduledNotOpenYet
    ? "closed"
    : effectiveNoOpenMeeting
      ? "idle"
      : "live";
  const languageOption = SPEECH_LANGUAGE_OPTIONS.find((option) => option.tag === captionLanguage);
  const deviceSummary = [
    devices.audioEnabled
      ? selectedDeviceLabel(devices.audioDevices, devices.effectiveAudioDeviceId, "microphone")
      : "Microphone off",
    devices.videoEnabled
      ? selectedDeviceLabel(devices.videoDevices, devices.effectiveVideoDeviceId, "camera")
      : "Camera off",
    `Captions in ${languageOption ? speechLanguageDisplayName(languageOption) : captionLanguage}`,
  ].join(" · ");

  return (
    <div {...stylex.props(styles.root)}>
      <a href={user ? "/home" : "/"} {...stylex.props(focus.ring, styles.brand)}>
        <BrandMark size={24} />
        Orb Meet
      </a>
      <main {...stylex.props(styles.card)}>
        {/* Left studio column: live camera stage + always-accessible hardware strip. */}
        <div {...stylex.props(styles.previewCol)}>
          <div {...stylex.props(styles.preview)}>
            {devices.videoEnabled && devices.localVideoTrack ? (
              <video
                ref={previewVideoRef}
                autoPlay
                playsInline
                muted
                disablePictureInPicture
                {...stylex.props(
                  videoTrack.fill,
                  devices.isCameraMirrored && videoTrack.mirrored,
                  styles.previewFill,
                )}
              />
            ) : (
              <div {...stylex.props(styles.cameraOff, styles.previewFill)}>
                <Avatar name={shownName} size="xl" sx={styles.cameraOffAvatar} />
                <p {...stylex.props(styles.cameraOffLabel)}>{cameraPreviewLabel}</p>
              </div>
            )}
            <span aria-hidden="true" {...stylex.props(styles.previewEdge)} />
            <span {...stylex.props(styles.previewName, layout.truncate)}>{shownName}</span>

            {devices.bgError && (
              <div {...stylex.props(styles.bgError)}>
                Background effect failed: {devices.bgError}
              </div>
            )}

            <div {...stylex.props(styles.avBand)}>
              <div role="group" aria-label="Your camera and microphone" {...stylex.props(styles.avCapsule)}>
                <PreviewToggle
                  on={devices.audioEnabled}
                  onClick={devices.onAudioToggle}
                  onIcon={Mic}
                  offIcon={MicOff}
                  label={devices.audioEnabled ? "Mute microphone" : "Unmute microphone"}
                  blockedReason={microphoneBlockedReason}
                />
                <PreviewToggle
                  on={devices.videoEnabled}
                  onClick={devices.onVideoToggle}
                  onIcon={Video}
                  offIcon={CameraOff}
                  label={devices.videoEnabled ? "Turn off camera" : "Turn on camera"}
                  blockedReason={cameraBlockedReason}
                />
                {devices.videoEnabled && <span aria-hidden="true" {...stylex.props(styles.avRule)} />}
                {devices.videoEnabled && (
                  <div ref={bgPicker} {...stylex.props(styles.bgSlot)}>
                    <PreviewToggle
                      on={devices.bgMode !== "none"}
                      accent
                      disabled={devices.bgProcessing}
                      onClick={devices.onBgPickerToggle}
                      onIcon={Sparkles}
                      offIcon={Sparkles}
                      label="Background effects"
                    />
                    {devices.showBgPicker && (
                      <div {...stylex.props(styles.bgPopover)}>
                        <div {...stylex.props(styles.bgPopoverCard)}>
                          <BackgroundEffectPicker
                            mode={devices.bgMode}
                            imagePath={devices.bgImagePath}
                            isProcessing={devices.bgProcessing}
                            variant="light"
                            onSelectNone={devices.onBgNone}
                            onSelectBlur={devices.onBgBlur}
                            onSelectImage={devices.onBgImage}
                          />
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>

          <PreJoinHardwareStrip devices={devices} sheetOpen={showSettings} />
        </div>

        <div {...stylex.props(styles.aside)}>
          {eyebrow && <p {...stylex.props(styles.eyebrow, layout.truncate)}>{eyebrow}</p>}
          <h1 {...stylex.props(styles.heading)}>{heading}</h1>
          <div {...stylex.props(styles.meta)}>
            <span
              {...stylex.props(
                styles.status,
                statusTone === "live" && styles.statusPillLive,
                statusTone === "closed" && styles.statusPillClosed,
              )}
            >
              <span
                aria-hidden="true"
                {...stylex.props(
                  styles.statusDot,
                  statusTone === "live" && styles.statusLive,
                  statusTone === "closed" && styles.statusClosed,
                )}
              />
              {status}
            </span>
            {meetingCode && <span {...stylex.props(styles.code)}>{meetingCode}</span>}
            {meetingCode && (
              <CopyLinkButton onCopy={() => copyToClipboard(`${window.location.origin}/${meetingCode}`)} />
            )}
            {scheduledTimeLabel && !isScheduledNotOpenYet && (
              <>
                <span aria-hidden="true" {...stylex.props(styles.dot)} />
                <span>{scheduledTimeLabel}</span>
              </>
            )}
          </div>

          {!user && (
            <>
              <label htmlFor="prejoin-name" {...stylex.props(styles.fieldLabel)}>
                Your name
              </label>
              <input
                ref={nameInputRef}
                id="prejoin-name"
                type="text"
                maxLength={100}
                autoComplete="name"
                enterKeyHint="go"
                placeholder="How should people know you?"
                value={displayName}
                onChange={(e) => {
                  setDisplayName(e.target.value);
                  if (nameError) setNameError(null);
                }}
                onKeyDown={(e) => {
                  if (isKey(e.nativeEvent, "Enter")) {
                    e.preventDefault();
                    handleJoin();
                  }
                }}
                aria-invalid={nameError ? true : undefined}
                aria-describedby={nameError ? "prejoin-name-error" : undefined}
                {...stylex.props(
                  styles.nameInput,
                  motion.tint,
                  nameError ? styles.nameInputError : styles.nameInputOk,
                )}
              />
              {nameError && (
                <p id="prejoin-name-error" role="alert" {...stylex.props(styles.nameError)}>
                  {nameError}
                </p>
              )}
            </>
          )}

          {/* Desktop/tablet: spoken language right in the join card; hardware
              pickers live cleanly below the preview so opening them never shifts
              the Join button below the fold. */}
          <div {...stylex.props(styles.desktopCaptionRow)}>
            <PreJoinCaptionRow
              language={captionLanguage}
              onLanguageChange={setCaptionLanguage}
            />
          </div>

          {/* Phone: compact summary button that opens the full settings sheet. */}
          <button
            type="button"
            onClick={() => setShowSettings(true)}
            {...stylex.props(pressable.base, motion.tint, focus.ring, styles.devices, styles.devicesSheet)}
          >
            <Settings2 size={16} {...stylex.props(styles.devicesIcon)} />
            <span {...stylex.props(styles.devicesText)}>{deviceSummary}</span>
            <span {...stylex.props(styles.devicesAction)}>Change</span>
          </button>

          {/* A device problem is never folded away with the pickers. */}
          {(devices.deviceNotice || devices.deviceNote) && (
            <div {...stylex.props(styles.notice)}>
              <PreJoinDeviceNotice devices={devices} />
            </div>
          )}

          {waitingForHost ? (
            <div {...stylex.props(styles.waiting)} role="status" aria-live="polite">
              <div {...stylex.props(spinnerRing.ring, spinnerRing.md, styles.waitingSpinner)} />
              <div {...stylex.props(styles.waitingBody)}>
                <p {...stylex.props(styles.waitingTitle)}>
                  {waitingReason === "approval" ? "Waiting for approval" : "Waiting for host"}
                </p>
                <p {...stylex.props(styles.waitingCopy)}>
                  {waitingReason === "approval"
                    ? `You'll join automatically when the host admits you (${countdownText})`
                    : "You'll join automatically when the host starts"}
                </p>
              </div>
            </div>
          ) : (
            <Button
              variant="primary"
              size="lg"
              onClick={handleJoin}
              loading={isJoining}
              disabled={devices.isLoadingDevices || isScheduledNotOpenYet}
              sx={styles.joinButton}
            >
              <span {...stylex.props(styles.joinLabel)}>{joinLabel}</span>
            </Button>
          )}

          {/* The consequence, at the moment of the decision. */}
          {alreadyInMeeting && !waitingReason && (
            <p {...stylex.props(styles.joinConsequence)}>
              Your mic, camera and board move to this screen, and the other one steps out of the
              call. You can bring it back from there.
            </p>
          )}
          {!waitingReason && devices.joinsSilent && !devices.isLoadingDevices && (
            <p {...stylex.props(styles.joinConsequence)}>
              You&rsquo;ll join muted — no one will hear you until your microphone works.
            </p>
          )}
          <div {...stylex.props(styles.fine)}>
            <BrandMark size={18} />
            <div {...stylex.props(styles.fineBody)}>
              <p {...stylex.props(styles.fineTitle)}>Orb only listens when transcription is on</p>
              <p {...stylex.props(styles.fineText)}>
                Audio streams to Deepgram for live captions and recaps while &ldquo;Transcribing&rdquo; is active. Any
                host can turn it off.
              </p>
            </div>
          </div>
        </div>
      </main>

      <BottomSheet
        open={showSettings}
        onClose={() => setShowSettings(false)}
        title="Camera, microphone & captions"
      >
        <div {...stylex.props(styles.sheetBody)}>
          <PreJoinDeviceForm
            devices={devices}
            captionLanguage={captionLanguage}
            onCaptionLanguageChange={setCaptionLanguage}
            idPrefix="prejoin-sheet"
          />
        </div>
      </BottomSheet>
    </div>
  );
}
/* oxlint-enable react/immutability, react/refs */

