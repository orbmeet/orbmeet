import { BrandMark } from "@orbmeet/ui/react";
import { surface } from "@orbmeet/ui/tokens/colors.stylex";
import { radii } from "@orbmeet/ui/tokens/radii.stylex";
import { shadows } from "@orbmeet/ui/tokens/shadows.stylex";
import { topBar } from "@orbmeet/ui/tokens/markers.stylex";
import { space } from "@orbmeet/ui/tokens/space.stylex";
import * as stylex from "@stylexjs/stylex";
import { useCallback, useLayoutEffect, useRef, type ReactNode, type RefObject } from "react";

import { TOP_BAR_LABELS_ATTRIBUTE, type TopBarLabels } from "./dock-primitives";

/**
 * A portrait tablet cannot hold the room's name and all its controls on one
 * line: the name went under the controls, and the copy-link button with it.
 */
const TWO_ROWS = "@media (max-width: 899px)";

const styles = stylex.create({
  /**
   * The page itself, not a band laid over it: each zone is its own white
   * pill floating on the room's ground, so the bar reads as a few objects
   * rather than as a strip of chrome.
   *
   * Three zones: who this is, what is on stage, and what you and the room
   * do. The stage switch is centred on the window, not pushed to an edge,
   * because it is the one choice that changes the whole room.
   *
   * The trailing column is `minmax(max-content, 1fr)`, the leading one
   * `minmax(0, 1fr)`: with room to spare both take an equal share and the
   * controls sit dead centre; on a narrow tablet the room's actions keep
   * their full width and the title gives way, so the bar shifts its centre
   * rather than letting two zones overlap.
   */
  bar: {
    // DESKTOP_TOP_BAR_HEIGHT_PX and DESKTOP_TOP_BAR_TWO_ROW_HEIGHT_PX in
    // chrome.ts — the band the stage reserves (see MeetingShell). StyleX
    // compiles this file statically, so the numbers are spelled out here and
    // pinned to those constants by meeting-top-bar.test.ts.
    height: { default: 60, [TWO_ROWS]: 108 },
    boxSizing: "border-box",
    paddingTop: space.s2,
    paddingInline: space.s3,
    backgroundColor: surface.canvas,
  },
  /**
   * The bar itself: a white card floating in that band, like every other
   * region of the room, rather than controls printed on the canvas.
   */
  card: {
    display: "grid",
    gridTemplateColumns: {
      default: "minmax(0, 1fr) auto minmax(max-content, 1fr)",
      [TWO_ROWS]: "auto minmax(max-content, 1fr)",
    },
    height: "100%",
    boxSizing: "border-box",
    alignItems: "center",
    alignContent: "center",
    columnGap: space.s3,
    rowGap: space.s1,
    paddingInlineStart: space.s3,
    paddingInlineEnd: space.s2,
    borderRadius: { default: radii.pill, [TWO_ROWS]: radii.card },
    backgroundColor: `color-mix(in oklab, ${surface.raised} 90%, transparent)`,
    backdropFilter: "blur(20px)",
    boxShadow: shadows.card,
  },
  lead: {
    gridColumn: { default: "auto", [TWO_ROWS]: "1 / -1" },
    display: "flex",
    minWidth: 0,
    overflow: "hidden",
    alignItems: "center",
    gap: space.s2_5,
  },
  centre: { display: "flex", alignItems: "center" },
  trail: { display: "flex", alignItems: "center", justifyContent: "flex-end", gap: space.s2 },
});

/**
 * The Meeting's top bar on tablets and desktops: who and what this meeting is
 * on the left, what is on stage in the middle, your controls and the room's
 * on the right.
 *
 * All of the room's pressable chrome lives in this one band. The bottom of the
 * screen — where the hand holding a tablet rests, and where a palm lands while
 * writing on the board — carries nothing that can be pressed.
 */
export function MeetingTopBar({
  identity,
  controls,
  actions,
}: {
  identity: ReactNode;
  /** What is on stage: Talk, Board or Screen. Omitted for egress/recorder renders. */
  controls?: ReactNode;
  /** Yours — mic, camera, hand — then the room's: timeline, more, leave. Omitted for egress/recorder renders. */
  actions?: ReactNode;
}) {
  const cardRef = useRef<HTMLDivElement>(null);
  const leadRef = useRef<HTMLDivElement>(null);
  useIdentityKeepsItsRoom(cardRef, leadRef);

  return (
    <header {...stylex.props(styles.bar)}>
      <div ref={cardRef} {...stylex.props(styles.card, topBar)}>
        <div ref={leadRef} {...stylex.props(styles.lead)}>
          {/* The shared mark, drawn inline: the same one every other surface shows. */}
          <BrandMark size={32} />
          {identity}
        </div>
        <div {...stylex.props(styles.centre)}>{controls}</div>
        <div {...stylex.props(styles.trail)}>{actions}</div>
      </div>
    </header>
  );
}

const LABEL_STEPS: readonly TopBarLabels[] = ["all", "few", "none"];

/**
 * Drops the controls' words, a step at a time, until the meeting's name and
 * its status line fit beside them.
 *
 * The controls' column keeps its full width and the name's column gives way,
 * so a guest's extra Raise hand button at 1280px cut the code to "gxf-szbs-"
 * and pushed "Transcribing" out of sight. Words are what can go: every control
 * keeps its icon and its tooltip. Measured on every render and on every resize,
 * by writing the attribute directly, so stepping down costs no re-render.
 */
function useIdentityKeepsItsRoom(
  cardRef: RefObject<HTMLDivElement | null>,
  leadRef: RefObject<HTMLDivElement | null>,
) {
  const fit = useCallback(() => {
    const card = cardRef.current;
    const lead = leadRef.current;
    if (!card || !lead) return;
    for (const step of LABEL_STEPS) {
      card.setAttribute(TOP_BAR_LABELS_ATTRIBUTE, step);
      // The lead clips what does not fit; its scroll width is what it wanted.
      if (lead.scrollWidth <= lead.clientWidth + 1) return;
    }
  }, [cardRef, leadRef]);

  // What the bar holds changes with the meeting (a hand to raise, a room
  // that starts transcribing), and every such change re-renders it.
  useLayoutEffect(fit);

  // The window changes without one.
  useLayoutEffect(() => {
    const card = cardRef.current;
    if (!card || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(fit);
    observer.observe(card);
    return () => observer.disconnect();
  }, [cardRef, fit]);
}
