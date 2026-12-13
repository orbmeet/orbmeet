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

function mountBoard(uploadImage?: SyncedWhiteboardProps["uploadImage"]) {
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
  act(() => root.render(<SyncedWhiteboard ref={ref} token="" whiteboardUrl="" uploadImage={uploadImage} />));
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
  Object.defineProperty(event, "clipboardData", {
    value: {
      items: image ? [{ type: image.type, getAsFile: () => image }] : [],
      files: image ? [image] : [],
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
