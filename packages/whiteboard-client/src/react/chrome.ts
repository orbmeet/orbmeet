import {
  WHITEBOARD_CONTROLS_BAND_PX,
  WHITEBOARD_EDGE_INSET_PX,
  WHITEBOARD_PHONE_LANDSCAPE_INSETS,
  WHITEBOARD_PHONE_PORTRAIT_INSETS,
  WHITEBOARD_RIBBON_BAND_PX,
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
      top: WHITEBOARD_CONTROLS_BAND_PX,
      bottom: hasTools ? chrome.toolbarHeightPx + 8 : WHITEBOARD_EDGE_INSET_PX,
    };
  }
  if (chrome.variant === "compact") {
    return {
      left: WHITEBOARD_PHONE_LANDSCAPE_INSETS.left,
      right: WHITEBOARD_PHONE_LANDSCAPE_INSETS.right,
      top: WHITEBOARD_CONTROLS_BAND_PX,
      bottom: hasTools ? chrome.toolbarHeightPx + 8 : WHITEBOARD_EDGE_INSET_PX,
    };
  }
  return {
    left: WHITEBOARD_EDGE_INSET_PX,
    right: WHITEBOARD_EDGE_INSET_PX,
    top: hasTools ? WHITEBOARD_CONTROLS_BAND_PX + WHITEBOARD_RIBBON_BAND_PX : WHITEBOARD_CONTROLS_BAND_PX,
    bottom: WHITEBOARD_EDGE_INSET_PX,
  };
}
