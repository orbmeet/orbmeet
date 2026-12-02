import type React from "react";
import { useActions } from "tldraw";
import {
  BookOpen,
  ClipboardPaste,
  Copy,
  FileText,
  Image,
  Plus,
  Trash2,
} from "lucide-react";
import { danger, neutral } from "@orbmeet/ui/tokens/colors.stylex";
import { env } from "@orbmeet/ui/tokens/media.stylex";
import { duration, easing } from "@orbmeet/ui/tokens/motion.stylex";
import { radii } from "@orbmeet/ui/tokens/radii.stylex";
import { space } from "@orbmeet/ui/tokens/space.stylex";
import { leading, text, weight } from "@orbmeet/ui/tokens/typography.stylex";
import * as stylex from "@stylexjs/stylex";
import { boardDivider, boardPanel, boardTrigger } from "../styles/board";
import {
  ToolIcon,
  TOOL_ICON_SIZE,
  TOOL_ICON_STROKE,
} from "./whiteboard-toolbar-icons";
import { useWhiteboardToolbarContext } from "./whiteboard-toolbar-context";
import { WhiteboardToolbarPopover } from "./whiteboard-toolbar-popover";

const styles = stylex.create({
  /** The insert trigger's `+`, which becomes an `×` while the menu is open. */
  plusIcon: {
    transitionProperty: "transform",
    transitionDuration: { default: "300ms", [env.reducedMotion]: "0s" },
    transitionTimingFunction: easing.stiff,
  },
  plusOpen: { transform: "rotate(45deg)" },
  plusIdle: { transform: "none" },

  /** Menu rules; geometry only, the rule is `boardDivider.horizontal`. */
  insertRule: { marginBlock: space.s1, marginInline: space.s2 },

  /** A row of the insert menu. */
  dropdownItem: {
    display: "flex",
    width: "100%",
    alignItems: "center",
    gap: space.s3,
    paddingInline: space.s3,
    paddingBlock: space.s2,
    borderRadius: radii.control,
    borderWidth: 0,
    fontFamily: "inherit",
    fontSize: text.sm,
    lineHeight: leading.sm,
    fontWeight: weight.medium,
    textAlign: "left",
    cursor: "pointer",
    color: { default: neutral.n700 },
    backgroundColor: { default: "transparent", [env.hoverable]: { default: "transparent", ":hover": neutral.n100 } },
    transitionProperty: "color, background-color",
    transitionDuration: { default: duration.fast, [env.reducedMotion]: "0s" },
    transitionTimingFunction: easing.stiff,
  },
  dropdownItemDanger: {
    color: danger.d600,
    backgroundColor: { default: "transparent", [env.hoverable]: { default: "transparent", ":hover": danger.d50 } },
  },
  dropdownIconWell: {
    display: "flex",
    height: space.s8,
    width: space.s8,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
    borderRadius: radii.control,
    backgroundColor: neutral.n50,
  },
  dropdownIconWellDanger: { backgroundColor: danger.d50 },
  truncate: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
});

function DropdownItem({
  icon,
  label,
  onClick,
  variant = "default",
}: {
  icon: React.ReactNode;
  label: string;
  onClick: () => void;
  variant?: "default" | "danger";
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      {...stylex.props(
        styles.dropdownItem,
        variant === "danger" && styles.dropdownItemDanger,
      )}
    >
      <div
        {...stylex.props(
          styles.dropdownIconWell,
          variant === "danger" && styles.dropdownIconWellDanger,
        )}
      >
        {icon}
      </div>
      <span {...stylex.props(styles.truncate)}>{label}</span>
    </button>
  );
}

export function InsertMediaItems({
  canEditWhiteboard,
  onRun,
}: {
  canEditWhiteboard: boolean;
  onRun: (action: () => void) => void;
}) {
  const { uploadFile, mathaticSource, overlayActionsRef } = useWhiteboardToolbarContext();
  if (!uploadFile && !(mathaticSource && canEditWhiteboard)) return null;

  return (
    <>
      {uploadFile && (
        <>
          <DropdownItem
            icon={<ClipboardPaste size={16} />}
            label="Paste from clipboard"
            onClick={() => onRun(() => overlayActionsRef?.current.paste?.())}
          />
          <DropdownItem
            icon={<Image size={16} />}
            label="Insert image"
            onClick={() => onRun(() => overlayActionsRef?.current.openImagePicker?.())}
          />
          {canEditWhiteboard && (
            <DropdownItem
              icon={<FileText size={16} />}
              label="Insert PDF"
              onClick={() => onRun(() => overlayActionsRef?.current.openPdfPicker?.())}
            />
          )}
        </>
      )}
      {mathaticSource && canEditWhiteboard && (
        <DropdownItem
          icon={<BookOpen size={16} />}
          label="From Mathatic"
          onClick={() => onRun(() => overlayActionsRef?.current.openMathaticPicker?.())}
        />
      )}
    </>
  );
}

export function InsertMenuDropdown({
  isOpen,
  onToggle,
  onClose,
  currentToolId,
  onToolSelect,
}: {
  isOpen: boolean;
  onToggle: () => void;
  onClose: () => void;
  currentToolId: string;
  onToolSelect: (toolId: string) => void;
}) {
  const { pageManager, isCompactChrome, canEditWhiteboard, uploadFile, mathaticSource } =
    useWhiteboardToolbarContext();
  const compact = !!isCompactChrome;
  const actions = useActions();

  if (!pageManager) return null;

  const run = (action: () => void) => {
    action();
    onClose();
  };

  return (
    <WhiteboardToolbarPopover
      label="Insert"
      isOpen={isOpen}
      onToggle={onToggle}
      onClose={onClose}
      // Wide enough for its longest row, "Paste from clipboard", whole.
      width={256}
      sx={[boardPanel.surface, boardPanel.padSm]}
      trigger={
        <button
          type="button"
          {...stylex.props(
            boardTrigger.base,
            compact ? boardTrigger.compact : boardTrigger.regular,
            currentToolId === "laser" || currentToolId === "screenshot"
              ? boardTrigger.active
              : isOpen
                ? boardTrigger.open
                : boardTrigger.idle,
          )}
          title="Insert & more tools"
          aria-label="Insert"
        >
          <Plus
            size={TOOL_ICON_SIZE}
            strokeWidth={TOOL_ICON_STROKE}
            {...stylex.props(styles.plusIcon, isOpen ? styles.plusOpen : styles.plusIdle)}
          />
        </button>
      }
    >
      <DropdownItem icon={<ToolIcon toolId="code" />} label="Run code" onClick={() => run(() => onToolSelect("code"))} />
      <DropdownItem icon={<ToolIcon toolId="laser" />} label="Laser pointer" onClick={() => run(() => onToolSelect("laser"))} />
      {uploadFile && (
        <DropdownItem icon={<ToolIcon toolId="screenshot" />} label="Snip to image" onClick={() => run(() => onToolSelect("screenshot"))} />
      )}
      {(uploadFile || (mathaticSource && canEditWhiteboard)) && (
        <div {...stylex.props(boardDivider.horizontal, styles.insertRule)} />
      )}
      <InsertMediaItems canEditWhiteboard={canEditWhiteboard} onRun={run} />
      {/* Its result — an article or a picture — lands on the page, so it is
          looked up from here rather than from a search box of its own. */}
      <div {...stylex.props(boardDivider.horizontal, styles.insertRule)} />
      <DropdownItem icon={<Copy size={16} />} label="Duplicate Selection" onClick={() => run(() => { void actions["duplicate"]?.onSelect("toolbar"); })} />
      <DropdownItem icon={<Trash2 size={16} />} label="Delete Selection" onClick={() => run(() => { void actions["delete"]?.onSelect("toolbar"); })} variant="danger" />
    </WhiteboardToolbarPopover>
  );
}
