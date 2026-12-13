import { useCallback, useEffect, useRef, type RefObject } from "react";
import {
  pasteText,
  readPasteEvent,
  readSystemClipboard,
  writeSelection,
  type ClipboardContent,
  type PasteTarget,
} from "../engine/clipboard.ts";
import type { BoardController } from "../engine/controller.ts";

interface BoardClipboardOptions {
  rootRef: RefObject<HTMLDivElement | null>;
  controller: BoardController;
  resolveImage: (src: string) => HTMLImageElement | null;
  getTarget: () => PasteTarget;
  insertImage: (blob: Blob, target: PasteTarget) => Promise<void>;
  readOnly: boolean;
}

export function useBoardClipboard({
  rootRef, controller, resolveImage, getTarget, insertImage, readOnly,
}: BoardClipboardOptions) {
  const lastCopy = useRef<string | null>(null);
  const active = useCallback(() => {
    const root = rootRef.current;
    return !readOnly && controller.canMutate && root && !root.closest('[inert], [hidden], [aria-hidden="true"]');
  }, [controller, readOnly, rootRef]);

  const copy = useCallback(async (cut = false) => {
    if (!active() || !controller.copySelected()) return;
    const marker = crypto.randomUUID();
    lastCopy.current = marker;
    const elements = controller.copiedElements;
    const doc = controller.document;
    try {
      await writeSelection(doc, elements, resolveImage, marker);
    } catch {
      if (lastCopy.current !== marker) return;
      lastCopy.current = null;
      controller.showToast(cut ? "Couldn’t copy. Nothing was cut." : "Couldn’t copy. Allow clipboard access and try again.", "error");
      return;
    }
    if (!active() || lastCopy.current !== marker) return;
    if (cut) {
      // Clipboard permission or PNG encoding may finish after an edit. Never
      // delete a newer revision, a locked object, or a different selection.
      const ids = elements.map(el => el.id);
      if (ids.some(id => controller.document.elements[id] !== doc.elements[id])
        || !controller.dispatchOp({ op: "element.delete", elementIds: ids })) {
        controller.showToast("Copied, but the selection changed. Nothing was cut.", "info");
        return;
      }
      if (ids.some(id => controller.ui.selectedIds.has(id))) controller.clearSelection();
    }
    controller.showToast(cut ? "Cut to clipboard" : "Copied to clipboard", "success");
  }, [active, controller, resolveImage]);

  const paste = useCallback(async (content?: ClipboardContent) => {
    if (!active()) return;
    const target = getTarget();
    try {
      const data = content ?? await readSystemClipboard();
      if (!active() || !controller.document.pages.some(p => p.id === target.pageId)) return;
      if (data.marker && data.marker === lastCopy.current && controller.pasteClipboard(target.pageId, target)) {
        controller.patchUi({ tool: "select" });
        return;
      }
      if (data.image) {
        await insertImage(data.image, target);
        return;
      }
      if (data.text?.trim()) {
        if (pasteText(controller, data.text, target)) controller.patchUi({ tool: "select" });
        else controller.showToast("Couldn’t paste that much text. Try a smaller section.", "error");
        return;
      }
      controller.showToast("Copy some text or an image first.");
    } catch {
      controller.showToast("Couldn’t paste. Allow clipboard access or use the paste shortcut.", "error");
    }
  }, [active, controller, getTarget, insertImage]);

  useEffect(() => {
    if (readOnly) return;
    function handles(event: Event) {
      if (event.defaultPrevented || !active() || controller.ui.editingElementId) return false;
      const target = event.target;
      if (target instanceof Element && target !== document.body && target !== document.documentElement) {
        if (!rootRef.current?.contains(target) || target.closest('input, textarea, [contenteditable], [role="textbox"]')) return false;
      }
      return !window.getSelection()?.toString();
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
      const key = event.key.toLowerCase();
      if ((key !== "c" && key !== "x") || !controller.ui.selectedIds.size || !handles(event)) return;
      event.preventDefault();
      if (!event.repeat) void copy(key === "x");
    };
    const onPaste = (event: ClipboardEvent) => {
      if (!handles(event) || !event.clipboardData) return;
      const data = readPasteEvent(event.clipboardData);
      if (!data.image && !data.text && !data.marker) return;
      event.preventDefault();
      void paste(data);
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("paste", onPaste);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("paste", onPaste);
    };
  }, [active, controller, copy, paste, readOnly, rootRef]);

  return { copy, paste };
}
