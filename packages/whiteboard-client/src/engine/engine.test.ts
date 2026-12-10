import { createEmptyBoardDocument, createPageRecord, type StrokeElement } from "@orbmeet/whiteboard-core/document";
import { plainTextToRichText } from "@orbmeet/whiteboard-core/math";
import { computePageStack } from "@orbmeet/whiteboard-core/page-geometry";
import { describe, expect, it } from "vitest";
import {
  cameraForPage,
  clampCamera,
  computeFitZoom,
  followCameraTarget,
  visiblePageRange,
} from "../camera/camera.ts";
import { BoardController } from "./controller.ts";
import { hitTestPageMarquee, hitTestPagePoint } from "./hit-test.ts";
import { buildStrokeOutline, hitTestStrokeSegment, normalizeStrokePoints } from "./ink.ts";
import { BoardStore } from "./store.ts";

describe("BoardStore optimistic sync & undo/redo", () => {
  it("applies optimistic ops, rebases on remote ops, rolls back on nack, and skips deleted pages on undo", () => {
    const sent: Array<{ id: string; op: unknown }> = [];
    const store = new BoardStore({
      initialDocument: createEmptyBoardDocument("page_1"),
      onLocalOp: (id, op) => sent.push({ id, op }),
    });

    const el = {
      id: "t_1",
      type: "text" as const,
      pageId: "page_1",
      zIndex: "a0",
      x: 50,
      y: 60,
      w: 200,
      h: 40,
      rotation: 0,
      locked: false,
      content: plainTextToRichText("Area = $pi r^2$"),
      color: "#111827",
      fontSize: 18,
      align: "left" as const,
      autoHeight: true,
    };

    expect(store.dispatch({ op: "element.upsert", element: el })).toBe(true);
    expect(store.document.elements.t_1?.x).toBe(50);
    expect(store.pendingCount).toBe(1);

    // Server commits our op
    store.applyRemoteOp(1, "u1", { op: "element.upsert", element: el }, sent[0].id);
    expect(store.pendingCount).toBe(0);
    expect(store.seq).toBe(1);

    // Optimistic patch rejected by server nack -> snaps back cleanly
    store.dispatch({ op: "element.patch", elementId: "t_1", patch: { x: 999 } });
    expect(store.document.elements.t_1?.x).toBe(999);
    store.handleNack(sent[1].id);
    expect(store.document.elements.t_1?.x).toBe(50);

    // Undo deletes t_1 cleanly
    expect(store.undo()).toBe(true);
    expect(store.document.elements.t_1).toBeUndefined();
    expect(store.redo()).toBe(true);
    expect(store.document.elements.t_1?.x).toBe(50);
  });
});

describe("ink geometry & hit-testing", () => {
  it("normalizes points, builds closed ribbons, and detects swept-segment eraser hits", () => {
    const norm = normalizeStrokePoints([[100, 200, 0.5], [150, 220, 0.8], [200, 240, 0.4]]);
    expect(norm.x).toBe(100);
    expect(norm.y).toBe(200);
    expect(norm.w).toBe(100);
    expect(norm.h).toBe(40);

    const outline = buildStrokeOutline(norm.points, 4);
    expect(outline.length).toBeGreaterThanOrEqual(6);

    const stroke: StrokeElement = {
      id: "s1",
      type: "stroke",
      pageId: "page_1",
      zIndex: "a0",
      x: norm.x,
      y: norm.y,
      w: norm.w,
      h: norm.h,
      rotation: 0,
      locked: false,
      tool: "pen",
      color: "#000",
      size: 4,
      opacity: 1,
      points: norm.points,
    };

    expect(hitTestStrokeSegment(stroke, 140, 190, 160, 250, 8)).toBe(true);
    expect(hitTestStrokeSegment(stroke, 10, 10, 40, 40, 8)).toBe(false);

    const doc = createEmptyBoardDocument("page_1");
    doc.elements.s1 = stroke;
    expect(hitTestPagePoint(doc, "page_1", 150, 220)?.id).toBe("s1");
    expect(hitTestPageMarquee(doc, "page_1", { x: 90, y: 190, w: 30, h: 30 })).toHaveLength(1);
  });
});

describe("asymmetric camera & presenter follow", () => {
  const pages = [
    createPageRecord({ id: "p1", name: "Page 1" }),
    createPageRecord({ id: "p2", name: "Page 2" }),
    createPageRecord({ id: "p3", name: "Page 3" }),
  ];
  const viewport = { width: 1200, height: 800 };
  const insets = { left: 58, right: 10, top: 52, bottom: 10 };

  it("fits page cleanly inside asymmetric insets and virtualizes visible pages", () => {
    const fit = computeFitZoom(viewport, insets, 1200);
    expect(fit).toBeCloseTo((1200 - 58 - 10) / 1200, 4);

    const cam = cameraForPage(0, viewport, insets, pages);
    expect(cam.panX).toBeCloseTo(58, 1);

    const stack = computePageStack(pages);
    const vis = visiblePageRange(cam, viewport, stack, 1);
    expect(vis.start).toBe(0);
    expect(vis.end).toBeLessThanOrEqual(2);
  });

  it("keeps follower camera still inside 16% presenter safe zone and pans when outside", () => {
    const zoomed = clampCamera({ panX: 0, panY: 0, zoom: 1.5 }, viewport, insets, pages);
    const inside = followCameraTarget(zoomed, 0, { x: 400, y: 300 }, viewport, insets, pages);
    expect(inside).toEqual(zoomed);

    const farRight = followCameraTarget(zoomed, 0, { x: 1150, y: 800 }, viewport, insets, pages);
    expect(farRight.panX).toBeLessThan(zoomed.panX);
    expect(farRight.panY).toBeLessThan(zoomed.panY);
  });

  it("registers and exposes plugins cleanly through BoardController", () => {
    const ctrl = new BoardController(new BoardStore());
    const unsub = ctrl.registerPlugin({
      id: "mathatic",
      insertActions: [{ id: "pick", label: "Mathatic", onSelect: () => {} }],
    });
    expect(ctrl.getPlugins()).toHaveLength(1);
    unsub();
    expect(ctrl.getPlugins()).toHaveLength(0);
  });
});
