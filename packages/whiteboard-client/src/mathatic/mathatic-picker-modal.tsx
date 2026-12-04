import { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
  Layers,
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

type PickerMode = "papers" | "search" | "random";

const NARROW = "@media (max-width: 760px)" as const;
const CATEGORY_STORAGE_KEY = "orbmeet.mathatic.category";
const LOCALE_STORAGE_KEY = "orbmeet.mathatic.locale";
const QUICK_YEAR_COUNT = 5;

function readStoredCategory(fallback: MathaticCategory): MathaticCategory {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(CATEGORY_STORAGE_KEY) : null;
    if (raw && (MATHATIC_CATEGORIES as readonly string[]).includes(raw)) {
      return raw as MathaticCategory;
    }
  } catch {
    // Ignore storage access errors (private mode / sandboxed iframes).
  }
  return fallback;
}

function writeStoredCategory(category: MathaticCategory): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(CATEGORY_STORAGE_KEY, category);
    }
  } catch {
    // Ignore storage access errors.
  }
}

function readStoredLocale(fallback: MathaticLocale): MathaticLocale {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(LOCALE_STORAGE_KEY) : null;
    if (raw === "en" || raw === "bn") return raw;
  } catch {
    // Ignore storage access errors.
  }
  return fallback;
}

function writeStoredLocale(locale: MathaticLocale): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(LOCALE_STORAGE_KEY, locale);
    }
  } catch {
    // Ignore storage access errors.
  }
}

const styles = stylex.create({
  modal: {
    pointerEvents: "auto",
    width: "min(60rem, calc(100vw - 2rem))",
    maxWidth: "60rem",
    height: "min(44rem, calc(100dvh - 2rem))",
    maxHeight: "calc(100dvh - 2rem)",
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
    flexWrap: "wrap",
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
    display: "inline-flex",
    alignItems: "center",
    gap: space.s1,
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
    gridTemplateColumns: { default: "minmax(0, 0.92fr) minmax(0, 1.25fr)", [NARROW]: "1fr" },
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
    gap: space.s2_5,
    paddingInline: space.s4,
    paddingBlock: space.s3,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: neutral.n100,
    flexShrink: 0,
  },
  stepBlock: {
    display: "flex",
    flexDirection: "column",
    gap: space.s1_5,
  },
  stepLabelRow: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.s2,
  },
  stepLabel: {
    fontSize: "11px",
    lineHeight: leading.xs,
    fontWeight: weight.semibold,
    textTransform: "uppercase",
    letterSpacing: "0.04em",
    color: neutral.n500,
  },
  stepHint: {
    fontSize: "11px",
    lineHeight: leading.xs,
    color: neutral.n400,
  },
  chipRow: {
    display: "flex",
    flexWrap: "wrap",
    gap: space.s1,
    alignItems: "center",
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
    transitionProperty: "border-color, background-color, color",
    transitionDuration: { default: duration.instant, [env.reducedMotion]: "0s" },
  },
  chipActive: {
    borderColor: accent.a500,
    backgroundColor: accent.a50,
    color: accent.a700,
  },
  yearSelect: {
    height: 26,
    borderRadius: radii.pill,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: neutral.n200,
    backgroundColor: surface.raised,
    paddingInline: space.s2,
    fontFamily: "inherit",
    fontSize: text.xs,
    color: neutral.n700,
    cursor: "pointer",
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
  randomActionBtn: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    gap: space.s2,
    width: "100%",
    height: 38,
    borderRadius: radii.control,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: accent.a400,
    backgroundColor: { default: accent.a50, [env.hoverable]: { default: accent.a50, ":hover": accent.a100 } },
    paddingInline: space.s3,
    fontFamily: "inherit",
    fontSize: text.sm,
    fontWeight: weight.medium,
    color: accent.a700,
    cursor: { default: "pointer", ":disabled": "not-allowed" },
    opacity: { default: 1, ":disabled": 0.5 },
  },
  listScroll: {
    minHeight: 0,
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: "0%",
    overflowY: "auto",
    padding: space.s2_5,
    display: "flex",
    flexDirection: "column",
    gap: space.s1_5,
  },
  paperRow: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.s2,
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
  paperRowSelected: {
    borderColor: accent.a500,
    backgroundColor: accent.a50,
  },
  paperRowTitle: {
    fontSize: text.sm,
    lineHeight: leading.sm,
    fontWeight: weight.medium,
    color: ink.strong,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  paperRowChevron: {
    color: neutral.n400,
    flexShrink: 0,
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
  badgePlaced: {
    backgroundColor: accent.a100,
    color: accent.a700,
    fontWeight: weight.medium,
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
    padding: space.s4,
    display: "flex",
    flexDirection: "column",
    gap: space.s3,
  },
  previewHeader: {
    display: "flex",
    flexDirection: "column",
    gap: space.s1,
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
  previewSub: {
    margin: 0,
    fontSize: text.xs,
    lineHeight: leading.xs,
    color: neutral.n500,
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
  paperProblemCard: {
    borderRadius: radii.card,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: neutral.n200,
    backgroundColor: surface.raised,
    overflow: "hidden",
    transitionProperty: "border-color",
    transitionDuration: { default: duration.instant, [env.reducedMotion]: "0s" },
  },
  paperProblemCardSelected: {
    borderColor: accent.a500,
  },
  paperProblemHeaderBtn: {
    display: "flex",
    flexDirection: "column",
    gap: space.s1_5,
    width: "100%",
    textAlign: "left",
    borderWidth: 0,
    backgroundColor: { default: "transparent", [env.hoverable]: { default: "transparent", ":hover": neutral.n50 } },
    paddingInline: space.s3_5,
    paddingBlock: space.s3,
    fontFamily: "inherit",
    cursor: "pointer",
  },
  paperProblemHeaderTop: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.s2,
  },
  problemNumChip: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    borderRadius: radii.field,
    backgroundColor: neutral.n100,
    color: ink.strong,
    paddingInline: space.s2,
    paddingBlock: 2,
    fontSize: text.xs,
    fontWeight: weight.semibold,
  },
  problemNumChipSelected: {
    backgroundColor: accent.a600,
    color: surface.raised,
  },
  paperProblemExpanded: {
    borderTopWidth: 1,
    borderTopStyle: "solid",
    borderTopColor: neutral.n100,
    paddingInline: space.s3_5,
    paddingBlock: space.s3,
    display: "flex",
    flexDirection: "column",
    gap: space.s3,
    backgroundColor: neutral.n50,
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
    flexWrap: "wrap",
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

export interface MathaticInitialPaper {
  category: MathaticCategory;
  year: number;
  paperId: string;
  locale: MathaticLocale;
}

export interface MathaticPickerModalProps {
  source: MathaticProblemSource;
  currentPage: number;
  canAddPage: boolean;
  reconnecting: boolean;
  isInserting: boolean;
  placedProblemIds?: ReadonlySet<string>;
  initialPaper?: MathaticInitialPaper | null;
  onDismiss: () => void;
  onInsert: (
    problem: MathaticProblemDetail,
    options: { locale: MathaticLocale; placement: MathaticPlacementMode; part: MathaticInsertPart },
  ) => void;
  onInsertPaper?: (
    paper: MathaticPaper,
    problems: MathaticProblemSummary[],
    locale: MathaticLocale,
  ) => void;
}

interface FilteredPaperEntry {
  paper: MathaticPaper;
  sittingLabel: Record<MathaticLocale, string>;
}

export function MathaticPickerModal({
  source,
  currentPage,
  canAddPage,
  reconnecting,
  isInserting,
  placedProblemIds,
  initialPaper,
  onDismiss,
  onInsert,
  onInsertPaper,
}: MathaticPickerModalProps) {
  const [mode, setMode] = useState<PickerMode>("papers");
  const [locale, setLocale] = useState<MathaticLocale>(() =>
    initialPaper?.locale ?? readStoredLocale("en"),
  );
  const [meta, setMeta] = useState<MathaticMetaResponse | null>(null);
  const [metaError, setMetaError] = useState<string | null>(null);

  // Paper-first browse state (Category -> Year -> Paper -> Questions)
  const [paperCategory, setPaperCategory] = useState<MathaticCategory>(() =>
    initialPaper?.category ?? readStoredCategory("primary"),
  );
  const [paperYear, setPaperYear] = useState<number | null>(() => initialPaper?.year ?? null);
  const [sittings, setSittings] = useState<MathaticSitting[]>([]);
  const [sittingsLoading, setSittingsLoading] = useState(() => Boolean(initialPaper?.year));
  const [selectedPaperId, setSelectedPaperId] = useState<string>(() => initialPaper?.paperId ?? "");
  const [paperProblems, setPaperProblems] = useState<MathaticProblemSummary[]>([]);
  const [paperLoading, setPaperLoading] = useState(false);
  const [paperError, setPaperError] = useState<string | null>(null);

  // Search & Random filter state
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [searchCategory, setSearchCategory] = useState<MathaticCategory | "">("");
  const [topic, setTopic] = useState<MathaticTopic | "">("");
  const [round, setRound] = useState<MathaticRound | "">("");
  const [searchYear, setSearchYear] = useState<number | "">("");
  const [page, setPage] = useState(1);
  const [searchResults, setSearchResults] = useState<MathaticProblemSummary[]>([]);
  const [searchTotal, setSearchTotal] = useState(0);
  const [searchTotalPages, setSearchTotalPages] = useState(1);
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);

  // Selected problem detail & private peek state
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
  const placedProblemIdsRef = useRef(placedProblemIds);
  useEffect(() => {
    placedProblemIdsRef.current = placedProblemIds;
  }, [placedProblemIds]);
  useEffect(() => () => randomAbortRef.current?.abort(), []);

  // Load metadata (years, categories, rounds, topics)
  useEffect(() => {
    const controller = new AbortController();
    setMetaError(null);
    void source
      .getMeta(controller.signal)
      .then((data) => {
        if (controller.signal.aborted) return;
        setMeta(data);
        setPaperYear((prev) => prev ?? data.years[0] ?? null);
      })
      .catch((error: unknown) => {
        if (isAbortError(error)) return;
        setMetaError(error instanceof Error ? error.message : "Could not reach Mathatic");
      });
    return () => controller.abort();
  }, [source]);

  // Debounce search text
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedQuery(query.trim());
    }, 250);
    return () => clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    setPage(1);
  }, [debouncedQuery, searchCategory, topic, round, searchYear, locale]);

  // Load sittings for selected year (Papers tab)
  useEffect(() => {
    if (mode !== "papers" || !paperYear) return;
    const controller = new AbortController();
    setSittingsLoading(true);
    setPaperError(null);
    void source
      .getSittings(paperYear, controller.signal)
      .then((data) => {
        if (controller.signal.aborted) return;
        setSittings(data.sittings);
      })
      .catch((error: unknown) => {
        if (isAbortError(error)) return;
        setPaperError(error instanceof Error ? error.message : "Could not load papers");
      })
      .finally(() => {
        if (!controller.signal.aborted) setSittingsLoading(false);
      });
    return () => controller.abort();
  }, [mode, source, paperYear]);

  // Flatten papers matching (paperCategory, paperYear)
  const matchingPapers = useMemo<FilteredPaperEntry[]>(() => {
    const entries: FilteredPaperEntry[] = [];
    for (const sitting of sittings) {
      for (const paper of sitting.papers) {
        if (paper.category === paperCategory) {
          entries.push({ paper, sittingLabel: sitting.label });
        }
      }
    }
    return entries;
  }, [sittings, paperCategory]);

  // Keep selectedPaperId in sync with available papers for (category, year)
  useEffect(() => {
    if (mode !== "papers") return;
    if (matchingPapers.length === 0) {
      if (!sittingsLoading) {
        setSelectedPaperId("");
        setPaperProblems([]);
      }
      return;
    }
    setSelectedPaperId((prev) =>
      matchingPapers.some((entry) => entry.paper.id === prev) ? prev : matchingPapers[0].paper.id,
    );
  }, [mode, matchingPapers, sittingsLoading]);

  const activePaperEntry = useMemo(
    () => matchingPapers.find((entry) => entry.paper.id === selectedPaperId) ?? null,
    [matchingPapers, selectedPaperId],
  );

  // Load problems for selected paper
  useEffect(() => {
    if (mode !== "papers" || !selectedPaperId) return;
    const controller = new AbortController();
    setPaperLoading(true);
    setPaperError(null);
    void source
      .getPaper(selectedPaperId, locale, controller.signal)
      .then((data) => {
        if (controller.signal.aborted) return;
        setPaperProblems(data.problems);
        // Prefer first unplaced problem, or fallback to #1
        const currentPlaced = placedProblemIdsRef.current;
        const nextUnplaced = currentPlaced
          ? data.problems.find((item) => !currentPlaced.has(item.problemId))
          : undefined;
        const target = nextUnplaced ?? data.problems[0];
        if (target) {
          setSelectedKey({
            problemId: target.problemId,
            paperId: target.paper.id,
            number: target.number,
          });
          setShowAnswer(false);
          setShowSolution(false);
        } else {
          setSelectedKey(null);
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

  // Search tab effect
  useEffect(() => {
    if (mode !== "search") return;
    const controller = new AbortController();
    setSearchLoading(true);
    setSearchError(null);
    void source
      .search(
        {
          q: debouncedQuery || undefined,
          level: searchCategory || "all",
          topics: topic ? [topic] : [],
          round: round || null,
          year: searchYear === "" ? null : searchYear,
          lang: locale,
          page,
          limit: 15,
        },
        controller.signal,
      )
      .then((data) => {
        if (controller.signal.aborted) return;
        setSearchResults(data.results);
        setSearchTotal(data.total);
        setSearchTotalPages(data.totalPages);
        setSelectedKey((prev) => {
          if (prev && data.results.some((item) => item.problemId === prev.problemId)) return prev;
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
  }, [mode, source, debouncedQuery, searchCategory, topic, round, searchYear, locale, page]);

  // Fetch full problem detail for selected problem (used by Papers expanded view, Search, and Random)
  useEffect(() => {
    if (!selectedKey) {
      setDetail(null);
      return;
    }
    const fetchKey = `${selectedKey.problemId}|${selectedKey.paperId ?? ""}|${selectedKey.number ?? ""}|${locale}|${showAnswer ? 1 : 0}|${showSolution ? 1 : 0}`;
    if (preloadedDetailKeyRef.current === fetchKey) {
      preloadedDetailKeyRef.current = null;
      setDetailLoading(false);
      setDetailError(null);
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
        if (controller.signal.aborted) return;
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

  const handleSelectCategory = useCallback((cat: MathaticCategory) => {
    setPaperCategory(cat);
    writeStoredCategory(cat);
  }, []);

  const handleSelectLocale = useCallback((next: MathaticLocale) => {
    setLocale(next);
    writeStoredLocale(next);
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
          level: searchCategory || "all",
          topics: topic ? [topic] : [],
          round: round || null,
          year: searchYear === "" ? null : searchYear,
          lang: locale,
        },
        controller.signal,
      )
      .then((picked) => {
        if (controller.signal.aborted) return;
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
        setDetailError(error instanceof Error ? error.message : "No matching problem found");
      })
      .finally(() => {
        if (!controller.signal.aborted) setRandomLoading(false);
      });
  }, [source, searchCategory, topic, round, searchYear, locale]);

  const handleSwitchMode = useCallback(
    (nextMode: PickerMode) => {
      if (nextMode === mode) return;
      randomAbortRef.current?.abort();
      setRandomLoading(false);
      setMode(nextMode);
      setSelectedKey(null);
      setDetail(null);
      setDetailError(null);
      setShowAnswer(false);
      setShowSolution(false);
      if (nextMode === "random") {
        handlePickRandom();
      }
    },
    [handlePickRandom, mode],
  );

  const canPlace = Boolean(detail && !detailLoading && !isInserting && !reconnecting);
  const canImportWholePaper = Boolean(
    mode === "papers" &&
      activePaperEntry &&
      paperProblems.length > 1 &&
      canAddPage &&
      onInsertPaper &&
      !paperLoading &&
      !isInserting &&
      !reconnecting,
  );
  const years = meta?.years ?? [];
  const quickYears = years.slice(0, QUICK_YEAR_COUNT);
  const olderYears = years.slice(QUICK_YEAR_COUNT);
  const categories = meta?.categories ?? [...MATHATIC_CATEGORIES];
  const rounds = meta?.rounds ?? [...MATHATIC_ROUNDS];
  const topics = meta?.topics ?? [...MATHATIC_TOPICS];

  const placeCurrentLabel =
    detail?.number != null
      ? `Place #${detail.number} on page ${currentPage}`
      : `Place on page ${currentPage}`;

  const renderPeekControls = (targetDetail: MathaticProblemDetail) => (
    <div {...stylex.props(styles.peekSection)}>
      <div {...stylex.props(styles.peekBar)}>
        {targetDetail.hasAnswer && (
          <button
            type="button"
            disabled={detailLoading}
            onClick={() => setShowAnswer((v) => !v)}
            {...stylex.props(styles.peekToggle)}
          >
            {showAnswer ? <EyeOff size={13} /> : <Eye size={13} />}
            <span>{showAnswer ? "Hide answer" : "Peek answer"}</span>
          </button>
        )}
        {targetDetail.hasSolution && (
          <button
            type="button"
            disabled={detailLoading}
            onClick={() => setShowSolution((v) => !v)}
            {...stylex.props(styles.peekToggle)}
          >
            {showSolution ? <EyeOff size={13} /> : <Eye size={13} />}
            <span>{showSolution ? "Hide solution" : "Peek solution"}</span>
          </button>
        )}
      </div>

      {showAnswer && targetDetail.answerHtml && (
        <div {...stylex.props(styles.peekCard)}>
          <div {...stylex.props(styles.peekCardHeader)}>
            <span {...stylex.props(styles.peekLabel)}>Answer</span>
            <button
              type="button"
              disabled={!canPlace}
              onClick={() => onInsert(targetDetail, { locale, placement: "current", part: "answer" })}
              {...stylex.props(styles.miniInsertBtn)}
            >
              Insert answer on page {currentPage}
            </button>
          </div>
          <MathaticHtmlPreview html={targetDetail.answerHtml} />
        </div>
      )}

      {showSolution && targetDetail.solutionHtml && (
        <div {...stylex.props(styles.peekCard)}>
          <div {...stylex.props(styles.peekCardHeader)}>
            <span {...stylex.props(styles.peekLabel)}>Solution</span>
            <button
              type="button"
              disabled={!canPlace}
              onClick={() =>
                onInsert(targetDetail, {
                  locale,
                  placement: canAddPage ? "new-page" : "current",
                  part: "solution",
                })
              }
              {...stylex.props(styles.miniInsertBtn)}
            >
              {canAddPage ? "Insert solution on new page" : `Insert solution on page ${currentPage}`}
            </button>
          </div>
          <MathaticHtmlPreview html={targetDetail.solutionHtml} />
        </div>
      )}
    </div>
  );

  const renderDetailPane = () => {
    if (detailError) {
      return (
        <div {...stylex.props(styles.centerState)}>
          <p {...stylex.props(styles.errorText)}>{detailError}</p>
        </div>
      );
    }
    if ((detailLoading || randomLoading) && !detail) {
      return (
        <div {...stylex.props(styles.centerState)}>
          <Loader2 size={20} {...stylex.props(progress.spin)} />
          <span>Loading problem…</span>
        </div>
      );
    }
    if (!detail) {
      return (
        <div {...stylex.props(styles.centerState)}>
          <BookOpen size={24} />
          <span>Select a problem to preview it before placing on the board.</span>
        </div>
      );
    }

    return (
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
            {detail.figures.length > 0 && (
              <span {...stylex.props(styles.badge)}>
                <ImageIcon size={11} />
                {detail.figures.length} {detail.figures.length === 1 ? "diagram" : "diagrams"}
              </span>
            )}
            {detail.figureMissing && (
              <span {...stylex.props(styles.badge, styles.badgeWarning)}>
                Diagram missing in archive
              </span>
            )}
            {detail.fallback && (
              <span {...stylex.props(styles.badge)}>
                Shown in {detail.lang === "bn" ? "বাংলা" : "English"}
              </span>
            )}
          </div>
        </div>

        <div {...stylex.props(styles.statementCard)}>
          <MathaticHtmlPreview html={detail.statementHtml} />
          {detail.noteHtml && (
            <div {...stylex.props(styles.noteBox)}>
              <MathaticHtmlPreview html={detail.noteHtml} compact />
            </div>
          )}
        </div>

        {(detail.hasAnswer || detail.hasSolution) && renderPeekControls(detail)}
      </div>
    );
  };

  return (
    <WhiteboardModal
      title="From Mathatic"
      hideTitle
      onDismiss={onDismiss}
      sx={styles.modal}
    >
      {/* Header */}
      <div {...stylex.props(styles.header)}>
        <div {...stylex.props(styles.headerLeft)}>
          <span {...stylex.props(styles.titleGroup)}>
            <BookOpen size={17} {...stylex.props(styles.titleIcon)} />
            <span>From Mathatic</span>
          </span>
          <div role="tablist" aria-label="Picker mode" {...stylex.props(styles.segmented)}>
            <button
              type="button"
              role="tab"
              aria-selected={mode === "papers"}
              onClick={() => handleSwitchMode("papers")}
              {...stylex.props(styles.segmentBtn, mode === "papers" && styles.segmentActive)}
            >
              <span>Papers</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === "search"}
              onClick={() => handleSwitchMode("search")}
              {...stylex.props(styles.segmentBtn, mode === "search" && styles.segmentActive)}
            >
              <span>Search</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === "random"}
              onClick={() => handleSwitchMode("random")}
              {...stylex.props(styles.segmentBtn, mode === "random" && styles.segmentActive)}
            >
              <Shuffle size={12} />
              <span>Random</span>
            </button>
          </div>
        </div>

        <div {...stylex.props(styles.headerRight)}>
          <div role="group" aria-label="Problem language" {...stylex.props(styles.segmented)}>
            <button
              type="button"
              aria-pressed={locale === "en"}
              onClick={() => handleSelectLocale("en")}
              {...stylex.props(styles.segmentBtn, locale === "en" && styles.segmentActive)}
            >
              EN
            </button>
            <button
              type="button"
              aria-pressed={locale === "bn"}
              onClick={() => handleSelectLocale("bn")}
              {...stylex.props(styles.segmentBtn, locale === "bn" && styles.segmentActive)}
            >
              বাং
            </button>
          </div>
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

      {/* Body */}
      <div {...stylex.props(styles.body)}>
        {/* Left Pane */}
        <div {...stylex.props(styles.leftPane)}>
          {mode === "papers" ? (
            <>
              <div {...stylex.props(styles.controlsArea)}>
                {/* 1. Category */}
                <div {...stylex.props(styles.stepBlock)}>
                  <div {...stylex.props(styles.stepLabelRow)}>
                    <span {...stylex.props(styles.stepLabel)}>1. Category</span>
                    <span {...stylex.props(styles.stepHint)}>Remembered</span>
                  </div>
                  <div {...stylex.props(styles.chipRow)} role="group" aria-label="Category">
                    {categories.map((cat) => (
                      <button
                        key={cat}
                        type="button"
                        aria-pressed={paperCategory === cat}
                        onClick={() => handleSelectCategory(cat)}
                        {...stylex.props(styles.chip, paperCategory === cat && styles.chipActive)}
                      >
                        {MATHATIC_CATEGORY_LABELS[locale][cat]}
                      </button>
                    ))}
                  </div>
                </div>

                {/* 2. Year */}
                <div {...stylex.props(styles.stepBlock)}>
                  <span {...stylex.props(styles.stepLabel)}>2. Year</span>
                  <div {...stylex.props(styles.chipRow)} role="group" aria-label="Year">
                    {quickYears.map((y) => (
                      <button
                        key={y}
                        type="button"
                        aria-pressed={paperYear === y}
                        onClick={() => setPaperYear(y)}
                        {...stylex.props(styles.chip, paperYear === y && styles.chipActive)}
                      >
                        {y}
                      </button>
                    ))}
                    {olderYears.length > 0 && (
                      <select
                        aria-label="Older year"
                        value={paperYear && olderYears.includes(paperYear) ? String(paperYear) : ""}
                        onChange={(e) => {
                          if (e.target.value) setPaperYear(Number(e.target.value));
                        }}
                        {...stylex.props(styles.yearSelect)}
                      >
                        <option value="">Older…</option>
                        {olderYears.map((y) => (
                          <option key={y} value={y}>
                            {y}
                          </option>
                        ))}
                      </select>
                    )}
                  </div>
                </div>

                <span {...stylex.props(styles.stepLabel)}>3. Paper</span>
                {metaError && <p {...stylex.props(styles.errorText)}>{metaError}</p>}
              </div>

              {/* Filtered Papers List */}
              <div {...stylex.props(styles.listScroll)}>
                {sittingsLoading ? (
                  <div {...stylex.props(styles.centerState)}>
                    <Loader2 size={18} {...stylex.props(progress.spin)} />
                    <span>Loading papers…</span>
                  </div>
                ) : paperError && matchingPapers.length === 0 ? (
                  <div {...stylex.props(styles.centerState)}>
                    <p {...stylex.props(styles.errorText)}>{paperError}</p>
                  </div>
                ) : matchingPapers.length === 0 ? (
                  <div {...stylex.props(styles.centerState)}>
                    <span>
                      No {MATHATIC_CATEGORY_LABELS[locale][paperCategory]} papers found for{" "}
                      {paperYear ?? "this year"}. Try another year or category.
                    </span>
                  </div>
                ) : (
                  matchingPapers.map(({ paper, sittingLabel }) => {
                    const isSelected = paper.id === selectedPaperId;
                    return (
                      <button
                        key={paper.id}
                        type="button"
                        onClick={() => setSelectedPaperId(paper.id)}
                        {...stylex.props(styles.paperRow, isSelected && styles.paperRowSelected)}
                      >
                        <span {...stylex.props(styles.paperRowTitle)}>
                          {sittingLabel[locale] || sittingLabel.en}
                        </span>
                        <ChevronRight size={14} {...stylex.props(styles.paperRowChevron)} />
                      </button>
                    );
                  })
                )}
              </div>
            </>
          ) : mode === "search" ? (
            <>
              <div {...stylex.props(styles.controlsArea)}>
                <div {...stylex.props(styles.searchBox)}>
                  <Search size={14} />
                  <input
                    type="search"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder='Search Mathatic problems (e.g. "2024 junior geometry")'
                    aria-label="Search Mathatic problems"
                    {...stylex.props(styles.searchInput)}
                  />
                </div>
                <div {...stylex.props(styles.filterGrid)}>
                  <select
                    aria-label="Category"
                    value={searchCategory}
                    onChange={(e) => setSearchCategory(e.target.value as MathaticCategory | "")}
                    {...stylex.props(styles.select)}
                  >
                    <option value="">All categories</option>
                    {categories.map((c) => (
                      <option key={c} value={c}>
                        {MATHATIC_CATEGORY_LABELS[locale][c]}
                      </option>
                    ))}
                  </select>
                  <select
                    aria-label="Topic"
                    value={topic}
                    onChange={(e) => setTopic(e.target.value as MathaticTopic | "")}
                    {...stylex.props(styles.select)}
                  >
                    <option value="">All topics</option>
                    {topics.map((t) => (
                      <option key={t} value={t}>
                        {MATHATIC_TOPIC_LABELS[locale][t]}
                      </option>
                    ))}
                  </select>
                  <select
                    aria-label="Round"
                    value={round}
                    onChange={(e) => setRound(e.target.value as MathaticRound | "")}
                    {...stylex.props(styles.select)}
                  >
                    <option value="">All rounds</option>
                    {rounds.map((r) => (
                      <option key={r} value={r}>
                        {MATHATIC_ROUND_LABELS[locale][r]}
                      </option>
                    ))}
                  </select>
                  <select
                    aria-label="Year"
                    value={searchYear === "" ? "" : String(searchYear)}
                    onChange={(e) =>
                      setSearchYear(e.target.value === "" ? "" : Number(e.target.value))
                    }
                    {...stylex.props(styles.select)}
                  >
                    <option value="">All years</option>
                    {years.map((y) => (
                      <option key={y} value={y}>
                        {y}
                      </option>
                    ))}
                  </select>
                </div>
                {metaError && <p {...stylex.props(styles.errorText)}>{metaError}</p>}
              </div>

              <div {...stylex.props(styles.listScroll)}>
                {searchLoading ? (
                  <div {...stylex.props(styles.centerState)}>
                    <Loader2 size={18} {...stylex.props(progress.spin)} />
                    <span>Searching…</span>
                  </div>
                ) : searchError ? (
                  <div {...stylex.props(styles.centerState)}>
                    <p {...stylex.props(styles.errorText)}>{searchError}</p>
                  </div>
                ) : searchResults.length === 0 ? (
                  <div {...stylex.props(styles.centerState)}>
                    <span>No problems matched those filters.</span>
                  </div>
                ) : (
                  searchResults.map((item) => {
                    const isSelected = selectedKey?.problemId === item.problemId;
                    const isPlaced = placedProblemIds?.has(item.problemId) ?? false;
                    return (
                      <button
                        key={`${item.paper.id}:${item.problemId}`}
                        type="button"
                        onClick={() => selectSummary(item)}
                        {...stylex.props(
                          styles.resultCard,
                          isSelected && styles.resultCardSelected,
                        )}
                      >
                        <div {...stylex.props(styles.resultMeta)}>
                          <span {...stylex.props(styles.resultTitle)}>
                            {formatMathaticProblemHeader(item.paper, item.number, locale)}
                          </span>
                          {isSelected && <Check size={13} />}
                        </div>
                        <MathaticHtmlPreview html={item.statementHtml} compact />
                        <div {...stylex.props(styles.badgeRow)}>
                          {isPlaced && (
                            <span {...stylex.props(styles.badge, styles.badgePlaced)}>
                              <Check size={10} />
                              Placed
                            </span>
                          )}
                          {item.topics.slice(0, 2).map((t) => (
                            <span key={t} {...stylex.props(styles.badge)}>
                              {MATHATIC_TOPIC_LABELS[locale][t as MathaticTopic] ?? t}
                            </span>
                          ))}
                          {item.hasAnswer && <span {...stylex.props(styles.badge)}>Answer</span>}
                          {item.hasSolution && <span {...stylex.props(styles.badge)}>Solution</span>}
                        </div>
                      </button>
                    );
                  })
                )}
              </div>

              {searchTotal > 0 && (
                <div {...stylex.props(styles.pagination)}>
                  <span>
                    {searchTotal} {searchTotal === 1 ? "problem" : "problems"} · Page {page}/
                    {searchTotalPages}
                  </span>
                  <div {...stylex.props(styles.pageButtons)}>
                    <button
                      type="button"
                      disabled={page <= 1 || searchLoading}
                      onClick={() => setPage((p) => Math.max(1, p - 1))}
                      aria-label="Previous results page"
                      {...stylex.props(styles.pageBtn)}
                    >
                      <ChevronLeft size={14} />
                    </button>
                    <button
                      type="button"
                      disabled={page >= searchTotalPages || searchLoading}
                      onClick={() => setPage((p) => Math.min(searchTotalPages, p + 1))}
                      aria-label="Next results page"
                      {...stylex.props(styles.pageBtn)}
                    >
                      <ChevronRight size={14} />
                    </button>
                  </div>
                </div>
              )}
            </>
          ) : (
            /* Random tab left column */
            <div {...stylex.props(styles.controlsArea)}>
              <div {...stylex.props(styles.stepBlock)}>
                <span {...stylex.props(styles.stepLabel)}>Filter random pick</span>
                <div {...stylex.props(styles.filterGrid)}>
                  <select
                    aria-label="Category"
                    value={searchCategory}
                    onChange={(e) => setSearchCategory(e.target.value as MathaticCategory | "")}
                    {...stylex.props(styles.select)}
                  >
                    <option value="">All categories</option>
                    {categories.map((c) => (
                      <option key={c} value={c}>
                        {MATHATIC_CATEGORY_LABELS[locale][c]}
                      </option>
                    ))}
                  </select>
                  <select
                    aria-label="Topic"
                    value={topic}
                    onChange={(e) => setTopic(e.target.value as MathaticTopic | "")}
                    {...stylex.props(styles.select)}
                  >
                    <option value="">All topics</option>
                    {topics.map((t) => (
                      <option key={t} value={t}>
                        {MATHATIC_TOPIC_LABELS[locale][t]}
                      </option>
                    ))}
                  </select>
                  <select
                    aria-label="Round"
                    value={round}
                    onChange={(e) => setRound(e.target.value as MathaticRound | "")}
                    {...stylex.props(styles.select)}
                  >
                    <option value="">All rounds</option>
                    {rounds.map((r) => (
                      <option key={r} value={r}>
                        {MATHATIC_ROUND_LABELS[locale][r]}
                      </option>
                    ))}
                  </select>
                  <select
                    aria-label="Year"
                    value={searchYear === "" ? "" : String(searchYear)}
                    onChange={(e) =>
                      setSearchYear(e.target.value === "" ? "" : Number(e.target.value))
                    }
                    {...stylex.props(styles.select)}
                  >
                    <option value="">All years</option>
                    {years.map((y) => (
                      <option key={y} value={y}>
                        {y}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <button
                type="button"
                disabled={randomLoading || isInserting}
                onClick={handlePickRandom}
                {...stylex.props(styles.randomActionBtn)}
              >
                {randomLoading ? (
                  <Loader2 size={14} {...stylex.props(progress.spin)} />
                ) : (
                  <Shuffle size={14} />
                )}
                <span>Pick another random problem</span>
              </button>

              {metaError && <p {...stylex.props(styles.errorText)}>{metaError}</p>}
            </div>
          )}
        </div>

        {/* Right Pane */}
        <div {...stylex.props(styles.rightPane)}>
          {mode === "papers" ? (
            <div {...stylex.props(styles.previewScroll)}>
              {paperLoading ? (
                <div {...stylex.props(styles.centerState)}>
                  <Loader2 size={20} {...stylex.props(progress.spin)} />
                  <span>Loading questions…</span>
                </div>
              ) : paperError ? (
                <div {...stylex.props(styles.centerState)}>
                  <p {...stylex.props(styles.errorText)}>{paperError}</p>
                </div>
              ) : !activePaperEntry ? (
                <div {...stylex.props(styles.centerState)}>
                  <BookOpen size={24} />
                  <span>Choose a category, year, and paper on the left.</span>
                </div>
              ) : (
                <>
                  <div {...stylex.props(styles.previewHeader)}>
                    <div {...stylex.props(styles.previewHeaderTop)}>
                      <div>
                        <h4 {...stylex.props(styles.previewTitle)}>
                          {formatMathaticProblemHeader(activePaperEntry.paper, null, locale)}
                        </h4>
                        <p {...stylex.props(styles.previewSub)}>
                          {paperProblems.length}{" "}
                          {paperProblems.length === 1 ? "question" : "questions"} · After placing
                          one, new blank pages will suggest the next automatically.
                        </p>
                      </div>
                      {detail?.url && (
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
                  </div>

                  {paperProblems.map((item) => {
                    const isSelected = selectedKey?.problemId === item.problemId;
                    const isPlaced = placedProblemIds?.has(item.problemId) ?? false;
                    const activeDetail =
                      isSelected && detail?.problemId === item.problemId ? detail : null;
                    return (
                      <div
                        key={item.problemId}
                        {...stylex.props(
                          styles.paperProblemCard,
                          isSelected && styles.paperProblemCardSelected,
                        )}
                      >
                        <button
                          type="button"
                          onClick={() => selectSummary(item)}
                          {...stylex.props(styles.paperProblemHeaderBtn)}
                        >
                          <div {...stylex.props(styles.paperProblemHeaderTop)}>
                            <div {...stylex.props(styles.badgeRow)}>
                              <span
                                {...stylex.props(
                                  styles.problemNumChip,
                                  isSelected && styles.problemNumChipSelected,
                                )}
                              >
                                #{item.number}
                              </span>
                              {isPlaced && (
                                <span {...stylex.props(styles.badge, styles.badgePlaced)}>
                                  <Check size={10} />
                                  Placed
                                </span>
                              )}
                              {item.topics.slice(0, 2).map((t) => (
                                <span key={t} {...stylex.props(styles.badge)}>
                                  {MATHATIC_TOPIC_LABELS[locale][t as MathaticTopic] ?? t}
                                </span>
                              ))}
                            </div>
                            <div {...stylex.props(styles.badgeRow)}>
                              {item.hasAnswer && <span {...stylex.props(styles.badge)}>Answer</span>}
                              {item.hasSolution && (
                                <span {...stylex.props(styles.badge)}>Solution</span>
                              )}
                            </div>
                          </div>
                          {!isSelected && <MathaticHtmlPreview html={item.statementHtml} compact />}
                        </button>

                        {isSelected && (
                          <div {...stylex.props(styles.paperProblemExpanded)}>
                            {detailError ? (
                              <p {...stylex.props(styles.errorText)}>{detailError}</p>
                            ) : !activeDetail ? (
                              <div {...stylex.props(styles.actionInline)}>
                                <Loader2 size={14} {...stylex.props(progress.spin)} />
                                <span {...stylex.props(styles.previewSub)}>Loading preview…</span>
                              </div>
                            ) : (
                              <>
                                <MathaticHtmlPreview html={activeDetail.statementHtml} />
                                {activeDetail.noteHtml && (
                                  <div {...stylex.props(styles.noteBox)}>
                                    <MathaticHtmlPreview html={activeDetail.noteHtml} compact />
                                  </div>
                                )}
                                {(activeDetail.figures.length > 0 || activeDetail.figureMissing) && (
                                  <div {...stylex.props(styles.badgeRow)}>
                                    {activeDetail.figures.length > 0 && (
                                      <span {...stylex.props(styles.badge)}>
                                        <ImageIcon size={11} />
                                        {activeDetail.figures.length}{" "}
                                        {activeDetail.figures.length === 1
                                          ? "diagram"
                                          : "diagrams"}
                                      </span>
                                    )}
                                    {activeDetail.figureMissing && (
                                      <span {...stylex.props(styles.badge, styles.badgeWarning)}>
                                        Diagram missing in archive
                                      </span>
                                    )}
                                  </div>
                                )}
                                {(activeDetail.hasAnswer || activeDetail.hasSolution) &&
                                  renderPeekControls(activeDetail)}
                              </>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </>
              )}
            </div>
          ) : (
            renderDetailPane()
          )}
        </div>
      </div>

      {/* Footer */}
      <div {...stylex.props(styles.footer)}>
        <button type="button" onClick={onDismiss} {...stylex.props(boardAction.base, boardAction.ghost)}>
          Cancel
        </button>

        <div {...stylex.props(styles.footerRight)}>
          {canImportWholePaper && activePaperEntry && onInsertPaper && (
            <button
              type="button"
              onClick={() => onInsertPaper(activePaperEntry.paper, paperProblems, locale)}
              {...stylex.props(boardAction.base, boardAction.outline, styles.actionInline)}
            >
              <Layers size={14} />
              <span>Import all ({paperProblems.length} pages)</span>
            </button>
          )}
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
            <span>{reconnecting ? "Reconnecting…" : placeCurrentLabel}</span>
          </button>
        </div>
      </div>
    </WhiteboardModal>
  );
}
