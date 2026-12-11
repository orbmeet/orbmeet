import { useCallback, useEffect, useRef, useState } from "react";
import {
  Captions,
  ChevronLeft,
  Keyboard,
  LayoutGrid,
  LogOut,
  MessageSquareText,
  MoreHorizontal,
  PhoneOff,
  Radio,
  Timer,
} from "lucide-react";
import { Toolbar } from "@base-ui/react/toolbar";
import { progress } from "@orbmeet/ui/styles/animations";
import { motion, pressable } from "@orbmeet/ui/styles/atoms";
import { danger, ink, neutral, surface } from "@orbmeet/ui/tokens/colors.stylex";
import { env } from "@orbmeet/ui/tokens/media.stylex";
import { duration } from "@orbmeet/ui/tokens/motion.stylex";
import { radii } from "@orbmeet/ui/tokens/radii.stylex";
import { space } from "@orbmeet/ui/tokens/space.stylex";
import { leading, text, tracking, weight } from "@orbmeet/ui/tokens/typography.stylex";
import * as stylex from "@stylexjs/stylex";
import { PopoverContent, PopoverRoot, PopoverTrigger, Tooltip } from "@orbmeet/ui/react";
import type { StreamingPlatform } from "@/modules/meetings/contract/schemas";
import {
  useHasInterimCaption,
  type CaptionTranscriptSource,
} from "@/modules/meetings/client/captions/use-live-transcriptions";
import { useNow } from "@/lib/hooks/use-now";
import { formatClock } from "@/modules/meetings/client/format-duration";
import type { SharedCountdownState } from "@/modules/meetings/client/use-shared-countdown";
import { GoLiveForm } from "./go-live-button";
import { CountdownTimerPanel } from "./countdown-timer-button";
import {
  DockButton,
  DockMenuRow,
  SpeechWave,
  dockAccessibleName,
  dockItemStyles,
  dockStyles,
} from "./dock-primitives";
import { OrbPopoverButton, type OrbPopoverControls } from "./orb-popover";
import { PeopleFacepile } from "./people-facepile";
import { commandKLabel } from "@/lib/command-k";

export interface MeetingRoomActionsProps {
  countdown: SharedCountdownState;
  /** Omit to hide the recording control (non-hosts). */
  recording?: {
    isRecording: boolean;
    recordingPending?: boolean;
    disabled?: boolean;
    /** Why recording is unavailable, for the tooltip and accessible name. */
    disabledReason?: string | null;
    onToggle: () => void;
  };
  /** Omit to hide the go-live control (non-hosts). */
  streaming?: {
    isStreaming: boolean;
    streamingPending: boolean;
    handleStartStreaming: (platform: StreamingPlatform, streamKey: string) => Promise<void>;
    handleStopStreaming: () => Promise<void>;
  };
  /** Captions over the meeting, for this viewer: the latest line of what is said. */
  captions: { shown: boolean; onToggle: () => void };
  /** The meeting's running record: chat, what is said, and raised hands. */
  timeline: {
    open: boolean;
    /** Someone's words are being written into it right now. */
    speechArriving?: boolean | CaptionTranscriptSource;
    speechShown?: boolean;
    /** Chat that arrived while it was closed. */
    unreadCount: number;
    /** Raised hands waiting for a moderator; 0 for anyone else. */
    waitingHands: number;
    onToggle: () => void;
  };
  /** The people in the room. Omit where there is no People panel. */
  people?: { open: boolean; count: number; onToggle: () => void };
  /** First-class Orb popover launcher in the top rail. */
  orb?: OrbPopoverControls;
  /** Talk stage layout toggle (Auto gallery vs Spotlight). */
  layoutMode?: { spotlight: boolean; onToggle: () => void };
  /** Opens the command palette. Omit where there is no keyboard to drive it. */
  onOpenCommands?: () => void;
  /** True while a leave or end request is in flight. */
  leavePending?: boolean;
  /** Leaves the meeting; it carries on without you. */
  onLeave: () => void;
  /** Ends the meeting for everyone. Omit for anyone who cannot end it. */
  onEndForEveryone?: () => void;
}

const styles = stylex.create({
  /** The room's half: its record and its people in one pill, then the way out. */
  actions: { display: "flex", alignItems: "center", gap: space.s2 },
  record: {
    display: "flex",
    height: { default: 34, [env.touch]: 40 },
    alignItems: "center",
    gap: space.s2,
    borderRadius: radii.control,
    paddingInline: space.s3,
  },
  /** The record slot is the one control whose focus ring is red, not blue. */
  recordFocus: {
    outlineStyle: "none",
    boxShadow: { default: "none", ":focus-visible": `0 0 0 2px color-mix(in oklab, ${danger.d500} 30%, transparent)` },
  },
  /** While the toggle is in flight the control is visible but dimmed, not greyed out. */
  recordPending: { opacity: 0.7 },
  recordDot: {
    height: 10,
    width: 10,
    flexShrink: 0,
    borderRadius: radii.pill,
    borderWidth: 2,
    borderStyle: "solid",
    borderColor: danger.d500,
    backgroundColor: "transparent",
    transitionProperty: "background-color",
    transitionDuration: { default: duration.fast, [env.reducedMotion]: "0s" },
  },
  recordDotLive: { backgroundColor: danger.d500 },
  recordLabel: { fontVariantNumeric: "tabular-nums" },
  /** The idle record dot, as a menu row's glyph. */
  menuRecordDot: {
    height: 10,
    width: 10,
    marginInline: 3,
    flexShrink: 0,
    borderRadius: radii.pill,
    borderWidth: 2,
    borderStyle: "solid",
    borderColor: danger.d500,
  },
  subview: { padding: space.s1 },
  subviewBack: {
    marginBottom: space.s2,
    display: "flex",
    alignItems: "center",
    gap: space.s1,
    borderRadius: radii.control,
    paddingInline: space.s1_5,
    paddingBlock: space.s1,
    fontSize: text.xs2,
    fontWeight: weight.semibold,
    letterSpacing: tracking.wider,
    textTransform: "uppercase",
    color: { default: neutral.n400, [env.hoverable]: { default: neutral.n400, ":hover": neutral.n600 } },
    backgroundColor: {
      default: "transparent",
      [env.hoverable]: { default: "transparent", ":hover": neutral.n50 },
    },
  },
  /**
   * Leave is the bar's one filled red block — the fill every "off" state is
   * kept a tint so as not to be confused with. It sits at the far end of the
   * bar, away from the hands, and it opens a menu rather than acting, so no
   * single tap can end a call.
   */
  leave: {
    display: "flex",
    height: 34,
    alignItems: "center",
    gap: space.s1_5,
    borderRadius: radii.pill,
    paddingInlineStart: space.s3,
    paddingInlineEnd: space.s3_5,
    fontFamily: "inherit",
    fontSize: text.xs,
    lineHeight: leading.xs,
    fontWeight: weight.semibold,
    color: ink.onDark,
    backgroundColor: {
      default: danger.d600,
      [env.hoverable]: { default: danger.d600, ":hover": danger.d700 },
      ":is([data-popup-open])": danger.d700,
    },
    boxShadow: {
      default: `inset 0 1px 0 color-mix(in oklab, ${ink.onDark} 14%, transparent)`,
      ":focus-visible": `0 0 0 2px ${surface.raised}, 0 0 0 4px color-mix(in oklab, ${danger.d500} 45%, transparent)`,
    },
    outlineStyle: "none",
  },
  leavePanel: { width: 272, padding: space.s1_5 },
  peopleButton: {
    gap: space.s1_5,
    paddingInlineStart: space.s1_5,
    paddingInlineEnd: space.s2_5,
  },
});

interface RecordButtonProps {
  isRecording: boolean;
  recordingPending: boolean;
  disabled: boolean;
  /** Why it is disabled. Becomes the tooltip and part of the accessible name. */
  disabledReason?: string | null;
  onToggle: () => void;
}

/**
 * Recording is a pill with words, not an ambiguous glyph. While recording it
 * doubles as the "this is being recorded" disclosure, with an elapsed clock
 * when this client observed the start (a late joiner just sees REC — we don't
 * know the true start time here).
 */
function RecordButton(props: RecordButtonProps & { observedStartMs: number | null }) {
  return <RecordButtonState {...props} />;
}

function TimelineSpeechWave({
  source,
  enabled = true,
}: {
  source?: boolean | CaptionTranscriptSource;
  enabled?: boolean;
}) {
  const arriving = useHasInterimCaption(source ?? false, enabled);
  return arriving ? <SpeechWave /> : null;
}

function RecordButtonState({
  isRecording,
  recordingPending,
  disabled,
  disabledReason,
  onToggle,
  observedStartMs,
}: RecordButtonProps & { observedStartMs: number | null }) {
  const now = useNow(1_000, isRecording && observedStartMs !== null);

  const elapsed =
    observedStartMs === null ? null : Math.max(0, Math.floor((now - observedStartMs) / 1000));
  const label = recordingPending
    ? isRecording
      ? "Stopping…"
      : "Starting…"
    : isRecording
      ? elapsed !== null
        ? `REC ${formatClock(elapsed)}`
        : "REC"
      : "Record";
  const tooltip =
    disabled && !isRecording
      ? (disabledReason ?? "Recording is unavailable")
      : isRecording
        ? "Stop recording"
        : "Start recording";

  const inert = disabled && !recordingPending;

  return (
    <Tooltip content={tooltip} side="bottom">
      <Toolbar.Button
        onClick={onToggle}
        disabled={inert}
        aria-pressed={isRecording}
        aria-label={dockAccessibleName(label, tooltip)}
        {...stylex.props(
          pressable.base,
          ...dockItemStyles({ off: isRecording, disabled: inert }),
          styles.record,
          styles.recordFocus,
          recordingPending && styles.recordPending,
        )}
      >
        <span
          // A recording indicator means "working right now", so it keeps
          // breathing under reduced motion like every progress indicator.
          {...stylex.props(
            styles.recordDot,
            isRecording && styles.recordDotLive,
            isRecording && progress.pulse,
          )}
          aria-hidden="true"
        />
        <span {...stylex.props(styles.recordLabel)}>{label}</span>
      </Toolbar.Button>
    </Tooltip>
  );
}

type MoreMenuView = "menu" | "golive" | "timer";

function MenuRecordDot() {
  return <span aria-hidden="true" {...stylex.props(styles.menuRecordDot)} />;
}

function MenuKeyboardGlyph() {
  return <Keyboard size={16} strokeWidth={1.75} {...stylex.props(dockStyles.menuRowIcon)} />;
}

/**
 * The room's occasional tools behind one labelled menu: recording, going live
 * and the shared timer. The launchers for go-live and the timer open as
 * subviews of the same popup — no nested popovers.
 *
 * Its last row names the keyboard shortcut for the command palette, which
 * runs every control here and looks things up, so the bar needs no search box
 * of its own.
 */
function MoreMenu({
  record,
  countdown,
  layoutMode,
  showGoLive,
  goLiveDisabledReason,
  onGoLive,
  isStreaming,
  streamingPending,
  onStopStream,
  onOpenCommands,
}: {
  /** Starting a recording, while none is running. Omit to hide the row. */
  record?: { disabledReason: string | null; onStart: () => void };
  countdown: SharedCountdownState;
  layoutMode?: { spotlight: boolean; onToggle: () => void };
  showGoLive: boolean;
  goLiveDisabledReason: string | null;
  onGoLive?: (platform: StreamingPlatform, streamKey: string) => Promise<void>;
  isStreaming: boolean;
  streamingPending: boolean;
  onStopStream?: () => Promise<void>;
  onOpenCommands?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<MoreMenuView>("menu");

  const handleOpenChange = useCallback((next: boolean) => {
    setOpen(next);
    if (next) setView("menu");
  }, []);

  const subviewTitle = view === "golive" ? "Go live" : "Shared timer";

  return (
    <PopoverRoot open={open} onOpenChange={handleOpenChange}>
      <Tooltip content="More controls" side="bottom">
        <Toolbar.Button
          render={<PopoverTrigger />}
          aria-label="More controls"
          {...stylex.props(pressable.base, ...dockItemStyles({ active: open }))}
        >
          <MoreHorizontal size={19} strokeWidth={1.75} aria-hidden="true" />
        </Toolbar.Button>
      </Tooltip>
      <PopoverContent title="More controls" side="bottom" align="end" sx={dockStyles.menuPanel}>
        {view === "menu" ? (
          <>
            {layoutMode && (
              <DockMenuRow
                icon={LayoutGrid}
                label={layoutMode.spotlight ? "Switch to gallery view" : "Switch to spotlight view"}
                hint={layoutMode.spotlight ? "Show everyone evenly with floating self-view" : "Pin active speaker large with sidebar stack"}
                onClick={() => {
                  layoutMode.onToggle();
                  setOpen(false);
                }}
              />
            )}
            {record && (
              <DockMenuRow
                icon={MenuRecordDot}
                label="Record meeting"
                hint={record.disabledReason ?? undefined}
                disabled={record.disabledReason !== null}
                onClick={() => {
                  record.onStart();
                  setOpen(false);
                }}
              />
            )}
            {showGoLive && (
              <DockMenuRow
                icon={Radio}
                label="Go live"
                hint={goLiveDisabledReason ?? "YouTube · Twitch"}
                disabled={goLiveDisabledReason !== null}
                onClick={() => setView("golive")}
              />
            )}
            {isStreaming && onStopStream && (
              <DockMenuRow
                icon={Radio}
                label="Stop the live stream"
                hint={streamingPending ? "Stopping…" : "Streaming now"}
                disabled={streamingPending}
                onClick={() => {
                  // The meeting hook has already shown what went wrong; the
                  // menu closes either way, so the refusal needs nothing more.
                  onStopStream().catch(() => undefined);
                  setOpen(false);
                }}
              />
            )}
            <DockMenuRow
              icon={Timer}
              label="Shared timer"
              hint={countdown.active ? "Running" : undefined}
              onClick={() => setView("timer")}
            />
            {onOpenCommands && (
              <>
                <div aria-hidden="true" {...stylex.props(dockStyles.menuRule)} />
                <DockMenuRow
                  icon={MenuKeyboardGlyph}
                  label="Every control from the keyboard"
                  hint={`${commandKLabel()} runs any control, or asks Orb`}
                  onClick={() => {
                    setOpen(false);
                    onOpenCommands();
                  }}
                />
              </>
            )}
          </>
        ) : (
          <div {...stylex.props(styles.subview)}>
            <button
              type="button"
              onClick={() => setView("menu")}
              {...stylex.props(pressable.base, motion.tint, styles.subviewBack)}
            >
              <ChevronLeft size={12} />
              {subviewTitle}
            </button>
            {view === "golive" && <GoLiveForm onGoLive={onGoLive} onDone={() => setOpen(false)} />}
            {view === "timer" && (
              <CountdownTimerPanel countdown={countdown} onClose={() => setOpen(false)} />
            )}
          </div>
        )}
      </PopoverContent>
    </PopoverRoot>
  );
}

/**
 * Leaving takes two deliberate taps: the button opens this menu, and the menu
 * says what each way out does. A host gets both ways out side by side —
 * leaving and ending for everyone are different decisions, and a host who
 * only meant to step away should never have to read a dialog to find the
 * button that does not end the call.
 */
function LeaveMenu({
  pending,
  alone = false,
  onLeave,
  onEndForEveryone,
}: {
  pending: boolean;
  /** Nobody else is here: there is no "everyone else" to stay. */
  alone?: boolean;
  onLeave: () => void;
  onEndForEveryone?: () => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <PopoverRoot open={open} onOpenChange={setOpen}>
      <Toolbar.Button
        render={<PopoverTrigger />}
        aria-label="Leave the meeting"
        {...stylex.props(pressable.base, motion.tint, styles.leave)}
      >
        <LogOut size={15} strokeWidth={2} />
        Leave
      </Toolbar.Button>
      <PopoverContent
        title="Leave the meeting"
        side="bottom"
        align="end"
        sx={[dockStyles.menuPanel, styles.leavePanel]}
      >
        <DockMenuRow
          icon={LogOut}
          label="Leave meeting"
          hint={onEndForEveryone && !alone ? "Everyone else stays in the call" : "You can rejoin with the same link"}
          disabled={pending}
          onClick={() => {
            setOpen(false);
            onLeave();
          }}
        />
        {onEndForEveryone && (
          <>
            <div aria-hidden="true" {...stylex.props(dockStyles.menuRule)} />
            <DockMenuRow
              icon={PhoneOff}
              label="End meeting for everyone"
              hint={alone ? "Ends it now and starts the recap" : "Disconnects every participant"}
              danger
              disabled={pending}
              onClick={() => {
                setOpen(false);
                onEndForEveryone();
              }}
            />
          </>
        )}
      </PopoverContent>
    </PopoverRoot>
  );
}

/**
 * The room's half of the top strip, at its trailing edge: the room's
 * record, the people in it, who may join, and the way out — in that order,
 * so Leave is the last thing on the line and the furthest from your controls.
 *
 * Chat, spoken lines and raised hands are one Timeline, and the people are
 * one People button that also carries the head count, so the count is shown
 * in exactly one place.
 */
export function MeetingRoomActions({
  countdown,
  recording,
  streaming,
  captions,
  timeline,
  people,
  orb,
  layoutMode,
  onOpenCommands,
  leavePending = false,
  onLeave,
  onEndForEveryone,
}: MeetingRoomActionsProps) {
  const showStreamingControl = streaming !== undefined;
  const {
    isStreaming = false,
    streamingPending = false,
    handleStartStreaming: onGoLive,
    handleStopStreaming: onStopStream,
  } = streaming ?? {};
  const timelineBadge = timeline.open ? 0 : timeline.unreadCount + timeline.waitingHands;
  const timelineTooltip = timeline.open
    ? "Close the chat"
    : timeline.waitingHands > 0
      ? `Chat · ${timeline.waitingHands} ${timeline.waitingHands === 1 ? "hand" : "hands"} raised`
      : "Chat · messages, the transcript, Orb and raised hands";

  // Keep observed start time in the always-mounted bar rather than inside
  // RecordButton, which only mounts once recording starts from MoreMenu.
  const isRecording = recording?.isRecording ?? false;
  const recordingPending = recording?.recordingPending ?? false;
  const [observedRecordingStartMs, setObservedRecordingStartMs] = useState<number | null>(null);
  const wasRecordingRef = useRef(isRecording);
  useEffect(() => {
    if (isRecording && !wasRecordingRef.current) {
      setObservedRecordingStartMs((current) => current ?? Date.now());
    } else if (!isRecording && !recordingPending) {
      setObservedRecordingStartMs(null);
    }
    wasRecordingRef.current = isRecording;
  }, [isRecording, recordingPending]);
  const recordingToggle = recording?.onToggle;
  const handleStartRecording = useCallback(() => {
    setObservedRecordingStartMs(Date.now());
    recordingToggle?.();
  }, [recordingToggle]);

  return (
    <Toolbar.Root aria-label="Meeting controls" {...stylex.props(styles.actions)}>
      {/* Recording earns a place in the bar only while it is happening, where
          it doubles as the "you are being recorded" disclosure. Idle, it is
          one row of the More menu. */}
      {recording && (recording.isRecording || recording.recordingPending) && (
        <RecordButton
          isRecording={recording.isRecording}
          recordingPending={recording.recordingPending ?? false}
          disabled={recording.disabled ?? false}
          disabledReason={recording.disabledReason ?? null}
          observedStartMs={recording.isRecording ? observedRecordingStartMs : null}
          onToggle={recording.onToggle}
        />
      )}
      {orb && <OrbPopoverButton {...orb} />}
      <div {...stylex.props(dockStyles.cluster)}>
        <DockButton
          icon={Captions}
          label="Captions"
          showLabel={false}
          tooltip={captions.shown ? "Hide captions on your screen" : "Show captions on your screen · what is said, over the meeting"}
          active={captions.shown}
          onClick={captions.onToggle}
        />
        <DockButton
          icon={MessageSquareText}
          label="Chat"
          showLabel={false}
          tooltip={timelineTooltip}
          active={timeline.open}
          badge={timelineBadge}
          trailing={
            timeline.speechArriving ? (
              <TimelineSpeechWave source={timeline.speechArriving} enabled={timeline.speechShown ?? true} />
            ) : undefined
          }
          onClick={timeline.onToggle}
        />
        {people && (
          <Tooltip
            content={people.open ? `People ${people.count}, close the people list` : `People ${people.count}, in the meeting`}
            side="bottom"
          >
            <Toolbar.Button
              onClick={people.onToggle}
              aria-pressed={people.open ? true : undefined}
              aria-label={`People ${people.count}, ${people.open ? "close the people list" : "in the meeting"}`}
              {...stylex.props(pressable.base, ...dockItemStyles({ active: people.open }), styles.peopleButton)}
            >
              <PeopleFacepile />
              <span {...stylex.props(dockStyles.count)}>{people.count}</span>
            </Toolbar.Button>
          </Tooltip>
        )}
        <MoreMenu
          layoutMode={layoutMode}
          record={
            recording && !recording.isRecording && !recording.recordingPending
              ? {
                  disabledReason: recording.disabled
                    ? (recording.disabledReason ?? "Recording is unavailable")
                    : null,
                  onStart: handleStartRecording,
                }
              : undefined
          }
          countdown={countdown}
          showGoLive={showStreamingControl && !isStreaming && !!onGoLive}
          goLiveDisabledReason={
            recording?.isRecording ? "Stop recording first" : streamingPending ? "Starting…" : null
          }
          onGoLive={onGoLive}
          isStreaming={showStreamingControl && isStreaming}
          streamingPending={streamingPending}
          onStopStream={onStopStream}
          onOpenCommands={onOpenCommands}
        />
      </div>

      <LeaveMenu
        pending={leavePending}
        alone={people !== undefined && people.count <= 1}
        onLeave={onLeave}
        onEndForEveryone={onEndForEveryone}
      />
    </Toolbar.Root>
  );
}
