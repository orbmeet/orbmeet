import * as stylex from "@stylexjs/stylex";
import { Check, ChevronLeft, ChevronRight, Loader2, Plus } from "lucide-react";
import {
  formatMathaticNumber,
  formatMathaticPaperLabel,
  formatMathaticProblemHeader,
  formatMathaticTopicLabel,
  type MathaticLocale,
  type MathaticPaper,
  type MathaticProblemSummary,
} from "./contract";
import { MathaticHtmlPreview } from "./html-preview";
import type { MathaticPlacementMode } from "./place";
import { pickerStyles as styles } from "./picker-styles";

export interface MathaticListPaneProps {
  mode: "papers" | "search";
  locale: MathaticLocale;
  activePaper: MathaticPaper | null;
  paperProblemsCount: number;
  selectedYear: number | null;
  searchTotal: number;
  searchPage: number;
  searchTotalPages: number;
  searchLoading: boolean;
  listLoading: boolean;
  listError: string | null;
  listItems: readonly MathaticProblemSummary[];
  selectedSummary: MathaticProblemSummary | null;
  placedIds: ReadonlySet<string>;
  defaultPlaceMode: MathaticPlacementMode;
  placing: boolean;
  onSelect: (item: MathaticProblemSummary) => void;
  onQuickPlace: (item: MathaticProblemSummary, placeMode: MathaticPlacementMode) => void;
  onSearchPageChange: (nextPage: number) => void;
}

export function MathaticListPane({
  mode,
  locale,
  activePaper,
  paperProblemsCount,
  selectedYear,
  searchTotal,
  searchPage,
  searchTotalPages,
  searchLoading,
  listLoading,
  listError,
  listItems,
  selectedSummary,
  placedIds,
  defaultPlaceMode,
  placing,
  onSelect,
  onQuickPlace,
  onSearchPageChange,
}: MathaticListPaneProps) {
  return (
    <div {...stylex.props(styles.listPane)}>
      <div {...stylex.props(styles.listHeader)}>
        <span>
          {mode === "papers"
            ? activePaper
              ? `${formatMathaticPaperLabel(activePaper, locale)} (${paperProblemsCount})`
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
              onClick={() => onSelect(item)}
              onKeyDown={(e) => {
                if (e.target !== e.currentTarget) return;
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  onSelect(item);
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
                      onQuickPlace(item, defaultPlaceMode);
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
            onClick={() => onSearchPageChange(Math.max(1, searchPage - 1))}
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
            onClick={() => onSearchPageChange(Math.min(searchTotalPages, searchPage + 1))}
          >
            <span>Next</span>
            <ChevronRight size={14} />
          </button>
        </div>
      )}
    </div>
  );
}
