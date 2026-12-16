import * as React from "react";
import { isKey } from "@orbmeet/ui/keyboard";
import { Button, Tooltip } from "@orbmeet/ui/react";
import { enter } from "@orbmeet/ui/styles/animations";
import { focus, layout, motion, pressable } from "@orbmeet/ui/styles/atoms";
import * as stylex from "@stylexjs/stylex";
import { Lock, RefreshCw, Send, X } from "lucide-react";
import { useIOSKeyboard } from "@/lib/hooks/use-ios-keyboard";
import {
  isOrbMentionPrefix,
  ORB_NAME,
  orbQuestion,
  withOrbMention,
  type MeetingAssistant,
} from "@/modules/meetings/client/orb";
import {
  loadOrbTipsOff,
  orbTips,
  saveOrbTipsOff,
} from "@/modules/meetings/client/orb-tips";
import type { TimelineThread } from "@/modules/meetings/client/timeline-model";
import { MESSAGE_LIMITS } from "@/modules/meetings/contract/constants";
import { timelineStyles as styles } from "./meeting-timeline-styles";
import { OrbMark } from "./timeline-orb";
import type { TimelineThreadsProps } from "./timeline-threads";
import { useOrbBoardAsk } from "./use-orb-board-ask";

const MAX_MESSAGE_LENGTH = MESSAGE_LIMITS.MAX_TEXT_LENGTH;
/** How tall the message box grows before it scrolls: about five lines. */
const COMPOSER_MAX_HEIGHT_PX = 120;

export interface TimelineComposerProps {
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

export function TimelineComposer({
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
    busy: sending,
    onSubmitPayload: submitQueuedOrb,
    onTimeout: (message, payload) => {
      setErrorsByThread((prev) => ({ ...prev, [payload.threadKey]: message }));
      setRetryableByThread((prev) => ({ ...prev, [payload.threadKey]: false }));
    },
  });
  const boardAsk = pendingBoardAsk?.payload.threadKey === threadKey ? pendingBoardAsk.state : null;

  const submit = async () => {
    if (sendingRef.current || boardAsk === "opening") return;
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
            disabled={!inputValue.trim() || partnerAway || sending || boardAsk === "opening"}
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
