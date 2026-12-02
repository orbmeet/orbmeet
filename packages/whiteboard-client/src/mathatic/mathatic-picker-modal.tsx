import { useCallback, useEffect, useRef, useState } from "react";
import {
  BookOpen,
  Check,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  Eye,
  EyeOff,
  FilePlus2,
  Image as ImageIcon,
  Loader2,
  Search,
  Shuffle,
  X,
} from "lucide-react";
import {
  MATHATIC_CATEGORIES,
  MATHATIC_CATEGORY_LABELS,
  MATHATIC_ROUND_LABELS,
  MATHATIC_ROUNDS,
  MATHATIC_TOPIC_LABELS,
  MATHATIC_TOPICS,
  formatMathaticProblemHeader,
  type MathaticCategory,
  type MathaticLocale,
  type MathaticMetaResponse,
  type MathaticPaper,
  type MathaticProblemDetail,
  type MathaticProblemSummary,
  type MathaticRound,
  type MathaticSitting,
  type MathaticTopic,
} from "@orbmeet/whiteboard-core/mathatic-contract";
import { accent, border, danger, ink, neutral, surface, warning } from "@orbmeet/ui/tokens/colors.stylex";
import { env } from "@orbmeet/ui/tokens/media.stylex";
import { duration, easing } from "@orbmeet/ui/tokens/motion.stylex";
import { radii } from "@orbmeet/ui/tokens/radii.stylex";
import { space } from "@orbmeet/ui/tokens/space.stylex";
import { leading, text, weight } from "@orbmeet/ui/tokens/typography.stylex";
import { progress } from "@orbmeet/ui/styles/animations";
import * as stylex from "@stylexjs/stylex";
import { boardAction } from "../styles/board";
import { WhiteboardModal } from "../chrome/whiteboard-modal";
import { isAbortError } from "../editor/abort-signals";
import { MathaticHtmlPreview } from "./mathatic-html-preview";
import type { MathaticProblemSource } from "./mathatic-source";
import type { MathaticInsertPart, MathaticPlacementMode } from "./place-mathatic-problem";

type PickerMode = "search" | "browse";

const NARROW = "@media (max-width: 760px)" as const;

const styles = stylex.create({
  modal: {
    pointerEvents: "auto",
    width: "min(58rem, calc(100vw - 2rem))",
    maxWidth: "58rem",
    height: "min(44rem, 86vh)",
    display: "flex",
    flexDirection: "column",
    padding: 0,
    overflow: "hidden",
  },
  header: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.s3,
    paddingInline: space.s5,
    paddingBlock: space.s3,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: border.base,
    flexShrink: 0,
    flexWrap: "wrap",
  },
  headerLeft: {
    display: "flex",
    alignItems: "center",
    gap: space.s3,
    minWidth: 0,
  },
  titleGroup: {
    display: "flex",
    alignItems: "center",
    gap: space.s2,
    fontSize: text.base,
    lineHeight: leading.base,
    fontWeight: weight.semibold,
    color: ink.strong,
  },
  titleIcon: {
    color: accent.a600,
    flexShrink: 0,
  },
  segmented: {
    display: "inline-flex",
    alignItems: "center",
    borderRadius: radii.control,
    backgroundColor: neutral.n100,
    padding: 2,
    gap: 2,
  },
  segmentBtn: {
    borderWidth: 0,
    borderRadius: radii.field,
    paddingInline: space.s2_5,
    paddingBlock: space.s1,
    fontFamily: "inherit",
    fontSize: text.xs,
    lineHeight: leading.xs,
    fontWeight: weight.medium,
    cursor: "pointer",
    color: neutral.n600,
    backgroundColor: "transparent",
    transitionProperty: "background-color, color",
    transitionDuration: { default: duration.instant, [env.reducedMotion]: "0s" },
    transitionTimingFunction: easing.stiff,
  },
  segmentActive: {
    backgroundColor: surface.raised,
    color: ink.strong,
  },
  headerRight: {
    display: "flex",
    alignItems: "center",
    gap: space.s2,
  },
  randomBtn: {
    display: "inline-flex",
    alignItems: "center",
    gap: space.s1_5,
    borderRadius: radii.control,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: neutral.n200,
    backgroundColor: { default: surface.raised, [env.hoverable]: { default: surface.raised, ":hover": neutral.n50 } },
    paddingInline: space.s2_5,
    paddingBlock: space.s1_5,
    fontFamily: "inherit",
    fontSize: text.xs,
    lineHeight: leading.xs,
    fontWeight: weight.medium,
    color: neutral.n700,
    cursor: { default: "pointer", ":disabled": "not-allowed" },
    opacity: { default: 1, ":disabled": 0.5 },
  },
  closeBtn: {
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    width: 30,
    height: 30,
    borderWidth: 0,
    borderRadius: radii.control,
    backgroundColor: { default: "transparent", [env.hoverable]: { default: "transparent", ":hover": neutral.n100 } },
    color: neutral.n500,
    cursor: "pointer",
  },
  body: {
    display: "grid",
    gridTemplateColumns: { default: "minmax(0, 1fr) minmax(0, 1.15fr)", [NARROW]: "1fr" },
    minHeight: 0,
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: "0%",
    overflow: "hidden",
  },
  leftPane: {
    display: "flex",
    flexDirection: "column",
    minHeight: 0,
    borderRightWidth: { default: 1, [NARROW]: 0 },
    borderRightStyle: "solid",
    borderRightColor: border.base,
    borderBottomWidth: { default: 0, [NARROW]: 1 },
    borderBottomStyle: "solid",
    borderBottomColor: border.base,
    overflow: "hidden",
  },
  controlsArea: {
    display: "flex",
    flexDirection: "column",
    gap: space.s2,
    paddingInline: space.s4,
    paddingBlock: space.s3,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: neutral.n100,
    flexShrink: 0,
  },
  searchBox: {
    display: "flex",
    alignItems: "center",
    gap: space.s2,
    borderRadius: radii.control,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: neutral.n200,
    backgroundColor: surface.raised,
    paddingInline: space.s2_5,
    height: 36,
    color: neutral.n400,
  },
  searchInput: {
    width: "100%",
    minWidth: 0,
    borderWidth: 0,
    backgroundColor: "transparent",
    fontFamily: "inherit",
    fontSize: text.sm,
    lineHeight: leading.sm,
    color: ink.strong,
    outlineStyle: "none",
    "::placeholder": { color: neutral.n400 },
  },
  filterGrid: {
    display: "grid",
    gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
    gap: space.s1_5,
  },
  select: {
    width: "100%",
    minWidth: 0,
    height: 32,
    borderRadius: radii.field,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: neutral.n200,
    backgroundColor: surface.raised,
    paddingInline: space.s2,
    fontFamily: "inherit",
    fontSize: text.xs,
    color: neutral.n800,
    cursor: "pointer",
  },
  categoryChips: {
    display: "flex",
    flexWrap: "wrap",
    gap: space.s1,
  },
  chip: {
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: neutral.n200,
    borderRadius: radii.pill,
    paddingInline: space.s2_5,
    paddingBlock: space.s1,
    fontFamily: "inherit",
    fontSize: text.xs,
    lineHeight: leading.xs,
    fontWeight: weight.medium,
    backgroundColor: { default: surface.raised, [env.hoverable]: { default: surface.raised, ":hover": neutral.n50 } },
    color: neutral.n700,
    cursor: "pointer",
  },
  chipActive: {
    borderColor: accent.a500,
    backgroundColor: accent.a50,
    color: accent.a700,
  },
  listScroll: {
    minHeight: 0,
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: "0%",
    overflowY: "auto",
    padding: space.s2,
    display: "flex",
    flexDirection: "column",
    gap: space.s1_5,
  },
  resultCard: {
    display: "flex",
    flexDirection: "column",
    gap: space.s1,
    width: "100%",
    textAlign: "left",
    borderRadius: radii.control,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: neutral.n150,
    backgroundColor: { default: surface.raised, [env.hoverable]: { default: surface.raised, ":hover": neutral.n50 } },
    paddingInline: space.s3,
    paddingBlock: space.s2_5,
    fontFamily: "inherit",
    cursor: "pointer",
    transitionProperty: "border-color, background-color",
    transitionDuration: { default: duration.instant, [env.reducedMotion]: "0s" },
  },
  resultCardSelected: {
    borderColor: accent.a500,
    backgroundColor: accent.a50,
  },
  resultMeta: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.s2,
    fontSize: text.xs,
    lineHeight: leading.xs,
    fontWeight: weight.semibold,
    color: accent.a700,
  },
  resultTitle: {
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  badgeRow: {
    display: "flex",
    alignItems: "center",
    gap: space.s1,
    flexWrap: "wrap",
  },
  badge: {
    display: "inline-flex",
    alignItems: "center",
    gap: 3,
    borderRadius: radii.pill,
    backgroundColor: neutral.n100,
    paddingInline: space.s2,
    paddingBlock: 2,
    fontSize: "11px",
    lineHeight: leading.xs,
    color: neutral.n600,
  },
  badgeWarning: {
    backgroundColor: warning.w50,
    color: warning.w700,
  },
  pagination: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    paddingInline: space.s3,
    paddingBlock: space.s2,
    borderTopWidth: 1,
    borderTopStyle: "solid",
    borderTopColor: neutral.n100,
    fontSize: text.xs,
    color: neutral.n600,
    flexShrink: 0,
  },
  pageButtons: {
    display: "flex",
    alignItems: "center",
    gap: space.s1,
  },
  pageBtn: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    width: 28,
    height: 28,
    borderRadius: radii.field,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: neutral.n200,
    backgroundColor: surface.raised,
    color: neutral.n700,
    cursor: { default: "pointer", ":disabled": "not-allowed" },
    opacity: { default: 1, ":disabled": 0.4 },
  },
  rightPane: {
    display: "flex",
    flexDirection: "column",
    minHeight: 0,
    overflow: "hidden",
    backgroundColor: neutral.n50,
  },
  previewScroll: {
    minHeight: 0,
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: "0%",
    overflowY: "auto",
    padding: space.s5,
    display: "flex",
    flexDirection: "column",
    gap: space.s4,
  },
  previewHeader: {
    display: "flex",
    flexDirection: "column",
    gap: space.s1_5,
  },
  previewHeaderTop: {
    display: "flex",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: space.s2,
  },
  previewTitle: {
    margin: 0,
    fontSize: text.base,
    lineHeight: leading.base,
    fontWeight: weight.semibold,
    color: ink.strong,
  },
  extLink: {
    display: "inline-flex",
    alignItems: "center",
    gap: 4,
    fontSize: text.xs,
    color: accent.a600,
    textDecoration: "none",
    flexShrink: 0,
  },
  statementCard: {
    borderRadius: radii.card,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: neutral.n200,
    backgroundColor: surface.raised,
    padding: space.s4,
    display: "flex",
    flexDirection: "column",
    gap: space.s3,
  },
  noteBox: {
    borderRadius: radii.control,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: warning.w300,
    backgroundColor: warning.w50,
    paddingInline: space.s3,
    paddingBlock: space.s2,
    fontSize: text.xs,
    color: warning.w950,
  },
  peekSection: {
    display: "flex",
    flexDirection: "column",
    gap: space.s2,
  },
  peekBar: {
    display: "flex",
    alignItems: "center",
    gap: space.s2,
    flexWrap: "wrap",
  },
  peekToggle: {
    display: "inline-flex",
    alignItems: "center",
    gap: space.s1_5,
    borderRadius: radii.control,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: neutral.n200,
    backgroundColor: { default: surface.raised, [env.hoverable]: { default: surface.raised, ":hover": neutral.n100 } },
    paddingInline: space.s2_5,
    paddingBlock: space.s1_5,
    fontFamily: "inherit",
    fontSize: text.xs,
    lineHeight: leading.xs,
    fontWeight: weight.medium,
    color: neutral.n700,
    cursor: { default: "pointer", ":disabled": "not-allowed" },
    opacity: { default: 1, ":disabled": 0.5 },
  },
  peekCard: {
    borderRadius: radii.control,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: neutral.n200,
    backgroundColor: surface.raised,
    padding: space.s3_5,
    display: "flex",
    flexDirection: "column",
    gap: space.s2,
  },
  peekCardHeader: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.s2,
  },
  peekLabel: {
    fontSize: text.xs,
    fontWeight: weight.semibold,
    color: neutral.n600,
    textTransform: "uppercase",
    letterSpacing: "0.04em",
  },
  miniInsertBtn: {
    display: "inline-flex",
    alignItems: "center",
    gap: 4,
    borderRadius: radii.pill,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: accent.a300,
    backgroundColor: { default: accent.a50, [env.hoverable]: { default: accent.a50, ":hover": accent.a100 } },
    paddingInline: space.s2_5,
    paddingBlock: 3,
    fontFamily: "inherit",
    fontSize: "11px",
    fontWeight: weight.medium,
    color: accent.a700,
    cursor: { default: "pointer", ":disabled": "not-allowed" },
    opacity: { default: 1, ":disabled": 0.5 },
  },
  footer: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.s2,
    paddingInline: space.s5,
    paddingBlock: space.s3,
    borderTopWidth: 1,
    borderTopStyle: "solid",
    borderTopColor: border.base,
    backgroundColor: surface.raised,
    flexShrink: 0,
    flexWrap: "wrap",
  },
  footerRight: {
    display: "flex",
    alignItems: "center",
    gap: space.s2,
    marginLeft: "auto",
  },
  actionInline: {
    display: "inline-flex",
    alignItems: "center",
    gap: space.s1_5,
  },
  centerState: {
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    justifyContent: "center",
    gap: space.s2,
    padding: space.s6,
    textAlign: "center",
    fontSize: text.sm,
    color: neutral.n500,
    flexGrow: 1,
  },
  errorText: {
    color: danger.d600,
    fontSize: text.xs,
    margin: 0,
  },
});

export interface MathaticPickerModalProps {
  source: MathaticProblemSource;
  currentPage: number;
  canAddPage: boolean;
  reconnecting: boolean;
  isInserting: boolean;
  onDismiss: () => void;
  onInsert: (
    problem: MathaticProblemDetail,
    options: { locale: MathaticLocale; placement: MathaticPlacementMode; part: MathaticInsertPart },
  ) => void;
}

export function MathaticPickerModal({
  source,
  currentPage,
  canAddPage,
  reconnecting,
  isInserting,
  onDismiss,
  onInsert,
}: MathaticPickerModalProps) {
  const [mode, setMode] = useState<PickerMode>("search");
  const [locale, setLocale] = useState<MathaticLocale>("en");
  const [meta, setMeta] = useState<MathaticMetaResponse | null>(null);
  const [metaError, setMetaError] = useState<string | null>(null);

  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [category, setCategory] = useState<MathaticCategory | "">("");
  const [topic, setTopic] = useState<MathaticTopic | "">("");
  const [round, setRound] = useState<MathaticRound | "">("");
  const [year, setYear] = useState<number | "">("");
  const [page, setPage] = useState(1);
  const [searchResults, setSearchResults] = useState<MathaticProblemSummary[]>([]);
  const [searchTotal, setSearchTotal] = useState(0);
  const [searchTotalPages, setSearchTotalPages] = useState(1);
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);

  const [browseYear, setBrowseYear] = useState<number | null>(null);
  const [sittings, setSittings] = useState<MathaticSitting[]>([]);
  const [sittingsLoading, setSittingsLoading] = useState(false);
  const [selectedSittingKey, setSelectedSittingKey] = useState<string>("");
  const [selectedPaperId, setSelectedPaperId] = useState<string>("");
  const [paperProblems, setPaperProblems] = useState<MathaticProblemSummary[]>([]);
  const [paperLoading, setPaperLoading] = useState(false);
  const [paperError, setPaperError] = useState<string | null>(null);

  const [selectedKey, setSelectedKey] = useState<{
    problemId: string;
    paperId?: string;
    number?: number;
  } | null>(null);
  const [detail, setDetail] = useState<MathaticProblemDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [showAnswer, setShowAnswer] = useState(false);
  const [showSolution, setShowSolution] = useState(false);
  const [randomLoading, setRandomLoading] = useState(false);

  const randomAbortRef = useRef<AbortController | null>(null);
  const preloadedDetailKeyRef = useRef<string | null>(null);
  useEffect(() => () => randomAbortRef.current?.abort(), []);

  useEffect(() => {
    const controller = new AbortController();
    setMetaError(null);
    void source
      .getMeta(controller.signal)
      .then((data) => {
        setMeta(data);
        setBrowseYear((prev) => prev ?? data.years[0] ?? null);
      })
      .catch((error: unknown) => {
        if (isAbortError(error)) return;
        setMetaError(error instanceof Error ? error.message : "Could not reach Mathatic");
      });
    return () => controller.abort();
  }, [source]);

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedQuery(query.trim());
    }, 250);
    return () => clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    setPage(1);
  }, [debouncedQuery, category, topic, round, year, locale]);

  useEffect(() => {
    if (mode !== "search") return;
    const controller = new AbortController();
    setSearchLoading(true);
    setSearchError(null);
    void source
      .search(
        {
          q: debouncedQuery || undefined,
          level: category || "all",
          topics: topic ? [topic] : [],
          round: round || null,
          year: year === "" ? null : year,
          lang: locale,
          page,
          limit: 15,
        },
        controller.signal,
      )
      .then((data) => {
        setSearchResults(data.results);
        setSearchTotal(data.total);
        setSearchTotalPages(data.totalPages);
        setSelectedKey((prev) => {
          if (prev) return prev;
          const first = data.results[0];
          return first
            ? { problemId: first.problemId, paperId: first.paper.id, number: first.number }
            : null;
        });
      })
      .catch((error: unknown) => {
        if (isAbortError(error)) return;
        setSearchError(error instanceof Error ? error.message : "Search failed");
      })
      .finally(() => {
        if (!controller.signal.aborted) setSearchLoading(false);
      });
    return () => controller.abort();
  }, [mode, source, debouncedQuery, category, topic, round, year, locale, page]);

  useEffect(() => {
    if (mode !== "browse" || !browseYear) return;
    const controller = new AbortController();
    setSittingsLoading(true);
    setPaperError(null);
    void source
      .getSittings(browseYear, controller.signal)
      .then((data) => {
        setSittings(data.sittings);
        const firstSitting = data.sittings[0];
        setSelectedSittingKey(firstSitting?.key ?? "");
        const firstPaper = firstSitting?.papers[0];
        setSelectedPaperId(firstPaper?.id ?? "");
      })
      .catch((error: unknown) => {
        if (isAbortError(error)) return;
        setPaperError(error instanceof Error ? error.message : "Could not load papers");
      })
      .finally(() => {
        if (!controller.signal.aborted) setSittingsLoading(false);
      });
    return () => controller.abort();
  }, [mode, source, browseYear]);

  const activeSitting = sittings.find((s) => s.key === selectedSittingKey) ?? sittings[0] ?? null;
  const sittingPapers: MathaticPaper[] = activeSitting?.papers ?? [];

  useEffect(() => {
    if (mode !== "browse" || !selectedPaperId) return;
    const controller = new AbortController();
    setPaperLoading(true);
    setPaperError(null);
    void source
      .getPaper(selectedPaperId, locale, controller.signal)
      .then((data) => {
        setPaperProblems(data.problems);
        const first = data.problems[0];
        if (first) {
          setSelectedKey({
            problemId: first.problemId,
            paperId: first.paper.id,
            number: first.number,
          });
          setShowAnswer(false);
          setShowSolution(false);
        }
      })
      .catch((error: unknown) => {
        if (isAbortError(error)) return;
        setPaperError(error instanceof Error ? error.message : "Could not load paper");
      })
      .finally(() => {
        if (!controller.signal.aborted) setPaperLoading(false);
      });
    return () => controller.abort();
  }, [mode, source, selectedPaperId, locale]);

  useEffect(() => {
    if (!selectedKey) {
      setDetail(null);
      return;
    }
    const fetchKey = `${selectedKey.problemId}|${selectedKey.paperId ?? ""}|${selectedKey.number ?? ""}|${locale}|${showAnswer ? 1 : 0}|${showSolution ? 1 : 0}`;
    if (preloadedDetailKeyRef.current === fetchKey) {
      preloadedDetailKeyRef.current = null;
      return;
    }
    const controller = new AbortController();
    setDetailLoading(true);
    setDetailError(null);
    void source
      .getProblem(
        {
          id: selectedKey.problemId,
          paper: selectedKey.paperId,
          number: selectedKey.number,
          lang: locale,
          includeAnswer: showAnswer,
          includeSolution: showSolution,
        },
        controller.signal,
      )
      .then((data) => {
        setDetail(data);
      })
      .catch((error: unknown) => {
        if (isAbortError(error)) return;
        setDetailError(error instanceof Error ? error.message : "Could not load problem");
      })
      .finally(() => {
        if (!controller.signal.aborted) setDetailLoading(false);
      });
    return () => controller.abort();
  }, [source, selectedKey, locale, showAnswer, showSolution]);

  const selectSummary = useCallback((item: MathaticProblemSummary) => {
    setSelectedKey({
      problemId: item.problemId,
      paperId: item.paper.id,
      number: item.number,
    });
    setShowAnswer(false);
    setShowSolution(false);
  }, []);

  const handlePickRandom = useCallback(() => {
    randomAbortRef.current?.abort();
    const controller = new AbortController();
    randomAbortRef.current = controller;
    setRandomLoading(true);
    setDetailError(null);
    setShowAnswer(false);
    setShowSolution(false);
    void source
      .getRandom(
        {
          q: mode === "search" ? debouncedQuery || undefined : undefined,
          level: category || "all",
          topics: topic ? [topic] : [],
          round: round || null,
          year: mode === "browse" ? browseYear : year === "" ? null : year,
          lang: locale,
        },
        controller.signal,
      )
      .then((picked) => {
        const nextKey = {
          problemId: picked.problemId,
          paperId: picked.paper?.id,
          number: picked.number ?? undefined,
        };
        preloadedDetailKeyRef.current = `${nextKey.problemId}|${nextKey.paperId ?? ""}|${nextKey.number ?? ""}|${locale}|0|0`;
        setDetail(picked);
        setSelectedKey(nextKey);
      })
      .catch((error: unknown) => {
        if (isAbortError(error)) return;
        setDetailError(
          error instanceof Error ? error.message : "No matching problem found",
        );
      })
      .finally(() => {
        if (!controller.signal.aborted) setRandomLoading(false);
      });
  }, [source, mode, debouncedQuery, category, topic, round, year, browseYear, locale]);

  const activeList = mode === "search" ? searchResults : paperProblems;
  const listLoading = mode === "search" ? searchLoading : sittingsLoading || paperLoading;
  const listError = metaError ?? (mode === "search" ? searchError : paperError);
  const canPlace = !!detail && !detailLoading && !isInserting && !reconnecting;

  return (
    <WhiteboardModal
      title="Mathatic"
      hideTitle
      onDismiss={onDismiss}
      sx={styles.modal}
    >
      <div {...stylex.props(styles.header)}>
        <div {...stylex.props(styles.headerLeft)}>
          <span {...stylex.props(styles.titleGroup)}>
            <BookOpen size={16} {...stylex.props(styles.titleIcon)} />
            <span>Mathatic</span>
          </span>
          <div {...stylex.props(styles.segmented)} role="tablist" aria-label="Browse mode">
            <button
              type="button"
              role="tab"
              aria-selected={mode === "search"}
              onClick={() => setMode("search")}
              {...stylex.props(styles.segmentBtn, mode === "search" && styles.segmentActive)}
            >
              Search
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === "browse"}
              onClick={() => setMode("browse")}
              {...stylex.props(styles.segmentBtn, mode === "browse" && styles.segmentActive)}
            >
              Browse papers
            </button>
          </div>
        </div>

        <div {...stylex.props(styles.headerRight)}>
          <div {...stylex.props(styles.segmented)} role="group" aria-label="Problem language">
            <button
              type="button"
              aria-pressed={locale === "en"}
              onClick={() => setLocale("en")}
              {...stylex.props(styles.segmentBtn, locale === "en" && styles.segmentActive)}
            >
              EN
            </button>
            <button
              type="button"
              aria-pressed={locale === "bn"}
              onClick={() => setLocale("bn")}
              {...stylex.props(styles.segmentBtn, locale === "bn" && styles.segmentActive)}
            >
              বাং
            </button>
          </div>

          <button
            type="button"
            onClick={handlePickRandom}
            disabled={randomLoading}
            {...stylex.props(styles.randomBtn)}
            title="Pick a random matching problem"
          >
            {randomLoading ? (
              <Loader2 size={14} {...stylex.props(progress.spin)} />
            ) : (
              <Shuffle size={14} />
            )}
            <span>Random</span>
          </button>

          <button
            type="button"
            onClick={onDismiss}
            aria-label="Close Mathatic picker"
            {...stylex.props(styles.closeBtn)}
          >
            <X size={16} />
          </button>
        </div>
      </div>

      <div {...stylex.props(styles.body)}>
        <div {...stylex.props(styles.leftPane)}>
          <div {...stylex.props(styles.controlsArea)}>
            {mode === "search" ? (
              <>
                <div {...stylex.props(styles.searchBox)}>
                  <Search size={15} />
                  <input
                    type="text"
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    placeholder={
                      locale === "bn"
                        ? "প্রশ্ন খুঁজুন (যেমন: ২০২৪ জুনিয়র জ্যামিতি)…"
                        : 'Search Mathatic problems (e.g. "2024 junior geometry")…'
                    }
                    aria-label="Search Mathatic problems"
                    {...stylex.props(styles.searchInput)}
                  />
                </div>
                <div {...stylex.props(styles.filterGrid)}>
                  <select
                    aria-label="Category"
                    value={category}
                    onChange={(event) => setCategory(event.target.value as MathaticCategory | "")}
                    {...stylex.props(styles.select)}
                  >
                    <option value="">All categories</option>
                    {MATHATIC_CATEGORIES.map((c) => (
                      <option key={c} value={c}>
                        {MATHATIC_CATEGORY_LABELS[locale][c]}
                      </option>
                    ))}
                  </select>
                  <select
                    aria-label="Topic"
                    value={topic}
                    onChange={(event) => setTopic(event.target.value as MathaticTopic | "")}
                    {...stylex.props(styles.select)}
                  >
                    <option value="">All topics</option>
                    {MATHATIC_TOPICS.map((t) => (
                      <option key={t} value={t}>
                        {MATHATIC_TOPIC_LABELS[locale][t]}
                      </option>
                    ))}
                  </select>
                  <select
                    aria-label="Round"
                    value={round}
                    onChange={(event) => setRound(event.target.value as MathaticRound | "")}
                    {...stylex.props(styles.select)}
                  >
                    <option value="">All rounds</option>
                    {MATHATIC_ROUNDS.map((r) => (
                      <option key={r} value={r}>
                        {MATHATIC_ROUND_LABELS[locale][r]}
                      </option>
                    ))}
                  </select>
                  <select
                    aria-label="Year"
                    value={year}
                    onChange={(event) =>
                      setYear(event.target.value ? Number(event.target.value) : "")
                    }
                    {...stylex.props(styles.select)}
                  >
                    <option value="">All years</option>
                    {(meta?.years ?? []).map((y) => (
                      <option key={y} value={y}>
                        {y}
                      </option>
                    ))}
                  </select>
                </div>
              </>
            ) : (
              <>
                <div {...stylex.props(styles.filterGrid)}>
                  <select
                    aria-label="Paper year"
                    value={browseYear ?? ""}
                    onChange={(event) =>
                      setBrowseYear(event.target.value ? Number(event.target.value) : null)
                    }
                    {...stylex.props(styles.select)}
                  >
                    {(meta?.years ?? []).map((y) => (
                      <option key={y} value={y}>
                        {y}
                      </option>
                    ))}
                  </select>
                  <select
                    aria-label="Sitting"
                    value={activeSitting?.key ?? ""}
                    onChange={(event) => {
                      const nextKey = event.target.value;
                      setSelectedSittingKey(nextKey);
                      const nextSitting = sittings.find((s) => s.key === nextKey);
                      setSelectedPaperId(nextSitting?.papers[0]?.id ?? "");
                    }}
                    {...stylex.props(styles.select)}
                  >
                    {sittings.map((s) => (
                      <option key={s.key} value={s.key}>
                        {s.label[locale] || s.label.en}
                      </option>
                    ))}
                  </select>
                </div>
                {sittingPapers.length > 0 && (
                  <div {...stylex.props(styles.categoryChips)}>
                    {sittingPapers.map((p) => (
                      <button
                        key={p.id}
                        type="button"
                        onClick={() => setSelectedPaperId(p.id)}
                        {...stylex.props(
                          styles.chip,
                          p.id === selectedPaperId && styles.chipActive,
                        )}
                      >
                        {MATHATIC_CATEGORY_LABELS[locale][p.category]}
                      </button>
                    ))}
                  </div>
                )}
              </>
            )}
          </div>

          <div {...stylex.props(styles.listScroll)}>
            {listLoading ? (
              <div {...stylex.props(styles.centerState)}>
                <Loader2 size={18} {...stylex.props(progress.spin)} />
                <span>Loading problems…</span>
              </div>
            ) : listError ? (
              <div {...stylex.props(styles.centerState)}>
                <p {...stylex.props(styles.errorText)}>{listError}</p>
              </div>
            ) : activeList.length === 0 ? (
              <div {...stylex.props(styles.centerState)}>
                <span>No problems matched these filters.</span>
              </div>
            ) : (
              activeList.map((item) => {
                const isSelected =
                  selectedKey?.problemId === item.problemId &&
                  (!selectedKey.paperId || selectedKey.paperId === item.paper.id);
                const label = formatMathaticProblemHeader(item.paper, item.number, item.lang);
                return (
                  <button
                    key={`${item.paper.id}:${item.number}:${item.problemId}`}
                    type="button"
                    onClick={() => selectSummary(item)}
                    {...stylex.props(
                      styles.resultCard,
                      isSelected && styles.resultCardSelected,
                    )}
                  >
                    <div {...stylex.props(styles.resultMeta)}>
                      <span {...stylex.props(styles.resultTitle)}>{label}</span>
                      {isSelected && <Check size={14} />}
                    </div>
                    <MathaticHtmlPreview html={item.statementHtml} compact />
                    <div {...stylex.props(styles.badgeRow)}>
                      {item.topics.slice(0, 2).map((t) => (
                        <span key={t} {...stylex.props(styles.badge)}>
                          {MATHATIC_TOPIC_LABELS[locale][t as MathaticTopic] ?? t}
                        </span>
                      ))}
                      {item.hasAnswer && <span {...stylex.props(styles.badge)}>Answer</span>}
                      {item.hasSolution && <span {...stylex.props(styles.badge)}>Solution</span>}
                      {item.figureMissing && (
                        <span {...stylex.props(styles.badge, styles.badgeWarning)}>
                          Diagram pending
                        </span>
                      )}
                    </div>
                  </button>
                );
              })
            )}
          </div>

          {mode === "search" && searchTotal > 0 && (
            <div {...stylex.props(styles.pagination)}>
              <span>
                {searchTotal} problem{searchTotal === 1 ? "" : "s"} · Page {page}/{searchTotalPages}
              </span>
              <div {...stylex.props(styles.pageButtons)}>
                <button
                  type="button"
                  aria-label="Previous page"
                  disabled={page <= 1 || searchLoading}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                  {...stylex.props(styles.pageBtn)}
                >
                  <ChevronLeft size={14} />
                </button>
                <button
                  type="button"
                  aria-label="Next page"
                  disabled={page >= searchTotalPages || searchLoading}
                  onClick={() => setPage((p) => Math.min(searchTotalPages, p + 1))}
                  {...stylex.props(styles.pageBtn)}
                >
                  <ChevronRight size={14} />
                </button>
              </div>
            </div>
          )}
        </div>

        <div {...stylex.props(styles.rightPane)}>
          {detailLoading && !detail ? (
            <div {...stylex.props(styles.centerState)}>
              <Loader2 size={18} {...stylex.props(progress.spin)} />
              <span>Loading problem…</span>
            </div>
          ) : detailError ? (
            <div {...stylex.props(styles.centerState)}>
              <p {...stylex.props(styles.errorText)}>{detailError}</p>
            </div>
          ) : !detail ? (
            <div {...stylex.props(styles.centerState)}>
              <span>Select a problem on the left, or press Random.</span>
            </div>
          ) : (
            <div {...stylex.props(styles.previewScroll)}>
              <div {...stylex.props(styles.previewHeader)}>
                <div {...stylex.props(styles.previewHeaderTop)}>
                  <h4 {...stylex.props(styles.previewTitle)}>
                    {formatMathaticProblemHeader(detail.paper, detail.number, detail.lang)}
                  </h4>
                  {detail.url && (
                    <a
                      href={detail.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      {...stylex.props(styles.extLink)}
                    >
                      <span>Mathatic</span>
                      <ExternalLink size={12} />
                    </a>
                  )}
                </div>

                <div {...stylex.props(styles.badgeRow)}>
                  {detail.topics.map((t) => (
                    <span key={t} {...stylex.props(styles.badge)}>
                      {MATHATIC_TOPIC_LABELS[locale][t as MathaticTopic] ?? t}
                    </span>
                  ))}
                  {detail.fallback && (
                    <span {...stylex.props(styles.badge, styles.badgeWarning)}>
                      Shown in {detail.lang === "bn" ? "Bangla" : "English"} (translation unavailable)
                    </span>
                  )}
                  {detail.figures.length > 0 && (
                    <span {...stylex.props(styles.badge)}>
                      <ImageIcon size={11} />
                      <span>
                        {detail.figures.length} diagram{detail.figures.length === 1 ? "" : "s"}
                      </span>
                    </span>
                  )}
                  {detail.figureMissing && (
                    <span {...stylex.props(styles.badge, styles.badgeWarning)}>
                      Original diagram not digitized yet
                    </span>
                  )}
                </div>
              </div>

              <div {...stylex.props(styles.statementCard)}>
                <MathaticHtmlPreview html={detail.statementHtml} />
                {detail.noteHtml && (
                  <div {...stylex.props(styles.noteBox)}>
                    <MathaticHtmlPreview html={detail.noteHtml} />
                  </div>
                )}
              </div>

              {(detail.hasAnswer || detail.hasSolution) && (
                <div {...stylex.props(styles.peekSection)}>
                  <div {...stylex.props(styles.peekBar)}>
                    {detail.hasAnswer && (
                      <button
                        type="button"
                        onClick={() => setShowAnswer((v) => !v)}
                        {...stylex.props(styles.peekToggle)}
                      >
                        {showAnswer ? <EyeOff size={13} /> : <Eye size={13} />}
                        <span>{showAnswer ? "Hide answer" : "Peek answer"}</span>
                      </button>
                    )}
                    {detail.hasSolution && (
                      <button
                        type="button"
                        onClick={() => setShowSolution((v) => !v)}
                        {...stylex.props(styles.peekToggle)}
                      >
                        {showSolution ? <EyeOff size={13} /> : <Eye size={13} />}
                        <span>{showSolution ? "Hide solution" : "Peek solution"}</span>
                      </button>
                    )}
                    {detailLoading && <Loader2 size={13} {...stylex.props(progress.spin)} />}
                  </div>

                  {showAnswer && detail.answerHtml && (
                    <div {...stylex.props(styles.peekCard)}>
                      <div {...stylex.props(styles.peekCardHeader)}>
                        <span {...stylex.props(styles.peekLabel)}>Answer</span>
                        <button
                          type="button"
                          disabled={!canPlace}
                          onClick={() =>
                            onInsert(detail, {
                              locale,
                              placement: "current",
                              part: "answer",
                            })
                          }
                          {...stylex.props(styles.miniInsertBtn)}
                        >
                          Insert answer on page {currentPage}
                        </button>
                      </div>
                      <MathaticHtmlPreview html={detail.answerHtml} />
                    </div>
                  )}

                  {showSolution && detail.solutionHtml && (
                    <div {...stylex.props(styles.peekCard)}>
                      <div {...stylex.props(styles.peekCardHeader)}>
                        <span {...stylex.props(styles.peekLabel)}>Solution</span>
                        <button
                          type="button"
                          disabled={!canPlace}
                          onClick={() =>
                            onInsert(detail, {
                              locale,
                              placement: "current",
                              part: "solution",
                            })
                          }
                          {...stylex.props(styles.miniInsertBtn)}
                        >
                          Insert solution on page {currentPage}
                        </button>
                      </div>
                      <MathaticHtmlPreview html={detail.solutionHtml} />
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      <div {...stylex.props(styles.footer)}>
        <button
          type="button"
          onClick={onDismiss}
          {...stylex.props(boardAction.base, boardAction.ghost)}
        >
          Cancel
        </button>

        <div {...stylex.props(styles.footerRight)}>
          {canAddPage && (
            <button
              type="button"
              disabled={!canPlace}
              onClick={() => {
                if (!detail) return;
                onInsert(detail, { locale, placement: "new-page", part: "statement" });
              }}
              {...stylex.props(boardAction.base, boardAction.outline, styles.actionInline)}
            >
              <FilePlus2 size={14} />
              <span>Add on new page</span>
            </button>
          )}
          <button
            type="button"
            disabled={!canPlace}
            onClick={() => {
              if (!detail) return;
              onInsert(detail, { locale, placement: "current", part: "statement" });
            }}
            {...stylex.props(boardAction.base, boardAction.confirm, styles.actionInline)}
          >
            {isInserting && <Loader2 size={14} {...stylex.props(progress.spin)} />}
            <span>
              {reconnecting
                ? "Reconnecting…"
                : isInserting
                  ? "Placing…"
                  : `Place on page ${currentPage}`}
            </span>
          </button>
        </div>
      </div>
    </WhiteboardModal>
  );
}
