import { describe, expect, it } from "vitest";
import { createEmptyBoardDocument, createPageRecord, type ShapeElement, type TableElement } from "@orbmeet/whiteboard-core/document";
import { applyBoardOp, resolveCollaborativeUndoOp, type AtomicBoardOp, type BoardOp } from "@orbmeet/whiteboard-core/ops";
import { BoardStore } from "./store.ts";

function makeRect(pageId: string, id = "r1", x = 0, y = 0): ShapeElement {
  return {
    id,
    type: "shape",
    kind: "rect",
    pageId,
    zIndex: "a0",
    x,
    y,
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
}

function makeTable(pageId: string, id = "tbl1", cells: string[][] = [["old"]]): TableElement {
  return {
    id,
    type: "table",
    pageId,
    zIndex: "a0",
    x: 10,
    y: 20,
    w: 200,
    h: 80,
    rotation: 0,
    locked: false,
    cells,
    headerRow: false,
    color: "#111827",
  };
}

describe("collaborative whiteboard history invariants", () => {
  it("preserves a collaborator's field edit across repeated undo/redo cycles", () => {
    const doc = createEmptyBoardDocument();
    const pageId = doc.pages[0].id;
    doc.elements.r1 = makeRect(pageId, "r1", 0, 0);

    const store = new BoardStore();
    const sent: Array<{ id: string; op: BoardOp }> = [];
    store.setActorProvider(() => ({ userId: "alice", userName: "Alice" }));
    store.setLocalOpSink((id, op) => sent.push({ id, op }));
    store.hydrate(0, doc);

    let seq = 0;
    const commitNext = () => {
      const next = sent.shift()!;
      seq += 1;
      expect(store.applyRemoteOp(seq, "alice", next.op, next.id)).toBe(true);
    };

    // Alice moves (0,0) -> (50,60)
    expect(store.dispatch({ op: "element.patch", elementId: "r1", patch: { x: 50, y: 60 } })).toBe(true);
    commitNext();

    // Bob sets x = 99
    seq += 1;
    expect(store.applyRemoteOp(seq, "bob", { op: "element.patch", elementId: "r1", patch: { x: 99 } })).toBe(true);

    // Cycle 1: Undo -> Redo
    expect(store.undo()).toBe(true);
    commitNext();
    expect(store.document.elements.r1).toMatchObject({ x: 99, y: 0 });

    expect(store.redo()).toBe(true);
    commitNext();
    expect(store.document.elements.r1).toMatchObject({ x: 99, y: 60 });

    // Cycle 2: Undo -> Redo MUST still preserve Bob's x = 99
    expect(store.undo()).toBe(true);
    commitNext();
    expect(store.document.elements.r1).toMatchObject({ x: 99, y: 0 });

    expect(store.redo()).toBe(true);
    commitNext();
    expect(store.document.elements.r1).toMatchObject({ x: 99, y: 60 });
  });

  it("never restores stale pre-disconnect data after full-snapshot reconnect", () => {
    const initial = createEmptyBoardDocument();
    const pageId = initial.pages[0].id;
    initial.elements.tbl1 = makeTable(pageId, "tbl1", [["old"]]);

    const store = new BoardStore();
    const sent: Array<{ id: string; op: BoardOp }> = [];
    store.setActorProvider(() => ({ userId: "alice", userName: "Alice" }));
    store.setLocalOpSink((id, op) => sent.push({ id, op }));
    store.hydrate(0, initial);

    // Alice writes `mine` offline
    expect(store.dispatch({ op: "table.cell", elementId: "tbl1", row: 0, column: 0, value: "mine" })).toBe(true);
    const aliceOpId = sent[0].id;

    // Server commits Bob's `peer`, then Alice's `mine`
    let serverDoc = initial;
    const bobRes = applyBoardOp(
      serverDoc,
      { op: "table.cell", elementId: "tbl1", row: 0, column: 0, value: "peer" },
      { userId: "bob", userName: "Bob", trustAuthorship: true },
    );
    expect(bobRes.ok).toBe(true);
    serverDoc = bobRes.ok ? bobRes.doc : serverDoc;
    const aliceRes = applyBoardOp(
      serverDoc,
      { op: "table.cell", elementId: "tbl1", row: 0, column: 0, value: "mine" },
      { userId: "alice", userName: "Alice", trustAuthorship: true },
    );
    expect(aliceRes.ok).toBe(true);
    serverDoc = aliceRes.ok ? aliceRes.doc : serverDoc;

    // Full snapshot reconnect acknowledges Alice's op without intermediate delta
    store.hydrate(2, serverDoc, { preservePending: true, committedClientOpIds: [aliceOpId] });

    // Undo must NOT revert to stale `old`
    store.undo();
    const cell = store.document.elements.tbl1?.type === "table" ? store.document.elements.tbl1.cells[0]?.[0] : null;
    expect(cell).not.toBe("old");
  });

  it("refuses to delete a collaborator-modified created element on creator Undo", () => {
    const initial = createEmptyBoardDocument();
    const pageId = initial.pages[0].id;

    const store = new BoardStore();
    const failures: string[] = [];
    store.setActorProvider(() => ({ userId: "alice", userName: "Alice" }));
    store.setHistoryFailureHandler((msg) => failures.push(msg));
    store.hydrate(0, initial);

    const tbl = makeTable(pageId, "tbl1", [[""]]);
    expect(store.dispatch({ op: "element.upsert", element: tbl })).toBe(true);
    // Bob edits cell (0,0)
    expect(
      store.applyRemoteOp(1, "bob", { op: "table.cell", elementId: "tbl1", row: 0, column: 0, value: "Bob's note" }),
    ).toBe(true);

    // Alice presses Undo -> must NOT delete Bob's contribution
    expect(store.undo()).toBe(false);
    expect(store.document.elements.tbl1).toBeDefined();
    expect(failures.length).toBe(1);
  });

  it("retires a conflicted table row removal so the next Undo reaches earlier edits", () => {
    const initial = createEmptyBoardDocument();
    const pageId = initial.pages[0].id;
    initial.elements.tbl1 = makeTable(pageId, "tbl1", [["a"]]);

    const store = new BoardStore();
    const failures: string[] = [];
    store.setActorProvider(() => ({ userId: "alice", userName: "Alice" }));
    store.setHistoryFailureHandler((msg) => failures.push(msg));
    store.hydrate(0, initial);

    // Move table, then append a row
    expect(store.dispatch({ op: "element.patch", elementId: "tbl1", patch: { x: 80 } })).toBe(true);
    expect(
      store.dispatch({
        op: "table.resize",
        elementId: "tbl1",
        axis: "row",
        action: "append",
        index: 1,
        values: [""],
        extent: 120,
      }),
    ).toBe(true);

    // Bob writes into the newly appended row
    expect(
      store.applyRemoteOp(1, "bob", { op: "table.cell", elementId: "tbl1", row: 1, column: 0, value: "Bob" }),
    ).toBe(true);

    // First Undo reports conflict and retires the blocked row removal
    expect(store.undo()).toBe(false);
    expect(failures.length).toBe(1);

    // Second Undo succeeds and reverts Alice's earlier table move
    expect(store.undo()).toBe(true);
    expect(store.document.elements.tbl1?.x).toBe(10);
  });

  it("preserves collaborator-inserted page positions when undoing a page reorder", () => {
    const initial = createEmptyBoardDocument();
    const pageA = initial.pages[0];
    const pageB = createPageRecord({ id: "page_b", name: "Page 2" });
    initial.pages.push(pageB);

    const store = new BoardStore();
    store.setActorProvider(() => ({ userId: "alice", userName: "Alice" }));
    store.hydrate(0, initial);

    // Alice reorders [A, B] -> [B, A]
    expect(store.dispatch({ op: "page.reorder", pageIds: [pageB.id, pageA.id] })).toBe(true);

    // Bob inserts X at the beginning -> [X, B, A]
    const pageX = createPageRecord({ id: "page_x", name: "Page X" });
    expect(store.applyRemoteOp(1, "bob", { op: "page.insert", page: pageX, index: 0 })).toBe(true);
    expect(store.document.pages.map((p) => p.id)).toEqual([pageX.id, pageB.id, pageA.id]);

    // Alice undoes -> X stays at index 0, giving [X, A, B]
    expect(store.undo()).toBe(true);
    expect(store.document.pages.map((p) => p.id)).toEqual([pageX.id, pageA.id, pageB.id]);
  });

  it("attaches server-side collaborative guard for element.upsert creation undo", () => {
    const initial = createEmptyBoardDocument();
    const pageId = initial.pages[0].id;
    const sent: Array<{ id: string; op: BoardOp; guard?: { expectedOp: BoardOp } }> = [];
    const store = new BoardStore({
      initialDocument: initial,
      actorProvider: () => ({ userId: "alice", userName: "Alice" }),
      onLocalOp: (id, op, guard) => sent.push({ id, op, guard }),
    });
    store.hydrate(0, initial);

    const shape = makeRect(pageId, "s_new", 10, 20);
    expect(store.dispatch({ op: "element.upsert", element: shape })).toBe(true);
    const createMsg = sent.shift()!;
    expect(store.applyRemoteOp(1, "alice", createMsg.op, createMsg.id)).toBe(true);

    expect(store.undo()).toBe(true);
    const undoMsg = sent.shift()!;
    expect(undoMsg.op).toEqual({ op: "element.delete", elementIds: ["s_new"] });
    expect(undoMsg.guard?.expectedOp).toMatchObject({ op: "element.upsert", element: { id: "s_new" } });
  });

  it("treats replacement element.upsert and table.resize append as value-dependent across full snapshot", () => {
    const initial = createEmptyBoardDocument();
    const pageId = initial.pages[0].id;
    initial.elements.r1 = makeRect(pageId, "r1", 0, 0);
    initial.elements.tbl1 = makeTable(pageId, "tbl1", [["a"]]);

    const sent: Array<{ id: string; op: BoardOp }> = [];
    const store = new BoardStore({
      initialDocument: initial,
      actorProvider: () => ({ userId: "alice", userName: "Alice" }),
      onLocalOp: (id, op) => sent.push({ id, op }),
    });
    store.hydrate(0, initial);

    // Alice replaces existing r1 with x=50 and appends a table row while offline
    expect(store.dispatch({ op: "element.upsert", element: makeRect(pageId, "r1", 50, 0) })).toBe(true);
    expect(
      store.dispatch({
        op: "table.resize",
        elementId: "tbl1",
        axis: "row",
        action: "append",
        index: 1,
        values: [""],
        extent: 116,
      }),
    ).toBe(true);
    const opIds = sent.map((s) => s.id);

    // Server committed Bob's edits first (r1.x=99, tbl1.h=110), then Alice's ops
    const serverDoc = structuredClone(store.document);
    store.hydrate(10, serverDoc, { preservePending: true, committedClientOpIds: opIds });

    // Neither replacement upsert nor table.resize append may stay undoable with stale pre-disconnect values
    expect(store.canUndo).toBe(false);
  });

  it("discards an untouched empty text element without leaving a resurrectable undo entry", () => {
    const initial = createEmptyBoardDocument();
    const pageId = initial.pages[0].id;
    const store = new BoardStore({ initialDocument: initial });
    store.hydrate(0, initial);

    expect(store.dispatch({ op: "element.upsert", element: makeRect(pageId, "empty_txt", 10, 10) })).toBe(true);
    expect(store.canUndo).toBe(true);
    expect(store.discardUntouchedElement("empty_txt")).toBe(true);
    expect(store.document.elements.empty_txt).toBeUndefined();
    expect(store.canUndo).toBe(false);
    expect(store.canRedo).toBe(false);
  });

  it("preserves redo after duplicate reconnect ack on undo", () => {
    const initial = createEmptyBoardDocument();
    const pageId = initial.pages[0].id;
    initial.elements.r1 = makeRect(pageId, "r1", 0, 0);

    const sent: Array<{ id: string; op: BoardOp }> = [];
    const store = new BoardStore({
      initialDocument: initial,
      actorProvider: () => ({ userId: "alice", userName: "Alice" }),
      onLocalOp: (id, op) => sent.push({ id, op }),
    });
    store.hydrate(0, initial);

    expect(store.dispatch({ op: "element.patch", elementId: "r1", patch: { x: 40 } })).toBe(true);
    const editMsg = sent.shift()!;
    expect(store.applyRemoteOp(1, "alice", editMsg.op, editMsg.id)).toBe(true);

    expect(store.undo()).toBe(true);
    const undoMsg = sent.shift()!;
    // Commit the undo on server without clientOpId (advancing confirmedSeq = 2 with x = 0),
    // then deliver the duplicate reconnect ack (seq <= confirmedSeq) which skips rebaseInverse.
    expect(store.applyRemoteOp(2, "alice", undoMsg.op)).toBe(true);
    expect(store.applyRemoteOp(2, "alice", undoMsg.op, undoMsg.id)).toBe(true);

    expect(store.canRedo).toBe(true);
    expect(store.redo()).toBe(true);
    expect(store.document.elements.r1?.x).toBe(40);
  });

  it("never double-compensates table resize undo across client preview, server resolution, in-flight resize, and clamping", () => {
    const initial = createEmptyBoardDocument();
    const pageId = initial.pages[0].id;
    initial.elements.tbl1 = { ...makeTable(pageId, "tbl1", [["a", "b"], ["c", "d"]]), h: 120 };

    const sent: Array<{ id: string; op: BoardOp; guard?: { expectedOp: BoardOp } }> = [];
    const store = new BoardStore({
      initialDocument: initial,
      actorProvider: () => ({ userId: "alice", userName: "Alice" }),
      onLocalOp: (id, op, guard) => sent.push({ id, op, guard }),
    });
    store.hydrate(0, initial);

    let serverDoc = initial;
    let seq = 0;

    // 1. Alice appends a row (+36px: 120 -> 156)
    expect(store.dispatch({
      op: "table.resize",
      elementId: "tbl1",
      axis: "row",
      action: "append",
      index: 2,
      values: ["", ""],
      extent: 156,
    })).toBe(true);
    const appendMsg = sent.shift()!;
    const s1 = applyBoardOp(serverDoc, appendMsg.op, { userId: "alice", userName: "Alice" });
    expect(s1.ok).toBe(true);
    if (!s1.ok) return;
    serverDoc = s1.doc;
    seq += 1;
    expect(store.applyRemoteOp(seq, "alice", s1.normalizedOp, appendMsg.id)).toBe(true);

    // 2. Bob resizes table height to 200
    const bobResize: BoardOp = { op: "element.patch", elementId: "tbl1", patch: { h: 200 } };
    const s2 = applyBoardOp(serverDoc, bobResize, { userId: "bob", userName: "Bob" });
    expect(s2.ok).toBe(true);
    if (!s2.ok) return;
    serverDoc = s2.doc;
    seq += 1;
    expect(store.applyRemoteOp(seq, "bob", s2.normalizedOp)).toBe(true);

    // 3. Alice undoes row append: client preview MUST be 200 - 36 = 164
    expect(store.undo()).toBe(true);
    expect(store.document.elements.tbl1.h).toBe(164);
    const undoMsg = sent.shift()!;
    expect(undoMsg.guard).toBeDefined();

    // 3a. Server resolves against serverDoc (h=200) -> MUST ALSO be 164 (NOT 208!)
    const serverResolvedSame = resolveCollaborativeUndoOp(serverDoc, undoMsg.guard!.expectedOp, undoMsg.op);
    expect(serverResolvedSame.kind).toBe("apply");
    if (serverResolvedSame.kind !== "apply") return;
    const appliedSame = applyBoardOp(serverDoc, serverResolvedSame.op, { userId: "alice", userName: "Alice" });
    expect(appliedSame.ok && appliedSame.doc.elements.tbl1.h).toBe(164);

    // 3b. Bob resizes AGAIN to h=240 while Alice's undo is in flight!
    const bobInFlight: BoardOp = { op: "element.patch", elementId: "tbl1", patch: { h: 240 } };
    const s3 = applyBoardOp(serverDoc, bobInFlight, { userId: "bob", userName: "Bob" });
    expect(s3.ok).toBe(true);
    if (!s3.ok) return;
    serverDoc = s3.doc;
    seq += 1;
    expect(store.applyRemoteOp(seq, "bob", s3.normalizedOp)).toBe(true);

    // Server resolves Alice's in-flight undo against h=240 -> exact 240 - 36 = 204!
    const serverResolvedInFlight = resolveCollaborativeUndoOp(serverDoc, undoMsg.guard!.expectedOp, undoMsg.op);
    expect(serverResolvedInFlight.kind).toBe("apply");
    if (serverResolvedInFlight.kind !== "apply") return;
    const s4 = applyBoardOp(serverDoc, serverResolvedInFlight.op, { userId: "alice", userName: "Alice" });
    expect(s4.ok).toBe(true);
    if (!s4.ok) return;
    serverDoc = s4.doc;
    expect(serverDoc.elements.tbl1.h).toBe(204);
    seq += 1;
    expect(store.applyRemoteOp(seq, "alice", s4.normalizedOp, undoMsg.id)).toBe(true);
    expect(store.document.elements.tbl1.h).toBe(204);

    // 4. Clamping case: Alice redoes (+36 -> 240), Bob shrinks to h=60, Alice undoes (clamped to 48 on client),
    //    then Bob resizes to h=200 in flight -> server still uses exact delta 36 -> 200 - 36 = 164!
    expect(store.redo()).toBe(true);
    const redoMsg = sent.shift()!;
    const s5 = applyBoardOp(serverDoc, redoMsg.op, { userId: "alice", userName: "Alice" });
    expect(s5.ok).toBe(true);
    if (!s5.ok) return;
    serverDoc = s5.doc;
    seq += 1;
    expect(store.applyRemoteOp(seq, "alice", s5.normalizedOp, redoMsg.id)).toBe(true);

    const bobShrink: BoardOp = { op: "element.patch", elementId: "tbl1", patch: { h: 60 } };
    const s6 = applyBoardOp(serverDoc, bobShrink, { userId: "bob", userName: "Bob" });
    expect(s6.ok).toBe(true);
    if (!s6.ok) return;
    serverDoc = s6.doc;
    seq += 1;
    expect(store.applyRemoteOp(seq, "bob", s6.normalizedOp)).toBe(true);

    expect(store.undo()).toBe(true);
    expect(store.document.elements.tbl1.h).toBe(48); // clamped to minExtent=48 on client
    const clampedUndoMsg = sent.shift()!;

    // Bob resizes from 60 -> 200 before server sees clampedUndoMsg
    const s7 = applyBoardOp(serverDoc, { op: "element.patch", elementId: "tbl1", patch: { h: 200 } }, { userId: "bob", userName: "Bob" });
    expect(s7.ok).toBe(true);
    if (!s7.ok) return;
    const serverAfterClamp = resolveCollaborativeUndoOp(s7.doc, clampedUndoMsg.guard!.expectedOp, clampedUndoMsg.op);
    expect(serverAfterClamp.kind).toBe("apply");
    if (serverAfterClamp.kind !== "apply") return;
    const s8 = applyBoardOp(s7.doc, serverAfterClamp.op, { userId: "alice", userName: "Alice" });
    expect(s8.ok && s8.doc.elements.tbl1.h).toBe(164);
  });

  it("attaches per-chunk collaborativeGuard across 501 moved shapes so chunk 2 protects Bob's concurrent edit", () => {
    const initial = createEmptyBoardDocument();
    const pageId = initial.pages[0].id;
    const moveOps: AtomicBoardOp[] = [];
    for (let i = 0; i < 501; i += 1) {
      const id = `r_${i}`;
      initial.elements[id] = makeRect(pageId, id, i * 2, 0);
      moveOps.push({ op: "element.patch", elementId: id, patch: { x: i * 2 + 50 } });
    }

    const sent: Array<{ id: string; op: BoardOp; guard?: { expectedOp: BoardOp } }> = [];
    const store = new BoardStore({
      initialDocument: initial,
      actorProvider: () => ({ userId: "alice", userName: "Alice" }),
      onLocalOp: (id, op, guard) => sent.push({ id, op, guard }),
    });
    store.hydrate(0, initial);

    // Alice moves 501 shapes -> splits into 2 wire chunks
    expect(store.dispatch({ op: "batch", ops: moveOps })).toBe(true);
    expect(sent).toHaveLength(2);

    let serverDoc = initial;
    let seq = 0;
    while (sent.length > 0) {
      const msg = sent.shift()!;
      const res = applyBoardOp(serverDoc, msg.op, { userId: "alice", userName: "Alice" });
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      serverDoc = res.doc;
      seq += 1;
      expect(store.applyRemoteOp(seq, "alice", res.normalizedOp, msg.id)).toBe(true);
    }

    // Alice triggers Undo -> splits into 2 chunks, BOTH carrying collaborativeGuard!
    expect(store.undo()).toBe(true);
    expect(sent).toHaveLength(2);
    expect(sent[0].guard).toBeDefined();
    expect(sent[1].guard).toBeDefined();

    // Concurrently (before chunk 2 reaches server), Bob edits shape r_500 (which lives in chunk 2)
    const bobEdit = applyBoardOp(
      serverDoc,
      { op: "element.patch", elementId: "r_500", patch: { x: 9999 } },
      { userId: "bob", userName: "Bob" },
    );
    expect(bobEdit.ok).toBe(true);
    if (!bobEdit.ok) return;
    serverDoc = bobEdit.doc;

    // Server verifies chunk 2's collaborativeGuard -> detects conflict and protects Bob's edit!
    const chunk2 = sent.find((m) =>
      m.op.op === "element.patch"
        ? m.op.elementId === "r_500"
        : (m.op.op === "batch" && m.op.ops.some((sub) => sub.op === "element.patch" && sub.elementId === "r_500")),
    );
    expect(chunk2?.guard).toBeDefined();
    const guardCheck = resolveCollaborativeUndoOp(serverDoc, chunk2!.guard!.expectedOp, chunk2!.op);
    expect(guardCheck.kind).toBe("conflict");
  });

  it("preserves original createdBy on local delete-undo and skips O(1) fast path when server authorship differs", () => {
    const initial = createEmptyBoardDocument();
    const pageId = initial.pages[0].id;
    initial.elements.alice_rect = {
      ...makeRect(pageId, "alice_rect", 10, 20),
      createdBy: { id: "alice", name: "Alice" },
    };

    const sent: Array<{ id: string; op: BoardOp }> = [];
    const store = new BoardStore({
      initialDocument: initial,
      actorProvider: () => ({ userId: "bob", userName: "Bob" }),
      onLocalOp: (id, op) => sent.push({ id, op }),
    });
    store.hydrate(0, initial);

    // Bob deletes Alice's shape and server commits
    expect(store.dispatch({ op: "element.delete", elementIds: ["alice_rect"] })).toBe(true);
    const delMsg = sent.shift()!;
    expect(store.applyRemoteOp(1, "bob", delMsg.op, delMsg.id)).toBe(true);

    // Bob undoes -> local optimistic preview MUST preserve Alice's `createdBy`!
    expect(store.undo()).toBe(true);
    expect(store.document.elements.alice_rect?.createdBy).toEqual({ id: "alice", name: "Alice" });
    const undoMsg = sent.shift()!;

    // Bob queues another edit behind the pending undo so `pending.length > 1`
    expect(store.dispatch({ op: "element.patch", elementId: "alice_rect", patch: { x: 99 } })).toBe(true);
    expect(store.pendingCount).toBe(2);

    // Server had evicted deletedAuthors and stamped Bob as authoritative creator on the undo ack
    const serverStampedOp: BoardOp = {
      op: "element.upsert",
      element: {
        ...makeRect(pageId, "alice_rect", 10, 20),
        createdBy: { id: "bob", name: "Bob" },
      },
    };
    expect(store.applyRemoteOp(2, "bob", serverStampedOp, undoMsg.id)).toBe(true);
    // O(1) head-drop fast path was skipped, so effectiveDoc adopts server's authoritative createdBy
    // while preserving Bob's pending x=99 patch!
    expect(store.document.elements.alice_rect?.createdBy).toEqual({ id: "bob", name: "Bob" });
    expect(store.document.elements.alice_rect?.x).toBe(99);
  });
});
