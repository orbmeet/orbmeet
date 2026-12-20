import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Popover } from "@base-ui/react/popover";
import type { BoardController } from "@orbmeet/whiteboard-client/react";
import { accent, border, danger, ink, surface } from "@orbmeet/ui/tokens/colors.stylex";
import { zIndex } from "@orbmeet/ui/tokens/layers.stylex";
import { radii } from "@orbmeet/ui/tokens/radii.stylex";
import { shadows } from "@orbmeet/ui/tokens/shadows.stylex";
import { space } from "@orbmeet/ui/tokens/space.stylex";
import { leading, text, weight } from "@orbmeet/ui/tokens/typography.stylex";
import * as stylex from "@stylexjs/stylex";
import {
  ArrowRight,
  BookOpen,
  ExternalLink,
  Eye,
  EyeOff,
  Loader2,
  Play,
  Plus,
} from "lucide-react";
import { isAbortError, type MathaticClient } from "./client";
import {
  formatMathaticNumber,
  type MathaticProblemDetail,
} from "./contract";
import { MathaticFiguresStrip, MathaticHtmlPreview } from "./html-preview";
import { readMathaticPageMeta } from "./meta";
import type { MathaticInitialPaper } from "./picker-dialog";
import { placeMathaticProblem, type MathaticUploadImageFn } from "./place";

const styles = stylex.create({
  pill: {
    display: "inline-flex",
    alignItems: "center",
    gap: space.s1_5,
    height: 32,
    maxWidth: "18rem",
    paddingInline: space.s3,
    borderRadius: radii.pill,
    backgroundColor: surface.raised,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: border.base,
    boxShadow: shadows.hairline,
    fontSize: text.xs,
    lineHeight: leading.xs,
    fontWeight: weight.semibold,
    color: accent.a700,
    cursor: "pointer",
  },
  pillText: {
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  popover: {
    width: "min(28rem, calc(100vw - 1.5rem))",
    maxHeight: "min(30rem, calc(100dvh - 5rem))",
    overflowY: "auto",
    display: "flex",
    flexDirection: "column",
    gap: space.s3,
    paddingBlock: space.s3,
    paddingInline: space.s4,
    borderRadius: radii.card,
    backgroundColor: surface.raised,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: border.subtle,
    boxShadow: shadows.popover,
    color: ink.strong,
    zIndex: zIndex.popover,
  },
  header: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.s2,
  },
  title: {
    margin: 0,
    fontSize: text.sm,
    lineHeight: leading.sm,
    fontWeight: weight.semibold,
    color: ink.strong,
  },
  extLink: {
    display: "inline-flex",
    alignItems: "center",
    gap: 4,
    fontSize: text.xs,
    color: ink.muted,
    textDecoration: "none",
    flexShrink: 0,
  },
  section: {
    display: "flex",
    flexDirection: "column",
    gap: space.s2,
    paddingBlock: space.s2_5,
    paddingInline: space.s3,
    borderRadius: radii.control,
    backgroundColor: surface.sunken,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: border.subtle,
  },
  sectionHeader: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.s2,
    fontSize: text.xs,
    fontWeight: weight.semibold,
    color: ink.body,
  },
  actions: {
    display: "flex",
    alignItems: "center",
    gap: space.s2,
    flexWrap: "wrap",
  },
  btn: {
    display: "inline-flex",
    alignItems: "center",
    gap: space.s1,
    height: 30,
    paddingInline: space.s2_5,
    borderRadius: radii.control,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: border.base,
    backgroundColor: surface.raised,
    color: ink.strong,
    fontSize: text.xs,
    lineHeight: leading.xs,
    fontWeight: weight.medium,
    cursor: "pointer",
  },
  primaryBtn: {
    backgroundColor: accent.a600,
    borderColor: accent.a600,
    color: ink.onAccent,
  },
  miniBtn: {
    display: "inline-flex",
    alignItems: "center",
    gap: 4,
    height: 24,
    paddingInline: space.s2,
    borderRadius: radii.pill,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: border.base,
    backgroundColor: surface.raised,
    color: ink.strong,
    fontSize: "0.6875rem",
    fontWeight: weight.medium,
    cursor: "pointer",
  },
  popoverWide: {
    width: "min(38rem, calc(100vw - 1.5rem))",
    maxHeight: "min(44rem, calc(100dvh - 5rem))",
  },
  diagramFrame: (height: number) => ({
    width: "100%",
    height,
    borderWidth: 0,
    borderRadius: radii.control,
    backgroundColor: "transparent",
    display: "block",
  }),
  muted: {
    fontSize: text.xs,
    lineHeight: leading.sm,
    color: ink.muted,
  },
  error: {
    fontSize: text.xs,
    lineHeight: leading.sm,
    color: danger.d700,
  },
});

export interface MathaticPagePillProps {
  controller: BoardController;
  client: MathaticClient;
  uploadImage?: MathaticUploadImageFn;
  onOpenPaper: (paper: MathaticInitialPaper) => void;
}

export function MathaticPagePill({
  controller,
  client,
  uploadImage,
  onOpenPaper,
}: MathaticPagePillProps) {
  const activePageId = controller.ui.activePageId;
  const pageElementsList = useMemo(
    () => Object.values(controller.document.elements).filter((el) => el.pageId === activePageId),
    [controller.document.elements, activePageId],
  );
  const meta = useMemo(() => readMathaticPageMeta(pageElementsList), [pageElementsList]);

  const [popoverOpen, setPopoverOpen] = useState(false);
  const [showAnswer, setShowAnswer] = useState(false);
  const [showSolution, setShowSolution] = useState(false);
  const [showInteractive, setShowInteractive] = useState(false);
  const [interactiveHtml, setInteractiveHtml] = useState<string | null>(null);
  const [interactiveHeight, setInteractiveHeight] = useState(440);
  const [loadingInteractive, setLoadingInteractive] = useState(false);
  const interactiveFrameRef = useRef<HTMLIFrameElement | null>(null);
  const [detail, setDetail] = useState<MathaticProblemDetail | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState(false);

  // Reset reveal state and abort any in-flight detail fetch whenever we move to a different problem.
  const problemKey = meta ? `${meta.problemId}:${meta.paperId ?? ""}:${meta.number ?? ""}:${meta.lang}` : null;
  const activeProblemKeyRef = useRef<string | null>(problemKey);
  const detailAbortRef = useRef<AbortController | null>(null);
  useEffect(() => {
    activeProblemKeyRef.current = problemKey;
    detailAbortRef.current?.abort();
    detailAbortRef.current = null;
    setShowAnswer(false);
    setShowSolution(false);
    setShowInteractive(false);
    setInteractiveHtml(null);
    setInteractiveHeight(440);
    setLoadingInteractive(false);
    setDetail(null);
    setDetailError(null);
    setLoadingDetail(false);
    return () => {
      detailAbortRef.current?.abort();
      detailAbortRef.current = null;
    };
  }, [problemKey]);

  const ensureDetail = useCallback(async (): Promise<MathaticProblemDetail | null> => {
    if (!meta || !problemKey) return null;
    if (detail && detail.problemId === meta.problemId) return detail;
    const requestedKey = problemKey;
    detailAbortRef.current?.abort();
    const ac = new AbortController();
    detailAbortRef.current = ac;
    setLoadingDetail(true);
    setDetailError(null);
    try {
      const loaded = await client.getProblem(
        {
          id: meta.problemId,
          paper: meta.paperId ?? undefined,
          number: meta.number ?? undefined,
          lang: meta.lang,
          includeAnswer: true,
          includeSolution: true,
        },
        ac.signal,
      );
      if (ac.signal.aborted || activeProblemKeyRef.current !== requestedKey) return null;
      setDetail(loaded);
      return loaded;
    } catch (error) {
      if (ac.signal.aborted || activeProblemKeyRef.current !== requestedKey) return null;
      if (!isAbortError(error)) {
        setDetailError(error instanceof Error ? error.message : "Could not load answer/solution");
      }
      return null;
    } finally {
      if (detailAbortRef.current === ac) {
        detailAbortRef.current = null;
        if (activeProblemKeyRef.current === requestedKey) {
          setLoadingDetail(false);
        }
      }
    }
  }, [client, detail, meta, problemKey]);

  const interactiveSrc =
    meta?.interactiveSrc ?? detail?.figures.find((f) => f.interactiveSrc)?.interactiveSrc ?? null;

  useEffect(() => {
    if (!showInteractive || !interactiveSrc) return;
    const onMessage = (e: MessageEvent) => {
      if (e.source !== interactiveFrameRef.current?.contentWindow) return;
      const d = e.data;
      if (d?.type === "mathatic-diagram-height" && typeof d.height === "number" && Number.isFinite(d.height)) {
        setInteractiveHeight(Math.max(240, Math.min(720, Math.ceil(d.height))));
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [showInteractive, interactiveSrc]);

  const handleToggleInteractive = async () => {
    if (showInteractive) {
      setShowInteractive(false);
      return;
    }
    if (!interactiveSrc) return;
    setShowInteractive(true);
    if (interactiveHtml) return;
    setLoadingInteractive(true);
    setDetailError(null);
    try {
      const html = await client.fetchInteractiveHtml(interactiveSrc);
      setInteractiveHtml(html);
    } catch (error) {
      if (!isAbortError(error)) {
        setDetailError(error instanceof Error ? error.message : "Could not load interactive diagram");
        setShowInteractive(false);
      }
    } finally {
      setLoadingInteractive(false);
    }
  };

  const handleToggleAnswer = async () => {
    if (showAnswer) {
      setShowAnswer(false);
      return;
    }
    const loaded = await ensureDetail();
    if (loaded) setShowAnswer(true);
  };

  const handleToggleSolution = async () => {
    if (showSolution) {
      setShowSolution(false);
      return;
    }
    const loaded = await ensureDetail();
    if (loaded) setShowSolution(true);
  };

  const handlePlacePart = async (part: "answer" | "solution") => {
    if (!meta || busyAction) return;
    setBusyAction(true);
    try {
      const loaded = await ensureDetail();
      if (!loaded) return;
      const res = await placeMathaticProblem({
        controller,
        client,
        uploadImage,
        detail: loaded,
        locale: meta.lang,
        part,
        targetMode: "current",
      });
      if (res.ok) setPopoverOpen(false);
    } finally {
      setBusyAction(false);
    }
  };

  const handlePlaceNextProblem = async () => {
    if (!meta?.paperId || meta.number === null || busyAction) return;
    setBusyAction(true);
    try {
      const nextNum = meta.number + 1;
      const nextDetail = await client.getProblem({
        paper: meta.paperId,
        number: nextNum,
        lang: meta.lang,
      });
      const res = await placeMathaticProblem({
        controller,
        client,
        uploadImage,
        detail: nextDetail,
        locale: meta.lang,
        part: "problem",
        targetMode: "new",
      });
      if (res.ok) setPopoverOpen(false);
    } catch (error) {
      if (!isAbortError(error)) {
        controller.showToast(
          error instanceof Error ? error.message : "No next problem in this paper",
          "info",
        );
      }
    } finally {
      setBusyAction(false);
    }
  };

  if (!meta) return null;

  return (
    <Popover.Root open={popoverOpen} onOpenChange={setPopoverOpen}>
      <Popover.Trigger {...stylex.props(styles.pill)} title={meta.label}>
        <BookOpen size={13} />
        <span {...stylex.props(styles.pillText)}>{meta.label}</span>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner
          data-orbmeet-portal-overlay=""
          data-orbmeet-layer="popover"
          side="bottom"
          align="start"
          sideOffset={8}
        >
          <Popover.Popup {...stylex.props(styles.popover, showInteractive && styles.popoverWide)}>
            <div {...stylex.props(styles.header)}>
              <h4 {...stylex.props(styles.title)}>{meta.label}</h4>
              {meta.url && (
                <a
                  href={meta.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  {...stylex.props(styles.extLink)}
                >
                  <span>Mathatic</span>
                  <ExternalLink size={12} />
                </a>
              )}
            </div>

            <div {...stylex.props(styles.actions)}>
              {interactiveSrc && (
                <button
                  type="button"
                  {...stylex.props(styles.btn, showInteractive && styles.primaryBtn)}
                  disabled={loadingInteractive}
                  onClick={() => void handleToggleInteractive()}
                >
                  <Play size={13} />
                  <span>{showInteractive ? "Hide interactive" : "Interactive"}</span>
                </button>
              )}
              {meta.hasAnswer && (
                <button
                  type="button"
                  {...stylex.props(styles.btn)}
                  disabled={loadingDetail}
                  onClick={() => void handleToggleAnswer()}
                >
                  {showAnswer ? <EyeOff size={13} /> : <Eye size={13} />}
                  <span>{showAnswer ? "Hide answer" : "Show answer"}</span>
                </button>
              )}
              {meta.hasSolution && (
                <button
                  type="button"
                  {...stylex.props(styles.btn)}
                  disabled={loadingDetail}
                  onClick={() => void handleToggleSolution()}
                >
                  {showSolution ? <EyeOff size={13} /> : <Eye size={13} />}
                  <span>{showSolution ? "Hide solution" : "Show solution"}</span>
                </button>
              )}
              {loadingDetail && <Loader2 size={14} />}
            </div>

            {!meta.hasAnswer && !meta.hasSolution && (
              <div {...stylex.props(styles.muted)}>No answer or solution stored for this problem yet.</div>
            )}

            {detailError && <div {...stylex.props(styles.error)}>{detailError}</div>}

            {showInteractive && (
              <div {...stylex.props(styles.section)}>
                {loadingInteractive || !interactiveHtml ? (
                  <div {...stylex.props(styles.muted)}>Loading interactive diagram…</div>
                ) : (
                  <iframe
                    ref={interactiveFrameRef}
                    sandbox="allow-scripts"
                    title={meta.label}
                    srcDoc={interactiveHtml}
                    {...stylex.props(styles.diagramFrame(interactiveHeight))}
                  />
                )}
              </div>
            )}

            {showAnswer && detail && (
              <div {...stylex.props(styles.section)}>
                <div {...stylex.props(styles.sectionHeader)}>
                  <span>Answer</span>
                  {controller.canMutate && detail.answerHtml && (
                    <button
                      type="button"
                      {...stylex.props(styles.miniBtn)}
                      disabled={busyAction}
                      onClick={() => void handlePlacePart("answer")}
                    >
                      <Plus size={11} />
                      <span>Place on board</span>
                    </button>
                  )}
                </div>
                {detail.answerHtml ? (
                  <MathaticHtmlPreview html={detail.answerHtml} />
                ) : (
                  <div {...stylex.props(styles.muted)}>No answer available.</div>
                )}
              </div>
            )}

            {showSolution && detail && (
              <div {...stylex.props(styles.section)}>
                <div {...stylex.props(styles.sectionHeader)}>
                  <span>Solution</span>
                  {controller.canMutate && detail.solutionHtml && (
                    <button
                      type="button"
                      {...stylex.props(styles.miniBtn)}
                      disabled={busyAction}
                      onClick={() => void handlePlacePart("solution")}
                    >
                      <Plus size={11} />
                      <span>Place on board</span>
                    </button>
                  )}
                </div>
                {detail.solutionHtml ? (
                  <>
                    <MathaticHtmlPreview html={detail.solutionHtml} />
                    {detail.solutionFigures.length > 0 && (
                      <MathaticFiguresStrip figures={detail.solutionFigures} client={client} />
                    )}
                  </>
                ) : (
                  <div {...stylex.props(styles.muted)}>No solution available.</div>
                )}
              </div>
            )}

            {controller.canMutate && meta.paperId && (
              <div {...stylex.props(styles.actions)}>
                {meta.number !== null && (
                  <button
                    type="button"
                    {...stylex.props(styles.btn, styles.primaryBtn)}
                    disabled={busyAction}
                    onClick={() => void handlePlaceNextProblem()}
                  >
                    <span>Next (#{formatMathaticNumber(meta.number + 1, meta.lang)}) on new page</span>
                    <ArrowRight size={13} />
                  </button>
                )}
                <button
                  type="button"
                  {...stylex.props(styles.btn)}
                  onClick={() => {
                    setPopoverOpen(false);
                    onOpenPaper({
                      paperId: meta.paperId,
                      year: meta.year,
                      category: meta.category,
                      lang: meta.lang,
                    });
                  }}
                >
                  <BookOpen size={13} />
                  <span>Browse paper</span>
                </button>
              </div>
            )}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
