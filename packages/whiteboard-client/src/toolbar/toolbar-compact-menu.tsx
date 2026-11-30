import { useState } from "react";
import type React from "react";
import type { TLGeoShapeGeoStyle } from "tldraw";
import { BotMessageSquare, MoreHorizontal } from "lucide-react";
import { accent, ink, neutral, violet } from "@orbmeet/ui/tokens/colors.stylex";
import { env } from "@orbmeet/ui/tokens/media.stylex";
import { duration, easing } from "@orbmeet/ui/tokens/motion.stylex";
import { radii } from "@orbmeet/ui/tokens/radii.stylex";
import { space } from "@orbmeet/ui/tokens/space.stylex";
import { leading, text, weight } from "@orbmeet/ui/tokens/typography.stylex";
import * as stylex from "@stylexjs/stylex";
import { boardDivider, boardPanel, boardTrigger } from "../styles/board";
import {
  GeoToolIcon,
  ToolIcon,
  TOOL_ICON_SIZE,
  TOOL_ICON_STROKE,
} from "./whiteboard-toolbar-icons";
import { useWhiteboardToolbarContext } from "./whiteboard-toolbar-context";
import { BackgroundPanelToggle } from "./whiteboard-toolbar-background";
import { WhiteboardToolbarPopover } from "./whiteboard-toolbar-popover";
import { InsertMediaItems } from "./toolbar-insert-menu";

const styles = stylex.create({
  /** Menu rules; geometry only, the rule is `boardDivider.horizontal`. */
  moreRule: { marginBlock: space.s2 },

  tileGrid: {
    display: "grid",
    gridTemplateColumns: "repeat(3, minmax(0, 1fr))",
    gap: space.s1,
  },
  /** A tool as a labelled tile, in the phone More menu. */
  compactTile: {
    display: "flex",
    minHeight: space.s16,
    flexDirection: "column",
    alignItems: "center",
    justifyContent: "center",
    gap: space.s1,
    paddingInline: space.s1,
    borderRadius: radii.control,
    borderWidth: 0,
    fontFamily: "inherit",
    fontSize: "11px",
    fontWeight: weight.medium,
    cursor: "pointer",
    opacity: { default: 1, ":disabled": 0.3 },
    pointerEvents: { default: "auto", ":disabled": "none" },
    transitionProperty: "color, background-color",
    transitionDuration: { default: duration.fast, [env.reducedMotion]: "0s" },
    transitionTimingFunction: easing.stiff,
  },
  compactTileActive: { backgroundColor: accent.a800, color: ink.onDark },
  compactTileIdle: {
    color: neutral.n600,
    backgroundColor: { default: "transparent", [env.hoverable]: { default: "transparent", ":hover": neutral.n100 } },
  },

  menuList: { display: "flex", flexDirection: "column", gap: space.s1 },

  /** The AI tile inside the phone More menu. */
  aiTile: {
    display: "flex",
    height: 44,
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: "0%",
    alignItems: "center",
    justifyContent: "center",
    gap: space.s2,
    borderRadius: radii.control,
    borderWidth: 1,
    borderStyle: "solid",
    fontFamily: "inherit",
    fontSize: text.xs,
    lineHeight: leading.xs,
    fontWeight: weight.medium,
    cursor: "pointer",
  },
  aiTileOpen: { borderColor: violet.v300, backgroundColor: violet.v100, color: violet.v700 },
  aiTileIdle: { borderColor: violet.v200, backgroundColor: violet.v50, color: violet.v600 },
  tileRow: { display: "flex", alignItems: "center", gap: space.s1 },
});

function CompactMenuItem({
  active = false,
  disabled = false,
  icon,
  label,
  onClick,
}: {
  active?: boolean;
  disabled?: boolean;
  icon: React.ReactNode;
  label: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      {...stylex.props(
        styles.compactTile,
        active ? styles.compactTileActive : styles.compactTileIdle,
      )}
    >
      {icon}
      <span>{label}</span>
    </button>
  );
}

export function CompactMoreMenu({
  canEditWhiteboard,
  canManagePages,
  currentGeoType,
  currentToolId,
  isOpen,
  onClose,
  onGeoSelect,
  onToggle,
  onToolSelect,
  pages,
}: {
  canEditWhiteboard: boolean;
  canManagePages: boolean;
  currentGeoType: TLGeoShapeGeoStyle;
  currentToolId: string;
  isOpen: boolean;
  onClose: () => void;
  onGeoSelect: (geoType: TLGeoShapeGeoStyle) => void;
  onToggle: () => void;
  onToolSelect: (toolId: string) => void;
  pages: Array<unknown>;
}) {
  const {
    aiEnabled,
    isAiPanelOpen,
    onToggleAi,
  } = useWhiteboardToolbarContext();
  const [backgroundOpen, setBackgroundOpen] = useState(false);

  const run = (action: () => void) => {
    action();
    onClose();
  };

  return (
    <WhiteboardToolbarPopover
      label="More whiteboard tools"
      isOpen={isOpen}
      onToggle={onToggle}
      onClose={() => {
        setBackgroundOpen(false);
        onClose();
      }}
      width={280}
      sx={[boardPanel.surface, boardPanel.padMd]}
      trigger={
        <button
          type="button"
          {...stylex.props(
            boardTrigger.base,
            boardTrigger.compact,
            isOpen ? boardTrigger.open : boardTrigger.idle,
          )}
          // aria-expanded is Base UI's job now, via Popover.Trigger.
          aria-label="More whiteboard tools"
          title="More tools"
        >
          <MoreHorizontal size={TOOL_ICON_SIZE} strokeWidth={TOOL_ICON_STROKE} />
        </button>
      }
    >
      <div {...stylex.props(styles.tileGrid)}>
        <CompactMenuItem
          icon={<ToolIcon toolId="code" />}
          label="Run code"
          onClick={() => run(() => onToolSelect("code"))}
        />
        <CompactMenuItem
          active={currentToolId === "arrow"}
          icon={<ToolIcon toolId="arrow" />}
          label="Arrow"
          onClick={() => run(() => onToolSelect("arrow"))}
        />
        <CompactMenuItem
          active={
            currentToolId === "geo" && currentGeoType === "rectangle"
          }
          icon={<GeoToolIcon geoType="rectangle" />}
          label="Rectangle"
          onClick={() => run(() => onGeoSelect("rectangle"))}
        />
        <CompactMenuItem
          icon={<ToolIcon toolId="table" />}
          label="Table"
          onClick={() => run(() => onToolSelect("table"))}
        />
        <CompactMenuItem
          active={currentToolId === "laser"}
          icon={<ToolIcon toolId="laser" />}
          label="Laser"
          onClick={() => run(() => onToolSelect("laser"))}
        />
      </div>

      <div {...stylex.props(boardDivider.horizontal, styles.moreRule)} />

      <div {...stylex.props(styles.menuList)}>
        <InsertMediaItems canEditWhiteboard={canEditWhiteboard} onRun={run} />
      </div>

      {(canManagePages && pages.length > 0) ||
      (aiEnabled && onToggleAi) ? (
        <>
          <div {...stylex.props(boardDivider.horizontal, styles.moreRule)} />
          <div {...stylex.props(styles.tileRow)}>
            {canManagePages && pages.length > 0 && (
              <BackgroundPanelToggle
                isOpen={backgroundOpen}
                onToggle={() => setBackgroundOpen((value) => !value)}
                onClose={() => setBackgroundOpen(false)}
              />
            )}
            {aiEnabled && onToggleAi && (
              <button
                type="button"
                onClick={() =>
                  run(() => {
                    onToggleAi();
                  })
                }
                {...stylex.props(
                  styles.aiTile,
                  isAiPanelOpen ? styles.aiTileOpen : styles.aiTileIdle,
                )}
                aria-pressed={isAiPanelOpen}
              >
                <BotMessageSquare size={16} />
                Ask Orb
              </button>
            )}
          </div>
        </>
      ) : null}
    </WhiteboardToolbarPopover>
  );
}
