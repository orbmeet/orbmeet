import { useEditor, useValue } from "tldraw";
import type { PageNavigator } from "./page-navigator";
import {
  getPageFrameHeight,
  getPageFrameWidth,
  isPageFrameShape,
} from "@orbmeet/whiteboard-core/page-frame-model";
import { WHITEBOARD_CONFIG } from "@orbmeet/whiteboard-core/config";
import { Plus } from "lucide-react";
import { fonts, leading, text, weight } from "@orbmeet/ui/tokens/typography.stylex";
import { accent, neutral, surface } from "@orbmeet/ui/tokens/colors.stylex";
import { env } from "@orbmeet/ui/tokens/media.stylex";
import { duration, easing } from "@orbmeet/ui/tokens/motion.stylex";
import { radii } from "@orbmeet/ui/tokens/radii.stylex";
import { shadows } from "@orbmeet/ui/tokens/shadows.stylex";
import { space } from "@orbmeet/ui/tokens/space.stylex";
import * as stylex from "@stylexjs/stylex";

/**
 * The footer action sits in page space, inside tldraw's own stacking context,
 * directly below the last page and counter-scaled by `1 / zoom` so it always
 * renders at native screen size regardless of device or zoom level.
 */
const FOOTER_Z_INDEX = 10;

/** Gap between the bottom edge of the last page and the "+ Add page" button, in screen pixels. */
const FOOTER_GAP_SCREEN_PX = 20;

const styles = stylex.create({
  footerAnchor: (top: number, left: number, zoom: number) => ({
    position: "absolute",
    top,
    left,
    transform: `translateX(-50%) scale(${1 / zoom})`,
    transformOrigin: "top center",
    zIndex: FOOTER_Z_INDEX,
    pointerEvents: "auto",
  }),
  addButton: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    gap: space.s1_5,
    height: 36,
    paddingInline: space.s4,
    borderRadius: radii.pill,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: {
      default: neutral.n200,
      [env.hoverable]: { default: neutral.n200, ":hover": accent.a400 },
      ":focus-visible": accent.a500,
    },
    backgroundColor: {
      default: surface.raised,
      [env.hoverable]: { default: surface.raised, ":hover": surface.canvas },
    },
    color: {
      default: neutral.n700,
      [env.hoverable]: { default: neutral.n700, ":hover": accent.a600 },
    },
    fontFamily: fonts.sans,
    fontSize: text.sm,
    lineHeight: leading.sm,
    fontWeight: weight.medium,
    whiteSpace: "nowrap",
    cursor: { default: "pointer", ":disabled": "default" },
    opacity: { default: 1, ":disabled": 0.6 },
    boxShadow: shadows.lift1,
    outline: "none",
    transitionProperty: "border-color, background-color, color, box-shadow",
    transitionDuration: { default: duration.fast, [env.reducedMotion]: "0s" },
    transitionTimingFunction: easing.stiff,
  },
});

const { PAGE_WIDTH, PAGE_HEIGHT } = WHITEBOARD_CONFIG;

interface PageShadowsProps {
  canAddPages: boolean;
  isAddingPage?: boolean;
  onAddPage?: () => void;
  navigator?: PageNavigator | null;
}

function AddPageFooter({
  isAddingPage,
  onAddPage,
  navigator,
}: {
  isAddingPage: boolean;
  onAddPage: () => void;
  navigator?: PageNavigator | null;
}) {
  const editor = useEditor();

  const lastFrame = useValue(
    "page-shadows:last-frame",
    () => {
      if (navigator) {
        const pages = navigator.pages.get();
        const last = pages[pages.length - 1];
        if (!last) return null;
        const shape = editor.getShape(last.id);
        return {
          x: shape?.x ?? 0,
          y: last.y,
          w: last.width,
          h: last.height,
        };
      }
      let last: { x: number; y: number; w: number; h: number } | null = null;
      for (const shape of editor.getCurrentPageShapes()) {
        if (!isPageFrameShape(shape)) continue;
        if (!last || shape.y > last.y) {
          last = {
            x: shape.x,
            y: shape.y,
            w: getPageFrameWidth(shape) ?? PAGE_WIDTH,
            h: getPageFrameHeight(shape) ?? PAGE_HEIGHT,
          };
        }
      }
      return last;
    },
    [editor, navigator],
  );

  const zoom = useValue(
    "page-shadows:zoom",
    () => Math.max(editor.getCamera().z, 0.01),
    [editor],
  );

  if (!lastFrame) return null;

  const top = lastFrame.y + lastFrame.h + FOOTER_GAP_SCREEN_PX / zoom;
  const left = lastFrame.x + lastFrame.w / 2;

  return (
    <div {...stylex.props(styles.footerAnchor(top, left, zoom))}>
      <button
        type="button"
        disabled={isAddingPage}
        onPointerDown={(e) => e.stopPropagation()}
        onTouchStart={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation();
          onAddPage();
        }}
        {...stylex.props(styles.addButton)}
      >
        <Plus size={16} aria-hidden="true" />
        <span>{isAddingPage ? "Adding page…" : "Add page"}</span>
      </button>
    </div>
  );
}

/**
 * Renders document-aligned overlays in page space, such as the explicit
 * "+ Add page" footer beneath the last page.
 */
export function PageShadows({
  canAddPages,
  isAddingPage = false,
  onAddPage,
  navigator,
}: PageShadowsProps) {
  if (!canAddPages || !onAddPage) return null;
  return (
    <AddPageFooter
      isAddingPage={isAddingPage}
      onAddPage={onAddPage}
      navigator={navigator}
    />
  );
}
