import { useEffect } from "react";
import { Link, useRouter } from "@tanstack/react-router";
import type { ErrorComponentProps } from "@tanstack/react-router";
import { useQueryErrorResetBoundary } from "@tanstack/react-query";
import { reportBoundaryError } from "@/lib/telemetry/client-errors";
import { focus, motion, pressable } from "@orbmeet/ui/styles/atoms";
import { accent, ink, neutral, surface } from "@orbmeet/ui/tokens/colors.stylex";
import { env } from "@orbmeet/ui/tokens/media.stylex";
import { radii } from "@orbmeet/ui/tokens/radii.stylex";
import { space } from "@orbmeet/ui/tokens/space.stylex";
import { leading, text, weight } from "@orbmeet/ui/tokens/typography.stylex";
import * as stylex from "@stylexjs/stylex";

const styles = stylex.create({
  errorGround: {
    display: "flex",
    flexGrow: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: space.s8,
  },
  errorColumn: { textAlign: "center" },
  errorTitle: {
    margin: 0,
    fontSize: text.xl,
    fontWeight: weight.semibold,
    color: ink.strong,
  },
  errorDetail: {
    marginTop: space.s2,
    marginBottom: 0,
    fontSize: text.sm,
    lineHeight: leading.sm,
    color: ink.muted,
  },
  errorActions: {
    marginTop: space.s4,
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    gap: space.s3,
  },
  errorRetry: {
    borderRadius: radii.pill,
    backgroundColor: { default: accent.a700, [env.hoverable]: { default: accent.a700, ":hover": accent.a800 } },
    paddingInline: space.s4,
    paddingBlock: space.s2,
    fontSize: text.sm,
    fontWeight: weight.medium,
    color: ink.onDark,
  },
  errorHome: {
    borderRadius: radii.pill,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: neutral.n200,
    backgroundColor: { default: surface.raised, [env.hoverable]: { default: surface.raised, ":hover": neutral.n50 } },
    paddingInline: space.s4,
    paddingBlock: space.s2,
    fontSize: text.sm,
    fontWeight: weight.medium,
    color: neutral.n700,
    textDecorationLine: "none",
  },
});

export function AuthedErrorComponent({ error, reset }: ErrorComponentProps) {
  const router = useRouter();
  const resetBoundary = useQueryErrorResetBoundary();

  useEffect(() => {
    resetBoundary.reset();
  }, [resetBoundary]);

  useEffect(() => {
    reportBoundaryError("authed", error);
  }, [error]);

  return (
    <div {...stylex.props(styles.errorGround)}>
      <div {...stylex.props(styles.errorColumn)}>
        <h2 {...stylex.props(styles.errorTitle)}>Something went wrong</h2>
        <p {...stylex.props(styles.errorDetail)}>
          We couldn&apos;t load this page. Please try again.
        </p>
        <div {...stylex.props(styles.errorActions)}>
          <button
            onClick={() => {
              resetBoundary.reset();
              reset();
              void router.invalidate();
            }}
            {...stylex.props(pressable.base, focus.ring, motion.tint, styles.errorRetry)}
          >
            Retry
          </button>
          <Link
            to="/home"
            {...stylex.props(pressable.base, focus.ring, motion.tint, styles.errorHome)}
          >
            Go Home
          </Link>
        </div>
      </div>
    </div>
  );
}
