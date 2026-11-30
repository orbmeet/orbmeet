import { useEffect, useState } from "react";
import { PopoverContent, PopoverRoot, PopoverTrigger } from "@orbmeet/ui/react/popover";
import { Radio } from "lucide-react";
import { accent, neutral } from "@orbmeet/ui/tokens/colors.stylex";
import { bp, env } from "@orbmeet/ui/tokens/media.stylex";
import { duration, easing } from "@orbmeet/ui/tokens/motion.stylex";
import { radii } from "@orbmeet/ui/tokens/radii.stylex";
import { space } from "@orbmeet/ui/tokens/space.stylex";
import { leading, text, weight } from "@orbmeet/ui/tokens/typography.stylex";
import * as stylex from "@stylexjs/stylex";
import { boardPanel } from "../styles/board";
import { handOffBoard, type HandoffTarget } from "./whiteboard-handoff";
import { emitWhiteboardError } from "../chrome/whiteboard-error-event";

const styles = stylex.create({
  /** "Give control": labeled, because it hands a participant the wheel. */
  handoff: {
    display: "flex",
    alignItems: "center",
    whiteSpace: "nowrap",
    borderRadius: radii.pill,
    borderWidth: 0,
    fontFamily: "inherit",
    fontWeight: weight.medium,
    color: { default: neutral.n600, [env.hoverable]: { default: neutral.n600, ":hover": neutral.n900 } },
    backgroundColor: { default: "transparent", [env.hoverable]: { default: "transparent", ":hover": neutral.n100 } },
    cursor: "pointer",
    transitionProperty: "background-color, color",
    transitionDuration: { default: duration.fast, [env.reducedMotion]: "0s" },
    transitionTimingFunction: easing.stiff,
  },
  handoffBand: {
    height: 30,
    gap: space.s1_5,
    paddingInline: space.s2_5,
    borderRadius: radii.control,
    fontSize: text.control,
    lineHeight: leading.control,
  },
  /**
   * In the phone's capsule: a full touch target, and the glyph alone on a
   * narrow screen — with the word, the capsule ran ~34px wider than an upright
   * phone and both its ends were clipped. The label still names it.
   */
  handoffCompact: {
    height: 44,
    minWidth: 44,
    justifyContent: "center",
    paddingInline: { default: 0, [bp.sm]: space.s2_5 },
  },
  handoffWordCompact: { display: { default: "none", [bp.sm]: "inline" } },

  handoffMenu: {
    minWidth: "11rem",
    overflow: "hidden",
  },
  /** Under a name in the hand-off menu: what else handing them the board does. */
  handoffItemNote: { display: "block", fontSize: text.xs, lineHeight: leading.xs, color: neutral.n600 },
  handoffItem: {
    display: "block",
    width: "100%",
    borderRadius: radii.control,
    borderWidth: 0,
    paddingInline: space.s3,
    paddingBlock: space.s2,
    fontFamily: "inherit",
    fontSize: text.sm,
    lineHeight: leading.sm,
    textAlign: "left",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    cursor: "pointer",
    color: { default: neutral.n700, [env.hoverable]: { default: neutral.n700, ":hover": accent.a700 } },
    backgroundColor: { default: "transparent", [env.hoverable]: { default: "transparent", ":hover": accent.a50 } },
  },
});

export function PresenterHandoffPopover({
  canHandOff,
  candidates,
  regular,
  compact,
  onSetNavigationController,
  onGrantEditAccess,
}: {
  canHandOff: boolean;
  candidates: HandoffTarget[];
  regular: boolean;
  compact: boolean;
  onSetNavigationController?: (targetUserId: string) => Promise<void>;
  onGrantEditAccess?: (principalKey: string) => Promise<void>;
}) {
  const [showHandoffMenu, setShowHandoffMenu] = useState(false);

  // Derived for immediate closure without render-time setState, plus an effect
  // to reset the open flag so the menu stays closed if `canHandOff` returns later.
  const handoffMenuOpen = showHandoffMenu && canHandOff;
  useEffect(() => {
    if (!canHandOff) setShowHandoffMenu(false);
  }, [canHandOff]);

  if (!canHandOff) return null;

  const handleSetNavigationController = async (user: HandoffTarget) => {
    setShowHandoffMenu(false);
    if (!onSetNavigationController) return;
    const failure = await handOffBoard(user, {
      grant: onGrantEditAccess,
      setController: onSetNavigationController,
    });
    if (failure) emitWhiteboardError(failure, { title: "Give control" });
  };

  return (
    <PopoverRoot open={handoffMenuOpen} onOpenChange={setShowHandoffMenu}>
      {/* Labeled, not a bare broadcast glyph: this hands navigation
          control to a participant, and the words say so — except in an
          upright phone's capsule, which has no room for them. */}
      <PopoverTrigger
        render={
          <button
            type="button"
            {...stylex.props(styles.handoff, styles.handoffBand, compact && styles.handoffCompact)}
            aria-label="Give control of the pages to someone"
            title="Let someone else choose the page everyone sees"
          >
            <Radio size={16} />
            <span {...stylex.props(compact && styles.handoffWordCompact)}>Give control</span>
          </button>
        }
      />
      <PopoverContent
        title="Give control"
        side={regular ? "bottom" : "top"}
        align={regular ? "start" : "end"}
        sideOffset={8}
        collisionPadding={8}
        sx={[styles.handoffMenu, boardPanel.surface, boardPanel.padSm]}
      >
        {candidates.map((user) => (
          <button
            key={user.userId}
            type="button"
            onClick={() => void handleSetNavigationController(user)}
            {...stylex.props(styles.handoffItem)}
          >
            {user.userName}
            {user.canEdit === false && (
              <span {...stylex.props(styles.handoffItemNote)}>Gets edit access too</span>
            )}
          </button>
        ))}
      </PopoverContent>
    </PopoverRoot>
  );
}
