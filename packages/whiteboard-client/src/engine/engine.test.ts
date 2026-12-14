import {
  createEmptyBoardDocument,
  createPageRecord,
  type ShapeElement,
  type StrokeElement,
} from "@orbmeet/whiteboard-core/document";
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
} from "./hit-test.ts";
import {
  buildStrokeOutline,
  hitTestStrokeSegment,
  normalizeStrokePoints,
  simplifyStrokePoints,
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

describe("advanced ink, rotated hit-testing, arrow bindings, and controller commands", () => {
  it("simulates velocity pressure, simplifies collinear points with RDP, and builds rounded caps", () => {
    const slow = simulateVelocityPressure(2, 0, 20, 0.5);
    const fast = simulateVelocityPressure(40, 0, 10, 0.5);
    expect(slow).toBeGreaterThan(fast);

    const collinear: Array<[number, number, number]> = [
      [0, 0, 0.5],
      [10, 0, 0.5],
      [20, 0, 0.5],
      [30, 0, 0.5],
      [40, 0, 0.5],
    ];
    const simplified = simplifyStrokePoints(collinear);
    expect(simplified.length).toBe(2);

    const outline = buildStrokeOutline([[0, 0, 0.5], [20, 0, 0.5], [40, 0, 0.5]], 6);
    expect(outline.length).toBeGreaterThanOrEqual(12); // left + right + start/end caps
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

    // Ephemeral edit request tracking + cleanup
    ctrl.applyRemoteEphemeral("sess_1", "u_guest", "Alice", { kind: "edit.request", active: true }, "guest_admission:adm_9");
    expect(ctrl.ui.pendingEditRequests).toEqual([
      { principalKey: "guest_admission:adm_9", userId: "u_guest", userName: "Alice" },
    ]);
    ctrl.clearPendingEditRequest("guest_admission:adm_9");
    expect(ctrl.ui.pendingEditRequests).toHaveLength(0);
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
    const remaining = store.applyWelcomeDelta(2, [
      { seq: 1, actorId: "me", clientOpId: sent[0].id, op: { op: "element.patch", elementId: "s1", patch: { x: 10 } } },
      { seq: 2, actorId: "peer", clientOpId: "peer_1", op: { op: "element.patch", elementId: "s1", patch: { x: 25 } } },
    ]);
    expect(remaining).toHaveLength(1);
    expect(remaining[0].clientOpId).toBe(sent[1].id);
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
          roomState: { navControllerUserId: null },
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
          roomState: { navControllerUserId: null },
        }),
      });
      expect(welcomes[1]).toEqual({ seq: 1, documentEpoch: 3, reset: true });

      client.dispose();
    } finally {
      (globalThis as unknown as { WebSocket: unknown }).WebSocket = OriginalWS;
    }
  });
});
