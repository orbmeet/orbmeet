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
    right: "calc(12px + var(--wb-top-right-inset, 0px))",
    minHeight: 36,
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    pointerEvents: "none",
    zIndex: 22,
  },
  topBarCompact: {
    left: 8,
    right: "calc(8px + var(--wb-top-right-inset, 0px))",
    gap: 4,
  },
  group: {
    display: "flex",
    alignItems: "center",
    gap: 6,
    minWidth: 0,
    pointerEvents: "auto",
  },
  groupCompact: {
    gap: 4,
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
    flexShrink: 0,
  },
  capsuleCompact: {
    gap: 2,
    height: 34,
    paddingInline: 4,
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
  btnCompact: {
    width: 26,
    height: 26,
  },
  btnActive: {
    backgroundColor: "#efeaff",
    color: "#5630eb",
  },
  pillBtn: {
    display: "inline-flex",
    alignItems: "center",
    gap: 5,
    height: 28,
    paddingInline: 10,
    borderRadius: 999,
    borderWidth: 0,
    backgroundColor: "#efeaff",
    color: "#5630eb",
    fontSize: 12,
    fontWeight: 600,
    cursor: "pointer",
    whiteSpace: "nowrap",
  },
  pillBtnCompact: {
    height: 26,
    paddingInline: 8,
    fontSize: 11,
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
  pageTextCompact: {
    minWidth: 34,
    fontSize: 12,
  },
  zoomBtn: {
    width: "auto",
    paddingInline: 6,
    fontSize: 12,
    fontVariantNumeric: "tabular-nums",
  },
  zoomBtnCompact: {
    paddingInline: 4,
    fontSize: 11,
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
  compact?: boolean;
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
  compact = false,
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
    <div data-wb-hud="true" {...stylex.props(styles.topBar, compact && styles.topBarCompact)}>
      <div {...stylex.props(styles.group, compact && styles.groupCompact)}>
        {showPageRailToggle && (
          <div {...stylex.props(styles.capsule, compact && styles.capsuleCompact)}>
            <button
              type="button"
              title="Toggle pages panel"
              aria-label="Toggle pages panel"
              aria-pressed={ui.pageRailOpen}
              {...stylex.props(
                styles.btn,
                compact && styles.btnCompact,
                ui.pageRailOpen && styles.btnActive,
              )}
              onClick={() => controller.patchUi({ pageRailOpen: !ui.pageRailOpen })}
            >
              <PanelLeft size={16} />
            </button>
          </div>
        )}

        <div {...stylex.props(styles.capsule, compact && styles.capsuleCompact)}>
          <button
            type="button"
            aria-label="Previous page"
            disabled={pageIndex <= 0}
            {...stylex.props(styles.btn, compact && styles.btnCompact)}
            onClick={onPrevPage}
          >
            <ChevronLeft size={16} />
          </button>
          <span {...stylex.props(styles.pageText, compact && styles.pageTextCompact)}>
            {pageIndex + 1} / {pageCount}
          </span>
          <button
            type="button"
            aria-label="Next page"
            disabled={pageIndex >= pageCount - 1}
            {...stylex.props(styles.btn, compact && styles.btnCompact)}
            onClick={onNextPage}
          >
            <ChevronRight size={16} />
          </button>
          {controller.canMutate && (
            <button
              type="button"
              title="Add page"
              aria-label="Add page"
              {...stylex.props(styles.btn, compact && styles.btnCompact)}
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

      <div {...stylex.props(styles.group, compact && styles.groupCompact)}>
        {presents && isPresenter && (
          <div {...stylex.props(styles.capsule, compact && styles.capsuleCompact)}>
            <button
              type="button"
              aria-pressed={!roam}
              {...stylex.props(styles.pillBtn, compact && styles.pillBtnCompact, roam && styles.mutedBtn)}
              onClick={onToggleRoam}
            >
              <Users size={13} />
              <span>{roam ? "Lead again" : "Presenting"}</span>
            </button>
          </div>
        )}

        {presents && !isPresenter && !following && !roam && (
          <div {...stylex.props(styles.capsule, compact && styles.capsuleCompact)}>
            <button
              type="button"
              {...stylex.props(styles.pillBtn, compact && styles.pillBtnCompact)}
              onClick={onRejoinFollow}
            >
              <Compass size={13} />
              <span>Follow presenter</span>
            </button>
          </div>
        )}

        {presents && !controller.canEdit && (
          <div {...stylex.props(styles.capsule, compact && styles.capsuleCompact)}>
            <button
              type="button"
              aria-pressed={ui.editRequestPending}
              {...stylex.props(
                styles.pillBtn,
                compact && styles.pillBtnCompact,
                ui.editRequestPending && styles.mutedBtn,
              )}
              onClick={() => controller.requestEditAccess(!ui.editRequestPending)}
            >
              <span>{ui.editRequestPending ? "Edit requested" : "Ask to edit"}</span>
            </button>
          </div>
        )}

        <div {...stylex.props(styles.capsule, compact && styles.capsuleCompact)}>
          <button
            type="button"
            aria-label="Zoom out"
            {...stylex.props(styles.btn, compact && styles.btnCompact)}
            onClick={onZoomOut}
          >
            <Minus size={14} />
          </button>
          <button
            type="button"
            title="Fit page"
            {...stylex.props(
              styles.btn,
              compact && styles.btnCompact,
              styles.zoomBtn,
              compact && styles.zoomBtnCompact,
            )}
            onClick={onZoomReset}
          >
            {zoomPercent}%
          </button>
          <button
            type="button"
            aria-label="Zoom in"
            {...stylex.props(styles.btn, compact && styles.btnCompact)}
            onClick={onZoomIn}
          >
            <Plus size={14} />
          </button>
        </div>
      </div>
    </div>
  );
}
