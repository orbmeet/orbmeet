import {
  createEmptyBoardDocument,
  createPageRecord,
  type ShapeElement,
  type StrokeElement,
} from "@orbmeet/whiteboard-core/document";
import { generateNKeysBetween } from "@orbmeet/whiteboard-core/fractional-index";
import { plainTextToRichText } from "@orbmeet/whiteboard-core/math";
import type { BoardOp } from "@orbmeet/whiteboard-core/ops";
import { computePageStack } from "@orbmeet/whiteboard-core/page-geometry";
import { describe, expect, it, vi } from "vitest";
import {
  cameraForPage,
  clampCamera,
  computeFitZoom,
  followCameraTarget,
  isFocusInsideSafeZone,
  visiblePageRange,
} from "../camera/camera.ts";
import { WHITEBOARD_CONTROLS_BAND_PX } from "../camera/viewport-insets.ts";
import { computeBoardCameraInsets, resolveWhiteboardChrome } from "../react/chrome.ts";
import { BoardController } from "./controller.ts";
import {
  findBindingTarget,
  hitTestLineHandle,
  hitTestPageMarquee,
  hitTestPagePoint,
  hitTestRotateHandle,
  resolveLinePagePoints,
  rotateHandlePosition,
  selectionBounds,
} from "./hit-test.ts";
import { renderMathToHtml } from "./katex.ts";
import {
  buildStrokeOutline,
  hitTestStrokeSegment,
  normalizeStrokePoints,
  simulateVelocityPressure,
} from "./ink.ts";
import { BoardStore } from "./store.ts";
import { WhiteboardSyncClient } from "./sync-client.ts";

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

  it("keeps follower camera still inside 16% presenter safe zone, pans when outside, and never snaps on null focus", () => {
    const zoomed = clampCamera({ panX: 0, panY: 0, zoom: 1.5 }, viewport, insets, pages);
    const inside = followCameraTarget(zoomed, 0, { x: 400, y: 300 }, viewport, insets, pages);
    expect(inside).toEqual(zoomed);

    const farRight = followCameraTarget(zoomed, 0, { x: 1150, y: 650 }, viewport, insets, pages);
    expect(farRight.panX).toBeLessThan(zoomed.panX);
    expect(farRight.panY).toBeLessThan(zoomed.panY);

    // Regression: pointerleave / pen-lift with null focus must never snap the follower back to y=0
    const scrolledDown = clampCamera({ panX: 58, panY: -400, zoom: 1.2 }, viewport, insets, pages);
    expect(followCameraTarget(scrolledDown, 0, null, viewport, insets, pages)).toEqual(scrolledDown);

    const stack = computePageStack(pages);
    expect(isFocusInsideSafeZone(zoomed, 0, { x: 400, y: 300 }, viewport, insets, stack)).toBe(true);
    expect(isFocusInsideSafeZone(zoomed, 0, { x: 1150, y: 650 }, viewport, insets, stack)).toBe(false);
  });

  it("fits landscape 16:9 pages whole across Chromebooks/iPads/phones while fitting A4 portrait PDFs to width", () => {
    const chromebookVp = { width: 1366, height: 658 };
    const chromebookInsets = { left: 60, right: 16, top: 72, bottom: 16 };
    const usableH = chromebookVp.height - chromebookInsets.top - chromebookInsets.bottom;
    const usableW = chromebookVp.width - chromebookInsets.left - chromebookInsets.right;

    // 1200x675 landscape page fits whole vertically on 16:9 Chromebook
    const landscapeZoom = computeFitZoom(chromebookVp, chromebookInsets, 1200, 675);
    expect(675 * landscapeZoom).toBeLessThanOrEqual(usableH + 0.01);
    expect(landscapeZoom).toBeCloseTo(usableH / 675, 4);

    // 1200x1697 A4 portrait PDF fits width so text stays readable instead of shrinking to ~33%
    const a4Zoom = computeFitZoom(chromebookVp, chromebookInsets, 1200, 1697);
    expect(a4Zoom).toBeCloseTo(usableW / 1200, 4);

    // Horizontal iPad A16 fits 1200x675 full-width AND full-height
    const ipadVp = { width: 1180, height: 750 };
    const ipadZoom = computeFitZoom(ipadVp, chromebookInsets, 1200, 675);
    expect(1200 * ipadZoom).toBeCloseTo(ipadVp.width - chromebookInsets.left - chromebookInsets.right, 1);
    expect(675 * ipadZoom).toBeLessThanOrEqual(ipadVp.height - chromebookInsets.top - chromebookInsets.bottom);

    // Vertical phone keeps exact width-fit scale for 1200x675
    const phoneVp = { width: 390, height: 720 };
    const phoneInsets = { left: 8, right: 8, top: 56, bottom: 64 };
    const phoneZoom = computeFitZoom(phoneVp, phoneInsets, 1200, 675);
    expect(phoneZoom).toBeCloseTo((390 - 16) / 1200, 4);
  });

  it("ignores presenter.view in remote cursor tracking", () => {
    const ctrl = new BoardController(new BoardStore());
    ctrl.applyRemoteEphemeral("sess_presenter", "u1", "Host", {
      kind: "presenter.view",
      pageId: "page_1",
      focus: { x: 500, y: 400 },
    });
    expect(ctrl.getRemoteCursorsForPage("page_1")).toHaveLength(0);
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

describe("advanced ink, rotated hit-testing, arrow bindings, and controller commands", () => {
  it("simulates velocity pressure, preserves full stroke endpoints and corners without lag/shrinkage, and builds rounded caps", () => {
    const slow = simulateVelocityPressure(2, 0, 20, 0.5);
    const fast = simulateVelocityPressure(40, 0, 10, 0.5);
    expect(slow).toBeGreaterThan(fast);

    // 2-point straight stroke (fast flick or previously simplified stroke) must reach full length [0..40],
    // never shrinking by 45% due to causal streamline lag.
    const twoPt = buildStrokeOutline([[0, 0, 0.5], [40, 0, 0.5]], 6);
    expect(twoPt.length).toBeGreaterThanOrEqual(12);
    const maxX = Math.max(...twoPt.map((p) => p.x));
    const minX = Math.min(...twoPt.map((p) => p.x));
    expect(minX).toBeLessThanOrEqual(0);
    expect(maxX).toBeGreaterThanOrEqual(40);

    // 3-point L-shape must reach both the corner (0, 20) and the full endpoint (20, 20).
    const lShape = buildStrokeOutline([[0, 0, 0.5], [0, 20, 0.5], [20, 20, 0.5]], 4);
    expect(Math.max(...lShape.map((p) => p.x))).toBeGreaterThanOrEqual(20);
    expect(Math.max(...lShape.map((p) => p.y))).toBeGreaterThanOrEqual(20);

    // 180° hairpin reversal must not collapse stroke width to zero at the apex.
    const hairpin = buildStrokeOutline(
      [[0, 20, 0.5], [0, 10, 0.5], [0, 0, 0.5], [0, 10, 0.5], [0, 20, 0.5]],
      6,
    );
    const apexPoints = hairpin.filter((p) => p.y <= 1);
    const apexSpreadX = Math.max(...apexPoints.map((p) => p.x)) - Math.min(...apexPoints.map((p) => p.x));
    expect(apexSpreadX).toBeGreaterThan(2);
  });

  it("hit-tests rotated shapes, rotation knob, arrow handles, and snaps arrow bindings", () => {
    const doc = createEmptyBoardDocument("page_1");
    const box: ShapeElement = {
      id: "box_1",
      type: "shape",
      kind: "rect",
      pageId: "page_1",
      zIndex: "a0",
      x: 100,
      y: 100,
      w: 120,
      h: 80,
      rotation: Math.PI / 2,
      locked: false,
      strokeColor: "#111827",
      fillColor: "#ffffff",
      strokeWidth: 2,
      dash: "solid",
      opacity: 1,
    };
    const arrow: ShapeElement = {
      id: "arr_1",
      type: "shape",
      kind: "arrow",
      pageId: "page_1",
      zIndex: "a1",
      x: 200,
      y: 140,
      w: 200,
      h: 40,
      rotation: 0,
      locked: false,
      strokeColor: "#2563eb",
      fillColor: "transparent",
      strokeWidth: 2,
      dash: "solid",
      opacity: 1,
      points: [[0, 0], [200, 40]],
      startBinding: { elementId: "box_1", anchorX: 1, anchorY: 0.5 },
      bend: 30,
    };
    doc.elements.box_1 = box;
    doc.elements.arr_1 = arrow;

    // Center of rotated box hits
    expect(hitTestPagePoint(doc, "page_1", 160, 140)?.id).toBe("box_1");
    // Rotation handle hits cleanly
    const rotKnob = rotateHandlePosition({ x: box.x, y: box.y, w: box.w, h: box.h }, 1, box.rotation);
    expect(hitTestRotateHandle({ x: box.x, y: box.y, w: box.w, h: box.h }, rotKnob.x, rotKnob.y, 1, box.rotation)).toBe(true);

    // Arrow binding follows rotated box edge & bend control is computed
    const resolved = resolveLinePagePoints(doc, arrow);
    expect(resolved.bendControl).not.toBeNull();
    expect(hitTestLineHandle(doc, arrow, resolved.points[1][0], resolved.points[1][1], 1)).toBe("end");

    const snap = findBindingTarget(doc, "page_1", "arr_2", 160, 140);
    expect(snap?.binding.elementId).toBe("box_1");
  });

  it("duplicates with unique ascending z-indices, copies/pastes, styles, reorders, and tracks edit requests", () => {
    const store = new BoardStore({ initialDocument: createEmptyBoardDocument("page_1") });
    const ctrl = new BoardController(store, {
      initialCapabilities: { canEditWhiteboard: true, canControlSurface: true, canManageWhiteboard: true },
    });

    const a: ShapeElement = {
      id: "shp_a",
      type: "shape",
      kind: "rect",
      pageId: "page_1",
      zIndex: "a0",
      x: 20,
      y: 20,
      w: 100,
      h: 60,
      rotation: 0,
      locked: false,
      strokeColor: "#111827",
      fillColor: "transparent",
      strokeWidth: 2,
      dash: "solid",
      opacity: 1,
    };
    const b: ShapeElement = { ...a, id: "shp_b", zIndex: "a1", x: 150 };
    expect(ctrl.insertElements([a, b])).toBe(true);
    ctrl.select(["shp_a", "shp_b"]);

    expect(ctrl.duplicateSelected()).toBe(true);
    const allEls = Object.values(ctrl.document.elements);
    expect(allEls).toHaveLength(4);
    const zSet = new Set(allEls.map((e) => e.zIndex));
    expect(zSet.size).toBe(4); // Strictly unique z-indices!

    expect(ctrl.updateSelectedStyle({ fillColor: "#dbeafe", dash: "dashed" })).toBe(true);
    for (const id of ctrl.ui.selectedIds) {
      const el = ctrl.document.elements[id];
      expect(el?.type === "shape" && el.fillColor).toBe("#dbeafe");
      expect(el?.type === "shape" && el.dash).toBe("dashed");
    }

    expect(ctrl.copySelected()).toBe(2);
    expect(ctrl.pasteClipboard()).toBe(true);
    expect(Object.keys(ctrl.document.elements)).toHaveLength(6);

    // Duplicate page clones elements onto new page
    const dupPageId = ctrl.duplicatePage("page_1");
    expect(dupPageId).toBeTruthy();
    expect(ctrl.document.pages).toHaveLength(2);
    expect(ctrl.reorderPages([dupPageId!, "page_1"])).toBe(true);
    expect(ctrl.document.pages[0].id).toBe(dupPageId);
  });

  it("preserves/resends pending ops across reconnects, protects locked elements, preserves z-order, rotates eraser hits, and clears peer ephemerals", () => {
    // 1. Reconnect pending-op reconciliation (both with clientOpId and legacy delta without clientOpId)
    const sent: Array<{ id: string; op: unknown }> = [];
    const base = createEmptyBoardDocument("page_1");
    const box: ShapeElement = {
      id: "s1",
      type: "shape",
      kind: "rect",
      pageId: "page_1",
      zIndex: "a0",
      x: 0,
      y: 0,
      w: 50,
      h: 50,
      rotation: 0,
      locked: false,
      strokeColor: "#000",
      fillColor: "",
      strokeWidth: 2,
      dash: "solid",
      opacity: 1,
    };
    base.elements.s1 = box;

    const store = new BoardStore({
      initialDocument: base,
      onLocalOp: (id, op) => sent.push({ id, op }),
    });
    store.dispatch({ op: "element.patch", elementId: "s1", patch: { x: 10 } });
    store.dispatch({ op: "element.patch", elementId: "s1", patch: { y: 40 } });

    // First op was committed in delta (with clientOpId), second was lost in flight
    const delta = store.applyWelcomeDelta(2, [
      { seq: 1, actorId: "me", clientOpId: sent[0].id, op: { op: "element.patch", elementId: "s1", patch: { x: 10 } } },
      { seq: 2, actorId: "peer", clientOpId: "peer_1", op: { op: "element.patch", elementId: "s1", patch: { x: 25 } } },
    ]);
    expect(delta.ok).toBe(true);
    if (!delta.ok) throw new Error(delta.reason);
    expect(delta.pending).toHaveLength(1);
    expect(delta.pending[0].clientOpId).toBe(sent[1].id);
    expect(store.document.elements.s1?.x).toBe(25);
    expect(store.document.elements.s1?.y).toBe(40);

    // Full hydrate with preservePending keeps the unacknowledged op rebased
    const hydratedPending = store.hydrate(3, {
      ...base,
      elements: { s1: { ...box, x: 99 } },
    }, { preservePending: true });
    expect(hydratedPending).toHaveLength(1);
    expect(store.document.elements.s1?.x).toBe(99);
    expect(store.document.elements.s1?.y).toBe(40);

    // 2. deleteSelected skips locked elements & bringToFront/sendToBack preserve relative z-order
    const store2 = new BoardStore({ initialDocument: createEmptyBoardDocument("page_1") });
    const ctrl = new BoardController(store2, {
      initialCapabilities: { canEditWhiteboard: true, canControlSurface: true, canManageWhiteboard: true },
    });
    ctrl.insertElements([
      { ...box, id: "bg_locked", zIndex: "a0", locked: true },
      { ...box, id: "el_low", zIndex: "a1" },
      { ...box, id: "el_mid", zIndex: "a2" },
      { ...box, id: "el_high", zIndex: "a3" },
    ]);
    // Select in reverse order [el_mid, el_low] and bring to front -> el_low must stay below el_mid
    ctrl.select(["el_mid", "el_low"]);
    expect(ctrl.bringSelectedToFront()).toBe(true);
    expect(ctrl.document.elements.el_low.zIndex < ctrl.document.elements.el_mid.zIndex).toBe(true);
    expect(ctrl.document.elements.el_high.zIndex < ctrl.document.elements.el_low.zIndex).toBe(true);

    // Selecting locked + unlocked and deleting leaves locked intact
    ctrl.select(["bg_locked", "el_low"]);
    expect(ctrl.deleteSelected()).toBe(true);
    expect(ctrl.document.elements.bg_locked).toBeDefined();
    expect(ctrl.document.elements.el_low).toBeUndefined();

    // 3. Peer disconnect and committed op clear ephemeral strokes & lasers
    ctrl.applyRemoteEphemeral("sess_peer", "u2", "Bob", {
      kind: "stroke.start",
      strokeId: "live_stroke_1",
      pageId: "page_1",
      tool: "pen",
      color: "#000",
      size: 3,
      opacity: 1,
      point: [10, 10, 0.5],
    });
    ctrl.applyRemoteEphemeral("sess_peer", "u2", "Bob", {
      kind: "laser",
      pageId: "page_1",
      points: [[50, 50]],
      active: true,
    });
    expect(ctrl.getLiveStrokesForPage("page_1")).toHaveLength(1);
    expect(ctrl.getLiveLasersForPage("page_1")).toHaveLength(1);

    ctrl.reconcileCommittedOp({
      op: "element.upsert",
      element: {
        id: "live_stroke_1",
        type: "stroke",
        pageId: "page_1",
        zIndex: "a4",
        x: 10,
        y: 10,
        w: 10,
        h: 10,
        rotation: 0,
        locked: false,
        tool: "pen",
        color: "#000",
        size: 3,
        opacity: 1,
        points: [[0, 0, 0.5]],
      },
    });
    expect(ctrl.getLiveStrokesForPage("page_1")).toHaveLength(0);

    ctrl.clearPeerEphemeral("sess_peer");
    expect(ctrl.getLiveLasersForPage("page_1")).toHaveLength(0);

    // 4. Rotated stroke eraser hit-testing & MAX_STROKE_POINTS clamping
    const rotatedStroke: StrokeElement = {
      id: "rot_stroke",
      type: "stroke",
      pageId: "page_1",
      zIndex: "a5",
      x: 100,
      y: 100,
      w: 100,
      h: 4,
      rotation: Math.PI / 2,
      locked: false,
      tool: "pen",
      color: "#000",
      size: 4,
      opacity: 1,
      points: [[0, 2, 0.5], [100, 2, 0.5]],
    };
    // Center is (150, 102); rotated 90deg runs vertically from (150, 52) to (150, 152)
    expect(hitTestStrokeSegment(rotatedStroke, 140, 60, 160, 60, 6)).toBe(true);
    expect(hitTestStrokeSegment(rotatedStroke, 105, 95, 105, 110, 4)).toBe(false);

    const hugePts: Array<[number, number, number]> = Array.from({ length: 12_000 }, (_, i) => [i, i % 10, 0.5]);
    const clamped = normalizeStrokePoints(hugePts);
    expect(clamped.points.length).toBeLessThanOrEqual(10_000);
  });

  it("preserves exact stroke outline geometry between live and committed normalized points (no post-processing jump)", () => {
    const rawPts: Array<[number, number, number]> = [
      [120.25, 240.5, 0.52],
      [124.8, 242.1, 0.58],
      [131.4, 246.9, 0.64],
      [140.1, 255.2, 0.61],
      [152.7, 260.8, 0.49],
      [165.3, 258.4, 0.44],
    ];
    const norm = normalizeStrokePoints(rawPts);
    expect(norm.points).toHaveLength(rawPts.length);

    const liveOutline = buildStrokeOutline(rawPts, 4);
    const committedOutline = buildStrokeOutline(norm.points, 4);
    expect(committedOutline).toHaveLength(liveOutline.length);
    for (let i = 0; i < liveOutline.length; i += 1) {
      expect(committedOutline[i].x + norm.x).toBeCloseTo(liveOutline[i].x, 1);
      expect(committedOutline[i].y + norm.y).toBeCloseTo(liveOutline[i].y, 1);
    }
  });

  it("auto-adapts default black/white ink when toggling dark and light page backgrounds", () => {
    const store = new BoardStore({ initialDocument: createEmptyBoardDocument("page_1") });
    const ctrl = new BoardController(store, {
      initialCapabilities: { canEditWhiteboard: true, canControlSurface: true, canManageWhiteboard: true },
    });
    expect(ctrl.ui.strokeColor).toBe("#111827");

    ctrl.setPageBackground("page_1", "dark-grid");
    expect(ctrl.ui.strokeColor).toBe("#ffffff");

    ctrl.setPageBackground("page_1", "white-dots");
    expect(ctrl.ui.strokeColor).toBe("#111827");

    // Custom colors are never overwritten
    ctrl.patchUi({ strokeColor: "#2563eb" });
    ctrl.setPageBackground("page_1", "dark");
    expect(ctrl.ui.strokeColor).toBe("#2563eb");
  });

  it("emits zero UI notifications on normal online stroke commits and ACKs until stalled or offline", () => {
    vi.useFakeTimers();
    try {
      const sent: Array<{ id: string; op: BoardOp }> = [];
      const store = new BoardStore({
        initialDocument: createEmptyBoardDocument("page_1"),
        actorProvider: () => ({ userId: "alice", userName: "Alice" }),
        onLocalOp: (id, op) => sent.push({ id, op }),
      });
      const ctrl = new BoardController(store, {
        initialCapabilities: { canEditWhiteboard: true, canControlSurface: true, canManageWhiteboard: true },
      });
      let uiNotifications = 0;
      const unsub = ctrl.subscribe(() => {
        uiNotifications += 1;
      });

      const makeStroke = (id: string) => ({
        id,
        type: "stroke" as const,
        pageId: "page_1",
        zIndex: "a0",
        x: 10,
        y: 10,
        w: 20,
        h: 10,
        rotation: 0,
        locked: false,
        tool: "pen" as const,
        color: "#111827",
        size: 3.5,
        opacity: 1,
        points: [[0, 0, 0.5], [20, 10, 0.5]] as Array<[number, number, number]>,
      });

      // Normal online stroke + fast ACK -> ZERO BoardController UI notifications!
      expect(ctrl.insertElements([makeStroke("str_1")])).toBe(true);
      vi.advanceTimersByTime(250);
      expect(store.applyRemoteOp(1, "alice", sent[0].op, sent[0].id)).toBe(true);
      expect(uiNotifications).toBe(0);
      expect(ctrl.ui.syncIndicator).toBeNull();

      // Stalled online stroke (> 2000ms) -> 1 notification to show syncing, 1 to clear on ACK.
      expect(ctrl.insertElements([makeStroke("str_2")])).toBe(true);
      expect(uiNotifications).toBe(0);
      vi.advanceTimersByTime(2_000);
      expect(uiNotifications).toBe(1);
      expect(ctrl.ui.syncIndicator).toEqual({ kind: "syncing", pendingCount: 1 });
      expect(store.applyRemoteOp(2, "alice", sent[1].op, sent[1].id)).toBe(true);
      expect(uiNotifications).toBe(2);
      expect(ctrl.ui.syncIndicator).toBeNull();

      unsub();
      ctrl.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reserves non-overlapping top HUD and bottom tool dock insets on phone portrait and landscape", () => {
    const portraitChrome = resolveWhiteboardChrome({ isPhone: true, isPhonePortrait: true });
    const portraitInsets = computeBoardCameraInsets(portraitChrome, true);
    expect(portraitInsets.top).toBe(WHITEBOARD_CONTROLS_BAND_PX);
    expect(portraitInsets.bottom).toBeGreaterThanOrEqual(portraitChrome.toolbarHeightPx);

    const landscapeChrome = resolveWhiteboardChrome({ isPhone: true, isPhonePortrait: false });
    const landscapeInsets = computeBoardCameraInsets(landscapeChrome, true);
    expect(landscapeInsets.top).toBe(WHITEBOARD_CONTROLS_BAND_PX);
    expect(landscapeInsets.bottom).toBeGreaterThanOrEqual(landscapeChrome.toolbarHeightPx);
  });

  it("preserves pending ops when reconnecting to an empty board", () => {
    const store = new BoardStore({ onLocalOp() {} });
    expect(store.hydrated).toBe(false);
    store.hydrate(0, createEmptyBoardDocument("page_1"));
    expect(store.hydrated).toBe(true);
    expect(store.dispatch({ op: "page.insert", page: createPageRecord({ id: "page_2" }) })).toBe(true);
    const resend = store.hydrate(0, createEmptyBoardDocument("page_1"), { preservePending: store.hydrated });
    expect(resend).toHaveLength(1);
    expect(store.document.pages.map(page => page.id)).toEqual(["page_1", "page_2"]);
  });

  it.each(["local", "remote"])("chooses the adjacent page after %s deletion", origin => {
    const doc = createEmptyBoardDocument("p1");
    doc.pages.push(createPageRecord({ id: "p2" }), createPageRecord({ id: "p3" }));
    const store = new BoardStore({ initialDocument: doc });
    const controller = new BoardController(store, {
      initialCapabilities: { canEditWhiteboard: true, canControlSurface: true, canManageWhiteboard: true },
    });
    controller.navigateToPage("p2");
    if (origin === "local") controller.deletePage("p2");
    else store.applyRemoteOp(1, "peer", { op: "page.delete", pageId: "p2" });
    expect(controller.ui.activePageId).toBe("p3");
    expect(controller.deletePage("p3")).toBe(true);
    expect(controller.ui.activePageId).toBe("p1");
  });

  it("reverts rejected history moves and keeps redo after a rejected edit", () => {
    const store = new BoardStore({ onLocalOp() {} });
    const ack = () => {
      const [item] = store.getPendingOps();
      store.applyRemoteOp(store.seq + 1, "me", item.op, item.clientOpId);
    };
    const reject = () => store.handleNack(store.getPendingOps()[0].clientOpId);
    const edit = () => store.dispatch({ op: "page.update", pageId: "page_1", patch: { background: "dark" } });
    edit();
    ack();
    expect(store.undo()).toBe(true);
    reject();
    expect(store.document.pages[0].background).toBe("dark");
    expect([store.canUndo, store.canRedo]).toEqual([true, false]);
    store.undo();
    ack();
    expect(store.redo()).toBe(true);
    reject();
    expect([store.canUndo, store.canRedo]).toEqual([false, true]);
    edit();
    reject();
    expect(store.redo()).toBe(true);
    ack();
    expect(store.document.pages[0].background).toBe("dark");
  });

  function tableStore() {
    const doc = createEmptyBoardDocument();
    doc.elements.grid = {
      id: "grid", pageId: "page_1", zIndex: "a0", type: "table", x: 0, y: 0, w: 300, h: 80,
      rotation: 0, locked: false, headerRow: false, color: "#000000", cells: [["", ""]],
    };
    return new BoardStore({ initialDocument: doc, onLocalOp() {} });
  }

  it("preserves peer edits during a pending row append and undo", () => {
    const store = tableStore();
    const append = {
      op: "table.resize" as const, elementId: "grid", axis: "row" as const, action: "append" as const,
      index: 1, values: ["", ""], extent: 116,
    };
    expect(store.dispatch(append)).toBe(true);
    store.applyRemoteOp(1, "peer", { op: "table.cell", elementId: "grid", row: 0, column: 0, value: "peer" });
    expect(store.document.elements.grid).toMatchObject({ cells: [["peer", ""], ["", ""]], h: 116 });
    store.applyRemoteOp(2, "me", append, store.getPendingOps()[0].clientOpId);
    expect(store.undo()).toBe(true);
    expect(store.document.elements.grid).toMatchObject({ cells: [["peer", ""]], h: 80 });
    expect(store.redo()).toBe(true);
    expect(store.document.elements.grid).toMatchObject({ cells: [["peer", ""], ["", ""]], h: 116 });
  });

  it("drops a pending column removal when a peer changes that column", () => {
    const store = tableStore();
    expect(store.dispatch({
      op: "table.resize", elementId: "grid", axis: "column", action: "remove", index: 1, values: [""], extent: 210,
    })).toBe(true);
    expect(store.document.elements.grid).toMatchObject({ cells: [[""]], w: 210 });
    store.applyRemoteOp(1, "peer", { op: "table.cell", elementId: "grid", row: 0, column: 1, value: "peer" });
    expect(store.document.elements.grid).toMatchObject({ cells: [["", "peer"]], w: 300 });
    expect(store.canUndo).toBe(false);
  });

  it("merges and undoes a cell without reverting another writer's cell", () => {
    const store = tableStore();
    const cell = { op: "table.cell", elementId: "grid", row: 0, column: 0, value: "mine" } as const;
    expect(store.dispatch(cell)).toBe(true);
    store.applyRemoteOp(1, "peer", { ...cell, column: 1, value: "theirs" });
    expect(store.document.elements.grid).toMatchObject({ cells: [["mine", "theirs"]] });
    store.applyRemoteOp(2, "me", cell, store.getPendingOps()[0].clientOpId);
    expect(store.undo()).toBe(true);
    expect(store.document.elements.grid).toMatchObject({ cells: [["", "theirs"]] });
  });

  it("redoes page.clear without deleting elements a collaborator added after undo", () => {
    const store = tableStore();
    const pageId = store.document.pages[0].id;
    const clearOp = { op: "page.clear" as const, pageId, keepBackground: true };
    expect(store.dispatch(clearOp)).toBe(true);
    expect(store.document.elements.grid).toBeUndefined();
    store.applyRemoteOp(1, "me", clearOp, store.getPendingOps()[0].clientOpId);

    expect(store.undo()).toBe(true);
    expect(store.document.elements.grid).toBeDefined();
    const undoPending = store.getPendingOps()[0];
    store.applyRemoteOp(2, "me", undoPending.op, undoPending.clientOpId);

    // Another collaborator adds a new element before redo.
    store.applyRemoteOp(3, "peer", {
      op: "element.upsert",
      element: {
        id: "peer_rect",
        type: "shape",
        kind: "rect",
        pageId,
        zIndex: "a2",
        x: 50,
        y: 50,
        w: 100,
        h: 60,
        rotation: 0,
        locked: false,
        strokeColor: "#111827",
        fillColor: "#ffffff",
        strokeWidth: 2,
        dash: "solid",
        opacity: 1,
      },
    });
    expect(store.redo()).toBe(true);
    expect(store.document.elements.grid).toBeUndefined();
    expect(store.document.elements.peer_rect).toBeDefined();
  });

  it("clears pending ops and undo history on restore reset so pre-restore undo cannot clobber restored state", () => {
    const store = tableStore();
    const edit = { op: "table.cell" as const, elementId: "grid", row: 0, column: 0, value: "before-restore" };
    expect(store.dispatch(edit)).toBe(true);
    store.applyRemoteOp(1, "me", edit, store.getPendingOps()[0].clientOpId);
    expect(store.canUndo).toBe(true);

    // Server restores a snapshot with a different value (preservePending: false)
    const restoredDoc = createEmptyBoardDocument();
    restoredDoc.elements.grid = {
      id: "grid", pageId: "page_1", zIndex: "a0", type: "table", x: 0, y: 0, w: 300, h: 80,
      rotation: 0, locked: false, headerRow: false, color: "#000000", cells: [["restored", ""]],
    };
    const pendingAfterRestore = store.hydrate(5, restoredDoc, { preservePending: false });
    expect(pendingAfterRestore).toHaveLength(0);
    expect(store.canUndo).toBe(false);
    expect(store.canRedo).toBe(false);
    expect(store.undo()).toBe(false);
    expect(store.document.elements.grid).toMatchObject({ cells: [["restored", ""]] });
  });

  it("expands page.clear into explicit deletes so concurrent peer drawings survive clear and undo", () => {
    const store = tableStore();
    const pageId = store.document.pages[0].id;
    expect(store.dispatch({ op: "page.clear", pageId, keepBackground: true })).toBe(true);
    const pendingClear = store.getPendingOps()[0];
    expect(pendingClear.op.op).toBe("element.delete");

    // Peer draws a new shape before our clear commits
    store.applyRemoteOp(1, "peer", {
      op: "element.upsert",
      element: {
        id: "peer_shape",
        type: "shape",
        kind: "rect",
        pageId,
        zIndex: "a5",
        x: 20,
        y: 20,
        w: 60,
        h: 40,
        rotation: 0,
        locked: false,
        strokeColor: "#000",
        fillColor: "",
        strokeWidth: 2,
        dash: "solid",
        opacity: 1,
      },
    });
    // Server commits our explicit delete op
    store.applyRemoteOp(2, "me", pendingClear.op, pendingClear.clientOpId);
    expect(store.document.elements.grid).toBeUndefined();
    expect(store.document.elements.peer_shape).toBeDefined();

    // Undo restores grid without touching peer_shape
    expect(store.undo()).toBe(true);
    expect(store.document.elements.grid).toBeDefined();
    expect(store.document.elements.peer_shape).toBeDefined();
  });

  it("rebases undo inverse against confirmed document so concurrent undo never overwrites peer edits", () => {
    const store = tableStore();
    // Initial cell is "old"
    store.applyRemoteOp(1, "seed", { op: "table.cell", elementId: "grid", row: 0, column: 0, value: "old" });
    // Alice writes "mine" locally while Bob's "theirs" commits first
    const aliceEdit = { op: "table.cell" as const, elementId: "grid", row: 0, column: 0, value: "mine" };
    expect(store.dispatch(aliceEdit)).toBe(true);
    const pendingId = store.getPendingOps()[0].clientOpId;
    store.applyRemoteOp(2, "bob", { op: "table.cell", elementId: "grid", row: 0, column: 0, value: "theirs" });
    // Alice's op commits after Bob's
    store.applyRemoteOp(3, "alice", aliceEdit, pendingId);
    expect(store.document.elements.grid).toMatchObject({ cells: [["mine", ""]] });

    // Alice presses Undo -> restores Bob's committed "theirs", NOT stale "old"
    expect(store.undo()).toBe(true);
    expect(store.document.elements.grid).toMatchObject({ cells: [["theirs", ""]] });
  });

  it("drops a conflicted undo entry after reporting so earlier edits remain undoable", () => {
    const failures: string[] = [];
    const store = tableStore();
    store.setHistoryFailureHandler((msg) => failures.push(msg));
    store.applyRemoteOp(1, "seed", { op: "table.cell", elementId: "grid", row: 0, column: 0, value: "v0" });
    store.applyRemoteOp(2, "seed", { op: "table.cell", elementId: "grid", row: 0, column: 1, value: "c0" });

    // Edit 1 (unrelated cell)
    const edit1 = { op: "table.cell" as const, elementId: "grid", row: 0, column: 1, value: "c1" };
    expect(store.dispatch(edit1)).toBe(true);
    store.applyRemoteOp(3, "me", edit1, store.getPendingOps()[0].clientOpId);

    // Edit 2 (later overwritten by a peer)
    const edit2 = { op: "table.cell" as const, elementId: "grid", row: 0, column: 0, value: "mine" };
    expect(store.dispatch(edit2)).toBe(true);
    store.applyRemoteOp(4, "me", edit2, store.getPendingOps()[0].clientOpId);
    store.applyRemoteOp(5, "peer", { op: "table.cell", elementId: "grid", row: 0, column: 0, value: "peer_edit" });

    // First undo reports conflict and forgets the conflicted top entry.
    expect(store.undo()).toBe(false);
    expect(failures).toHaveLength(1);
    expect(store.document.elements.grid).toMatchObject({ cells: [["peer_edit", "c1"]] });

    // Second undo unwinds Edit 1 instead of staying wedged forever.
    expect(store.undo()).toBe(true);
    expect(store.document.elements.grid).toMatchObject({ cells: [["peer_edit", "c0"]] });
  });

  it("auto-expires stale remote erase previews and notifies repaint listeners when idle", () => {
    vi.useFakeTimers();
    try {
      const store = new BoardStore({ initialDocument: createEmptyBoardDocument("page_1") });
      const controller = new BoardController(store);
      const onEphemeral = vi.fn();
      controller.subscribeEphemeral(onEphemeral);

      controller.applyRemoteEphemeral("peer_1", "u1", "Peer", {
        kind: "erase.preview",
        pageId: "page_1",
        elementIds: ["el_1"],
        active: true,
      });
      expect(controller.getHiddenStaticIdsForPage("page_1").has("el_1")).toBe(true);
      onEphemeral.mockClear();

      vi.advanceTimersByTime(13_000);
      expect(onEphemeral).toHaveBeenCalledTimes(1);
      expect(controller.getHiddenStaticIdsForPage("page_1").has("el_1")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects oversized single-element wire ops before enqueueing into pending queue", () => {
    const sent: unknown[] = [];
    const store = new BoardStore({
      initialDocument: createEmptyBoardDocument("page_1"),
      onLocalOp: (id, op) => sent.push({ id, op }),
    });
    // 30x30 table with 500 3-byte UTF-8 chars per cell (~1.35 MiB serialized > 1 MiB wire limit)
    const bigCell = "অ".repeat(500);
    const cells = Array.from({ length: 30 }, () => Array.from({ length: 30 }, () => bigCell));
    const ok = store.dispatch({
      op: "element.upsert",
      element: {
        id: "huge_table",
        type: "table",
        pageId: "page_1",
        zIndex: "a0",
        x: 0,
        y: 0,
        w: 600,
        h: 600,
        rotation: 0,
        locked: false,
        headerRow: false,
        color: "#000000",
        cells,
      },
    });
    expect(ok).toBe(false);
    expect(store.pendingCount).toBe(0);
    expect(sent).toHaveLength(0);
  });

  it("clears remote cursors/drag previews on reconnect, resets editing on remote delete, and clears selection on page switch", () => {
    const doc = createEmptyBoardDocument("page_1");
    doc.pages.push(createPageRecord({ id: "page_2", name: "Page 2" }));
    doc.elements.t_edit = {
      id: "t_edit",
      type: "text",
      pageId: "page_1",
      zIndex: "a0",
      x: 40,
      y: 40,
      w: 200,
      h: 40,
      rotation: 0,
      locked: false,
      content: plainTextToRichText("hello"),
      color: "#000000",
      fontSize: 18,
      align: "left",
      autoHeight: true,
    };
    const store = new BoardStore({ initialDocument: doc });
    const ctrl = new BoardController(store, {
      initialCapabilities: { canEditWhiteboard: true, canControlSurface: true, canManageWhiteboard: true },
    });

    // Remote cursor + transform preview get cleared on clearAllRemoteEphemeral()
    ctrl.applyRemoteEphemeral("sess_remote", "u2", "Bob", {
      kind: "presence",
      pageId: "page_1",
      cursor: { x: 100, y: 120 },
      active: true,
    });
    ctrl.applyRemoteEphemeral("sess_remote", "u2", "Bob", {
      kind: "transform.preview",
      pageId: "page_1",
      transforms: [{ id: "t_edit", x: 80, y: 80, w: 200, h: 40, rotation: 0 }],
      active: true,
    });
    expect(ctrl.getRemoteCursorsForPage("page_1")).toHaveLength(1);
    expect(ctrl.getPreviewOverridesForPage("page_1").size).toBe(1);

    ctrl.clearAllRemoteEphemeral();
    expect(ctrl.getRemoteCursorsForPage("page_1")).toHaveLength(0);
    expect(ctrl.getPreviewOverridesForPage("page_1").size).toBe(0);

    // Switching pages clears selection and editing state
    ctrl.select(["t_edit"]);
    ctrl.patchUi({ editingElementId: "t_edit" });
    ctrl.navigateToPage("page_2");
    expect(ctrl.ui.selectedIds.size).toBe(0);
    expect(ctrl.ui.editingElementId).toBeNull();

    // Remote deletion clears editingElementId and selectedIds immediately
    ctrl.navigateToPage("page_1");
    ctrl.select(["t_edit"]);
    ctrl.patchUi({ editingElementId: "t_edit" });
    store.applyRemoteOp(1, "peer", { op: "element.delete", elementIds: ["t_edit"] });
    expect(ctrl.ui.editingElementId).toBeNull();
    expect(ctrl.ui.selectedIds.size).toBe(0);
  });

  it("sends lastSeq and documentEpoch on reconnect even without a token generation claim, and flags restore reset", async () => {
    const sockets: Array<{
      sent: string[];
      onopen: (() => void) | null;
      onmessage: ((e: { data: string }) => void) | null;
      onclose: ((e: { code: number; reason: string }) => void) | null;
      onerror: (() => void) | null;
      readyState: number;
      send: (data: string) => void;
      close: (code?: number, reason?: string) => void;
    }> = [];

    const OriginalWS = globalThis.WebSocket;
    class FakeWS {
      static OPEN = 1;
      readyState = 1;
      sent: string[] = [];
      onopen: (() => void) | null = null;
      onmessage: ((e: { data: string }) => void) | null = null;
      onclose: ((e: { code: number; reason: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(_url: string, _protocols?: string | string[]) {
        sockets.push(this);
      }
      send(data: string) {
        this.sent.push(data);
      }
      close() {
        this.readyState = 3;
      }
    }
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeWS;

    try {
      const tokenPayload = btoa(JSON.stringify({ sub: "u1", exp: Math.floor(Date.now() / 1000) + 3600 }));
      const token = `h.${tokenPayload}.s`; // No `generation` claim
      let currentSeq = 0;
      const welcomes: Array<{ seq: number; documentEpoch?: number; reset?: boolean }> = [];

      const client = new WhiteboardSyncClient(
        async () => `wss://sync.example/api/whiteboard/connect#token=${token}`,
        {
          onStatusChange: () => {},
          onWelcome: (w) => {
            currentSeq = w.seq;
            welcomes.push({ seq: w.seq, documentEpoch: w.documentEpoch, reset: w.reset });
          },
          onOp: () => {},
          onNack: () => {},
          onEphemeral: () => {},
          onPermissions: () => {},
          onRoomState: () => {},
          getLastSeq: () => currentSeq,
        },
      );

      client.start();
      await Promise.resolve();
      await Promise.resolve();
      expect(sockets).toHaveLength(1);
      sockets[0].onopen?.();
      expect(JSON.parse(sockets[0].sent[0])).toEqual({ type: "hello" });

      // Initial welcome with seq=7, documentEpoch=2
      sockets[0].onmessage?.({
        data: JSON.stringify({
          type: "welcome",
          seq: 7,
          documentEpoch: 2,
          document: createEmptyBoardDocument("page_1"),
          capabilities: { canEditWhiteboard: true, canControlSurface: true, canManageWhiteboard: true },
          roomState: { roomSizeBytes: 0, roomSizeLimitBytes: 20_000_000, roomSizeExceeded: false },
        }),
      });
      expect(welcomes[0]).toEqual({ seq: 7, documentEpoch: 2, reset: false });

      // Reconnect (e.g. wake/reconnectNow) -> MUST include lastSeq=7 & documentEpoch=2
      client.reconnectNow();
      await Promise.resolve();
      await Promise.resolve();
      expect(sockets).toHaveLength(2);
      sockets[1].onopen?.();
      expect(JSON.parse(sockets[1].sent[0])).toEqual({
        type: "hello",
        lastSeq: 7,
        documentEpoch: 2,
      });

      // Server responds with bumped documentEpoch=3 & reset=true (restore happened while offline)
      sockets[1].onmessage?.({
        data: JSON.stringify({
          type: "welcome",
          seq: 1,
          documentEpoch: 3,
          reset: true,
          document: createEmptyBoardDocument("page_1"),
          capabilities: { canEditWhiteboard: true, canControlSurface: true, canManageWhiteboard: true },
          roomState: { roomSizeBytes: 0, roomSizeLimitBytes: 20_000_000, roomSizeExceeded: false },
        }),
      });
      expect(welcomes[1]).toEqual({ seq: 1, documentEpoch: 3, reset: true });

      client.dispose();
    } finally {
      (globalThis as unknown as { WebSocket: unknown }).WebSocket = OriginalWS;
    }
  });

  it("never falls through to delete a table when undoing a row removal conflicts with a collaborator's edit", () => {
    const sent: Array<{ id: string; op: unknown }> = [];
    const store = new BoardStore({
      initialDocument: createEmptyBoardDocument("page_1"),
      onLocalOp: (id, op) => sent.push({ id, op }),
    });
    const failures: string[] = [];
    store.setHistoryFailureHandler((msg) => failures.push(msg));

    const table = {
      id: "grid",
      pageId: "page_1",
      zIndex: "a0",
      type: "table" as const,
      x: 40,
      y: 40,
      w: 300,
      h: 80,
      rotation: 0,
      locked: false,
      headerRow: false,
      color: "#000000",
      cells: [["", ""]],
    };
    expect(store.dispatch({ op: "element.upsert", element: table })).toBe(true);
    store.applyRemoteOp(1, "alice", { op: "element.upsert", element: table }, sent[0].id);

    const addRow = {
      op: "table.resize" as const,
      elementId: "grid",
      axis: "row" as const,
      action: "append" as const,
      index: 1,
      values: ["", ""],
      extent: 116,
    };
    expect(store.dispatch(addRow)).toBe(true);
    store.applyRemoteOp(2, "alice", addRow, sent[1].id);

    // Bob writes into the newly added row
    store.applyRemoteOp(3, "bob", { op: "table.cell", elementId: "grid", row: 1, column: 0, value: "Bob's work" });

    // Alice presses Undo once -> row removal fails with conflict, table MUST survive!
    const sentBefore = sent.length;
    expect(store.undo()).toBe(false);
    expect(sent).toHaveLength(sentBefore);
    expect(store.document.elements.grid).toBeDefined();
    expect(store.document.elements.grid?.type === "table" && store.document.elements.grid.cells[1][0]).toBe("Bob's work");
    expect(failures.length).toBeGreaterThan(0);
  });

  it("preserves newer collaborator edits on post-ack undo, pre-ack quick undo, and redo-then-undo", () => {
    // 1. Post-ack peer edit: Alice edits -> ack -> Bob overwrites -> Alice undoes -> Bob's value survives
    const store1 = tableStore();
    store1.applyRemoteOp(1, "seed", { op: "table.cell", elementId: "grid", row: 0, column: 0, value: "old" });
    const aliceMine = { op: "table.cell" as const, elementId: "grid", row: 0, column: 0, value: "mine" };
    expect(store1.dispatch(aliceMine)).toBe(true);
    store1.applyRemoteOp(2, "alice", aliceMine, store1.getPendingOps()[0].clientOpId);
    store1.applyRemoteOp(3, "bob", { op: "table.cell", elementId: "grid", row: 0, column: 0, value: "theirs" });
    expect(store1.undo()).toBe(false);
    expect(store1.document.elements.grid).toMatchObject({ cells: [["theirs", ""]] });

    // 2. Quick undo BEFORE original edit acks: Bob commits "peer" first, then Alice's edit acks
    const sent2: Array<{ id: string; op: unknown }> = [];
    const doc2 = createEmptyBoardDocument("page_1");
    doc2.elements.grid = {
      id: "grid", pageId: "page_1", zIndex: "a0", type: "table", x: 0, y: 0, w: 300, h: 80,
      rotation: 0, locked: false, headerRow: false, color: "#000000", cells: [["old", ""]],
    };
    const store2 = new BoardStore({
      initialDocument: doc2,
      onLocalOp: (id, op) => sent2.push({ id, op }),
    });
    expect(store2.dispatch(aliceMine)).toBe(true);
    expect(sent2).toHaveLength(1);
    // Alice hits Undo immediately before server ack -> deferred (not sent with stale "old")
    expect(store2.undo()).toBe(true);
    expect(sent2).toHaveLength(1);
    expect(store2.document.elements.grid).toMatchObject({ cells: [["old", ""]] });
    // Server commits Bob's "peer", then Alice's "mine"
    store2.applyRemoteOp(1, "bob", { op: "table.cell", elementId: "grid", row: 0, column: 0, value: "peer" });
    store2.applyRemoteOp(2, "alice", aliceMine, sent2[0].id);
    // Deferred undo flushes with freshly rebased inverse ("peer"), NOT "old"
    expect(sent2).toHaveLength(2);
    expect(sent2[1].op).toEqual({ op: "table.cell", elementId: "grid", row: 0, column: 0, value: "peer" });
    store2.applyRemoteOp(3, "alice", sent2[1].op as typeof aliceMine, sent2[1].id);
    expect(store2.document.elements.grid).toMatchObject({ cells: [["peer", ""]] });

    // 3. Redo conflict-filters against Bob's intervening edit so Redo never clobbers a peer's newer cell value
    const store3 = tableStore();
    store3.applyRemoteOp(1, "seed", { op: "table.cell", elementId: "grid", row: 0, column: 0, value: "old" });
    expect(store3.dispatch(aliceMine)).toBe(true);
    store3.applyRemoteOp(2, "alice", aliceMine, store3.getPendingOps()[0].clientOpId);
    expect(store3.undo()).toBe(true);
    const undo1 = store3.getPendingOps()[0];
    store3.applyRemoteOp(3, "alice", undo1.op, undo1.clientOpId);
    store3.applyRemoteOp(4, "bob", { op: "table.cell", elementId: "grid", row: 0, column: 0, value: "peer" });
    expect(store3.redo()).toBe(false);
    expect(store3.document.elements.grid).toMatchObject({ cells: [["peer", ""]] });

    // 4. Redo on an untouched cell still succeeds, and a subsequent peer edit in another cell survives undo
    const store4 = tableStore();
    store4.applyRemoteOp(1, "seed", { op: "table.cell", elementId: "grid", row: 0, column: 0, value: "old" });
    expect(store4.dispatch(aliceMine)).toBe(true);
    store4.applyRemoteOp(2, "alice", aliceMine, store4.getPendingOps()[0].clientOpId);
    expect(store4.undo()).toBe(true);
    const undo4 = store4.getPendingOps()[0];
    store4.applyRemoteOp(3, "alice", undo4.op, undo4.clientOpId);
    store4.applyRemoteOp(4, "bob", { op: "table.cell", elementId: "grid", row: 0, column: 1, value: "peer-col1" });
    expect(store4.redo()).toBe(true);
    const redo4 = store4.getPendingOps()[0];
    store4.applyRemoteOp(5, "alice", redo4.op, redo4.clientOpId);
    expect(store4.undo()).toBe(true);
    expect(store4.document.elements.grid).toMatchObject({ cells: [["old", "peer-col1"]] });
  });

  it("restores all chunks of a large multi-frame delete on undo even when chunk 1 settles via duplicate reconnect echo", () => {
    const doc = createEmptyBoardDocument("page_1");
    const ids: string[] = [];
    const zs = generateNKeysBetween(null, null, 600);
    for (let i = 0; i < 600; i += 1) {
      const id = `s_${i}`;
      ids.push(id);
      doc.elements[id] = {
        id,
        type: "stroke",
        pageId: "page_1",
        zIndex: zs[i],
        x: i,
        y: 10,
        w: 10,
        h: 10,
        rotation: 0,
        locked: false,
        tool: "pen",
        color: "#000",
        size: 2,
        opacity: 1,
        points: [[0, 0, 0.5], [10, 10, 0.5]],
      };
    }
    const sent: Array<{ id: string; op: unknown }> = [];
    const store = new BoardStore({
      initialDocument: doc,
      onLocalOp: (id, op) => sent.push({ id, op }),
    });
    store.hydrate(0, doc);
    expect(store.dispatch({ op: "element.delete", elementIds: ids })).toBe(true);
    expect(sent).toHaveLength(2); // 500 + 100

    // Server committed chunk 1 while offline, client reloads full doc at seq 1 (without first 500 strokes)
    const afterChunk1 = createEmptyBoardDocument("page_1");
    for (let i = 500; i < 600; i += 1) afterChunk1.elements[`s_${i}`] = doc.elements[`s_${i}`];
    store.hydrate(1, afterChunk1, { preservePending: true });

    // Chunk 1 returns as duplicate ack (seq=1 <= confirmedSeq=1), chunk 2 commits at seq=2
    store.applyRemoteOp(1, "me", sent[0].op as never, sent[0].id);
    store.applyRemoteOp(2, "me", sent[1].op as never, sent[1].id);
    expect(Object.keys(store.document.elements)).toHaveLength(0);

    // Undo MUST restore all 600 strokes, not just the 100 from chunk 2
    expect(store.undo()).toBe(true);
    expect(Object.keys(store.document.elements)).toHaveLength(600);
  });

  it("keeps attached arrows aligned when boxes move, delete, duplicate, or copy/paste, and keeps sendSelectedToBack below elements above background", () => {
    const doc = createEmptyBoardDocument("page_1");
    const box: ShapeElement = {
      id: "box_1",
      type: "shape",
      kind: "rect",
      pageId: "page_1",
      zIndex: "a2",
      x: 100,
      y: 100,
      w: 100,
      h: 80,
      rotation: 0,
      locked: false,
      strokeColor: "#111827",
      fillColor: "#ffffff",
      strokeWidth: 2,
      dash: "solid",
      opacity: 1,
    };
    const arrow: ShapeElement = {
      id: "arr_1",
      type: "shape",
      kind: "arrow",
      pageId: "page_1",
      zIndex: "a3",
      x: 200,
      y: 140,
      w: 150,
      h: 0,
      rotation: 0,
      locked: false,
      strokeColor: "#2563eb",
      fillColor: "transparent",
      strokeWidth: 2,
      dash: "solid",
      opacity: 1,
      points: [[0, 0], [150, 0]],
      startBinding: { elementId: "box_1", anchorX: 1, anchorY: 0.5 },
    };
    doc.elements.box_1 = box;
    doc.elements.arr_1 = arrow;

    const store = new BoardStore({ initialDocument: doc });
    const ctrl = new BoardController(store, {
      initialCapabilities: { canEditWhiteboard: true, canControlSurface: true, canManageWhiteboard: true },
    });

    // Move box_1 by (+100, +50) via nudge -> attached arrow saved geometry updates in lockstep
    ctrl.select(["box_1"]);
    expect(ctrl.nudgeSelected(100, 50)).toBe(true);
    const movedArrow = ctrl.document.elements.arr_1 as ShapeElement;
    expect(resolveLinePagePoints(ctrl.document, movedArrow).points[0]).toEqual([300, 190]);
    expect(movedArrow.x).toBe(300);

    // Duplicate box_1 + arr_1 together -> cloned arrow keeps remapped binding to cloned box!
    ctrl.select(["box_1", "arr_1"]);
    expect(ctrl.duplicateSelected(24)).toBe(true);
    const dupEls = [...ctrl.ui.selectedIds].map((id) => ctrl.document.elements[id] as ShapeElement);
    const dupBox = dupEls.find((e) => e.kind === "rect")!;
    const dupArrow = dupEls.find((e) => e.kind === "arrow")!;
    expect(dupArrow.startBinding?.elementId).toBe(dupBox.id);
    expect(resolveLinePagePoints(ctrl.document, dupArrow).points[0]).toEqual([324, 214]);

    // Simulate legacy stale arrow geometry, then delete its target box -> arrow stays at resolved spot
    store.dispatch({ op: "element.patch", elementId: "box_1", patch: { x: 500, y: 400 } });
    ctrl.select(["box_1"]);
    expect(ctrl.deleteSelected()).toBe(true);
    const detached = ctrl.document.elements.arr_1 as ShapeElement;
    expect(detached.startBinding).toBeNull();
    expect(detached.x + detached.points![0][0]).toBe(600);
    expect(detached.y + detached.points![0][1]).toBe(440);

    // Hydrated controller stays mutable during brief offline reconnects, blocks on fatal
    store.hydrate(1, store.document);
    ctrl.setSyncStatus("offline");
    expect(ctrl.canMutate).toBe(true);
    ctrl.setSyncStatus("fatal", "ROOM_FULL");
    expect(ctrl.canMutate).toBe(false);
    ctrl.setSyncStatus("online");

    // sendSelectedToBack never sends selection to the front when an element sits below page background
    const zDoc = createEmptyBoardDocument("page_1");
    zDoc.elements.under_bg = { ...box, id: "under_bg", zIndex: "a0" };
    zDoc.elements.bg = {
      id: "bg",
      type: "image",
      pageId: "page_1",
      zIndex: "a1",
      x: 0,
      y: 0,
      w: 1200,
      h: 900,
      rotation: 0,
      locked: true,
      assetId: "asset_1",
      opacity: 1,
      isPageBackground: true,
    };
    zDoc.elements.mid = { ...box, id: "mid", zIndex: "a2" };
    zDoc.elements.top = { ...box, id: "top", zIndex: "a3" };
    const zCtrl = new BoardController(new BoardStore({ initialDocument: zDoc }), {
      initialCapabilities: { canEditWhiteboard: true, canControlSurface: true, canManageWhiteboard: true },
    });
    zCtrl.select(["top"]);
    expect(zCtrl.sendSelectedToBack()).toBe(true);
    expect(zCtrl.document.elements.top.zIndex > zCtrl.document.elements.bg.zIndex).toBe(true);
    expect(zCtrl.document.elements.top.zIndex < zCtrl.document.elements.mid.zIndex).toBe(true);
  });

  it("refuses rejected welcome deltas and forward sequence gaps without advancing seq", () => {
    const store = new BoardStore({ initialDocument: createEmptyBoardDocument("page_1") });
    store.hydrate(40, createEmptyBoardDocument("page_1"));

    // Forward sequence gap on live op must be rejected without advancing confirmedSeq
    const gapApplied = store.applyRemoteOp(42, "peer", {
      op: "page.update",
      pageId: "page_1",
      patch: { name: "Skipped 41" },
    });
    expect(gapApplied).toBe(false);
    expect(store.seq).toBe(40);

    // Rejected op during welcome delta must roll back atomically and leave seq at 40
    const badDelta = store.applyWelcomeDelta(42, [
      { seq: 41, actorId: "peer", op: { op: "page.update", pageId: "page_1", patch: { name: "Valid 41" } } },
      { seq: 42, actorId: "peer", op: { op: "element.patch", elementId: "missing_el", patch: { x: 5 } } },
    ]);
    expect(badDelta.ok).toBe(false);
    expect(store.seq).toBe(40);
    expect(store.document.pages[0].name).toBe("Page 1");

    // Non-contiguous welcome delta must fail cleanly
    const gapDelta = store.applyWelcomeDelta(42, [
      { seq: 42, actorId: "peer", op: { op: "page.update", pageId: "page_1", patch: { name: "Skipped" } } },
    ]);
    expect(gapDelta.ok).toBe(false);
    expect(store.seq).toBe(40);
  });

  it("enforces remote ephemeral stroke ownership and caps accumulated points", () => {
    const store = new BoardStore({ initialDocument: createEmptyBoardDocument("page_1") });
    const ctrl = new BoardController(store, {
      initialCapabilities: { canEditWhiteboard: true, canControlSurface: true, canManageWhiteboard: true },
    });
    ctrl.applyRemoteEphemeral("sess_a", "u_a", "Alice", {
      kind: "stroke.start",
      strokeId: "st_1",
      pageId: "page_1",
      tool: "pen",
      color: "#000",
      size: 4,
      opacity: 1,
      point: [0, 0, 0.5],
    });
    // Another session must not append to or cancel Alice's stroke
    ctrl.applyRemoteEphemeral("sess_b", "u_b", "Bob", {
      kind: "stroke.points",
      strokeId: "st_1",
      pageId: "page_1",
      points: [[10, 10, 0.5]],
    });
    ctrl.applyRemoteEphemeral("sess_b", "u_b", "Bob", {
      kind: "stroke.end",
      strokeId: "st_1",
      pageId: "page_1",
    });
    expect(ctrl.getLiveStrokesForPage("page_1")).toHaveLength(1);
    expect(ctrl.getLiveStrokesForPage("page_1")[0].points).toHaveLength(1);

    // Owner's points are capped at 4,096
    const batch = Array.from({ length: 200 }, (_, i) => [i, i, 0.5] as [number, number, number]);
    for (let i = 0; i < 30; i += 1) {
      ctrl.applyRemoteEphemeral("sess_a", "u_a", "Alice", {
        kind: "stroke.points",
        strokeId: "st_1",
        pageId: "page_1",
        points: batch,
      });
    }
    expect(ctrl.getLiveStrokesForPage("page_1")[0].points.length).toBeLessThanOrEqual(4_096);

    // Owner can cleanly end their own stroke
    ctrl.applyRemoteEphemeral("sess_a", "u_a", "Alice", {
      kind: "stroke.end",
      strokeId: "st_1",
      pageId: "page_1",
    });
    expect(ctrl.getLiveStrokesForPage("page_1")).toHaveLength(0);
  });

  it("enforces strict tool <-> selection invariants and clears stale eraser cursors", () => {
    const store = new BoardStore({ initialDocument: createEmptyBoardDocument("page_1") });
    const ctrl = new BoardController(store, {
      initialCapabilities: { canEditWhiteboard: true, canControlSurface: true, canManageWhiteboard: true },
    });
    expect(ctrl.ui.tool).toBe("pen");
    expect(ctrl.ui.strokeSize).toBe(3.5);

    ctrl.setTool("eraser");
    ctrl.setEraserCursor({ pageId: "page_1", x: 50, y: 50, radius: 14 });
    expect(ctrl.getEraserCursor()).not.toBeNull();

    // Selecting an element promotes tool to "select" and clears eraser cursor
    ctrl.select(["img_1"]);
    expect(ctrl.ui.tool).toBe("select");
    expect(ctrl.ui.selectedIds.has("img_1")).toBe(true);
    expect(ctrl.getEraserCursor()).toBeNull();

    // Switching to pen/eraser/laser via setTool or patchUi clears selection & editing immediately
    ctrl.setTransforming(true);
    ctrl.setTool("pen");
    expect(ctrl.ui.tool).toBe("pen");
    expect(ctrl.ui.selectedIds.size).toBe(0);
    expect(ctrl.ui.editingElementId).toBeNull();
    expect(ctrl.ui.isTransforming).toBe(false);

    ctrl.select(["img_1"]);
    ctrl.patchUi({ tool: "laser" });
    expect(ctrl.ui.tool).toBe("laser");
    expect(ctrl.ui.selectedIds.size).toBe(0);
  });

  it("applies and reconciles remote real-time erase.preview ephemeral events", () => {
    const store = new BoardStore({ initialDocument: createEmptyBoardDocument("page_1") });
    const ctrl = new BoardController(store, {
      initialCapabilities: { canEditWhiteboard: true, canControlSurface: true, canManageWhiteboard: true },
    });
    ctrl.insertElements([
      {
        id: "str_erase_1",
        type: "stroke",
        pageId: "page_1",
        zIndex: "a0",
        x: 10,
        y: 10,
        w: 40,
        h: 40,
        rotation: 0,
        locked: false,
        tool: "pen",
        color: "#111827",
        size: 3.5,
        opacity: 1,
        points: [[0, 0, 0.5], [40, 40, 0.5]],
      },
    ]);

    ctrl.applyRemoteEphemeral("sess_peer", "u_peer", "Peer", {
      kind: "erase.preview",
      pageId: "page_1",
      elementIds: ["str_erase_1"],
      active: true,
    });
    expect(ctrl.getHiddenStaticIdsForPage("page_1").has("str_erase_1")).toBe(true);

    // Reconciling committed delete clears the remote erase preview
    ctrl.reconcileCommittedOp({ op: "element.delete", elementIds: ["str_erase_1"] });
    expect(ctrl.getHiddenStaticIdsForPage("page_1").has("str_erase_1")).toBe(false);

    // Peer departure also clears active erase previews
    ctrl.applyRemoteEphemeral("sess_peer", "u_peer", "Peer", {
      kind: "erase.preview",
      pageId: "page_1",
      elementIds: ["str_erase_1"],
      active: true,
    });
    ctrl.clearPeerEphemeral("sess_peer");
    expect(ctrl.getHiddenStaticIdsForPage("page_1").size).toBe(0);
  });

  it("acknowledges committed non-idempotent table.resize on full-snapshot hydrate via committedClientOpIds", () => {
    const doc = createEmptyBoardDocument("page_1");
    doc.elements.tbl_1 = {
      id: "tbl_1",
      pageId: "page_1",
      zIndex: "a0",
      type: "table",
      x: 0,
      y: 0,
      w: 300,
      h: 80,
      rotation: 0,
      locked: false,
      headerRow: false,
      color: "#000000",
      cells: [["a", "b"]],
    };
    const sent: Array<{ id: string; op: BoardOp }> = [];
    const store = new BoardStore({
      initialDocument: doc,
      onLocalOp: (id, op) => sent.push({ id, op }),
    });
    const resizeOp: BoardOp = {
      op: "table.resize",
      elementId: "tbl_1",
      axis: "row",
      action: "append",
      index: 1,
      values: ["", ""],
      extent: 120,
    };
    expect(store.dispatch(resizeOp)).toBe(true);
    expect(sent).toHaveLength(1);
    const committedId = sent[0].id;

    // Server committed the op and later sends a full-snapshot welcome containing the updated doc + committedClientOpIds.
    const serverDoc = structuredClone(store.document);
    const pendingAfterHydrate = store.hydrate(50, serverDoc, {
      preservePending: true,
      committedClientOpIds: [committedId],
    });
    expect(pendingAfterHydrate).toHaveLength(0);
    expect(store.getPendingOps()).toHaveLength(0);
    const tbl = store.document.elements.tbl_1;
    expect(tbl?.type === "table" && tbl.cells).toHaveLength(2);
    // Settling a value-dependent table.resize via full snapshot without `confirmedBefore`
    // intentionally drops its undo entry so a stale pre-disconnect extent cannot overwrite peers.
    expect(store.canUndo).toBe(false);
  });

  it("flushes deferred edits when a prior pending op is invalidated by a remote delete without wedging", () => {
    const doc = createEmptyBoardDocument("page_1");
    doc.elements.s1 = {
      id: "s1",
      pageId: "page_1",
      zIndex: "a0",
      type: "shape",
      kind: "rect",
      x: 0,
      y: 0,
      w: 50,
      h: 50,
      rotation: 0,
      locked: false,
      strokeColor: "#000",
      fillColor: "",
      strokeWidth: 2,
      dash: "solid",
      opacity: 1,
    };
    const sent: Array<{ id: string; op: BoardOp }> = [];
    const store = new BoardStore({
      initialDocument: doc,
      onLocalOp: (id, op) => sent.push({ id, op }),
    });
    // Alice moves s1, then immediately hits Undo (deferred behind pending move), then draws a new shape s2 (also deferred)
    expect(store.dispatch({ op: "element.patch", elementId: "s1", patch: { x: 100 } })).toBe(true);
    expect(store.undo()).toBe(true);
    expect(
      store.dispatch({
        op: "element.upsert",
        element: { ...doc.elements.s1, id: "s2", zIndex: "a1", x: 200 },
      }),
    ).toBe(true);
    expect(sent).toHaveLength(1);

    // Bob deletes s1 on the server -> Alice's pending move becomes invalidated; deferred queue must flush s2 cleanly!
    expect(store.applyRemoteOp(1, "bob", { op: "element.delete", elementIds: ["s1"] })).toBe(true);
    expect(store.document.elements.s1).toBeUndefined();
    expect(store.document.elements.s2).toBeDefined();
    expect(sent.some((item) => item.op.op === "element.upsert" && item.op.element.id === "s2")).toBe(true);
  });

  it("unbinds nudged bound arrows when moved without their target", () => {
    const doc = createEmptyBoardDocument("page_1");
    const ellipse: ShapeElement = {
      id: "ell_1",
      type: "shape",
      kind: "ellipse",
      pageId: "page_1",
      zIndex: "a0",
      x: 100,
      y: 100,
      w: 100,
      h: 100,
      rotation: 0,
      locked: false,
      strokeColor: "#000",
      fillColor: "#fff",
      strokeWidth: 2,
      dash: "solid",
      opacity: 1,
    };
    const boundArrow: ShapeElement = {
      id: "arr_bound",
      type: "shape",
      kind: "arrow",
      pageId: "page_1",
      zIndex: "a2",
      x: 200,
      y: 150,
      w: 120,
      h: 0,
      rotation: 0,
      locked: false,
      strokeColor: "#000",
      fillColor: "transparent",
      strokeWidth: 2,
      dash: "solid",
      opacity: 1,
      points: [[0, 0], [120, 0]],
      startBinding: { elementId: "ell_1", anchorX: 1, anchorY: 0.5 },
    };
    doc.elements.ell_1 = ellipse;
    doc.elements.arr_bound = boundArrow;
    const store = new BoardStore({ initialDocument: doc });
    const ctrl = new BoardController(store, {
      initialCapabilities: { canEditWhiteboard: true, canControlSurface: true, canManageWhiteboard: true },
    });
    ctrl.select(["arr_bound"]);
    expect(ctrl.nudgeSelected(20, 10)).toBe(true);
    const nudged = ctrl.document.elements.arr_bound as ShapeElement;
    expect(nudged.startBinding).toBeNull();
    expect(nudged.x).toBe(220);
    expect(nudged.y).toBe(160);
  });

  it("adapts black/white ink on dark background via store.subscribe for toggle, undo/redo, and remote updates (r2 #3)", () => {
    const store = new BoardStore({ initialDocument: createEmptyBoardDocument("page_1") });
    const ctrl = new BoardController(store, {
      initialCapabilities: { canEditWhiteboard: true, canControlSurface: true, canManageWhiteboard: true },
    });
    expect(ctrl.ui.strokeColor).toBe("#111827");

    // Local toggle -> white ink
    expect(ctrl.setPageBackground("page_1", "dark")).toBe(true);
    expect(ctrl.ui.strokeColor).toBe("#ffffff");

    // Undo -> adapts back to black ink
    expect(store.undo()).toBe(true);
    expect(ctrl.ui.strokeColor).toBe("#111827");

    // Redo -> adapts back to white ink
    expect(store.redo()).toBe(true);
    expect(ctrl.ui.strokeColor).toBe("#ffffff");

    // Remote collaborator switches page back to light -> adapts to black ink
    expect(store.applyRemoteOp(1, "peer", { op: "page.update", pageId: "page_1", patch: { background: "white-grid" } })).toBe(true);
    expect(ctrl.ui.strokeColor).toBe("#111827");
  });

  it("supports O(1) head-ack fast path, 500-step history roll-off notice, duplicate bounds clamping, and KaTeX maxSize", () => {
    // 1. O(1) head-ack fast path in applyRemoteOp
    const sent: Array<{ id: string; op: BoardOp }> = [];
    const doc = createEmptyBoardDocument("page_1");
    doc.elements.r1 = {
      id: "r1",
      type: "shape",
      kind: "rect",
      pageId: "page_1",
      zIndex: "a0",
      x: 10,
      y: 10,
      w: 50,
      h: 50,
      rotation: 0,
      locked: false,
      strokeColor: "#000",
      fillColor: "#fff",
      strokeWidth: 2,
      dash: "solid",
      opacity: 1,
    };
    const store = new BoardStore({
      initialDocument: doc,
      actorProvider: () => ({ userId: "alice", userName: "Alice" }),
      onLocalOp: (id, op) => sent.push({ id, op }),
    });
    expect(store.dispatch({ op: "element.patch", elementId: "r1", patch: { x: 20 } })).toBe(true);
    expect(store.dispatch({ op: "element.patch", elementId: "r1", patch: { x: 30 } })).toBe(true);
    const effectiveBeforeAck = store.document;
    // Acking head pending[0] via applyRemoteOp preserves effectiveDoc reference in O(1)!
    expect(store.applyRemoteOp(1, "alice", sent[0].op, sent[0].id)).toBe(true);
    expect(store.document).toBe(effectiveBeforeAck);
    expect(store.pendingCount).toBe(1);
    expect(store.applyRemoteOp(2, "alice", sent[1].op, sent[1].id)).toBe(true);
    expect(store.pendingCount).toBe(0);
    expect(store.document.elements.r1.x).toBe(30);

    // 2. 500-step history roll-off notification
    let trimmedCount = 0;
    const histStore = new BoardStore({
      initialDocument: createEmptyBoardDocument("page_1"),
      onHistoryTrimmed: () => { trimmedCount += 1; },
    });
    histStore.dispatch({
      op: "element.upsert",
      element: doc.elements.r1,
    });
    for (let i = 1; i <= 500; i += 1) {
      histStore.dispatch({ op: "element.patch", elementId: "r1", patch: { x: i } });
    }
    expect(trimmedCount).toBe(1);

    // 3. duplicateSelected clamps/wraps within page bounds
    const ctrl = new BoardController(histStore, {
      initialCapabilities: { canEditWhiteboard: true, canControlSurface: true, canManageWhiteboard: true },
    });
    const page = ctrl.document.pages[0];
    histStore.dispatch({ op: "element.patch", elementId: "r1", patch: { x: page.width - 55, y: page.height - 55 } });
    ctrl.select(["r1"]);
    for (let i = 0; i < 6; i += 1) {
      expect(ctrl.duplicateSelected(24)).toBe(true);
      const dup = ctrl.getSelectedElements()[0];
      expect(dup.x).toBeGreaterThanOrEqual(0);
      expect(dup.x + dup.w).toBeLessThanOrEqual(page.width);
      expect(dup.y).toBeGreaterThanOrEqual(0);
      expect(dup.y + dup.h).toBeLessThanOrEqual(page.height);
    }

    // 4. KaTeX maxSize / maxExpand guard
    const huge = renderMathToHtml("\\rule{999em}{999em}", { syntax: "latex" });
    expect(huge.html).not.toContain("999em");
  });

  it("clears selection, editing, and transforming centrally on activePageId change so Delete never deletes page 1 items", () => {
    const doc = createEmptyBoardDocument("page_1");
    doc.pages.push(createPageRecord({ id: "page_2", name: "Page 2" }));
    doc.elements.p1_box = {
      id: "p1_box",
      type: "shape",
      kind: "rect",
      pageId: "page_1",
      zIndex: "a0",
      x: 20,
      y: 20,
      w: 100,
      h: 60,
      rotation: 0,
      locked: false,
      strokeColor: "#111827",
      fillColor: "#ffffff",
      strokeWidth: 2,
      dash: "solid",
      opacity: 1,
    };
    const store = new BoardStore({ initialDocument: doc });
    store.hydrate(0, doc);
    const ctrl = new BoardController(store, {
      initialCapabilities: { canEditWhiteboard: true, canControlSurface: true, canManageWhiteboard: false },
    });

    ctrl.patchUi({ tool: "select", selectedIds: new Set(["p1_box"]), editingElementId: "p1_box", isTransforming: true });
    expect(ctrl.ui.selectedIds.has("p1_box")).toBe(true);

    // Presenter switches page via patchUi({ activePageId: "page_2" })
    ctrl.patchUi({ activePageId: "page_2" });
    expect(ctrl.ui.activePageId).toBe("page_2");
    expect(ctrl.ui.selectedIds.size).toBe(0);
    expect(ctrl.ui.editingElementId).toBeNull();
    expect(ctrl.ui.isTransforming).toBe(false);

    // Pressing Delete does NOT delete p1_box on page 1
    expect(ctrl.deleteSelected()).toBe(false);
    expect(store.document.elements.p1_box).toBeDefined();

    // Explicitly passing selectedIds with activePageId (e.g. focusElements) still selects the targets
    ctrl.patchUi({ activePageId: "page_1", selectedIds: new Set(["p1_box"]) });
    expect(ctrl.ui.selectedIds.has("p1_box")).toBe(true);
    expect(ctrl.ui.editingElementId).toBeNull();
  });

  it("computes exact closed-form quadratic Bezier bounding box for curved lines where extrema occur at t != 0.5", () => {
    const doc = createEmptyBoardDocument("page_1");
    // Diagonal line from (0, 0) -> (100, 100) with bend = 150*sqrt(2) (~212.132):
    // normal is (-1/sqrt(2), 1/sqrt(2)), so bendControl is (50 - 150, 50 + 150) = (-100, 200).
    // At t=0.5: x = 0.25*0 + 0.5*(-100) + 0.25*100 = -25, y = 0.25*0 + 0.5*200 + 0.25*100 = 125.
    // Exact X extremum: denomX = 0 - 2(-100) + 100 = 300, tx = (0 - (-100))/300 = 1/3 -> x(1/3) = -100/3 = -33.333...
    // Exact Y extremum: denomY = 0 - 2(200) + 100 = -300, ty = (0 - 200)/(-300) = 2/3 -> y(2/3) = 400/3 = 133.333...
    const curvedLine: ShapeElement = {
      id: "curve_1",
      type: "shape",
      kind: "line",
      pageId: "page_1",
      zIndex: "a0",
      x: 0,
      y: 0,
      w: 100,
      h: 100,
      rotation: 0,
      locked: false,
      strokeColor: "#111827",
      fillColor: "transparent",
      strokeWidth: 2,
      dash: "solid",
      opacity: 1,
      points: [[0, 0], [100, 100]],
      bend: 150 * Math.SQRT2,
    };
    doc.elements.curve_1 = curvedLine;

    const bounds = selectionBounds([curvedLine], doc)!;
    expect(bounds.x).toBeCloseTo(-100 / 3, 2);
    expect(bounds.y).toBeCloseTo(0, 2);
    expect(bounds.x + bounds.w).toBeCloseTo(100, 2);
    expect(bounds.y + bounds.h).toBeCloseTo(400 / 3, 2);

    // Marquee touching only the overhang near x=-32 (beyond midpoint x=-25) MUST hit the curve!
    const hits = hitTestPageMarquee(doc, "page_1", { x: -33, y: 10, w: 4, h: 60 });
    expect(hits.map((e) => e.id)).toEqual(["curve_1"]);
  });
});
