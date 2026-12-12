import * as React from "react";
import { ArrowUp, Globe, Lock, RotateCcw, Sparkles } from "lucide-react";
import { Toolbar } from "@base-ui/react/toolbar";
import { BrandMark, PopoverContent, PopoverRoot, PopoverTrigger, Tooltip } from "@orbmeet/ui/react";
import { focus, motion, pressable } from "@orbmeet/ui/styles/atoms";
import { accent, danger, ink, neutral, surface, violet } from "@orbmeet/ui/tokens/colors.stylex";
import { bp, env } from "@orbmeet/ui/tokens/media.stylex";
import { radii } from "@orbmeet/ui/tokens/radii.stylex";
import { shadows } from "@orbmeet/ui/tokens/shadows.stylex";
import { space } from "@orbmeet/ui/tokens/space.stylex";
import { leading, text, weight } from "@orbmeet/ui/tokens/typography.stylex";
import * as stylex from "@stylexjs/stylex";
import { commandKLabel } from "@/lib/command-k";
import { CATCH_UP_QUESTION, ORB_NAME } from "@/modules/meetings/client/orb";

export type OrbPopoverScope = "private" | "everyone";

export interface OrbPopoverControls {
  /** Whether the whiteboard is currently shown on stage (adapts prompt suggestions). */
  boardOpen: boolean;
  /** True while Orb is actively answering a question. */
  working?: boolean;
  /** Sends a prompt to Orb in the chosen scope. Resolves to an error string if failed, or null on success. */
  onPrompt: (question: string, scope: OrbPopoverScope) => Promise<string | null>;
  /** Opens the board (if closed) and asks Orb to draw on it. */
  onDrawPrompt?: (question: string) => Promise<string | null>;
  /** Opens the full Orb/Chat timeline drawer. */
  onOpenTimeline?: (scope: OrbPopoverScope) => void;
}

const styles = stylex.create({
  trigger: {
    display: "inline-flex",
    height: { default: 36, [env.touch]: 40 },
    alignItems: "center",
    gap: space.s1_5,
    borderRadius: radii.pill,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: `color-mix(in oklab, ${violet.v500} 26%, transparent)`,
    backgroundColor: {
      default: violet.v50,
      [env.hoverable]: { default: violet.v50, ":hover": violet.v100 },
      ":is([data-popup-open])": violet.v600,
    },
    paddingInlineStart: space.s2,
    paddingInlineEnd: space.s2_5,
    fontFamily: "inherit",
    fontSize: text.xs,
    fontWeight: weight.semibold,
    color: {
      default: violet.v800,
      ":is([data-popup-open])": ink.onDark,
    },
    outlineStyle: "none",
    boxShadow: {
      default: `0 2px 10px color-mix(in oklab, ${violet.v500} 12%, transparent)`,
      ":focus-visible": `0 0 0 2px color-mix(in oklab, ${accent.a500} 35%, transparent)`,
    },
  },
  triggerLabel: {
    display: { default: "none", [bp.md]: "inline" },
  },
  kbd: {
    display: { default: "none", [bp.xl]: "inline-flex" },
    height: 18,
    alignItems: "center",
    borderRadius: 5,
    backgroundColor: `color-mix(in oklab, ${violet.v600} 10%, transparent)`,
    paddingInline: 5,
    fontSize: text.xs3,
    fontWeight: weight.semibold,
    opacity: 0.78,
  },
  panel: {
    width: 360,
    maxWidth: "calc(100vw - 1.5rem)",
    overflow: "hidden",
    borderRadius: radii.panel,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: `color-mix(in oklab, ${violet.v500} 24%, ${neutral.n150})`,
    backgroundColor: surface.raised,
    padding: 0,
    boxShadow: `${shadows.elevated}, 0 0 36px color-mix(in oklab, ${violet.v500} 14%, transparent)`,
  },
  head: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.s2,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: neutral.n100,
    backgroundImage: `linear-gradient(135deg, ${violet.v50}, transparent 72%)`,
    paddingInline: space.s3_5,
    paddingBlock: space.s2_5,
  },
  headBrand: {
    display: "inline-flex",
    alignItems: "center",
    gap: space.s2,
    fontSize: text.sm,
    fontWeight: weight.semibold,
    color: ink.strong,
  },
  scopeSeg: {
    display: "inline-flex",
    padding: 2,
    borderRadius: radii.pill,
    backgroundColor: neutral.n100,
    gap: 2,
  },
  scopeBtn: {
    display: "inline-flex",
    alignItems: "center",
    gap: 4,
    height: 24,
    borderRadius: radii.pill,
    borderWidth: 0,
    paddingInline: space.s2_5,
    fontFamily: "inherit",
    fontSize: text.xs2,
    fontWeight: weight.semibold,
    color: neutral.n600,
    backgroundColor: "transparent",
    cursor: "pointer",
  },
  scopeBtnActive: {
    backgroundColor: violet.v600,
    color: ink.onDark,
  },
  body: {
    display: "flex",
    flexDirection: "column",
    gap: space.s2,
    paddingInline: space.s3_5,
    paddingBlock: space.s3,
  },
  scopeHint: {
    margin: 0,
    fontSize: text.xs2,
    lineHeight: leading.xs,
    color: ink.muted,
  },
  chips: {
    display: "flex",
    flexDirection: "column",
    gap: space.s1_5,
  },
  chip: {
    display: "flex",
    width: "100%",
    alignItems: "center",
    gap: space.s2,
    borderRadius: radii.control,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: { default: "transparent", [env.hoverable]: { default: "transparent", ":hover": violet.v200 } },
    backgroundColor: { default: neutral.n50, [env.hoverable]: { default: neutral.n50, ":hover": violet.v50 } },
    paddingInline: space.s3,
    paddingBlock: space.s2,
    textAlign: "start",
    fontFamily: "inherit",
    fontSize: text.xs,
    fontWeight: weight.medium,
    color: neutral.n800,
    cursor: "pointer",
  },
  chipIcon: { flexShrink: 0, color: violet.v600 },
  errorBox: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.s2,
    borderRadius: radii.control,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: danger.d200,
    backgroundColor: danger.d50,
    paddingInline: space.s3,
    paddingBlock: space.s2,
    fontSize: text.xs,
    color: danger.d700,
  },
  retryBtn: {
    display: "inline-flex",
    alignItems: "center",
    gap: 4,
    flexShrink: 0,
    height: 24,
    borderRadius: radii.field,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: danger.d200,
    backgroundColor: surface.raised,
    paddingInline: space.s2,
    fontFamily: "inherit",
    fontSize: text.xs2,
    fontWeight: weight.semibold,
    color: danger.d700,
    cursor: "pointer",
  },
  composer: {
    display: "flex",
    alignItems: "center",
    gap: space.s2,
    borderTopWidth: 1,
    borderTopStyle: "solid",
    borderTopColor: neutral.n100,
    paddingInline: space.s3,
    paddingBlock: space.s2_5,
  },
  input: {
    minWidth: 0,
    flexGrow: 1,
    borderWidth: 0,
    backgroundColor: "transparent",
    fontFamily: "inherit",
    fontSize: text.sm,
    color: ink.strong,
    outlineStyle: "none",
    "::placeholder": { color: neutral.n400 },
  },
  send: {
    display: "inline-flex",
    height: 30,
    width: 30,
    flexShrink: 0,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: radii.pill,
    borderWidth: 0,
    backgroundColor: {
      default: violet.v600,
      ":disabled": neutral.n200,
    },
    color: { default: ink.onDark, ":disabled": neutral.n400 },
    cursor: { default: "pointer", ":disabled": "default" },
  },
  footerLink: {
    alignSelf: "flex-start",
    borderWidth: 0,
    backgroundColor: "transparent",
    padding: 0,
    fontFamily: "inherit",
    fontSize: text.xs2,
    fontWeight: weight.semibold,
    color: violet.v700,
    cursor: "pointer",
  },
});

interface QuickPrompt {
  label: string;
  prompt: string;
  draw?: boolean;
}

const BOARD_PROMPTS: readonly QuickPrompt[] = [
  { label: "Draw a clean flowchart beside my sketch", prompt: "Draw a clean flowchart beside my sketch based on what we've been discussing.", draw: true },
  { label: "Explain what is on this page", prompt: "Explain what is drawn and written on this board page." },
  { label: "Summarize decisions so far", prompt: CATCH_UP_QUESTION },
];

const TALK_PROMPTS: readonly QuickPrompt[] = [
  { label: "Catch me up on what I missed", prompt: CATCH_UP_QUESTION },
  { label: "List open action items so far", prompt: "List the key decisions and action items from our discussion so far." },
  { label: "Open the board and diagram our discussion", prompt: "Draw a clear diagram summarizing our discussion so far.", draw: true },
];

/**
 * First-class, palm-safe Orb launcher in the top rail.
 *
 * Glides down from the top-right without closing the right side panel, keeps
 * Private and Everyone drafts/errors completely isolated, and adapts quick
 * suggestions to Talk vs Board mode.
 */
export function OrbPopoverButton({
  boardOpen,
  working = false,
  onPrompt,
  onDrawPrompt,
  onOpenTimeline,
}: OrbPopoverControls) {
  const [open, setOpen] = React.useState(false);
  const [scope, setScope] = React.useState<OrbPopoverScope>("private");
  // Isolated draft & error per scope so switching tabs never leaks state.
  const [drafts, setDrafts] = React.useState<Record<OrbPopoverScope, string>>({ private: "", everyone: "" });
  const [errors, setErrors] = React.useState<Record<OrbPopoverScope, string | null>>({ private: null, everyone: null });
  const [lastFailedPrompt, setLastFailedPrompt] = React.useState<
    Record<OrbPopoverScope, { prompt: string; draw: boolean; fromChip: boolean } | null>
  >({ private: null, everyone: null });
  const [submitting, setSubmitting] = React.useState(false);
  const inputRef = React.useRef<HTMLInputElement>(null);

  const draft = drafts[scope];
  const error = errors[scope];

  const setDraftForScope = (nextScope: OrbPopoverScope, value: string) => {
    setDrafts((prev) => ({ ...prev, [nextScope]: value }));
    setErrors((prev) => (prev[nextScope] ? { ...prev, [nextScope]: null } : prev));
  };

  const runPrompt = async (
    question: string,
    targetScope: OrbPopoverScope,
    draw = false,
    fromChip = false,
  ) => {
    const trimmed = question.trim();
    if (!trimmed || submitting) return;
    setSubmitting(true);
    setErrors((prev) => ({ ...prev, [targetScope]: null }));
    try {
      const failure = draw && onDrawPrompt
        ? await onDrawPrompt(trimmed)
        : await onPrompt(trimmed, targetScope);
      if (failure) {
        setErrors((prev) => ({ ...prev, [targetScope]: failure }));
        setLastFailedPrompt((prev) => ({
          ...prev,
          [targetScope]: { prompt: trimmed, draw, fromChip },
        }));
      } else {
        // Only clear the user's typed draft when they actually submitted that draft (not a quick chip).
        if (!fromChip) {
          setDrafts((prev) => ({ ...prev, [targetScope]: "" }));
        }
        setLastFailedPrompt((prev) => ({ ...prev, [targetScope]: null }));
        setOpen(false);
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    void runPrompt(draft, scope, false, false);
  };

  const prompts = boardOpen ? BOARD_PROMPTS : TALK_PROMPTS;

  return (
    <PopoverRoot
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) {
          requestAnimationFrame(() => inputRef.current?.focus());
        }
      }}
    >
      <Tooltip content={`Ask ${ORB_NAME} (${commandKLabel()})`} side="bottom">
        <Toolbar.Button
          render={<PopoverTrigger />}
          aria-label={`Ask ${ORB_NAME}`}
          {...stylex.props(pressable.base, motion.tint, focus.ring, styles.trigger)}
        >
          <BrandMark size={16} state={working ? "thinking" : "rest"} />
          <span {...stylex.props(styles.triggerLabel)}>Ask {ORB_NAME}</span>
          <span aria-hidden="true" {...stylex.props(styles.kbd)}>{commandKLabel()}</span>
        </Toolbar.Button>
      </Tooltip>

      <PopoverContent title={`Ask ${ORB_NAME}`} side="bottom" align="end" sx={styles.panel}>
        <div {...stylex.props(styles.head)}>
          <span {...stylex.props(styles.headBrand)}>
            <BrandMark size={18} state={working || submitting ? "thinking" : "rest"} />
            {ORB_NAME}
          </span>
          <div role="tablist" aria-label="Orb audience" {...stylex.props(styles.scopeSeg)}>
            <button
              type="button"
              role="tab"
              aria-selected={scope === "private"}
              onClick={() => setScope("private")}
              {...stylex.props(pressable.base, motion.tint, styles.scopeBtn, scope === "private" && styles.scopeBtnActive)}
            >
              <Lock size={11} aria-hidden="true" />
              Private
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={scope === "everyone"}
              onClick={() => setScope("everyone")}
              {...stylex.props(pressable.base, motion.tint, styles.scopeBtn, scope === "everyone" && styles.scopeBtnActive)}
            >
              <Globe size={11} aria-hidden="true" />
              Everyone
            </button>
          </div>
        </div>

        <div {...stylex.props(styles.body)}>
          <p {...stylex.props(styles.scopeHint)}>
            {scope === "private"
              ? "Only you see this · never saved to the recap."
              : `Everyone sees this · ${ORB_NAME} can draw on the board.`}
          </p>

          <div {...stylex.props(styles.chips)}>
            {prompts.map((item) => (
              <button
                key={item.label}
                type="button"
                disabled={submitting}
                onClick={() => {
                  const targetScope: OrbPopoverScope = item.draw ? "everyone" : scope;
                  if (item.draw && scope !== "everyone") setScope("everyone");
                  void runPrompt(item.prompt, targetScope, Boolean(item.draw), true);
                }}
                {...stylex.props(pressable.base, motion.tint, focus.ring, styles.chip)}
              >
                <Sparkles size={13} aria-hidden="true" {...stylex.props(styles.chipIcon)} />
                <span>{item.label}</span>
              </button>
            ))}
          </div>

          {error && (
            <div role="status" aria-live="polite" {...stylex.props(styles.errorBox)}>
              <span>{error}</span>
              {lastFailedPrompt[scope] && (
                <button
                  type="button"
                  disabled={submitting}
                  onClick={() => {
                    const failed = lastFailedPrompt[scope];
                    if (failed) void runPrompt(failed.prompt, scope, failed.draw, failed.fromChip);
                  }}
                  {...stylex.props(pressable.base, styles.retryBtn)}
                >
                  <RotateCcw size={11} aria-hidden="true" />
                  Retry
                </button>
              )}
            </div>
          )}

          {onOpenTimeline && (
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                onOpenTimeline(scope);
              }}
              {...stylex.props(focus.ring, styles.footerLink)}
            >
              Open full {ORB_NAME} thread →
            </button>
          )}
        </div>

        <form onSubmit={handleSubmit} {...stylex.props(styles.composer)}>
          <input
            ref={inputRef}
            type="text"
            value={draft}
            disabled={submitting}
            onChange={(event) => setDraftForScope(scope, event.target.value)}
            placeholder={
              scope === "private"
                ? `Ask ${ORB_NAME} privately…`
                : `Ask ${ORB_NAME} to answer or draw…`
            }
            aria-label={scope === "private" ? `Private question to ${ORB_NAME}` : `Ask ${ORB_NAME} in the room`}
            {...stylex.props(styles.input)}
          />
          <button
            type="submit"
            disabled={submitting || !draft.trim()}
            aria-label={`Send to ${ORB_NAME}`}
            {...stylex.props(pressable.base, motion.tint, focus.ring, styles.send)}
          >
            <ArrowUp size={15} strokeWidth={2.2} />
          </button>
        </form>
      </PopoverContent>
    </PopoverRoot>
  );
}
