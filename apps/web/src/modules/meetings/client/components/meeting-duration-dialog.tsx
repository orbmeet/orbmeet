import * as React from "react";
import { useNow } from "@/lib/hooks/use-now";
import { MEETING_DURATION_WARNING_MS } from "@/modules/meetings/contract/constants";
import {
  Button,
  Dialog,
  DialogBody,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@orbmeet/ui/react";
import { focus, motion, pressable } from "@orbmeet/ui/styles/atoms";
import { danger, ink, neutral, surface, warning } from "@orbmeet/ui/tokens/colors.stylex";
import { bp, env } from "@orbmeet/ui/tokens/media.stylex";
import { duration, easing } from "@orbmeet/ui/tokens/motion.stylex";
import { radii } from "@orbmeet/ui/tokens/radii.stylex";
import { space } from "@orbmeet/ui/tokens/space.stylex";
import { fonts, leading, text, weight } from "@orbmeet/ui/tokens/typography.stylex";
import * as stylex from "@stylexjs/stylex";
import { Clock, Plus, X } from "lucide-react";

const RING_RADIUS = 19;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;
const URGENT_SECONDS = 10;

const kfTickIn = stylex.keyframes({
  from: { opacity: 0, transform: "translateY(-80%) scale(0.92)" },
  to: { opacity: 1, transform: "translateY(0%) scale(1)" },
});

const kfTickOut = stylex.keyframes({
  from: { opacity: 1, transform: "translateY(0%) scale(1)" },
  to: { opacity: 0, transform: "translateY(80%) scale(0.92)" },
});

const kfUrgentPulse = stylex.keyframes({
  "0%, 100%": { transform: "scale(1)" },
  "50%": { transform: "scale(1.06)" },
});

const styles = stylex.create({
  panel: {
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: neutral.n200,
  },
  progressTrack: {
    height: 3,
    width: "100%",
    overflow: "hidden",
    backgroundColor: warning.w100,
    transitionProperty: "background-color",
    transitionDuration: duration.base,
  },
  progressTrackUrgent: {
    backgroundColor: danger.d100,
  },
  progressFill: {
    height: "100%",
    backgroundColor: warning.w500,
    transitionProperty: "width, background-color",
    transitionDuration: { default: "280ms", [env.reducedMotion]: "0s" },
    transitionTimingFunction: "linear",
  },
  progressFillUrgent: {
    backgroundColor: danger.d500,
  },
  progressWidth: (percent: string) => ({ width: percent }),
  body: {
    position: "relative",
    paddingTop: space.s6,
    paddingBottom: space.s5,
  },
  close: {
    position: "absolute",
    right: space.s4,
    top: space.s4,
    display: "flex",
    height: 32,
    width: 32,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: radii.field,
    backgroundColor: { default: "transparent", [env.hoverable]: { default: "transparent", ":hover": neutral.n100 } },
    color: { default: neutral.n500, [env.hoverable]: { default: neutral.n500, ":hover": neutral.n800 } },
  },
  headerRow: {
    display: "flex",
    alignItems: "flex-start",
    gap: space.s4,
    paddingRight: space.s8,
  },
  ringWrap: {
    position: "relative",
    display: "flex",
    height: 48,
    width: 48,
    flexShrink: 0,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: "50%",
    backgroundColor: warning.w50,
    color: warning.w700,
    transitionProperty: "background-color, color",
    transitionDuration: duration.base,
  },
  ringWrapUrgent: {
    backgroundColor: danger.d50,
    color: danger.d600,
    animationName: { default: kfUrgentPulse, [env.reducedMotion]: "none" },
    animationDuration: "1s",
    animationTimingFunction: "ease-in-out",
    animationIterationCount: "infinite",
  },
  ringSvg: {
    position: "absolute",
    inset: 0,
    transform: "rotate(-90deg)",
  },
  ringTrack: {
    stroke: warning.w200,
    transitionProperty: "stroke",
    transitionDuration: duration.base,
  },
  ringTrackUrgent: {
    stroke: danger.d200,
  },
  ringProgress: {
    stroke: warning.w500,
    transitionProperty: "stroke-dashoffset, stroke",
    transitionDuration: { default: "280ms", [env.reducedMotion]: "0s" },
    transitionTimingFunction: "linear",
  },
  ringProgressUrgent: {
    stroke: danger.d500,
  },
  copy: {
    minWidth: 0,
    flexGrow: 1,
  },
  title: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: space.s2,
    color: ink.strong,
  },
  countdownPill: {
    position: "relative",
    display: "inline-flex",
    height: 28,
    minWidth: "4.2ch",
    alignItems: "center",
    justifyContent: "center",
    overflow: "hidden",
    borderRadius: radii.pill,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: warning.w200,
    backgroundColor: warning.w100,
    paddingInline: space.s2_5,
    fontFamily: fonts.mono,
    fontSize: text.base,
    lineHeight: leading.base,
    fontWeight: weight.bold,
    fontVariantNumeric: "tabular-nums",
    color: warning.w800,
    transitionProperty: "background-color, border-color, color",
    transitionDuration: duration.base,
  },
  countdownPillUrgent: {
    borderColor: danger.d200,
    backgroundColor: danger.d100,
    color: danger.d700,
  },
  tickIn: {
    display: "inline-block",
    animationName: { default: kfTickIn, [env.reducedMotion]: "none" },
    animationDuration: duration.base,
    animationTimingFunction: easing.gentle,
    animationFillMode: "both",
  },
  tickOut: {
    display: { default: "inline-block", [env.reducedMotion]: "none" },
    position: "absolute",
    insetInline: 0,
    textAlign: "center",
    pointerEvents: "none",
    animationName: { default: kfTickOut, [env.reducedMotion]: "none" },
    animationDuration: duration.base,
    animationTimingFunction: easing.gentle,
    animationFillMode: "forwards",
  },
  description: {
    marginTop: space.s1_5,
    color: neutral.n600,
  },
  footer: {
    display: "flex",
    flexShrink: 0,
    flexDirection: { default: "column-reverse", [bp.sm]: "row" },
    justifyContent: { default: "stretch", [bp.sm]: "flex-end" },
    gap: space.s3,
    borderTopWidth: 1,
    borderTopStyle: "solid",
    borderTopColor: neutral.n100,
    paddingInline: space.s6,
    paddingBlock: space.s4,
    backgroundColor: surface.raised,
  },
  actionButton: {
    borderRadius: radii.field,
  },
});

export interface MeetingDurationDialogProps {
  open: boolean;
  endsAtMs: number | null;
  serverClockOffsetMs: number;
  pending: boolean;
  onExtend: () => void | Promise<void>;
  onDismiss: () => void;
}

/**
 * Shown 1 minute before a duration-limited meeting ends, animating the final
 * 60s countdown and offering a one-click 10-minute extension for the whole room.
 */
export function MeetingDurationDialog({
  open,
  endsAtMs,
  serverClockOffsetMs,
  pending,
  onExtend,
  onDismiss,
}: MeetingDurationDialogProps) {
  const now = useNow(250, open && endsAtMs !== null);
  const remainingMs = endsAtMs === null ? 0 : endsAtMs - (now + serverClockOffsetMs);
  const clampedSeconds = Math.max(0, Math.ceil(remainingMs / 1_000));
  const clampedFraction = Math.max(0, Math.min(1, remainingMs / MEETING_DURATION_WARNING_MS));
  const urgent = clampedSeconds <= URGENT_SECONDS;

  const [ticker, setTicker] = React.useState<{
    current: number;
    previous: number | null;
    step: number;
  }>({
    current: clampedSeconds,
    previous: null,
    step: 0,
  });

  React.useEffect(() => {
    setTicker((prev) => {
      if (!open) return { current: clampedSeconds, previous: null, step: prev.step };
      if (prev.current === clampedSeconds) return prev;
      return {
        current: clampedSeconds,
        previous: prev.current,
        step: prev.step + 1,
      };
    });
  }, [clampedSeconds, open]);

  const strokeOffset = RING_CIRCUMFERENCE * (1 - clampedFraction);
  const progressPercent = `${Math.round(clampedFraction * 1000) / 10}%`;

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => !nextOpen && !pending && onDismiss()}>
      <DialogContent size="sm" sx={styles.panel}>
        <div
          aria-hidden="true"
          {...stylex.props(styles.progressTrack, urgent && styles.progressTrackUrgent)}
        >
          <div
            {...stylex.props(
              styles.progressFill,
              urgent && styles.progressFillUrgent,
              styles.progressWidth(progressPercent),
            )}
          />
        </div>
        <DialogBody sx={styles.body}>
          <DialogClose
            aria-label="Close"
            {...stylex.props(pressable.base, motion.tint, focus.ring, styles.close)}
          >
            <X size={16} aria-hidden="true" />
          </DialogClose>
          <div {...stylex.props(styles.headerRow)}>
            <div
              aria-hidden="true"
              {...stylex.props(styles.ringWrap, urgent && styles.ringWrapUrgent)}
            >
              <svg width={48} height={48} viewBox="0 0 48 48" {...stylex.props(styles.ringSvg)}>
                <circle
                  cx={24}
                  cy={24}
                  r={RING_RADIUS}
                  fill="none"
                  strokeWidth={3}
                  {...stylex.props(styles.ringTrack, urgent && styles.ringTrackUrgent)}
                />
                <circle
                  cx={24}
                  cy={24}
                  r={RING_RADIUS}
                  fill="none"
                  strokeWidth={3}
                  strokeLinecap="round"
                  strokeDasharray={RING_CIRCUMFERENCE}
                  strokeDashoffset={strokeOffset}
                  {...stylex.props(styles.ringProgress, urgent && styles.ringProgressUrgent)}
                />
              </svg>
              <Clock size={18} strokeWidth={2} />
            </div>
            <div {...stylex.props(styles.copy)}>
              <DialogTitle sx={styles.title}>
                <span>The call ends in</span>
                <span
                  role="timer"
                  aria-live="off"
                  aria-label={`${clampedSeconds} seconds`}
                  {...stylex.props(styles.countdownPill, urgent && styles.countdownPillUrgent)}
                >
                  {ticker.previous !== null && (
                    <span
                      key={`out-${ticker.step}-${ticker.previous}`}
                      aria-hidden="true"
                      {...stylex.props(styles.tickOut)}
                    >
                      {ticker.previous}s
                    </span>
                  )}
                  <span
                    key={`in-${ticker.step}-${ticker.current}`}
                    {...stylex.props(styles.tickIn)}
                  >
                    {ticker.current}s
                  </span>
                </span>
              </DialogTitle>
              <DialogDescription sx={styles.description}>
                Need more time? Extend the call by 10 minutes for everyone.
              </DialogDescription>
            </div>
          </div>
        </DialogBody>
        <div {...stylex.props(styles.footer)}>
          <Button
            type="button"
            variant="secondary"
            size="md"
            disabled={pending}
            onClick={onDismiss}
            sx={styles.actionButton}
          >
            Not now
          </Button>
          <Button
            type="button"
            variant="primary"
            size="md"
            autoFocus
            loading={pending}
            onClick={() => {
              void onExtend();
            }}
            sx={styles.actionButton}
          >
            {!pending && <Plus size={16} aria-hidden="true" />}
            {pending ? "Extending…" : "Extend by 10 min"}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
