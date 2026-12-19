import { useEffect, useRef } from "react";
import { WHITEBOARD_CONFIG } from "@orbmeet/whiteboard-core/config";
import { pageElements, type BoardDocument, type PageRecord } from "@orbmeet/whiteboard-core/document";
import { richTextToPlainText } from "@orbmeet/whiteboard-core/math";
import * as stylex from "@stylexjs/stylex";
import { ArrowDown, ArrowUp, Copy, Eraser, PanelLeft, Plus, Trash2, X } from "lucide-react";
import {
  WHITEBOARD_CONTROLS_BAND_PX,
  WHITEBOARD_PAGE_RAIL_WIDTH_PX,
} from "../camera/viewport-insets.ts";
import type { BoardController } from "../engine/controller.ts";
import { renderStaticPageCanvas } from "../engine/renderer.ts";

const styles = stylex.create({
  rail: (width: number, top: number) => ({
    position: "absolute",
    left: 0,
    top,
    bottom: 0,
    width,
    boxSizing: "border-box",
    display: "flex",
    flexDirection: "column",
    gap: 8,
    paddingBlock: 8,
    paddingInline: 8,
    backgroundColor: "#fafafa",
    borderRightWidth: 1,
    borderRightStyle: "solid",
    borderRightColor: "rgba(17, 18, 24, 0.08)",
    overflowY: "auto",
    zIndex: 18,
  }),
  railHead: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    paddingInline: 2,
    paddingBottom: 2,
  },
  railTitle: {
    fontSize: 11,
    fontWeight: 600,
    color: "#52525c",
    letterSpacing: "0.02em",
    textTransform: "uppercase",
  },
  railClose: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    width: 22,
    height: 22,
    borderRadius: 6,
    borderWidth: 0,
    backgroundColor: { default: "transparent", ":hover": "#ebedf3" },
    color: "#64646f",
    cursor: "pointer",
  },
  card: {
    position: "relative",
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    gap: 5,
    paddingBlock: 4,
    paddingInline: 4,
    borderRadius: 8,
    borderWidth: 2,
    borderStyle: "solid",
    borderColor: "transparent",
    backgroundColor: "transparent",
  },
  cardActive: {
    borderColor: "#5838ee",
    backgroundColor: "rgba(88, 56, 238, 0.06)",
  },
  selectBtn: {
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    gap: 4,
    paddingBlock: 0,
    paddingInline: 0,
    borderWidth: 0,
    backgroundColor: "transparent",
    cursor: "pointer",
    width: "100%",
  },
  thumbCanvas: {
    width: 88,
    height: "auto",
    maxHeight: 120,
    borderRadius: 5,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "rgba(17, 18, 24, 0.12)",
    display: "block",
    backgroundColor: "#ffffff",
  },
  label: {
    fontSize: 11,
    fontWeight: 500,
    color: "#52525c",
  },
  labelActive: {
    fontWeight: 600,
    color: "#4527d4",
  },
  actions: {
    display: "flex",
    flexWrap: "wrap",
    justifyContent: "center",
    gap: 3,
  },
  iconBtn: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    width: 24,
    height: 24,
    borderRadius: 6,
    borderWidth: 0,
    backgroundColor: { default: "rgba(17, 18, 24, 0.05)", ":hover": "rgba(17, 18, 24, 0.1)" },
    color: "#52525c",
    cursor: "pointer",
  },
  btnDisabled: {
    opacity: 0.4,
    cursor: "not-allowed",
  },
  addBtn: {
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    gap: 4,
    paddingBlock: 7,
    paddingInline: 8,
    borderRadius: 8,
    borderWidth: 1,
    borderStyle: "dashed",
    borderColor: "rgba(17, 18, 24, 0.2)",
    backgroundColor: { default: "#ffffff", ":hover": "#f5f3ff" },
    color: "#111218",
    fontSize: 12,
    fontWeight: 500,
    cursor: "pointer",
  },

  /**
   * Whisper-thin vertical left-edge page index: [Thumbnails] · 1 … N · +.
   * Mirrors continuous vertical page scrolling 1-to-1 and hides automatically
   * whenever the full thumbnail rail is open so two rails never coexist.
   */
  indexWrap: (top: number) => ({
    position: "absolute",
    left: 10,
    top,
    bottom: 10,
    display: "flex",
    alignItems: "center",
    pointerEvents: "none",
    zIndex: 18,
  }),
  indexPill: {
    pointerEvents: "auto",
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    gap: 2,
    width: 34,
    maxHeight: "100%",
    overflowY: "auto",
    scrollbarWidth: "none",
    paddingBlock: 5,
    paddingInline: 3,
    borderRadius: 999,
    backgroundColor: "rgba(255, 255, 255, 0.94)",
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "rgba(17, 18, 24, 0.09)",
    boxShadow: "0 2px 10px rgba(17, 18, 24, 0.07)",
  },
  indexDivider: {
    width: 16,
    height: 1,
    backgroundColor: "rgba(17, 18, 24, 0.08)",
    marginBlock: 2,
    flexShrink: 0,
  },
  indexBtn: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    width: 26,
    height: 26,
    flexShrink: 0,
    borderRadius: 999,
    borderWidth: 0,
    backgroundColor: { default: "transparent", ":hover": "#f1f2f6" },
    color: "#52525c",
    fontSize: 11,
    fontWeight: 600,
    fontVariantNumeric: "tabular-nums",
    cursor: "pointer",
  },
  indexBtnActive: {
    backgroundColor: { default: "#5838ee", ":hover": "#4527d4" },
    color: "#ffffff",
  },
  indexEllipsis: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    width: 26,
    height: 16,
    fontSize: 10,
    color: "#8a8a96",
    userSelect: "none",
  },
});

function PageThumbnail({
  doc,
  page,
  resolveImage,
}: {
  doc: BoardDocument;
  page: PageRecord;
  resolveImage: (src: string) => HTMLImageElement | null;
}) {
  const ref = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const w = 176;
    const h = Math.max(44, Math.min(240, Math.round(w * (page.height / Math.max(1, page.width)))));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const scale = w / Math.max(1, page.width);
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    renderStaticPageCanvas(ctx, { doc, page, resolveImage });
    // Render DOM-layered text and table elements onto thumbnails so pages with
    // only text or tables do not appear blank in the rail.
    for (const el of pageElements(doc, page.id)) {
      if (el.type === "text") {
        const text = richTextToPlainText(el.content).trim();
        if (!text) continue;
        ctx.save();
        ctx.fillStyle = el.color || "#111827";
        ctx.font = `${Math.max(14, el.fontSize)}px sans-serif`;
        ctx.textBaseline = "top";
        const lines = text.split("\n").slice(0, 6);
        lines.forEach((line, idx) => {
          ctx.fillText(line.slice(0, 40), el.x, el.y + idx * (el.fontSize * 1.3), el.w);
        });
        ctx.restore();
      } else if (el.type === "table") {
        const rows = Math.max(1, el.cells.length);
        const cols = Math.max(1, el.cells[0]?.length ?? 1);
        const rowH = el.h / rows;
        const colW = el.w / cols;
        ctx.save();
        ctx.strokeStyle = el.color || "#111827";
        ctx.lineWidth = Math.max(2, 1 / scale);
        ctx.strokeRect(el.x, el.y, el.w, el.h);
        for (let r = 1; r < rows; r += 1) {
          ctx.beginPath();
          ctx.moveTo(el.x, el.y + r * rowH);
          ctx.lineTo(el.x + el.w, el.y + r * rowH);
          ctx.stroke();
        }
        for (let c = 1; c < cols; c += 1) {
          ctx.beginPath();
          ctx.moveTo(el.x + c * colW, el.y);
          ctx.lineTo(el.x + c * colW, el.y + el.h);
          ctx.stroke();
        }
        ctx.restore();
      }
    }
  }, [doc, page, resolveImage]);

  return <canvas ref={ref} {...stylex.props(styles.thumbCanvas)} />;
}

interface PageRailProps {
  doc: BoardDocument;
  pages: readonly PageRecord[];
  activePageId: string;
  controller: BoardController;
  resolveImage: (src: string) => HTMLImageElement | null;
  canEdit: boolean;
}

export function WhiteboardPageRail({
  doc,
  pages,
  activePageId,
  controller,
  resolveImage,
  canEdit,
}: PageRailProps) {
  const atPageLimit = pages.length >= WHITEBOARD_CONFIG.MAX_PAGES;

  const movePage = (index: number, delta: -1 | 1) => {
    const nextIdx = index + delta;
    if (nextIdx < 0 || nextIdx >= pages.length) return;
    const ids = pages.map((p) => p.id);
    const [moved] = ids.splice(index, 1);
    ids.splice(nextIdx, 0, moved);
    controller.reorderPages(ids);
  };

  return (
    <aside
      data-wb-hud="true"
      {...stylex.props(styles.rail(WHITEBOARD_PAGE_RAIL_WIDTH_PX, WHITEBOARD_CONTROLS_BAND_PX))}
      aria-label="Pages"
    >
      <div {...stylex.props(styles.railHead)}>
        <span {...stylex.props(styles.railTitle)}>Pages</span>
        <button
          type="button"
          title="Collapse pages panel"
          aria-label="Collapse pages panel"
          {...stylex.props(styles.railClose)}
          onClick={() => controller.patchUi({ pageRailOpen: false })}
        >
          <X size={13} />
        </button>
      </div>

      {pages.map((page, index) => {
        const active = page.id === activePageId;
        return (
          <div
            key={page.id}
            {...stylex.props(styles.card, active && styles.cardActive)}
          >
            <button
              type="button"
              aria-current={active ? "page" : undefined}
              {...stylex.props(styles.selectBtn)}
              onClick={() => controller.navigateToPage(page.id)}
            >
              <PageThumbnail doc={doc} page={page} resolveImage={resolveImage} />
              <span {...stylex.props(styles.label, active && styles.labelActive)}>Page {index + 1}</span>
            </button>
            {canEdit && active && (
              <div {...stylex.props(styles.actions)}>
                {index > 0 && (
                  <button
                    type="button"
                    title="Move up"
                    aria-label="Move page up"
                    {...stylex.props(styles.iconBtn)}
                    onClick={() => movePage(index, -1)}
                  >
                    <ArrowUp size={13} />
                  </button>
                )}
                {index < pages.length - 1 && (
                  <button
                    type="button"
                    title="Move down"
                    aria-label="Move page down"
                    {...stylex.props(styles.iconBtn)}
                    onClick={() => movePage(index, 1)}
                  >
                    <ArrowDown size={13} />
                  </button>
                )}
                <button
                  type="button"
                  title={atPageLimit ? `Maximum ${WHITEBOARD_CONFIG.MAX_PAGES} pages reached` : "Duplicate page"}
                  aria-label="Duplicate page"
                  disabled={atPageLimit}
                  {...stylex.props(styles.iconBtn, atPageLimit && styles.btnDisabled)}
                  onClick={() => controller.duplicatePage(page.id)}
                >
                  <Copy size={13} />
                </button>
                <button
                  type="button"
                  title="Clear page"
                  aria-label="Clear page"
                  {...stylex.props(styles.iconBtn)}
                  onClick={() => controller.clearPage(page.id)}
                >
                  <Eraser size={13} />
                </button>
                {pages.length > 1 && (
                  <button
                    type="button"
                    title="Delete page"
                    aria-label="Delete page"
                    {...stylex.props(styles.iconBtn)}
                    onClick={() => controller.deletePage(page.id)}
                  >
                    <Trash2 size={13} />
                  </button>
                )}
              </div>
            )}
          </div>
        );
      })}

      {canEdit && (
        <button
          type="button"
          title={atPageLimit ? `Maximum ${WHITEBOARD_CONFIG.MAX_PAGES} pages reached` : "Add page"}
          disabled={atPageLimit}
          {...stylex.props(styles.addBtn, atPageLimit && styles.btnDisabled)}
          onClick={() => void controller.addPage()}
        >
          <Plus size={14} />
          <span>Add</span>
        </button>
      )}
    </aside>
  );
}

/**
 * Computes which page indices to show in the slim vertical index so 1..12 pages
 * all show directly, and huge boards compress non-adjacent ranges cleanly.
 */
function visibleIndexEntries(total: number, activeIndex: number): Array<number | "gap"> {
  if (total <= 12) return Array.from({ length: total }, (_, i) => i);
  const keep = new Set<number>([0, total - 1]);
  for (let i = Math.max(0, activeIndex - 2); i <= Math.min(total - 1, activeIndex + 2); i++) {
    keep.add(i);
  }
  const sorted = [...keep].sort((a, b) => a - b);
  const out: Array<number | "gap"> = [];
  for (let i = 0; i < sorted.length; i++) {
    if (i > 0 && sorted[i] - sorted[i - 1] > 1) out.push("gap");
    out.push(sorted[i]);
  }
  return out;
}

interface WhiteboardPageIndexProps {
  pages: readonly PageRecord[];
  activeIndex: number;
  canEdit: boolean;
  onSelectPage: (index: number) => void;
  onOpenThumbnails: () => void;
  onAddPage: () => void;
}

/**
 * Slim left-edge vertical page scrubber (`[Thumbnails] · 1 … N · +`).
 * Gives 1-tap jumps across multi-page boards without modals or popovers.
 */
export function WhiteboardPageIndex({
  pages,
  activeIndex,
  canEdit,
  onSelectPage,
  onOpenThumbnails,
  onAddPage,
}: WhiteboardPageIndexProps) {
  const entries = visibleIndexEntries(pages.length, activeIndex);
  const atPageLimit = pages.length >= WHITEBOARD_CONFIG.MAX_PAGES;
  return (
    <nav
      data-wb-hud="true"
      aria-label="Page index"
      {...stylex.props(styles.indexWrap(WHITEBOARD_CONTROLS_BAND_PX + 10))}
    >
      <div {...stylex.props(styles.indexPill)}>
        <button
          type="button"
          title="Expand page thumbnails"
          aria-label="Expand page thumbnails"
          {...stylex.props(styles.indexBtn)}
          onClick={onOpenThumbnails}
        >
          <PanelLeft size={14} />
        </button>
        <div {...stylex.props(styles.indexDivider)} />
        {entries.map((entry, idx) =>
          entry === "gap" ? (
            <span key={`gap-${idx}`} aria-hidden="true" {...stylex.props(styles.indexEllipsis)}>
              ·
            </span>
          ) : (
            <button
              key={pages[entry]?.id ?? entry}
              type="button"
              title={pages[entry]?.name || `Page ${entry + 1}`}
              aria-label={`Page ${entry + 1}`}
              aria-current={entry === activeIndex ? "page" : undefined}
              {...stylex.props(styles.indexBtn, entry === activeIndex && styles.indexBtnActive)}
              onClick={() => onSelectPage(entry)}
            >
              {entry + 1}
            </button>
          ),
        )}
        {canEdit && (
          <>
            <div {...stylex.props(styles.indexDivider)} />
            <button
              type="button"
              title={atPageLimit ? `Maximum ${WHITEBOARD_CONFIG.MAX_PAGES} pages reached` : "Add page"}
              aria-label="Add page"
              disabled={atPageLimit}
              {...stylex.props(styles.indexBtn, atPageLimit && styles.btnDisabled)}
              onClick={onAddPage}
            >
              <Plus size={14} />
            </button>
          </>
        )}
      </div>
    </nav>
  );
}
