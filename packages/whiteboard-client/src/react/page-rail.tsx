import type { PageRecord } from "@orbmeet/whiteboard-core/document";
import { isDarkPageBackground } from "@orbmeet/whiteboard-core/page-background";
import * as stylex from "@stylexjs/stylex";
import { Eraser, Plus, Trash2 } from "lucide-react";
import { WHITEBOARD_PAGE_RAIL_WIDTH_PX } from "../camera/viewport-insets.ts";
import type { BoardController } from "../engine/controller.ts";

const styles = stylex.create({
  rail: (width: number) => ({
    position: "absolute",
    left: 0,
    top: 0,
    bottom: 0,
    width,
    display: "flex",
    flexDirection: "column",
    gap: 8,
    paddingBlock: 12,
    paddingInline: 10,
    backgroundColor: "rgba(248, 250, 252, 0.96)",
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
    gap: 4,
    paddingBlock: 4,
    paddingInline: 4,
    borderRadius: 8,
    borderWidth: 2,
    borderStyle: "solid",
    borderColor: "transparent",
    backgroundColor: "transparent",
    cursor: "pointer",
  },
  cardActive: {
    borderColor: "#2563eb",
    backgroundColor: "rgba(37, 99, 235, 0.06)",
  },
  thumb: {
    width: 84,
    height: 63,
    borderRadius: 4,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "rgba(15, 23, 42, 0.14)",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    fontSize: 11,
    fontWeight: 600,
  },
  thumbLight: {
    backgroundColor: "#ffffff",
    color: "#64748b",
  },
  thumbDark: {
    backgroundColor: "#141417",
    color: "#94a3b8",
  },
  label: {
    fontSize: 11,
    fontWeight: 500,
    color: "#475569",
  },
  actions: {
    display: "flex",
    gap: 4,
  },
  iconBtn: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    width: 22,
    height: 22,
    borderRadius: 5,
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

interface PageRailProps {
  pages: readonly PageRecord[];
  activePageId: string;
  controller: BoardController;
  canEdit: boolean;
}

export function WhiteboardPageRail({
  pages,
  activePageId,
  controller,
  canEdit,
}: PageRailProps) {
  return (
    <aside {...stylex.props(styles.rail(WHITEBOARD_PAGE_RAIL_WIDTH_PX))} aria-label="Pages">
      {pages.map((page, index) => {
        const active = page.id === activePageId;
        const dark = isDarkPageBackground(page.background);
        return (
          <div
            key={page.id}
            role="button"
            tabIndex={0}
            {...stylex.props(styles.card, active && styles.cardActive)}
            onClick={() => controller.navigateToPage(page.id)}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                controller.navigateToPage(page.id);
              }
            }}
          >
            <div {...stylex.props(styles.thumb, dark ? styles.thumbDark : styles.thumbLight)}>
              {index + 1}
            </div>
            <span {...stylex.props(styles.label)}>Page {index + 1}</span>
            {canEdit && active && (
              <div {...stylex.props(styles.actions)}>
                <button
                  type="button"
                  title="Clear page"
                  aria-label="Clear page"
                  {...stylex.props(styles.iconBtn)}
                  onClick={(e) => {
                    e.stopPropagation();
                    controller.clearPage(page.id);
                  }}
                >
                  <Eraser size={12} />
                </button>
                {pages.length > 1 && (
                  <button
                    type="button"
                    title="Delete page"
                    aria-label="Delete page"
                    {...stylex.props(styles.iconBtn)}
                    onClick={(e) => {
                      e.stopPropagation();
                      controller.deletePage(page.id);
                    }}
                  >
                    <Trash2 size={12} />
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
