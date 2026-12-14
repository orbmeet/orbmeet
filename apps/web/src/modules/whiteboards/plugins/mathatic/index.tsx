import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Dialog } from "@base-ui/react/dialog";
import { Popover } from "@base-ui/react/popover";
import type { BoardElement, PageRecord } from "@orbmeet/whiteboard-core/document";
import { plainTextToRichText } from "@orbmeet/whiteboard-core/math";
import type { BoardController, BoardPlugin } from "@orbmeet/whiteboard-client/react";
import * as stylex from "@stylexjs/stylex";
import { BookOpen, Eye, Search, Shuffle, X } from "lucide-react";
import {
  MATHATIC_API_PREFIX,
  MATHATIC_CATEGORIES,
  MATHATIC_CATEGORY_LABELS,
  MATHATIC_ROUND_LABELS,
  type MathaticCategory,
  type MathaticLocale,
  type MathaticProblemSummary,
} from "./contract";

const styles = stylex.create({
  backdrop: {
    position: "fixed",
    inset: 0,
    backgroundColor: "rgba(15, 23, 42, 0.45)",
    zIndex: 60,
  },
  dialog: {
    position: "fixed",
    top: "50%",
    left: "50%",
    transform: "translate(-50%, -50%)",
    width: "min(760px, calc(100vw - 32px))",
    maxHeight: "min(640px, calc(100vh - 48px))",
    display: "flex",
    flexDirection: "column",
    borderRadius: 14,
    backgroundColor: "#ffffff",
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "rgba(15, 23, 42, 0.12)",
    boxShadow: "0 20px 50px rgba(15, 23, 42, 0.25)",
    zIndex: 61,
    overflow: "hidden",
  },
  header: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    paddingBlock: 12,
    paddingInline: 16,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: "#e2e8f0",
  },
  title: {
    margin: 0,
    fontSize: 16,
    fontWeight: 600,
    color: "#0f172a",
  },
  controls: {
    display: "flex",
    flexWrap: "wrap",
    gap: 8,
    paddingBlock: 10,
    paddingInline: 16,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: "#f1f5f9",
  },
  input: {
    flex: "1",
    minWidth: 180,
    height: 34,
    paddingInline: 10,
    borderRadius: 8,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "#cbd5e1",
    fontSize: 13,
  },
  select: {
    height: 34,
    paddingInline: 8,
    borderRadius: 8,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "#cbd5e1",
    backgroundColor: "#ffffff",
    fontSize: 13,
  },
  btn: {
    display: "inline-flex",
    alignItems: "center",
    gap: 5,
    height: 34,
    paddingInline: 12,
    borderRadius: 8,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "#cbd5e1",
    backgroundColor: "#f8fafc",
    color: "#0f172a",
    fontSize: 13,
    fontWeight: 500,
    cursor: "pointer",
  },
  primaryBtn: {
    backgroundColor: "#1d4ed8",
    borderColor: "#1d4ed8",
    color: "#ffffff",
  },
  list: {
    flex: "1",
    overflowY: "auto",
    paddingBlock: 12,
    paddingInline: 16,
    display: "flex",
    flexDirection: "column",
    gap: 10,
  },
  card: {
    display: "flex",
    flexDirection: "column",
    gap: 8,
    paddingBlock: 12,
    paddingInline: 14,
    borderRadius: 10,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "#e2e8f0",
    backgroundColor: "#ffffff",
  },
  metaRow: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    fontSize: 12,
    fontWeight: 600,
    color: "#475569",
  },
  statement: {
    fontSize: 14,
    lineHeight: 1.5,
    color: "#0f172a",
  },
  pill: {
    display: "inline-flex",
    alignItems: "center",
    gap: 6,
    height: 36,
    paddingInline: 12,
    borderRadius: 999,
    backgroundColor: "rgba(255, 255, 255, 0.95)",
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "rgba(15, 23, 42, 0.1)",
    boxShadow: "0 2px 10px rgba(15, 23, 42, 0.08)",
    fontSize: 12,
    fontWeight: 600,
    color: "#1e3a8a",
    cursor: "pointer",
  },
  popover: {
    maxWidth: 420,
    maxHeight: 380,
    overflowY: "auto",
    paddingBlock: 12,
    paddingInline: 14,
    borderRadius: 12,
    backgroundColor: "#ffffff",
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "rgba(15, 23, 42, 0.12)",
    boxShadow: "0 10px 30px rgba(15, 23, 42, 0.18)",
    fontSize: 13,
    lineHeight: 1.5,
    color: "#0f172a",
    zIndex: 55,
  },
  watermark: {
    position: "absolute",
    top: 10,
    right: 14,
    fontSize: 11,
    fontWeight: 600,
    letterSpacing: "0.04em",
    color: "rgba(30, 58, 138, 0.38)",
    textTransform: "uppercase",
  },
});

type MathaticMeta = {
  problemId: string;
  label: string;
  answerText?: string;
  solutionText?: string;
};

function htmlToPlainText(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .trim();
}

function readMathaticMeta(elements: readonly BoardElement[]): MathaticMeta | null {
  for (const el of elements) {
    const m = el.meta?.mathatic as MathaticMeta | undefined;
    if (m && typeof m.problemId === "string") return m;
  }
  return null;
}

function MathaticPickerDialog({
  open,
  onClose,
  getToken,
  controller,
}: {
  open: boolean;
  onClose: () => void;
  getToken: () => string;
  controller: BoardController;
}) {
  const [locale, setLocale] = useState<MathaticLocale>("en");
  const [category, setCategory] = useState<MathaticCategory | "">("");
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [problems, setProblems] = useState<MathaticProblemSummary[]>([]);
  const [loading, setLoading] = useState(false);

  const getTokenRef = useRef(getToken);
  useEffect(() => {
    getTokenRef.current = getToken;
  }, [getToken]);
  const abortRef = useRef<AbortController | null>(null);
  const requestSeqRef = useRef(0);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(query.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [query]);

  const fetchProblems = useCallback(async (mode: "search" | "random", searchText?: string) => {
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    const seq = ++requestSeqRef.current;
    setLoading(true);
    try {
      const params = new URLSearchParams({ lang: locale });
      if (category) params.set("category", category);
      const q = (searchText ?? debouncedQuery).trim();
      if (q && mode === "search") params.set("q", q);
      const endpoint = mode === "random" ? "bdmo/random" : "bdmo/search";
      const res = await fetch(`${MATHATIC_API_PREFIX}/${endpoint}?${params.toString()}`, {
        headers: { Authorization: `Bearer ${getTokenRef.current()}` },
        signal: ac.signal,
      });
      if (!res.ok) throw new Error(`Mathatic returned ${res.status}`);
      const data = await res.json<{ problems?: MathaticProblemSummary[]; problem?: MathaticProblemSummary }>();
      if (seq !== requestSeqRef.current) return;
      setProblems(data.problems ?? (data.problem ? [data.problem] : []));
    } catch (error) {
      if (ac.signal.aborted || seq !== requestSeqRef.current) return;
      controller.showToast(
        error instanceof Error ? error.message : "Could not load Mathatic problems",
        "error",
      );
    } finally {
      if (seq === requestSeqRef.current) {
        setLoading(false);
      }
    }
  }, [category, controller, debouncedQuery, locale]);

  useEffect(() => {
    if (open) {
      void fetchProblems("search", debouncedQuery);
    } else {
      abortRef.current?.abort();
      abortRef.current = null;
    }
    return () => {
      abortRef.current?.abort();
    };
  }, [open, fetchProblems, debouncedQuery]);

  const placeProblem = (problem: MathaticProblemSummary) => {
    const pageId = controller.ui.activePageId;
    const label = `BDMO ${problem.year} · ${MATHATIC_CATEGORY_LABELS[locale][problem.category]} · ${MATHATIC_ROUND_LABELS[locale][problem.round]} #${problem.problemNumber}`;
    const body = `${label}\n\n${htmlToPlainText(problem.statementHtml)}`;
    const id = `mathatic_${crypto.randomUUID().slice(0, 10)}`;
    const meta: MathaticMeta = {
      problemId: problem.id,
      label,
      ...(problem.answerHtml ? { answerText: htmlToPlainText(problem.answerHtml) } : {}),
      ...(problem.solutionHtml ? { solutionText: htmlToPlainText(problem.solutionHtml) } : {}),
    };

    const inserted = controller.insertElements([
      {
        id,
        type: "text",
        pageId,
        zIndex: controller.topZIndex(pageId),
        x: 64,
        y: 56,
        w: 960,
        h: 160,
        rotation: 0,
        locked: false,
        content: plainTextToRichText(body),
        color: "#0f172a",
        fontSize: 20,
        align: "left",
        autoHeight: true,
        meta: { mathatic: meta },
      },
    ]);
    if (!inserted) {
      controller.showToast("Could not place problem on the board", "error");
      return;
    }
    controller.select([id]);
    onClose();
  };

  return (
    <Dialog.Root open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Backdrop {...stylex.props(styles.backdrop)} />
        <Dialog.Popup {...stylex.props(styles.dialog)}>
          <div {...stylex.props(styles.header)}>
            <Dialog.Title {...stylex.props(styles.title)}>Mathatic Problem Archive</Dialog.Title>
            <Dialog.Close {...stylex.props(styles.btn)} aria-label="Close">
              <X size={15} />
            </Dialog.Close>
          </div>
          <div {...stylex.props(styles.controls)}>
            <input
              {...stylex.props(styles.input)}
              value={query}
              placeholder="Search Olympiad problems…"
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void fetchProblems("search", query);
              }}
            />
            <select
              {...stylex.props(styles.select)}
              value={category}
              onChange={(e) => setCategory(e.target.value as MathaticCategory | "")}
            >
              <option value="">All levels</option>
              {MATHATIC_CATEGORIES.map((c) => (
                <option key={c} value={c}>{MATHATIC_CATEGORY_LABELS[locale][c]}</option>
              ))}
            </select>
            <select
              {...stylex.props(styles.select)}
              value={locale}
              onChange={(e) => setLocale(e.target.value as MathaticLocale)}
            >
              <option value="en">EN</option>
              <option value="bn">বাংলা</option>
            </select>
            <button type="button" {...stylex.props(styles.btn)} onClick={() => void fetchProblems("search", query)}>
              <Search size={14} />
              <span>Search</span>
            </button>
            <button type="button" {...stylex.props(styles.btn)} onClick={() => void fetchProblems("random")}>
              <Shuffle size={14} />
              <span>Random</span>
            </button>
          </div>
          <div {...stylex.props(styles.list)}>
            {loading && <div {...stylex.props(styles.metaRow)}>Loading problems…</div>}
            {!loading && problems.length === 0 && (
              <div {...stylex.props(styles.metaRow)}>No problems matched. Try searching or picking Random.</div>
            )}
            {problems.map((problem) => (
              <div key={problem.id} {...stylex.props(styles.card)}>
                <div {...stylex.props(styles.metaRow)}>
                  <span>
                    BDMO {problem.year} · {MATHATIC_CATEGORY_LABELS[locale][problem.category]} ·{" "}
                    {MATHATIC_ROUND_LABELS[locale][problem.round]} #{problem.problemNumber}
                  </span>
                  <button
                    type="button"
                    {...stylex.props(styles.btn, styles.primaryBtn)}
                    onClick={() => placeProblem(problem)}
                  >
                    Place on page
                  </button>
                </div>
                <div {...stylex.props(styles.statement)}>{htmlToPlainText(problem.statementHtml)}</div>
              </div>
            ))}
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function MathaticPagePill({ controller }: { controller: BoardController }) {
  const activePageId = controller.ui.activePageId;
  const pageElementsList = useMemo(
    () => Object.values(controller.document.elements).filter((el) => el.pageId === activePageId),
    [controller.document.elements, activePageId],
  );
  const meta = readMathaticMeta(pageElementsList);
  if (!meta) return null;

  return (
    <Popover.Root>
      <Popover.Trigger {...stylex.props(styles.pill)}>
        <Eye size={14} />
        <span>{meta.label}</span>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner side="bottom" sideOffset={8}>
          <Popover.Popup {...stylex.props(styles.popover)}>
            {meta.answerText && (
              <div style={{ marginBottom: 8 }}>
                <strong>Answer:</strong> {meta.answerText}
              </div>
            )}
            {meta.solutionText && (
              <div>
                <strong>Solution:</strong>
                <div style={{ whiteSpace: "pre-wrap", marginTop: 4 }}>{meta.solutionText}</div>
              </div>
            )}
            {!meta.answerText && !meta.solutionText && (
              <div>No solution stored for this problem.</div>
            )}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

/**
 * Clean, completely decoupled Mathatic plugin — replaces 5,664 LOC that used to
 * live inside `@orbmeet/whiteboard-client` and leak into `WhiteboardPageShapeUtil`.
 */
export function useMathaticPlugin(getToken: () => string, enabled: boolean): BoardPlugin | null {
  const [open, setOpen] = useState(false);
  const getTokenRef = useRef(getToken);
  useEffect(() => {
    getTokenRef.current = getToken;
  }, [getToken]);
  const stableGetToken = useCallback(() => getTokenRef.current(), []);

  return useMemo<BoardPlugin | null>(() => {
    if (!enabled) return null;
    return {
      id: "mathatic",
      insertActions: [
        {
          id: "mathatic-picker",
          label: "Mathatic problem",
          icon: <BookOpen size={15} />,
          onSelect: () => setOpen(true),
        },
      ],
      topBarSlot: (controller) => <MathaticPagePill controller={controller} />,
      pageDecorations: [
        {
          id: "mathatic-watermark",
          render: (_page: PageRecord, elements: readonly BoardElement[]) =>
            readMathaticMeta(elements) ? <span {...stylex.props(styles.watermark)}>Mathatic</span> : null,
        },
      ],
      overlaySlot: (controller) => (
        <MathaticPickerDialog
          open={open}
          onClose={() => setOpen(false)}
          getToken={stableGetToken}
          controller={controller}
        />
      ),
    };
  }, [enabled, open, stableGetToken]);
}
