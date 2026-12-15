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
  insertImages: (blobs: readonly Blob[], target: PasteTarget) => Promise<void>;
  importPdfFile?: (file: File) => void;
  readOnly: boolean;
}

export function useBoardClipboard({
  rootRef,
  controller,
  resolveImage,
  getTarget,
  insertImages,
  importPdfFile,
  readOnly,
}: BoardClipboardOptions) {
  const lastCopy = useRef<string | null>(null);
  const localOnlyCopy = useRef(false);

  const active = useCallback(() => {
    const root = rootRef.current;
    return !readOnly && controller.canMutate && root && !root.closest('[inert], [hidden], [aria-hidden="true"]');
  }, [controller, readOnly, rootRef]);

  const copy = useCallback(async (cut = false) => {
    if (!active() || !controller.copySelected()) return;
    const marker = crypto.randomUUID();
    lastCopy.current = marker;
    localOnlyCopy.current = false;
    const elements = controller.copiedElements;
    const doc = controller.document;
    try {
      await writeSelection(doc, elements, resolveImage, marker);
    } catch {
      if (lastCopy.current !== marker) return;
      if (cut) {
        lastCopy.current = null;
        controller.showToast("Couldn’t copy. Nothing was cut.", "error");
        return;
      }
      // Keep the in-board copy usable even when the browser blocks system clipboard writes.
      localOnlyCopy.current = true;
      controller.showToast("Copied on board", "info");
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
    let data: ClipboardContent;
    try {
      data = content ?? await readSystemClipboard();
    } catch {
      // System clipboard read denied/unavailable: fall back to our in-board copy if present.
      if (localOnlyCopy.current && controller.pasteClipboard(target.pageId, target)) {
        controller.patchUi({ tool: "select" });
        return;
      }
      controller.showToast("Couldn’t paste. Allow clipboard access or use the paste shortcut.", "error");
      return;
    }

    if (!active() || !controller.document.pages.some(p => p.id === target.pageId)) return;

    if (data.marker && data.marker === lastCopy.current && controller.pasteClipboard(target.pageId, target)) {
      controller.patchUi({ tool: "select" });
      return;
    }
    if (data.pdfFile) {
      if (importPdfFile) {
        importPdfFile(data.pdfFile);
      } else {
        controller.showToast("PDF import is unavailable on this board.", "error");
      }
      return;
    }
    if (data.images.length > 0) {
      await insertImages(data.images, target);
      return;
    }
    if (data.text?.trim()) {
      if (pasteText(controller, data.text, target)) controller.patchUi({ tool: "select" });
      else controller.showToast("Couldn’t paste that much text. Try a smaller section.", "error");
      return;
    }
    if (localOnlyCopy.current && controller.pasteClipboard(target.pageId, target)) {
      controller.patchUi({ tool: "select" });
      return;
    }
    controller.showToast("Copy some text or an image first.");
  }, [active, controller, getTarget, importPdfFile, insertImages]);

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
      const hasExternal = data.images.length > 0 || Boolean(data.pdfFile) || Boolean(data.text) || Boolean(data.marker);
      if (!hasExternal && !localOnlyCopy.current) return;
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
