import * as stylex from "@stylexjs/stylex";
import { boardTrigger } from "../styles/board";
import { ToolIcon } from "./whiteboard-toolbar-icons";

export function ToolButton({
  id,
  current,
  onSelect,
  label,
  compact,
}: {
  id: string;
  current: string;
  onSelect: (id: string) => void;
  label: string;
  compact?: boolean;
}) {
  // The eraser button drives the stroke-eraser tool, so it stays active when
  // that tool is current even though the button's own id is "eraser".
  const isActive =
    current === id || (id === "eraser" && current === "stroke-eraser");
  return (
    <button
      type="button"
      onClick={() => onSelect(id)}
      {...stylex.props(
        boardTrigger.base,
        compact ? boardTrigger.compact : boardTrigger.regular,
        isActive ? boardTrigger.active : boardTrigger.idle,
      )}
      title={label}
      aria-label={label}
      aria-pressed={isActive}
    >
      <ToolIcon toolId={id} />
    </button>
  );
}
