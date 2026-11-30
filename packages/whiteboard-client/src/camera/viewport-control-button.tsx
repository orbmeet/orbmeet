import type { ReactNode } from "react";
import { accent, neutral } from "@orbmeet/ui/tokens/colors.stylex";
import { env } from "@orbmeet/ui/tokens/media.stylex";
import { duration, easing } from "@orbmeet/ui/tokens/motion.stylex";
import { radii } from "@orbmeet/ui/tokens/radii.stylex";
import * as stylex from "@stylexjs/stylex";

const styles = stylex.create({
  /** A pager arrow or action. */
  controlButton: {
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    borderRadius: radii.pill,
    borderWidth: 0,
    padding: 0,
    cursor: "pointer",
    color: { default: neutral.n500, [env.hoverable]: { default: neutral.n500, ":hover": neutral.n900 } },
    backgroundColor: { default: "transparent", [env.hoverable]: { default: "transparent", ":hover": neutral.n100 } },
    opacity: { default: 1, ":disabled": 0.25 },
    pointerEvents: { default: "auto", ":disabled": "none" },
    transitionProperty: "color, background-color",
    transitionDuration: { default: duration.fast, [env.reducedMotion]: "0s" },
    transitionTimingFunction: easing.stiff,
  },
  controlButtonLarge: { height: 44, width: 44 },
  controlButtonRegular: {
    position: "relative",
    height: 30,
    width: 30,
    borderRadius: radii.control,
    // 44px tall under a finger, without changing the band the camera is fitted around.
    "::after": { content: { default: null, [env.touch]: '""' }, position: "absolute", insetInline: 0, insetBlock: -7 },
  },
  /** A view that is on, like the page picker when it is open. */
  controlButtonPressed: { color: accent.a700, backgroundColor: accent.a50 },
});

export function ControlButton({
  children,
  disabled = false,
  label,
  large = false,
  onClick,
  pressed,
}: {
  children: ReactNode;
  disabled?: boolean;
  label: string;
  large?: boolean;
  onClick: () => void;
  /** Set only on a toggle; a plain action has no pressed state to announce. */
  pressed?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      {...stylex.props(
        styles.controlButton,
        large ? styles.controlButtonLarge : styles.controlButtonRegular,
        pressed && styles.controlButtonPressed,
      )}
      aria-label={label}
      aria-pressed={pressed}
      title={label}
    >
      {children}
    </button>
  );
}
