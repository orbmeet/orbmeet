import {
  useRef,
  useState,
  useEffect,
  useCallback,
} from "react";
import type React from "react";
import {
  DefaultColorStyle,
  GeoShapeGeoStyle,
  useEditor,
  useActions,
  useValue,
  useCanUndo,
  useCanRedo,
  track,
} from "tldraw";
import type { TLDefaultColorStyle, TLGeoShapeGeoStyle } from "tldraw";
import {
  BotMessageSquare,
  PencilOff,
  Redo2,
  Undo2,
} from "lucide-react";
import { layout as layoutStyles } from "@orbmeet/ui/styles/atoms";
import { accent, danger, ink, neutral, surface, violet } from "@orbmeet/ui/tokens/colors.stylex";
import { boardZIndex } from "@orbmeet/ui/tokens/layers.stylex";
import { env } from "@orbmeet/ui/tokens/media.stylex";
import { duration, easing } from "@orbmeet/ui/tokens/motion.stylex";
import { radii } from "@orbmeet/ui/tokens/radii.stylex";
import { space } from "@orbmeet/ui/tokens/space.stylex";
import * as stylex from "@stylexjs/stylex";
import { boardTrigger } from "../styles/board";
import { useScrollOverflow } from "../chrome/use-scroll-overflow";
import {
  TOOL_ICON_SIZE,
  TOOL_ICON_STROKE,
} from "./whiteboard-toolbar-icons";
import { useWhiteboardToolbarContext } from "./whiteboard-toolbar-context";
import { PropertiesPanelToggle } from "./whiteboard-toolbar-properties";
import { WhiteboardToolbarPopoverSide } from "./whiteboard-toolbar-popover";
import { useWhiteboardToast } from "../chrome/use-whiteboard-toast";
import {
  createCenteredCodeShape,
  createCenteredTableShape,
} from "./toolbar-shape-helpers";
import { ToolButton } from "./toolbar-tool-button";
import { ShapesMenu } from "./toolbar-shapes-menu";
import { InsertMenuDropdown } from "./toolbar-insert-menu";
import { CompactMoreMenu } from "./toolbar-compact-menu";

type ToolbarPanel = "insert" | "background" | "properties" | "shapes";

const STYLEABLE_TOOL_IDS = new Set(["draw", "highlight", "text", "arrow", "geo"]);
const DEFAULT_HIGHLIGHT_COLOR: TLDefaultColorStyle = "yellow";

export function shouldShowInlineWhiteboardAiButton(
  compact: boolean,
  aiEnabled: boolean,
  hasToggle: boolean,
) {
  return !compact && aiEnabled && hasToggle;
}

export type WhiteboardToolbarVariant = "regular" | "compact" | "minimal";

const styles = stylex.create({
  /** The strip itself. Its height is published by the document wrapper from
      the same constant the camera-inset calculation uses. */
  toolbar: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    zIndex: boardZIndex.chrome,
    height: "var(--whiteboard-toolbar-height, 52px)",
    overflowX: "auto",
    scrollbarWidth: "none",
    "::-webkit-scrollbar": { display: "none" },
    // The board's own ground, with no rule under it: the page's outline already
    // marks where the page starts, and a line between two areas of the same
    // colour made the strip a band standing across the room.
    backgroundColor: `var(--wb-document-bg, ${surface.board})`,
    pointerEvents: "auto",
  },
  /**
   * The scrollbar is hidden on purpose, so a strip that overflows has to say so
   * some other way: the edge hiding content fades out. Without this the missing
   * control is indistinguishable from a control that does not exist.
   */
  /** The palette's own edge fade: a short window hides its last tools below the fold. */
  paletteFade: (start: boolean, end: boolean) => ({
    maskImage:
      start || end
        ? `linear-gradient(to bottom, transparent 0, black ${start ? "32px" : "0px"}, black calc(100% - ${end ? "32px" : "0px"}), transparent 100%)`
        : null,
  }),
  toolbarFade: (start: boolean, end: boolean) => ({
    // `black` is an alpha stencil here, not a colour — the same convention the
    // page rail and the `atoms` fade use. Only the edges that are actually
    // hiding something fade, so a toolbar that fits stays crisp on both sides.
    maskImage:
      start || end
        ? `linear-gradient(to right, transparent 0, black ${start ? "32px" : "0px"}, black calc(100% - ${end ? "32px" : "0px"}), transparent 100%)`
        : null,
  }),
  content: {
    display: "flex",
    width: "max-content",
    height: "100%",
    alignItems: "center",
    marginInline: "auto",
  },
  contentCompact: { gap: space.s0_5, paddingInline: space.s2 },
  /**
   * The regular board's tools: a column floating at the board's left edge,
   * between the board's top and bottom bands, centred in what is left.
   * Vertical because a strip across the top cost the drawing surface a band
   * of its own on every board, and on an iPad it sat at the far end of the
   * screen from the hand not holding the pencil.
   */
  paletteLane: {
    position: "absolute",
    // Clear of the page controls in the top-left corner (`WHITEBOARD_CONTROLS_BAND_PX`, 52).
    // With Undo/Redo and Page background moved into that top capsule and rare
    // tools folded into Insert, the vertical rail is short enough to stay
    // centred beside the page without running down past its bottom edge.
    top: 56,
    bottom: space.s2,
    left: space.s2,
    zIndex: boardZIndex.chrome,
    display: "flex",
    flexDirection: "column",
    justifyContent: "center",
    pointerEvents: "none",
  },
  palette: {
    display: "flex",
    maxHeight: "100%",
    flexDirection: "column",
    alignItems: "center",
    gap: 2,
    overflowY: "auto",
    borderRadius: radii.card,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: neutral.n150,
    backgroundColor: surface.raised,
    padding: space.s1,
    boxShadow: `0 1px 2px color-mix(in oklab, ${ink.strong} 6%, transparent), 0 12px 32px -10px color-mix(in oklab, ${ink.strong} 18%, transparent)`,
    pointerEvents: "auto",
  },
  /** Pencil only: on, but a mode rather than a tool, so a tint and not the tool fill. */
  penModeOn: {
    color: accent.a700,
    backgroundColor: { default: accent.a50, [env.hoverable]: { default: accent.a50, ":hover": accent.a100 } },
  },
  paletteRule: { height: 1, width: 24, flexShrink: 0, marginBlock: space.s1, backgroundColor: neutral.n150 },
  aiPalette: { borderWidth: 1, borderStyle: "solid" },
  /** A run of related controls. */
  group: { display: "flex", alignItems: "center", flexShrink: 0 },
  /** The tight runs: tools, and actions. */
  coreGroup: { gap: space.s0_5 },

  /** Undo/redo: quieter than a tool — never filled, never scaled. */
  actionButton: {
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
    borderWidth: 0,
    borderRadius: radii.pill,
    padding: 0,
    cursor: "pointer",
    opacity: { default: 1, ":disabled": 0.3 },
    pointerEvents: { default: "auto", ":disabled": "none" },
    transitionProperty: "color, background-color",
    transitionDuration: { default: duration.fast, [env.reducedMotion]: "0s" },
    transitionTimingFunction: easing.stiff,
  },
  actionCompact: { height: 44, width: 44 },
  actionRegular: { height: space.s8, width: space.s8 },
  actionDanger: {
    color: danger.d500,
    backgroundColor: { default: "transparent", [env.hoverable]: { default: "transparent", ":hover": danger.d50 } },
  },
  actionIdle: {
    color: neutral.n500,
    backgroundColor: { default: "transparent", [env.hoverable]: { default: "transparent", ":hover": neutral.n100 } },
  },

  /** The inline AI launcher. `purple-*` was never in the theme; both gradient
      stops are violet now, as they always rendered as. */
  /** Open: pressed in, on the violet the AI surfaces own. */
  aiOpen: {
    backgroundColor: violet.v100,
    color: violet.v700,
    borderColor: violet.v300,
    boxShadow: `inset 0 2px 4px color-mix(in oklab, ${ink.strong} 5%, transparent)`,
  },
  aiIdle: {
    backgroundImage: {
      default: `linear-gradient(to top right, ${violet.v50}, ${violet.v100})`,
      [env.hoverable]: { default: `linear-gradient(to top right, ${violet.v50}, ${violet.v100})`, ":hover": `linear-gradient(to top right, ${violet.v100}, ${violet.v200})` },
    },
    color: violet.v600,
    borderColor: violet.v200,
  },
});

/**
 * Phones in a meeting get an annotate-only kit (select, pen, highlighter,
 * eraser, undo and redo, color); the full shape/text/table tools need a tablet
 * or desktop to be usable. Select stays: without it a stroke could not be
 * moved or deleted, only rubbed out.
 */
export function getWhiteboardToolbarVariant(
  compact: boolean,
  phonePortrait: boolean,
): WhiteboardToolbarVariant {
  if (compact && phonePortrait) return "minimal";
  return compact ? "compact" : "regular";
}

function getNextShapeColor(editor: ReturnType<typeof useEditor>) {
  return editor.getInstanceState().stylesForNextShape[
    DefaultColorStyle.id
  ] as TLDefaultColorStyle | undefined;
}

// ─── Unified compact toolbar ─────────────────────────────────────────────────

/** Stable top-edge toolbar. Narrow viewports can scroll it horizontally. */
export const WhiteboardToolbar = track(function WhiteboardToolbar() {
  const editor = useEditor();
  const currentToolId = useValue(
    "current tool",
    () => editor.getCurrentToolId(),
    [editor]
  );
  const {
    pages,
    canEditWhiteboard,
    canManagePages,
    isCompactChrome,
    isPhonePortrait,
    aiEnabled,
    onToggleAi,
    isAiPanelOpen,
    getVisibleViewportCenter,
  } = useWhiteboardToolbarContext();

  const variant = getWhiteboardToolbarVariant(
    !!isCompactChrome,
    !!isPhonePortrait,
  );
  const { ref: overflowRef, overflow: toolbarOverflow } =
    useScrollOverflow<HTMLDivElement>();
  const { ref: paletteRef, overflow: paletteOverflow } =
    useScrollOverflow<HTMLDivElement>("y");
  const compact = variant !== "regular";
  const minimal = variant === "minimal";
  const [highlightColor, setHighlightColor] =
    useState<TLDefaultColorStyle | null>(DEFAULT_HIGHLIGHT_COLOR);
  const [nonHighlightColor, setNonHighlightColor] =
    useState<TLDefaultColorStyle>("black");
  const [openPanel, setOpenPanel] = useState<ToolbarPanel | null>(null);

  // The text tool is the only way to author math, and `$…$` has no affordance
  // of its own — nothing on the canvas suggests the syntax exists. Say it once,
  // the first time the tool is picked. Repeating it on every switch back to
  // text would be noise for anyone who already knows.
  const showToast = useWhiteboardToast();
  const hasShownMathHint = useRef(false);
  useEffect(() => {
    if (currentToolId !== "text" || hasShownMathHint.current) return;
    hasShownMathHint.current = true;
    showToast({
      variant: "info",
      title: "Type math with $",
      description:
        "Wrap an expression in $…$ for inline math, or $$…$$ for its own line. It renders as soon as you close it.",
    });
  }, [currentToolId, showToast]);

  const nextShapeColor = useValue(
    "next shape color",
    () => getNextShapeColor(editor),
    [editor]
  );

  // A color that changes while the tool stays the same was chosen by the user
  // (under Select too, from the style panel), so it is the one to restore.
  // One that changes with the tool is just the previous tool's leftover.
  const lastColorToolRef = useRef(currentToolId);
  useEffect(() => {
    const toolChanged = lastColorToolRef.current !== currentToolId;
    lastColorToolRef.current = currentToolId;
    if (!nextShapeColor) return;

    if (currentToolId === "highlight") {
      setHighlightColor(nextShapeColor);
      return;
    }

    if (STYLEABLE_TOOL_IDS.has(currentToolId) || !toolChanged) {
      setNonHighlightColor(nextShapeColor);
    }
  }, [currentToolId, nextShapeColor]);

  const handleToolSelect = useCallback(
    (toolId: string) => {
      if (toolId === "eraser") {
        // The only eraser is the ink-only stroke eraser; the destructive
        // native eraser is intentionally not reachable.
        editor.setCurrentTool("stroke-eraser");
        setOpenPanel(null);
        return;
      }

      if (toolId === "table") {
        setOpenPanel(null);
        createCenteredTableShape(editor, getVisibleViewportCenter);
        return;
      }

      if (toolId === "code") {
        setOpenPanel(null);
        createCenteredCodeShape(editor, getVisibleViewportCenter);
        return;
      }

      const currentColor = getNextShapeColor(editor);

      if (currentToolId === "highlight" && toolId !== "highlight") {
        if (currentColor) {
          setHighlightColor(currentColor);
        }
      }

      if (currentToolId !== "highlight" && toolId === "highlight") {
        if (currentColor) {
          setNonHighlightColor(currentColor);
        }
      }

      if (toolId === "highlight") {
        const nextHighlightColor = highlightColor ?? DEFAULT_HIGHLIGHT_COLOR;
        setHighlightColor(nextHighlightColor);
        editor.setStyleForNextShapes(DefaultColorStyle, nextHighlightColor);
      } else if (STYLEABLE_TOOL_IDS.has(toolId)) {
        editor.setStyleForNextShapes(DefaultColorStyle, nonHighlightColor);
      }

      editor.setCurrentTool(toolId);
      setOpenPanel(null);
    },
    [currentToolId, editor, getVisibleViewportCenter, highlightColor, nonHighlightColor]
  );

  const handlePanelToggle = useCallback(
    (panel: ToolbarPanel) => {
      const willOpen = openPanel !== panel;
      setOpenPanel(willOpen ? panel : null);
      if (willOpen && isAiPanelOpen && onToggleAi) {
        onToggleAi();
      }
    },
    [openPanel, isAiPanelOpen, onToggleAi]
  );

  const closePanels = useCallback(() => {
    setOpenPanel(null);
  }, []);

  const currentGeoType = useValue(
    "current geo type",
    () =>
      (editor.getInstanceState().stylesForNextShape[GeoShapeGeoStyle.id] as
        | TLGeoShapeGeoStyle
        | undefined) ?? "rectangle",
    [editor]
  );

  const handleGeoToolSelect = useCallback(
    (geoType: TLGeoShapeGeoStyle) => {
      if (currentToolId === "highlight") {
        editor.setStyleForNextShapes(DefaultColorStyle, nonHighlightColor);
      }
      editor.setStyleForNextShapes(GeoShapeGeoStyle, geoType);
      editor.setCurrentTool("geo");
      setOpenPanel(null);
    },
    [currentToolId, editor, nonHighlightColor]
  );

  const actions = useActions();
  const canUndo = useCanUndo();
  const canRedo = useCanRedo();

  if (!compact) {
    return (
      <WhiteboardToolbarPopoverSide.Provider value="right">
        {/* The lane spans the board's left edge but takes no pointers, so
            the canvas beside the palette still takes the pen. */}
        <div {...stylex.props(styles.paletteLane)}>
          <div
            role="toolbar"
            aria-label="Whiteboard tools"
            aria-orientation="vertical"
            ref={paletteRef}
            {...stylex.props(
              styles.palette,
              layoutStyles.hideScrollbar,
              styles.paletteFade(paletteOverflow.start, paletteOverflow.end),
            )}
          >
            <ToolButton id="select" current={currentToolId} onSelect={handleToolSelect} label="Select" />
            <ToolButton id="draw" current={currentToolId} onSelect={handleToolSelect} label="Draw" />
            <ToolButton id="highlight" current={currentToolId} onSelect={handleToolSelect} label="Highlighter" />
            <ToolButton id="eraser" current={currentToolId} onSelect={handleToolSelect} label="Eraser" />
            <ToolButton id="text" current={currentToolId} onSelect={handleToolSelect} label="Text" />
            <ShapesMenu
              currentToolId={currentToolId}
              currentGeoType={currentGeoType}
              isOpen={openPanel === "shapes"}
              onToggle={() => handlePanelToggle("shapes")}
              onClose={closePanels}
              onGeoSelect={handleGeoToolSelect}
              onToolSelect={handleToolSelect}
            />
            <PropertiesPanelToggle
              isOpen={openPanel === "properties"}
              onToggle={() => handlePanelToggle("properties")}
              onClose={closePanels}
            />
            <PaletteRule />
            <InsertMenuDropdown
              isOpen={openPanel === "insert"}
              onToggle={() => handlePanelToggle("insert")}
              onClose={closePanels}
              currentToolId={currentToolId}
              onToolSelect={handleToolSelect}
            />
            {shouldShowInlineWhiteboardAiButton(false, !!aiEnabled, !!onToggleAi) && onToggleAi && (
              <>
                <PaletteRule />
                <button
                  type="button"
                  aria-label="Ask Orb"
                  aria-pressed={isAiPanelOpen}
                  title="Ask Orb"
                  onClick={() => {
                    closePanels();
                    onToggleAi();
                  }}
                  {...stylex.props(
                    boardTrigger.base,
                    boardTrigger.regular,
                    styles.aiPalette,
                    isAiPanelOpen ? styles.aiOpen : styles.aiIdle,
                  )}
                >
                  <BotMessageSquare size={TOOL_ICON_SIZE} strokeWidth={TOOL_ICON_STROKE} />
                </button>
              </>
            )}
            <PenModeToggle />
          </div>
        </div>
      </WhiteboardToolbarPopoverSide.Provider>
    );
  }

  // Phones: a strip along the top, thumb-sized, with everything past the pen
  // and eraser folded into More — except undo and redo, which a finger reaches
  // for after nearly every stroke. The strip scrolls, with a fade at the edge
  // it continues past, when a narrow phone cannot hold it all.
  return (
    <div
      ref={overflowRef}
      {...stylex.props(
        styles.toolbar,
        styles.toolbarFade(toolbarOverflow.start, toolbarOverflow.end),
      )}
      role="toolbar"
      aria-label="Whiteboard tools"
    >
      <div {...stylex.props(styles.content, styles.contentCompact)}>
        {canEditWhiteboard && (
          <div {...stylex.props(styles.group)}>
            <ToolbarActionButton onClick={() => { void actions["undo"]?.onSelect("toolbar"); }} disabled={!canUndo} label="Undo" compact>
              <Undo2 size={TOOL_ICON_SIZE} strokeWidth={TOOL_ICON_STROKE} />
            </ToolbarActionButton>
            <ToolbarActionButton onClick={() => { void actions["redo"]?.onSelect("toolbar"); }} disabled={!canRedo} label="Redo" compact>
              <Redo2 size={TOOL_ICON_SIZE} strokeWidth={TOOL_ICON_STROKE} />
            </ToolbarActionButton>
          </div>
        )}

        <div {...stylex.props(styles.group, styles.coreGroup)}>
          <ToolButton id="select" current={currentToolId} onSelect={handleToolSelect} label="Select" compact />
          <ToolButton id="draw" current={currentToolId} onSelect={handleToolSelect} label="Draw" compact />
          <ToolButton id="highlight" current={currentToolId} onSelect={handleToolSelect} label="Highlighter" compact />
          <ToolButton id="eraser" current={currentToolId} onSelect={handleToolSelect} label="Eraser" compact />
          {!minimal && <ToolButton id="text" current={currentToolId} onSelect={handleToolSelect} label="Text" compact />}
        </div>

        <div {...stylex.props(styles.group, styles.coreGroup)}>
          {!minimal && (
            <CompactMoreMenu
              canEditWhiteboard={canEditWhiteboard}
              canManagePages={!!canManagePages}
              currentGeoType={currentGeoType}
              currentToolId={currentToolId}
              isOpen={openPanel === "insert"}
              onClose={closePanels}
              onGeoSelect={handleGeoToolSelect}
              onToggle={() => handlePanelToggle("insert")}
              onToolSelect={handleToolSelect}
              pages={pages}
            />
          )}
          <PropertiesPanelToggle
            isOpen={openPanel === "properties"}
            onToggle={() => handlePanelToggle("properties")}
            onClose={closePanels}
          />
        </div>
      </div>
    </div>
  );
});

function ToolbarActionButton({
  onClick,
  disabled,
  label,
  children,
  variant = "default",
  compact,
}: {
  onClick: () => void;
  disabled?: boolean;
  label: string;
  children: React.ReactNode;
  variant?: "default" | "danger";
  compact?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      {...stylex.props(
        styles.actionButton,
        compact ? styles.actionCompact : styles.actionRegular,
        variant === "danger" ? styles.actionDanger : styles.actionIdle,
      )}
      // A title alone is a hover hint, not a name every screen reader reads.
      aria-label={label}
      title={label}
    >
      {children}
    </button>
  );
}

/**
 * Pencil only, shown where the tools are: tldraw turns it on by itself the
 * moment it sees a stylus, and from then on a finger scrolls instead of
 * drawing. On a regular board that state lives at the foot of the palette,
 * pressed, rather than as a warning pill over the top of the page; pressing
 * it lets fingers draw again.
 */
function PenModeToggle() {
  const editor = useEditor();
  const isPenMode = useValue("isPenMode", () => editor.getInstanceState().isPenMode, [editor]);
  if (!isPenMode) return null;
  return (
    <>
      <PaletteRule />
      <button
        type="button"
        onClick={() => editor.updateInstanceState({ isPenMode: false })}
        aria-pressed
        aria-label="Pencil only: fingers scroll. Let fingers draw"
        title="Pencil only — fingers scroll. Tap to let fingers draw"
        {...stylex.props(boardTrigger.base, boardTrigger.regular, styles.penModeOn)}
      >
        <PencilOff size={TOOL_ICON_SIZE} strokeWidth={TOOL_ICON_STROKE} />
      </button>
    </>
  );
}

function PaletteRule() {
  return <div aria-hidden="true" {...stylex.props(styles.paletteRule)} />;
}
