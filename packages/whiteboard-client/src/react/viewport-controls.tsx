import * as stylex from "@stylexjs/stylex";
import {
  ChevronLeft,
  ChevronRight,
  Compass,
  Minus,
  PanelLeft,
  Plus,
  Users,
} from "lucide-react";
import type { BoardController } from "../engine/controller.ts";

const styles = stylex.create({
  topBar: {
    position: "absolute",
    top: 8,
    left: 12,
    right: 12,
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    pointerEvents: "none",
    zIndex: 22,
  },
  group: {
    display: "flex",
    alignItems: "center",
    gap: 6,
    pointerEvents: "auto",
  },
  capsule: {
    display: "inline-flex",
    alignItems: "center",
    gap: 4,
    height: 36,
    paddingInline: 6,
    borderRadius: 999,
    backgroundColor: "rgba(255, 255, 255, 0.95)",
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "rgba(15, 23, 42, 0.1)",
    boxShadow: "0 2px 10px rgba(15, 23, 42, 0.08)",
    color: "#0f172a",
    fontSize: 13,
    fontWeight: 500,
  },
  btn: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    width: 28,
    height: 28,
    borderRadius: 999,
    borderWidth: 0,
    backgroundColor: "transparent",
    color: "#334155",
    cursor: "pointer",
  },
  pillBtn: {
    display: "inline-flex",
    alignItems: "center",
    gap: 5,
    height: 28,
    paddingInline: 10,
    borderRadius: 999,
    borderWidth: 0,
    backgroundColor: "#eff6ff",
    color: "#1d4ed8",
    fontSize: 12,
    fontWeight: 600,
    cursor: "pointer",
  },
  mutedBtn: {
    backgroundColor: "#f1f5f9",
    color: "#334155",
  },
  pageText: {
    minWidth: 44,
    textAlign: "center",
    fontVariantNumeric: "tabular-nums",
  },
  zoomBtn: {
    width: "auto",
    paddingInline: 6,
    fontSize: 12,
    fontVariantNumeric: "tabular-nums",
  },
});

interface ViewportControlsProps {
  controller: BoardController;
  pageIndex: number;
  pageCount: number;
  zoomPercent: number;
  presents: boolean;
  isPresenter: boolean;
  roam: boolean;
  following: boolean;
  showPageRailToggle: boolean;
  onPrevPage: () => void;
  onNextPage: () => void;
  onAddPage: () => void;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onZoomReset: () => void;
  onToggleRoam: () => void;
  onRejoinFollow: () => void;
}

export function ViewportControls({
  controller,
  pageIndex,
  pageCount,
  zoomPercent,
  presents,
  isPresenter,
  roam,
  following,
  showPageRailToggle,
  onPrevPage,
  onNextPage,
  onAddPage,
  onZoomIn,
  onZoomOut,
  onZoomReset,
  onToggleRoam,
  onRejoinFollow,
}: ViewportControlsProps) {
  const ui = controller.ui;
  const plugins = controller.getPlugins();

  return (
    <div {...stylex.props(styles.topBar)}>
      <div {...stylex.props(styles.group)}>
        {showPageRailToggle && (
          <div {...stylex.props(styles.capsule)}>
            <button
              type="button"
              title="Toggle pages panel"
              aria-label="Toggle pages panel"
              {...stylex.props(styles.btn)}
              onClick={() => controller.patchUi({ pageRailOpen: !ui.pageRailOpen })}
            >
              <PanelLeft size={16} />
            </button>
          </div>
        )}

        <div {...stylex.props(styles.capsule)}>
          <button
            type="button"
            aria-label="Previous page"
            disabled={pageIndex <= 0}
            {...stylex.props(styles.btn)}
            onClick={onPrevPage}
          >
            <ChevronLeft size={16} />
          </button>
          <span {...stylex.props(styles.pageText)}>
            {pageIndex + 1} / {pageCount}
          </span>
          <button
            type="button"
            aria-label="Next page"
            disabled={pageIndex >= pageCount - 1}
            {...stylex.props(styles.btn)}
            onClick={onNextPage}
          >
            <ChevronRight size={16} />
          </button>
          {controller.canMutate && (
            <button
              type="button"
              title="Add page"
              aria-label="Add page"
              {...stylex.props(styles.btn)}
              onClick={onAddPage}
            >
              <Plus size={15} />
            </button>
          )}
        </div>

        {/* Plugin topBar slots (e.g. Mathatic page pill) */}
        {plugins.map((plugin) =>
          plugin.topBarSlot ? <div key={plugin.id}>{plugin.topBarSlot(controller)}</div> : null,
        )}
      </div>

      <div {...stylex.props(styles.group)}>
        {presents && isPresenter && (
          <div {...stylex.props(styles.capsule)}>
            <button
              type="button"
              {...stylex.props(styles.pillBtn, roam && styles.mutedBtn)}
              onClick={onToggleRoam}
            >
              <Users size={13} />
              <span>{roam ? "Lead again" : "Presenting"}</span>
            </button>
          </div>
        )}

        {presents && !isPresenter && !following && !roam && (
          <div {...stylex.props(styles.capsule)}>
            <button
              type="button"
              {...stylex.props(styles.pillBtn)}
              onClick={onRejoinFollow}
            >
              <Compass size={13} />
              <span>Follow presenter</span>
            </button>
          </div>
        )}

        {presents && !controller.canEdit && (
          <div {...stylex.props(styles.capsule)}>
            <button
              type="button"
              {...stylex.props(styles.pillBtn, ui.editRequestPending && styles.mutedBtn)}
              onClick={() => controller.requestEditAccess(!ui.editRequestPending)}
            >
              <span>{ui.editRequestPending ? "Edit requested" : "Ask to edit"}</span>
            </button>
          </div>
        )}

        <div {...stylex.props(styles.capsule)}>
          <button type="button" aria-label="Zoom out" {...stylex.props(styles.btn)} onClick={onZoomOut}>
            <Minus size={14} />
          </button>
          <button
            type="button"
            title="Fit page"
            {...stylex.props(styles.btn, styles.zoomBtn)}
            onClick={onZoomReset}
          >
            {zoomPercent}%
          </button>
          <button type="button" aria-label="Zoom in" {...stylex.props(styles.btn)} onClick={onZoomIn}>
            <Plus size={14} />
          </button>
        </div>
      </div>
    </div>
  );
}
