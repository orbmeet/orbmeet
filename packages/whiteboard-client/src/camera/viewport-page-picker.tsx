import { useState } from "react";
import { PopoverContent, PopoverRoot, PopoverTrigger } from "@orbmeet/ui/react/popover";
import { Plus, Trash2 } from "lucide-react";
import { danger, ink, neutral } from "@orbmeet/ui/tokens/colors.stylex";
import { env } from "@orbmeet/ui/tokens/media.stylex";
import { duration, easing } from "@orbmeet/ui/tokens/motion.stylex";
import { radii } from "@orbmeet/ui/tokens/radii.stylex";
import { space } from "@orbmeet/ui/tokens/space.stylex";
import { leading, text, weight } from "@orbmeet/ui/tokens/typography.stylex";
import * as stylex from "@stylexjs/stylex";
import { boardPanel } from "../styles/board";
import type { WhiteboardPage } from "../pages/page-manager";

const styles = stylex.create({
  /** The jump-to-page grid. */
  pagePicker: {
    width: "max-content",
    maxWidth: "min(20rem, calc(100vw - 2rem))",
  },
  pageGrid: {
    display: "grid",
    maxHeight: "14rem",
    gridTemplateColumns: "repeat(5, minmax(0, 1fr))",
    gap: space.s1,
    overflowY: "auto",
  },
  pageTile: {
    height: space.s10,
    width: space.s10,
    borderRadius: radii.control,
    borderWidth: 0,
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
  pageTileCurrent: { backgroundColor: neutral.n600, color: ink.onDark },
  pageTileIdle: {
    color: neutral.n600,
    backgroundColor: { default: "transparent", [env.hoverable]: { default: "transparent", ":hover": neutral.n100 } },
  },
  pagePickerFoot: {
    marginTop: space.s2,
    display: "flex",
    gap: space.s1,
    borderTopWidth: 1,
    borderTopStyle: "solid",
    borderTopColor: neutral.n100,
    paddingTop: space.s2,
  },
  newPage: {
    display: "flex",
    height: space.s10,
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: "0%",
    alignItems: "center",
    justifyContent: "center",
    gap: space.s2,
    borderRadius: radii.control,
    borderWidth: 0,
    paddingInline: space.s3,
    fontFamily: "inherit",
    fontSize: text.control,
    lineHeight: leading.control,
    fontWeight: weight.medium,
    color: neutral.n700,
    backgroundColor: neutral.n50,
    cursor: "pointer",
    opacity: { default: 1, ":disabled": 0.4 },
  },
  deletePage: {
    display: "flex",
    height: space.s10,
    width: space.s10,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: radii.control,
    borderWidth: 0,
    padding: 0,
    cursor: "pointer",
    color: { default: neutral.n400, [env.hoverable]: { default: neutral.n400, ":hover": danger.d600 } },
    backgroundColor: { default: "transparent", [env.hoverable]: { default: "transparent", ":hover": danger.d50 } },
  },

  /** The pager readout: "2 / 5". */
  pager: {
    borderRadius: radii.pill,
    borderWidth: 0,
    paddingInline: space.s3,
    fontFamily: "inherit",
    fontSize: text.sm,
    lineHeight: leading.sm,
    fontWeight: weight.medium,
    fontVariantNumeric: "tabular-nums",
    color: neutral.n700,
    backgroundColor: { default: "transparent", [env.hoverable]: { default: "transparent", ":hover": neutral.n100 } },
    cursor: "pointer",
    transitionProperty: "background-color",
    transitionDuration: { default: duration.fast, [env.reducedMotion]: "0s" },
    transitionTimingFunction: easing.stiff,
  },
  pagerCompact: { height: 44, minWidth: "5rem" },
  pagerRegular: { height: 36, minWidth: "4rem" },
});

export function ViewportPagePicker({
  pages,
  currentPage,
  pageCount,
  pageLabel,
  compact,
  canAddPages,
  canEditWhiteboard,
  isAddingPage,
  hasInsertHandler,
  onPageChange,
  onInsert,
  onDeletePage,
}: {
  pages: WhiteboardPage[];
  currentPage: number;
  pageCount: number;
  pageLabel: string;
  compact: boolean;
  canAddPages: boolean;
  canEditWhiteboard: boolean;
  isAddingPage: boolean;
  hasInsertHandler: boolean;
  onPageChange: (pageNumber: number) => void;
  onInsert: () => void;
  onDeletePage?: () => void;
}) {
  const [showPagePicker, setShowPagePicker] = useState(false);

  return (
    <PopoverRoot open={showPagePicker} onOpenChange={setShowPagePicker}>
      <PopoverTrigger
        render={
          <button
            type="button"
            {...stylex.props(styles.pager, compact ? styles.pagerCompact : styles.pagerRegular)}
            aria-label={`Page ${pageLabel} of ${pageCount}. Choose page`}
          >
            {pageLabel} / {pageCount}
          </button>
        }
      />
      <PopoverContent
        title="Choose page"
        side="top"
        align="center"
        sideOffset={8}
        collisionPadding={8}
        sx={[styles.pagePicker, boardPanel.surface, boardPanel.padMd]}
      >
        <div {...stylex.props(styles.pageGrid)}>
          {pages.map((page) => (
            <button
              key={page.id}
              type="button"
              onClick={() => {
                setShowPagePicker(false);
                onPageChange(page.number);
              }}
              {...stylex.props(
                styles.pageTile,
                page.number === currentPage ? styles.pageTileCurrent : styles.pageTileIdle,
              )}
            >
              {page.number}
            </button>
          ))}
        </div>
        {(canAddPages || (canEditWhiteboard && pages.length > 1)) && (
          <div {...stylex.props(styles.pagePickerFoot)}>
            {canAddPages && hasInsertHandler && (
              <button
                type="button"
                onClick={() => {
                  setShowPagePicker(false);
                  onInsert();
                }}
                disabled={isAddingPage}
                {...stylex.props(styles.newPage)}
              >
                <Plus size={16} />
                New page
              </button>
            )}
            {canEditWhiteboard && onDeletePage && pages.length > 1 && (
              <button
                type="button"
                onClick={() => {
                  setShowPagePicker(false);
                  onDeletePage();
                }}
                {...stylex.props(styles.deletePage)}
                aria-label="Delete current page"
              >
                <Trash2 size={16} />
              </button>
            )}
          </div>
        )}
      </PopoverContent>
    </PopoverRoot>
  );
}
