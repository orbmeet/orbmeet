import { ZoomIn, ZoomOut } from "lucide-react";
import { neutral } from "@orbmeet/ui/tokens/colors.stylex";
import { env } from "@orbmeet/ui/tokens/media.stylex";
import { duration, easing } from "@orbmeet/ui/tokens/motion.stylex";
import { radii } from "@orbmeet/ui/tokens/radii.stylex";
import { space } from "@orbmeet/ui/tokens/space.stylex";
import { leading, text, weight } from "@orbmeet/ui/tokens/typography.stylex";
import * as stylex from "@stylexjs/stylex";
import { ControlButton } from "./viewport-control-button";

const styles = stylex.create({
  /** The zoom readout: "Fit", or a percentage of the fitted page. */
  fit: {
    borderRadius: radii.pill,
    borderWidth: 0,
    padding: 0,
    fontFamily: "inherit",
    fontSize: text.sm,
    lineHeight: leading.sm,
    fontWeight: weight.medium,
    fontVariantNumeric: "tabular-nums",
    cursor: "pointer",
    backgroundColor: { default: "transparent", [env.hoverable]: { default: "transparent", ":hover": neutral.n100 } },
    transitionProperty: "background-color, color",
    transitionDuration: { default: duration.fast, [env.reducedMotion]: "0s" },
    transitionTimingFunction: easing.stiff,
  },
  fitBand: { height: 30, minWidth: "3rem", paddingInline: space.s2, borderRadius: radii.control },
  /** Fitted — `primary-700`, which always aliased this grey. */
  fitFitted: { color: neutral.n700 },
  fitZoomed: { color: neutral.n600 },
});

export function ViewportZoomControls({
  zoomPercent,
  onZoomIn,
  onZoomOut,
  onResetView,
}: {
  /** Null while the reader has not zoomed (each page fitted), else a percentage of the page filling the width. */
  zoomPercent: number | null;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onResetView: () => void;
}) {
  // Until the reader zooms, every page is fitted, and the control says so
  // rather than a percentage that would change from one page shape to the next.
  const isFitted = zoomPercent === null;
  return (
    <>
      <ControlButton label="Zoom out" onClick={onZoomOut}>
        <ZoomOut size={16} />
      </ControlButton>
      {/* "Fit", not "100%": the fit is the page fitted to this board — a
          wide page whole, a tall one across its width — and the control says
          which state it is in rather than making the reader know what 100%
          is relative to. */}
      <button
        type="button"
        onClick={onResetView}
        {...stylex.props(
          styles.fit,
          styles.fitBand,
          isFitted ? styles.fitFitted : styles.fitZoomed,
        )}
        aria-label={
          isFitted
            ? "Zoomed to fit the page"
            : `Zoom ${zoomPercent}%. Fit the page`
        }
        title={isFitted ? "The page fits the board" : "Fit the page to the board"}
      >
        {isFitted ? "Fit" : `${zoomPercent}%`}
      </button>
      <ControlButton label="Zoom in" onClick={onZoomIn}>
        <ZoomIn size={16} />
      </ControlButton>
    </>
  );
}
