// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { createShapeId, type TLShapeId } from "tldraw";
import { boardWithPages } from "../pages/test-board";
import { registerPageFrameProtection } from "../shapes/page/protect-page-frames";
import { registerOrphanShapeGuard } from "./orphan-shape-guard";

describe("orphan shape guard", () => {
  it("does not bring back a stroke whose page was deleted when the stroke is redone", () => {
    const { editor, navigator, pages } = boardWithPages(3);
    registerPageFrameProtection(editor);
    registerOrphanShapeGuard(editor);
    const stroke = createShapeId("stroke");
    editor.markHistoryStoppingPoint("draw");
    editor.createShape({ id: stroke, type: "geo", parentId: pages[2].id, x: 50, y: 50, props: { w: 100, h: 100 } });

    navigator.commitDeletePage(pages[2].id);
    editor.undo();
    editor.redo();

    expect(editor.getShape(stroke)).toBeUndefined();
    expect(editor.getCurrentPageShapes().every((shape) => shape.parentId === editor.getCurrentPageId() || editor.getShape(shape.parentId as TLShapeId))).toBe(true);
  });

  it("keeps children restored together with their group", () => {
    const { editor, pages } = boardWithPages(1);
    registerOrphanShapeGuard(editor);
    const a = createShapeId("a");
    const b = createShapeId("b");
    editor.createShape({ id: a, type: "geo", parentId: pages[0].id, x: 50, y: 50, props: { w: 50, h: 50 } });
    editor.createShape({ id: b, type: "geo", parentId: pages[0].id, x: 150, y: 50, props: { w: 50, h: 50 } });
    editor.groupShapes([a, b]);
    const group = editor.getShape(a)!.parentId as TLShapeId;
    editor.markHistoryStoppingPoint("delete");
    editor.deleteShapes([group]);
    expect(editor.getShape(a)).toBeUndefined();

    editor.undo();

    expect(editor.getShape(group)).toBeDefined();
    expect(editor.getShape(a)?.parentId).toBe(group);
    expect(editor.getShape(b)?.parentId).toBe(group);
  });
});
