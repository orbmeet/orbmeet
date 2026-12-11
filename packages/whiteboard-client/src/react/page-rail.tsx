import { useEffect, useRef } from "react";
import type { BoardDocument, PageRecord } from "@orbmeet/whiteboard-core/document";
import * as stylex from "@stylexjs/stylex";
import { ArrowDown, ArrowUp, Copy, Eraser, Plus, Trash2 } from "lucide-react";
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
    display: "flex",
    flexDirection: "column",
    gap: 8,
    paddingBlock: 10,
    paddingInline: 8,
    backgroundColor: "rgba(248, 250, 252, 0.96)",
    borderTopWidth: 1,
    borderTopStyle: "solid",
    borderTopColor: "rgba(15, 23, 42, 0.08)",
    borderRightWidth: 1,
    borderRightStyle: "solid",
    borderRightColor: "rgba(15, 23, 42, 0.08)",
    overflowY: "auto",
    zIndex: 18,
  }),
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
    borderColor: "#2563eb",
    backgroundColor: "rgba(37, 99, 235, 0.06)",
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
    height: 66,
    borderRadius: 4,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "rgba(15, 23, 42, 0.14)",
    display: "block",
    backgroundColor: "#ffffff",
  },
  label: {
    fontSize: 11,
    fontWeight: 500,
    color: "#475569",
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
    width: 26,
    height: 26,
    borderRadius: 6,
    borderWidth: 0,
    backgroundColor: "rgba(15, 23, 42, 0.06)",
    color: "#475569",
    cursor: "pointer",
  },
  addBtn: {
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    gap: 4,
    paddingBlock: 8,
    paddingInline: 8,
    borderRadius: 8,
    borderWidth: 1,
    borderStyle: "dashed",
    borderColor: "rgba(15, 23, 42, 0.2)",
    backgroundColor: "#ffffff",
    color: "#0f172a",
    fontSize: 12,
    fontWeight: 500,
    cursor: "pointer",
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
    const h = Math.max(88, Math.round(w * (page.height / page.width)));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const scale = w / page.width;
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    renderStaticPageCanvas(ctx, { doc, page, resolveImage });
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
              <span {...stylex.props(styles.label)}>Page {index + 1}</span>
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
                  title="Duplicate page"
                  aria-label="Duplicate page"
                  {...stylex.props(styles.iconBtn)}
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
          {...stylex.props(styles.addBtn)}
          onClick={() => void controller.addPage()}
        >
          <Plus size={14} />
          <span>Add</span>
        </button>
      )}
    </aside>
  );
}
