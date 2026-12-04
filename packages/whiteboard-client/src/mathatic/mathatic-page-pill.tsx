import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  BookOpen,
  ExternalLink,
  FilePlus2,
  Image as ImageIcon,
  Loader2,
  Lock,
  Plus,
  X,
} from "lucide-react";
import {
  formatMathaticProblemHeader,
  type MathaticLocale,
  type MathaticProblemDetail,
} from "@orbmeet/whiteboard-core/mathatic-contract";
import { accent, border, danger, ink, neutral, surface } from "@orbmeet/ui/tokens/colors.stylex";
import { isKey } from "@orbmeet/ui/keyboard";
import { zIndex } from "@orbmeet/ui/tokens/layers.stylex";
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
  formatMathaticPillLabel,
  type MathaticShapeMeta,
} from "./mathatic-board-state";
import { MathaticHtmlPreview } from "./mathatic-html-preview";
import type { MathaticProblemSource } from "./mathatic-source";
import type { MathaticInsertPart, MathaticPlacementMode } from "./place-mathatic-problem";

type PeekKind = "answer" | "solution";

const styles = stylex.create({
  capsule: {
    position: "relative",
    display: "inline-flex",
    alignItems: "center",
    gap: 2,
    height: 36,
    boxSizing: "border-box",
    borderRadius: radii.field,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: border.subtle,
    backgroundColor: surface.raised,
    paddingInline: space.s1_5,
    paddingBlock: 0,
    boxShadow: shadows.hairline,
    pointerEvents: "auto",
    maxWidth: "min(28rem, calc(100vw - 2rem))",
  },
  capsuleCompact: {
    height: 34,
    borderRadius: radii.pill,
  },
  icon: {
    color: accent.a600,
    flexShrink: 0,
    marginLeft: 2,
  },
  label: {
    fontSize: text.xs,
    lineHeight: leading.xs,
    fontWeight: weight.medium,
    color: neutral.n700,
    paddingInline: space.s1_5,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    maxWidth: "13rem",
  },
  problemSelect: {
    borderWidth: 0,
    backgroundColor: "transparent",
    fontFamily: "inherit",
    fontSize: text.xs,
    lineHeight: leading.xs,
    fontWeight: weight.medium,
    color: neutral.n700,
    paddingInline: space.s1,
    maxWidth: "13rem",
    cursor: "pointer",
  },
  divider: {
    width: 1,
    height: 16,
    backgroundColor: border.subtle,
    marginInline: 2,
    flexShrink: 0,
  },
  pillBtn: {
    display: "inline-flex",
    alignItems: "center",
    gap: 4,
    height: 26,
    borderWidth: 0,
    borderRadius: radii.control,
    paddingInline: space.s2,
    fontFamily: "inherit",
    fontSize: text.xs,
    lineHeight: leading.xs,
    fontWeight: weight.medium,
    color: neutral.n700,
    backgroundColor: { default: "transparent", [env.hoverable]: { default: "transparent", ":hover": neutral.n100 } },
    cursor: "pointer",
    flexShrink: 0,
    transitionProperty: "background-color, color",
    transitionDuration: { default: duration.instant, [env.reducedMotion]: "0s" },
    transitionTimingFunction: easing.stiff,
  },
  pillBtnActive: {
    backgroundColor: accent.a50,
    color: accent.a700,
  },
  popover: {
    position: "fixed",
    zIndex: zIndex.popover,
    width: "min(26rem, calc(100vw - 1.5rem))",
    colorScheme: "light",
    maxHeight: "min(28rem, calc(100dvh - 5.5rem))",
    display: "flex",
    flexDirection: "column",
    borderRadius: radii.card,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: accent.a300,
    backgroundColor: surface.raised,
    boxShadow: shadows.elevated,
    overflow: "hidden",
    pointerEvents: "auto",
  },
  popoverPos: (left: number, top: number) => ({
    left,
    top,
  }),
  popoverHeader: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.s2,
    paddingInline: space.s3_5,
    paddingBlock: space.s2_5,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: border.base,
    flexShrink: 0,
  },
  popoverHeaderLeft: {
    display: "flex",
    alignItems: "center",
    gap: space.s2,
    minWidth: 0,
  },
  popoverTitle: {
    fontSize: text.xs,
    lineHeight: leading.xs,
    fontWeight: weight.semibold,
    color: ink.strong,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  privateBadge: {
    display: "inline-flex",
    alignItems: "center",
    gap: 4,
    borderRadius: radii.pill,
    backgroundColor: neutral.n100,
    paddingInline: space.s2,
    paddingBlock: 2,
    fontSize: "11px",
    lineHeight: leading.xs,
    fontWeight: weight.medium,
    color: neutral.n600,
    flexShrink: 0,
  },
  closeBtn: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    width: 24,
    height: 24,
    borderWidth: 0,
    borderRadius: radii.field,
    backgroundColor: { default: "transparent", [env.hoverable]: { default: "transparent", ":hover": neutral.n100 } },
    color: neutral.n500,
    cursor: "pointer",
    flexShrink: 0,
  },
  popoverBody: {
    minHeight: 0,
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: "auto",
    overflowY: "auto",
    padding: space.s3_5,
    display: "flex",
    flexDirection: "column",
    gap: space.s2_5,
  },
  contentBox: {
    borderRadius: radii.control,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: neutral.n200,
    backgroundColor: neutral.n50,
    padding: space.s3,
  },
  figureHint: {
    display: "inline-flex",
    alignItems: "center",
    gap: 5,
    fontSize: "11px",
    color: neutral.n600,
  },
  loadingRow: {
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    gap: space.s2,
    paddingBlock: space.s5,
    fontSize: text.xs,
    color: neutral.n500,
  },
  errorText: {
    margin: 0,
    fontSize: text.xs,
    color: danger.d600,
  },
  popoverFooter: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.s2,
    paddingInline: space.s3_5,
    paddingBlock: space.s2_5,
    borderTopWidth: 1,
    borderTopStyle: "solid",
    borderTopColor: border.base,
    backgroundColor: surface.raised,
    flexShrink: 0,
    flexWrap: "wrap",
  },
  footerActions: {
    display: "flex",
    alignItems: "center",
    gap: space.s1_5,
    marginLeft: "auto",
  },
  extLink: {
    display: "inline-flex",
    alignItems: "center",
    gap: 4,
    fontSize: "11px",
    color: accent.a600,
    textDecoration: "none",
  },
  primaryPlaceBtn: {
    display: "inline-flex",
    alignItems: "center",
    gap: 4,
    height: 28,
    borderWidth: 0,
    borderRadius: radii.pill,
    paddingInline: space.s2_5,
    fontFamily: "inherit",
    fontSize: text.xs,
    fontWeight: weight.medium,
    backgroundColor: { default: accent.a600, [env.hoverable]: { default: accent.a600, ":hover": accent.a700 } },
    color: surface.raised,
    cursor: { default: "pointer", ":disabled": "not-allowed" },
    opacity: { default: 1, ":disabled": 0.5 },
  },
  secondaryPlaceBtn: {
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
    fontWeight: weight.medium,
    backgroundColor: { default: surface.raised, [env.hoverable]: { default: surface.raised, ":hover": neutral.n50 } },
    color: neutral.n700,
    cursor: { default: "pointer", ":disabled": "not-allowed" },
    opacity: { default: 1, ":disabled": 0.5 },
  },
});

export interface MathaticPagePillProps {
  problems: MathaticShapeMeta[];
  source: MathaticProblemSource;
  currentPage: number;
  canAddPage: boolean;
  canEdit: boolean;
  isInserting: boolean;
  compact?: boolean;
  onPlace: (
    problem: MathaticProblemDetail,
    options: { locale: MathaticLocale; placement: MathaticPlacementMode; part: MathaticInsertPart },
  ) => void;
}

export function MathaticPagePill({
  problems,
  source,
  currentPage,
  canAddPage,
  canEdit,
  isInserting,
  compact = false,
  onPlace,
}: MathaticPagePillProps) {
  const [selectedProblemId, setSelectedProblemId] = useState<string>("");
  const [peekKind, setPeekKind] = useState<PeekKind | null>(null);
  const [detail, setDetail] = useState<MathaticProblemDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [popoverCoords, setPopoverCoords] = useState<{ left: number; top: number } | null>(null);

  const capsuleRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const detailCacheRef = useRef<Map<string, MathaticProblemDetail>>(new Map());

  const activeMeta =
    problems.find((item) => item.problemId === selectedProblemId) ??
    problems[problems.length - 1] ??
    null;

  const activeProblemId = activeMeta?.problemId ?? null;
  const activePaperId = activeMeta?.paperId ?? "";
  const activeNumber = activeMeta?.number ?? null;
  const activeLang = activeMeta?.lang ?? null;
  const isPeeking = peekKind !== null;

  // Close peek popover and clear stale detail when switching pages or active problem
  const activeKey = activeProblemId && activeLang ? `${activeProblemId}|${activeLang}` : null;
  useEffect(() => {
    setPeekKind(null);
    setDetail(null);
    setError(null);
  }, [currentPage, activeKey]);

  const computePopoverPosition = useCallback(() => {
    const anchor = capsuleRef.current;
    if (!anchor || typeof window === "undefined") return;
    const rect = anchor.getBoundingClientRect();
    const popoverWidth = Math.min(416, window.innerWidth - 24);
    const maxLeft = Math.max(12, window.innerWidth - popoverWidth - 12);
    const left = Math.min(Math.max(12, rect.left), maxLeft);
    // Open below the capsule when in top bar, or above if the capsule is near the bottom
    const spaceBelow = window.innerHeight - rect.bottom;
    const maxPopoverHeight = Math.min(448, window.innerHeight - 24);
    const top = spaceBelow >= 220
      ? rect.bottom + 8
      : Math.max(12, rect.top - maxPopoverHeight - 8);
    setPopoverCoords({ left, top });
  }, []);

  // Position the peek popover whenever it opens or switches mode/problem
  useEffect(() => {
    if (!peekKind || !activeProblemId) return;
    computePopoverPosition();
  }, [peekKind, activeProblemId, computePopoverPosition]);

  // Load problem detail (with answer + solution) when peeking; keyed on primitive
  // fields so unrelated board updates never abort or restart an in-flight fetch.
  useEffect(() => {
    if (!isPeeking || !activeProblemId || !activeLang) return;

    const cacheKey = `${activeProblemId}|${activePaperId}|${activeNumber ?? ""}|${activeLang}`;
    const cached = detailCacheRef.current.get(cacheKey);
    if (cached) {
      setDetail(cached);
      setLoading(false);
      setError(null);
      return;
    }

    const controller = new AbortController();
    setLoading(true);
    setError(null);
    void source
      .getProblem(
        {
          id: activeProblemId,
          paper: activePaperId || undefined,
          number: activeNumber ?? undefined,
          lang: activeLang,
          includeAnswer: true,
          includeSolution: true,
        },
        controller.signal,
      )
      .then((loaded) => {
        if (controller.signal.aborted) return;
        detailCacheRef.current.set(cacheKey, loaded);
        setDetail(loaded);
      })
      .catch((err: unknown) => {
        if (isAbortError(err)) return;
        setError(err instanceof Error ? err.message : "Could not load from Mathatic");
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });

    return () => controller.abort();
  }, [isPeeking, activeProblemId, activePaperId, activeNumber, activeLang, source]);

  // Dismiss popover on Escape or outside pointerdown
  useEffect(() => {
    if (!peekKind) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (isKey(event, "Escape")) {
        event.preventDefault();
        event.stopPropagation();
        setPeekKind(null);
      }
    };
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (capsuleRef.current?.contains(target)) return;
      if (popoverRef.current?.contains(target)) return;
      setPeekKind(null);
    };
    const handleResize = () => computePopoverPosition();

    document.addEventListener("keydown", handleKeyDown, true);
    document.addEventListener("pointerdown", handlePointerDown, true);
    window.addEventListener("resize", handleResize);

    // Dismiss if the surrounding meeting stage hides the whiteboard (e.g. Talk
    // or Screen Share) so the portaled popover never floats over other content.
    const stage = capsuleRef.current?.closest<HTMLElement>("[data-surface-stage]");
    let stageObserver: MutationObserver | null = null;
    if (stage) {
      if (stage.inert || stage.hasAttribute("inert")) {
        setPeekKind(null);
      } else {
        stageObserver = new MutationObserver(() => {
          if (stage.inert || stage.hasAttribute("inert")) setPeekKind(null);
        });
        stageObserver.observe(stage, { attributes: true, attributeFilter: ["inert"] });
      }
    }

    return () => {
      document.removeEventListener("keydown", handleKeyDown, true);
      document.removeEventListener("pointerdown", handlePointerDown, true);
      window.removeEventListener("resize", handleResize);
      stageObserver?.disconnect();
    };
  }, [peekKind, computePopoverPosition]);

  if (!activeMeta) return null;

  const hasAnswer = activeMeta.hasAnswer;
  const hasSolution = activeMeta.hasSolution;
  if (!hasAnswer && !hasSolution && !activeMeta.url) return null;

  const matchingDetail = detail && detail.problemId === activeMeta.problemId ? detail : null;
  const label = formatMathaticPillLabel(activeMeta);
  const fullHeader = matchingDetail
    ? formatMathaticProblemHeader(matchingDetail.paper, matchingDetail.number, matchingDetail.lang)
    : label;

  const activeHtml =
    peekKind === "answer"
      ? matchingDetail?.answerHtml ?? null
      : peekKind === "solution"
        ? matchingDetail?.solutionHtml ?? null
        : null;

  const canPlacePart = Boolean(
    canEdit && !isInserting && !loading && !error && matchingDetail && activeHtml?.trim(),
  );

  const handlePlace = (placement: MathaticPlacementMode) => {
    if (!matchingDetail || !peekKind || loading || error) return;
    onPlace(matchingDetail, { locale: activeMeta.lang, placement, part: peekKind });
    setPeekKind(null);
  };

  const popover =
    peekKind && popoverCoords ? (
      <div
        ref={popoverRef}
        role="dialog"
        aria-label={peekKind === "answer" ? "Private answer preview" : "Private solution preview"}
        {...stylex.props(styles.popover, styles.popoverPos(popoverCoords.left, popoverCoords.top))}
        onPointerDown={(e) => e.stopPropagation()}
      >
        <div {...stylex.props(styles.popoverHeader)}>
          <div {...stylex.props(styles.popoverHeaderLeft)}>
            <span {...stylex.props(styles.popoverTitle)} title={fullHeader}>
              {peekKind === "answer" ? "Answer" : "Solution"}
              {activeMeta.number !== null ? ` · #${activeMeta.number}` : ""}
            </span>
            <span {...stylex.props(styles.privateBadge)}>
              <Lock size={10} />
              <span>Only you see this</span>
            </span>
          </div>
          <button
            type="button"
            aria-label="Close preview"
            onClick={() => setPeekKind(null)}
            {...stylex.props(styles.closeBtn)}
          >
            <X size={14} />
          </button>
        </div>

        <div {...stylex.props(styles.popoverBody)}>
          {loading ? (
            <div {...stylex.props(styles.loadingRow)}>
              <Loader2 size={16} {...stylex.props(progress.spin)} />
              <span>Loading {peekKind}…</span>
            </div>
          ) : error ? (
            <p {...stylex.props(styles.errorText)}>{error}</p>
          ) : activeHtml ? (
            <>
              <div {...stylex.props(styles.contentBox)}>
                <MathaticHtmlPreview html={activeHtml} />
              </div>
              {peekKind === "solution" && detail && detail.solutionFigures.length > 0 && (
                <div {...stylex.props(styles.figureHint)}>
                  <ImageIcon size={12} />
                  <span>
                    Includes {detail.solutionFigures.length}{" "}
                    {detail.solutionFigures.length === 1 ? "diagram" : "diagrams"} when placed on
                    the board
                  </span>
                </div>
              )}
            </>
          ) : (
            <p {...stylex.props(styles.errorText)}>
              No {peekKind} is available for this problem.
            </p>
          )}
        </div>

        <div {...stylex.props(styles.popoverFooter)}>
          {(detail?.url ?? activeMeta.url) && (
            <a
              href={detail?.url ?? activeMeta.url ?? undefined}
              target="_blank"
              rel="noopener noreferrer"
              {...stylex.props(styles.extLink)}
            >
              <span>Mathatic</span>
              <ExternalLink size={11} />
            </a>
          )}
          <div {...stylex.props(styles.footerActions)}>
            {canAddPage && (
              <button
                type="button"
                disabled={!canPlacePart}
                onClick={() => handlePlace("new-page")}
                {...stylex.props(styles.secondaryPlaceBtn)}
              >
                <FilePlus2 size={12} />
                <span>New page</span>
              </button>
            )}
            <button
              type="button"
              disabled={!canPlacePart}
              onClick={() => handlePlace("current")}
              {...stylex.props(styles.primaryPlaceBtn)}
            >
              <Plus size={12} />
              <span>Place on page {currentPage}</span>
            </button>
          </div>
        </div>
      </div>
    ) : null;

  return (
    <>
      <div
        ref={capsuleRef}
        {...stylex.props(styles.capsule, compact && styles.capsuleCompact)}
        onPointerDown={(e) => e.stopPropagation()}
      >
        <BookOpen size={14} {...stylex.props(styles.icon)} />
        {problems.length > 1 ? (
          <select
            aria-label="Active Mathatic problem on this page"
            value={activeMeta.problemId}
            onChange={(e) => setSelectedProblemId(e.target.value)}
            {...stylex.props(styles.problemSelect)}
          >
            {problems.map((item) => (
              <option key={item.problemId} value={item.problemId}>
                {formatMathaticPillLabel(item)}
              </option>
            ))}
          </select>
        ) : (
          <span {...stylex.props(styles.label)} title={fullHeader}>
            {label}
          </span>
        )}

        {(hasAnswer || hasSolution) && <span {...stylex.props(styles.divider)} />}

        {hasAnswer && (
          <button
            type="button"
            aria-expanded={peekKind === "answer"}
            onClick={() => setPeekKind((prev) => (prev === "answer" ? null : "answer"))}
            {...stylex.props(styles.pillBtn, peekKind === "answer" && styles.pillBtnActive)}
          >
            Answer
          </button>
        )}

        {hasSolution && (
          <button
            type="button"
            aria-expanded={peekKind === "solution"}
            onClick={() => setPeekKind((prev) => (prev === "solution" ? null : "solution"))}
            {...stylex.props(styles.pillBtn, peekKind === "solution" && styles.pillBtnActive)}
          >
            Solution
          </button>
        )}
      </div>

      {popover && (typeof document !== "undefined" ? createPortal(popover, document.body) : popover)}
    </>
  );
}
