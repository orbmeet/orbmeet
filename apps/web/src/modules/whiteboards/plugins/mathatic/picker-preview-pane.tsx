import * as stylex from "@stylexjs/stylex";
import { Check, ExternalLink, FilePlus2, Image as ImageIcon, Loader2, Plus } from "lucide-react";
import type { MathaticClient } from "./client";
import {
  formatMathaticProblemHeader,
  formatMathaticTopicLabel,
  type MathaticLocale,
  type MathaticProblemDetail,
} from "./contract";
import { MathaticFiguresStrip, MathaticHtmlPreview } from "./html-preview";
import type { MathaticPlacementMode } from "./place";
import { pickerStyles as styles } from "./picker-styles";

export interface MathaticPreviewPaneProps {
  client: MathaticClient;
  locale: MathaticLocale;
  detail: MathaticProblemDetail | null;
  loading: boolean;
  error: string | null;
  placedIds: ReadonlySet<string>;
  activePageHasContent: boolean;
  placing: boolean;
  onPlace: (detail: MathaticProblemDetail, mode: MathaticPlacementMode) => void;
}

export function MathaticPreviewPane({
  client,
  locale,
  detail,
  loading,
  error,
  placedIds,
  activePageHasContent,
  placing,
  onPlace,
}: MathaticPreviewPaneProps) {
  return (
    <div {...stylex.props(styles.previewPane)}>
      <div {...stylex.props(styles.previewScroll)}>
        {loading && (
          <div {...stylex.props(styles.emptyState)}>
            <Loader2 size={18} />
            <span>Loading problem…</span>
          </div>
        )}

        {!loading && error && (
          <div {...stylex.props(styles.errorBanner)}>{error}</div>
        )}

        {!loading && !error && !detail && (
          <div {...stylex.props(styles.emptyState)}>
            Select a problem to preview its full statement and diagrams.
          </div>
        )}

        {!loading && detail && (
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
              if (detail) onPlace(detail, "current");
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
              if (detail) onPlace(detail, "new");
            }}
          >
            <FilePlus2 size={14} />
            <span>Place on new page</span>
          </button>
        </div>
      </div>
    </div>
  );
}
