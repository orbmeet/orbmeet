import type { ReactNode } from "react";
import {
  ChevronLeft,
  ChevronRight,
  FilePlus,
  Plus,
  Redo2,
  Sparkles,
  Tags,
  Undo2,
} from "lucide-react";
import { accent, border, neutral, surface, violet } from "@orbmeet/ui/tokens/colors.stylex";
import { bp, env } from "@orbmeet/ui/tokens/media.stylex";
import { boardZIndex } from "@orbmeet/ui/tokens/layers.stylex";
import { duration, easing } from "@orbmeet/ui/tokens/motion.stylex";
import { radii } from "@orbmeet/ui/tokens/radii.stylex";
import { shadows } from "@orbmeet/ui/tokens/shadows.stylex";
import { space } from "@orbmeet/ui/tokens/space.stylex";
import { leading, text, weight } from "@orbmeet/ui/tokens/typography.stylex";
import * as stylex from "@stylexjs/stylex";
import { boardDivider } from "../styles/board";
import type { WhiteboardPage } from "../pages/page-manager";
import { controlsPlacement, type WhiteboardChromeConfig } from "../chrome/whiteboard-chrome";
import type { WhiteboardFollowState } from "./whiteboard-follow";
import type { HandoffTarget } from "./whiteboard-handoff";
import { useControlsHeight } from "./use-controls-height";
import { ControlButton } from "./viewport-control-button";
import { ViewportZoomControls } from "./viewport-zoom-controls";
import { PresenterHandoffPopover } from "./presenter-handoff-popover";
import { ViewportPagePicker } from "./viewport-page-picker";
import { ViewportStatusPills } from "./viewport-status-pills";

const styles = stylex.create({
  viewport: {
    position: "absolute",
    left: "50%",
    bottom: "var(--viewport-bottom, 1.5rem)",
    zIndex: boardZIndex.chrome,
    display: "flex",
    maxWidth: "calc(100% - 2rem)",
    transform: "translateX(-50%)",
    flexDirection: "column",
    alignItems: "center",
    pointerEvents: "auto",
    // Controls, not text: a quick second tap on zoom selected the page label,
    // the zoom and the chips around it.
    userSelect: "none",
  },
  viewportBottomCompact: { "--viewport-bottom": "0.75rem" },
  /**
   * The regular board's controls: one corner at the top of the board, over
   * the palette — pages, then zoom — with whom you are following just under
   * them.
   *
   * They used to stand under the page, along the bottom edge: where the hand
   * holding a pencil rests on an iPad, so a palm turned pages. The top-left
   * corner is the one no writing hand covers, and it leaves the board's
   * other top corner to its host (a meeting's faces).
   */
  viewportBand: {
    // 8px in, over the palette: the band they stand in is
    // `WHITEBOARD_CONTROLS_BAND_PX`.
    left: "calc(var(--wb-page-rail-band, 0px) + 8px)",
    top: 8,
    bottom: "auto",
    maxWidth: "calc(100% - 16px)",
    // The status (presenting, following) beside the page controls, in the one
    // band the camera keeps clear, rather than a second row under them that
    // stood on the page's top-left corner. A board too narrow for both on one
    // line wraps, and the band is measured so the camera clears both rows.
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: space.s2,
    transform: "none",
    pointerEvents: "none",
  },
  /** One end of the band, or the status between them: the parts that take a pointer. */
  bandPart: { display: "flex", alignItems: "center", gap: space.s2, minWidth: 0, pointerEvents: "auto" },
  /** The page control: which page, and the way to every other one. */
  pages: {
    display: "flex",
    height: 30,
    alignItems: "center",
    gap: space.s1_5,
    borderRadius: radii.control,
    borderWidth: 0,
    paddingInline: space.s2_5,
    fontFamily: "inherit",
    fontSize: text.control,
    lineHeight: leading.control,
    fontWeight: weight.medium,
    fontVariantNumeric: "tabular-nums",
    cursor: "pointer",
    transitionProperty: "background-color, color",
    transitionDuration: { default: duration.fast, [env.reducedMotion]: "0s" },
    transitionTimingFunction: easing.stiff,
  },
  pagesIdle: {
    color: neutral.n700,
    backgroundColor: { default: "transparent", [env.hoverable]: { default: "transparent", ":hover": neutral.n100 } },
  },
  pagesOpen: { color: accent.a700, backgroundColor: accent.a50 },
  pageTotal: { color: neutral.n500, fontWeight: weight.medium },
  /** The AI's own violet, as everywhere the assistant appears. */
  ai: {
    display: "flex",
    height: 30,
    alignItems: "center",
    gap: space.s1_5,
    borderRadius: radii.control,
    borderWidth: 0,
    paddingInline: space.s2_5,
    fontFamily: "inherit",
    fontSize: text.control,
    lineHeight: leading.control,
    fontWeight: weight.medium,
    color: violet.v600,
    backgroundColor: { default: "transparent", [env.hoverable]: { default: "transparent", ":hover": violet.v50 } },
    cursor: "pointer",
  },
  aiOpen: { backgroundColor: violet.v100, color: violet.v700 },
  /**
   * An upright phone stacks the follow pill over the pager; on its side it has
   * the width to set them side by side, which halves how much page they cover.
   */
  viewportCompact: {
    bottom: "var(--viewport-bottom, calc(env(safe-area-inset-bottom, 0px) + 0.75rem))",
    flexDirection: { default: "column", [bp.md]: "row" },
    gap: { default: 0, [bp.md]: space.s2 },
  },
  viewportLandscape: {
    right: space.s2,
    bottom: space.s2,
    left: "auto",
    transform: "none",
  },
  /**
   * The control capsules. The `indigo-*` these used was never in the theme —
   * the navigation pill is the very case `board.ts`'s header notes — so every
   * one of them is the accent now.
   */
  bandCapsule: {
    position: "relative",
    display: "flex",
    alignItems: "center",
    gap: 2,
    borderRadius: radii.pill,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: border.subtle,
    backgroundColor: surface.raised,
    padding: space.s1,
    // Flat: a hairline on the board, not a popover lifted off it, whose 40px
    // shadow hazed the page under the whole capsule.
    boxShadow: shadows.hairline,
  },
  /** A regular board's capsule: 36px, a control's radius rather than a pill's. */
  bandCapsuleRegular: { height: 36, boxSizing: "border-box", borderRadius: radii.field, paddingBlock: 0, paddingInline: 2 },
  /** Divider geometry; the rules are `boardDivider`'s. */
  bandDivider: { height: 16, marginInline: space.s1 },
});

type ConnectedUser = HandoffTarget;

interface WhiteboardViewportControlsProps {
  chrome: WhiteboardChromeConfig;
  canEditWhiteboard: boolean;
  canAddPages: boolean;
  isAddingPage?: boolean;
  pages: WhiteboardPage[];
  currentPage: number;
  /** Null while the reader has not zoomed (each page fitted), else a percentage of the page filling the width. */
  zoomPercent: number | null;
  onPageChange: (pageNumber: number) => void;
  onAddPage?: () => void;
  onInsertPageAfter?: (afterPageNumber: number) => void;
  onDeletePage?: () => void;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onResetView: () => void;
  canManageNavigation?: boolean;
  isNavigationController?: boolean;
  myUserId?: string | null;
  navigationControllerName?: string | null;
  connectedUsers?: ConnectedUser[];
  onSetNavigationController?: (targetUserId: string) => Promise<void>;
  /** Give someone edit access, by grant principal: handing the board to a reader does this first. */
  onGrantEditAccess?: (principalKey: string) => Promise<void>;
  onReleaseNavigationController?: () => Promise<void>;
  /** Regular boards only: whether the page rail is open, and the way to toggle it. */
  pageRailOpen?: boolean;
  onTogglePageRail?: () => void;
  /** Orb, the board assistant, for a reader who has no palette to find it in. */
  ai?: { open: boolean; onToggle: () => void };
  /** Following the presenter; null while there is nobody to follow. */
  follow?: WhiteboardFollowState | null;
  /** A reader's request for edit access: whether it is waiting, and the way to ask. Null for anyone who can edit. */
  editAccess?: { requested: boolean; onRequest: () => void } | null;
  /** The presenter's: whether they have let everyone look around. Null for anyone else. */
  presenting?: { roam: boolean; onToggleRoam: () => void } | null;
  /**
   * Show sources, beside zoom because it is a way of looking at the board:
   * a reader with no palette needs it as much as an editor does.
   */
  sources?: { showing: boolean; onToggle: () => void };
  /** Regular boards: Undo / Redo live in the top capsule so the left writing rail stays short and unclipped. */
  history?: { canUndo: boolean; canRedo: boolean; onUndo: () => void; onRedo: () => void };
  /** Regular boards: Page background picker trigger rendered inside the top page capsule. */
  background?: ReactNode;
  /** Quiet Mathatic problem pill (Answer / Solution quick peek) for the current page. */
  mathaticPill?: ReactNode;
  /**
   * The controls' height as rendered — the upright dock with the status pills
   * stacked over it, or the top band, wrapped or not — or null when they stand
   * sideways. The camera keeps the page clear of exactly this, so a pill that
   * appears never covers the page.
   */
  onControlsHeightChange?: (heightPx: number | null) => void;
}

export function WhiteboardViewportControls({
  chrome,
  canEditWhiteboard,
  canAddPages,
  isAddingPage = false,
  pages,
  currentPage,
  zoomPercent,
  onPageChange,
  onAddPage,
  onInsertPageAfter,
  onDeletePage,
  onZoomIn,
  onZoomOut,
  onResetView,
  canManageNavigation = false,
  isNavigationController = false,
  myUserId = null,
  navigationControllerName = null,
  connectedUsers = [],
  onSetNavigationController,
  onGrantEditAccess,
  onReleaseNavigationController,
  pageRailOpen = false,
  onTogglePageRail,
  ai,
  follow = null,
  editAccess = null,
  presenting = null,
  sources,
  history,
  background,
  mathaticPill,
  onControlsHeightChange,
}: WhiteboardViewportControlsProps) {
  const compact = chrome.mode === "compact";
  // A regular board keeps its controls in its top corner, away from the
  // writing hand; a phone keeps them in one capsule where a thumb reaches
  // them. The camera keeps the page clear of the same placement.
  const placement = controlsPlacement(chrome);
  const regular = placement === "corner";
  const sideways = placement === "side";
  // The upright dock and the corner band both grow with what they hold (status
  // pills stacked over the pager; a band wrapped to a second row), and the
  // camera keeps the page clear of their measured height. The side capsule is fixed.
  const controlsRef = useControlsHeight(placement !== "side", onControlsHeightChange);
  const pageCount = Math.max(pages.length, 1);
  const isLastPage = currentPage >= pageCount;
  const pageLabel = String(currentPage);
  const handoffCandidates = connectedUsers.filter((user) => user.userId !== myUserId);
  const hasNavigationController = navigationControllerName !== null;
  const canHandOff =
    canManageNavigation &&
    !hasNavigationController &&
    Boolean(onSetNavigationController) &&
    handoffCandidates.length > 0;
  const hasInsertHandler = Boolean(onInsertPageAfter || onAddPage);

  const handleInsert = () => {
    if (isAddingPage) return;
    if (onInsertPageAfter) onInsertPageAfter(currentPage);
    else onAddPage?.();
  };

  const zoomControls = !compact && (
    <ViewportZoomControls
      zoomPercent={zoomPercent}
      onZoomIn={onZoomIn}
      onZoomOut={onZoomOut}
      onResetView={onResetView}
    />
  );

  const sourcesButton = sources && (
    <ControlButton label="Show sources" pressed={sources.showing} onClick={sources.onToggle} large={compact}>
      <Tags size={16} />
    </ControlButton>
  );

  const handoff = (
    <PresenterHandoffPopover
      canHandOff={canHandOff}
      candidates={handoffCandidates}
      regular={regular}
      compact={compact}
      onSetNavigationController={onSetNavigationController}
      onGrantEditAccess={onGrantEditAccess}
    />
  );

  const statusPills = (
    <ViewportStatusPills
      regular={regular}
      sideways={sideways}
      presenting={presenting}
      follow={follow}
      editAccess={editAccess}
      canManageNavigation={canManageNavigation}
      isNavigationController={isNavigationController}
      navigationControllerName={navigationControllerName}
      onReleaseNavigationController={onReleaseNavigationController}
    />
  );

  // The regular board: the corner at the top, one capsule — pages, then zoom,
  // then the rarer ways of looking. The page control opens the rail of
  // thumbnails rather than a grid of numbers — the rail is the page list, so
  // the capsule only says where you are in it.
  if (regular) {
    const divider = <span {...stylex.props(boardDivider.vertical, styles.bandDivider)} />;
    return (
      <div ref={controlsRef} data-viewport-placement="band" {...stylex.props(styles.viewport, styles.viewportBand)}>
        <div {...stylex.props(styles.bandPart)}>
          <div {...stylex.props(styles.bandCapsule, styles.bandCapsuleRegular)}>
            <ControlButton
              label="Previous page"
              onClick={() => onPageChange(Math.max(1, currentPage - 1))}
              disabled={currentPage <= 1}
            >
              <ChevronLeft size={16} />
            </ControlButton>
            <button
              type="button"
              onClick={onTogglePageRail}
              aria-pressed={pageRailOpen}
              aria-label={`Page ${pageLabel} of ${pageCount}. ${pageRailOpen ? "Hide" : "Show"} all pages`}
              title={pageRailOpen ? "Hide the page list" : "Show every page"}
              {...stylex.props(styles.pages, pageRailOpen ? styles.pagesOpen : styles.pagesIdle)}
            >
              <span>
                Page {pageLabel}
                <span {...stylex.props(styles.pageTotal)}> of {pageCount}</span>
              </span>
            </button>
            <ControlButton
              label="Next page"
              onClick={() => onPageChange(Math.min(pageCount, currentPage + 1))}
              disabled={isLastPage}
            >
              <ChevronRight size={16} />
            </ControlButton>
            {canAddPages && !pageRailOpen && hasInsertHandler && (
              <ControlButton label="New page after this one" onClick={handleInsert} disabled={isAddingPage}>
                <Plus size={16} />
              </ControlButton>
            )}
            {divider}
            {zoomControls}
            {history && (
              <>
                {divider}
                <ControlButton label="Undo" onClick={history.onUndo} disabled={!history.canUndo}>
                  <Undo2 size={16} />
                </ControlButton>
                <ControlButton label="Redo" onClick={history.onRedo} disabled={!history.canRedo}>
                  <Redo2 size={16} />
                </ControlButton>
              </>
            )}
            {background && (
              <>
                {divider}
                {background}
              </>
            )}
            {sourcesButton && divider}
            {sourcesButton}
            {canHandOff && divider}
            {handoff}
            {ai && (
              <>
                {divider}
                <button
                  type="button"
                  onClick={ai.onToggle}
                  aria-pressed={ai.open}
                  aria-label="Ask Orb"
                  title="Ask Orb"
                  {...stylex.props(styles.ai, ai.open && styles.aiOpen)}
                >
                  <Sparkles size={14} />
                  Orb
                </button>
              </>
            )}
          </div>
        </div>
        {mathaticPill && <div {...stylex.props(styles.bandPart)}>{mathaticPill}</div>}
        {statusPills}
      </div>
    );
  }

  return (
    <div
      ref={controlsRef}
      data-viewport-placement={sideways ? "landscape" : "compact"}
      {...stylex.props(
        styles.viewport,
        styles.viewportCompact,
        sideways && styles.viewportLandscape,
        styles.viewportBottomCompact,
      )}
    >
      {statusPills}
      {mathaticPill}

      <div {...stylex.props(styles.bandCapsule)}>
        {zoomControls}
        {!compact && <span {...stylex.props(boardDivider.vertical, styles.bandDivider)} />}

        <ControlButton
          label="Previous page"
          onClick={() => onPageChange(Math.max(1, currentPage - 1))}
          disabled={currentPage <= 1}
          large={compact}
        >
          <ChevronLeft size={16} />
        </ControlButton>
        <ViewportPagePicker
          pages={pages}
          currentPage={currentPage}
          pageCount={pageCount}
          pageLabel={pageLabel}
          compact={compact}
          canAddPages={canAddPages}
          canEditWhiteboard={canEditWhiteboard}
          isAddingPage={isAddingPage}
          hasInsertHandler={hasInsertHandler}
          onPageChange={onPageChange}
          onInsert={handleInsert}
          onDeletePage={onDeletePage}
        />
        <ControlButton
          label="Next page"
          onClick={() => onPageChange(Math.min(pageCount, currentPage + 1))}
          disabled={isLastPage}
          large={compact}
        >
          <ChevronRight size={16} />
        </ControlButton>

        {/* The page rail carries "add page" when it is mounted; two + buttons
            a few hundred pixels apart is one too many. */}
        {canAddPages && !chrome.pageRailVisible && hasInsertHandler && (
          <>
            <span {...stylex.props(boardDivider.vertical, styles.bandDivider)} />
            <ControlButton
              label="New page"
              onClick={handleInsert}
              disabled={isAddingPage}
              large={compact}
            >
              <FilePlus size={16} />
            </ControlButton>
          </>
        )}

        {handoff}

        {sourcesButton && (
          <>
            <span {...stylex.props(boardDivider.vertical, styles.bandDivider)} />
            {sourcesButton}
          </>
        )}
      </div>
    </div>
  );
}
