import { useCallback, useEffect, useRef, useState } from "react";
import { useEditor } from "tldraw";
import { WHITEBOARD_CONFIG } from "@orbmeet/whiteboard-core/config";
import type { PageNavigator } from "./page-navigator";
import {
  getPageFrameHeight,
  getPageFrameWidth,
  isPageFrameShape,
} from "@orbmeet/whiteboard-core/page-frame-model";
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

interface FrameRect {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

interface PageShadowsProps {
  canAddPages: boolean;
  isAddingPage?: boolean;
  onAddPage?: () => void;
  navigator?: PageNavigator | null;
}

function areFramesEqual(a: FrameRect[], b: FrameRect[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;

  for (let i = 0; i < a.length; i += 1) {
    const left = a[i];
    const right = b[i];
    if (
      left.id !== right.id ||
      left.x !== right.x ||
      left.y !== right.y ||
      left.w !== right.w ||
      left.h !== right.h
    ) {
      return false;
    }
  }

  return true;
}

/**
 * Tracks page frames in page-space coordinates for document-aligned overlays
 * such as the explicit "+ Add page" footer beneath the last page.
 */
export function PageShadows({
  canAddPages,
  isAddingPage = false,
  onAddPage,
}: PageShadowsProps) {
  const editor = useEditor();
  const [frames, setFrames] = useState<FrameRect[]>([]);
  const [zoom, setZoom] = useState(1);
  const rafRef = useRef(0);
  const cameraRafRef = useRef(0);

  const updateFrames = useCallback(() => {
    const shapes = editor.getCurrentPageShapes();
    const pageFrames: FrameRect[] = [];

    for (const shape of shapes) {
      if (!isPageFrameShape(shape)) continue;

      pageFrames.push({
        id: shape.id,
        x: shape.x,
        y: shape.y,
        w: getPageFrameWidth(shape) ?? PAGE_WIDTH,
        h: getPageFrameHeight(shape) ?? PAGE_HEIGHT,
      });
    }

    pageFrames.sort((a, b) => a.y - b.y);
    setFrames((prev) => (areFramesEqual(prev, pageFrames) ? prev : pageFrames));
  }, [editor]);

  useEffect(() => {
    updateFrames();

    const updateCamera = () => {
      const nextZoom = Math.max(editor.getCamera().z, 0.01);
      setZoom((prev) => (Math.abs(prev - nextZoom) < 1e-4 ? prev : nextZoom));
    };
    updateCamera();

    const scheduleCameraUpdate = () => {
      cancelAnimationFrame(cameraRafRef.current);
      cameraRafRef.current = requestAnimationFrame(updateCamera);
    };

    const unsubStore = editor.store.listen(
      () => {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = requestAnimationFrame(updateFrames);
      },
      { scope: "document" },
    );

    const unsubCamera = editor.store.listen(scheduleCameraUpdate, {
      scope: "session",
    });

    return () => {
      unsubStore();
      unsubCamera();
      cancelAnimationFrame(rafRef.current);
      cancelAnimationFrame(cameraRafRef.current);
    };
  }, [editor, updateFrames]);

  const lastFrame = frames.length > 0 ? frames[frames.length - 1] : null;
  if (!canAddPages || !onAddPage || !lastFrame) return null;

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
