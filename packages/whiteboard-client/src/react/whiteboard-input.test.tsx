// @vitest-environment jsdom
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { createEmptyBoardDocument, createPageRecord, elementPlainText } from "@orbmeet/whiteboard-core/document";
import { plainTextToRichText } from "@orbmeet/whiteboard-core/math";
import { WhiteboardSyncClient } from "../engine/sync-client.ts";
import { SyncedWhiteboard, type SyncedWhiteboardHandle, type SyncedWhiteboardProps } from "./synced-whiteboard.tsx";

let root: Root;
let mountedContainer: HTMLDivElement | null = null;
afterEach(() => {
  act(() => root.unmount());
  mountedContainer?.remove();
  mountedContainer = null;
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
  document.body.appendChild(container);
  mountedContainer = container;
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

it("keeps focus in newly placed text and table editors without mousedown stealing focus to the board root", () => {
  const { canvas, container, controller, pointer, elements } = mountBoard();

  // Text tool: pointerdown prevents the follow-up mousedown (and any fallback mousedown is also prevented)
  // so `.om-wb-root` never steals focus and discards the newly created text box before the user types.
  act(() => controller.setTool("text"));
  const textDown = pointer("pointerdown", "mouse", 1, 150);
  expect(textDown.defaultPrevented).toBe(true);
  const textMouseDown = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, clientX: 150, clientY: 100 });
  act(() => { canvas.dispatchEvent(textMouseDown); });
  expect(textMouseDown.defaultPrevented).toBe(true);

  const textarea = container.querySelector<HTMLTextAreaElement>("textarea.om-wb-text-editor")!;
  expect(textarea).toBeTruthy();
  expect(document.activeElement).toBe(textarea);
  expect(elements()).toHaveLength(1);

  // Clicking outer padding of the active RichTextBlock must not let stage capture or mousedown steal focus
  const editorBox = textarea.closest<HTMLElement>("[data-wb-editor-ui='true']")!;
  expect(editorBox).toBeTruthy();
  const padPointerDown = new PointerEvent("pointerdown", { bubbles: true, cancelable: true, pointerType: "mouse", pointerId: 2 });
  const padMouseDown = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 });
  act(() => {
    editorBox.dispatchEvent(padPointerDown);
    editorBox.dispatchEvent(padMouseDown);
  });
  expect(padMouseDown.defaultPrevented).toBe(true);
  expect(document.activeElement).toBe(textarea);

  // Clicking blank canvas still blurs and discards the untouched empty text box
  pointer("pointerdown", "mouse", 3, 500);
  expect(controller.ui.editingElementId).toBeNull();
  expect(elements()).toHaveLength(0);

  // Table insertion: clicking Table focuses cell (0,0) and cell padding / toolbar button mousedowns preventDefault (Safari/iPad)
  const tableBtn = container.querySelector<HTMLButtonElement>('[aria-label="Table"]')!;
  act(() => { tableBtn.click(); });

  const cellInputs = container.querySelectorAll<HTMLInputElement>("table input");
  expect(cellInputs).toHaveLength(9);
  expect(document.activeElement).toBe(cellInputs[0]);

  const secondCell = cellInputs[1].closest("td")!;
  const cellPadDown = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 });
  act(() => { secondCell.dispatchEvent(cellPadDown); });
  expect(cellPadDown.defaultPrevented).toBe(true);
  expect(document.activeElement).toBe(cellInputs[1]);
  expect(controller.ui.editingElementId).not.toBeNull();
});

it("inserts a table immediately when clicking the Table toolbar button and focuses the first cell", () => {
  const { container, controller, elements } = mountBoard();
  const tableBtn = container.querySelector<HTMLButtonElement>('[aria-label="Table"]')!;

  act(() => { tableBtn.click(); });
  expect(elements()).toHaveLength(1);
  expect(elements()[0].type).toBe("table");
  expect(controller.ui.tool).toBe("select");
  expect(controller.ui.editingElementId).toBe(elements()[0].id);
  const firstInput = container.querySelector<HTMLInputElement>("table input")!;
  expect(firstInput).toBeTruthy();
  expect(document.activeElement).toBe(firstInput);

  // Clicking Table a second time inserts another table staggered from the first
  const firstPos = { x: elements()[0].x, y: elements()[0].y };
  act(() => { tableBtn.click(); });
  expect(elements()).toHaveLength(2);
  expect(elements()[1].x !== firstPos.x || elements()[1].y !== firstPos.y).toBe(true);
});

it("composes page background from independent Light/Dark tone and 4 pattern choices", async () => {
  const { container, controller } = mountBoard();
  const bgTrigger = container.querySelector<HTMLButtonElement>('[aria-label="Page background"]')!;
  await act(async () => { bgTrigger.click(); });

  const findBtn = (text: string) =>
    Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent?.trim() === text)!;

  expect(controller.document.pages[0].background).toBe("white");

  await act(async () => { findBtn("Dots").click(); });
  expect(controller.document.pages[0].background).toBe("white-dots");

  // Switching to Dark preserves the Dots pattern
  await act(async () => { findBtn("Dark").click(); });
  expect(controller.document.pages[0].background).toBe("dark-dots");

  // Switching pattern to Grid preserves Dark tone
  await act(async () => { findBtn("Grid").click(); });
  expect(controller.document.pages[0].background).toBe("dark-grid");

  // Switching back to Light preserves Grid pattern
  await act(async () => { findBtn("Light").click(); });
  expect(controller.document.pages[0].background).toBe("white-grid");
});

it("drags large/sparse multi-selections from empty space inside bounds, hides table toolbar when multi-selected, and keeps hover move cursor", () => {
  const { canvas, container, controller } = mountBoard();
  const pageId = controller.ui.activePageId;

  // Insert two widely separated shapes + a plain 3x3 table
  act(() => {
    controller.insertElements([
      {
        id: "box_left",
        type: "shape",
        kind: "rect",
        pageId,
        zIndex: "a0",
        x: 60,
        y: 60,
        w: 80,
        h: 60,
        rotation: 0,
        locked: false,
        strokeColor: "#111827",
        fillColor: "#ffffff",
        strokeWidth: 2,
        dash: "solid",
        opacity: 1,
      },
      {
        id: "box_right",
        type: "shape",
        kind: "rect",
        pageId,
        zIndex: "a1",
        x: 500,
        y: 300,
        w: 80,
        h: 60,
        rotation: 0,
        locked: false,
        strokeColor: "#111827",
        fillColor: "#ffffff",
        strokeWidth: 2,
        dash: "solid",
        opacity: 1,
      },
    ]);
  });

  // Insert a table via toolbar and check plain empty 3x3 header starter
  const tableBtn = container.querySelector<HTMLButtonElement>('[aria-label="Table"]')!;
  act(() => { tableBtn.click(); });
  const tbl = Object.values(controller.document.elements).find((e) => e.type === "table")!;
  expect(tbl.type === "table" && tbl.headerRow).toBe(true);
  expect(tbl.type === "table" && tbl.cells).toEqual([
    ["", "", ""],
    ["", "", ""],
    ["", "", ""],
  ]);

  // Safari/iPad toolbar button mousedown prevents default so edit mode doesn't blur before click
  const addRowBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent === "+Row")!;
  expect(addRowBtn).toBeTruthy();
  const btnMouseDown = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 });
  act(() => { addRowBtn.dispatchEvent(btnMouseDown); });
  expect(btnMouseDown.defaultPrevented).toBe(true);

  // Typing in cell (0,0) buffers locally and commits as one op on Enter/blur
  const firstInput = container.querySelector<HTMLInputElement>("table input")!;
  act(() => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(firstInput, "Heading");
    firstInput.dispatchEvent(new Event("input", { bubbles: true }));
    firstInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  });
  const tblAfterEdit = controller.document.elements[tbl.id];
  expect(tblAfterEdit?.type === "table" && tblAfterEdit.cells[0][0]).toBe("Heading");

  // Select both boxes + table -> table toolbar MUST be hidden during multi-selection
  act(() => { controller.select(["box_left", "box_right", tbl.id]); });
  const addRowDuringMulti = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent === "+Row");
  expect(addRowDuringMulti).toBeUndefined();

  // Select only the two sparse boxes: empty whitespace at page (300, 200) -> clientX=250, clientY=237 (1000x800 rect over 1200x675 page)
  act(() => { controller.select(["box_left", "box_right"]); });
  const pageToClient = (px: number, py: number) => ({
    clientX: (px / 1200) * 1000,
    clientY: (py / 675) * 800,
  });

  // Hovering empty space inside multi-selection bounds switches cursor to "move"
  const midClient = pageToClient(300, 200);
  act(() => {
    canvas.dispatchEvent(new PointerEvent("pointermove", {
      bubbles: true, cancelable: true, pointerType: "mouse", pointerId: 30, ...midClient,
    }));
  });
  expect(canvas.style.cssText).toContain("move");

  // Click without moving in empty space inside multi-selection bounds keeps selection intact (no crash / no collapse)
  act(() => {
    canvas.dispatchEvent(new PointerEvent("pointerdown", {
      bubbles: true, cancelable: true, pointerType: "mouse", pointerId: 31, button: 0, ...midClient,
    }));
    canvas.dispatchEvent(new PointerEvent("pointerup", {
      bubbles: true, cancelable: true, pointerType: "mouse", pointerId: 31, button: 0, ...midClient,
    }));
  });
  expect(controller.ui.selectedIds.size).toBe(2);

  // Drag from empty space inside multi-selection bounds moves BOTH boxes together!
  const endClient = pageToClient(420, 260);
  act(() => {
    canvas.dispatchEvent(new PointerEvent("pointerdown", {
      bubbles: true, cancelable: true, pointerType: "mouse", pointerId: 32, button: 0, ...midClient,
    }));
    canvas.dispatchEvent(new PointerEvent("pointermove", {
      bubbles: true, cancelable: true, pointerType: "mouse", pointerId: 32, button: 0, ...endClient,
    }));
    canvas.dispatchEvent(new PointerEvent("pointerup", {
      bubbles: true, cancelable: true, pointerType: "mouse", pointerId: 32, button: 0, ...endClient,
    }));
  });
  expect(controller.document.elements.box_left.x).toBeCloseTo(180, 0);
  expect(controller.document.elements.box_right.x).toBeCloseTo(620, 0);
  expect(controller.document.elements.box_left.y).toBeCloseTo(120, 0);
});

it("avoids ghost selection after empty-text blur dismissal (r3 #1) and simplifies dense drawn strokes", () => {
  const { canvas, controller, pointer, elements } = mountBoard();

  // Place an empty text box
  act(() => controller.setTool("text"));
  pointer("pointerdown", "mouse", 40, 200);
  expect(elements()).toHaveLength(1);
  const emptyId = elements()[0].id;

  // Start marquee drag across where the empty text box sat; blurring discards it before pointerup
  act(() => {
    canvas.dispatchEvent(new PointerEvent("pointerdown", {
      bubbles: true, cancelable: true, pointerType: "mouse", pointerId: 41, button: 0, clientX: 50, clientY: 50,
    }));
    // Simulate blur dismissal occurring during gesture
    controller.discardUntouchedElement(emptyId);
    canvas.dispatchEvent(new PointerEvent("pointermove", {
      bubbles: true, cancelable: true, pointerType: "mouse", pointerId: 41, button: 0, clientX: 400, clientY: 250,
    }));
    canvas.dispatchEvent(new PointerEvent("pointerup", {
      bubbles: true, cancelable: true, pointerType: "mouse", pointerId: 41, button: 0, clientX: 400, clientY: 250,
    }));
  });
  expect(controller.ui.selectedIds.has(emptyId)).toBe(false);
  expect(elements()).toHaveLength(0);

  // Pen stroke commits the exact captured points (no destructive RDP post-processing rewrite on lift)
  act(() => controller.setTool("pen"));
  act(() => {
    canvas.dispatchEvent(new PointerEvent("pointerdown", {
      bubbles: true, cancelable: true, pointerType: "pen", pointerId: 50, clientX: 100, clientY: 100,
    }));
    for (let x = 105; x <= 400; x += 5) {
      canvas.dispatchEvent(new PointerEvent("pointermove", {
        bubbles: true, cancelable: true, pointerType: "pen", pointerId: 50, clientX: x, clientY: 100,
      }));
    }
    canvas.dispatchEvent(new PointerEvent("pointerup", {
      bubbles: true, cancelable: true, pointerType: "pen", pointerId: 50, clientX: 400, clientY: 100,
    }));
  });
  expect(elements()).toHaveLength(1);
  const stroke = elements()[0];
  expect(stroke.type === "stroke" && stroke.points.length).toBe(61);
});

it("commits dirty text & shape-label drafts on tool switch, discards on document-reset, and auto-grows/shrinks text height", () => {
  const { canvas, container, controller, pointer, elements } = mountBoard();

  // 1. Place a text box, type multi-line text, mock scrollHeight grow (180), then switch to Pen tool -> MUST commit text + height!
  act(() => controller.setTool("text"));
  pointer("pointerdown", "mouse", 60, 150);
  const textarea = container.querySelector<HTMLTextAreaElement>("textarea.om-wb-text-editor")!;
  expect(textarea).toBeTruthy();

  let mockScrollHeight = 180;
  Object.defineProperty(textarea, "scrollHeight", { get: () => mockScrollHeight, configurable: true });

  const setTextareaVal = (el: HTMLTextAreaElement, value: string) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    setter.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  };

  act(() => { setTextareaVal(textarea, "Line 1\nLine 2\nLine 3\nLine 4"); });
  // Switch tool to Pen (triggers reset("tool-change")) -> MUST commit dirty draft AND grown height!
  act(() => { controller.setTool("pen"); });

  expect(elements()).toHaveLength(1);
  const txtId = elements()[0].id;
  expect(elementPlainText(controller.document.elements[txtId])).toBe("Line 1\nLine 2\nLine 3\nLine 4");
  expect(controller.document.elements[txtId].h).toBe(180);

  // 2. Re-open text box, shorten text so scrollHeight shrinks to 44, switch tool -> MUST shrink back down!
  act(() => { controller.patchUi({ tool: "select", selectedIds: new Set([txtId]), editingElementId: txtId }); });
  const textarea2 = container.querySelector<HTMLTextAreaElement>("textarea.om-wb-text-editor")!;
  mockScrollHeight = 44;
  Object.defineProperty(textarea2, "scrollHeight", { get: () => mockScrollHeight, configurable: true });
  act(() => { setTextareaVal(textarea2, "Short"); });
  act(() => { controller.setTool("pen"); });
  expect(elementPlainText(controller.document.elements[txtId])).toBe("Short");
  expect(controller.document.elements[txtId].h).toBe(44);

  // 3. Re-open text box, type unsaved text, then trigger document-reset -> MUST discard unsaved draft!
  act(() => { controller.patchUi({ tool: "select", selectedIds: new Set([txtId]), editingElementId: txtId }); });
  const textarea3 = container.querySelector<HTMLTextAreaElement>("textarea.om-wb-text-editor")!;
  act(() => { setTextareaVal(textarea3, "Should be discarded on restore"); });
  act(() => {
    controller.notifyDocumentReset();
    controller.patchUi({ editingElementId: null });
  });
  expect(elementPlainText(controller.document.elements[txtId])).toBe("Short");

  // 4. InlineShapeLabelEditor: commits on tool switch, discards on document-reset
  act(() => {
    controller.insertElements([{
      id: "sticky_1",
      type: "shape",
      kind: "sticky",
      pageId: controller.ui.activePageId,
      zIndex: "a2",
      x: 300,
      y: 120,
      w: 200,
      h: 180,
      rotation: 0,
      locked: false,
      strokeColor: "#ca8a04",
      fillColor: "#fef08a",
      strokeWidth: 1.5,
      dash: "solid",
      opacity: 1,
      label: plainTextToRichText("Initial"),
    }]);
    controller.patchUi({ tool: "select", selectedIds: new Set(["sticky_1"]), editingElementId: "sticky_1" });
  });
  const shapeInput = container.querySelector<HTMLTextAreaElement>("[data-wb-editor-ui='true'] textarea")!;
  act(() => { setTextareaVal(shapeInput, "Updated via tool switch"); });
  act(() => { controller.setTool("pen"); });
  expect(elementPlainText(controller.document.elements.sticky_1)).toBe("Updated via tool switch");

  act(() => { controller.patchUi({ tool: "select", selectedIds: new Set(["sticky_1"]), editingElementId: "sticky_1" }); });
  const shapeInput2 = container.querySelector<HTMLTextAreaElement>("[data-wb-editor-ui='true'] textarea")!;
  act(() => { setTextareaVal(shapeInput2, "Discarded on restore"); });
  act(() => {
    controller.notifyDocumentReset();
    controller.patchUi({ editingElementId: null });
  });
  expect(elementPlainText(controller.document.elements.sticky_1)).toBe("Updated via tool switch");
  void canvas;
});

it("buffers single-cell table edits into one undo step, preserves concurrent peer edits to other cells, and captures fast pen pointerup", () => {
  const { canvas, container, controller, elements } = mountBoard();

  // 1. Insert table and confirm it on the server, then type "Hello" letter-by-letter into cell (0,0)
  act(() => { container.querySelector<HTMLButtonElement>('[aria-label="Table"]')!.click(); });
  const tbl = elements().find((e) => e.type === "table")!;
  act(() => {
    const createOp = controller.store.getPendingOps()[0];
    expect(controller.store.applyRemoteOp(1, "anon", createOp.op, createOp.clientOpId)).toBe(true);
  });
  const inputs = () => container.querySelectorAll<HTMLInputElement>("table input");
  const setInputVal = (el: HTMLInputElement, value: string) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  };

  const tblCells = () => {
    const el = controller.document.elements[tbl.id];
    return el?.type === "table" ? el.cells : null;
  };
  for (const prefix of ["H", "He", "Hel", "Hell", "Hello"]) {
    act(() => { setInputVal(inputs()[0], prefix); });
  }
  // Still buffered locally — document not mutated on every keystroke!
  expect(tblCells()?.[0][0]).toBe("");

  // Meanwhile, a remote peer edits cell (0,1) -> shows up live without clobbering (0,0) draft!
  act(() => {
    expect(controller.store.applyRemoteOp(2, "bob", {
      op: "table.cell",
      elementId: tbl.id,
      row: 0,
      column: 1,
      value: "Peer cell",
    })).toBe(true);
  });
  expect(inputs()[0].value).toBe("Hello");
  expect(inputs()[1].value).toBe("Peer cell");

  // Commit cell (0,0) on Enter -> emits ONE op so ONE Undo clears the entire word "Hello" while keeping Bob's cell!
  act(() => {
    inputs()[0].dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  });
  expect(tblCells()?.[0]).toEqual(["Hello", "Peer cell", ""]);
  act(() => {
    const cellOp = controller.store.getPendingOps()[0];
    expect(controller.store.applyRemoteOp(3, "anon", cellOp.op, cellOp.clientOpId)).toBe(true);
  });
  act(() => { controller.store.undo(); });
  expect(tblCells()?.[0]).toEqual(["", "Peer cell", ""]);

  // 2. Fast pen flick: pointerdown at x=100 -> pointerup at x=350 with NO pointermove -> full stroke (not 1px dot!)
  act(() => controller.setTool("pen"));
  act(() => {
    canvas.dispatchEvent(new PointerEvent("pointerdown", {
      bubbles: true, cancelable: true, pointerType: "pen", pointerId: 77, clientX: 100, clientY: 120,
    }));
    canvas.dispatchEvent(new PointerEvent("pointerup", {
      bubbles: true, cancelable: true, pointerType: "pen", pointerId: 77, clientX: 350, clientY: 220,
    }));
  });
  const stroke = elements().find((e) => e.type === "stroke")!;
  expect(stroke).toBeDefined();
  expect(stroke.w).toBeGreaterThan(200);
  expect(stroke.h).toBeGreaterThan(50);
});

it("invalidates stale presenter spot on unfollowed page change for rejoinFollow and flushes typed deferredFollow after gestures", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    disconnect() {}
  });
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);

  const sockets: Array<{
    readyState: number;
    onopen?: () => void;
    onmessage?: (ev: { data: string }) => void;
    close: () => void;
    send: (data: string) => void;
  }> = [];
  class FakeWS {
    static readonly OPEN = 1;
    static readonly CONNECTING = 0;
    readyState = 1;
    bufferedAmount = 0;
    onopen?: () => void;
    onmessage?: (ev: { data: string }) => void;
    send() {}
    close() { this.readyState = 3; }
    constructor() { sockets.push(this); }
  }
  vi.stubGlobal("WebSocket", FakeWS);

  const followerToken = `h.${btoa(JSON.stringify({
    sub: "student_1",
    name: "Student",
    capabilities: { canEditWhiteboard: true, canControlSurface: false, canManageWhiteboard: false },
  })).replace(/=/g, "")}.s`;

  const container = document.createElement("div");
  document.body.appendChild(container);
  mountedContainer = container;
  const ref = createRef<SyncedWhiteboardHandle>();
  root = createRoot(container);
  act(() => {
    root.render(
      <SyncedWhiteboard
        ref={ref}
        whiteboardUrl="https://app.test"
        token={followerToken}
        presents={true}
      />,
    );
  });

  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });

  const initialDoc = createEmptyBoardDocument("page_1");
  initialDoc.pages.push(createPageRecord({ id: "page_2", name: "Page 2" }));
  initialDoc.nav = { pageId: "page_1", presenterId: "host_1", roam: false };

  act(() => {
    sockets[0].onopen?.();
    sockets[0].onmessage?.({
      data: JSON.stringify({
        type: "welcome",
        seq: 1,
        documentEpoch: 1,
        document: initialDoc,
        capabilities: { canEditWhiteboard: true, canControlSurface: false, canManageWhiteboard: false },
        roomState: { roomSizeBytes: 0, roomSizeLimitBytes: 20_000_000, roomSizeExceeded: false },
      }),
    });
  });

  const { controller } = ref.current!;
  expect(controller.ui.activePageId).toBe("page_1");

  // 1. Presenter sends spotlight on page 1
  act(() => {
    sockets[0].onmessage?.({
      data: JSON.stringify({
        type: "ephemeral",
        sessionId: "host_sess",
        userId: "host_1",
        userName: "Host",
        event: { kind: "presenter.view", pageId: "page_1", focus: { x: 400, y: 300 } },
      }),
    });
  });

  // 2. Follower unfollows while on page 1, then presenter navigates to page 2 (no new spotlight yet!)
  act(() => { controller.patchUi({ following: false }); });
  act(() => {
    sockets[0].onmessage?.({
      data: JSON.stringify({
        type: "op",
        seq: 2,
        actorId: "host_1",
        op: { op: "nav.set", pageId: "page_2", presenterId: "host_1" },
      }),
    });
  });
  expect(controller.ui.activePageId).toBe("page_1");

  // 3. Follower clicks Rejoin Follow -> MUST jump to page 2 (NOT stay stuck on stale page 1 spot!)
  const followBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
    (b) => b.textContent?.includes("Follow"),
  );
  expect(followBtn).toBeTruthy();
  act(() => { followBtn!.click(); });
  expect(controller.ui.following).toBe(true);
  expect(controller.ui.activePageId).toBe("page_2");

  // 4. Follower begins a pen gesture on page 2 while presenter switches back to page 1
  const page2Canvas = container.querySelector<HTMLCanvasElement>('[data-whiteboard-page-id="page_2"] canvas[data-wb-ink]')!;
  page2Canvas.setPointerCapture = vi.fn();
  page2Canvas.hasPointerCapture = () => false;
  page2Canvas.getBoundingClientRect = () => new DOMRect(0, 0, 1000, 800);
  act(() => {
    page2Canvas.dispatchEvent(new PointerEvent("pointerdown", {
      bubbles: true, cancelable: true, pointerType: "pen", pointerId: 88, clientX: 120, clientY: 120,
    }));
  });
  act(() => {
    sockets[0].onmessage?.({
      data: JSON.stringify({
        type: "op",
        seq: 3,
        actorId: "host_1",
        op: { op: "nav.set", pageId: "page_1", presenterId: "host_1" },
      }),
    });
  });
  // Still on page 2 during active gesture (deferred!)
  expect(controller.ui.activePageId).toBe("page_2");

  // Lifting pen flushes deferred follow with `{ pageId: "page_1", frameAlways: true }` -> jumps to page 1!
  act(() => {
    page2Canvas.dispatchEvent(new PointerEvent("pointerup", {
      bubbles: true, cancelable: true, pointerType: "pen", pointerId: 88, clientX: 160, clientY: 160,
    }));
  });
  expect(controller.ui.activePageId).toBe("page_1");
});
