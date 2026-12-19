import type { ReactNode } from "react";
import { WHITEBOARD_CONFIG } from "@orbmeet/whiteboard-core/config";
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
import { WHITEBOARD_CONTROLS_BAND_PX } from "../camera/viewport-insets.ts";
import type { BoardController } from "../engine/controller.ts";
import { useBoardUi } from "./use-board-store.ts";

const styles = stylex.create({
  /**
   * Unified 48px horizontal studio bar along the top of the board on desktop & iPad.
   * Left: pages toggle + page readout; Center: horizontal drawing tools; Right: status + zoom.
   * Eliminates stacked floating pills and keeps the bottom edge 100% palm-safe.
   */
  studioBar: (height: number) => ({
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    height,
    boxSizing: "border-box",
    display: "grid",
    gridTemplateColumns: "minmax(0, auto) minmax(0, 1fr) minmax(0, auto)",
    alignItems: "center",
    gap: 8,
    paddingInline: 10,
    backgroundColor: "#ffffff",
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: "rgba(17, 18, 24, 0.08)",
    color: "#111218",
    zIndex: 22,
  }),
  centerSlot: {
    display: "flex",
    minWidth: 0,
    alignItems: "center",
    justifyContent: "center",
    overflowX: "auto",
    scrollbarWidth: "none",
  },
  topBarCompact: {
    position: "absolute",
    top: 8,
    left: 8,
    right: 8,
    minHeight: 36,
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 4,
    pointerEvents: "none",
    zIndex: 22,
  },
  group: {
    display: "flex",
    alignItems: "center",
    gap: 6,
    minWidth: 0,
    pointerEvents: "auto",
  },
  groupRight: {
    justifyContent: "flex-end",
  },
  groupCompact: {
    gap: 4,
  },
  capsule: {
    display: "inline-flex",
    alignItems: "center",
    gap: 2,
    height: 32,
    paddingInline: 4,
    borderRadius: 9,
    backgroundColor: "#f7f7fa",
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "rgba(17, 18, 24, 0.08)",
    color: "#111218",
    fontSize: 12,
    fontWeight: 500,
    flexShrink: 0,
  },
  capsuleCompact: {
    gap: 2,
    height: 34,
    paddingInline: 4,
    borderRadius: 999,
    backgroundColor: "rgba(255, 255, 255, 0.96)",
    boxShadow: "0 2px 10px rgba(17, 18, 24, 0.08)",
  },
  btn: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    width: 28,
    height: 28,
    borderRadius: 7,
    borderWidth: 0,
    backgroundColor: { default: "transparent", ":hover": "#ebedf3" },
    color: "#3f3f48",
    cursor: "pointer",
  },
  btnCompact: {
    width: 26,
    height: 26,
    borderRadius: 999,
  },
  btnDisabled: {
    opacity: 0.4,
    cursor: "not-allowed",
  },
  btnActive: {
    backgroundColor: { default: "#f0ecff", ":hover": "#f0ecff" },
    color: "#5838ee",
  },
  pillBtn: {
    display: "inline-flex",
    alignItems: "center",
    gap: 5,
    height: 28,
    paddingInline: 10,
    borderRadius: 999,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "#dcd3ff",
    backgroundColor: "#f5f3ff",
    color: "#4527d4",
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
  liveDot: {
    width: 6,
    height: 6,
    borderRadius: 999,
    backgroundColor: "#5838ee",
  },
  mutedBtn: {
    borderColor: "rgba(17, 18, 24, 0.1)",
    backgroundColor: "#f3f4f8",
    color: "#3f3f48",
  },
  pageLabel: {
    fontSize: 12,
    fontWeight: 600,
    color: "#52525c",
    paddingInline: 6,
    fontVariantNumeric: "tabular-nums",
    whiteSpace: "nowrap",
  },
  pageTextCompact: {
    minWidth: 34,
    textAlign: "center",
    fontSize: 12,
    fontVariantNumeric: "tabular-nums",
  },
  zoomBtn: {
    width: "auto",
    paddingInline: 6,
    fontSize: 12,
    fontWeight: 600,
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
  /** Optional inline drawing tools rendered centered in the unified 48px studio bar on desktop/iPad. */
  centerSlot?: ReactNode;
  /** Authoritative meeting-level edit-access request toggle for view-only attendees. */
  editRequest?: { pending: boolean; onToggle: (active: boolean) => void };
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
  centerSlot,
  editRequest,
  onPrevPage,
  onNextPage,
  onAddPage,
  onZoomIn,
  onZoomOut,
  onZoomReset,
  onToggleRoam,
  onRejoinFollow,
}: ViewportControlsProps) {
  const ui = useBoardUi(controller);
  const canEdit = ui.capabilities.canEditWhiteboard;
  const canMutate =
    canEdit
    && ui.syncStatus !== "fatal"
    && (ui.syncStatus === "online" || controller.store.hydrated);
  const plugins = controller.getPlugins();

  const rightGroup = (
    <div {...stylex.props(styles.group, styles.groupRight, compact && styles.groupCompact)}>
      {presents && isPresenter && (
        <button
          type="button"
          aria-pressed={!roam}
          {...stylex.props(styles.pillBtn, compact && styles.pillBtnCompact, roam && styles.mutedBtn)}
          onClick={onToggleRoam}
        >
          {roam ? <Users size={13} /> : <span aria-hidden="true" {...stylex.props(styles.liveDot)} />}
          <span>{roam ? "Lead again" : "Presenting"}</span>
        </button>
      )}

      {presents && !isPresenter && !following && !roam && (
        <button
          type="button"
          {...stylex.props(styles.pillBtn, compact && styles.pillBtnCompact)}
          onClick={onRejoinFollow}
        >
          <Compass size={13} />
          <span>Follow presenter</span>
        </button>
      )}

      {presents && !canEdit && editRequest && (
        <button
          type="button"
          aria-pressed={editRequest.pending}
          {...stylex.props(
            styles.pillBtn,
            compact && styles.pillBtnCompact,
            editRequest.pending && styles.mutedBtn,
          )}
          onClick={() => editRequest.onToggle(!editRequest.pending)}
        >
          <span>{editRequest.pending ? "Edit requested" : "Ask to edit"}</span>
        </button>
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
  );

  if (compact) {
    return (
      <div data-wb-hud="true" {...stylex.props(styles.topBarCompact)}>
        <div {...stylex.props(styles.group, styles.groupCompact)}>
          <div {...stylex.props(styles.capsule, styles.capsuleCompact)}>
            <button
              type="button"
              aria-label="Previous page"
              disabled={pageIndex <= 0}
              {...stylex.props(styles.btn, styles.btnCompact)}
              onClick={onPrevPage}
            >
              <ChevronLeft size={16} />
            </button>
            <span {...stylex.props(styles.pageTextCompact)}>
              {pageIndex + 1} / {pageCount}
            </span>
            <button
              type="button"
              aria-label="Next page"
              disabled={pageIndex >= pageCount - 1}
              {...stylex.props(styles.btn, styles.btnCompact)}
              onClick={onNextPage}
            >
              <ChevronRight size={16} />
            </button>
            {canMutate && (
              <button
                type="button"
                title={pageCount >= WHITEBOARD_CONFIG.MAX_PAGES ? `Maximum ${WHITEBOARD_CONFIG.MAX_PAGES} pages reached` : "Add page"}
                aria-label="Add page"
                disabled={pageCount >= WHITEBOARD_CONFIG.MAX_PAGES}
                {...stylex.props(
                  styles.btn,
                  styles.btnCompact,
                  pageCount >= WHITEBOARD_CONFIG.MAX_PAGES && styles.btnDisabled,
                )}
                onClick={onAddPage}
              >
                <Plus size={15} />
              </button>
            )}
          </div>
          {plugins.map((plugin) =>
            plugin.topBarSlot ? <div key={plugin.id}>{plugin.topBarSlot(controller)}</div> : null,
          )}
        </div>
        {rightGroup}
      </div>
    );
  }

  return (
    <div data-wb-hud="true" {...stylex.props(styles.studioBar(WHITEBOARD_CONTROLS_BAND_PX))}>
      <div {...stylex.props(styles.group)}>
        {showPageRailToggle && (
          <button
            type="button"
            title={ui.pageRailOpen ? "Hide page thumbnails" : "Show page thumbnails"}
            aria-label="Toggle pages panel"
            aria-pressed={ui.pageRailOpen}
            {...stylex.props(styles.btn, ui.pageRailOpen && styles.btnActive)}
            onClick={() => controller.patchUi({ pageRailOpen: !ui.pageRailOpen })}
          >
            <PanelLeft size={16} />
          </button>
        )}
        <span {...stylex.props(styles.pageLabel)}>
          Page {pageIndex + 1} / {pageCount}
        </span>
        {plugins.map((plugin) =>
          plugin.topBarSlot ? <div key={plugin.id}>{plugin.topBarSlot(controller)}</div> : null,
        )}
      </div>

      <div {...stylex.props(styles.centerSlot)}>{centerSlot}</div>

      {rightGroup}
    </div>
  );
}
