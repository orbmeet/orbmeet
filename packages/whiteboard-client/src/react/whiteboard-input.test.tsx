// @vitest-environment jsdom
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { elementPlainText } from "@orbmeet/whiteboard-core/document";
import { WhiteboardSyncClient } from "../engine/sync-client.ts";
import { SyncedWhiteboard, type SyncedWhiteboardHandle, type SyncedWhiteboardProps } from "./synced-whiteboard.tsx";

let root: Root;
afterEach(() => {
  act(() => root.unmount());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function mountBoard(
  uploadImage?: SyncedWhiteboardProps["uploadImage"],
  onImportPdfFile?: SyncedWhiteboardProps["onImportPdfFile"],
) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    disconnect() {}
  });
  vi.spyOn(WhiteboardSyncClient.prototype, "start").mockImplementation(() => {});
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);

  const container = document.createElement("div");
  const ref = createRef<SyncedWhiteboardHandle>();
  root = createRoot(container);
  act(() =>
    root.render(
      <SyncedWhiteboard
        ref={ref}
        token=""
        whiteboardUrl=""
        uploadImage={uploadImage}
        onImportPdfFile={onImportPdfFile}
      />,
    ),
  );
  const { controller, getDocument } = ref.current!;
  act(() => controller.setCapabilities({
    canEditWhiteboard: true, canControlSurface: true, canManageWhiteboard: true,
  }));
  const canvas = container.querySelector<HTMLCanvasElement>("canvas[data-wb-ink]")!;
  canvas.setPointerCapture = vi.fn();
  canvas.hasPointerCapture = () => false;
  canvas.getBoundingClientRect = () => new DOMRect(0, 0, 1000, 800);

  function pointer(type: string, pointerType: string, pointerId: number, clientX = 100) {
    const event = new PointerEvent(type, {
      bubbles: true, cancelable: type !== "pointercancel", pointerType, pointerId, clientX, clientY: 100,
    });
    act(() => { canvas.dispatchEvent(event); });
    return event;
  }

  return {
    canvas, container, controller, pointer,
    elements: () => Object.values(getDocument().elements),
    zoom: () => container.querySelector('[title="Fit page"]')!.textContent,
  };
}

function prevented(target: Element, type: string) {
  return !target.dispatchEvent(new Event(type, { bubbles: true, cancelable: true }));
}

it.each(["touch", "pen"])("keeps repeated %s strokes out of native selection", (device) => {
  const { canvas, pointer, elements } = mountBoard();
  for (const id of [1, 2]) {
    expect(pointer("pointerdown", device, id).defaultPrevented).toBe(true);
    expect(prevented(canvas, "touchstart")).toBe(true);
    expect(prevented(canvas, "selectstart")).toBe(true);
    expect(prevented(canvas, "contextmenu")).toBe(true);
    pointer("pointermove", device, id, 125);
    pointer("pointerup", device, id);
  }
  expect(elements().map((el) => el.type)).toEqual(["stroke", "stroke"]);
});

it("keeps a pen stroke when other touches move or get cancelled, then allows pinch zoom", () => {
  const { pointer, elements, zoom } = mountBoard();
  const initialZoom = zoom();
  pointer("pointerdown", "pen", 1);
  pointer("pointerdown", "touch", 2);
  pointer("pointerdown", "touch", 3, 200);
  pointer("pointermove", "touch", 3, 300);
  pointer("pointercancel", "touch", 2);
  pointer("pointerup", "touch", 3);
  pointer("pointermove", "pen", 1, 125);
  pointer("pointerup", "pen", 1);
  expect(elements()).toHaveLength(1);
  expect(zoom()).toBe(initialZoom);

  pointer("pointerdown", "touch", 4);
  pointer("pointerdown", "touch", 5, 200);
  pointer("pointermove", "touch", 5, 300);
  pointer("pointerup", "touch", 5);
  pointer("pointerup", "touch", 4);
  expect(zoom()).not.toBe(initialZoom);
  expect(elements()).toHaveLength(1);
});

it("discards a cancelled touch stroke and lets the next stroke finish", () => {
  const { pointer, elements } = mountBoard();
  pointer("pointerdown", "touch", 1);
  pointer("pointercancel", "touch", 1);
  expect(elements()).toHaveLength(0);
  pointer("pointerdown", "touch", 2);
  pointer("pointerup", "touch", 2);
  expect(elements()).toHaveLength(1);
});

it("switches from finger ink to two-finger zoom and pan without committing stray ink", () => {
  const { canvas, pointer, elements, zoom } = mountBoard();
  const world = canvas.closest("[data-whiteboard-page-id]")!.parentElement!;
  pointer("pointerdown", "touch", 1, 300);
  pointer("pointermove", "touch", 1, 310);
  pointer("pointerdown", "touch", 2, 410);
  pointer("pointermove", "touch", 2, 510);
  const zoomed = zoom();
  const beforePan = world.style.cssText;
  pointer("pointermove", "touch", 1, 260);
  pointer("pointermove", "touch", 2, 460);
  expect(zoom()).toBe(zoomed);
  expect(world.style.cssText).not.toBe(beforePan);
  pointer("pointerup", "touch", 2);
  pointer("pointerup", "touch", 1);
  expect(elements()).toHaveLength(0);
});

it("leaves native gestures available for text editing and toolbar controls", () => {
  const { canvas, container, controller, pointer } = mountBoard();
  expect(prevented(container.querySelector('[aria-label="Pen"]')!, "touchstart")).toBe(false);
  act(() => controller.patchUi({ tool: "text" }));
  expect(prevented(canvas, "touchstart")).toBe(false);
  pointer("pointerdown", "touch", 1);
  pointer("pointerup", "touch", 1);
  const editor = container.querySelector("textarea")!;
  expect(prevented(editor, "touchstart")).toBe(false);
  expect(prevented(editor, "selectstart")).toBe(false);
});

function pasteEvent(text: string, image?: File, html = "") {
  const event = new Event("paste", { bubbles: true, cancelable: true });
  const cloneFile = (file: File) =>
    new File([file], file.name, { type: file.type, lastModified: file.lastModified });
  Object.defineProperty(event, "clipboardData", {
    value: {
      items: image ? [{ type: image.type, getAsFile: () => cloneFile(image) }] : [],
      files: image ? [cloneFile(image)] : [],
      getData: (type: string) => type === "text/html" ? html : text,
    },
  });
  act(() => { window.dispatchEvent(event); });
  return event;
}

function shortcut(key: string) {
  const event = new KeyboardEvent("keydown", { key, metaKey: true, cancelable: true });
  window.dispatchEvent(event);
  return event;
}

function mockClipboard(clipboard: Partial<Clipboard>) {
  vi.stubGlobal("navigator", Object.create(navigator, { clipboard: { value: clipboard } }));
}

it("pastes multiline text as an editable object and gives new external text priority", async () => {
  const { elements, controller } = mountBoard();
  const writeText = vi.fn().mockResolvedValue(undefined);
  mockClipboard({ writeText });
  expect(pasteEvent("first\r\nsecond").defaultPrevented).toBe(true);
  expect(elements()[0]).toMatchObject({ type: "text", locked: false });
  expect(controller.ui.tool).toBe("select");
  expect(controller.ui.selectedIds.has(elements()[0].id)).toBe(true);
  await act(async () => { expect(shortcut("c").defaultPrevented).toBe(true); });
  expect(writeText).toHaveBeenCalledWith("first\nsecond");
  pasteEvent("different");
  expect(elements().map(elementPlainText)).toEqual(["first\nsecond", "different"]);
  act(() => { controller.store.undo(); });
  expect(elements()).toHaveLength(1);
});

it("pastes the clipboard image instead of its text alternative and registers the uploaded asset", async () => {
  const upload = vi.fn().mockResolvedValue({ src: "whiteboards/test/assets/paste.png", width: 200, height: 80 });
  const { elements, controller } = mountBoard(upload);
  const file = new File(["pixels"], "image.png", { type: "image/png" });
  await act(async () => { pasteEvent("ignored", file); });
  expect(upload).toHaveBeenCalledWith(file, "pasted-image.png");
  expect(elements()).toHaveLength(1);
  expect(elements()[0]).toMatchObject({ type: "image", w: 200, h: 80 });
  expect(Object.values(controller.document.assets)[0].src).toBe("whiteboards/test/assets/paste.png");
});

it("does not cut on clipboard failure, and successful cuts can be undone", async () => {
  const { elements, controller, container } = mountBoard();
  const writeText = vi.fn().mockRejectedValueOnce(new Error("denied")).mockResolvedValueOnce(undefined);
  mockClipboard({ writeText });
  pasteEvent("keep this");
  await act(async () => { expect(shortcut("x").defaultPrevented).toBe(true); });
  expect(elements()).toHaveLength(1);
  await act(async () => { container.querySelector<HTMLButtonElement>('[aria-label="Cut selection"]')!.click(); });
  expect(elements()).toHaveLength(0);
  act(() => { controller.store.undo(); });
  expect(elements().map(elementPlainText)).toEqual(["keep this"]);
});

it("does not delete a changed object if the clipboard permission prompt resolves later", async () => {
  const { controller, elements } = mountBoard();
  let allow!: () => void;
  mockClipboard({ writeText: () => new Promise<void>(resolve => { allow = resolve; }) });
  pasteEvent("draft");
  act(() => { shortcut("x"); });
  const originalX = elements()[0].x;
  act(() => { controller.nudgeSelected(10, 0); });
  await act(async () => { allow(); });
  expect(elements()[0].x).toBe(originalX + 10);
});

it("leaves paste alone in a hidden board, in a text editor, and without editing permission", () => {
  const { container, controller, elements } = mountBoard();
  container.setAttribute("inert", "");
  expect(pasteEvent("hidden").defaultPrevented).toBe(false);
  container.removeAttribute("inert");
  act(() => controller.patchUi({ editingElementId: "editing" }));
  expect(pasteEvent("editing").defaultPrevented).toBe(false);
  act(() => controller.setCapabilities({ canEditWhiteboard: false, canControlSurface: false, canManageWhiteboard: false }));
  expect(pasteEvent("viewer").defaultPrevented).toBe(false);
  expect(elements()).toHaveLength(0);
});

it("supports pasting from the toolbar without a keyboard", async () => {
  const { container, elements } = mountBoard();
  mockClipboard({ readText: async () => "tablet" });
  await act(async () => { container.querySelector<HTMLButtonElement>('[aria-label="Paste"]')!.click(); });
  expect(elements().map(elementPlainText)).toEqual(["tablet"]);
});

it("closes the Insert menu immediately on upload, switches to Select mode, and clears select tools on switching to Pen", async () => {
  const upload = vi.fn().mockResolvedValue({ src: "whiteboards/test/assets/q16.png", width: 600, height: 150 });
  const { container, controller, elements } = mountBoard(upload);
  expect(controller.ui.tool).toBe("pen");

  // Open Insert menu and click Upload image
  const insertTrigger = container.querySelector<HTMLButtonElement>('[aria-label="Insert"]')!;
  await act(async () => { insertTrigger.click(); });
  const uploadBtn = Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.includes("Upload image"))!;
  expect(uploadBtn).toBeTruthy();
  await act(async () => { uploadBtn.click(); });

  // Insert popover must close immediately upon choosing Upload image
  const uploadBtnAfter = Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.includes("Upload image"));
  expect(uploadBtnAfter).toBeUndefined();

  // Simulate file picker completion
  const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]')!;
  const file = new File(["img"], "q16.png", { type: "image/png" });
  Object.defineProperty(fileInput, "files", { value: [file], configurable: true });
  await act(async () => { fileInput.dispatchEvent(new Event("change", { bubbles: true })); });

  // Image is inserted, selected, and tool switched to "select" with SelectionBar visible
  expect(elements()).toHaveLength(1);
  expect(controller.ui.tool).toBe("select");
  expect(controller.ui.selectedIds.has(elements()[0].id)).toBe(true);
  expect(container.querySelector('[aria-label="Delete selection"]')).not.toBeNull();

  // Switching to Pen immediately clears selection and hides SelectionBar
  await act(async () => { container.querySelector<HTMLButtonElement>('[aria-label="Pen"]')!.click(); });
  expect(controller.ui.tool).toBe("pen");
  expect(controller.ui.selectedIds.size).toBe(0);
  expect(container.querySelector('[aria-label="Delete selection"]')).toBeNull();
});

it("updates eraser and image drag in real time before lifting the pencil and hides SelectionBar while dragging", () => {
  const sendEphemeral = vi.spyOn(WhiteboardSyncClient.prototype, "sendEphemeral").mockImplementation(() => {});
  const { canvas, container, controller, pointer, elements } = mountBoard();

  // Draw a stroke first
  pointer("pointerdown", "pen", 1, 100);
  pointer("pointermove", "pen", 1, 200);
  pointer("pointerup", "pen", 1, 200);
  expect(elements()).toHaveLength(1);
  const strokeId = elements()[0].id;

  // Switch to eraser and sweep WITHOUT lifting pointer
  act(() => controller.setTool("eraser"));
  pointer("pointerdown", "pen", 2, 100);
  pointer("pointermove", "pen", 2, 160);
  // Stroke is hidden from static layer in real time BEFORE pointerup, and erase.preview is emitted!
  expect(controller.getHiddenStaticIdsForPage(controller.ui.activePageId).has(strokeId)).toBe(true);
  expect(sendEphemeral).toHaveBeenCalledWith(expect.objectContaining({
    kind: "erase.preview",
    active: true,
    elementIds: [strokeId],
  }));

  // Lifting commits deletion and clears preview
  pointer("pointerup", "pen", 2, 160);
  expect(elements()).toHaveLength(0);
  expect(sendEphemeral).toHaveBeenCalledWith(expect.objectContaining({
    kind: "erase.preview",
    active: false,
  }));

  // Insert an image and drag it with Apple Pencil while a palm touch arrives
  act(() => {
    controller.insertElements(
      [{
        id: "img_drag",
        type: "image",
        pageId: controller.ui.activePageId,
        zIndex: "a0",
        x: 100,
        y: 80,
        w: 400,
        h: 200,
        rotation: 0,
        locked: false,
        assetId: "asset_1",
        opacity: 1,
        isPageBackground: false,
      }],
      [{ id: "asset_1", src: "whiteboards/test/assets/q16.png", mimeType: "image/png", width: 400, height: 200 }],
    );
    controller.select(["img_drag"]);
  });

  // SelectionBar is visible before drag starts
  expect(container.querySelector('[aria-label="Delete selection"]')).not.toBeNull();
  expect(canvas.hasAttribute("data-wb-pen-surface")).toBe(true);

  const down = new PointerEvent("pointerdown", {
    bubbles: true, cancelable: true, pointerType: "pen", pointerId: 10, clientX: 200, clientY: 160,
  });
  act(() => { canvas.dispatchEvent(down); });
  // Palm contacts while pencil drags in select mode must not abort the drag
  const palm1 = new PointerEvent("pointerdown", {
    bubbles: true, cancelable: true, pointerType: "touch", pointerId: 11, clientX: 400, clientY: 400,
  });
  const palm2 = new PointerEvent("pointerdown", {
    bubbles: true, cancelable: true, pointerType: "touch", pointerId: 12, clientX: 460, clientY: 420,
  });
  act(() => {
    canvas.dispatchEvent(palm1);
    canvas.dispatchEvent(palm2);
  });

  const move = new PointerEvent("pointermove", {
    bubbles: true, cancelable: true, pointerType: "pen", pointerId: 10, clientX: 280, clientY: 220,
  });
  act(() => { canvas.dispatchEvent(move); });

  // Original is hidden in real time, preview is at moved coordinates, and SelectionBar is hidden during drag
  expect(controller.getHiddenStaticIdsForPage(controller.ui.activePageId).has("img_drag")).toBe(true);
  expect(controller.getPreviewOverridesForPage(controller.ui.activePageId).get("img_drag")?.x).toBeGreaterThan(100);
  expect(container.querySelector('[aria-label="Delete selection"]')).toBeNull();

  const up = new PointerEvent("pointerup", {
    bubbles: true, cancelable: true, pointerType: "pen", pointerId: 10, clientX: 280, clientY: 220,
  });
  act(() => { canvas.dispatchEvent(up); });
  expect(elements()[0].x).toBeGreaterThan(100);
  expect(container.querySelector('[aria-label="Delete selection"]')).not.toBeNull();
});

it("pans with one finger when stylus-only mode is enabled and flips SelectionBar below near the top edge", () => {
  const { canvas, container, controller } = mountBoard();
  const world = canvas.closest("[data-whiteboard-page-id]")!.parentElement!;

  // Zoom in so panning has room inside clampCamera, then enable stylus-only mode
  act(() => {
    container.querySelector<HTMLButtonElement>('[aria-label="Zoom in"]')!.click();
    controller.patchUi({ penOnlyTouch: true });
  });
  const beforePan = world.style.cssText;
  act(() => {
    canvas.dispatchEvent(new PointerEvent("pointerdown", {
      bubbles: true, cancelable: true, pointerType: "touch", pointerId: 20, clientX: 300, clientY: 300,
    }));
    canvas.dispatchEvent(new PointerEvent("pointermove", {
      bubbles: true, cancelable: true, pointerType: "touch", pointerId: 20, clientX: 220, clientY: 220,
    }));
    canvas.dispatchEvent(new PointerEvent("pointerup", {
      bubbles: true, cancelable: true, pointerType: "touch", pointerId: 20, clientX: 220, clientY: 220,
    }));
  });
  expect(world.style.cssText).not.toBe(beforePan);
  expect(Object.values(controller.document.elements)).toHaveLength(0);

  // Reset zoom and select an element right at the top of the page: SelectionBar flips below so it never covers the top toolbar
  act(() => {
    container.querySelector<HTMLButtonElement>('[title="Fit page"]')!.click();
    controller.insertElements([
      {
        id: "img_top",
        type: "image",
        pageId: controller.ui.activePageId,
        zIndex: "a0",
        x: 200,
        y: 4,
        w: 300,
        h: 120,
        rotation: 0,
        locked: false,
        assetId: "asset_top",
        opacity: 1,
        isPageBackground: false,
      },
    ], [{ id: "asset_top", src: "whiteboards/test/assets/top.png", mimeType: "image/png", width: 300, height: 120 }]);
    controller.select(["img_top"]);
  });
  const bar = container.querySelector<HTMLElement>('[data-placement]')!;
  expect(bar.dataset.placement).toBe("below");
});

it("keeps in-board copy/paste working when system clipboard access is denied, and supports typeless pasted images and PDF drops", async () => {
  const upload = vi.fn().mockResolvedValue({ src: "whiteboards/test/assets/pasted.png", width: 200, height: 100 });
  const onImportPdfFile = vi.fn();
  const { container, elements } = mountBoard(upload, onImportPdfFile);

  // Copy works in-board even when navigator.clipboard rejects
  mockClipboard({
    writeText: vi.fn().mockRejectedValue(new Error("denied")),
    readText: vi.fn().mockRejectedValue(new Error("denied")),
  });
  pasteEvent("local note");
  expect(elements()).toHaveLength(1);
  await act(async () => { shortcut("c"); });
  await act(async () => { container.querySelector<HTMLButtonElement>('[aria-label="Paste"]')!.click(); });
  expect(elements()).toHaveLength(2);

  // Pasting a typeless image blob never produces "pasted-image.undefined"
  const typeless = new File(["pixels"], "clip.png", { type: "" });
  await act(async () => { pasteEvent("", typeless); });
  expect(upload).toHaveBeenCalledWith(typeless, "pasted-image.png");

  // Dropping a PDF triggers onImportPdfFile instead of silently ignoring it
  const pdf = new File(["%PDF-1.4"], "worksheet.pdf", { type: "application/pdf" });
  const stage = container.querySelector<HTMLDivElement>("[data-orbmeet-whiteboard-canvas]")!.firstElementChild!.firstElementChild!;
  const dropEvent = new Event("drop", { bubbles: true, cancelable: true });
  Object.defineProperty(dropEvent, "dataTransfer", { value: { files: [pdf], types: ["Files"] } });
  act(() => { stage.dispatchEvent(dropEvent); });
  expect(onImportPdfFile).toHaveBeenCalledWith(pdf);
});
