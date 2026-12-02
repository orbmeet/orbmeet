import { useEffect, useMemo, useRef, useState } from "react";
import { BookOpen, Check, ChevronDown, Loader2, Plus, X } from "lucide-react";
import {
  MATHATIC_TOPIC_LABELS,
  type MathaticLocale,
  type MathaticPaperResponse,
  type MathaticProblemSummary,
  type MathaticTopic,
} from "@orbmeet/whiteboard-core/mathatic-contract";
import { accent, border, ink, neutral, surface } from "@orbmeet/ui/tokens/colors.stylex";
import { isKey } from "@orbmeet/ui/keyboard";
import { boardZIndex, zIndex } from "@orbmeet/ui/tokens/layers.stylex";
import { env } from "@orbmeet/ui/tokens/media.stylex";
import { duration, easing } from "@orbmeet/ui/tokens/motion.stylex";
import { radii } from "@orbmeet/ui/tokens/radii.stylex";
import { shadows } from "@orbmeet/ui/tokens/shadows.stylex";
import { space } from "@orbmeet/ui/tokens/space.stylex";
import { leading, text, weight } from "@orbmeet/ui/tokens/typography.stylex";
import { progress } from "@orbmeet/ui/styles/animations";
import * as stylex from "@stylexjs/stylex";
import { isAbortError } from "../editor/abort-signals";
import {
  formatActivePaperLabel,
  type ActiveMathaticPaper,
} from "./mathatic-board-state";
import type { MathaticProblemSource } from "./mathatic-source";

const styles = stylex.create({
  anchor: {
    position: "absolute",
    top: "calc(var(--wb-controls-band, 0px) + 12px)",
    left: "calc(var(--wb-page-rail-band, 0px) + (100% - var(--wb-page-rail-band, 0px)) / 2)",
    transform: "translateX(-50%)",
    zIndex: boardZIndex.action,
    maxWidth: "calc(100% - var(--wb-page-rail-band, 0px) - 2rem)",
    pointerEvents: "none",
  },
  anchorCompact: {
    top: space.s3,
    left: "50%",
    maxWidth: "calc(100% - 1.5rem)",
  },
  strip: {
    pointerEvents: "auto",
    display: "flex",
    alignItems: "center",
    gap: space.s2_5,
    borderRadius: radii.card,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: accent.a300,
    backgroundColor: surface.raised,
    paddingInline: space.s3,
    paddingBlock: space.s2,
    boxShadow: shadows.popover,
    flexWrap: "wrap",
  },
  metaGroup: {
    display: "flex",
    alignItems: "center",
    gap: space.s2,
    minWidth: 0,
  },
  icon: {
    color: accent.a600,
    flexShrink: 0,
  },
  paperName: {
    fontSize: text.xs,
    lineHeight: leading.xs,
    fontWeight: weight.medium,
    color: ink.strong,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    maxWidth: "20rem",
  },
  actions: {
    display: "flex",
    alignItems: "center",
    gap: space.s1_5,
    marginLeft: "auto",
    position: "relative",
  },
  insertBtn: {
    display: "inline-flex",
    alignItems: "center",
    gap: 4,
    height: 28,
    borderWidth: 0,
    borderRadius: radii.pill,
    paddingInline: space.s3,
    fontFamily: "inherit",
    fontSize: text.xs,
    lineHeight: leading.xs,
    fontWeight: weight.semibold,
    backgroundColor: { default: accent.a600, [env.hoverable]: { default: accent.a600, ":hover": accent.a700 } },
    color: surface.raised,
    cursor: { default: "pointer", ":disabled": "not-allowed" },
    opacity: { default: 1, ":disabled": 0.5 },
    transitionProperty: "background-color",
    transitionDuration: { default: duration.instant, [env.reducedMotion]: "0s" },
    transitionTimingFunction: easing.stiff,
  },
  pickBtn: {
    display: "inline-flex",
    alignItems: "center",
    gap: 4,
    height: 28,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: neutral.n200,
    borderRadius: radii.pill,
    paddingInline: space.s2_5,
    fontFamily: "inherit",
    fontSize: text.xs,
    lineHeight: leading.xs,
    fontWeight: weight.medium,
    backgroundColor: { default: surface.raised, [env.hoverable]: { default: surface.raised, ":hover": neutral.n50 } },
    color: neutral.n700,
    cursor: { default: "pointer", ":disabled": "not-allowed" },
    opacity: { default: 1, ":disabled": 0.5 },
  },
  dismissBtn: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    width: 26,
    height: 26,
    borderWidth: 0,
    borderRadius: radii.pill,
    backgroundColor: { default: "transparent", [env.hoverable]: { default: "transparent", ":hover": neutral.n100 } },
    color: neutral.n500,
    cursor: "pointer",
  },
  dropdown: {
    position: "absolute",
    top: "calc(100% + 6px)",
    right: 0,
    zIndex: zIndex.popover,
    width: "min(17rem, calc(100vw - 2rem))",
    maxHeight: "min(20rem, calc(100dvh - 10rem))",
    overflowY: "auto",
    borderRadius: radii.card,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: border.base,
    backgroundColor: surface.raised,
    boxShadow: shadows.elevated,
    padding: space.s1_5,
    display: "flex",
    flexDirection: "column",
    gap: 2,
  },
  dropdownItem: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.s2,
    width: "100%",
    textAlign: "left",
    borderWidth: 0,
    borderRadius: radii.field,
    paddingInline: space.s2_5,
    paddingBlock: space.s1_5,
    fontFamily: "inherit",
    fontSize: text.xs,
    lineHeight: leading.xs,
    color: ink.strong,
    backgroundColor: { default: "transparent", [env.hoverable]: { default: "transparent", ":hover": neutral.n100 } },
    cursor: "pointer",
  },
  dropdownItemLeft: {
    display: "flex",
    alignItems: "center",
    gap: space.s1_5,
    minWidth: 0,
    overflow: "hidden",
  },
  dropdownTopic: {
    color: neutral.n500,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  placedTag: {
    display: "inline-flex",
    alignItems: "center",
    gap: 2,
    fontSize: "11px",
    color: accent.a600,
    fontWeight: weight.medium,
    flexShrink: 0,
  },
  dropdownDivider: {
    height: 1,
    backgroundColor: border.subtle,
    marginBlock: space.s1,
  },
  switchPaperBtn: {
    display: "flex",
    alignItems: "center",
    width: "100%",
    textAlign: "left",
    borderWidth: 0,
    borderRadius: radii.field,
    paddingInline: space.s2_5,
    paddingBlock: space.s1_5,
    fontFamily: "inherit",
    fontSize: text.xs,
    lineHeight: leading.xs,
    fontWeight: weight.medium,
    color: accent.a600,
    backgroundColor: { default: "transparent", [env.hoverable]: { default: "transparent", ":hover": accent.a50 } },
    cursor: "pointer",
  },
});

export interface MathaticEmptyPageSuggestProps {
  activePaper: ActiveMathaticPaper;
  placedProblemIds: ReadonlySet<string>;
  source: MathaticProblemSource;
  canEdit: boolean;
  isInserting: boolean;
  compact?: boolean;
  onQuickInsert: (summary: MathaticProblemSummary, locale: MathaticLocale) => void;
  onOpenPicker: () => void;
  onDismiss: () => void;
}

const EMPTY_PROBLEMS: MathaticProblemSummary[] = [];

/**
 * Quiet floating suggestion strip shown only on completely empty pages when an
 * earlier page belongs to a Mathatic paper. Disappears the instant any shape is
 * drawn or added to the page.
 */
export function MathaticEmptyPageSuggest({
  activePaper,
  placedProblemIds,
  source,
  canEdit,
  isInserting,
  compact = false,
  onQuickInsert,
  onOpenPicker,
  onDismiss,
}: MathaticEmptyPageSuggestProps) {
  const [paperData, setPaperData] = useState<MathaticPaperResponse | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const paperCacheRef = useRef<Map<string, MathaticPaperResponse>>(new Map());
  const rootRef = useRef<HTMLDivElement>(null);

  const cacheKey = `${activePaper.paperId}|${activePaper.lang}`;

  useEffect(() => {
    const cached = paperCacheRef.current.get(cacheKey);
    if (cached) {
      setPaperData(cached);
      return;
    }

    const controller = new AbortController();
    void source
      .getPaper(activePaper.paperId, activePaper.lang, controller.signal)
      .then((data) => {
        paperCacheRef.current.set(cacheKey, data);
        setPaperData(data);
      })
      .catch((error: unknown) => {
        if (isAbortError(error)) return;
        setPaperData(null);
      });

    return () => controller.abort();
  }, [cacheKey, activePaper.paperId, activePaper.lang, source]);

  useEffect(() => {
    if (!menuOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (isKey(event, "Escape")) {
        event.preventDefault();
        setMenuOpen(false);
      }
    };
    const handlePointerDown = (event: PointerEvent) => {
      if (rootRef.current && event.target instanceof Node && !rootRef.current.contains(event.target)) {
        setMenuOpen(false);
      }
    };
    document.addEventListener("keydown", handleKeyDown, true);
    document.addEventListener("pointerdown", handlePointerDown, true);
    return () => {
      document.removeEventListener("keydown", handleKeyDown, true);
      document.removeEventListener("pointerdown", handlePointerDown, true);
    };
  }, [menuOpen]);

  const problems =
    paperData?.paper.id === activePaper.paperId ? paperData.problems : EMPTY_PROBLEMS;

  const nextProblem = useMemo(() => {
    if (problems.length === 0) return null;
    // Prefer the first unplaced problem numbered after the preceding page's problem
    if (activePaper.lastNumber !== null) {
      const afterLast = problems.find(
        (item) => item.number > activePaper.lastNumber! && !placedProblemIds.has(item.problemId),
      );
      if (afterLast) return afterLast;
    }
    return problems.find((item) => !placedProblemIds.has(item.problemId)) ?? null;
  }, [problems, activePaper.lastNumber, placedProblemIds]);

  // Hide cleanly while loading or when every question in the paper is already placed
  if (!nextProblem) return null;

  const paperLabel = formatActivePaperLabel(activePaper);

  return (
    <div
      ref={rootRef}
      {...stylex.props(styles.anchor, compact && styles.anchorCompact)}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <div {...stylex.props(styles.strip)}>
        <div {...stylex.props(styles.metaGroup)}>
          <BookOpen size={14} {...stylex.props(styles.icon)} />
          <span {...stylex.props(styles.paperName)} title={paperLabel}>
            {paperLabel}
          </span>
        </div>

        <div {...stylex.props(styles.actions)}>
          <button
            type="button"
            disabled={!canEdit || isInserting}
            onClick={() => {
              setMenuOpen(false);
              onQuickInsert(nextProblem, activePaper.lang);
            }}
            {...stylex.props(styles.insertBtn)}
          >
            {isInserting ? <Loader2 size={12} {...stylex.props(progress.spin)} /> : <Plus size={13} />}
            <span>Insert #{nextProblem.number}</span>
          </button>

          <button
            type="button"
            disabled={!canEdit || isInserting}
            aria-expanded={menuOpen}
            onClick={() => setMenuOpen((open) => !open)}
            {...stylex.props(styles.pickBtn)}
          >
            <span>Pick another</span>
            <ChevronDown size={12} />
          </button>

          <button
            type="button"
            aria-label="Dismiss Mathatic suggestion"
            onClick={onDismiss}
            {...stylex.props(styles.dismissBtn)}
          >
            <X size={14} />
          </button>

          {menuOpen && (
            <div role="menu" {...stylex.props(styles.dropdown)}>
              {problems.map((item) => {
                const isPlaced = placedProblemIds.has(item.problemId);
                const firstTopic = item.topics[0]
                  ? (MATHATIC_TOPIC_LABELS[activePaper.lang][item.topics[0] as MathaticTopic] ??
                    item.topics[0])
                  : "";
                return (
                  <button
                    key={item.problemId}
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMenuOpen(false);
                      onQuickInsert(item, activePaper.lang);
                    }}
                    {...stylex.props(styles.dropdownItem)}
                  >
                    <span {...stylex.props(styles.dropdownItemLeft)}>
                      <strong>#{item.number}</strong>
                      {firstTopic && <span {...stylex.props(styles.dropdownTopic)}>· {firstTopic}</span>}
                    </span>
                    {isPlaced && (
                      <span {...stylex.props(styles.placedTag)}>
                        <Check size={11} />
                        Placed
                      </span>
                    )}
                  </button>
                );
              })}
              <div {...stylex.props(styles.dropdownDivider)} />
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenuOpen(false);
                  onOpenPicker();
                }}
                {...stylex.props(styles.switchPaperBtn)}
              >
                Switch paper…
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
