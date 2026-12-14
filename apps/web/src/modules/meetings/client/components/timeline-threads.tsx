import type * as React from "react";
import { Check, ChevronDown, Lock } from "lucide-react";
import { Avatar, MenuContent, MenuGroup, MenuGroupLabel, MenuItem, MenuRoot, MenuTrigger } from "@orbmeet/ui/react";
import { focus, layout, motion, pressable } from "@orbmeet/ui/styles/atoms";
import { accent, border, ink, neutral, surface, violet } from "@orbmeet/ui/tokens/colors.stylex";
import { env } from "@orbmeet/ui/tokens/media.stylex";
import { radii } from "@orbmeet/ui/tokens/radii.stylex";
import { space } from "@orbmeet/ui/tokens/space.stylex";
import { text, weight } from "@orbmeet/ui/tokens/typography.stylex";
import * as stylex from "@stylexjs/stylex";
import { ORB_NAME } from "@/modules/meetings/client/orb";
import type { TimelineThread } from "@/modules/meetings/client/timeline-model";
import { OrbMark } from "./timeline-orb";

const styles = stylex.create({
  bar: {
    display: "flex",
    alignItems: "center",
    gap: space.s1_5,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: border.subtle,
    paddingInline: space.s3,
    paddingBlock: space.s2,
    backgroundColor: surface.raised,
  },
  segment: {
    display: "flex",
    minWidth: 0,
    flexGrow: 1,
    alignItems: "center",
    gap: space.s1_5,
  },
  pill: {
    display: "inline-flex",
    flexShrink: 0,
    alignItems: "center",
    gap: space.s1_5,
    height: 30,
    maxWidth: "11.5rem",
    borderRadius: radii.pill,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: neutral.n200,
    backgroundColor: { default: surface.raised, [env.hoverable]: { default: surface.raised, ":hover": neutral.n50 } },
    paddingInline: space.s2_5,
    fontFamily: "inherit",
    fontSize: text.xs,
    fontWeight: weight.semibold,
    color: neutral.n600,
    cursor: "pointer",
  },
  /** Everyone: crisp studio ink fill on the active stream. */
  roomOn: {
    borderColor: accent.a200,
    backgroundColor: { default: accent.a50, [env.hoverable]: { default: accent.a50, ":hover": accent.a50 } },
    color: accent.a800,
  },
  /** Private with a participant: crisp dark slate pill so privacy is unmistakable. */
  privateOn: {
    borderColor: neutral.n800,
    backgroundColor: { default: neutral.n800, [env.hoverable]: { default: neutral.n800, ":hover": neutral.n800 } },
    color: ink.onDark,
  },
  /** Private with Orb: Orb violet accent pill. */
  orbOn: {
    borderColor: violet.v600,
    backgroundColor: { default: violet.v600, [env.hoverable]: { default: violet.v600, ":hover": violet.v600 } },
    color: ink.onDark,
  },
  chevron: { flexShrink: 0, opacity: 0.7 },
  badge: {
    display: "inline-grid",
    minWidth: 16,
    height: 16,
    placeItems: "center",
    borderRadius: radii.pill,
    backgroundColor: accent.a600,
    paddingInline: 4,
    fontSize: text.xs3,
    fontWeight: weight.bold,
    fontVariantNumeric: "tabular-nums",
    color: ink.onAccent,
  },
  menu: { minWidth: "15rem", maxHeight: "20rem", overflowY: "auto" },
  menuRow: { display: "flex", width: "100%", alignItems: "center", gap: space.s2 },
  menuText: { display: "flex", minWidth: 0, flexGrow: 1, flexDirection: "column", gap: 1 },
  menuTitle: { fontSize: text.xs, fontWeight: weight.semibold, color: ink.strong },
  menuSub: { fontSize: text.xs2, color: ink.muted },
  away: { opacity: 0.6 },
  check: { flexShrink: 0, color: accent.a600 },
});

interface TimelineThreadSummary {
  withId: string;
  withName: string;
  unread: number;
  /** Still in the meeting. */
  present: boolean;
}

export interface TimelineThreadsProps {
  active: TimelineThread;
  threads: readonly TimelineThreadSummary[];
  roomUnread: number;
  /** Your own thread with Orb; undefined where Orb has no part in the room. */
  orb?: { unread: number };
  /** Everyone else here, who a private thread may be started with. */
  people: readonly { id: string; name: string }[];
  onSelect: (thread: TimelineThread) => void;
  onStart: (person: { id: string; name: string }) => void;
  /** At the bar's end: the captions chip, where no header carries it. */
  end?: React.ReactNode;
}

function UnreadBadge({ count }: { count: number }) {
  if (count <= 0) return null;
  return (
    <span aria-label={`${count} unread`} {...stylex.props(styles.badge)}>
      {count > 9 ? "9+" : count}
    </span>
  );
}

/**
 * Simplified two-mode conversation bar:
 * 1. `Everyone` — one unified stream for room messages, live speech, and `@Orb`.
 * 2. `Private` — one calm menu for private 1-on-1 conversations with participants
 *    or with Orb (never labels the idle button "Private · Orb").
 */
export function TimelineThreads({ active, threads, roomUnread, orb, people, onSelect, onStart, end }: TimelineThreadsProps) {
  const inRoom = active.kind === "room";
  const inOrb = active.kind === "orb";
  const activePrivate = active.kind === "private" ? threads.find((t) => t.withId === active.withId) : undefined;

  const hasPrivateChoices = Boolean(orb) || threads.length > 0 || people.length > 0;
  const threadById = new Map(threads.map((t) => [t.withId, t]));
  const otherPeople = people.filter((person) => !threadById.has(person.id));

  // Unread across all private conversations not currently open.
  const privateUnread =
    (orb && !inOrb ? orb.unread : 0) +
    threads.reduce((sum, t) => sum + (active.kind === "private" && active.withId === t.withId ? 0 : t.unread), 0);

  const privateTriggerLabel = inOrb
    ? ORB_NAME
    : activePrivate
      ? activePrivate.withName
      : "Private";

  return (
    <div {...stylex.props(styles.bar)}>
      <div role="tablist" aria-label="Conversations" {...stylex.props(styles.segment)}>
        <button
          type="button"
          role="tab"
          aria-selected={inRoom}
          onClick={() => onSelect({ kind: "room" })}
          {...stylex.props(pressable.base, motion.tint, focus.ring, styles.pill, inRoom && styles.roomOn)}
        >
          Everyone
          {!inRoom && <UnreadBadge count={roomUnread} />}
        </button>

        {hasPrivateChoices && (
          <MenuRoot>
            <MenuTrigger
              aria-label={inRoom ? "Private conversations" : `Private conversation: ${privateTriggerLabel}`}
              {...stylex.props(
                pressable.base,
                motion.tint,
                focus.ring,
                styles.pill,
                inOrb && styles.orbOn,
                active.kind === "private" && styles.privateOn,
              )}
            >
              {inOrb ? (
                <OrbMark sizePx={14} />
              ) : (
                <Lock size={12} strokeWidth={2.4} aria-hidden="true" />
              )}
              <span {...stylex.props(layout.truncate)}>{privateTriggerLabel}</span>
              <UnreadBadge count={privateUnread} />
              <ChevronDown size={13} aria-hidden="true" {...stylex.props(styles.chevron)} />
            </MenuTrigger>

            <MenuContent side="bottom" align="start" sx={styles.menu}>
              {orb && (
                <MenuGroup>
                  <MenuGroupLabel>Private AI</MenuGroupLabel>
                  <MenuItem onClick={() => onSelect({ kind: "orb" })}>
                    <span {...stylex.props(styles.menuRow)}>
                      <OrbMark sizePx={20} />
                      <span {...stylex.props(styles.menuText)}>
                        <span {...stylex.props(styles.menuTitle)}>{ORB_NAME}</span>
                        <span {...stylex.props(styles.menuSub)}>Only you see this</span>
                      </span>
                      {!inOrb && <UnreadBadge count={orb.unread} />}
                      {inOrb && <Check size={14} aria-hidden="true" {...stylex.props(styles.check)} />}
                    </span>
                  </MenuItem>
                </MenuGroup>
              )}

              {(threads.length > 0 || otherPeople.length > 0) && (
                <MenuGroup>
                  <MenuGroupLabel>Direct messages</MenuGroupLabel>
                  {threads.map((thread) => {
                    const selected = active.kind === "private" && active.withId === thread.withId;
                    return (
                      <MenuItem
                        key={thread.withId}
                        onClick={() => onSelect({ kind: "private", withId: thread.withId })}
                      >
                        <span {...stylex.props(styles.menuRow, !thread.present && styles.away)}>
                          <Avatar name={thread.withName} sizePx={20} />
                          <span {...stylex.props(styles.menuText)}>
                            <span {...stylex.props(styles.menuTitle, layout.truncate)}>{thread.withName}</span>
                            {!thread.present && <span {...stylex.props(styles.menuSub)}>Left the meeting</span>}
                          </span>
                          {!selected && <UnreadBadge count={thread.unread} />}
                          {selected && <Check size={14} aria-hidden="true" {...stylex.props(styles.check)} />}
                        </span>
                      </MenuItem>
                    );
                  })}
                  {otherPeople.map((person) => (
                    <MenuItem key={person.id} onClick={() => onStart(person)}>
                      <span {...stylex.props(styles.menuRow)}>
                        <Avatar name={person.name} sizePx={20} />
                        <span {...stylex.props(styles.menuText)}>
                          <span {...stylex.props(styles.menuTitle, layout.truncate)}>{person.name}</span>
                        </span>
                      </span>
                    </MenuItem>
                  ))}
                </MenuGroup>
              )}
            </MenuContent>
          </MenuRoot>
        )}
      </div>
      {end}
    </div>
  );
}
