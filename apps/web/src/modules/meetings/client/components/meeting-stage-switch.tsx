import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import {
  ChevronDown,
  Layers,
  LocateFixed,
  Monitor,
  SquarePen,
  Users,
  XCircle,
} from "lucide-react";
import { Toolbar } from "@base-ui/react/toolbar";
import { motion, pressable } from "@orbmeet/ui/styles/atoms";
import { accent, live, neutral, surface, warning } from "@orbmeet/ui/tokens/colors.stylex";
import { bp, env } from "@orbmeet/ui/tokens/media.stylex";
import { duration, easing } from "@orbmeet/ui/tokens/motion.stylex";
import { topBar } from "@orbmeet/ui/tokens/markers.stylex";
import { radii } from "@orbmeet/ui/tokens/radii.stylex";
import { space } from "@orbmeet/ui/tokens/space.stylex";
import { leading, text, weight } from "@orbmeet/ui/tokens/typography.stylex";
import * as stylex from "@stylexjs/stylex";
import { Button, PopoverContent, PopoverRoot, PopoverTrigger, Tooltip } from "@orbmeet/ui/react";
import { firstName } from "./meeting-format";
import type { SharedScreenControls, SurfaceToolbarControls } from "./dock-controls";
import { DockMenuRow, dockAccessibleName, dockStyles } from "./dock-primitives";
import {
  canPresentScreen,
  canShareScreenSound,
  loadShareScreenSound,
  saveShareScreenSound,
} from "@/modules/meetings/client/screen-share-sound";

export interface MeetingStageSwitchProps {
  isScreenSharing: boolean;
  onToggleScreenShare: () => void;
  /** The extension surface (e.g. whiteboard); omit when none is registered. */
  surface?: SurfaceToolbarControls;
  /** A screen being shared in the room; omit while nobody shares one. */
  sharedScreen?: SharedScreenControls;
  /** Hides the stage switch's words where the bar is narrow; the icons and names stay. */
  compact?: boolean;
}

const styles = stylex.create({
  /**
   * What is on stage, as one choice between named views rather than a toggle
   * on each. "Whiteboard" as an on/off button said nothing about what you
   * would see instead; Talk, Board and your screen are all things the stage
   * can show, so presenting is the third of them rather than a button apart.
   */
  views: {
    position: "relative",
    display: "flex",
    height: { default: 40, [env.touch]: 44 },
    alignItems: "center",
    gap: 2,
    borderRadius: radii.pill,
    padding: 4,
    backgroundColor: `color-mix(in oklab, ${neutral.n900} 5.5%, transparent)`,
    boxShadow: `inset 0 1px 2px color-mix(in oklab, ${neutral.n900} 6%, transparent)`,
  },
  /**
   * The chosen view's ground, as one object that slides to whatever is picked
   * rather than a highlight that blinks from one button to the next.
   */
  thumb: {
    position: "absolute",
    top: 4,
    bottom: 4,
    left: 0,
    borderRadius: radii.pill,
    backgroundColor: surface.raised,
    boxShadow: `0 0 0 1px ${neutral.n150}, 0 1px 3px color-mix(in oklab, ${neutral.n900} 10%, transparent), 0 4px 12px color-mix(in oklab, ${neutral.n900} 6%, transparent)`,
    transitionProperty: "translate, width",
    transitionDuration: { default: duration.base, [env.reducedMotion]: "0s" },
    transitionTimingFunction: easing.gentle,
    pointerEvents: "none",
  },
  thumbAt: (left: number, width: number) => ({ translate: `${left}px 0`, width }),
  view: {
    position: "relative",
    display: "flex",
    height: "100%",
    alignItems: "center",
    gap: space.s1_5,
    borderRadius: radii.pill,
    paddingInline: space.s3,
    fontFamily: "inherit",
    fontSize: text.control,
    lineHeight: leading.control,
    fontWeight: weight.medium,
    color: { default: neutral.n500, [env.hoverable]: { default: neutral.n500, ":hover": neutral.n800 } },
    backgroundColor: "transparent",
    outlineStyle: "none",
    boxShadow: { default: "none", ":focus-visible": `0 0 0 2px color-mix(in oklab, ${accent.a500} 30%, transparent)` },
    transitionProperty: "background-color, color, box-shadow",
    transitionDuration: { default: duration.fast, [env.reducedMotion]: "0s" },
  },
  viewOn: {
    color: neutral.n900,
    fontWeight: weight.semibold,
  },
  viewDisabled: { cursor: "not-allowed", opacity: 0.45 },
  /**
   * A screen is live — someone else's, or yours while you look at something
   * else: the mark of a broadcast, in place of the icon. The room's live
   * green, as in the phone's header, not red: red here read as recording.
   */
  liveDot: { width: 8, height: 8, flexShrink: 0, borderRadius: "50%", backgroundColor: live.l600 },
  /** Asked a host to open the board: a quiet amber mark, waiting. */
  viewAsked: { position: "relative" },
  askedDot: {
    position: "absolute",
    top: 5,
    right: 5,
    width: 7,
    height: 7,
    borderRadius: "50%",
    backgroundColor: warning.w500,
    boxShadow: `0 0 0 2px ${surface.raised}`,
  },
  viewLabel: {
    display: {
      default: "none",
      [bp.lg]: { default: "inline", [stylex.when.ancestor(':is([data-labels="none"])', topBar)]: "none" },
    },
  },
  viewLabelHidden: { display: "none" },
  viewOptions: {
    display: "flex",
    height: "100%",
    width: 24,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: radii.pill,
    color: { default: neutral.n500, [env.hoverable]: { default: neutral.n500, ":hover": neutral.n900 } },
    backgroundColor: {
      default: "transparent",
      [env.hoverable]: { default: "transparent", ":hover": surface.raised, ":is([data-popup-open])": surface.raised },
      ":is([data-popup-open])": surface.raised,
    },
  },
  /** Before the browser's picker: whether the screen's sound goes too. */
  presentPanel: { display: "flex", width: 300, flexDirection: "column", gap: space.s2, padding: space.s3 },
  presentTitle: { margin: 0, fontSize: text.sm, fontWeight: weight.semibold, color: neutral.n900 },
  soundRow: {
    display: "flex",
    alignItems: "flex-start",
    gap: space.s2_5,
    borderRadius: radii.control,
    padding: space.s2,
    backgroundColor: neutral.n50,
  },
  soundCheck: {
    flexShrink: 0,
    width: 16,
    height: 16,
    marginTop: 1,
    accentColor: accent.a600,
    cursor: { default: "pointer", ":disabled": "not-allowed" },
  },
  soundText: { display: "flex", minWidth: 0, flexDirection: "column", gap: 2 },
  soundLabel: { fontSize: text.xs, fontWeight: weight.medium, color: neutral.n800 },
  soundLabelOff: { color: neutral.n400 },
  soundHint: { fontSize: text.xs2, lineHeight: leading.xs, color: neutral.n500 },
  presentGo: { alignSelf: "stretch" },
});

/**
 * Talk, Board or Screen: what this participant has on stage.
 *
 * Talk and Board are views of the same room. Picking Talk never closes the
 * board for anyone else, and picking Board opens one for everyone only when a
 * moderator asks for a board the meeting does not have open yet. Closing it
 * for the whole room is a deliberate act, so it lives in the board's options
 * with the other things only a moderator does to the shared board.
 *
 * Screen presents yours to everyone; pressed, it stops.
 */
function StageSwitch({
  surface,
  isScreenSharing,
  onToggleScreenShare,
  sharedScreen,
  compact,
}: {
  surface?: SurfaceToolbarControls;
  isScreenSharing: boolean;
  onToggleScreenShare: () => void;
  sharedScreen?: SharedScreenControls;
  compact: boolean;
}) {
  // A shared screen takes the stage until this participant picks Talk or the
  // board instead; the Screen view then brings it back.
  const screenShown = sharedScreen?.shown === true;
  const boardShown = surface?.active === true && !screenShown;
  const boardAsked = surface?.asked === true && !boardShown;
  const talkShown = !boardShown && !screenShown;
  const setScreenAside = () => {
    if (screenShown) sharedScreen?.onSetAside();
  };
  const boardDisabled = surface?.disabled === true && !boardShown;
  const boardTooltip = !surface
    ? ""
    : boardDisabled
      ? (surface.disabledReason ?? `${surface.label} unavailable`)
      : boardShown
        ? [surface.label, surface.documentTitle].filter(Boolean).join(" — ")
        : (surface.toggleLabel ?? `Show the ${surface.label.toLowerCase()}`);
  const showBoard = surface?.onShowBoard ?? surface?.onToggle;
  const showTalk = surface?.onShowTalk ?? surface?.onToggle;
  const hasOptions =
    surface !== undefined &&
    (Boolean(surface.onChooseExisting) || Boolean(surface.onSync && boardShown) || Boolean(surface.onCloseForEveryone));
  // Someone else's screen is watched from here; your own is presented and
  // stopped, and says it is still going out while you look at Talk or the board.
  const othersScreen = sharedScreen?.presenterName ?? null;
  const presenting = isScreenSharing && !othersScreen;
  const screenLabel = othersScreen ? `${firstName(othersScreen)}'s screen` : presenting ? "Presenting" : "Screen";
  const screenTooltip = othersScreen
    ? `${othersScreen} is presenting their screen`
    : screenShown ? "Stop presenting your screen" : "Show your screen";
  const onScreen = () => {
    if (sharedScreen && !screenShown) sharedScreen.onShow();
    else if (!othersScreen) onToggleScreenShare();
  };
  const labelStyle = compact ? styles.viewLabelHidden : styles.viewLabel;
  const groupRef = useRef<HTMLDivElement>(null);
  const thumb = usePickedViewBounds(groupRef, `${talkShown}${boardShown}${screenShown}${compact}`);

  return (
    <Toolbar.Group ref={groupRef} aria-label="What is on stage" {...stylex.props(styles.views)}>
      {thumb && <span aria-hidden="true" {...stylex.props(styles.thumb, styles.thumbAt(thumb.left, thumb.width))} />}
      <Tooltip content="Faces, with the board one tap away" side="bottom">
        <Toolbar.Button
          onClick={() => {
            setScreenAside();
            if (surface?.active) showTalk?.();
          }}
          aria-pressed={talkShown}
          aria-label="Talk. Faces, with the board one tap away"
          {...stylex.props(pressable.base, styles.view, talkShown && styles.viewOn)}
        >
          <Users size={18} strokeWidth={talkShown ? 2 : 1.75} />
          <span {...stylex.props(labelStyle)}>Talk</span>
        </Toolbar.Button>
      </Tooltip>
      {surface && (
        <Tooltip content={boardTooltip} side="bottom">
          <Toolbar.Button
            onClick={() => {
              setScreenAside();
              if (!surface.active) showBoard?.();
            }}
            disabled={boardDisabled}
            aria-pressed={boardShown}
            aria-label={dockAccessibleName("Board", boardTooltip)}
            {...stylex.props(
              pressable.base,
              styles.view,
              boardShown && styles.viewOn,
              boardDisabled && styles.viewDisabled,
              boardAsked && styles.viewAsked,
            )}
          >
            {boardAsked && <span aria-hidden="true" {...stylex.props(styles.askedDot)} />}
            <SquarePen size={18} strokeWidth={boardShown ? 2 : 1.75} />
            <span {...stylex.props(labelStyle)}>Board</span>
          </Toolbar.Button>
        </Tooltip>
      )}
      {hasOptions && <BoardOptions surface={surface} boardShown={boardShown} />}
      {othersScreen || presenting ? (
        <Tooltip content={screenTooltip} side="bottom">
          <Toolbar.Button
            onClick={onScreen}
            aria-pressed={screenShown}
            aria-label={dockAccessibleName(screenLabel, screenTooltip)}
            {...stylex.props(pressable.base, styles.view, screenShown && styles.viewOn)}
          >
            <span aria-hidden="true" {...stylex.props(styles.liveDot)} />
            <span {...stylex.props(labelStyle)}>{screenLabel}</span>
          </Toolbar.Button>
        </Tooltip>
      ) : canPresentScreen() ? (
        <PresentScreen labelStyle={labelStyle} onPresent={onToggleScreenShare} />
      ) : null}
    </Toolbar.Group>
  );
}

/**
 * Screen, while nobody presents: one step before the browser's picker, to say
 * whether the screen's sound goes too and where that works at all. The picker
 * alone never says that a window carries no sound, so a video went out silent
 * and nobody knew why. The choice is remembered for the next time.
 */
function PresentScreen({
  labelStyle,
  onPresent,
}: {
  labelStyle: stylex.StyleXStyles;
  onPresent: () => void;
}) {
  const [open, setOpen] = useState(false);
  const soundAvailable = canShareScreenSound();
  const [sound, setSound] = useState(() => soundAvailable && loadShareScreenSound());
  const present = () => {
    if (soundAvailable) saveShareScreenSound(sound);
    setOpen(false);
    // Still inside the click, so the browser lets the picker open.
    onPresent();
  };
  return (
    <PopoverRoot open={open} onOpenChange={setOpen}>
      <Toolbar.Button
        render={<PopoverTrigger />}
        aria-label={dockAccessibleName("Screen", "Present your screen")}
        {...stylex.props(pressable.base, styles.view)}
      >
        <Monitor size={18} strokeWidth={1.75} />
        <span {...stylex.props(labelStyle)}>Screen</span>
      </Toolbar.Button>
      <PopoverContent title="Present your screen" side="bottom" align="center" sx={[dockStyles.menuPanel, styles.presentPanel]}>
        <p {...stylex.props(styles.presentTitle)}>Present your screen</p>
        <label {...stylex.props(styles.soundRow)}>
          <input
            type="checkbox"
            checked={sound}
            disabled={!soundAvailable}
            onChange={(event) => setSound(event.target.checked)}
            {...stylex.props(styles.soundCheck)}
          />
          <span {...stylex.props(styles.soundText)}>
            <span {...stylex.props(styles.soundLabel, !soundAvailable && styles.soundLabelOff)}>Also share sound</span>
            <span {...stylex.props(styles.soundHint)}>
              {soundAvailable
                ? "Only works when you share a tab, or your whole screen on Windows. A single window has no sound."
                : "Only works in Chrome or Edge on a computer."}
            </span>
          </span>
        </label>
        <Button size="sm" onClick={present} sx={styles.presentGo}>
          Choose what to share
        </Button>
      </PopoverContent>
    </PopoverRoot>
  );
}

/**
 * Where the picked view sits in the switch: the thumb's place. Measured after
 * layout and again when the switch resizes (a label appearing at a wider
 * breakpoint, a font arriving), so the thumb is never left between buttons.
 */
function usePickedViewBounds(
  groupRef: RefObject<HTMLDivElement | null>,
  pickedKey: string,
): { left: number; width: number } | null {
  const [bounds, setBounds] = useState<{ left: number; width: number } | null>(null);
  useLayoutEffect(() => {
    const group = groupRef.current;
    if (!group) return;
    const measure = () => {
      const picked = group.querySelector<HTMLElement>('[aria-pressed="true"]');
      setBounds(picked ? { left: picked.offsetLeft, width: picked.offsetWidth } : null);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(group);
    return () => observer.disconnect();
  }, [groupRef, pickedKey]);
  return bounds;
}

function BoardOptions({
  surface,
  boardShown,
}: {
  surface: SurfaceToolbarControls;
  boardShown: boolean;
}) {
  const [open, setOpen] = useState(false);
  const run = (action: (() => void) | undefined) => () => {
    setOpen(false);
    action?.();
  };
  return (
    <PopoverRoot open={open} onOpenChange={setOpen}>
      <Toolbar.Button
        render={<PopoverTrigger />}
        aria-label="Board options"
        {...stylex.props(pressable.base, motion.tint, styles.viewOptions)}
      >
        <ChevronDown size={14} />
      </Toolbar.Button>
      <PopoverContent title="Board options" side="bottom" align="end" sx={dockStyles.menuPanel}>
        {surface.onChooseExisting && (
          <DockMenuRow
            icon={Layers}
            label={surface.chooseExistingLabel ?? "Open another board"}
            hint="Present a board from this Space or your library"
            disabled={surface.disabled}
            onClick={run(surface.onChooseExisting)}
          />
        )}
        {boardShown && surface.onSync && (
          <DockMenuRow
            icon={LocateFixed}
            label="Bring everyone to my page"
            onClick={run(surface.onSync)}
          />
        )}
        {surface.onCloseForEveryone && (
          <>
            <div aria-hidden="true" {...stylex.props(dockStyles.menuRule)} />
            <DockMenuRow
              icon={XCircle}
              label="Close the board for everyone"
              hint="Everyone goes back to faces until it is opened again"
              danger
              onClick={run(surface.onCloseForEveryone)}
            />
          </>
        )}
      </PopoverContent>
    </PopoverRoot>
  );
}

/**
 * What is on stage — Talk, Board or Screen — centred in the top strip: the
 * one choice that changes the whole room, so it has the middle of the bar to
 * itself.
 */
export function MeetingStageSwitch({
  isScreenSharing,
  onToggleScreenShare,
  surface,
  sharedScreen,
  compact = false,
}: MeetingStageSwitchProps) {
  return (
    <Toolbar.Root aria-label="Stage">
      <StageSwitch
        surface={surface}
        isScreenSharing={isScreenSharing}
        onToggleScreenShare={onToggleScreenShare}
        sharedScreen={sharedScreen}
        compact={compact}
      />
    </Toolbar.Root>
  );
}
