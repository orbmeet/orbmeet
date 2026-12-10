export {
  SyncedWhiteboard,
  type SyncedWhiteboardHandle,
  type SyncedWhiteboardProps,
  type WhiteboardFollowState,
  type WhiteboardUploadResult,
} from "./react/synced-whiteboard.tsx";
export {
  ReadOnlyWhiteboard,
  type ReadOnlyWhiteboardProps,
} from "./react/readonly-whiteboard.tsx";
export {
  RecorderWhiteboard,
  type RecorderWhiteboardProps,
} from "./react/recorder-whiteboard.tsx";
export {
  resolveWhiteboardChrome,
  computeBoardCameraInsets,
  type WhiteboardChromeConfig,
} from "./react/chrome.ts";
export {
  BoardController,
  BOARD_COLORS,
  HIGHLIGHTER_COLORS,
  type BoardInsertAction,
  type BoardPageDecoration,
  type BoardPlugin,
  type BoardProgressTask,
  type BoardSelectionAction,
  type BoardToast,
  type BoardTool,
  type BoardUiState,
  type PendingEditRequest,
} from "./engine/controller.ts";
export { BoardStore } from "./engine/store.ts";
export {
  WhiteboardSyncClient,
  type WhiteboardConnectAttempt,
} from "./engine/sync-client.ts";
export { renderMathToHtml, type RenderedMath } from "./engine/katex.ts";
export { renderPageCanvas } from "./engine/renderer.ts";
