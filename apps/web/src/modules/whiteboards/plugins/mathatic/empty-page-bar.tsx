import { useEffect, useMemo, useState } from "react";
import type { PageRecord } from "@orbmeet/whiteboard-core/document";
import type { BoardController } from "@orbmeet/whiteboard-client/react";
import { accent, border, ink, surface } from "@orbmeet/ui/tokens/colors.stylex";
import { radii } from "@orbmeet/ui/tokens/radii.stylex";
import { shadows } from "@orbmeet/ui/tokens/shadows.stylex";
import { space } from "@orbmeet/ui/tokens/space.stylex";
import { leading, text, weight } from "@orbmeet/ui/tokens/typography.stylex";
import * as stylex from "@stylexjs/stylex";
import { BookOpen, Loader2, Plus, X } from "lucide-react";
import { isAbortError, type MathaticClient } from "./client";
import {
  MATHATIC_CATEGORY_LABELS,
  formatMathaticNumber,
  type MathaticLocale,
  type MathaticProblemSummary,
} from "./contract";
import { getActiveMathaticPaper } from "./meta";
import type { MathaticInitialPaper } from "./picker-dialog";
import { writeStoredLocale } from "./picker-styles";
import { placeMathaticProblem, type MathaticUploadImageFn } from "./place";

const styles = stylex.create({
  strip: {
    display: "flex",
    alignItems: "center",
    gap: space.s2_5,
    paddingBlock: space.s2,
    paddingInline: space.s3,
    borderRadius: radii.card,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: accent.a300,
    backgroundColor: surface.raised,
    boxShadow: shadows.popover,
    flexWrap: "wrap",
    maxWidth: "min(36rem, calc(100% - 2rem))",
  },
  icon: {
    color: accent.a600,
    flexShrink: 0,
  },
  label: {
    fontSize: text.xs,
    lineHeight: leading.xs,
    fontWeight: weight.medium,
    color: ink.strong,
  },
  actions: {
    display: "flex",
    alignItems: "center",
    gap: space.s1_5,
    flexWrap: "wrap",
    marginLeft: "auto",
  },
  langGroup: {
    display: "inline-flex",
    alignItems: "center",
    padding: 2,
    borderRadius: radii.pill,
    backgroundColor: surface.sunken,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: border.subtle,
    gap: 2,
  },
  langBtn: {
    height: 22,
    paddingInline: space.s2,
    borderRadius: radii.pill,
    borderWidth: 0,
    backgroundColor: "transparent",
    color: ink.muted,
    fontSize: "0.6875rem",
    fontWeight: weight.medium,
    whiteSpace: "nowrap",
    cursor: "pointer",
  },
  langBtnActive: {
    backgroundColor: surface.raised,
    color: ink.strong,
    fontWeight: weight.semibold,
    boxShadow: shadows.hairline,
  },
  primaryBtn: {
    display: "inline-flex",
    alignItems: "center",
    gap: 4,
    height: 28,
    paddingInline: space.s3,
    borderRadius: radii.pill,
    borderWidth: 0,
    backgroundColor: accent.a600,
    color: ink.onAccent,
    fontSize: text.xs,
    lineHeight: leading.xs,
    fontWeight: weight.semibold,
    cursor: "pointer",
  },
  secondaryBtn: {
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
  dismissBtn: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    width: 24,
    height: 24,
    borderRadius: radii.pill,
    borderWidth: 0,
    backgroundColor: "transparent",
    color: ink.muted,
    cursor: "pointer",
  },
});

export interface MathaticEmptyPageBarProps {
  page: PageRecord;
  controller: BoardController;
  client: MathaticClient;
  uploadImage?: MathaticUploadImageFn;
  onOpenPaper: (paper: MathaticInitialPaper) => void;
}

/**
 * Appears on blank pages ONLY after a BDMO paper problem has already been placed
 * elsewhere on this whiteboard, offering one-click insertion of the next problem.
 */
export function MathaticEmptyPageBar({
  page,
  controller,
  client,
  uploadImage,
  onOpenPaper,
}: MathaticEmptyPageBarProps) {
  const activePaper = useMemo(
    () => getActiveMathaticPaper(controller.document, page.id),
    [controller.document, page.id],
  );
  const [dismissedPages, setDismissedPages] = useState<Set<string>>(() => new Set());
  const [problems, setProblems] = useState<MathaticProblemSummary[]>([]);
  const [problemsLoaded, setProblemsLoaded] = useState(false);
  const [inserting, setInserting] = useState(false);
  const [langOverride, setLangOverride] = useState<MathaticLocale | null>(null);

  const paperId = activePaper?.paperId ?? null;
  const lang: MathaticLocale = langOverride ?? activePaper?.lang ?? "en";

  useEffect(() => {
    setLangOverride(null);
  }, [page.id, paperId]);

  useEffect(() => {
    if (!paperId) {
      setProblems([]);
      setProblemsLoaded(false);
      return;
    }
    const ac = new AbortController();
    setProblemsLoaded(false);
    void client
      .getPaper(paperId, lang, ac.signal)
      .then((res) => {
        if (!ac.signal.aborted) {
          setProblems(res.problems);
          setProblemsLoaded(true);
        }
      })
      .catch((error: unknown) => {
        if (!isAbortError(error) && !ac.signal.aborted) {
          setProblems([]);
          setProblemsLoaded(true);
        }
      });
    return () => ac.abort();
  }, [client, paperId, lang]);

  const nextProblem = useMemo(() => {
    if (!activePaper || problems.length === 0) return null;
    const { lastNumber } = activePaper;
    if (lastNumber !== null) {
      return problems.find((p) => p.number > lastNumber && !activePaper.placedNumbers.has(p.number)) ?? null;
    }
    return problems.find((p) => !activePaper.placedNumbers.has(p.number)) ?? null;
  }, [activePaper, problems]);

  if (!activePaper || dismissedPages.has(page.id) || (problemsLoaded && !nextProblem)) return null;

  const titleBase = activePaper.paperTitle
    ? (activePaper.paperTitle[lang] || activePaper.paperTitle.en)
    : `BDMO ${activePaper.year ?? ""}`.trim();
  const catLabel = activePaper.category ? MATHATIC_CATEGORY_LABELS[lang][activePaper.category] : null;
  const paperLabel = catLabel ? `${titleBase} · ${catLabel}` : titleBase;

  const handleInsertNext = async () => {
    if (!nextProblem || inserting) return;
    setInserting(true);
    try {
      const detail = await client.getProblem({
        id: nextProblem.problemId,
        paper: nextProblem.paper.id,
        number: nextProblem.number,
        lang,
      });
      controller.navigateToPage(page.id);
      await placeMathaticProblem({
        controller,
        client,
        uploadImage,
        detail,
        locale: lang,
        part: "problem",
        targetMode: "current",
      });
    } catch (error) {
      if (!isAbortError(error)) {
        controller.showToast(
          error instanceof Error ? error.message : "Could not insert next BDMO problem",
          "error",
        );
      }
    } finally {
      setInserting(false);
    }
  };

  return (
    <div data-wb-hud="true" {...stylex.props(styles.strip)}>
      <BookOpen size={14} {...stylex.props(styles.icon)} />
      <span {...stylex.props(styles.label)}>{paperLabel}</span>
      <div {...stylex.props(styles.actions)}>
        <div role="group" aria-label="Problem language" {...stylex.props(styles.langGroup)}>
          <button
            type="button"
            aria-pressed={lang === "en"}
            {...stylex.props(styles.langBtn, lang === "en" && styles.langBtnActive)}
            onClick={() => {
              setLangOverride("en");
              writeStoredLocale("en");
            }}
          >
            EN
          </button>
          <button
            type="button"
            aria-pressed={lang === "bn"}
            {...stylex.props(styles.langBtn, lang === "bn" && styles.langBtnActive)}
            onClick={() => {
              setLangOverride("bn");
              writeStoredLocale("bn");
            }}
          >
            বাংলা
          </button>
        </div>
        {nextProblem && (
          <button
            type="button"
            {...stylex.props(styles.primaryBtn)}
            disabled={inserting}
            onClick={() => void handleInsertNext()}
          >
            {inserting ? <Loader2 size={12} /> : <Plus size={12} />}
            <span>Insert #{formatMathaticNumber(nextProblem.number, lang)}</span>
          </button>
        )}
        <button
          type="button"
          {...stylex.props(styles.secondaryBtn)}
          onClick={() =>
            onOpenPaper({
              paperId: activePaper.paperId,
              year: activePaper.year,
              category: activePaper.category,
              lang,
            })
          }
        >
          <span>Browse paper</span>
        </button>
        <button
          type="button"
          aria-label="Dismiss suggestion"
          {...stylex.props(styles.dismissBtn)}
          onClick={() => setDismissedPages((prev) => new Set(prev).add(page.id))}
        >
          <X size={13} />
        </button>
      </div>
    </div>
  );
}
