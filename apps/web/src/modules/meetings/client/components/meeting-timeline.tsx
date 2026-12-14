import { isKey } from "@orbmeet/ui/keyboard";
import * as React from "react";
import { Lock, MessageSquareLock, MessageSquareText, Pencil, RefreshCw, Send, X } from "lucide-react";
import { Button, Tooltip } from "@orbmeet/ui/react";
import { enter } from "@orbmeet/ui/styles/animations";
import { focus, layout, motion, pressable } from "@orbmeet/ui/styles/atoms";
import { accent, danger, ink, neutral, surface, violet } from "@orbmeet/ui/tokens/colors.stylex";
import { env } from "@orbmeet/ui/tokens/media.stylex";
import { duration } from "@orbmeet/ui/tokens/motion.stylex";
import { radii } from "@orbmeet/ui/tokens/radii.stylex";
import { shadows } from "@orbmeet/ui/tokens/shadows.stylex";
import { space } from "@orbmeet/ui/tokens/space.stylex";
import { fonts, leading, text, weight } from "@orbmeet/ui/tokens/typography.stylex";
import * as stylex from "@stylexjs/stylex";
import type { StyleXStyles } from "@stylexjs/stylex";
import {
  readCaptionEntries,
  useCaptionEntries,
  type CaptionTranscriptSource,
} from "@/modules/meetings/client/captions/use-live-transcriptions";
import { useIOSKeyboard } from "@/lib/hooks/use-ios-keyboard";
import { sidePanel } from "@/modules/meetings/client/meeting-styles";
import { audienceKey, type AssistantAudienceRequest } from "@orbmeet/whiteboard-core/assistant";
import {
  isOrbMentionPrefix,
  ORB_NAME,
  orbQuestion,
  recentConversation,
  sharedOrbAnswer,
  withOrbMention,
  type MeetingAssistant,
} from "@/modules/meetings/client/orb";
import {
  buildTimeline,
  ROOM_THREAD,
  threadAudience,
  type TimelineChatInput,
  type TimelineItem,
  type TimelineThread,
} from "@/modules/meetings/client/timeline-model";
import { MESSAGE_LIMITS } from "@/modules/meetings/contract/constants";
import type { HandRaise } from "@/modules/meetings/client/use-hand-raises";
import {
  loadOrbTipsOff,
  loadOrbTipTurn,
  orbQuestionIdeas,
  orbTips,
  saveOrbTipsOff,
  saveOrbTipTurn,
} from "@/modules/meetings/client/orb-tips";
import { SpeechSwitch } from "./speech-switch";
import { lastOrbWorkId, RaisedHands, TimelineEntry } from "./timeline-entries";
import { OrbEntry, OrbMark, OrbRunBar } from "./timeline-orb";
import { TimelineThreads, type TimelineThreadsProps } from "./timeline-threads";
import { useOrbBoardAsk } from "./use-orb-board-ask";
import { firstName } from "./meeting-format";

const MAX_MESSAGE_LENGTH = MESSAGE_LIMITS.MAX_TEXT_LENGTH;
/** How tall the message box grows before it scrolls: about five lines. */
const COMPOSER_MAX_HEIGHT_PX = 120;

const styles = stylex.create({
  shell: { height: "100%" },
  headerMain: { display: "flex", minWidth: 0, alignItems: "center", gap: space.s2 },
  headerTools: { display: "flex", alignItems: "center", gap: space.s1 },
  title: {
    margin: 0,
    fontFamily: fonts.heading,
    fontSize: text.sm,
    fontWeight: weight.bold,
    color: ink.strong,
  },

  /**
   * One stream, three kinds of entry told apart by their shape rather than by
   * a filter: what was said is plain text under a face, a message is a
   * bubble, and your own messages sit on your side.
   */
  stream: {
    display: "flex",
    flexDirection: "column",
    gap: space.s3_5,
    paddingInline: space.s4,
    paddingBlock: space.s3,
  },
  note: {
    margin: 0,
    textAlign: "center",
    fontSize: text.xs2,
    color: neutral.n400,
  },

  empty: {
    display: "flex",
    flexGrow: 1,
    flexDirection: "column",
    alignItems: "center",
    marginBlock: "auto",
    gap: space.s1,
    paddingInline: space.s5,
    paddingBlock: space.s6,
    textAlign: "center",
  },
  emptyGlyph: { marginBottom: space.s2, color: neutral.n300 },
  emptyTitle: { margin: 0, fontSize: text.sm, fontWeight: weight.semibold, color: neutral.n700 },
  emptyBody: { margin: 0, fontSize: text.xs, lineHeight: leading.relaxed, color: neutral.n500 },

  /** At the top of a private thread: who sees it, said once, plainly. */
  privacy: {
    display: "flex",
    alignItems: "flex-start",
    gap: space.s2,
    margin: 0,
    borderRadius: radii.field,
    backgroundColor: neutral.n100,
    paddingInline: space.s2_5,
    paddingBlock: space.s2,
    fontSize: text.xs,
    lineHeight: leading.xs,
    color: neutral.n700,
  },
  privacyIcon: { flexShrink: 0, marginTop: 2 },

  composer: {
    borderTopWidth: 1,
    borderTopStyle: "solid",
    borderTopColor: neutral.n100,
    padding: space.s3,
    transitionProperty: "padding-bottom",
    transitionDuration: { default: duration.fast, [env.reducedMotion]: "0s" },
  },
  composerKeyboardOffset: (offset: number) => ({ paddingBottom: `calc(0.75rem + ${offset}px)` }),
  composerForm: { position: "relative" },
  /**
   * The box you write in: who it goes to, then the line and its send button,
   * one bordered field. Its edge takes the thread's colour, so a private
   * message never looks like one to the room.
   */
  field: {
    borderRadius: radii.card,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: { default: neutral.n200, ":focus-within": accent.a400 },
    backgroundColor: surface.raised,
    boxShadow: { default: shadows.hairline, ":focus-within": `0 0 0 3px ${accent.a50}` },
    transitionProperty: "border-color, box-shadow",
    transitionDuration: { default: duration.fast, [env.reducedMotion]: "0s" },
  },
  fieldPrivate: {
    borderColor: { default: neutral.n400, ":focus-within": neutral.n600 },
    boxShadow: { default: shadows.hairline, ":focus-within": `0 0 0 3px ${neutral.n100}` },
  },
  fieldOrb: {
    borderColor: { default: violet.v200, ":focus-within": violet.v400 },
    boxShadow: { default: shadows.hairline, ":focus-within": `0 0 0 3px ${violet.v50}` },
  },
  fieldHead: { paddingTop: space.s2, paddingInline: space.s2_5 },
  composerRow: {
    display: "flex",
    // The send button stays by the last line as the box grows.
    alignItems: "flex-end",
    gap: space.s1_5,
    paddingBlock: space.s1_5,
    paddingInlineStart: space.s3,
    paddingInlineEnd: space.s1_5,
  },
  /** Who a message goes to, at the top of the box you type it in. */
  audience: {
    display: "inline-flex",
    alignItems: "center",
    gap: space.s1,
    height: 22,
    borderRadius: radii.field,
    paddingInline: space.s2,
    fontSize: text.xs2,
    fontWeight: weight.semibold,
  },
  audiencePrivate: { backgroundColor: neutral.n800, color: ink.onDark },
  audienceOrb: { backgroundColor: violet.v50, color: violet.v800 },
  hint: { display: "flex", alignItems: "center", gap: space.s1, margin: 0, marginTop: space.s1_5, fontSize: text.xs2, color: ink.muted },
  hintOrb: { color: violet.v700 },
  chipRow: {
    display: "flex",
    justifyContent: "flex-end",
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: neutral.n100,
    paddingInline: space.s3,
    paddingBlock: space.s2,
  },
  /** "Orb, catch me up": asked in your own thread with Orb, so nobody else sees it. */
  catchUp: {
    alignSelf: "center",
    display: "inline-flex",
    alignItems: "center",
    gap: space.s2,
    height: 30,
    borderRadius: radii.pill,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: violet.v100,
    backgroundColor: { default: violet.v50, [env.hoverable]: { default: violet.v50, ":hover": violet.v100 } },
    paddingInlineStart: space.s1_5,
    paddingInlineEnd: space.s3,
    fontFamily: "inherit",
    fontSize: text.xs,
    fontWeight: weight.semibold,
    color: violet.v800,
    cursor: "pointer",
  },
  /** The @Orb suggestion, floating just above the box. */
  mention: {
    position: "absolute",
    insetInline: space.s3,
    bottom: "calc(100% - 0.25rem)",
    display: "flex",
    alignItems: "center",
    gap: space.s2_5,
    borderRadius: radii.control,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: violet.v100,
    backgroundColor: { default: surface.raised, [env.hoverable]: { default: surface.raised, ":hover": violet.v50 } },
    paddingInline: space.s2_5,
    paddingBlock: space.s2,
    textAlign: "start",
    boxShadow: shadows.float,
    cursor: "pointer",
  },
  mentionText: { display: "flex", minWidth: 0, flexDirection: "column" },
  mentionName: { fontSize: text.sm, fontWeight: weight.semibold, color: violet.v800 },
  mentionHint: { fontSize: text.xs, color: ink.muted },
  input: {
    flexGrow: 1,
    minWidth: 0,
    // One line to begin with (36px, as the send button), then as many as the
    // message needs up to COMPOSER_MAX_HEIGHT_PX; the effect sets the height.
    minHeight: 36,
    maxHeight: 120,
    overflowY: "auto",
    resize: "none",
    paddingBlock: 8,
    lineHeight: "20px",
    borderWidth: 0,
    backgroundColor: "transparent",
    paddingInline: 0,
    fontFamily: "inherit",
    // 16px under a finger: iOS zooms the page into a smaller focused field (see styles.css).
    fontSize: { default: text.sm, [env.touch]: text.base },
    color: neutral.n800,
    outlineStyle: "none",
    "::placeholder": { color: neutral.n400 },
  },
  send: {
    display: "inline-flex",
    height: 36,
    width: 36,
    flexShrink: 0,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: radii.control,
    borderWidth: 0,
    // ":disabled" inside the hover branch too, as the private and Orb sends
    // have it: on a device with a mouse that branch is the rule that applies,
    // and without it an empty box's send button stayed accent.
    backgroundColor: {
      default: accent.a600,
      [env.hoverable]: { default: accent.a600, ":hover": accent.a700, ":disabled": neutral.n200 },
      ":disabled": neutral.n200,
    },
    color: { default: ink.onDark, ":disabled": neutral.n400 },
    cursor: { default: "pointer", ":disabled": "default" },
  },
  sendPrivate: {
    backgroundColor: {
      default: neutral.n800,
      [env.hoverable]: { default: neutral.n800, ":hover": neutral.n900, ":disabled": neutral.n200 },
      ":disabled": neutral.n200,
    },
  },
  sendOrb: {
    backgroundColor: {
      default: violet.v600,
      [env.hoverable]: { default: violet.v600, ":hover": violet.v700, ":disabled": neutral.n200 },
      ":disabled": neutral.n200,
    },
  },
  sendErrorRow: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.s2,
    marginTop: space.s2,
  },
  sendError: { margin: 0, fontSize: text.xs, color: danger.d700 },
  retryBtn: {
    flexShrink: 0,
    display: "inline-flex",
    alignItems: "center",
    gap: space.s1,
    height: 24,
    paddingInline: space.s2,
    borderRadius: radii.field,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: danger.d200,
    backgroundColor: { default: danger.d50, [env.hoverable]: { default: danger.d50, ":hover": danger.d100 } },
    fontFamily: "inherit",
    fontSize: text.xs2,
    fontWeight: weight.semibold,
    color: danger.d700,
    cursor: "pointer",
  },
  boardAsk: { display: "flex", flexDirection: "column", alignItems: "flex-start", gap: space.s2, marginTop: space.s2 },
  boardAskText: { margin: 0, fontSize: text.xs, color: ink.muted },

  /** One tip under the box: quiet, a line or two, and it changes. */
  tip: {
    // In a short window the messages need its two lines more than it does.
    display: { default: "flex", [env.shortWindow]: "none" },
    alignItems: "flex-start",
    gap: space.s2,
    marginTop: space.s2,
    paddingInlineStart: space.s1,
  },
  tipMark: { flexShrink: 0, marginTop: 3 },
  tipText: { margin: 0, minWidth: 0, flexGrow: 1, fontSize: text.xs, lineHeight: leading.xs, color: neutral.n500 },
  tipLabel: { fontWeight: weight.bold, color: violet.v700 },
  /** An example to ask: pressing it puts it in the box. */
  tipExample: {
    borderWidth: 0,
    borderRadius: 6,
    backgroundColor: { default: violet.v50, [env.hoverable]: { default: violet.v50, ":hover": violet.v100 } },
    paddingInline: space.s1,
    fontFamily: "inherit",
    fontSize: "inherit",
    lineHeight: "inherit",
    fontWeight: weight.semibold,
    color: violet.v700,
    textDecorationLine: "underline",
    textDecorationColor: violet.v200,
    textUnderlineOffset: 2,
    cursor: "pointer",
  },
  tipClose: {
    display: "grid",
    width: 24,
    height: 24,
    flexShrink: 0,
    placeItems: "center",
    borderWidth: 0,
    borderRadius: radii.field,
    backgroundColor: { default: "transparent", [env.hoverable]: { default: "transparent", ":hover": neutral.n100 } },
    color: neutral.n400,
    cursor: "pointer",
  },

  /** Your own thread with Orb, empty: what to ask, a handful at a time. */
  ideas: { display: "flex", width: "100%", flexDirection: "column", gap: space.s1_5, marginTop: space.s3 },
  ideasHead: { display: "flex", alignItems: "center", justifyContent: "space-between" },
  ideasLabel: {
    fontSize: text.xs2,
    fontWeight: weight.bold,
    letterSpacing: "0.04em",
    textTransform: "uppercase",
    color: violet.v700,
  },
  ideasMore: {
    display: "inline-flex",
    height: 26,
    alignItems: "center",
    gap: space.s1,
    borderWidth: 0,
    borderRadius: radii.field,
    backgroundColor: { default: "transparent", [env.hoverable]: { default: "transparent", ":hover": violet.v50 } },
    paddingInline: space.s2,
    fontFamily: "inherit",
    fontSize: text.xs,
    fontWeight: weight.semibold,
    color: violet.v800,
    cursor: "pointer",
  },
  idea: {
    display: "flex",
    width: "100%",
    minHeight: 40,
    alignItems: "center",
    borderRadius: radii.control,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: { default: violet.v100, [env.hoverable]: { default: violet.v100, ":hover": violet.v300 } },
    backgroundColor: { default: surface.raised, [env.hoverable]: { default: surface.raised, ":hover": violet.v50 } },
    paddingInline: space.s3,
    fontFamily: "inherit",
    fontSize: text.sm,
    textAlign: "start",
    color: violet.v900,
    cursor: "pointer",
  },
  /** Where Orb draws, said where people would otherwise ask it to. */
  drawNote: {
    display: "flex",
    width: "100%",
    boxSizing: "border-box",
    alignItems: "flex-start",
    gap: space.s2_5,
    marginTop: space.s3,
    borderRadius: radii.control,
    backgroundColor: neutral.n100,
    paddingInline: space.s3,
    paddingBlock: space.s2_5,
    textAlign: "start",
  },
  drawNoteIcon: { flexShrink: 0, marginTop: 2, color: accent.a700 },
  drawNoteText: { margin: 0, fontSize: text.xs, lineHeight: leading.xs, color: neutral.n800 },
  drawNoteLink: {
    marginTop: space.s1,
    borderWidth: 0,
    backgroundColor: "transparent",
    padding: 0,
    fontFamily: "inherit",
    fontSize: text.xs,
    fontWeight: weight.semibold,
    color: accent.a700,
    textDecorationLine: "underline",
    textUnderlineOffset: 2,
    cursor: "pointer",
  },
});

export interface MeetingTimelineProps {
  /** Room messages and this viewer's private ones; `to` marks a private one. */
  messages: readonly TimelineChatInput[];
  self: string;
  /** Sends to the room, or privately to one person when `to` is given. */
  onSendMessage: (text: string, to: { id: string; name: string } | undefined) => Promise<boolean>;
  /**
   * Orb, the board's assistant. Undefined where Orb has no part in the room;
   * null while it is away — it lives on the board, and the board is closed.
   */
  orb?: MeetingAssistant | null;
  /** Orb's conversations so far, for while Orb is away; Orb's own entries win while it is here. */
  orbHistory?: MeetingAssistant["entries"];
  /** The room's stream and the private ones. Omit for the room's alone. */
  threads?: TimelineThreadsProps;
  /** Asks Orb to catch this viewer up, in their own thread with it. */
  onCatchUp?: () => void;
  /**
   * Teaching Orb: a tip under the box and questions to try in your own thread
   * with it. What the meeting knows that the tips depend on; omit for none.
   */
  orbTeaching?: { transcribing: boolean; paletteShortcut?: string };
  /**
   * What people say. Shown here and nowhere else; the switch is this
   * viewer's, and the spoken language is set from the microphone menu.
   */
  speech: {
    shown: boolean;
    entries: CaptionTranscriptSource;
    onToggle: () => void;
  };
  /** Pending raised hands, for a moderator to answer. Omit for anyone else. */
  hands?: {
    queue: HandRaise[];
    serverClockOffsetMs: number;
    onResolve: (userId: string) => void;
  };
  /**
   * Opens the board, for a question asked of Orb while it is closed. Omit
   * where this viewer can't open it.
   */
  onOpenBoard?: () => void;
  onClose?: () => void;
  /** Inside a bottom sheet, which has its own title and close. */
  hideHeader?: boolean;
  /**
   * Docked in the room's side column, whose header already says "Chat" and
   * carries the speech switch: no title, no switch here.
   */
  embedded?: boolean;
  /** The sheet lifts itself above the keyboard; the panel must not add its own offset. */
  embeddedInSheet?: boolean;
  sx?: StyleXStyles;
}

function timelineThreadKey(thread: TimelineThread): string {
  if (thread.kind === "room") return "room";
  if (thread.kind === "orb") return "orb";
  return `private:${thread.withId}`;
}

interface TimelineComposerProps {
  thread: TimelineThread;
  threadKey: string;
  inRoom: boolean;
  withOrb: boolean;
  partnerName: string;
  partnerAway: boolean;
  orb: MeetingAssistant | null | undefined;
  orbHere: boolean;
  orbTeaching?: { transcribing: boolean; paletteShortcut?: string };
  threads?: TimelineThreadsProps;
  embeddedInSheet: boolean;
  tipTurn: number;
  externalError: string | null;
  onClearExternalError: () => void;
  onAskOrb: (question: string, target: TimelineThread) => Promise<{ error: string | null; offerBoard?: boolean }>;
  onSendMessage: (text: string, to: { id: string; name: string } | undefined) => Promise<boolean>;
  onSent: () => void;
  onCatchUp?: () => void;
  onOpenBoard?: () => void;
  fillBoxRef: React.RefObject<((text: string) => void) | null>;
}

function TimelineComposer({
  thread,
  threadKey,
  inRoom,
  withOrb,
  partnerName,
  partnerAway,
  orb,
  orbHere,
  orbTeaching,
  threads,
  embeddedInSheet,
  tipTurn,
  externalError,
  onClearExternalError,
  onAskOrb,
  onSendMessage,
  onSent,
  onCatchUp,
  onOpenBoard,
  fillBoxRef,
}: TimelineComposerProps) {
  // Isolate drafts and errors per thread so switching between Everyone, Private
  // with Orb, and DMs never leaks typed text or a failed request across tabs.
  const [draftsByThread, setDraftsByThread] = React.useState<Record<string, string>>({});
  const [errorsByThread, setErrorsByThread] = React.useState<Record<string, string | null>>({});
  const [retryableByThread, setRetryableByThread] = React.useState<Record<string, boolean>>({});
  const inputValue = draftsByThread[threadKey] ?? "";
  const sendError = errorsByThread[threadKey] ?? null;
  const canRetry = retryableByThread[threadKey] ?? false;

  const setInputValue = React.useCallback(
    (next: string | ((current: string) => string)) => {
      setDraftsByThread((prev) => {
        const current = prev[threadKey] ?? "";
        const value = typeof next === "function" ? next(current) : next;
        if (value === current) return prev;
        return { ...prev, [threadKey]: value };
      });
    },
    [threadKey],
  );
  const setSendError = React.useCallback(
    (next: string | null, retryable = false) => {
      setErrorsByThread((prev) => (prev[threadKey] === next ? prev : { ...prev, [threadKey]: next }));
      setRetryableByThread((prev) => (prev[threadKey] === retryable ? prev : { ...prev, [threadKey]: retryable }));
    },
    [threadKey],
  );
  const composerId = React.useId();
  const mentionId = React.useId();
  const hintId = React.useId();
  /**
   * A send in flight. One message is one send: a second Enter before the first
   * returns must not post it again (to everyone, or as a second Orb run).
   * A ref, so two presses in one frame both see it; the state drives the button.
   */
  const sendingRef = React.useRef(false);
  const [sending, setSending] = React.useState(false);
  const ownKeyboardOffset = useIOSKeyboard();
  const keyboardOffset = embeddedInSheet ? 0 : ownKeyboardOffset;
  const inputRef = React.useRef<HTMLTextAreaElement>(null);

  // The box grows with what is written, a few lines at most, then scrolls: a
  // one-line field scrolled a long message sideways and hid its start.
  React.useLayoutEffect(() => {
    const box = inputRef.current;
    if (!box) return;
    box.style.height = "auto";
    box.style.height = `${Math.min(box.scrollHeight, COMPOSER_MAX_HEIGHT_PX)}px`;
  }, [inputValue]);

  // "@Orb" is offered while it is still being typed, where people write to
  // each other: in the room, Orb answers everyone; in private, the two of you.
  // In your own thread with Orb everything written is for Orb already.
  const [mentionDismissedFor, setMentionDismissedFor] = React.useState<string | null>(null);
  const offerOrb =
    orbHere && !withOrb && !partnerAway && isOrbMentionPrefix(inputValue) && mentionDismissedFor !== inputValue;
  const addressingOrb = orbHere && (withOrb || orbQuestion(inputValue) !== null);
  const completeMention = () => {
    setInputValue(withOrbMention(inputValue));
    setSendError(null);
    onClearExternalError();
    inputRef.current?.focus();
  };

  const [tipsOff, setTipsOff] = React.useState(loadOrbTipsOff);
  const tips =
    orb && orb.available && orbTeaching && inRoom && !tipsOff
      ? orbTips({
          canDraw: orb.canDraw,
          transcribing: orbTeaching.transcribing && Boolean(onCatchUp),
          orbThread: Boolean(threads?.orb),
          privateChats: (threads?.people.length ?? 0) > 0,
          paletteShortcut: orbTeaching.paletteShortcut,
        })
      : [];
  const tip = tips.length > 0 ? tips[tipTurn % tips.length] : undefined;
  const putInBox = (text: string) => {
    setInputValue(text);
    setSendError(null);
    onClearExternalError();
    inputRef.current?.focus();
  };
  React.useEffect(() => {
    fillBoxRef.current = putInBox;
  });
  const turnTipsOff = () => {
    saveOrbTipsOff();
    setTipsOff(true);
  };

  const submitQueuedOrb = async (queued: { question: string; thread: TimelineThread; sentText: string; threadKey: string }) => {
    if (sendingRef.current) return;
    sendingRef.current = true;
    setSending(true);
    try {
      const result = await onAskOrb(queued.question, queued.thread);
      if (result.offerBoard) offerBoardFor(queued);
      if (result.error) {
        setErrorsByThread((prev) =>
          prev[queued.threadKey] === result.error ? prev : { ...prev, [queued.threadKey]: result.error ?? null },
        );
        setRetryableByThread((prev) =>
          prev[queued.threadKey] === !result.offerBoard
            ? prev
            : { ...prev, [queued.threadKey]: !result.offerBoard },
        );
        return;
      }
      setErrorsByThread((prev) => (prev[queued.threadKey] === null ? prev : { ...prev, [queued.threadKey]: null }));
      setRetryableByThread((prev) =>
        prev[queued.threadKey] === false ? prev : { ...prev, [queued.threadKey]: false },
      );
      onClearExternalError();
      setDraftsByThread((prev) =>
        prev[queued.threadKey] === queued.sentText ? { ...prev, [queued.threadKey]: "" } : prev,
      );
      onSent();
    } catch {
      setErrorsByThread((prev) => ({ ...prev, [queued.threadKey]: "Message not sent. Wait a moment and try again." }));
      setRetryableByThread((prev) => ({ ...prev, [queued.threadKey]: true }));
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  };

  const orbReady = Boolean(orb && (orb.live || !orb.available));
  const { pendingBoardAsk, offerBoardFor, startOpeningBoard, clearBoardAsk } = useOrbBoardAsk<{
    question: string;
    thread: TimelineThread;
    sentText: string;
    threadKey: string;
  }>({
    orbReady,
    onSubmitPayload: submitQueuedOrb,
    onTimeout: (message, payload) => {
      setErrorsByThread((prev) => ({ ...prev, [payload.threadKey]: message }));
      setRetryableByThread((prev) => ({ ...prev, [payload.threadKey]: false }));
    },
  });
  const boardAsk = pendingBoardAsk?.payload.threadKey === threadKey ? pendingBoardAsk.state : null;

  const submit = async () => {
    if (sendingRef.current) return;
    const sentText = inputValue;
    const trimmed = sentText.trim();
    if (!trimmed || trimmed.length > MAX_MESSAGE_LENGTH) return;
    if (thread.kind === "private" && partnerAway) return;
    const question = withOrb ? trimmed : orbHere ? orbQuestion(trimmed) : null;
    sendingRef.current = true;
    setSending(true);
    try {
      if (question !== null) {
        const result = await onAskOrb(question, thread);
        if (result.offerBoard) offerBoardFor({ question, thread, sentText, threadKey });
        if (result.error) {
          setSendError(result.error, !result.offerBoard);
          inputRef.current?.focus();
          return;
        }
      } else {
        const to = thread.kind === "private" ? { id: thread.withId, name: partnerName } : undefined;
        const sent = await onSendMessage(trimmed, to);
        if (!sent) {
          setSendError("Message not sent. Wait a moment and try again.", true);
          inputRef.current?.focus();
          return;
        }
      }
    } catch {
      setSendError("Message not sent. Wait a moment and try again.", true);
      inputRef.current?.focus();
      return;
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
    setSendError(null);
    onClearExternalError();
    clearBoardAsk((payload) => payload.threadKey === threadKey);
    // What was typed while it was sending is the next message, not this one.
    setInputValue((current) => (current === sentText ? "" : current));
    onSent();
    inputRef.current?.focus();
  };

  // Short enough to fit a phone or a 300px panel whole: who it goes to, no more.
  const placeholder = withOrb
    ? `Ask ${ORB_NAME}`
    : inRoom
      ? "Message everyone"
      : partnerAway
        ? `${partnerName} has left the meeting`
        : `Message ${partnerName}`;
  // Over the box, only when it says something the placeholder does not: a
  // message to the room is the default and needs no label.
  const audienceLabel = withOrb
    ? null
    : !inRoom
      ? `Private to ${partnerName}`
      : addressingOrb
        ? `To ${ORB_NAME} · everyone sees`
        : null;
  // Under the box, once: who sees it, where that is not everyone.
  const hint = withOrb
    ? "Only you see this. It isn't recorded."
    : !inRoom && orbHere
      ? `@${ORB_NAME} answers just you two`
      : null;
  const activeError = sendError ?? externalError;

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (offerOrb) completeMention();
        else void submit();
      }}
      {...stylex.props(
        styles.composer,
        styles.composerForm,
        keyboardOffset > 0 && styles.composerKeyboardOffset(keyboardOffset),
      )}
    >
      {offerOrb && (
        <button
          type="button"
          id={mentionId}
          onMouseDown={(event) => event.preventDefault()}
          onClick={completeMention}
          {...stylex.props(pressable.base, motion.tint, focus.ring, styles.mention, enter.fade)}
        >
          <OrbMark sizePx={28} />
          <span {...stylex.props(styles.mentionText)}>
            <span {...stylex.props(styles.mentionName)}>@{ORB_NAME}</span>
            <span {...stylex.props(styles.mentionHint, layout.truncate)}>
              {!orb
                ? "Lives on the board. Open the board to ask."
                : inRoom
                  ? "Answers from the board and the call. Everyone sees the answer."
                  : `Answers just you and ${partnerName}.`}
            </span>
          </span>
        </button>
      )}
      <div
        {...stylex.props(
          styles.field,
          withOrb || addressingOrb ? styles.fieldOrb : !inRoom && styles.fieldPrivate,
        )}
      >
        {audienceLabel && (
          <div {...stylex.props(styles.fieldHead)}>
            <span {...stylex.props(styles.audience, !inRoom ? styles.audiencePrivate : styles.audienceOrb)}>
              {!inRoom && <Lock size={10} strokeWidth={2.75} aria-hidden="true" />}
              {audienceLabel}
            </span>
          </div>
        )}
        <div {...stylex.props(styles.composerRow)}>
          <textarea
            ref={inputRef}
            id={composerId}
            name="message"
            rows={1}
            value={inputValue}
            disabled={partnerAway}
            onChange={(event) => {
              setInputValue(event.target.value);
              if (sendError) setSendError(null);
              if (externalError) onClearExternalError();
              clearBoardAsk((payload) => payload.threadKey === threadKey);
            }}
            onInput={(event) => {
              const next = event.currentTarget.value;
              if (next !== inputValue) {
                setInputValue(next);
                if (sendError) setSendError(null);
                if (externalError) onClearExternalError();
                clearBoardAsk((payload) => payload.threadKey === threadKey);
              }
            }}
            onKeyDown={(event) => {
              // Enter sends, as it did in the one-line field; Shift+Enter
              // starts a new line. (isKey ignores a key that finishes an IME word.)
              if (isKey(event.nativeEvent, "Enter") && !event.shiftKey) {
                event.preventDefault();
                event.currentTarget.form?.requestSubmit();
                return;
              }
              if (offerOrb && isKey(event.nativeEvent, "Tab")) {
                event.preventDefault();
                completeMention();
              } else if (offerOrb && isKey(event.nativeEvent, "Escape")) {
                event.stopPropagation();
                setMentionDismissedFor(inputValue);
              }
            }}
            aria-label={
              withOrb ? `Private question to ${ORB_NAME}` : inRoom ? "Message everyone" : `Private message to ${partnerName}`
            }
            aria-describedby={[offerOrb ? mentionId : null, hint ? hintId : null].filter(Boolean).join(" ") || undefined}
            placeholder={placeholder}
            maxLength={MAX_MESSAGE_LENGTH}
            autoComplete="off"
            {...stylex.props(styles.input)}
          />
          <button
            type="submit"
            aria-label={addressingOrb ? `Ask ${ORB_NAME}` : "Send message"}
            disabled={!inputValue.trim() || partnerAway || sending}
            {...stylex.props(
              pressable.base,
              motion.tint,
              focus.ring,
              styles.send,
              !inRoom && styles.sendPrivate,
              addressingOrb && styles.sendOrb,
            )}
          >
            <Send size={16} />
          </button>
        </div>
      </div>
      {boardAsk ? (
        <div role="status" {...stylex.props(styles.boardAsk)}>
          <p {...stylex.props(styles.boardAskText)}>{activeError}</p>
          <Button
            size="sm"
            disabled={boardAsk === "opening"}
            onClick={() => {
              startOpeningBoard();
              onOpenBoard?.();
            }}
          >
            {boardAsk === "opening" ? "Opening the board…" : "Open board and ask"}
          </Button>
        </div>
      ) : activeError ? (
        <div role="status" {...stylex.props(styles.sendErrorRow)}>
          <p {...stylex.props(styles.sendError)}>{activeError}</p>
          {canRetry && inputValue.trim() && !sending && (
            <button
              type="button"
              onClick={() => void submit()}
              {...stylex.props(pressable.base, motion.tint, focus.ring, styles.retryBtn)}
            >
              <RefreshCw size={11} aria-hidden="true" />
              Retry
            </button>
          )}
        </div>
      ) : hint ? (
        <p id={hintId} {...stylex.props(styles.hint, withOrb && styles.hintOrb)}>
          {withOrb && <Lock size={11} strokeWidth={2.5} aria-hidden="true" />}
          {hint}
        </p>
      ) : (
        tip && (
          <div {...stylex.props(styles.tip, enter.fade)} key={tip.id}>
            <span {...stylex.props(styles.tipMark)}>
              <OrbMark sizePx={12} />
            </span>
            <p {...stylex.props(styles.tipText)}>
              <span {...stylex.props(styles.tipLabel)}>Tip </span>
              {tip.text}
              {tip.action?.kind === "catch-up" && onCatchUp && (
                <button
                  type="button"
                  onClick={onCatchUp}
                  title={`Asks ${ORB_NAME} in your own thread. Nobody else sees it.`}
                  {...stylex.props(focus.ring, styles.tipExample)}
                >
                  {tip.action.label}
                </button>
              )}
              {tip.example && (
                <button
                  type="button"
                  onClick={() => putInBox(tip.example ?? "")}
                  title="Put this in the box"
                  {...stylex.props(focus.ring, styles.tipExample)}
                >
                  {tip.example}
                </button>
              )}
            </p>
            <Tooltip content="Turn off tips" side="top">
              <button
                type="button"
                onClick={turnTipsOff}
                aria-label="Turn off tips"
                {...stylex.props(pressable.base, motion.tint, focus.ring, styles.tipClose)}
              >
                <X size={13} strokeWidth={2} />
              </button>
            </Tooltip>
          </div>
        )
      )}
    </form>
  );
}

/**
 * The meeting's running record: what was written, what was said, and who is
 * waiting to speak, in one column — and the private threads beside it, one
 * per person and one with Orb.
 */
export function MeetingTimeline({
  messages,
  self,
  onSendMessage,
  orb,
  orbHistory,
  threads,
  onCatchUp,
  orbTeaching,
  speech,
  hands,
  onOpenBoard,
  onClose,
  hideHeader = false,
  embedded = false,
  embeddedInSheet = false,
  sx,
}: MeetingTimelineProps) {
  const [sharedIds, setSharedIds] = React.useState<ReadonlySet<string>>(() => new Set());
  const [sharingIds, setSharingIds] = React.useState<ReadonlySet<string>>(() => new Set());
  const [externalErrorsByThread, setExternalErrorsByThread] = React.useState<Record<string, string | null>>({});
  const streamRef = React.useRef<HTMLDivElement>(null);
  const fillBoxRef = React.useRef<((text: string) => void) | null>(null);
  // Follow new entries only while the reader is at the bottom, so scrolling
  // back through the meeting is never yanked away by the next sentence.
  const pinnedToBottomRef = React.useRef(true);

  const thread = threads?.active ?? ROOM_THREAD;
  const threadKey = timelineThreadKey(thread);
  const externalError = externalErrorsByThread[threadKey] ?? null;
  const setExternalError = React.useCallback(
    (error: string | null) => {
      setExternalErrorsByThread((prev) => (prev[threadKey] === error ? prev : { ...prev, [threadKey]: error }));
    },
    [threadKey],
  );
  const inRoom = thread.kind === "room";
  const withOrb = thread.kind === "orb";
  const partner =
    thread.kind === "private" ? threads?.threads.find((candidate) => candidate.withId === thread.withId) : undefined;
  const partnerName = partner?.withName ?? "them";
  const partnerAway = thread.kind === "private" && !partner?.present;
  const orbHere = orb !== undefined;
  const orbEntries = orb?.entries ?? orbHistory;
  const speechEntries = useCaptionEntries(speech.entries, speech.shown);
  const items = React.useMemo(
    () =>
      buildTimeline({
        chat: messages,
        speech: speech.shown ? speechEntries : [],
        orb: orbEntries ?? [],
        self,
        thread,
      }),
    [messages, speech.shown, speechEntries, orbEntries, self, thread],
  );
  // Orb works on one question per thread at a time; this thread's, if any.
  const audience = threadAudience(thread, self);
  const orbRun = orb?.runs.find((run) => audienceKey(run.audience) === audienceKey(audience)) ?? null;
  // The newest of Orb's entries is the one it is working on while a run lasts.
  const workingOrbItemId = orbRun ? lastOrbWorkId(items) : undefined;
  const speechArriving = speech.shown && speechEntries.some((entry) => !entry.isFinal);
  const pendingHands = React.useMemo(
    () => [...(hands?.queue ?? [])].sort((a, b) => a.raisedAt - b.raisedAt),
    [hands?.queue],
  );

  const handleScroll = React.useCallback(() => {
    const container = streamRef.current;
    if (!container) return;
    pinnedToBottomRef.current = container.scrollHeight - container.scrollTop - container.clientHeight < 80;
  }, []);

  React.useEffect(() => {
    const container = streamRef.current;
    pinnedToBottomRef.current = true;
    if (!container) return;
    // Start from the top on thread change so empty headers/prompts aren't clipped;
    // the items effect immediately scrolls to the bottom when entries exist.
    container.scrollTop = 0;
  }, [threadKey]);

  React.useEffect(() => {
    const container = streamRef.current;
    // Nothing yet, nothing to follow: an empty thread is read from its top,
    // where Orb's thread puts its title over the questions to try.
    if (!container || !pinnedToBottomRef.current || items.length === 0) return;
    container.scrollTop = container.scrollHeight;
  }, [items]);

  // One tip per opening of the Chat, and the next after each message you
  // send; the next opening, here or in the next meeting, starts on the one
  // after. Only in the room's stream, only while Orb is here to try it on.
  const [tipTurn, setTipTurn] = React.useState(loadOrbTipTurn);
  React.useEffect(() => {
    saveOrbTipTurn(tipTurn + 1);
  }, [tipTurn]);
  // Questions to try in your own thread with Orb: a different handful each
  // time, and another on asking for one.
  const [ideaShift, setIdeaShift] = React.useState(0);
  const ideas = orbQuestionIdeas(tipTurn + ideaShift, orbTeaching?.transcribing ?? false, Boolean(orb));

  // What was said and written to the room lately: "what did I miss?" is as
  // much about the chat as about the call.
  const saidLately = () => recentConversation({ said: readCaptionEntries(speech.entries), chat: messages, orb: orbEntries }, Date.now());
  const askOrb = async (question: string, target: TimelineThread): Promise<{ error: string | null; offerBoard?: boolean }> => {
    if (!question) return { error: withOrb ? "Write your question first." : `Write your question after @${ORB_NAME}.` };
    if (!orb) {
      if (onOpenBoard) {
        return { error: `${ORB_NAME} needs the board for this. Your question is saved.`, offerBoard: true };
      }
      return { error: `${ORB_NAME} works on the board. Open the board, then ask again.` };
    }
    if (!orb.available) return { error: `${ORB_NAME} isn't set up on this server.` };
    if (!orb.live) return { error: `${ORB_NAME} can't be reached right now. Try again in a moment.` };
    const busy = orb.runs.find((run) => audienceKey(run.audience) === audienceKey(threadAudience(target, self)));
    if (busy) {
      return {
        error: `${ORB_NAME} is answering ${busy.requesterUserId === self ? "you" : busy.requesterName}. Ask again in a moment.`,
      };
    }
    const request: AssistantAudienceRequest =
      target.kind === "room"
        ? { kind: "room" }
        : target.kind === "orb"
          ? { kind: "private" }
          : { kind: "private", with: target.withId };
    return { error: await orb.prompt(question, { audience: request, said: saidLately() }) };
  };

  // An answer seen in private can be put to the room, as yours — once, with
  // inline confirmation so double-clicking does not spam duplicates.
  const shareWithRoom = async (itemId: string, text: string) => {
    if (sharedIds.has(itemId) || sharingIds.has(itemId)) return;
    setSharingIds((current) => new Set(current).add(itemId));
    try {
      const sent = await onSendMessage(sharedOrbAnswer(text, MAX_MESSAGE_LENGTH), undefined);
      setExternalError(sent ? null : "Not shared. Wait a moment and try again.");
      if (sent) {
        setSharedIds((current) => new Set(current).add(itemId));
      }
    } finally {
      setSharingIds((current) => {
        const next = new Set(current);
        next.delete(itemId);
        return next;
      });
    }
  };

  const orbLabel = (item: Extract<TimelineItem, { kind: "orb-reply" }>) =>
    withOrb
      ? undefined
      : !inRoom
        ? "just you two"
        : item.askedBy
          ? `replying to ${item.askedBy.participant === self ? "you" : firstName(item.askedBy.userName)}`
          : undefined;

  // What Orb drew: anyone can look at it; whoever asked can take it back, once.
  const [undone, setUndone] = React.useState<ReadonlySet<string>>(() => new Set());
  const stepActions = (item: Extract<TimelineItem, { kind: "orb-steps" }>) => {
    const { pageId, created, changed } = item;
    const drawn = [...created, ...changed];
    if (!orb || !pageId || drawn.length === 0 || item.id === workingOrbItemId) return {};
    return {
      onShow: () => orb.showShapes(pageId, drawn),
      onUndo:
        created.length > 0 && item.askedBy?.participant === self && !undone.has(item.id)
          ? () => {
              const error = orb.removeShapes(created);
              setExternalError(error);
              if (!error) setUndone((current) => new Set(current).add(item.id));
            }
          : undefined,
    };
  };

  const renderItem = (item: TimelineItem) =>
    item.kind === "orb-reply" || item.kind === "orb-steps" || item.kind === "orb-notice" ? (
      <OrbEntry
        key={`${item.kind}:${item.id}`}
        item={item}
        working={item.id === workingOrbItemId}
        label={item.kind === "orb-reply" ? orbLabel(item) : undefined}
        shared={item.kind === "orb-reply" && sharedIds.has(item.id)}
        sharing={item.kind === "orb-reply" && sharingIds.has(item.id)}
        onShare={item.kind === "orb-reply" && item.done && !inRoom ? () => void shareWithRoom(item.id, item.text) : undefined}
        {...(item.kind === "orb-steps" ? stepActions(item) : {})}
      />
    ) : (
      <TimelineEntry key={`${item.kind}:${item.id}`} item={item} inPrivate={!inRoom} withOrb={withOrb} />
    );

  return (
    <div {...stylex.props(sidePanel.shell, enter.panel, styles.shell, sx)}>
      {!hideHeader && !embedded && (
        <div {...stylex.props(sidePanel.header)}>
          <div {...stylex.props(styles.headerMain)}>
            <h2 {...stylex.props(styles.title)}>Conversation</h2>
          </div>
          <div {...stylex.props(styles.headerTools)}>
            <SpeechSwitch shown={speech.shown} arriving={speechArriving} onToggle={speech.onToggle} />
            {onClose && (
              <button
                type="button"
                onClick={onClose}
                aria-label="Close the conversation"
                {...stylex.props(pressable.base, motion.tint, focus.ring, sidePanel.close)}
              >
                <X size={16} />
              </button>
            )}
          </div>
        </div>
      )}

      {threads && (
        <TimelineThreads
          {...threads}
          end={
            hideHeader && !embedded ? (
              <SpeechSwitch shown={speech.shown} arriving={speechArriving} onToggle={speech.onToggle} />
            ) : undefined
          }
        />
      )}
      {!threads && hideHeader && !embedded && (
        <div {...stylex.props(styles.chipRow)}>
          <SpeechSwitch shown={speech.shown} arriving={speechArriving} onToggle={speech.onToggle} />
        </div>
      )}

      {inRoom && hands && pendingHands.length > 0 && (
        <RaisedHands
          hands={pendingHands}
          serverClockOffsetMs={hands.serverClockOffsetMs}
          onResolve={hands.onResolve}
        />
      )}

      <div
        ref={streamRef}
        onScroll={handleScroll}
        role="log"
        aria-live="polite"
        aria-label="Conversation"
        {...stylex.props(sidePanel.body, layout.minZero)}
      >
        {withOrb ? (
          <div {...stylex.props(styles.stream)}>
            {items.length === 0 ? (
              <div {...stylex.props(styles.empty)}>
                <OrbMark sizePx={32} />
                <p {...stylex.props(styles.emptyTitle)}>Ask {ORB_NAME} anything</p>
                <p {...stylex.props(styles.emptyBody)}>About the board, or what was said.</p>
                {orbTeaching && (
                  <>
                    <div role="group" aria-label="Questions to try" {...stylex.props(styles.ideas)}>
                      <div {...stylex.props(styles.ideasHead)}>
                        <span {...stylex.props(styles.ideasLabel)}>Try asking</span>
                        <button
                          type="button"
                          onClick={() => setIdeaShift((shift) => shift + 1)}
                          {...stylex.props(pressable.base, motion.tint, focus.ring, styles.ideasMore)}
                        >
                          <RefreshCw size={12} strokeWidth={2.25} aria-hidden="true" />
                          Other ideas
                        </button>
                      </div>
                      {ideas.map((idea) => (
                        <button
                          key={idea}
                          type="button"
                          onClick={() => fillBoxRef.current?.(idea)}
                          {...stylex.props(pressable.base, motion.tint, focus.ring, styles.idea)}
                        >
                          {idea}
                        </button>
                      ))}
                    </div>
                    {/* Orb never draws in a private thread — everyone sees the
                        board — so whoever asks for a drawing here would get
                        words and no idea why. Said where they would ask. */}
                    <div {...stylex.props(styles.drawNote)}>
                      <Pencil size={14} strokeWidth={2} aria-hidden="true" {...stylex.props(styles.drawNoteIcon)} />
                      <div>
                        <p {...stylex.props(styles.drawNoteText)}>
                          {orb?.canDraw
                            ? `${ORB_NAME} draws only where everyone can see it. To have it draw, ask with @${ORB_NAME} in Everyone.`
                            : `${ORB_NAME} draws only in Everyone, for people with the pen.`}
                        </p>
                        {threads && (
                          <button
                            type="button"
                            onClick={() => threads.onSelect(ROOM_THREAD)}
                            {...stylex.props(focus.ring, styles.drawNoteLink)}
                          >
                            Go to Everyone
                          </button>
                        )}
                      </div>
                    </div>
                  </>
                )}
              </div>
            ) : (
              items.map(renderItem)
            )}
          </div>
        ) : !inRoom ? (
          <div {...stylex.props(styles.stream)}>
            <p {...stylex.props(styles.privacy)}>
              <Lock size={12} strokeWidth={2.5} aria-hidden="true" {...stylex.props(styles.privacyIcon)} />
              {partnerAway
                ? `${partnerName} has left the meeting. You can read this, but new messages can't reach them.`
                : `Only you and ${partnerName} see this. It isn't recorded or in the summary.`}
            </p>
            {items.length === 0 ? (
              <div {...stylex.props(styles.empty)}>
                <MessageSquareLock size={28} strokeWidth={1.5} {...stylex.props(styles.emptyGlyph)} />
                <p {...stylex.props(styles.emptyTitle)}>Private with {partnerName}</p>
                <p {...stylex.props(styles.emptyBody)}>
                  Write something only {partnerName} will see.
                  {orbHere && ` @${ORB_NAME} here answers just the two of you.`}
                </p>
              </div>
            ) : (
              items.map(renderItem)
            )}
          </div>
        ) : items.length === 0 ? (
          <div {...stylex.props(styles.empty)}>
            <MessageSquareText size={28} strokeWidth={1.5} {...stylex.props(styles.emptyGlyph)} />
            <p {...stylex.props(styles.emptyTitle)}>No messages yet</p>
            <p {...stylex.props(styles.emptyBody)}>
              {speech.shown
                ? "Messages and the transcript show up here."
                : "Messages and raised hands show up here."}
              {orbHere && ` Start with @${ORB_NAME} to ask about the board.`}
            </p>
          </div>
        ) : (
          <div {...stylex.props(styles.stream)}>
            {orb && onCatchUp && (
              <button
                type="button"
                onClick={onCatchUp}
                {...stylex.props(pressable.base, motion.tint, focus.ring, styles.catchUp)}
              >
                <OrbMark sizePx={20} />
                {ORB_NAME}, catch me up
              </button>
            )}
            <p {...stylex.props(styles.note)}>Chat is deleted when the meeting ends.</p>
            {items.map(renderItem)}
          </div>
        )}
      </div>

      {orbRun && orb && (
        <OrbRunBar
          run={orbRun}
          self={self}
          canCancel={orb.mayCancel(orbRun)}
          onCancel={() => orb.cancel(orbRun.id)}
        />
      )}

      <TimelineComposer
        thread={thread}
        threadKey={threadKey}
        inRoom={inRoom}
        withOrb={withOrb}
        partnerName={partnerName}
        partnerAway={partnerAway}
        orb={orb}
        orbHere={orbHere}
        orbTeaching={orbTeaching}
        threads={threads}
        embeddedInSheet={embeddedInSheet}
        tipTurn={tipTurn}
        externalError={externalError}
        onClearExternalError={() => setExternalError(null)}
        onAskOrb={askOrb}
        onSendMessage={onSendMessage}
        onSent={() => {
          pinnedToBottomRef.current = true;
          const container = streamRef.current;
          if (container) container.scrollTop = container.scrollHeight;
          setTipTurn((turn) => turn + 1);
          setIdeaShift((shift) => shift + 1);
        }}
        onCatchUp={onCatchUp}
        onOpenBoard={onOpenBoard}
        fillBoxRef={fillBoxRef}
      />
    </div>
  );
}
