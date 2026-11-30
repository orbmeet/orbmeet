import { PopoverContent, PopoverRoot } from "@orbmeet/ui/react/popover";
import { accent, danger, ink, neutral, surface } from "@orbmeet/ui/tokens/colors.stylex";
import { env } from "@orbmeet/ui/tokens/media.stylex";
import { duration, easing } from "@orbmeet/ui/tokens/motion.stylex";
import { radii } from "@orbmeet/ui/tokens/radii.stylex";
import { shadows } from "@orbmeet/ui/tokens/shadows.stylex";
import { space } from "@orbmeet/ui/tokens/space.stylex";
import { leading, text, tracking, weight } from "@orbmeet/ui/tokens/typography.stylex";
import * as stylex from "@stylexjs/stylex";
import type { RefObject } from "react";
import { ArrowDownToLine, ArrowUpToLine, Trash2 } from "lucide-react";
import type { WhiteboardPage } from "./page-manager";
import type { PageThumbnails } from "./use-page-thumbnails";
import { boardPanel } from "../styles/board";

/**
 * A thumbnail's width. Must equal `WHITEBOARD_PAGE_RAIL_CARD_WIDTH_PX` in
 * `viewport-insets` — declared as a literal so StyleX resolves it at build time.
 */
const CARD_WIDTH = 88;

/**
 * An arriving page fades and settles into a slot the list has *already* made
 * for it.
 *
 * The old entrance animated the card's height from 0, which meant every page
 * below the new one slid downwards for 260ms — insert a page at the top of a
 * 23-page document and the whole rail was in motion. The reflow that opens the
 * slot is unavoidable and instant; what follows is only the card arriving in
 * it, and nothing else on the rail moves.
 */
const cardIn = stylex.keyframes({
  from: { opacity: 0, transform: "translateY(-4px) scale(0.92)" },
  to: { opacity: 1, transform: "translateY(0) scale(1)" },
});

const cardFlash = stylex.keyframes({
  from: { boxShadow: `0 0 0 0 color-mix(in oklab, ${accent.a500} 45%, transparent)` },
  to: { boxShadow: `0 0 0 9px color-mix(in oklab, ${accent.a500} 0%, transparent)` },
});

const styles = stylex.create({
  card: {
    position: "relative",
    display: "block",
    width: CARD_WIDTH,
    flexShrink: 0,
    overflow: "hidden",
    borderRadius: radii.field,
    borderWidth: 1,
    borderStyle: "solid",
    backgroundColor: surface.raised,
    fontFamily: "inherit",
    padding: 0,
    cursor: "pointer",
    // A long press opens the page menu, so the text under the finger must not
    // be selectable — otherwise the gesture starts a selection instead.
    userSelect: "none",
    transform: { default: "none", ":active": "scale(0.95)" },
    transitionProperty: "transform, border-color, box-shadow",
    transitionDuration: { default: duration.fast, [env.reducedMotion]: "0s" },
    transitionTimingFunction: easing.stiff,
  },
  cardHeight: (px: number) => ({ height: px }),
  cardCurrent: {
    borderColor: accent.a500,
    // The ring rides on the resting lift rather than replacing it.
    boxShadow: `${shadows.lift1}, 0 0 0 2px color-mix(in oklab, ${accent.a500} 35%, transparent)`,
  },
  cardIdle: {
    borderColor: { default: neutral.n200, [env.hoverable]: { default: neutral.n200, ":hover": neutral.n400 } },
    boxShadow: { default: shadows.lift1, [env.hoverable]: { default: shadows.lift1, ":hover": shadows.card } },
  },
  cardEntering: {
    animationName: { default: `${cardIn}, ${cardFlash}`, [env.reducedMotion]: "none" },
    animationDuration: "220ms, 820ms",
    animationDelay: "0ms, 120ms",
    animationTimingFunction: "cubic-bezier(0.2, 0.9, 0.25, 1), ease-out",
  },

  /** The page, as a picture. Contained, so a page of any shape stays whole. */
  thumb: {
    display: "block",
    height: "100%",
    width: "100%",
    objectFit: "contain",
    backgroundColor: surface.raised,
  },
  /**
   * A picture restored from the last session, shown while the live one renders.
   *
   * Held back a touch rather than hidden: a slightly dimmed picture of the page
   * as it was answers "which one is the one I want", and a blank card does not.
   */
  thumbStale: { opacity: 0.72 },
  /** What a card shows until any picture at all exists. */
  thumbPending: { height: "100%", width: "100%", backgroundColor: neutral.n50 },

  /**
   * The page number, as a corner chip.
   *
   * Centred and large, it would sit exactly where the page's own content is, so
   * the number lives in a corner and takes a wash with it — a number has to
   * stay legible over a dense diagram as well as over an empty page.
   */
  badge: {
    position: "absolute",
    right: 4,
    bottom: 4,
    minWidth: 17,
    borderRadius: radii.field,
    paddingInline: 5,
    paddingBlock: 1,
    fontSize: "10px",
    lineHeight: "14px",
    fontWeight: weight.bold,
    fontVariantNumeric: "tabular-nums",
    textAlign: "center",
    color: ink.onDark,
    backgroundColor: `color-mix(in oklab, ${neutral.n900} 62%, transparent)`,
  },
  badgeCurrent: { backgroundColor: accent.a600 },

  /** The page menu surface. Positioned via `PopoverContent` beside its card. */
  menu: {
    minWidth: "11rem",
  },
  menuItem: {
    display: "flex",
    width: "100%",
    alignItems: "center",
    gap: space.s2_5,
    borderRadius: radii.control,
    borderWidth: 0,
    paddingInline: space.s2_5,
    paddingBlock: space.s2,
    fontFamily: "inherit",
    fontSize: text.sm,
    lineHeight: leading.sm,
    fontWeight: weight.medium,
    textAlign: "left",
    whiteSpace: "nowrap",
    cursor: { default: "pointer", ":disabled": "not-allowed" },
    opacity: { default: 1, ":disabled": 0.4 },
    color: { default: neutral.n700, [env.hoverable]: { default: neutral.n700, ":hover": accent.a700 } },
    backgroundColor: { default: "transparent", [env.hoverable]: { default: "transparent", ":hover": accent.a50 } },
  },
  menuItemDanger: {
    color: { default: danger.d600, [env.hoverable]: { default: danger.d600, ":hover": danger.d700 } },
    backgroundColor: { default: "transparent", [env.hoverable]: { default: "transparent", ":hover": danger.d50 } },
  },
  menuRule: {
    height: 1,
    marginBlock: space.s1,
    backgroundColor: neutral.n100,
  },
  menuHeading: {
    paddingInline: space.s2_5,
    paddingBottom: space.s1,
    fontSize: "9.5px",
    lineHeight: 1,
    fontWeight: weight.bold,
    textTransform: "uppercase",
    letterSpacing: tracking.widest,
    color: neutral.n400,
  },
});

/**
 * What you can do to one page, once you are standing on it.
 *
 * The rail's gestures are layered rather than modal: a tap on any card goes to
 * that page, and a second tap on the card you are *already* on — a gesture
 * that would otherwise do nothing — opens this. That keeps navigation, by
 * far the common case, a single unqualified tap, while giving the rarer
 * operations somewhere to live that does not require a hover, a right-click,
 * or twenty-four permanently-drawn overflow buttons.
 */
export function PageMenu({
  page,
  anchorRef,
  canInsert,
  canDelete,
  isBusy,
  onInsertBefore,
  onInsertAfter,
  onDelete,
  onClose,
}: {
  page: WhiteboardPage | null;
  anchorRef: RefObject<HTMLElement | null>;
  canInsert: boolean;
  canDelete: boolean;
  isBusy: boolean;
  onInsertBefore: () => void;
  onInsertAfter: () => void;
  onDelete: () => void;
  onClose: () => void;
}) {
  return (
    <PopoverRoot
      open={page !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      {page && (
        <PopoverContent
          anchor={anchorRef}
          side="right"
          align="start"
          sideOffset={8}
          collisionPadding={8}
          title={`Page ${page.number} actions`}
          role="menu"
          aria-label={`Page ${page.number} actions`}
          data-page-menu={page.number}
          sx={[styles.menu, boardPanel.surface, boardPanel.padSm]}
        >
          <div {...stylex.props(styles.menuHeading)}>Page {page.number}</div>
          <button
            type="button"
            role="menuitem"
            disabled={!canInsert || isBusy}
            onClick={onInsertBefore}
            {...stylex.props(styles.menuItem)}
          >
            <ArrowUpToLine size={15} />
            Insert page above
          </button>
          <button
            type="button"
            role="menuitem"
            disabled={!canInsert || isBusy}
            onClick={onInsertAfter}
            {...stylex.props(styles.menuItem)}
          >
            <ArrowDownToLine size={15} />
            Insert page below
          </button>
          {canDelete && (
            <>
              <div aria-hidden {...stylex.props(styles.menuRule)} />
              <button
                type="button"
                role="menuitem"
                onClick={onDelete}
                {...stylex.props(styles.menuItem, styles.menuItemDanger)}
              >
                <Trash2 size={15} />
                Delete page
              </button>
            </>
          )}
        </PopoverContent>
      )}
    </PopoverRoot>
  );
}

/** One page: its picture, its number, and whether you are standing on it. */
export function PageCard({
  page,
  height,
  isCurrent,
  isEntering,
  hasMenu,
  thumbnails,
  onPageChange,
  onOpenMenu,
}: {
  page: WhiteboardPage;
  height: number;
  isCurrent: boolean;
  isEntering: boolean;
  hasMenu: boolean;
  thumbnails: PageThumbnails | undefined;
  onPageChange: (pageNumber: number) => void;
  onOpenMenu: (pageId: string, card: HTMLElement) => void;
}) {
  const pageId = String(page.id);
  const thumbnail = thumbnails?.byPageId.get(pageId);
  const opensMenu = hasMenu && isCurrent;
  return (
    <button
      type="button"
      ref={thumbnails?.observe(pageId)}
      onClick={(event) => {
        if (opensMenu) onOpenMenu(pageId, event.currentTarget);
        else onPageChange(page.number);
      }}
      // A long press is the other way in, for anyone who reaches for it — and
      // it is how the menu is opened for a page you are *not* on, without
      // making the trip there first.
      onContextMenu={(event) => {
        if (!hasMenu) return;
        event.preventDefault();
        onOpenMenu(pageId, event.currentTarget);
      }}
      aria-label={
        opensMenu
          ? `Page ${page.number}, current page. Open page actions`
          : `Go to page ${page.number}`
      }
      aria-haspopup={opensMenu ? "menu" : undefined}
      aria-current={isCurrent ? "true" : undefined}
      data-entering-page={isEntering || undefined}
      {...stylex.props(
        styles.card,
        styles.cardHeight(height),
        isCurrent ? styles.cardCurrent : styles.cardIdle,
        isEntering && styles.cardEntering,
      )}
    >
      {thumbnail ? (
        // Decorative: the button's own label already names the page, and a
        // thumbnail has no text alternative worth reading out.
        <img
          src={thumbnail.url}
          alt=""
          draggable={false}
          data-stale-thumbnail={thumbnail.stale || undefined}
          {...stylex.props(styles.thumb, thumbnail.stale && styles.thumbStale)}
        />
      ) : (
        <span aria-hidden {...stylex.props(styles.thumbPending)} />
      )}
      <span aria-hidden {...stylex.props(styles.badge, isCurrent && styles.badgeCurrent)}>
        {page.number}
      </span>
    </button>
  );
}
