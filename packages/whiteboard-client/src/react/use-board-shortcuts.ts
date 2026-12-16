import { useEffect, useState, type RefObject } from "react";
import { pageElements } from "@orbmeet/whiteboard-core/document";
import type { BoardController } from "../engine/controller.ts";
import type { BoardStore } from "../engine/store.ts";

/**
 * Handles board keyboard shortcuts (tool switching, undo/redo, duplicate,
 * select-all, delete, arrow nudging, Escape) and Space-to-pan mode.
 */
export function useBoardShortcuts(
  store: BoardStore,
  controller: BoardController,
  rootRef: RefObject<HTMLDivElement | null>,
  readOnlySurface: boolean,
): boolean {
  const [spacePanActive, setSpacePanActive] = useState(false);

  useEffect(() => {
    if (readOnlySurface) return;
    const isBoardActive = () => {
      const root = rootRef.current;
      if (!root || root.closest('[inert], [hidden], [aria-hidden="true"]')) return false;
      // Yield to any open modal dialog/sheet above the board.
      if (
        document.querySelector(
          '[data-orbmeet-layer="modal"]:not([data-ending-style]), [role="dialog"][aria-modal="true"]:not([data-ending-style]), [role="alertdialog"]:not([data-ending-style])',
        )
      ) {
        return false;
      }
      return true;
    };
    const isInteractiveTarget = (target: EventTarget | null) => {
      if (!(target instanceof Element)) return false;
      if (target === document.body || target === document.documentElement) return false;
      if (!rootRef.current?.contains(target)) return true;
      return Boolean(
        target.closest('input, textarea, select, button, a[href], [contenteditable], [role="textbox"]'),
      );
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || !isBoardActive() || controller.ui.editingElementId || isInteractiveTarget(e.target)) {
        return;
      }

      if (e.code === "Space" && !e.repeat) {
        e.preventDefault();
        setSpacePanActive(true);
        return;
      }

      if (e.key === "Escape") {
        controller.clearSelection();
        return;
      }

      const mod = e.metaKey || e.ctrlKey;
      const k = e.key.toLowerCase();

      if (mod && k === "z" && controller.canMutate) {
        e.preventDefault();
        if (e.shiftKey) store.redo();
        else store.undo();
        return;
      }
      if (mod && k === "y" && controller.canMutate) {
        e.preventDefault();
        store.redo();
        return;
      }
      if (mod && k === "d" && controller.ui.selectedIds.size > 0) {
        e.preventDefault();
        controller.duplicateSelected();
        return;
      }
      if (mod && k === "a" && controller.canMutate) {
        e.preventDefault();
        const unlocked = pageElements(store.document, controller.ui.activePageId)
          .filter((el) => !el.locked)
          .map((el) => el.id);
        controller.select(unlocked);
        return;
      }
      if ((e.key === "Delete" || e.key === "Backspace") && controller.ui.selectedIds.size > 0) {
        e.preventDefault();
        controller.deleteSelected();
        return;
      }

      // Arrow key nudging
      if (controller.ui.selectedIds.size > 0 && controller.canMutate) {
        const step = e.shiftKey ? 10 : 2;
        if (e.key === "ArrowLeft") { e.preventDefault(); controller.nudgeSelected(-step, 0); return; }
        if (e.key === "ArrowRight") { e.preventDefault(); controller.nudgeSelected(step, 0); return; }
        if (e.key === "ArrowUp") { e.preventDefault(); controller.nudgeSelected(0, -step); return; }
        if (e.key === "ArrowDown") { e.preventDefault(); controller.nudgeSelected(0, step); return; }
      }

      if (!mod && !e.altKey) {
        if (k === "v" && controller.canMutate) {
          controller.setTool("select");
          return;
        }
        if (k === "h") {
          controller.setTool("hand");
          return;
        }
        if (controller.canMutate) {
          if (k === "p") controller.setTool("pen");
          else if (k === "e") controller.setTool("eraser");
          else if (k === "l") controller.setTool("laser");
          else if (k === "t") controller.setTool("text");
          else if (k === "s") controller.setTool("shape");
        }
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === "Space") setSpacePanActive(false);
    };
    const onBlur = () => {
      setSpacePanActive(false);
    };

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
    };
  }, [readOnlySurface, store, controller, rootRef]);

  return spacePanActive;
}
