import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Dialog } from "@base-ui/react/dialog";
import { pageElements } from "@orbmeet/whiteboard-core/document";
import type { BoardController } from "@orbmeet/whiteboard-client/react";
import { accent, border, danger, ink, neutral, surface, warning } from "@orbmeet/ui/tokens/colors.stylex";
import { radii } from "@orbmeet/ui/tokens/radii.stylex";
import { shadows } from "@orbmeet/ui/tokens/shadows.stylex";
import { space } from "@orbmeet/ui/tokens/space.stylex";
import { leading, text, weight } from "@orbmeet/ui/tokens/typography.stylex";
import * as stylex from "@stylexjs/stylex";
import {
  BookOpen,
  Check,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  FilePlus2,
  Image as ImageIcon,
  Layers,
  Loader2,
  Plus,
  Search,
  Shuffle,
  X,
} from "lucide-react";
import { isAbortError, type MathaticClient } from "./client";
import {
  MATHATIC_CATEGORIES,
  MATHATIC_CATEGORY_LABELS,
  MATHATIC_ROUNDS,
  MATHATIC_ROUND_LABELS,
  MATHATIC_TOPICS,
  formatMathaticNumber,
  formatMathaticPaperLabel,
  formatMathaticProblemHeader,
  formatMathaticTopicLabel,
  type MathaticCategory,
  type MathaticLocale,
  type MathaticMetaResponse,
  type MathaticPaper,
  type MathaticProblemDetail,
  type MathaticProblemSummary,
  type MathaticRound,
  type MathaticSitting,
  type MathaticTopic,
} from "./contract";
import { MathaticFiguresStrip, MathaticHtmlPreview } from "./html-preview";
import { getPlacedMathaticProblemIds } from "./meta";
import {
  placeMathaticProblem,
  type MathaticPlacementMode,
  type MathaticUploadImageFn,
} from "./place";

type PickerMode = "papers" | "search" | "random";

export interface MathaticInitialPaper {
  paperId?: string | null;
  year?: number | null;
  category?: MathaticCategory | null;
  lang?: MathaticLocale;
}

const CATEGORY_STORAGE_KEY = "orbmeet.mathatic.category";
const LOCALE_STORAGE_KEY = "orbmeet.mathatic.locale";
const QUICK_YEAR_COUNT = 6;
const NARROW = "@media (max-width: 780px)" as const;

function readStoredCategory(fallback: MathaticCategory): MathaticCategory {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(CATEGORY_STORAGE_KEY) : null;
    if (raw && (MATHATIC_CATEGORIES as readonly string[]).includes(raw)) {
      return raw as MathaticCategory;
    }
  } catch {
    // Ignore storage access errors.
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
  backdrop: {
    position: "fixed",
    inset: 0,
    backgroundColor: "rgba(15, 23, 42, 0.48)",
    zIndex: 60,
  },
  dialog: {
    position: "fixed",
    top: "50%",
    left: "50%",
    transform: "translate(-50%, -50%)",
    width: "min(62rem, calc(100vw - 2rem))",
    height: "min(44rem, calc(100dvh - 2rem))",
    maxHeight: "calc(100dvh - 2rem)",
    display: "flex",
    flexDirection: "column",
    borderRadius: radii.card,
    backgroundColor: surface.raised,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: border.subtle,
    boxShadow: shadows.elevated,
    zIndex: 61,
    overflow: "hidden",
    color: ink.strong,
  },
  header: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.s3,
    paddingBlock: space.s3,
    paddingInline: space.s4,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: border.subtle,
    flexWrap: "wrap",
  },
  titleGroup: {
    display: "flex",
    alignItems: "center",
    gap: space.s2,
  },
  titleIcon: {
    color: accent.a600,
    flexShrink: 0,
  },
  title: {
    margin: 0,
    fontSize: text.base,
    lineHeight: leading.base,
    fontWeight: weight.semibold,
    color: ink.strong,
  },
  headerActions: {
    display: "flex",
    alignItems: "center",
    gap: space.s2,
    flexWrap: "wrap",
  },
  segmented: {
    display: "inline-flex",
    alignItems: "center",
    padding: 2,
    borderRadius: radii.control,
    backgroundColor: surface.sunken,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: border.subtle,
    gap: 2,
  },
  segBtn: {
    display: "inline-flex",
    alignItems: "center",
    gap: space.s1,
    height: 28,
    paddingInline: space.s2_5,
    borderRadius: radii.field,
    borderWidth: 0,
    backgroundColor: "transparent",
    color: ink.muted,
    fontSize: text.xs,
    lineHeight: leading.xs,
    fontWeight: weight.medium,
    cursor: "pointer",
  },
  segBtnActive: {
    backgroundColor: surface.raised,
    color: ink.strong,
    boxShadow: shadows.hairline,
    fontWeight: weight.semibold,
  },
  iconBtn: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    width: 32,
    height: 32,
    borderRadius: radii.control,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: border.subtle,
    backgroundColor: surface.raised,
    color: ink.body,
    cursor: "pointer",
  },
  filterBar: {
    display: "flex",
    flexDirection: "column",
    gap: space.s2,
    paddingBlock: space.s2_5,
    paddingInline: space.s4,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: border.subtle,
    backgroundColor: surface.sunken,
  },
  row: {
    display: "flex",
    alignItems: "center",
    gap: space.s2,
    flexWrap: "wrap",
  },
  pushRight: {
    marginLeft: "auto",
  },
  chipGroup: {
    display: "flex",
    alignItems: "center",
    gap: space.s1_5,
    flexWrap: "wrap",
  },
  chip: {
    display: "inline-flex",
    alignItems: "center",
    gap: 4,
    height: 28,
    paddingInline: space.s2_5,
    borderRadius: radii.pill,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: border.base,
    backgroundColor: surface.raised,
    color: ink.body,
    fontSize: text.xs,
    lineHeight: leading.xs,
    fontWeight: weight.medium,
    cursor: "pointer",
  },
  chipActive: {
    backgroundColor: accent.a600,
    borderColor: accent.a600,
    color: ink.onAccent,
  },
  chipMuted: {
    opacity: 0.55,
  },
  input: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: "220px",
    minWidth: 180,
    height: 34,
    paddingInline: space.s3,
    borderRadius: radii.field,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: border.base,
    backgroundColor: surface.raised,
    color: ink.strong,
    fontSize: text.sm,
    lineHeight: leading.sm,
  },
  select: {
    height: 32,
    paddingInline: space.s2,
    borderRadius: radii.field,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: border.base,
    backgroundColor: surface.raised,
    color: ink.strong,
    fontSize: text.xs,
    lineHeight: leading.xs,
  },
  toggleLabel: {
    display: "inline-flex",
    alignItems: "center",
    gap: space.s1,
    fontSize: text.xs,
    lineHeight: leading.xs,
    color: ink.body,
    cursor: "pointer",
    userSelect: "none",
  },
  body: {
    flex: "1",
    minHeight: 0,
    display: "grid",
    gridTemplateColumns: {
      default: "minmax(0, 1.05fr) minmax(0, 0.95fr)",
      [NARROW]: "minmax(0, 1fr)",
    },
  },
  bodySingle: {
    gridTemplateColumns: "minmax(0, 1fr)",
  },
  listPane: {
    minHeight: 0,
    display: "flex",
    flexDirection: "column",
    borderRightWidth: { default: 1, [NARROW]: 0 },
    borderRightStyle: "solid",
    borderRightColor: border.subtle,
  },
  listHeader: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.s2,
    paddingBlock: space.s2,
    paddingInline: space.s4,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: border.subtle,
    fontSize: text.xs,
    lineHeight: leading.xs,
    color: ink.muted,
  },
  listScroll: {
    flex: "1",
    minHeight: 0,
    overflowY: "auto",
    paddingBlock: space.s2_5,
    paddingInline: space.s3,
    display: "flex",
    flexDirection: "column",
    gap: space.s2,
  },
  problemRow: {
    display: "flex",
    flexDirection: "column",
    gap: space.s1_5,
    paddingBlock: space.s2_5,
    paddingInline: space.s3,
    borderRadius: radii.control,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: border.subtle,
    backgroundColor: surface.raised,
    textAlign: "left",
    cursor: "pointer",
    width: "100%",
  },
  problemRowSelected: {
    borderColor: accent.a500,
    backgroundColor: accent.a50,
  },
  problemRowTop: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.s2,
  },
  problemNum: {
    fontSize: text.xs,
    lineHeight: leading.xs,
    fontWeight: weight.semibold,
    color: ink.strong,
  },
  badges: {
    display: "flex",
    alignItems: "center",
    gap: space.s1,
    flexWrap: "wrap",
  },
  badge: {
    display: "inline-flex",
    alignItems: "center",
    gap: 3,
    paddingBlock: 2,
    paddingInline: space.s1_5,
    borderRadius: radii.pill,
    backgroundColor: surface.sunken,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: border.subtle,
    fontSize: "0.6875rem",
    lineHeight: "0.9rem",
    fontWeight: weight.medium,
    color: ink.muted,
  },
  badgePlaced: {
    backgroundColor: accent.a100,
    borderColor: accent.a200,
    color: accent.a700,
  },
  badgeWarn: {
    color: warning.w700,
  },
  quickAddBtn: {
    display: "inline-flex",
    alignItems: "center",
    gap: 3,
    height: 24,
    paddingInline: space.s2,
    borderRadius: radii.pill,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: border.base,
    backgroundColor: surface.raised,
    color: ink.strong,
    fontSize: "0.6875rem",
    fontWeight: weight.semibold,
    cursor: "pointer",
    flexShrink: 0,
  },
  previewPane: {
    minHeight: 0,
    display: "flex",
    flexDirection: "column",
    backgroundColor: surface.raised,
    borderTopWidth: { default: 0, [NARROW]: 1 },
    borderTopStyle: "solid",
    borderTopColor: border.subtle,
  },
  previewScroll: {
    flex: "1",
    minHeight: 0,
    overflowY: "auto",
    paddingBlock: space.s4,
    paddingInline: space.s4,
    display: "flex",
    flexDirection: "column",
    gap: space.s3,
  },
  previewTitle: {
    margin: 0,
    fontSize: text.sm,
    lineHeight: leading.sm,
    fontWeight: weight.semibold,
    color: ink.strong,
  },
  previewNote: {
    paddingBlock: space.s2,
    paddingInline: space.s3,
    borderRadius: radii.field,
    backgroundColor: surface.sunken,
    fontSize: text.xs,
    lineHeight: leading.sm,
    color: ink.muted,
    fontStyle: "italic",
  },
  previewFooter: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.s2,
    paddingBlock: space.s3,
    paddingInline: space.s4,
    borderTopWidth: 1,
    borderTopStyle: "solid",
    borderTopColor: border.subtle,
    backgroundColor: surface.sunken,
    flexWrap: "wrap",
  },
  btn: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    gap: space.s1_5,
    height: 34,
    paddingInline: space.s3,
    borderRadius: radii.control,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: border.base,
    backgroundColor: surface.raised,
    color: ink.strong,
    fontSize: text.xs,
    lineHeight: leading.xs,
    fontWeight: weight.semibold,
    cursor: "pointer",
  },
  primaryBtn: {
    backgroundColor: accent.a600,
    borderColor: accent.a600,
    color: ink.onAccent,
  },
  btnDisabled: {
    opacity: 0.5,
    cursor: "not-allowed",
  },
  emptyState: {
    paddingBlock: space.s8,
    paddingInline: space.s4,
    textAlign: "center",
    fontSize: text.sm,
    lineHeight: leading.base,
    color: ink.muted,
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    gap: space.s2,
  },
  errorBanner: {
    paddingBlock: space.s2,
    paddingInline: space.s3,
    borderRadius: radii.field,
    backgroundColor: danger.d50,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: danger.d200,
    color: danger.d700,
    fontSize: text.xs,
    lineHeight: leading.sm,
  },
  pagination: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.s2,
    paddingBlock: space.s2,
    paddingInline: space.s3,
    borderTopWidth: 1,
    borderTopStyle: "solid",
    borderTopColor: border.subtle,
    fontSize: text.xs,
    color: ink.muted,
  },
  extLink: {
    display: "inline-flex",
    alignItems: "center",
    gap: 4,
    fontSize: text.xs,
    color: ink.muted,
    textDecoration: "none",
  },
  fallbackHint: {
    fontSize: text.xs,
    color: neutral.n600,
    backgroundColor: surface.sunken,
    paddingBlock: space.s1,
    paddingInline: space.s2,
    borderRadius: radii.field,
  },
});

export interface MathaticPickerDialogProps {
  open: boolean;
  onClose: () => void;
  client: MathaticClient;
  controller: BoardController;
  uploadImage?: MathaticUploadImageFn;
  initialPaper?: MathaticInitialPaper | null;
}

const EMPTY_SITTINGS: MathaticSitting[] = [];
const EMPTY_PROBLEMS: MathaticProblemSummary[] = [];

type AsyncState<T> =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ready"; data: T }
  | { status: "error"; error: string };

interface SearchPageData {
  results: MathaticProblemSummary[];
  total: number;
  totalPages: number;
}

export function MathaticPickerDialog({
  open,
  onClose,
  client,
  controller,
  uploadImage,
  initialPaper,
}: MathaticPickerDialogProps) {
  const [mode, setMode] = useState<PickerMode>("papers");
  const [locale, setLocale] = useState<MathaticLocale>(() => readStoredLocale("en"));

  // Explicit async state machines: impossible for stale data, loading flags, or
  // error banners to leak across mode switches, aborts, or empty results.
  const [metaState, setMetaState] = useState<AsyncState<MathaticMetaResponse>>({ status: "idle" });
  const [selectedYear, setSelectedYear] = useState<number | null>(null);
  const [selectedCategory, setSelectedCategory] = useState<MathaticCategory>(() => readStoredCategory("junior"));
  const [sittingsState, setSittingsState] = useState<AsyncState<MathaticSitting[]>>({ status: "idle" });
  const [selectedSittingKey, setSelectedSittingKey] = useState<string | null>(null);
  const [paperState, setPaperState] = useState<AsyncState<MathaticProblemSummary[]>>({ status: "idle" });

  // Search filters + state
  const [searchText, setSearchText] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [searchCategory, setSearchCategory] = useState<MathaticCategory | "all">("all");
  const [searchRound, setSearchRound] = useState<MathaticRound | "">("");
  const [searchYear, setSearchYear] = useState<number | "">("");
  const [searchTopics, setSearchTopics] = useState<MathaticTopic[]>([]);
  const [withAnswer, setWithAnswer] = useState(false);
  const [withSolution, setWithSolution] = useState(false);
  const [searchPage, setSearchPage] = useState(1);
  const [searchState, setSearchState] = useState<AsyncState<SearchPageData>>({ status: "idle" });

  // Random roll trigger + unified preview state (covers both Papers/Search detail and Random)
  const [randomRollSeed, setRandomRollSeed] = useState(0);
  const [selectedSummary, setSelectedSummary] = useState<MathaticProblemSummary | null>(null);
  const [previewState, setPreviewState] = useState<AsyncState<MathaticProblemDetail>>({ status: "idle" });
  const [placing, setPlacing] = useState(false);

  const meta = metaState.status === "ready" ? metaState.data : null;
  const sittings = sittingsState.status === "ready" ? sittingsState.data : EMPTY_SITTINGS;
  const paperProblems = paperState.status === "ready" ? paperState.data : EMPTY_PROBLEMS;
  const searchResults = searchState.status === "ready" ? searchState.data.results : EMPTY_PROBLEMS;
  const searchTotal = searchState.status === "ready" ? searchState.data.total : 0;
  const searchTotalPages = searchState.status === "ready" ? searchState.data.totalPages : 1;
  const detail = previewState.status === "ready" ? previewState.data : null;
  const previewLoading = previewState.status === "loading";
  const previewError = previewState.status === "error" ? previewState.error : null;

  const pendingPaperIdRef = useRef<string | null>(null);

  const placedIds = useMemo(
    () => (open ? getPlacedMathaticProblemIds(controller.document) : new Set<string>()),
    [open, controller.document],
  );

  const activePageHasContent = useMemo(() => {
    if (!open) return false;
    const els = pageElements(controller.document, controller.ui.activePageId);
    return els.some((el) => !(el.type === "image" && el.isPageBackground));
  }, [open, controller.document, controller.ui.activePageId]);

  const handleLocaleChange = useCallback((next: MathaticLocale) => {
    setLocale(next);
    writeStoredLocale(next);
  }, []);

  const handleCategoryChange = useCallback((next: MathaticCategory) => {
    setSelectedCategory(next);
    writeStoredCategory(next);
  }, []);

  // Apply initialPaper when opening from Page Pill or Empty Page Bar.
  useEffect(() => {
    if (!open || !initialPaper) return;
    setMode("papers");
    if (initialPaper.lang) handleLocaleChange(initialPaper.lang);
    if (initialPaper.category) handleCategoryChange(initialPaper.category);
    if (initialPaper.year) setSelectedYear(initialPaper.year);
    if (initialPaper.paperId) pendingPaperIdRef.current = initialPaper.paperId;
  }, [open, initialPaper, handleCategoryChange, handleLocaleChange]);

  // Debounce search text.
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedSearch(searchText.trim());
      setSearchPage(1);
    }, 220);
    return () => window.clearTimeout(timer);
  }, [searchText]);

  // 1. Load archive metadata on open.
  useEffect(() => {
    if (!open) {
      setMetaState((prev) => (prev.status === "loading" ? { status: "idle" } : prev));
      return;
    }
    const ac = new AbortController();
    setMetaState({ status: "loading" });
    void client
      .getMeta(ac.signal)
      .then((data) => {
        if (ac.signal.aborted) return;
        setMetaState({ status: "ready", data });
        setSelectedYear((prev) => prev ?? data.years[0] ?? null);
      })
      .catch((error: unknown) => {
        if (isAbortError(error) || ac.signal.aborted) return;
        setMetaState({
          status: "error",
          error: error instanceof Error ? error.message : "Could not load Mathatic archive",
        });
      });
    return () => ac.abort();
  }, [open, client]);

  // 2. Load sittings whenever year changes in Papers mode.
  useEffect(() => {
    if (!open || mode !== "papers" || selectedYear === null) {
      setSittingsState((prev) => (prev.status === "loading" ? { status: "idle" } : prev));
      return;
    }
    const ac = new AbortController();
    setSittingsState({ status: "loading" });
    void client
      .getSittings(selectedYear, ac.signal)
      .then((data) => {
        if (ac.signal.aborted) return;
        setSittingsState({ status: "ready", data: data.sittings });

        const targetPaperId = pendingPaperIdRef.current;
        if (targetPaperId) {
          const matchedSitting = data.sittings.find((s) =>
            s.papers.some((p) => p.id === targetPaperId),
          );
          if (matchedSitting) {
            pendingPaperIdRef.current = null;
            setSelectedSittingKey(matchedSitting.key);
            return;
          }
        }

        setSelectedSittingKey((prev) => {
          if (prev && data.sittings.some((s) => s.key === prev)) return prev;
          const withCategory = data.sittings.find((s) =>
            s.papers.some((p) => p.category === selectedCategory),
          );
          return (withCategory ?? data.sittings[0])?.key ?? null;
        });
      })
      .catch((error: unknown) => {
        if (isAbortError(error) || ac.signal.aborted) return;
        setSittingsState({
          status: "error",
          error: error instanceof Error ? error.message : "Could not load sittings",
        });
      });
    return () => ac.abort();
  }, [open, mode, selectedYear, selectedCategory, client]);

  // Resolve the active sitting and paper for the selected year + sitting + category.
  const activeSitting = useMemo(
    () => sittings.find((s) => s.key === selectedSittingKey) ?? sittings[0] ?? null,
    [sittings, selectedSittingKey],
  );

  const activePaper: MathaticPaper | null = useMemo(() => {
    if (!activeSitting) return null;
    return (
      activeSitting.papers.find((p) => p.category === selectedCategory)
      ?? activeSitting.papers[0]
      ?? null
    );
  }, [activeSitting, selectedCategory]);

  // 3. Load problems for the selected paper.
  useEffect(() => {
    if (!open || mode !== "papers" || !activePaper) {
      setPaperState({ status: "idle" });
      return;
    }
    const ac = new AbortController();
    setPaperState({ status: "loading" });
    void client
      .getPaper(activePaper.id, locale, ac.signal)
      .then((data) => {
        if (ac.signal.aborted) return;
        setPaperState({ status: "ready", data: data.problems });
        setSelectedSummary((prev) => {
          if (prev && data.problems.some((p) => p.problemId === prev.problemId && p.paper.id === prev.paper.id)) {
            return data.problems.find((p) => p.problemId === prev.problemId) ?? data.problems[0] ?? null;
          }
          return data.problems[0] ?? null;
        });
      })
      .catch((error: unknown) => {
        if (isAbortError(error) || ac.signal.aborted) return;
        setPaperState({
          status: "error",
          error: error instanceof Error ? error.message : "Could not load paper",
        });
      });
    return () => ac.abort();
  }, [open, mode, activePaper, locale, client]);

  // 4. Run search in Search mode.
  useEffect(() => {
    if (!open || mode !== "search") {
      setSearchState((prev) => (prev.status === "loading" ? { status: "idle" } : prev));
      return;
    }
    const ac = new AbortController();
    setSearchState({ status: "loading" });
    void client
      .search(
        {
          lang: locale,
          q: debouncedSearch || undefined,
          level: searchCategory,
          round: searchRound || null,
          year: searchYear || null,
          topics: searchTopics,
          withAnswer,
          withSolution,
          page: searchPage,
          limit: 20,
        },
        ac.signal,
      )
      .then((data) => {
        if (ac.signal.aborted) return;
        setSearchState({
          status: "ready",
          data: {
            results: data.results,
            total: data.total,
            totalPages: data.totalPages,
          },
        });
        setSelectedSummary((prev) => {
          if (prev && data.results.some((p) => p.problemId === prev.problemId)) {
            return data.results.find((p) => p.problemId === prev.problemId) ?? data.results[0] ?? null;
          }
          return data.results[0] ?? null;
        });
      })
      .catch((error: unknown) => {
        if (isAbortError(error) || ac.signal.aborted) return;
        setSearchState({
          status: "error",
          error: error instanceof Error ? error.message : "Could not search problems",
        });
      });
    return () => ac.abort();
  }, [
    open,
    mode,
    locale,
    debouncedSearch,
    searchCategory,
    searchRound,
    searchYear,
    searchTopics,
    withAnswer,
    withSolution,
    searchPage,
    client,
  ]);

  // 5. Unified preview loader (Random mode OR selected problem detail in Papers/Search).
  // A single AsyncState<MathaticProblemDetail> guarantees stale details, loading spinners,
  // and errors can never bleed across tab switches or empty selections.
  useEffect(() => {
    if (!open) {
      setPreviewState({ status: "idle" });
      return;
    }
    if (mode === "random") {
      const ac = new AbortController();
      setPreviewState({ status: "loading" });
      void client
        .getRandom(
          {
            lang: locale,
            level: searchCategory,
            round: searchRound || null,
            year: searchYear || null,
            topics: searchTopics,
            withAnswer,
            withSolution,
          },
          ac.signal,
        )
        .then((picked) => {
          if (ac.signal.aborted) return;
          setPreviewState({ status: "ready", data: picked });
        })
        .catch((error: unknown) => {
          if (isAbortError(error) || ac.signal.aborted) return;
          setPreviewState({
            status: "error",
            error: error instanceof Error ? error.message : "No matching problem found",
          });
        });
      return () => ac.abort();
    }

    if (!selectedSummary) {
      setPreviewState({ status: "idle" });
      return;
    }
    const ac = new AbortController();
    setPreviewState({ status: "loading" });
    void client
      .getProblem(
        {
          id: selectedSummary.problemId,
          paper: selectedSummary.paper.id,
          number: selectedSummary.number,
          lang: locale,
        },
        ac.signal,
      )
      .then((loaded) => {
        if (ac.signal.aborted) return;
        setPreviewState({ status: "ready", data: loaded });
      })
      .catch((error: unknown) => {
        if (isAbortError(error) || ac.signal.aborted) return;
        setPreviewState({
          status: "error",
          error: error instanceof Error ? error.message : "Could not load problem details",
        });
      });
    return () => ac.abort();
  }, [
    open,
    mode,
    selectedSummary,
    locale,
    searchCategory,
    searchRound,
    searchYear,
    searchTopics,
    withAnswer,
    withSolution,
    randomRollSeed,
    client,
  ]);

  const placeDetail = useCallback(
    async (problemDetail: MathaticProblemDetail, targetMode: MathaticPlacementMode) => {
      if (placing) return;
      setPlacing(true);
      try {
        const res = await placeMathaticProblem({
          controller,
          client,
          uploadImage,
          detail: problemDetail,
          locale,
          part: "problem",
          targetMode,
        });
        if (res.ok) onClose();
      } finally {
        setPlacing(false);
      }
    },
    [client, controller, locale, onClose, placing, uploadImage],
  );

  const quickPlaceSummary = useCallback(
    async (summary: MathaticProblemSummary, targetMode: MathaticPlacementMode) => {
      if (placing) return;
      setPlacing(true);
      try {
        const full = await client.getProblem({
          id: summary.problemId,
          paper: summary.paper.id,
          number: summary.number,
          lang: locale,
        });
        const res = await placeMathaticProblem({
          controller,
          client,
          uploadImage,
          detail: full,
          locale,
          part: "problem",
          targetMode,
        });
        if (res.ok) onClose();
      } catch (error) {
        if (!isAbortError(error)) {
          controller.showToast(
            error instanceof Error ? error.message : "Could not load problem from Mathatic",
            "error",
          );
        }
      } finally {
        setPlacing(false);
      }
    },
    [client, controller, locale, onClose, placing, uploadImage],
  );

  const toggleTopic = (topic: MathaticTopic) => {
    setSearchTopics((prev) =>
      prev.includes(topic) ? prev.filter((t) => t !== topic) : [...prev, topic],
    );
    setSearchPage(1);
  };

  const years = meta?.years ?? [];
  const quickYears = years.slice(0, QUICK_YEAR_COUNT);
  const olderYears = years.slice(QUICK_YEAR_COUNT);
  const listItems = mode === "papers" ? paperProblems : searchResults;
  const searchLoading = searchState.status === "loading";
  const listLoading =
    mode === "papers"
      ? (metaState.status === "loading" || sittingsState.status === "loading" || paperState.status === "loading")
      : searchLoading;
  const metaError = metaState.status === "error" ? metaState.error : null;
  const paperError =
    paperState.status === "error"
      ? paperState.error
      : sittingsState.status === "error"
        ? sittingsState.error
        : null;
  const searchError = searchState.status === "error" ? searchState.error : null;
  const listError = metaError ?? (mode === "papers" ? paperError : searchError);
  const defaultPlaceMode: MathaticPlacementMode = activePageHasContent ? "new" : "current";

  return (
    <Dialog.Root open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Backdrop {...stylex.props(styles.backdrop)} />
        <Dialog.Popup {...stylex.props(styles.dialog)}>
          {/* Header */}
          <div {...stylex.props(styles.header)}>
            <div {...stylex.props(styles.titleGroup)}>
              <BookOpen size={17} {...stylex.props(styles.titleIcon)} />
              <Dialog.Title {...stylex.props(styles.title)}>BDMO Problem Archive</Dialog.Title>
            </div>

            <div {...stylex.props(styles.headerActions)}>
              <div role="tablist" aria-label="Picker mode" {...stylex.props(styles.segmented)}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === "papers"}
                  {...stylex.props(styles.segBtn, mode === "papers" && styles.segBtnActive)}
                  onClick={() => setMode("papers")}
                >
                  <Layers size={13} />
                  <span>Papers</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === "search"}
                  {...stylex.props(styles.segBtn, mode === "search" && styles.segBtnActive)}
                  onClick={() => setMode("search")}
                >
                  <Search size={13} />
                  <span>Search</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === "random"}
                  {...stylex.props(styles.segBtn, mode === "random" && styles.segBtnActive)}
                  onClick={() => setMode("random")}
                >
                  <Shuffle size={13} />
                  <span>Random</span>
                </button>
              </div>

              <div role="group" aria-label="Problem language" {...stylex.props(styles.segmented)}>
                <button
                  type="button"
                  aria-pressed={locale === "en"}
                  {...stylex.props(styles.segBtn, locale === "en" && styles.segBtnActive)}
                  onClick={() => handleLocaleChange("en")}
                >
                  EN
                </button>
                <button
                  type="button"
                  aria-pressed={locale === "bn"}
                  {...stylex.props(styles.segBtn, locale === "bn" && styles.segBtnActive)}
                  onClick={() => handleLocaleChange("bn")}
                >
                  বাংলা
                </button>
              </div>

              <Dialog.Close {...stylex.props(styles.iconBtn)} aria-label="Close">
                <X size={16} />
              </Dialog.Close>
            </div>
          </div>

          {/* Mode-specific controls */}
          {mode === "papers" && (
            <div {...stylex.props(styles.filterBar)}>
              {/* Year + Category */}
              <div {...stylex.props(styles.row)}>
                <div {...stylex.props(styles.chipGroup)} role="group" aria-label="Year">
                  {quickYears.map((y) => (
                    <button
                      key={y}
                      type="button"
                      aria-pressed={selectedYear === y}
                      {...stylex.props(styles.chip, selectedYear === y && styles.chipActive)}
                      onClick={() => {
                        setSelectedYear(y);
                        setSelectedSittingKey(null);
                      }}
                    >
                      {formatMathaticNumber(y, locale)}
                    </button>
                  ))}
                  {olderYears.length > 0 && (
                    <select
                      aria-label="Older years"
                      {...stylex.props(styles.select)}
                      value={selectedYear && olderYears.includes(selectedYear) ? String(selectedYear) : ""}
                      onChange={(e) => {
                        const y = Number(e.target.value);
                        if (Number.isInteger(y) && y > 0) {
                          setSelectedYear(y);
                          setSelectedSittingKey(null);
                        }
                      }}
                    >
                      <option value="">Earlier…</option>
                      {olderYears.map((y) => (
                        <option key={y} value={y}>
                          {formatMathaticNumber(y, locale)}
                        </option>
                      ))}
                    </select>
                  )}
                </div>

                <div
                  {...stylex.props(styles.chipGroup, styles.pushRight)}
                  role="group"
                  aria-label="Category"
                >
                  {MATHATIC_CATEGORIES.map((cat) => {
                    const available =
                      !activeSitting || activeSitting.papers.some((p) => p.category === cat);
                    return (
                      <button
                        key={cat}
                        type="button"
                        aria-pressed={selectedCategory === cat}
                        {...stylex.props(
                          styles.chip,
                          selectedCategory === cat && styles.chipActive,
                          !available && styles.chipMuted,
                        )}
                        onClick={() => handleCategoryChange(cat)}
                      >
                        {MATHATIC_CATEGORY_LABELS[locale][cat]}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Sitting selector for the chosen year */}
              {sittings.length > 0 && (
                <div {...stylex.props(styles.chipGroup)} role="group" aria-label="Round and sitting">
                  {sittings.map((sitting) => {
                    const isActive = activeSitting?.key === sitting.key;
                    const hasCategory = sitting.papers.some((p) => p.category === selectedCategory);
                    return (
                      <button
                        key={sitting.key}
                        type="button"
                        aria-pressed={isActive}
                        {...stylex.props(
                          styles.chip,
                          isActive && styles.chipActive,
                          !hasCategory && !isActive && styles.chipMuted,
                        )}
                        onClick={() => setSelectedSittingKey(sitting.key)}
                      >
                        {sitting.label[locale] || sitting.label.en}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {(mode === "search" || mode === "random") && (
            <div {...stylex.props(styles.filterBar)}>
              <div {...stylex.props(styles.row)}>
                {mode === "search" && (
                  <input
                    {...stylex.props(styles.input)}
                    value={searchText}
                    placeholder='Search text or e.g. "2024 junior geometry"…'
                    onChange={(e) => setSearchText(e.target.value)}
                  />
                )}
                <select
                  aria-label="Category"
                  {...stylex.props(styles.select)}
                  value={searchCategory}
                  onChange={(e) => {
                    setSearchCategory(e.target.value as MathaticCategory | "all");
                    setSearchPage(1);
                  }}
                >
                  <option value="all">All categories</option>
                  {MATHATIC_CATEGORIES.map((c) => (
                    <option key={c} value={c}>{MATHATIC_CATEGORY_LABELS[locale][c]}</option>
                  ))}
                </select>
                <select
                  aria-label="Round"
                  {...stylex.props(styles.select)}
                  value={searchRound}
                  onChange={(e) => {
                    setSearchRound(e.target.value as MathaticRound | "");
                    setSearchPage(1);
                  }}
                >
                  <option value="">All rounds</option>
                  {MATHATIC_ROUNDS.map((r) => (
                    <option key={r} value={r}>{MATHATIC_ROUND_LABELS[locale][r]}</option>
                  ))}
                </select>
                <select
                  aria-label="Year"
                  {...stylex.props(styles.select)}
                  value={searchYear}
                  onChange={(e) => {
                    setSearchYear(e.target.value ? Number(e.target.value) : "");
                    setSearchPage(1);
                  }}
                >
                  <option value="">All years</option>
                  {years.map((y) => (
                    <option key={y} value={y}>{formatMathaticNumber(y, locale)}</option>
                  ))}
                </select>
                {mode === "random" && (
                  <button
                    type="button"
                    {...stylex.props(styles.btn, styles.primaryBtn)}
                    onClick={() => setRandomRollSeed((s) => s + 1)}
                    disabled={previewLoading}
                  >
                    <Shuffle size={13} />
                    <span>Roll another</span>
                  </button>
                )}
              </div>

              <div {...stylex.props(styles.row)}>
                <div {...stylex.props(styles.chipGroup)}>
                  {MATHATIC_TOPICS.map((topic) => {
                    const active = searchTopics.includes(topic);
                    return (
                      <button
                        key={topic}
                        type="button"
                        aria-pressed={active}
                        {...stylex.props(styles.chip, active && styles.chipActive)}
                        onClick={() => toggleTopic(topic)}
                      >
                        {formatMathaticTopicLabel(topic, locale)}
                      </button>
                    );
                  })}
                </div>
                <div {...stylex.props(styles.row, styles.pushRight)}>
                  <label {...stylex.props(styles.toggleLabel)}>
                    <input
                      type="checkbox"
                      checked={withAnswer}
                      onChange={(e) => {
                        setWithAnswer(e.target.checked);
                        setSearchPage(1);
                      }}
                    />
                    Has answer
                  </label>
                  <label {...stylex.props(styles.toggleLabel)}>
                    <input
                      type="checkbox"
                      checked={withSolution}
                      onChange={(e) => {
                        setWithSolution(e.target.checked);
                        setSearchPage(1);
                      }}
                    />
                    Has solution
                  </label>
                </div>
              </div>
            </div>
          )}

          {/* Main content body */}
          <div {...stylex.props(styles.body, mode === "random" && styles.bodySingle)}>
            {/* Problem list (Papers & Search modes) */}
            {mode !== "random" && (
              <div {...stylex.props(styles.listPane)}>
                <div {...stylex.props(styles.listHeader)}>
                  <span>
                    {mode === "papers"
                      ? activePaper
                        ? `${formatMathaticPaperLabel(activePaper, locale)} (${paperProblems.length})`
                        : selectedYear
                          ? `BDMO ${formatMathaticNumber(selectedYear, locale)}`
                          : "Select a paper"
                      : `${searchTotal} matching problem${searchTotal === 1 ? "" : "s"}`}
                  </span>
                  {listLoading && <Loader2 size={13} />}
                </div>

                <div {...stylex.props(styles.listScroll)}>
                  {listError && <div {...stylex.props(styles.errorBanner)}>{listError}</div>}

                  {!listLoading && !listError && listItems.length === 0 && (
                    <div {...stylex.props(styles.emptyState)}>
                      {mode === "papers"
                        ? "No problems found for this sitting and category."
                        : "No problems matched these filters. Try broadening your search."}
                    </div>
                  )}

                  {listItems.map((item) => {
                    const isSelected = selectedSummary?.problemId === item.problemId
                      && selectedSummary.paper.id === item.paper.id
                      && selectedSummary.number === item.number;
                    const isPlaced = placedIds.has(item.problemId);
                    const rowTitle =
                      mode === "papers"
                        ? `Problem #${formatMathaticNumber(item.number, locale)}`
                        : formatMathaticProblemHeader(item.paper, item.number, locale);

                    return (
                      <div
                        key={`${item.paper.id}:${item.number}:${item.problemId}`}
                        role="button"
                        tabIndex={0}
                        {...stylex.props(styles.problemRow, isSelected && styles.problemRowSelected)}
                        onClick={() => setSelectedSummary(item)}
                        onKeyDown={(e) => {
                          if (e.target !== e.currentTarget) return;
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            setSelectedSummary(item);
                          }
                        }}
                      >
                        <div {...stylex.props(styles.problemRowTop)}>
                          <span {...stylex.props(styles.problemNum)}>{rowTitle}</span>
                          <div {...stylex.props(styles.badges)}>
                            {isPlaced && (
                              <span {...stylex.props(styles.badge, styles.badgePlaced)}>
                                <Check size={10} /> On board
                              </span>
                            )}
                            {item.hasAnswer && <span {...stylex.props(styles.badge)}>Ans</span>}
                            {item.hasSolution && <span {...stylex.props(styles.badge)}>Sol</span>}
                            <button
                              type="button"
                              title={defaultPlaceMode === "new" ? "Insert on a new page" : "Insert on this page"}
                              {...stylex.props(styles.quickAddBtn)}
                              disabled={placing}
                              onClick={(e) => {
                                e.stopPropagation();
                                void quickPlaceSummary(item, defaultPlaceMode);
                              }}
                            >
                              <Plus size={11} />
                              <span>Insert</span>
                            </button>
                          </div>
                        </div>
                        <MathaticHtmlPreview html={item.statementHtml} compact />
                        {item.topics.length > 0 && (
                          <div {...stylex.props(styles.badges)}>
                            {item.topics.slice(0, 3).map((t) => (
                              <span key={t} {...stylex.props(styles.badge)}>
                                {formatMathaticTopicLabel(t, locale)}
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>

                {mode === "search" && searchTotalPages > 1 && (
                  <div {...stylex.props(styles.pagination)}>
                    <button
                      type="button"
                      {...stylex.props(styles.btn, searchPage <= 1 && styles.btnDisabled)}
                      disabled={searchPage <= 1 || searchLoading}
                      onClick={() => setSearchPage((p) => Math.max(1, p - 1))}
                    >
                      <ChevronLeft size={14} />
                      <span>Prev</span>
                    </button>
                    <span>
                      Page {searchPage} / {searchTotalPages}
                    </span>
                    <button
                      type="button"
                      {...stylex.props(styles.btn, searchPage >= searchTotalPages && styles.btnDisabled)}
                      disabled={searchPage >= searchTotalPages || searchLoading}
                      onClick={() => setSearchPage((p) => Math.min(searchTotalPages, p + 1))}
                    >
                      <span>Next</span>
                      <ChevronRight size={14} />
                    </button>
                  </div>
                )}
              </div>
            )}

            {/* Preview & placement pane */}
            <div {...stylex.props(styles.previewPane)}>
              <div {...stylex.props(styles.previewScroll)}>
                {previewLoading && (
                  <div {...stylex.props(styles.emptyState)}>
                    <Loader2 size={18} />
                    <span>Loading problem…</span>
                  </div>
                )}

                {!previewLoading && previewError && (
                  <div {...stylex.props(styles.errorBanner)}>{previewError}</div>
                )}

                {!previewLoading && !previewError && !detail && (
                  <div {...stylex.props(styles.emptyState)}>
                    Select a problem to preview its full statement and diagrams.
                  </div>
                )}

                {!previewLoading && detail && (
                  <>
                    <div {...stylex.props(styles.problemRowTop)}>
                      <h3 {...stylex.props(styles.previewTitle)}>
                        {formatMathaticProblemHeader(detail.paper, detail.number, locale)}
                      </h3>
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

                    <div {...stylex.props(styles.badges)}>
                      {placedIds.has(detail.problemId) && (
                        <span {...stylex.props(styles.badge, styles.badgePlaced)}>
                          <Check size={10} /> Already on board
                        </span>
                      )}
                      {detail.topics.map((t) => (
                        <span key={t} {...stylex.props(styles.badge)}>
                          {formatMathaticTopicLabel(t, locale)}
                        </span>
                      ))}
                      {detail.figures.length > 0 && (
                        <span {...stylex.props(styles.badge)}>
                          <ImageIcon size={10} /> {detail.figures.length} diagram
                          {detail.figures.length === 1 ? "" : "s"}
                        </span>
                      )}
                      {detail.figureMissing && (
                        <span {...stylex.props(styles.badge, styles.badgeWarn)}>
                          Diagram unavailable
                        </span>
                      )}
                      {detail.hasAnswer && <span {...stylex.props(styles.badge)}>Answer</span>}
                      {detail.hasSolution && <span {...stylex.props(styles.badge)}>Solution</span>}
                    </div>

                    {detail.fallback && (
                      <div {...stylex.props(styles.fallbackHint)}>
                        Not available in {locale === "bn" ? "বাংলা" : "English"} — showing{" "}
                        {detail.lang === "bn" ? "বাংলা" : "English"}.
                      </div>
                    )}

                    <MathaticHtmlPreview html={detail.statementHtml} />

                    {detail.figures.length > 0 && (
                      <MathaticFiguresStrip figures={detail.figures} client={client} />
                    )}

                    {detail.noteHtml && (
                      <div {...stylex.props(styles.previewNote)}>
                        <MathaticHtmlPreview html={detail.noteHtml} />
                      </div>
                    )}
                  </>
                )}
              </div>

              {/* Placement footer */}
              <div {...stylex.props(styles.previewFooter)}>
                <div {...stylex.props(styles.row, styles.pushRight)}>
                  <button
                    type="button"
                    {...stylex.props(
                      styles.btn,
                      !activePageHasContent && styles.primaryBtn,
                      (!detail || placing) && styles.btnDisabled,
                    )}
                    disabled={!detail || placing}
                    onClick={() => {
                      if (detail) void placeDetail(detail, "current");
                    }}
                  >
                    <Plus size={14} />
                    <span>{activePageHasContent ? "Place on this page" : "Place on page"}</span>
                  </button>
                  <button
                    type="button"
                    {...stylex.props(
                      styles.btn,
                      activePageHasContent && styles.primaryBtn,
                      (!detail || placing) && styles.btnDisabled,
                    )}
                    disabled={!detail || placing}
                    onClick={() => {
                      if (detail) void placeDetail(detail, "new");
                    }}
                  >
                    <FilePlus2 size={14} />
                    <span>Place on new page</span>
                  </button>
                </div>
              </div>
            </div>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
