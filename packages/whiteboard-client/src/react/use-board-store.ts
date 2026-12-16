import { useSyncExternalStore } from "react";
import type { BoardDocument } from "@orbmeet/whiteboard-core/document";
import type { BoardController, BoardUiState } from "../engine/controller.ts";
import type { BoardStore } from "../engine/store.ts";

/** Subscribes a React component to the controller's immutable UI state snapshot. */
export function useBoardUi(controller: BoardController): BoardUiState {
  return useSyncExternalStore(
    (onStoreChange) => controller.subscribe(onStoreChange),
    () => controller.ui,
    () => controller.ui,
  );
}

/** Subscribes a React component to the store's immutable `BoardDocument` snapshot. */
export function useBoardDocument(store: BoardStore): BoardDocument {
  return useSyncExternalStore(
    (onStoreChange) => store.subscribe(onStoreChange),
    () => store.document,
    () => store.document,
  );
}

/** Pure derivation matching `BoardController.canMutate`, reactive for React Compiler. */
export function canMutateFromUi(ui: BoardUiState): boolean {
  return (
    ui.capabilities.canEditWhiteboard
    && ui.syncStatus !== "fatal"
    && !ui.roomState?.roomSizeExceeded
  );
}
