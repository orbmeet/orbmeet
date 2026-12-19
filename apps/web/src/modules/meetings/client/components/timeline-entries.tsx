import * as React from "react";
import { Hand, Mic } from "lucide-react";
import { Avatar, Tooltip } from "@orbmeet/ui/react";
import { enter } from "@orbmeet/ui/styles/animations";
import { focus, layout, motion, pressable } from "@orbmeet/ui/styles/atoms";
import { accent, ink, neutral, violet, warning } from "@orbmeet/ui/tokens/colors.stylex";
import { env } from "@orbmeet/ui/tokens/media.stylex";
import { radii } from "@orbmeet/ui/tokens/radii.stylex";
import { space } from "@orbmeet/ui/tokens/space.stylex";
import { leading, text, weight } from "@orbmeet/ui/tokens/typography.stylex";
import * as stylex from "@stylexjs/stylex";
import { useNow } from "@/lib/hooks/use-now";
import { ORB_NAME } from "@/modules/meetings/client/orb";
import type { TimelineItem } from "@/modules/meetings/client/timeline-model";
import type { HandRaise } from "@/modules/meetings/client/use-hand-raises";
import { SpeechWave } from "./dock-primitives";

const URL_REGEX = /https?:\/\/[^\s<>)"']*[^\s<>)"'.,;:!?]/g;

const styles = stylex.create({
  /** Raised hands wait above the stream: a person waiting is not history yet. */
  hands: {
    display: "flex",
    flexDirection: "column",
    gap: space.s1,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: warning.w100,
    backgroundColor: warning.w50,
    paddingInline: space.s3,
    paddingBlock: space.s2_5,
  },
  handsHeading: {
    margin: 0,
    display: "flex",
    alignItems: "center",
    gap: space.s1_5,
    fontSize: text.xs,
    fontWeight: weight.semibold,
    color: warning.w700,
  },
  handRow: { display: "flex", alignItems: "center", gap: space.s2 },
  saidMark: {
    display: "inline-flex",
    flexShrink: 0,
    alignItems: "center",
    gap: space.s1,
    fontSize: text.xs2,
    color: neutral.n500,
  },
  handName: { minWidth: 0, flexGrow: 1, fontSize: text.sm, fontWeight: weight.medium, color: neutral.n800 },
  handWait: { flexShrink: 0, fontVariantNumeric: "tabular-nums", fontSize: text.xs2, color: neutral.n500 },
  // Words, not a tick and a cross: which of the two let someone speak was a
  // guess, and a wrong guess lowers the hand of the person you meant to call on.
  handAction: {
    display: "flex",
    height: 30,
    flexShrink: 0,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: radii.pill,
    borderWidth: 0,
    paddingInline: space.s3,
    fontFamily: "inherit",
    fontSize: text.xs,
    fontWeight: weight.semibold,
    cursor: "pointer",
  },
  handApprove: {
    backgroundColor: { default: accent.a600, [env.hoverable]: { default: accent.a600, ":hover": accent.a700, ":disabled": neutral.n200 } },
    color: ink.onDark,
  },

  said: { display: "grid", gridTemplateColumns: "24px minmax(0, 1fr)", columnGap: space.s2_5 },
  head: { display: "flex", minWidth: 0, alignItems: "baseline", gap: space.s1_5 },
  name: { minWidth: 0, fontSize: text.xs, fontWeight: weight.semibold, color: neutral.n800 },
  time: { flexShrink: 0, fontSize: text.xs3, fontVariantNumeric: "tabular-nums", color: neutral.n500 },
  saidText: {
    margin: 0,
    marginTop: 1,
    overflowWrap: "anywhere",
    fontSize: text.sm,
    lineHeight: leading.sm,
    color: neutral.n800,
  },
  /** Words still being revised as the speaker talks. */
  saying: { fontStyle: "italic", color: neutral.n500 },
  wave: { display: "inline-flex", marginInlineStart: space.s1_5, color: accent.a600, verticalAlign: "middle" },
  message: { display: "flex", flexDirection: "column", alignItems: "flex-start", gap: space.s1 },
  messageMine: { alignItems: "flex-end" },
  bubble: {
    maxWidth: "85%",
    margin: 0,
    overflowWrap: "anywhere",
    whiteSpace: "pre-wrap",
    borderRadius: 16,
    borderEndStartRadius: 5,
    backgroundColor: neutral.n100,
    paddingInline: space.s3,
    paddingBlock: space.s2,
    fontSize: text.sm,
    lineHeight: leading.sm,
    color: neutral.n900,
  },
  bubbleMine: { borderEndStartRadius: 16, borderEndEndRadius: 5, backgroundColor: accent.a600, color: ink.onDark },
  /** Yours, in a private thread: slate, the colour the room keeps for privacy. */
  bubblePrivateMine: { backgroundColor: neutral.n800 },
  /** "@Orb" at the head of a question, so a question to Orb reads as one. */
  orbToken: { fontWeight: weight.semibold, color: violet.v700 },
  orbTokenOnDark: { color: violet.v100 },
  link: {
    color: { default: accent.a700, [env.hoverable]: { default: accent.a700, ":hover": accent.a900 } },
    textDecoration: "underline",
  },
  linkOnAccent: { color: { default: ink.onDark, [env.hoverable]: { default: ink.onDark, ":hover": ink.onDark } } },
});

function Linkify({ value, onAccent = false }: { value: string; onAccent?: boolean }) {
  const parts: React.ReactNode[] = [];
  let lastIndex = 0;
  for (const match of value.matchAll(URL_REGEX)) {
    if (match.index > lastIndex) parts.push(value.slice(lastIndex, match.index));
    const url = match[0];
    parts.push(
      <a
        key={match.index}
        href={url}
        target="_blank"
        rel="noopener noreferrer"
        {...stylex.props(styles.link, onAccent && styles.linkOnAccent)}
      >
        {url}
      </a>,
    );
    lastIndex = match.index + url.length;
  }
  if (lastIndex < value.length) parts.push(value.slice(lastIndex));
  return <>{parts}</>;
}

export function lastOrbWorkId(items: readonly TimelineItem[]): string | undefined {
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index];
    if (item.kind === "orb-reply" || item.kind === "orb-steps") return item.id;
  }
  return undefined;
}

function clockTime(at: number) {
  return new Date(at).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}

function EntryHead({ name, at, said = false }: { name: string; at: number; said?: boolean }) {
  return (
    <div {...stylex.props(styles.head)}>
      <span {...stylex.props(styles.name, layout.truncate)}>{name}</span>
      {/* Spoken words sit in the same stream as typed ones; this is what
          tells them apart at a glance, and to a screen reader. */}
      {said && (
        <span {...stylex.props(styles.saidMark)}>
          <Mic size={11} strokeWidth={2.25} aria-hidden="true" />
          said aloud
        </span>
      )}
      <time dateTime={new Date(at).toISOString()} {...stylex.props(styles.time)}>
        {clockTime(at)}
      </time>
    </div>
  );
}

type PersonItem = Extract<TimelineItem, { kind: "chat" | "speech" | "orb-ask" }>;

export function TimelineEntry({ item, inPrivate, withOrb = false }: { item: PersonItem; inPrivate: boolean; withOrb?: boolean }) {
  const name = item.mine ? "You" : item.userName;
  if (item.kind === "chat" || item.kind === "orb-ask") {
    const onDark = item.mine;
    return (
      <article {...stylex.props(styles.message, item.mine && styles.messageMine, enter.fade)}>
        <EntryHead name={name} at={item.at} />
        <p {...stylex.props(styles.bubble, item.mine && styles.bubbleMine, item.mine && inPrivate && styles.bubblePrivateMine)}>
          {item.kind === "orb-ask" && !withOrb && (
            <span {...stylex.props(styles.orbToken, onDark && styles.orbTokenOnDark)}>@{ORB_NAME} </span>
          )}
          <Linkify value={item.text} onAccent={onDark} />
        </p>
      </article>
    );
  }
  const saying = item.segments.some((segment) => !segment.isFinal);
  return (
    <article {...stylex.props(styles.said, enter.fade)}>
      <span aria-hidden="true">
        <Avatar name={item.userName} sizePx={24} />
      </span>
      <div>
        <EntryHead name={name} at={item.at} said />
        <p {...stylex.props(styles.saidText)}>
          {item.segments.map((segment, index) => (
            <span key={segment.id} {...stylex.props(!segment.isFinal && styles.saying)}>
              {index > 0 ? " " : ""}
              {segment.text}
            </span>
          ))}
          {saying && (
            <span {...stylex.props(styles.wave)}>
              <SpeechWave />
            </span>
          )}
        </p>
      </div>
    </article>
  );
}

export function RaisedHands({
  hands,
  serverClockOffsetMs,
  onResolve,
}: {
  hands: HandRaise[];
  serverClockOffsetMs: number;
  onResolve: (userId: string, raiseId?: string) => void;
}) {
  const now = useNow(1000, hands.length > 0);
  const waited = (raisedAt: number) => {
    const seconds = Math.max(0, Math.floor((now + serverClockOffsetMs - raisedAt) / 1000));
    return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m`;
  };
  return (
    <section aria-label="Raised hands" {...stylex.props(styles.hands)}>
      <p {...stylex.props(styles.handsHeading)}>
        <Hand size={13} strokeWidth={2} />
        {hands.length === 1 ? "1 hand raised" : `${hands.length} hands raised`}
      </p>
      {hands.map((hand) => (
        <div key={hand.nonce} {...stylex.props(styles.handRow)}>
          <Avatar name={hand.userName} sizePx={24} />
          <span {...stylex.props(styles.handName, layout.truncate)}>{hand.userName}</span>
          <span {...stylex.props(styles.handWait)}>{waited(hand.raisedAt)}</span>
          <Tooltip content={`Call on ${hand.userName} and lower their hand`} side="bottom">
            <button
              type="button"
              aria-label={`Call on ${hand.userName}`}
              onClick={() => onResolve(hand.userId, hand.nonce)}
              {...stylex.props(pressable.base, motion.tint, focus.ring, styles.handAction, styles.handApprove)}
            >
              Call on
            </button>
          </Tooltip>
        </div>
      ))}
    </section>
  );
}
