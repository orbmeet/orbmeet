import {
  WHITEBOARD_CONTROLS_BAND_PX,
  WHITEBOARD_EDGE_INSET_PX,
  WHITEBOARD_PAGER_BAND_PX,
  WHITEBOARD_PALETTE_BAND_PX,
  WHITEBOARD_PHONE_LANDSCAPE_INSETS,
  WHITEBOARD_PHONE_PORTRAIT_INSETS,
  WHITEBOARD_TOOLBAR_HEIGHT,
} from "../camera/viewport-insets.ts";
import type { CameraInsets } from "../camera/camera.ts";

export interface WhiteboardChromeConfig {
  variant: "regular" | "compact" | "minimal";
  toolbarHeightPx: number;
  showPageRailToggle: boolean;
}

export function resolveWhiteboardChrome(options: {
  isPhone: boolean;
  isPhonePortrait: boolean;
}): WhiteboardChromeConfig {
  if (options.isPhonePortrait) {
    return {
      variant: "minimal",
      toolbarHeightPx: WHITEBOARD_TOOLBAR_HEIGHT.compact,
      showPageRailToggle: false,
    };
  }
  if (options.isPhone) {
    return {
      variant: "compact",
      toolbarHeightPx: WHITEBOARD_TOOLBAR_HEIGHT.compact,
      showPageRailToggle: false,
    };
  }
  return {
    variant: "regular",
    toolbarHeightPx: WHITEBOARD_TOOLBAR_HEIGHT.regular,
    showPageRailToggle: true,
  };
}

export function computeBoardCameraInsets(
  chrome: WhiteboardChromeConfig,
  hasTools: boolean,
): CameraInsets {
  if (chrome.variant === "minimal") {
    return {
      left: WHITEBOARD_PHONE_PORTRAIT_INSETS.left,
      right: WHITEBOARD_PHONE_PORTRAIT_INSETS.right,
      top: hasTools ? chrome.toolbarHeightPx + 8 : WHITEBOARD_PHONE_PORTRAIT_INSETS.top,
      bottom: WHITEBOARD_PAGER_BAND_PX,
    };
  }
  if (chrome.variant === "compact") {
    return {
      left: WHITEBOARD_PHONE_LANDSCAPE_INSETS.left,
      right: WHITEBOARD_PHONE_LANDSCAPE_INSETS.right,
      top: hasTools ? chrome.toolbarHeightPx + 8 : WHITEBOARD_PHONE_LANDSCAPE_INSETS.top,
      bottom: WHITEBOARD_PHONE_LANDSCAPE_INSETS.bottom,
    };
  }
  return {
    left: hasTools ? WHITEBOARD_PALETTE_BAND_PX : WHITEBOARD_EDGE_INSET_PX,
    right: WHITEBOARD_EDGE_INSET_PX,
    top: WHITEBOARD_CONTROLS_BAND_PX,
    bottom: WHITEBOARD_EDGE_INSET_PX,
  };
}
