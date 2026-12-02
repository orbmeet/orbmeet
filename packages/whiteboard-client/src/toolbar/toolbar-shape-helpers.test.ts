import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Editor, TLParentId, TLShape, TLShapeId } from "tldraw";
import {
  DEFAULT_CODE_HEIGHT,
  DEFAULT_CODE_WIDTH,
  CODE_SHAPE_TYPE,
} from "@orbmeet/whiteboard-core/code-shape-schema";
import { WHITEBOARD_PAGE_SHAPE_TYPE } from "@orbmeet/whiteboard-core/page-shape-schema";
import {
  DEFAULT_TABLE_HEIGHT,
  DEFAULT_TABLE_WIDTH,
  TABLE_SHAPE_TYPE,
} from "@orbmeet/whiteboard-core/table-shape-schema";
import { registerShapeParentingSideEffect } from "../editor/shape-parenting";
import { PageManager } from "../pages/page-manager";
import {
  createCenteredCodeShape,
  createCenteredTableShape,
} from "./toolbar-shape-helpers";

type FakeShape = {
  id: TLShapeId;
  type: TLShape["type"];
  parentId: TLParentId;
  x: number;
  y: number;
  props: Record<string, unknown>;
};

class FakeBoardEditor {
  private readonly pageId = "page:page" as TLParentId;
  private readonly shapes = new Map<TLShapeId, FakeShape>();
  isDisposed = false;
  afterCreateHandler:
    | ((shape: FakeShape, source: "user" | "remote" | "system") => void)
    | null = null;
  editingShapeId: TLShapeId | null = null;
  selectedIds: TLShapeId[] = [];
  currentTool = "select";

  readonly inputs = {
    getIsPointing: () => false,
    getIsDragging: () => false,
  };

  readonly sideEffects = {
    registerAfterCreateHandler: (
      _type: "shape",
      handler: (shape: FakeShape, source: "user" | "remote" | "system") => void,
    ) => {
      this.afterCreateHandler = handler;
      return vi.fn();
    },
    registerAfterChangeHandler: () => vi.fn(),
  };

  getCurrentPageId() {
    return this.pageId;
  }

  getCurrentPageShapes() {
    return Array.from(this.shapes.values());
  }

  getShape(id: TLParentId) {
    return this.shapes.get(id as TLShapeId) ?? null;
  }

  getViewportPageBounds() {
    return { center: { x: 800, y: 450 } };
  }

  createShape(shape: FakeShape) {
    this.shapes.set(shape.id, shape);
    this.afterCreateHandler?.(shape, "user");
  }

  setCurrentTool(tool: string) {
    this.currentTool = tool;
  }

  setSelectedShapes(ids: TLShapeId[]) {
    this.selectedIds = ids;
  }

  setEditingShape(id: TLShapeId | null) {
    this.editingShapeId = id;
  }

  getShapePageBounds(shapeOrId: TLShapeId | FakeShape) {
    const shape =
      typeof shapeOrId === "string" ? this.shapes.get(shapeOrId) : shapeOrId;
    if (!shape) return null;

    const parent =
      shape.parentId !== this.pageId ? this.shapes.get(shape.parentId as TLShapeId) : null;
    const minX = shape.x + (parent?.x ?? 0);
    const minY = shape.y + (parent?.y ?? 0);
    const w = Number(shape.props.w ?? 100);
    const h = Number(shape.props.h ?? 100);
    const maxX = minX + w;
    const maxY = minY + h;

    return {
      minX,
      minY,
      maxX,
      maxY,
      width: w,
      height: h,
      center: { x: minX + w / 2, y: minY + h / 2 },
      containsPoint: (pt: { x: number; y: number }) =>
        pt.x >= minX && pt.x <= maxX && pt.y >= minY && pt.y <= maxY,
    };
  }

  reparentShapes(ids: TLShapeId[], frameId: TLShapeId) {
    for (const id of ids) {
      const current = this.shapes.get(id);
      if (!current) continue;
      this.shapes.set(id, { ...current, parentId: frameId });
    }
  }

  deleteShapes(ids: TLShapeId[]) {
    for (const id of ids) {
      this.shapes.delete(id);
    }
  }
}

describe("toolbar-shape-helpers", () => {
  beforeEach(() => {
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("parents Table and Code cells to page 1 and clamps them inside bounds when viewport center is below page 1", () => {
    const editor = new FakeBoardEditor();
    const page1Id = "shape:page-1" as TLShapeId;

    editor.createShape({
      id: page1Id,
      type: WHITEBOARD_PAGE_SHAPE_TYPE,
      parentId: editor.getCurrentPageId(),
      x: 0,
      y: 0,
      props: { w: 1600, h: 900, name: "Page 1" },
    });

    const pageManager = new PageManager(editor as unknown as Editor, {
      width: 1600,
      height: 900,
      spacing: 100,
    });
    const cleanup = registerShapeParentingSideEffect(
      editor as unknown as Editor,
      () => pageManager,
    );

    // Portrait phone / zoomed-out desktop: page 1 is pinned at top so visible center sits at y > 900.
    const centerBelowPage = () => ({ x: 800, y: 1200 });

    createCenteredTableShape(editor as unknown as Editor, centerBelowPage);
    createCenteredCodeShape(editor as unknown as Editor, centerBelowPage);

    const shapes = editor.getCurrentPageShapes();
    const table = shapes.find((s) => s.type === TABLE_SHAPE_TYPE);
    const code = shapes.find((s) => s.type === CODE_SHAPE_TYPE);

    expect(table).toBeDefined();
    expect(table?.parentId).toBe(page1Id);
    expect(table!.x).toBeGreaterThanOrEqual(0);
    expect(table!.x + DEFAULT_TABLE_WIDTH).toBeLessThanOrEqual(1600);
    expect(table!.y).toBeGreaterThanOrEqual(0);
    expect(table!.y + DEFAULT_TABLE_HEIGHT).toBeLessThanOrEqual(900);

    expect(code).toBeDefined();
    expect(code?.parentId).toBe(page1Id);
    expect(code!.x).toBeGreaterThanOrEqual(0);
    expect(code!.x + DEFAULT_CODE_WIDTH).toBeLessThanOrEqual(1600);
    expect(code!.y).toBeGreaterThanOrEqual(0);
    expect(code!.y + DEFAULT_CODE_HEIGHT).toBeLessThanOrEqual(900);

    cleanup();
  });

  it("falls back to the nearest page frame on a multi-page board", () => {
    const editor = new FakeBoardEditor();
    const page1Id = "shape:page-1" as TLShapeId;
    const page2Id = "shape:page-2" as TLShapeId;

    editor.createShape({
      id: page1Id,
      type: WHITEBOARD_PAGE_SHAPE_TYPE,
      parentId: editor.getCurrentPageId(),
      x: 0,
      y: 0,
      props: { w: 1600, h: 900, name: "Page 1" },
    });
    editor.createShape({
      id: page2Id,
      type: WHITEBOARD_PAGE_SHAPE_TYPE,
      parentId: editor.getCurrentPageId(),
      x: 0,
      y: 1000,
      props: { w: 1600, h: 900, name: "Page 2" },
    });

    createCenteredTableShape(editor as unknown as Editor, () => ({ x: 800, y: 2300 }));
    const table = editor.getCurrentPageShapes().find((s) => s.type === TABLE_SHAPE_TYPE);

    expect(table?.parentId).toBe(page2Id);
    expect(table!.y + DEFAULT_TABLE_HEIGHT).toBeLessThanOrEqual(900);
  });
});
