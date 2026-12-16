import * as React from "react";
import { Lock, MessageSquareLock, MessageSquareText, Pencil, RefreshCw, X } from "lucide-react";
import { enter } from "@orbmeet/ui/styles/animations";
import { focus, layout, motion, pressable } from "@orbmeet/ui/styles/atoms";
import * as stylex from "@stylexjs/stylex";
import type { StyleXStyles } from "@stylexjs/stylex";
import { audienceKey, type AssistantAudienceRequest } from "@orbmeet/whiteboard-core/assistant";
import {
  readCaptionEntries,
  useCaptionEntries,
  type CaptionTranscriptSource,
} from "@/modules/meetings/client/captions/use-live-transcriptions";
import { sidePanel } from "@/modules/meetings/client/meeting-styles";
import {
  ORB_NAME,
  recentConversation,
  sharedOrbAnswer,
  type MeetingAssistant,
} from "@/modules/meetings/client/orb";
import { loadOrbTipTurn, orbQuestionIdeas, saveOrbTipTurn } from "@/modules/meetings/client/orb-tips";
import {
  buildTimeline,
  ROOM_THREAD,
  threadAudience,
  type TimelineChatInput,
  type TimelineItem,
  type TimelineThread,
} from "@/modules/meetings/client/timeline-model";
import type { HandRaise } from "@/modules/meetings/client/use-hand-raises";
import { MESSAGE_LIMITS } from "@/modules/meetings/contract/constants";
import { firstName } from "./meeting-format";
import { timelineStyles as styles } from "./meeting-timeline-styles";
import { SpeechSwitch } from "./speech-switch";
import { TimelineComposer } from "./timeline-composer";
import { lastOrbWorkId, RaisedHands, TimelineEntry } from "./timeline-entries";
import { OrbEntry, OrbMark, OrbRunBar } from "./timeline-orb";
import { TimelineThreads, type TimelineThreadsProps } from "./timeline-threads";

const MAX_MESSAGE_LENGTH = MESSAGE_LIMITS.MAX_TEXT_LENGTH;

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
            <SpeechSwitch shown={speech.shown} onToggle={speech.onToggle} />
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
              <SpeechSwitch shown={speech.shown} onToggle={speech.onToggle} />
            ) : undefined
          }
        />
      )}
      {!threads && hideHeader && !embedded && (
        <div {...stylex.props(styles.chipRow)}>
          <SpeechSwitch shown={speech.shown} onToggle={speech.onToggle} />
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

