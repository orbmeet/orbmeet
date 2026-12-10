import type { BoardElement } from "@orbmeet/whiteboard-core/document";
import * as stylex from "@stylexjs/stylex";
import { Copy, Sparkles, Trash2 } from "lucide-react";
import type { BoardController } from "../engine/controller.ts";

const styles = stylex.create({
  bar: (left: number, top: number) => ({
    position: "absolute",
    transform: "translate(-50%, -100%)",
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
    left,
    top,
  }),
  btn: {
    display: "inline-flex",
    alignItems: "center",
    gap: 5,
    height: 28,
    paddingInline: 8,
    borderRadius: 7,
    borderWidth: 0,
    backgroundColor: "transparent",
    color: "#0f172a",
    fontSize: 12,
    fontWeight: 500,
    cursor: "pointer",
  },
  dangerBtn: {
    color: "#dc2626",
  },
});

interface SelectionBarProps {
  selected: readonly BoardElement[];
  screenX: number;
  screenY: number;
  controller: BoardController;
  canEdit: boolean;
  onAskOrb?: (selected: readonly BoardElement[]) => void;
}

/**
 * Single unified floating selection toolbar — eliminates v1's colliding
 * `SelectionAsk` + `WhiteboardSelectionActions` bars and vanished Delete button.
 */
export function SelectionBar({
  selected,
  screenX,
  screenY,
  controller,
  canEdit,
  onAskOrb,
}: SelectionBarProps) {
  if (selected.length === 0) return null;
  const pluginActions = controller
    .getPlugins()
    .flatMap((p) => p.selectionActions ?? [])
    .filter((action) => action.isVisible(selected, controller));

  const duplicateSelection = () => {
    const clones = selected.map((el) => ({
      ...el,
      id: `${el.type.slice(0, 3)}_${crypto.randomUUID().slice(0, 12)}`,
      zIndex: controller.topZIndex(el.pageId),
      x: el.x + 24,
      y: el.y + 24,
    }));
    controller.insertElements(clones);
    controller.select(clones.map((c) => c.id));
  };

  return (
    <div
      {...stylex.props(styles.bar(Math.max(96, screenX), Math.max(56, screenY - 12)))}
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
          <button
            type="button"
            title="Duplicate"
            aria-label="Duplicate selection"
            {...stylex.props(styles.btn)}
            onClick={duplicateSelection}
          >
            <Copy size={14} />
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
