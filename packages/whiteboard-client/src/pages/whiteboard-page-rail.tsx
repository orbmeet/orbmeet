import { accent, ink, neutral } from "@orbmeet/ui/tokens/colors.stylex";
import { boardZIndex } from "@orbmeet/ui/tokens/layers.stylex";
import { env } from "@orbmeet/ui/tokens/media.stylex";
import { duration, easing } from "@orbmeet/ui/tokens/motion.stylex";
import { radii } from "@orbmeet/ui/tokens/radii.stylex";
import { space } from "@orbmeet/ui/tokens/space.stylex";
import { weight } from "@orbmeet/ui/tokens/typography.stylex";
import * as stylex from "@stylexjs/stylex";
import { Fragment, useEffect, useRef, useState } from "react";
import { Plus } from "lucide-react";
import { WHITEBOARD_CONFIG } from "@orbmeet/whiteboard-core/config";
import type { WhiteboardPage } from "./page-manager";
import type { PageThumbnails } from "./use-page-thumbnails";
import { PageCard, PageMenu } from "./page-rail-card";
import { railVars } from "../styles/board-context.stylex";
import { scrim } from "@orbmeet/ui/tokens/wash.stylex";
import {
  WHITEBOARD_PAGE_RAIL_CARD_MAX_HEIGHT_PX,
  WHITEBOARD_PAGE_RAIL_WIDTH_PX,
} from "../camera/viewport-insets";

/**
 * The gap between two thumbnails, which is also the insert row.
 *
 * Two heights, because the row has two jobs depending on what is pointing at
 * it. On a mouse the caret appears under the cursor and a thin gap is enough
 * to aim at. On touch there is no cursor to appear under: the row has to be
 * permanently visible *and* big enough to hit, and 12px is neither.
 *
 * This is the bug the rail shipped with. `caretOpacity` was gated on
 * `@media (hover: hover) and (pointer: fine)`, which an iPad is not — so on a
 * tablet the insert affordance was rendered at `opacity: 0` forever, and
 * "add a page between 4 and 5" had no answer anywhere in the product. The
 * page menu below is the other half of the answer; this is the fast path.
 */
const RAIL_ROW_GAP_PX = 28;
const RAIL_ROW_GAP_HOVERABLE_PX = 14;

/**
 * A thumbnail's width. Its height comes from the page it stands for.
 *
 * A literal rather than the import from `viewport-insets`: StyleX resolves
 * `stylex.create` at build time and can only follow values it can statically
 * reach, which a plain module constant is not. The number it must equal is
 * `WHITEBOARD_PAGE_RAIL_CARD_WIDTH_PX` — the thumbnail renderer solves its
 * raster size from that one, and a test asserts the two agree so the pair
 * cannot drift into a permanently blurry rail.
 */
const CARD_WIDTH = 88;

/**
 * Bounds on a card's height.
 *
 * A card takes its aspect from its own frame, so a thumbnail has the page's
 * proportions; the clamp is only there so a deliberately extreme frame cannot
 * produce a card taller than the rail.
 */
const MIN_CARD_HEIGHT = 52;

function cardHeightFor(page: WhiteboardPage): number {
  const width = page.width;
  if (!Number.isFinite(page.height) || page.height <= 0 || !Number.isFinite(width) || width <= 0) {
    return Math.round((CARD_WIDTH * WHITEBOARD_CONFIG.PAGE_HEIGHT) / WHITEBOARD_CONFIG.PAGE_WIDTH);
  }
  const height = Math.round((CARD_WIDTH * page.height) / width);
  return Math.min(
    WHITEBOARD_PAGE_RAIL_CARD_MAX_HEIGHT_PX,
    Math.max(MIN_CARD_HEIGHT, height),
  );
}

const ghostBreathe = stylex.keyframes({
  "0%": { opacity: 0.35 },
  "50%": { opacity: 0.8 },
  "100%": { opacity: 0.35 },
});

const styles = stylex.create({
  /**
   * Two parts: a heading and one scroller.
   *
   * The zoom controls live in the canvas's bottom-right corner, not in a band
   * at the rail's foot: that band would need a hand-kept constant equal to the
   * rendered height of a capsule whose contents are conditional, and a number
   * kept equal to a rendered height by hand eventually stops being equal.
   */
  rail: {
    position: "absolute",
    top: 0,
    bottom: 0,
    left: 0,
    zIndex: boardZIndex.rail,
    display: "flex",
    flexDirection: "column",
    alignItems: "stretch",
    borderRightWidth: 1,
    borderRightStyle: "solid",
    borderRightColor: scrim.hairline,
    backgroundColor: "var(--wb-document-bg)",
    paddingTop: space.s3,
  },
  /**
   * The rail's band, as a dynamic style rather than a literal: the camera
   * reserves exactly this width (see `viewport-insets`), and the two must not
   * be able to drift.
   */
  railWidth: (px: number) => ({ width: px }),
  count: {
    flexShrink: 0,
    paddingInline: space.s2,
    paddingBottom: space.s2,
    textAlign: "center",
    fontSize: "11px",
    lineHeight: 1,
    fontWeight: weight.medium,
    color: neutral.n500,
  },

  /** The only scroller. Fades at its foot rather than cutting a card in half. */
  scroller: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: "0%",
    minHeight: 0,
    overflowY: "auto",
    overflowX: "hidden",
    overscrollBehavior: "contain",
    scrollbarWidth: "none",
    "::-webkit-scrollbar": { display: "none" },
    // The fade is exactly as deep as the list's own bottom padding, so at the
    // end of the scroll it dims empty space rather than the append button.
    maskImage: "linear-gradient(to bottom, black calc(100% - 16px), transparent 100%)",
  },
  list: {
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    paddingBottom: space.s6,
  },
  slotHeight: (px: number) => ({ height: px }),

  /**
   * The row between two thumbnails, and the button that lives in it.
   *
   * Fixed height, always. A row that grows under the pointer pushes every page
   * below it down and then lets it spring back — the rail would ripple while
   * you aim at it, and the target would move out from under the cursor.
   *
   * On touch the mark is permanently at rest visible, because there is no
   * hover state to reveal it with and an invisible control is not a control.
   * On a mouse it still fades in per row rather than as a set: the list used
   * to raise every caret in the document to half opacity the moment the
   * pointer entered it, which drew twenty-two "insert here" marks to answer a
   * question about one gap.
   */
  caret: {
    display: "flex",
    height: { default: RAIL_ROW_GAP_PX, [env.hoverable]: RAIL_ROW_GAP_HOVERABLE_PX },
    width: CARD_WIDTH,
    flexShrink: 0,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 0,
    backgroundColor: "transparent",
    padding: 0,
    cursor: "pointer",
    pointerEvents: { default: "auto", ":disabled": "none" },
    [railVars.caretOpacity]: {
      default: "0.55",
      [env.hoverable]: { default: "0", ":hover": "1" },
      ":focus-visible": "1",
      ":active": "1",
      ":disabled": "0",
    },
  },
  caretMark: {
    display: "flex",
    width: "100%",
    alignItems: "center",
    justifyContent: "center",
    opacity: railVars.caretOpacity,
    transitionProperty: "opacity",
    transitionDuration: { default: "120ms", [env.reducedMotion]: "0s" },
    transitionTimingFunction: "ease-out",
  },
  caretRule: { height: 1, flexGrow: 1, flexShrink: 1, flexBasis: "0%", backgroundColor: accent.a400 },
  /**
   * The `+` itself. A filled disc on touch — at rest, with no hover to explain
   * it, a bare glyph on a hairline reads as decoration rather than a button.
   */
  caretIcon: {
    display: "flex",
    height: { default: 18, [env.hoverable]: 14 },
    width: { default: 18, [env.hoverable]: 14 },
    flexShrink: 0,
    alignItems: "center",
    justifyContent: "center",
    marginInline: 3,
    borderRadius: radii.pill,
    color: { default: ink.onDark, [env.hoverable]: accent.a600 },
    backgroundColor: { default: accent.a500, [env.hoverable]: "transparent" },
  },

  /**
   * The empty row where an insert would be meaningless — below the last page,
   * and every row when the viewer cannot place pages at all. Same height as a
   * caret row, so the list's rhythm does not change with permissions.
   */
  gap: {
    flexShrink: 0,
    height: { default: RAIL_ROW_GAP_PX, [env.hoverable]: RAIL_ROW_GAP_HOVERABLE_PX },
  },

  /** The slot a page is about to occupy, held open while the room answers. */
  ghost: {
    display: "flex",
    width: CARD_WIDTH,
    flexShrink: 0,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: radii.field,
    borderWidth: 1,
    borderStyle: "dashed",
    borderColor: accent.a400,
    backgroundColor: `color-mix(in oklab, ${accent.a50} 70%, transparent)`,
    color: accent.a500,
    opacity: { default: 1, [env.reducedMotion]: 0.6 },
    animationName: { default: ghostBreathe, [env.reducedMotion]: "none" },
    animationDuration: "1.1s",
    animationIterationCount: "infinite",
    animationTimingFunction: "ease-in-out",
  },

  add: {
    display: "flex",
    height: space.s10,
    width: CARD_WIDTH,
    flexShrink: 0,
    alignItems: "center",
    justifyContent: "center",
    gap: space.s1,
    borderRadius: radii.field,
    borderWidth: 1,
    borderStyle: "dashed",
    borderColor: { default: neutral.n300, [env.hoverable]: { default: neutral.n300, ":hover": accent.a400 } },
    backgroundColor: { default: "transparent", [env.hoverable]: { default: "transparent", ":hover": accent.a50 } },
    color: { default: neutral.n500, [env.hoverable]: { default: neutral.n400, ":hover": accent.a600 } },
    fontFamily: "inherit",
    fontSize: "11px",
    lineHeight: 1,
    fontWeight: weight.medium,
    cursor: { default: "pointer", ":disabled": "not-allowed" },
    opacity: { default: 1, ":disabled": 0.4 },
    transform: { default: "none", ":active": "scale(0.95)" },
    transitionProperty: "color, background-color, border-color, transform",
    transitionDuration: { default: duration.instant, [env.reducedMotion]: "0s" },
    transitionTimingFunction: easing.stiff,
    [railVars.addIconRotation]: { default: "0deg", [env.hoverable]: { default: "0deg", ":hover": "90deg" } },
  },
  addIcon: {
    transform: `rotate(${railVars.addIconRotation})`,
    transitionProperty: "transform",
    transitionDuration: { default: duration.base, [env.reducedMotion]: "0s" },
  },

  /** Positioning context for a card's menu. */
  row: { position: "relative", display: "flex", flexShrink: 0, justifyContent: "center" },
});

/** Long enough to cover the card entrance plus its delayed ripple. */
const PAGE_ENTER_MS = 1000;

/** Where a press that has not come back from the room yet is aimed. */
type PendingAdd = { at: "end" } | { at: "after"; pageNumber: number };

/**
 * Which pages appeared since the previous render.
 *
 * A page arrives from the CRDT, not from the click — a collaborator's page
 * lands here the same way yours does — so "new" can only be read by comparing
 * against what the rail was showing a moment ago. React's guarded render-time
 * state adjustment makes the entry class part of the first committed frame;
 * an effect then retires the class after the CSS animation has finished.
 */
function useEnteringPages(pages: WhiteboardPage[]): (id: string) => boolean {
  const ids = pages.map((page) => String(page.id));
  const [arrival, setArrival] = useState(() => ({
    ids,
    entering: new Set<string>(),
  }));

  if (
    ids.length !== arrival.ids.length ||
    ids.some((id, index) => id !== arrival.ids[index])
  ) {
    const currentIds = new Set(ids);
    const previousIds = new Set(arrival.ids);
    const entering = new Set(
      [...arrival.entering].filter((id) => currentIds.has(id)),
    );
    for (const id of ids) {
      if (!previousIds.has(id)) entering.add(id);
    }
    setArrival({ ids, entering });
  }

  useEffect(() => {
    if (arrival.entering.size === 0) return;
    const timeout = window.setTimeout(() => {
      setArrival((current) =>
        current.entering.size === 0
          ? current
          : { ...current, entering: new Set() },
      );
    }, PAGE_ENTER_MS);
    return () => window.clearTimeout(timeout);
  }, [arrival.entering]);

  return (id: string) => arrival.entering.has(id);
}

/** The slot a page is about to occupy, held open while the room answers. */
function PendingPageSlot({ height }: { height: number }) {
  return (
    <div
      aria-hidden
      data-pending-page
      {...stylex.props(styles.ghost, styles.slotHeight(height))}
    >
      <Plus size={14} />
    </div>
  );
}

/**
 * "Put a page here" — the row that lives in the gap between two thumbnails.
 *
 * Insert renumbers every page below it for everyone in the room, so it is a
 * deliberate gesture rather than the rail's default: position carries the
 * meaning, and the row only exists where a page can actually land.
 */
function InsertPageHere({
  afterPageNumber,
  disabled,
  onInsert,
}: {
  afterPageNumber: number;
  disabled: boolean;
  onInsert: (afterPageNumber: number) => void;
}) {
  return (
    <button
      type="button"
      onClick={() => {
        if (!disabled) onInsert(afterPageNumber);
      }}
      disabled={disabled}
      data-insert-after={afterPageNumber}
      aria-label={
        afterPageNumber === 0
          ? "Insert page before page 1"
          : `Insert page after page ${afterPageNumber}`
      }
      {...stylex.props(styles.caret)}
    >
      <span aria-hidden {...stylex.props(styles.caretMark)}>
        <span {...stylex.props(styles.caretRule)} />
        <span {...stylex.props(styles.caretIcon)}>
          <Plus size={11} strokeWidth={3} />
        </span>
        <span {...stylex.props(styles.caretRule)} />
      </span>
    </button>
  );
}

/**
 * Every page in the document, down the left of the board.
 *
 * Without it, a board's other pages would have one trace in the UI: the
 * `1 / 3` in the bottom pager, which you have to already be looking at to
 * read. With the page fitted to the viewport there is no page edge peeking
 * below the fold either, so a three-page board and a one-page board would look
 * identical and people draw off the end of page 1 rather than turning the page.
 *
 * The rail is a list, not a scroll position: click a page to go to it, and the
 * count is legible without clicking anything. Each row shows the page itself
 * (see `use-page-thumbnails`) rather than only its number, because the
 * question people bring to a page list is "which one is the one I want", and
 * a number cannot answer it.
 *
 * ## Adding a page
 *
 * Three gestures, and every one of them works with a finger:
 *
 *   - the row between two thumbnails inserts there, including a row *above
 *     page 1*;
 *   - the `+` at the foot appends after the last page, renumbering nothing;
 *   - the page menu — a second tap on the card you are already on — does both
 *     by name, for anyone who did not read a hairline as a button.
 *
 * The first of those shipped gated behind `:hover`, which meant that on a
 * tablet it did not ship. The others exist because one affordance for an
 * operation this common was already one too few.
 */
export function WhiteboardPageRail({
  pages,
  currentPage,
  canAddPages,
  canDeletePages = false,
  isAddingPage = false,
  thumbnails,
  onPageChange,
  onAddPage,
  onInsertPageAfter,
  onDeletePage,
}: {
  pages: WhiteboardPage[];
  currentPage: number;
  canAddPages: boolean;
  canDeletePages?: boolean;
  isAddingPage?: boolean;
  thumbnails?: PageThumbnails;
  onPageChange: (pageNumber: number) => void;
  onAddPage?: () => void;
  /** `0` inserts before page 1; `n` inserts after page `n`. */
  onInsertPageAfter?: (afterPageNumber: number) => void;
  onDeletePage?: (pageNumber: number) => void;
}) {
  const isEntering = useEnteringPages(pages);
  const [pending, setPending] = useState<PendingAdd | null>(null);
  const [menuPageId, setMenuPageId] = useState<string | null>(null);
  const menuAnchorRef = useRef<HTMLElement | null>(null);
  const scrollerRef = useRef<HTMLDivElement | null>(null);

  const openMenu = (pageId: string, card: HTMLElement) => {
    menuAnchorRef.current = card;
    setMenuPageId(pageId);
  };

  useEffect(() => {
    if (!pending || isAddingPage) return;
    const timeout = window.setTimeout(() => setPending(null), 0);
    return () => window.clearTimeout(timeout);
  }, [isAddingPage, pending]);

  // A page that went away — deleted here or by somebody else — must not leave
  // its menu open over the card that took its place.
  useEffect(() => {
    if (menuPageId !== null && !pages.some((page) => String(page.id) === menuPageId)) {
      setMenuPageId(null);
    }
  }, [menuPageId, pages]);

  // Close the page menu when the rail scrolls so a short action list never
  // drifts away from the card it belongs to.
  useEffect(() => {
    if (!menuPageId) return;
    const close = () => setMenuPageId(null);
    const scroller = scrollerRef.current;
    scroller?.addEventListener("scroll", close, { passive: true });
    return () => {
      scroller?.removeEventListener("scroll", close);
    };
  }, [menuPageId]);

  if (pages.length === 0) return null;

  const canInsert = canAddPages && !!onInsertPageAfter;
  const canDelete = canDeletePages && !!onDeletePage && pages.length > 1;
  const hasMenu = canInsert || canDelete;
  const pendingAfter =
    isAddingPage && pending?.at === "after" ? pending.pageNumber : null;
  const pendingAtEnd = isAddingPage && pending?.at === "end";
  // A slot is held open at the shape of the page it is standing in for.
  const ghostHeight = cardHeightFor(
    pages[Math.max(0, Math.min(pages.length - 1, currentPage - 1))] ?? pages[0],
  );

  const insertAt = (afterPageNumber: number) => {
    if (!onInsertPageAfter || isAddingPage) return;
    setMenuPageId(null);
    setPending({ at: "after", pageNumber: afterPageNumber });
    onInsertPageAfter(afterPageNumber);
  };

  const menuPage = menuPageId ? pages.find((page) => String(page.id) === menuPageId) ?? null : null;

  return (
    <nav
      aria-label="Pages"
      // Opaque, not floating: the camera reserves the rail's band, but tldraw
      // re-centres the page itself when it is narrower than the viewport, so a
      // tall window can still slide a page edge under here. A solid column
      // makes that a clean boundary instead of a page peeking out from beneath
      // the buttons.
      {...stylex.props(styles.rail, styles.railWidth(WHITEBOARD_PAGE_RAIL_WIDTH_PX))}
    >
      <span {...stylex.props(styles.count)}>
        {pages.length === 1 ? "1 page" : `${pages.length} pages`}
      </span>

      <div ref={scrollerRef} {...stylex.props(styles.scroller)}>
        {/* The list owns its own row spacing so an insert row can occupy the
            gap it would otherwise leave empty. */}
        <div {...stylex.props(styles.list)}>
          {/* Above page 1. The rail had no way to express this position, and
              the client clamped `afterPageNumber` to 1 — even though the
              server has always accepted 0. */}
          {canInsert ? (
            <InsertPageHere afterPageNumber={0} disabled={isAddingPage} onInsert={insertAt} />
          ) : (
            <div {...stylex.props(styles.gap)} />
          )}
          {pendingAfter === 0 && <PendingPageSlot height={ghostHeight} />}

          {pages.map((page, index) => {
            const isLast = index === pages.length - 1;
            return (
              <Fragment key={page.id}>
                <div {...stylex.props(styles.row)}>
                  <PageCard
                    page={page}
                    height={cardHeightFor(page)}
                    isCurrent={page.number === currentPage}
                    isEntering={isEntering(String(page.id))}
                    hasMenu={hasMenu}
                    thumbnails={thumbnails}
                    onPageChange={onPageChange}
                    onOpenMenu={openMenu}
                  />
                </div>
                {pendingAfter === page.number && <PendingPageSlot height={ghostHeight} />}
                {canInsert && !isLast ? (
                  <InsertPageHere
                    afterPageNumber={page.number}
                    disabled={isAddingPage}
                    onInsert={insertAt}
                  />
                ) : (
                  <div {...stylex.props(styles.gap)} />
                )}
              </Fragment>
            );
          })}
          {pendingAtEnd && <PendingPageSlot height={ghostHeight} />}

          {canAddPages && onAddPage && (
            <button
              type="button"
              onClick={() => {
                if (isAddingPage) return;
                setMenuPageId(null);
                setPending({ at: "end" });
                onAddPage();
              }}
              disabled={isAddingPage}
              aria-label="Add page at end"
              {...stylex.props(styles.add)}
            >
              <Plus size={14} strokeWidth={2.5} {...stylex.props(styles.addIcon)} />
              Page
            </button>
          )}
        </div>
      </div>

      <PageMenu
        page={menuPage}
        anchorRef={menuAnchorRef}
        canInsert={canInsert}
        canDelete={canDelete}
        isBusy={isAddingPage}
        onInsertBefore={() => menuPage && insertAt(menuPage.number - 1)}
        onInsertAfter={() => menuPage && insertAt(menuPage.number)}
        onDelete={() => {
          if (!menuPage) return;
          setMenuPageId(null);
          onDeletePage?.(menuPage.number);
        }}
        onClose={() => setMenuPageId(null)}
      />
    </nav>
  );
}
