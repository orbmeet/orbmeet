// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { createShapeId, type TLShapeId } from "tldraw";
import { boardWithPages } from "../pages/test-board";
import { reparentOrphanedShapes } from "./shape-parenting";

describe("reparentOrphanedShapes", () => {
  it("leaves a group on a page whole", () => {
    const { editor, navigator, pages } = boardWithPages(1);
    const a = createShapeId("a");
    const b = createShapeId("b");
    editor.createShape({ id: a, type: "geo", parentId: pages[0].id, x: 50, y: 50, props: { w: 50, h: 50 } });
    editor.createShape({ id: b, type: "geo", parentId: pages[0].id, x: 150, y: 50, props: { w: 50, h: 50 } });
    editor.groupShapes([a, b]);
    const group = editor.getShape(a)!.parentId as TLShapeId;

    reparentOrphanedShapes(editor, () => navigator.pageManager);

    expect(editor.getShape(group)?.type).toBe("group");
    expect(editor.getShape(a)?.parentId).toBe(group);
    expect(editor.getShape(b)?.parentId).toBe(group);
  });

  it("moves a loose group onto the page under it, children and all", () => {
    const { editor, navigator, pages } = boardWithPages(1);
    const a = createShapeId("a");
    const b = createShapeId("b");
    const canvas = editor.getCurrentPageId();
    editor.createShape({ id: a, type: "geo", parentId: canvas, x: 50, y: 50, props: { w: 50, h: 50 } });
    editor.createShape({ id: b, type: "geo", parentId: canvas, x: 150, y: 50, props: { w: 50, h: 50 } });
    editor.groupShapes([a, b]);
    const group = editor.getShape(a)!.parentId as TLShapeId;

    reparentOrphanedShapes(editor, () => navigator.pageManager);

    expect(editor.getShape(group)?.parentId).toBe(pages[0].id);
    expect(editor.getShape(a)?.parentId).toBe(group);
  });
});
