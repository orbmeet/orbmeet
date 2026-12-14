import { useEffect, useState } from "react";
import { Popover } from "@base-ui/react/popover";
import type { BoardElement, DashStyle, TextAlign } from "@orbmeet/whiteboard-core/document";
import * as stylex from "@stylexjs/stylex";
import {
  AlignCenter,
  AlignLeft,
  AlignRight,
  ArrowDownToLine,
  ArrowUpToLine,
  Copy,
  CopyPlus,
  Palette,
  Scissors,
  Sparkles,
  Trash2,
  Type,
} from "lucide-react";
import { BOARD_COLORS, FILL_COLORS, type BoardController } from "../engine/controller.ts";

const styles = stylex.create({
  bar: (left: number, top: number, flippedBelow: boolean) => ({
    position: "absolute",
    transform: flippedBelow ? "translate(-50%, 0)" : "translate(-50%, -100%)",
    display: "inline-flex",
    alignItems: "center",
    gap: 4,
    paddingBlock: 4,
    paddingInline: 6,
    borderRadius: 10,
    backgroundColor: "rgba(255, 255, 255, 0.98)",
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "rgba(15, 23, 42, 0.12)",
    boxShadow: "0 6px 20px rgba(15, 23, 42, 0.14)",
    zIndex: 30,
    width: "max-content",
    maxWidth: "calc(100% - 16px)",
    overflowX: "auto",
    left: `clamp(min(50%, 220px), ${left}px, max(50%, 100% - 220px))`,
    top,
  }),
  btn: {
    display: "inline-flex",
    flexShrink: 0,
    alignItems: "center",
    gap: 5,
    height: 34,
    paddingInline: 8,
    borderRadius: 7,
    borderWidth: 0,
    backgroundColor: { default: "transparent", ":hover": "#f1f5f9" },
    color: "#0f172a",
    fontSize: 12,
    fontWeight: 500,
    cursor: "pointer",
  },
  dangerBtn: {
    color: "#dc2626",
    backgroundColor: { default: "transparent", ":hover": "#fef2f2" },
  },
  divider: {
    width: 1,
    height: 18,
    backgroundColor: "rgba(15, 23, 42, 0.1)",
    marginInline: 2,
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
    minWidth: 196,
  },
  sectionLabel: {
    fontSize: 11,
    fontWeight: 600,
    color: "#64748b",
  },
  swatchGrid: {
    display: "grid",
    gridTemplateColumns: "repeat(4, 1fr)",
    gap: 6,
  },
  swatch: (backgroundColor: string) => ({
    width: 24,
    height: 24,
    borderRadius: 999,
    borderWidth: 1.5,
    borderStyle: "solid",
    borderColor: "rgba(15, 23, 42, 0.18)",
    backgroundColor,
    cursor: "pointer",
  }),
  swatchActive: {
    borderWidth: 2,
    borderColor: "#6b46ff",
    boxShadow: "0 0 0 2px rgba(107, 70, 255, 0.25)",
  },
  row: {
    display: "flex",
    gap: 4,
  },
  chip: {
    flex: "1",
    height: 26,
    paddingInline: 6,
    borderRadius: 6,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "#e2e8f0",
    backgroundColor: { default: "#f8fafc", ":hover": "#eef2f7" },
    color: "#0f172a",
    fontSize: 11,
    fontWeight: 500,
    cursor: "pointer",
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
  },
  chipActive: {
    backgroundColor: { default: "#f0ecff", ":hover": "#f0ecff" },
    borderColor: "#c4b5fd",
    color: "#5838ee",
  },
});

const DASH_OPTIONS: readonly { value: DashStyle; label: string }[] = [
  { value: "solid", label: "Solid" },
  { value: "dashed", label: "Dashed" },
  { value: "dotted", label: "Dotted" },
];

const STROKE_WIDTH_OPTIONS = [
  { label: "S", value: 2 },
  { label: "M", value: 3.5 },
  { label: "L", value: 6 },
  { label: "XL", value: 10 },
] as const;

const FONT_SIZES = [14, 18, 22, 28, 36] as const;

const ESTIMATED_BAR_HEIGHT_PX = 44;
const ROTATE_HANDLE_CLEARANCE_PX = 48;
const DEFAULT_CLEARANCE_PX = 14;

interface SelectionBarProps {
  selected: readonly BoardElement[];
  screenX: number;
  topY: number;
  bottomY: number;
  minTop: number;
  maxBottom: number;
  controller: BoardController;
  canEdit: boolean;
  onCopy: () => void;
  onCut: () => void;
  onAskOrb?: (selected: readonly BoardElement[]) => void;
}

/**
 * Unified floating selection toolbar with style inspector, z-order controls,
 * Ask Orb, plugin actions, duplicate, and delete.
 *
 * Clears the rotation handle above single rotatable elements and flips cleanly
 * below the selection when near the top studio bar so controls never collide.
 */
export function SelectionBar({
  selected,
  screenX,
  topY,
  bottomY,
  minTop,
  maxBottom,
  controller,
  canEdit,
  onCopy,
  onCut,
  onAskOrb,
}: SelectionBarProps) {
  const [styleOpen, setStyleOpen] = useState(false);

  useEffect(() => {
    return controller.subscribeCanvasInteraction(() => setStyleOpen(false));
  }, [controller]);

  if (selected.length === 0) return null;
  const pluginActions = controller
    .getPlugins()
    .flatMap((p) => p.selectionActions ?? [])
    .filter((action) => action.isVisible(selected, controller));

  const hasShape = selected.some((e) => e.type === "shape");
  const hasStrokeOrShape = selected.some((e) => e.type === "stroke" || e.type === "shape");
  const hasText = selected.some((e) => e.type === "text");
  const hasColorable = selected.some((e) => e.type !== "image");
  const singleEditableShape =
    selected.length === 1
    && selected[0].type === "shape"
    && selected[0].kind !== "line"
    && selected[0].kind !== "arrow"
      ? selected[0]
      : null;

  const hasRotateHandle =
    selected.length === 1
    && !selected[0].locked
    && (selected[0].type === "image"
      || (selected[0].type === "shape" && selected[0].kind !== "line" && selected[0].kind !== "arrow"));
  const clearanceAbove = hasRotateHandle ? ROTATE_HANDLE_CLEARANCE_PX : DEFAULT_CLEARANCE_PX;
  const flippedBelow = topY - clearanceAbove - ESTIMATED_BAR_HEIGHT_PX < minTop;
  const barTop = flippedBelow
    ? Math.min(maxBottom, Math.max(minTop, bottomY + DEFAULT_CLEARANCE_PX))
    : topY - clearanceAbove;

  const first = selected[0];
  const currentColor =
    first.type === "shape"
      ? first.strokeColor
      : first.type === "stroke" || first.type === "text" || first.type === "table"
        ? first.color
        : null;
  const currentFill = first.type === "shape" ? first.fillColor : null;
  const currentDash = first.type === "shape" ? first.dash : null;
  const currentWidth =
    first.type === "shape" ? first.strokeWidth : first.type === "stroke" ? first.size : null;
  const currentFontSize = first.type === "text" ? first.fontSize : null;
  const currentAlign = first.type === "text" ? first.align : null;

  return (
    <div
      data-wb-hud="true"
      data-placement={flippedBelow ? "below" : "above"}
      {...stylex.props(styles.bar(screenX, barTop, flippedBelow))}
      onPointerDown={(e) => e.stopPropagation()}
    >
      {onAskOrb && (
        <button
          type="button"
          {...stylex.props(styles.btn)}
          onClick={() => onAskOrb(selected)}
        >
          <Sparkles size={14} />
          <span>Ask Orb</span>
        </button>
      )}

      {pluginActions.map((action) => (
        <button
          key={action.id}
          type="button"
          {...stylex.props(styles.btn)}
          onClick={() => action.onSelect(selected, controller)}
        >
          {action.icon}
          <span>{action.label}</span>
        </button>
      ))}

      {canEdit && (
        <>
          {singleEditableShape && (
            <button
              type="button"
              title="Edit label"
              aria-label="Edit shape label"
              {...stylex.props(styles.btn)}
              onClick={() => controller.patchUi({ tool: "select", editingElementId: singleEditableShape.id })}
            >
              <Type size={14} />
            </button>
          )}

          {hasColorable && (
            <Popover.Root open={styleOpen} onOpenChange={setStyleOpen}>
              <Popover.Trigger
                title="Style"
                aria-label="Style selected elements"
                {...stylex.props(styles.btn)}
              >
                <Palette size={14} />
              </Popover.Trigger>
              <Popover.Portal>
                <Popover.Positioner side={flippedBelow ? "bottom" : "top"} sideOffset={8}>
                  <Popover.Popup
                    {...stylex.props(styles.popover)}
                    onPointerDown={(e) => e.stopPropagation()}
                  >
                    <span {...stylex.props(styles.sectionLabel)}>Color</span>
                    <div {...stylex.props(styles.swatchGrid)}>
                      {BOARD_COLORS.map((hex) => (
                        <button
                          key={hex}
                          type="button"
                          aria-label={`Set color ${hex}`}
                          aria-pressed={currentColor === hex}
                          {...stylex.props(styles.swatch(hex), currentColor === hex && styles.swatchActive)}
                          onClick={() => controller.updateSelectedStyle({ color: hex })}
                        />
                      ))}
                    </div>

                    {hasStrokeOrShape && (
                      <>
                        <span {...stylex.props(styles.sectionLabel)}>Stroke width</span>
                        <div {...stylex.props(styles.row)}>
                          {STROKE_WIDTH_OPTIONS.map((opt) => (
                            <button
                              key={opt.label}
                              type="button"
                              aria-pressed={currentWidth === opt.value}
                              {...stylex.props(styles.chip, currentWidth === opt.value && styles.chipActive)}
                              onClick={() => controller.updateSelectedStyle({ strokeWidth: opt.value })}
                            >
                              {opt.label}
                            </button>
                          ))}
                        </div>
                      </>
                    )}

                    {hasShape && (
                      <>
                        <span {...stylex.props(styles.sectionLabel)}>Fill</span>
                        <div {...stylex.props(styles.swatchGrid)}>
                          {FILL_COLORS.map((hex) => (
                            <button
                              key={hex}
                              type="button"
                              aria-label={`Set fill ${hex}`}
                              aria-pressed={currentFill === hex}
                              {...stylex.props(
                                styles.swatch(hex === "transparent" ? "#f8fafc" : hex),
                                currentFill === hex && styles.swatchActive,
                              )}
                              onClick={() => controller.updateSelectedStyle({ fillColor: hex })}
                            />
                          ))}
                        </div>

                        <span {...stylex.props(styles.sectionLabel)}>Line style</span>
                        <div {...stylex.props(styles.row)}>
                          {DASH_OPTIONS.map((opt) => (
                            <button
                              key={opt.value}
                              type="button"
                              aria-pressed={currentDash === opt.value}
                              {...stylex.props(styles.chip, currentDash === opt.value && styles.chipActive)}
                              onClick={() => controller.updateSelectedStyle({ dash: opt.value })}
                            >
                              {opt.label}
                            </button>
                          ))}
                        </div>
                      </>
                    )}

                    {hasText && (
                      <>
                        <span {...stylex.props(styles.sectionLabel)}>Font size</span>
                        <div {...stylex.props(styles.row)}>
                          {FONT_SIZES.map((sz) => (
                            <button
                              key={sz}
                              type="button"
                              aria-pressed={currentFontSize === sz}
                              {...stylex.props(styles.chip, currentFontSize === sz && styles.chipActive)}
                              onClick={() => controller.updateSelectedStyle({ fontSize: sz })}
                            >
                              {sz}
                            </button>
                          ))}
                        </div>

                        <span {...stylex.props(styles.sectionLabel)}>Alignment</span>
                        <div {...stylex.props(styles.row)}>
                          {(
                            [
                              { align: "left", icon: AlignLeft },
                              { align: "center", icon: AlignCenter },
                              { align: "right", icon: AlignRight },
                            ] as Array<{ align: TextAlign; icon: typeof AlignLeft }>
                          ).map(({ align, icon: Icon }) => (
                            <button
                              key={align}
                              type="button"
                              aria-label={`Align ${align}`}
                              aria-pressed={currentAlign === align}
                              {...stylex.props(styles.chip, currentAlign === align && styles.chipActive)}
                              onClick={() => controller.updateSelectedStyle({ align })}
                            >
                              <Icon size={13} />
                            </button>
                          ))}
                        </div>
                      </>
                    )}
                  </Popover.Popup>
                </Popover.Positioner>
              </Popover.Portal>
            </Popover.Root>
          )}

          <div {...stylex.props(styles.divider)} />

          <button
            type="button"
            title="Copy (⌘/Ctrl+C)"
            aria-label="Copy selection"
            {...stylex.props(styles.btn)}
            onClick={onCopy}
          >
            <Copy size={16} />
          </button>

          <button
            type="button"
            title="Cut (⌘/Ctrl+X)"
            aria-label="Cut selection"
            {...stylex.props(styles.btn)}
            onClick={onCut}
          >
            <Scissors size={16} />
          </button>

          <button
            type="button"
            title="Bring to front"
            aria-label="Bring to front"
            {...stylex.props(styles.btn)}
            onClick={() => controller.bringSelectedToFront()}
          >
            <ArrowUpToLine size={14} />
          </button>

          <button
            type="button"
            title="Send to back"
            aria-label="Send to back"
            {...stylex.props(styles.btn)}
            onClick={() => controller.sendSelectedToBack()}
          >
            <ArrowDownToLine size={14} />
          </button>

          <button
            type="button"
            title="Duplicate (⌘D)"
            aria-label="Duplicate selection"
            {...stylex.props(styles.btn)}
            onClick={() => controller.duplicateSelected()}
          >
            <CopyPlus size={14} />
          </button>

          <button
            type="button"
            title="Delete (Backspace)"
            aria-label="Delete selection"
            {...stylex.props(styles.btn, styles.dangerBtn)}
            onClick={() => controller.deleteSelected()}
          >
            <Trash2 size={14} />
          </button>
        </>
      )}
    </div>
  );
}
