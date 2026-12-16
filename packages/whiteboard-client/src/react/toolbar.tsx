import { useEffect, useState } from "react";
import { Popover } from "@base-ui/react/popover";
import {
  PAGE_BACKGROUNDS,
  type PageBackground,
} from "@orbmeet/whiteboard-core/page-background";
import type { DashStyle, ShapeKind } from "@orbmeet/whiteboard-core/document";
import * as stylex from "@stylexjs/stylex";
import {
  ArrowRight,
  Circle,
  ClipboardPaste,
  Crop,
  Diamond,
  Eraser,
  Grid,
  Highlighter,
  ImagePlus,
  Minus,
  MousePointer2,
  Pen,
  Plus,
  Redo2,
  Shapes,
  Square,
  StickyNote,
  Table,
  Triangle,
  Type,
  Undo2,
} from "lucide-react";
import { WHITEBOARD_CONTROLS_BAND_PX } from "../camera/viewport-insets.ts";
import {
  BOARD_COLORS,
  FILL_COLORS,
  HIGHLIGHTER_COLORS,
  type BoardController,
  type BoardTool,
} from "../engine/controller.ts";
import type { WhiteboardChromeConfig } from "./chrome.ts";
import { useBoardDocument, useBoardUi } from "./use-board-store.ts";

const styles = stylex.create({
  /**
   * Palm-safe horizontal top-left studio ribbon on desktop & iPad.
   * Stays completely clear of the bottom wrist rest zone and never clips
   * Undo/Redo off the bottom edge of short laptop viewports.
   */
  ribbonWrap: (left: number, top: number) => ({
    position: "absolute",
    left,
    top,
    right: "calc(12px + var(--wb-top-right-inset, 0px))",
    display: "flex",
    alignItems: "flex-start",
    pointerEvents: "none",
    zIndex: 20,
  }),
  ribbon: {
    pointerEvents: "auto",
    display: "inline-flex",
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 2,
    maxWidth: "100%",
    paddingBlock: 4,
    paddingInline: 6,
    borderRadius: 12,
    backgroundColor: "rgba(255, 255, 255, 0.96)",
    backdropFilter: "blur(16px)",
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "rgba(17, 18, 24, 0.09)",
    boxShadow: "0 4px 16px rgba(17, 18, 24, 0.08)",
  },
  /** Inline mode inside the unified 48px top studio bar: flush, zero box shadow or floating overlap. */
  inlineRibbon: {
    pointerEvents: "auto",
    display: "inline-flex",
    flexDirection: "row",
    flexWrap: "nowrap",
    alignItems: "center",
    gap: 2,
    overflowX: "auto",
    scrollbarWidth: "none",
    paddingBlock: 2,
    paddingInline: 2,
  },
  strip: {
    position: "absolute",
    bottom: 8,
    left: "50%",
    transform: "translateX(-50%)",
    display: "flex",
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    maxWidth: "calc(100% - 16px)",
    overflowX: "auto",
    scrollbarWidth: "none",
    paddingBlock: 5,
    paddingInline: 6,
    borderRadius: 14,
    backgroundColor: "rgba(255, 255, 255, 0.96)",
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "rgba(20, 20, 24, 0.1)",
    boxShadow: "0 4px 16px rgba(20, 20, 24, 0.1)",
    zIndex: 20,
  },
  btn: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    width: 34,
    height: 34,
    borderRadius: 8,
    borderWidth: 0,
    backgroundColor: { default: "transparent", ":hover": "#f1f2f6" },
    color: "#3f3f48",
    cursor: "pointer",
    flexShrink: 0,
  },
  btnActive: {
    backgroundColor: { default: "#f0ecff", ":hover": "#f0ecff" },
    color: "#5838ee",
  },
  btnDisabled: {
    opacity: 0.36,
    cursor: "default",
  },
  dividerV: {
    width: 1,
    height: 20,
    backgroundColor: "rgba(20, 20, 24, 0.1)",
    marginInline: 3,
  },
  swatch: {
    width: 18,
    height: 18,
    borderRadius: 999,
    borderWidth: 2,
    borderStyle: "solid",
    borderColor: "rgba(15, 23, 42, 0.2)",
  },
  popover: {
    paddingBlock: 10,
    paddingInline: 10,
    borderRadius: 12,
    backgroundColor: "#ffffff",
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "rgba(15, 23, 42, 0.12)",
    boxShadow: "0 10px 30px rgba(15, 23, 42, 0.16)",
    zIndex: 1200,
    display: "flex",
    flexDirection: "column",
    gap: 8,
    minWidth: 180,
  },
  swatchGrid: {
    display: "grid",
    gridTemplateColumns: "repeat(4, 1fr)",
    gap: 6,
  },
  swatchBtn: {
    width: 26,
    height: 26,
    borderRadius: 999,
    borderWidth: 2,
    borderStyle: "solid",
    borderColor: "rgba(15, 23, 42, 0.15)",
    cursor: "pointer",
  },
  swatchSelected: {
    borderColor: "#6b46ff",
    boxShadow: "0 0 0 2px rgba(107, 70, 255, 0.25)",
  },
  swatchFill: (backgroundColor: string) => ({
    backgroundColor,
  }),
  sizeRow: {
    display: "flex",
    gap: 6,
  },
  sizeBtn: {
    flex: "1",
    paddingBlock: 5,
    paddingInline: 6,
    borderRadius: 6,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "#e2e8f0",
    backgroundColor: { default: "#f8fafc", ":hover": "#eef2f7" },
    color: "#0f172a",
    fontSize: 12,
    fontWeight: 500,
    cursor: "pointer",
  },
  menuItem: {
    display: "flex",
    alignItems: "center",
    gap: 8,
    paddingBlock: 7,
    paddingInline: 9,
    borderRadius: 7,
    borderWidth: 0,
    backgroundColor: { default: "transparent", ":hover": "#f1f5f9" },
    color: "#0f172a",
    fontSize: 13,
    textAlign: "left",
    cursor: "pointer",
  },
  bgGrid: {
    display: "grid",
    gridTemplateColumns: "repeat(2, 1fr)",
    gap: 6,
  },
});

const STROKE_SIZES = [
  { label: "S", value: 2 },
  { label: "M", value: 3.5 },
  { label: "L", value: 6 },
  { label: "XL", value: 10 },
] as const;

const SHAPE_OPTIONS: readonly { kind: ShapeKind; label: string; icon: typeof Square }[] = [
  { kind: "rect", label: "Rectangle", icon: Square },
  { kind: "ellipse", label: "Ellipse", icon: Circle },
  { kind: "diamond", label: "Diamond", icon: Diamond },
  { kind: "triangle", label: "Triangle", icon: Triangle },
  { kind: "arrow", label: "Arrow", icon: ArrowRight },
  { kind: "line", label: "Line", icon: Minus },
  { kind: "sticky", label: "Sticky note", icon: StickyNote },
];

const BG_LABELS: Record<PageBackground, string> = {
  white: "Plain",
  "white-dots": "Dots",
  "white-lines": "Lines",
  "white-grid": "Grid",
  dark: "Dark",
  "dark-dots": "Dark Dots",
  "dark-lines": "Dark Lines",
  "dark-grid": "Dark Grid",
};

const COLOR_NAMES: Record<string, string> = {
  "#111827": "Black",
  "#dc2626": "Red",
  "#2563eb": "Blue",
  "#16a34a": "Green",
  "#ea580c": "Orange",
  "#7c3aed": "Violet",
  "#db2777": "Pink",
  "#ffffff": "White",
  "#facc15": "Yellow",
  "#4ade80": "Light green",
  "#60a5fa": "Sky blue",
  "#f472b6": "Rose",
  "#fb923c": "Amber",
  transparent: "No fill",
  "#fef08a": "Soft yellow",
  "#dbeafe": "Soft blue",
  "#dcfce7": "Soft green",
  "#fce7f3": "Soft pink",
  "#ffedd5": "Soft orange",
  "#f1f5f9": "Light gray",
};

function colorLabel(prefix: string, hex: string): string {
  return `${prefix} ${COLOR_NAMES[hex] ?? hex}`;
}

interface WhiteboardToolbarProps {
  controller: BoardController;
  chrome: WhiteboardChromeConfig;
  railOffsetPx?: number;
  /** Renders inline inside the unified 48px top studio bar rather than floating over the canvas. */
  embedded?: boolean;
  onPaste: () => void;
  onTriggerImageUpload?: () => void;
  onTriggerPdfImport?: () => void;
}

/** Dedicated laser-beam glyph (keeps sparkles/Orb strictly reserved for Orb AI). */
function LaserBeamIcon() {
  return (
    <svg
      width={17}
      height={17}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.85}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="17" cy="7" r="2.8" fill="currentColor" />
      <path d="M4 20l9.5-9.5" />
      <path d="M17 2v1.5M22 7h-1.5M20.5 3.5l-1 1" strokeWidth={1.6} />
    </svg>
  );
}

type ToolbarPopover = "shapes" | "style" | "insert" | "bg" | null;

export function WhiteboardToolbar({
  controller,
  chrome,
  railOffsetPx = 0,
  embedded = false,
  onPaste,
  onTriggerImageUpload,
  onTriggerPdfImport,
}: WhiteboardToolbarProps) {
  const [openMenu, setOpenMenu] = useState<ToolbarPopover>(null);

  // Immediately close any open toolbar popover the moment the user touches the canvas.
  useEffect(() => {
    return controller.subscribeCanvasInteraction(() => {
      setOpenMenu(null);
    });
  }, [controller]);

  // Viewers pan by dragging the page and have no selectable board objects.
  const ui = useBoardUi(controller);
  const doc = useBoardDocument(controller.store);
  if (!ui.capabilities.canEditWhiteboard) return null;

  const canEdit =
    ui.capabilities.canEditWhiteboard
    && ui.syncStatus !== "fatal"
    && (ui.syncStatus === "online" || controller.store.hydrated);
  const isRegular = chrome.variant === "regular";
  const popoverSide = isRegular ? "bottom" : "top";
  const activePage = doc.pages.find((p) => p.id === ui.activePageId);

  const selectTool = (tool: BoardTool) => {
    setOpenMenu(null);
    controller.setTool(tool);
  };

  const activeColor = ui.tool === "highlighter" ? ui.highlighterColor : ui.strokeColor;
  const palette = ui.tool === "highlighter" ? HIGHLIGHTER_COLORS : BOARD_COLORS;
  const pluginInsertActions = controller.getPlugins().flatMap((p) => p.insertActions ?? []);
  const ActiveShapeIcon = ui.tool === "shape"
    ? (SHAPE_OPTIONS.find((opt) => opt.kind === ui.shapeKind)?.icon ?? Shapes)
    : Shapes;

  const toolbarContent = (
    <div
      data-wb-hud="true"
      {...stylex.props(embedded ? styles.inlineRibbon : isRegular ? styles.ribbon : styles.strip)}
      role="toolbar"
      aria-label="Whiteboard tools"
    >
      <button
        type="button"
        title="Select (V)"
        aria-label="Select"
        aria-pressed={ui.tool === "select"}
        {...stylex.props(styles.btn, ui.tool === "select" && styles.btnActive)}
        onClick={() => selectTool("select")}
      >
        <MousePointer2 size={17} />
      </button>

      {canEdit && (
        <>
          <button
            type="button"
            title="Pen (P)"
            aria-label="Pen"
            aria-pressed={ui.tool === "pen"}
            {...stylex.props(styles.btn, ui.tool === "pen" && styles.btnActive)}
            onClick={() => selectTool("pen")}
          >
            <Pen size={17} />
          </button>

          <button
            type="button"
            title="Highlighter"
            aria-label="Highlighter"
            aria-pressed={ui.tool === "highlighter"}
            {...stylex.props(styles.btn, ui.tool === "highlighter" && styles.btnActive)}
            onClick={() => selectTool("highlighter")}
          >
            <Highlighter size={17} />
          </button>

          <button
            type="button"
            title="Stroke eraser (E)"
            aria-label="Stroke eraser"
            aria-pressed={ui.tool === "eraser"}
            {...stylex.props(styles.btn, ui.tool === "eraser" && styles.btnActive)}
            onClick={() => selectTool("eraser")}
          >
            <Eraser size={17} />
          </button>

          <button
            type="button"
            title="Laser pointer (L)"
            aria-label="Laser pointer"
            aria-pressed={ui.tool === "laser"}
            {...stylex.props(styles.btn, ui.tool === "laser" && styles.btnActive)}
            onClick={() => selectTool("laser")}
          >
            <LaserBeamIcon />
          </button>

          <Popover.Root
            open={openMenu === "shapes"}
            onOpenChange={(open) => setOpenMenu(open ? "shapes" : null)}
          >
            <Popover.Trigger
              aria-label="Shapes"
              title="Shapes"
              aria-pressed={ui.tool === "shape"}
              {...stylex.props(styles.btn, ui.tool === "shape" && styles.btnActive)}
            >
              <ActiveShapeIcon size={17} />
            </Popover.Trigger>
            <Popover.Portal>
              <Popover.Positioner side={popoverSide} sideOffset={8}>
                <Popover.Popup aria-label="Shapes" {...stylex.props(styles.popover)}>
                  {SHAPE_OPTIONS.map(({ kind, label, icon: Icon }) => {
                    const isActiveShape = ui.tool === "shape" && ui.shapeKind === kind;
                    return (
                      <button
                        key={kind}
                        type="button"
                        aria-pressed={isActiveShape}
                        {...stylex.props(styles.menuItem, isActiveShape && styles.btnActive)}
                        onClick={() => {
                          setOpenMenu(null);
                          controller.setTool("shape", { shapeKind: kind });
                        }}
                      >
                        <Icon size={15} />
                        <span>{label}</span>
                      </button>
                    );
                  })}
                </Popover.Popup>
              </Popover.Positioner>
            </Popover.Portal>
          </Popover.Root>

          <button
            type="button"
            title="Text & Math ($x^2$)"
            aria-label="Text and Math"
            aria-pressed={ui.tool === "text"}
            {...stylex.props(styles.btn, ui.tool === "text" && styles.btnActive)}
            onClick={() => selectTool("text")}
          >
            <Type size={17} />
          </button>

          <button
            type="button"
            title="Truth Table / Grid"
            aria-label="Table"
            aria-pressed={ui.tool === "table"}
            {...stylex.props(styles.btn, ui.tool === "table" && styles.btnActive)}
            onClick={() => selectTool("table")}
          >
            <Table size={17} />
          </button>

          <button
            type="button"
            title="Snip area to image"
            aria-label="Snip screenshot"
            aria-pressed={ui.tool === "snip"}
            {...stylex.props(styles.btn, ui.tool === "snip" && styles.btnActive)}
            onClick={() => selectTool("snip")}
          >
            <Crop size={17} />
          </button>

          <div {...stylex.props(styles.dividerV)} />

          {/* Color & stroke size popover */}
          <Popover.Root
            open={openMenu === "style"}
            onOpenChange={(open) => setOpenMenu(open ? "style" : null)}
          >
            <Popover.Trigger aria-label="Color and size" title="Color and size" {...stylex.props(styles.btn)}>
              <span {...stylex.props(styles.swatch, styles.swatchFill(activeColor))} />
            </Popover.Trigger>
            <Popover.Portal>
              <Popover.Positioner side={popoverSide} sideOffset={8}>
                <Popover.Popup aria-label="Color and size" {...stylex.props(styles.popover)}>
                  <div {...stylex.props(styles.swatchGrid)}>
                    {palette.map((hex) => (
                      <button
                        key={hex}
                        type="button"
                        aria-label={colorLabel("Color", hex)}
                        aria-pressed={activeColor === hex}
                        {...stylex.props(
                          styles.swatchBtn,
                          styles.swatchFill(hex),
                          activeColor === hex && styles.swatchSelected,
                        )}
                        onClick={() => {
                          if (ui.tool === "highlighter") controller.patchUi({ highlighterColor: hex });
                          else controller.patchUi({ strokeColor: hex });
                        }}
                      />
                    ))}
                  </div>
                    <div {...stylex.props(styles.sizeRow)}>
                      {STROKE_SIZES.map((s) => (
                        <button
                          key={s.label}
                          type="button"
                          aria-pressed={ui.strokeSize === s.value}
                          {...stylex.props(styles.sizeBtn, ui.strokeSize === s.value && styles.btnActive)}
                          onClick={() => controller.patchUi({ strokeSize: s.value })}
                        >
                          {s.label}
                        </button>
                      ))}
                    </div>
                    {ui.tool === "shape" && (
                      <>
                        <div {...stylex.props(styles.swatchGrid)}>
                          {FILL_COLORS.map((hex) => (
                            <button
                              key={hex}
                              type="button"
                              aria-label={colorLabel("Fill", hex)}
                              aria-pressed={ui.fillColor === hex}
                              {...stylex.props(
                                styles.swatchBtn,
                                styles.swatchFill(hex === "transparent" ? "#f8fafc" : hex),
                                ui.fillColor === hex && styles.swatchSelected,
                              )}
                              onClick={() => controller.patchUi({ fillColor: hex })}
                            />
                          ))}
                        </div>
                        <div {...stylex.props(styles.sizeRow)}>
                          {(["solid", "dashed", "dotted"] as DashStyle[]).map((dash) => (
                            <button
                              key={dash}
                              type="button"
                              aria-pressed={ui.dash === dash}
                              {...stylex.props(styles.sizeBtn, ui.dash === dash && styles.btnActive)}
                              onClick={() => controller.patchUi({ dash })}
                            >
                              {dash[0].toUpperCase() + dash.slice(1)}
                            </button>
                          ))}
                        </div>
                      </>
                    )}
                    <button
                      type="button"
                      aria-pressed={ui.penOnlyTouch}
                      {...stylex.props(styles.sizeBtn, ui.penOnlyTouch && styles.btnActive)}
                      onClick={() => controller.patchUi({ penOnlyTouch: !ui.penOnlyTouch })}
                    >
                      {ui.penOnlyTouch ? "Stylus only: On (1-finger pans)" : "Stylus only: Off"}
                    </button>
                </Popover.Popup>
              </Popover.Positioner>
            </Popover.Portal>
          </Popover.Root>

          <button
            type="button"
            title="Paste (⌘/Ctrl+V)"
            aria-label="Paste"
            {...stylex.props(styles.btn)}
            onClick={() => {
              setOpenMenu(null);
              onPaste();
            }}
          >
            <ClipboardPaste size={17} />
          </button>

          {/* Insert menu (Image, PDF, Plugin actions like Mathatic!) */}
          <Popover.Root
            open={openMenu === "insert"}
            onOpenChange={(open) => setOpenMenu(open ? "insert" : null)}
          >
            <Popover.Trigger aria-label="Insert" title="Insert" {...stylex.props(styles.btn)}>
              <Plus size={17} />
            </Popover.Trigger>
            <Popover.Portal>
              <Popover.Positioner side={popoverSide} sideOffset={8}>
                <Popover.Popup aria-label="Insert" {...stylex.props(styles.popover)}>
                  {onTriggerImageUpload && (
                    <button
                      type="button"
                      {...stylex.props(styles.menuItem)}
                      onClick={() => {
                        setOpenMenu(null);
                        onTriggerImageUpload();
                      }}
                    >
                      <ImagePlus size={15} />
                      <span>Upload image</span>
                    </button>
                  )}
                  {onTriggerPdfImport && (
                    <button
                      type="button"
                      {...stylex.props(styles.menuItem)}
                      onClick={() => {
                        setOpenMenu(null);
                        onTriggerPdfImport();
                      }}
                    >
                      <Plus size={15} />
                      <span>Import PDF pages</span>
                    </button>
                  )}
                  {pluginInsertActions.map((action) => (
                    <button
                      key={action.id}
                      type="button"
                      {...stylex.props(styles.menuItem)}
                      onClick={() => {
                        setOpenMenu(null);
                        action.onSelect(controller);
                      }}
                    >
                      {action.icon}
                      <span>{action.label}</span>
                    </button>
                  ))}
                </Popover.Popup>
              </Popover.Positioner>
            </Popover.Portal>
          </Popover.Root>

          {/* Page background popover */}
          {activePage && (
            <Popover.Root
              open={openMenu === "bg"}
              onOpenChange={(open) => setOpenMenu(open ? "bg" : null)}
            >
              <Popover.Trigger aria-label="Page background" title="Page background" {...stylex.props(styles.btn)}>
                <Grid size={17} />
              </Popover.Trigger>
              <Popover.Portal>
                <Popover.Positioner side={popoverSide} sideOffset={8}>
                  <Popover.Popup aria-label="Page background" {...stylex.props(styles.popover)}>
                    <div {...stylex.props(styles.bgGrid)}>
                      {PAGE_BACKGROUNDS.map((bg) => (
                        <button
                          key={bg}
                          type="button"
                          aria-pressed={activePage.background === bg}
                          {...stylex.props(styles.sizeBtn, activePage.background === bg && styles.btnActive)}
                          onClick={() => {
                            setOpenMenu(null);
                            controller.setPageBackground(activePage.id, bg);
                          }}
                        >
                          {BG_LABELS[bg]}
                        </button>
                      ))}
                    </div>
                  </Popover.Popup>
                </Popover.Positioner>
              </Popover.Portal>
            </Popover.Root>
          )}

          <div {...stylex.props(styles.dividerV)} />

          <button
            type="button"
            title="Undo (⌘Z)"
            aria-label="Undo"
            disabled={!controller.store.canUndo}
            {...stylex.props(styles.btn, !controller.store.canUndo && styles.btnDisabled)}
            onClick={() => controller.store.undo()}
          >
            <Undo2 size={16} />
          </button>

          <button
            type="button"
            title="Redo (⇧⌘Z)"
            aria-label="Redo"
            disabled={!controller.store.canRedo}
            {...stylex.props(styles.btn, !controller.store.canRedo && styles.btnDisabled)}
            onClick={() => controller.store.redo()}
          >
            <Redo2 size={16} />
          </button>
        </>
      )}
    </div>
  );

  if (isRegular && !embedded) {
    return (
      <div {...stylex.props(styles.ribbonWrap(12 + railOffsetPx, WHITEBOARD_CONTROLS_BAND_PX))}>
        {toolbarContent}
      </div>
    );
  }

  return toolbarContent;
}
