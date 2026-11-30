import type { TLGeoShapeGeoStyle } from "tldraw";
import { Shapes } from "lucide-react";
import { space } from "@orbmeet/ui/tokens/space.stylex";
import * as stylex from "@stylexjs/stylex";
import { boardPanel, boardTrigger } from "../styles/board";
import {
  GeoToolIcon,
  ToolIcon,
  TOOL_ICON_SIZE,
  TOOL_ICON_STROKE,
} from "./whiteboard-toolbar-icons";
import { WhiteboardToolbarPopover } from "./whiteboard-toolbar-popover";
import { ToolButton } from "./toolbar-tool-button";

const styles = stylex.create({
  shapesGrid: { display: "grid", gridTemplateColumns: "repeat(3, 40px)", gap: space.s1 },
});

function GeoToolButton({
  geoType,
  currentToolId,
  currentGeoType,
  onSelect,
  label,
  compact,
}: {
  geoType: TLGeoShapeGeoStyle;
  currentToolId: string;
  currentGeoType: TLGeoShapeGeoStyle;
  onSelect: (geoType: TLGeoShapeGeoStyle) => void;
  label: string;
  compact?: boolean;
}) {
  const isActive = currentToolId === "geo" && currentGeoType === geoType;
  return (
    <button
      type="button"
      onClick={() => onSelect(geoType)}
      {...stylex.props(
        boardTrigger.base,
        compact ? boardTrigger.compact : boardTrigger.regular,
        isActive ? boardTrigger.active : boardTrigger.idle,
      )}
      title={label}
      aria-label={label}
      aria-pressed={isActive}
    >
      <GeoToolIcon geoType={geoType} />
    </button>
  );
}

/**
 * Shapes, arrows, tables and code: the tools reached for less often than a
 * pen, behind one trigger that shows whichever of them is in hand.
 */
export function ShapesMenu({
  currentToolId,
  currentGeoType,
  isOpen,
  onToggle,
  onClose,
  onGeoSelect,
  onToolSelect,
}: {
  currentToolId: string;
  currentGeoType: TLGeoShapeGeoStyle;
  isOpen: boolean;
  onToggle: () => void;
  onClose: () => void;
  onGeoSelect: (geoType: TLGeoShapeGeoStyle) => void;
  onToolSelect: (toolId: string) => void;
}) {
  const inHand = currentToolId === "geo" || currentToolId === "arrow";
  return (
    <WhiteboardToolbarPopover
      label="Shapes"
      isOpen={isOpen}
      onToggle={onToggle}
      onClose={onClose}
      width={152}
      sx={[boardPanel.surface, boardPanel.padSm]}
      trigger={
        <button
          type="button"
          title="Shapes, arrows, tables and code"
          aria-label="Shapes"
          {...stylex.props(
            boardTrigger.base,
            boardTrigger.regular,
            inHand ? boardTrigger.active : isOpen ? boardTrigger.open : boardTrigger.idle,
          )}
        >
          {currentToolId === "geo" ? (
            <GeoToolIcon geoType={currentGeoType} />
          ) : currentToolId === "arrow" ? (
            <ToolIcon toolId="arrow" />
          ) : (
            <Shapes size={TOOL_ICON_SIZE} strokeWidth={TOOL_ICON_STROKE} />
          )}
        </button>
      }
    >
      <div {...stylex.props(styles.shapesGrid)}>
        <GeoToolButton geoType="rectangle" currentToolId={currentToolId} currentGeoType={currentGeoType} onSelect={(geo) => { onGeoSelect(geo); onClose(); }} label="Rectangle" />
        <GeoToolButton geoType="ellipse" currentToolId={currentToolId} currentGeoType={currentGeoType} onSelect={(geo) => { onGeoSelect(geo); onClose(); }} label="Ellipse" />
        <GeoToolButton geoType="diamond" currentToolId={currentToolId} currentGeoType={currentGeoType} onSelect={(geo) => { onGeoSelect(geo); onClose(); }} label="Diamond" />
        <ToolButton id="arrow" current={currentToolId} onSelect={(id) => { onToolSelect(id); onClose(); }} label="Arrow" />
        <ToolButton id="table" current={currentToolId} onSelect={(id) => { onToolSelect(id); onClose(); }} label="Table" />
      </div>
    </WhiteboardToolbarPopover>
  );
}
