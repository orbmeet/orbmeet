import { describe, expect, it } from "vitest";
import {
  createDefaultTableElement,
  createEmptyBoardDocument,
  createPageRecord,
  elementPlainText,
  hasUnsafeObjectKeyDeep,
  isValidId,
  pageElements,
  type BoardElement,
  type ShapeElement,
  type TableElement,
} from "./document.ts";
import { generateKeyBetween } from "./fractional-index.ts";
import { markdownToRichText, plainTextToRichText, richTextToMarkdown } from "./math/rich-text.ts";
import {
  applyBoardOp,
  invertBoardOpFull,
  opContainsNavSet,
  opIsNavOnly,
  resolveCollaborativeUndoOp,
  splitBoardOpForWire,
} from "./ops.ts";
import {
  computeBoardContentHash,
  extractBoardAssetKeys,
  extractBoardOutline,
  filterBoardDocumentPages,
  validateBoardDocument,
} from "./snapshot.ts";
import { parseClientWireMessage } from "./wire.ts";

describe("BoardDocument, Ops, and Snapshot invariants", () => {
  it("applies page, element, asset, and nav ops with server-stamped authorship", () => {
    const doc0 = createEmptyBoardDocument("page_1");
    const actor = { userId: "user_1", userName: "Ada" };

    const textEl: BoardElement = {
      id: "el_text_1",
      type: "text",
      pageId: "page_1",
      zIndex: generateKeyBetween(null, null),
      x: 100,
      y: 120,
      w: 300,
      h: 60,
      rotation: 0,
      locked: false,
      content: plainTextToRichText("Pythagoras: $a^2 + b^2 = c^2$"),
      color: "#111827",
      fontSize: 20,
      align: "left",
      autoHeight: true,
    };

    const r1 = applyBoardOp(doc0, { op: "element.upsert", element: textEl }, actor);
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    expect(r1.doc.elements.el_text_1?.createdBy).toEqual({ id: "user_1", name: "Ada" });
    expect(elementPlainText(r1.doc.elements.el_text_1)).toContain("$a^{2} + b^{2} = c^{2}$");

    // Different user editing the element cannot overwrite createdBy
    const r2 = applyBoardOp(
      r1.doc,
      { op: "element.patch", elementId: "el_text_1", patch: { x: 150 } },
      { userId: "user_2", userName: "Bob" },
    );
    expect(r2.ok).toBe(true);
    if (!r2.ok) return;
    expect(r2.doc.elements.el_text_1?.x).toBe(150);
    expect(r2.doc.elements.el_text_1?.createdBy).toEqual({ id: "user_1", name: "Ada" });

    // Local undo restores previous x cleanly
    const inv = invertBoardOpFull(r1.doc, { op: "element.patch", elementId: "el_text_1", patch: { x: 150 } });
    expect(inv).not.toBeNull();
    const r3 = applyBoardOp(r2.doc, inv!, actor);
    expect(r3.ok && r3.doc.elements.el_text_1?.x).toBe(100);
  });

  it("refuses deleting the last page and cascades element deletion on multi-page delete", () => {
    const doc0 = createEmptyBoardDocument("page_1");
    expect(applyBoardOp(doc0, { op: "page.delete", pageId: "page_1" }).ok).toBe(false);

    const p2 = createPageRecord({ id: "page_2", name: "Page 2" });
    const r1 = applyBoardOp(doc0, { op: "page.insert", page: p2 });
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;

    const stroke: BoardElement = {
      id: "el_stroke_2",
      type: "stroke",
      pageId: "page_2",
      zIndex: "a0",
      x: 10,
      y: 20,
      w: 50,
      h: 40,
      rotation: 0,
      locked: false,
      tool: "pen",
      color: "#000000",
      size: 3,
      opacity: 1,
      points: [[0, 0, 0.5], [50, 40, 0.5]],
    };
    const r2 = applyBoardOp(r1.doc, {
      op: "batch",
      ops: [
        { op: "element.upsert", element: stroke },
        { op: "nav.set", pageId: "page_2" },
      ],
    });
    expect(r2.ok).toBe(true);
    if (!r2.ok) return;

    const r3 = applyBoardOp(r2.doc, { op: "page.delete", pageId: "page_2" });
    expect(r3.ok).toBe(true);
    if (!r3.ok) return;
    expect(r3.doc.pages).toHaveLength(1);
    expect(r3.doc.elements.el_stroke_2).toBeUndefined();
    expect(r3.doc.nav.pageId).toBe("page_1");
  });

  it("filters handout pages and associated assets server-side", async () => {
    const doc0 = createEmptyBoardDocument("page_1");
    const p2 = createPageRecord({ id: "page_2", name: "Secret Page" });
    const batch = applyBoardOp(doc0, {
      op: "batch",
      ops: [
        { op: "page.insert", page: p2 },
        {
          op: "asset.upsert",
          asset: {
            id: "asset_1",
            src: "/api/wb-assets/whiteboards/wb_1/assets/a1.png",
            mimeType: "image/png",
            width: 800,
            height: 600,
          },
        },
        {
          op: "asset.upsert",
          asset: {
            id: "asset_secret",
            src: "/api/wb-assets/whiteboards/wb_1/assets/secret.png",
            mimeType: "image/png",
            width: 800,
            height: 600,
          },
        },
        {
          op: "element.upsert",
          element: {
            id: "img_1",
            type: "image",
            pageId: "page_1",
            zIndex: "a0",
            x: 0,
            y: 0,
            w: 800,
            h: 600,
            rotation: 0,
            locked: false,
            assetId: "asset_1",
            opacity: 1,
            isPageBackground: false,
          },
        },
        {
          op: "element.upsert",
          element: {
            id: "img_secret",
            type: "image",
            pageId: "page_2",
            zIndex: "a0",
            x: 0,
            y: 0,
            w: 800,
            h: 600,
            rotation: 0,
            locked: false,
            assetId: "asset_secret",
            opacity: 1,
            isPageBackground: false,
          },
        },
        {
          op: "element.upsert",
          element: {
            id: "tbl_1",
            type: "table",
            pageId: "page_1",
            zIndex: "a1",
            x: 40,
            y: 40,
            w: 300,
            h: 120,
            rotation: 0,
            locked: false,
            cells: [["p", "q", "p ∧ q"], ["T", "F", "F"]],
            headerRow: true,
            color: "#111827",
          },
        },
      ],
    });
    expect(batch.ok).toBe(true);
    if (!batch.ok) return;

    const filtered = filterBoardDocumentPages(batch.doc, ["page_1"]);
    expect(filtered).not.toBeNull();
    if (!filtered) return;
    expect(filtered.pages.map((p) => p.id)).toEqual(["page_1"]);
    expect(Object.keys(filtered.elements).sort()).toEqual(["img_1", "tbl_1"]);
    expect(extractBoardAssetKeys(filtered)).toEqual(["whiteboards/wb_1/assets/a1.png"]);

    const outline = extractBoardOutline(filtered, "Logic");
    expect(outline[0]).toContain("p | q | p ∧ q");
    expect(outline[0]).toContain("1 image");

    // Content hash ignores nav changes
    const navMoved = applyBoardOp(batch.doc, { op: "nav.set", pageId: "page_2", roam: true });
    expect(navMoved.ok).toBe(true);
    if (!navMoved.ok) return;
    expect(await computeBoardContentHash(batch.doc)).toBe(await computeBoardContentHash(navMoved.doc));
  });

  it("rejects prototype pollution keys in snapshots and validates wire frames", () => {
    const poisoned = JSON.parse("{\"__proto__\":{\"admin\":true}}") as unknown;
    expect(hasUnsafeObjectKeyDeep(poisoned)).toBe(true);

    const doc = createEmptyBoardDocument("page_1");
    expect(validateBoardDocument(JSON.stringify(doc)).ok).toBe(true);
    expect(validateBoardDocument("{\"version\":1,\"__proto__\":{}}").ok).toBe(false);

    expect(parseClientWireMessage(JSON.stringify({ type: "hello", lastSeq: 5 })).ok).toBe(true);
    expect(parseClientWireMessage("not json").ok).toBe(false);
    expect(
      parseClientWireMessage(
        JSON.stringify({
          type: "ephemeral",
          event: {
            kind: "transform.preview",
            pageId: "page_1",
            transforms: [{ id: "shp_1", x: 10, y: 20, w: 100, h: 80, rotation: 0.5 }],
            active: true,
          },
        }),
      ).ok,
    ).toBe(true);
    expect(
      parseClientWireMessage(
        JSON.stringify({
          type: "ephemeral",
          event: { kind: "edit.request", active: true },
        }),
      ).ok,
    ).toBe(false);
    expect(
      parseClientWireMessage(
        JSON.stringify({
          type: "ephemeral",
          event: { kind: "presence", pageId: "page_1", cursor: null, viewportCenter: { x: 1, y: 2 }, active: true },
        }),
      ).ok,
    ).toBe(false);
  });

  it("clears optional fields on null element.patch, inverts page.reorder, and round-trips Markdown+math", () => {
    const doc = createEmptyBoardDocument("page_1");
    const withPage2 = applyBoardOp(doc, {
      op: "batch",
      ops: [
        { op: "page.insert", page: createPageRecord({ id: "page_2", name: "Page 2" }) },
        {
          op: "element.upsert",
          element: {
            id: "shp_1",
            type: "shape",
            kind: "sticky",
            pageId: "page_1",
            zIndex: "a0",
            x: 10,
            y: 10,
            w: 180,
            h: 160,
            rotation: 0,
            locked: false,
            strokeColor: "#ca8a04",
            fillColor: "#fef08a",
            strokeWidth: 1.5,
            dash: "solid",
            opacity: 1,
            label: plainTextToRichText("Hello"),
          },
        },
      ],
    });
    expect(withPage2.ok).toBe(true);
    if (!withPage2.ok) return;

    const cleared = applyBoardOp(withPage2.doc, {
      op: "element.patch",
      elementId: "shp_1",
      patch: { label: null },
    });
    expect(cleared.ok).toBe(true);
    if (!cleared.ok) return;
    expect(cleared.doc.elements.shp_1?.type === "shape" && cleared.doc.elements.shp_1.label).toBeUndefined();

    const reorderOp = { op: "page.reorder" as const, pageIds: ["page_2", "page_1"] };
    const inv = invertBoardOpFull(withPage2.doc, reorderOp);
    expect(inv).toEqual({ op: "page.reorder", pageIds: ["page_1", "page_2"] });

    const md = "# Heading\n**Bold** *italic* `code` and $x^2 + 1$\n- item 1\n- item 2\n> quote\n$$int_0^1 x dx$$";
    const rt = markdownToRichText(md);
    const roundTripped = richTextToMarkdown(rt);
    expect(roundTripped).toContain("# Heading");
    expect(roundTripped).toContain("**Bold**");
    expect(roundTripped).toContain("*italic*");
    expect(roundTripped).toContain("`code`");
    expect(roundTripped).toContain("$x^2 + 1$");
    expect(roundTripped).toContain("- item 1");
    expect(roundTripped).toContain("> quote");
    expect(roundTripped).toContain("$$int_0^1 x dx$$");
  });

  it("rejects prototype-polluting IDs, enforces per-page limits on page moves, and detects nav.set in batches", () => {
    for (const badId of ["__proto__", "constructor", "prototype", "toString", "valueOf", "hasOwnProperty"]) {
      expect(isValidId(badId)).toBe(false);
      const parsed = parseClientWireMessage(
        JSON.stringify({
          type: "op",
          clientOpId: "c1",
          op: { op: "element.delete", elementIds: [badId] },
        }),
      );
      expect(parsed).toMatchObject({ ok: false, clientOpId: "c1" });
    }

    expect(opContainsNavSet({ op: "batch", ops: [{ op: "nav.set", pageId: "page_1" }] })).toBe(true);
    expect(opIsNavOnly({ op: "batch", ops: [{ op: "nav.set", pageId: "page_1" }] })).toBe(true);
    expect(
      opIsNavOnly({
        op: "batch",
        ops: [
          { op: "nav.set", pageId: "page_1" },
          { op: "element.delete", elementIds: ["el_1"] },
        ],
      }),
    ).toBe(false);

    // element.patch moving an element onto a full page is rejected
    const doc = createEmptyBoardDocument("page_1");
    const withP2 = applyBoardOp(doc, { op: "page.insert", page: createPageRecord({ id: "page_2" }) });
    expect(withP2.ok).toBe(true);
    if (!withP2.ok) return;
    const baseShape: ShapeElement = {
      id: "mover",
      type: "shape",
      kind: "rect",
      pageId: "page_1",
      zIndex: "a0",
      x: 0,
      y: 0,
      w: 20,
      h: 20,
      rotation: 0,
      locked: false,
      strokeColor: "#000",
      fillColor: "",
      strokeWidth: 1,
      dash: "solid",
      opacity: 1,
    };
    const fullDoc = {
      ...withP2.doc,
      elements: { mover: baseShape } as Record<string, BoardElement>,
    };
    for (let i = 0; i < 5000; i += 1) {
      fullDoc.elements[`p2_${i}`] = { ...baseShape, id: `p2_${i}`, pageId: "page_2" };
    }
    const moveRes = applyBoardOp(fullDoc, {
      op: "element.patch",
      elementId: "mover",
      patch: { pageId: "page_2" },
    });
    expect(moveRes).toMatchObject({ ok: false, reason: "limit_exceeded" });
  });

  it("inverts multi-delete batches, computes field-level patch inverses, and chunks oversized wire ops", () => {
    const doc0 = createEmptyBoardDocument("page_1");
    const s1: ShapeElement = {
      id: "s1",
      type: "shape",
      kind: "rect",
      pageId: "page_1",
      zIndex: "a0",
      x: 10,
      y: 20,
      w: 100,
      h: 80,
      rotation: 0,
      locked: false,
      strokeColor: "#000000",
      fillColor: "#ffffff",
      strokeWidth: 2,
      dash: "solid",
      opacity: 1,
    };
    const s2: ShapeElement = { ...s1, id: "s2", zIndex: "a1", x: 150 };
    const seeded = applyBoardOp(doc0, {
      op: "batch",
      ops: [
        { op: "element.upsert", element: s1 },
        { op: "element.upsert", element: s2 },
      ],
    });
    expect(seeded.ok).toBe(true);
    if (!seeded.ok) return;

    // 1. Field-level patch inverse preserves concurrent peer edits to unrelated fields
    const moveOp = { op: "element.patch" as const, elementId: "s1", patch: { x: 80 } };
    const moveInv = invertBoardOpFull(seeded.doc, moveOp);
    expect(moveInv).toEqual({ op: "element.patch", elementId: "s1", patch: { x: 10 } });
    const afterMove = applyBoardOp(seeded.doc, moveOp);
    expect(afterMove.ok).toBe(true);
    if (!afterMove.ok) return;
    const afterPeerColor = applyBoardOp(afterMove.doc, {
      op: "element.patch",
      elementId: "s1",
      patch: { strokeColor: "#ef4444" },
    });
    expect(afterPeerColor.ok).toBe(true);
    if (!afterPeerColor.ok) return;
    const afterUndo = applyBoardOp(afterPeerColor.doc, moveInv!);
    expect(afterUndo.ok).toBe(true);
    if (!afterUndo.ok) return;
    const undone = afterUndo.doc.elements.s1;
    expect(undone?.type === "shape" && undone.x).toBe(10);
    expect(undone?.type === "shape" && undone.strokeColor).toBe("#ef4444");

    // 2. Multi-ID element.delete inside a batch (MathInk replacement) restores every deleted element
    const replaceOp = {
      op: "batch" as const,
      ops: [
        { op: "element.delete" as const, elementIds: ["s1", "s2"] },
        { op: "element.upsert" as const, element: { ...s1, id: "math_1" } },
      ],
    };
    const replaceInv = invertBoardOpFull(seeded.doc, replaceOp);
    expect(replaceInv).not.toBeNull();
    const afterReplace = applyBoardOp(seeded.doc, replaceOp);
    expect(afterReplace.ok).toBe(true);
    if (!afterReplace.ok) return;
    const restored = applyBoardOp(afterReplace.doc, replaceInv!);
    expect(restored.ok).toBe(true);
    if (!restored.ok) return;
    expect(Object.keys(restored.doc.elements).sort()).toEqual(["s1", "s2"]);

    // 3. Oversized delete and batch ops split into wire-valid chunks
    const manyIds = Array.from({ length: 1200 }, (_, i) => `el_${i}`);
    const deleteChunks = splitBoardOpForWire({ op: "element.delete", elementIds: manyIds });
    expect(deleteChunks.length).toBe(3);
    for (const chunk of deleteChunks) {
      expect(parseClientWireMessage(JSON.stringify({ type: "op", clientOpId: "c", op: chunk })).ok).toBe(true);
    }

    // 4. UTF-8 byte-based splitting keeps multi-byte batches under WIRE_MAX_MESSAGE_BYTES
    const emojiLabel = "😀".repeat(8000); // 16k UTF-16 chars, 32k UTF-8 bytes
    const emojiBatch = {
      op: "batch" as const,
      ops: Array.from({ length: 17 }, (_, i) => ({
        op: "element.upsert" as const,
        element: {
          ...s1,
          id: `emoji_${i}`,
          label: plainTextToRichText(emojiLabel),
        },
      })),
    };
    const utf8Chunks = splitBoardOpForWire(emojiBatch);
    expect(utf8Chunks.length).toBeGreaterThan(1);
    for (const chunk of utf8Chunks) {
      expect(parseClientWireMessage(JSON.stringify({ type: "op", clientOpId: "c", op: chunk })).ok).toBe(true);
    }

    // 5. filterBoardDocumentPages preserves allowedPageIds order and fails closed on empty match
    const multiDoc = applyBoardOp(createEmptyBoardDocument("p1"), {
      op: "page.insert",
      page: createPageRecord({ id: "p2", name: "Page 2" }),
    });
    expect(multiDoc.ok).toBe(true);
    if (!multiDoc.ok) return;
    const reordered = filterBoardDocumentPages(multiDoc.doc, ["p2", "p1"]);
    expect(reordered?.pages.map((p) => p.id)).toEqual(["p2", "p1"]);
    expect(filterBoardDocumentPages(multiDoc.doc, ["nonexistent"])).toBeNull();
  });

  it("enforces snapshot-compatible nesting depth on element ops and preserves authorship on delete-undo", () => {
    const doc0 = createEmptyBoardDocument("page_1");
    // Build a meta object at depth 95 (would reach depth 97 inside doc.elements[id], > MAX_DOCUMENT_DEPTH=96)
    let deep: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 94; i += 1) {
      deep = { nested: deep };
    }
    const baseText: BoardElement = {
      id: "t_depth",
      type: "text",
      pageId: "page_1",
      zIndex: "a0",
      x: 0,
      y: 0,
      w: 100,
      h: 40,
      rotation: 0,
      locked: false,
      content: plainTextToRichText("hi"),
      color: "#000000",
      fontSize: 16,
      align: "left",
      autoHeight: true,
    };
    expect(
      parseClientWireMessage(
        JSON.stringify({
          type: "op",
          clientOpId: "c_deep",
          op: { op: "element.upsert", element: { ...baseText, meta: deep } },
        }),
      ).ok,
    ).toBe(false);

    // Every op accepted by applyBoardOp must pass validateBoardDocument
    const inserted = applyBoardOp(doc0, { op: "element.upsert", element: baseText }, { userId: "u_alice", userName: "Alice" });
    expect(inserted.ok).toBe(true);
    if (!inserted.ok) return;
    expect(validateBoardDocument(inserted.doc).ok).toBe(true);

    // Patching overly deep meta is also rejected
    const patchedDeep = applyBoardOp(inserted.doc, {
      op: "element.patch",
      elementId: "t_depth",
      patch: { meta: deep },
    });
    expect(patchedDeep.ok).toBe(false);

    // Delete-undo by Bob preserves Alice's original createdBy when server passes deletedAuthors
    const deleted = applyBoardOp(inserted.doc, { op: "element.delete", elementIds: ["t_depth"] }, { userId: "u_bob", userName: "Bob" });
    expect(deleted.ok).toBe(true);
    if (!deleted.ok) return;

    const deletedAuthors = new Map([["t_depth", { id: "u_alice", name: "Alice" }]]);
    const restored = applyBoardOp(
      deleted.doc,
      { op: "element.upsert", element: { ...baseText, createdBy: { id: "u_alice", name: "Alice" } } },
      { userId: "u_bob", userName: "Bob", deletedAuthors },
    );
    expect(restored.ok).toBe(true);
    if (!restored.ok) return;
    expect(restored.doc.elements.t_depth?.createdBy).toEqual({ id: "u_alice", name: "Alice" });

    // Spoofing someone else's author ID is rejected (falls back to current actor)
    const spoofed = applyBoardOp(
      deleted.doc,
      { op: "element.upsert", element: { ...baseText, createdBy: { id: "u_mallory", name: "Mallory" } } },
      { userId: "u_bob", userName: "Bob", deletedAuthors },
    );
    expect(spoofed.ok).toBe(true);
    if (!spoofed.ok) return;
    expect(spoofed.doc.elements.t_depth?.createdBy).toEqual({ id: "u_bob", name: "Bob" });
  });

  it("rejects oversized client zIndex keys and reconciles page.reorder undo after page add/delete", () => {
    const doc0 = createEmptyBoardDocument("page_1");
    const longZ = `a0${"1".repeat(200)}`;
    const baseRect: ShapeElement = {
      id: "r_z",
      type: "shape",
      kind: "rect",
      pageId: "page_1",
      zIndex: longZ,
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
    expect(applyBoardOp(doc0, { op: "element.upsert", element: baseRect })).toMatchObject({
      ok: false,
      reason: "invalid",
    });

    const okInsert = applyBoardOp(doc0, { op: "element.upsert", element: { ...baseRect, zIndex: "a0" } });
    expect(okInsert.ok).toBe(true);
    if (!okInsert.ok) return;
    expect(
      applyBoardOp(okInsert.doc, { op: "element.patch", elementId: "r_z", patch: { zIndex: longZ } }),
    ).toMatchObject({ ok: false, reason: "invalid" });

    // Reorder [p1, p2, p3] -> [p2, p1, p3], then collaborator adds p4 and deletes p3
    let d = createEmptyBoardDocument("p1");
    for (const id of ["p2", "p3"]) {
      const r = applyBoardOp(d, { op: "page.insert", page: createPageRecord({ id }) });
      expect(r.ok).toBe(true);
      if (r.ok) d = r.doc;
    }
    const forward = { op: "page.reorder" as const, pageIds: ["p2", "p1", "p3"] };
    const inverse = { op: "page.reorder" as const, pageIds: ["p1", "p2", "p3"] };
    const reordered = applyBoardOp(d, forward);
    expect(reordered.ok).toBe(true);
    if (!reordered.ok) return;
    const withP4 = applyBoardOp(reordered.doc, { op: "page.insert", page: createPageRecord({ id: "p4" }) });
    expect(withP4.ok).toBe(true);
    if (!withP4.ok) return;
    const withoutP3 = applyBoardOp(withP4.doc, { op: "page.delete", pageId: "p3" });
    expect(withoutP3.ok).toBe(true);
    if (!withoutP3.ok) return;

    // Resolving undo must reconcile against current pages [p2, p1, p4] -> [p1, p2, p4] instead of deadlocking
    const resolved = resolveCollaborativeUndoOp(withoutP3.doc, forward, inverse);
    expect(resolved).toEqual({ kind: "apply", op: { op: "page.reorder", pageIds: ["p1", "p2", "p4"] } });
    if (resolved.kind !== "apply") throw new Error("expected apply");
    const undone = applyBoardOp(withoutP3.doc, resolved.op);
    expect(undone.ok).toBe(true);
    if (!undone.ok) throw new Error("expected undone ok");
    expect(undone.doc.pages.map((p) => p.id)).toEqual(["p1", "p2", "p4"]);
  });

  it("creates plain 3x3 header tables, enforces atomic batch undo, preserves concurrent table resize, and blocks conflicting page reorder undo", () => {
    const doc0 = createEmptyBoardDocument("p1");
    const table = createDefaultTableElement({
      id: "tbl_plain",
      pageId: "p1",
      zIndex: "a0",
      x: 40,
      y: 40,
    });
    expect(table.headerRow).toBe(true);
    expect(table.cells).toEqual([
      ["", "", ""],
      ["", "", ""],
      ["", "", ""],
    ]);

    // Batch undo atomicity (r9 #6): if one element in a 2-element move batch was changed by Bob,
    // abort the entire batch instead of reverting only the other element.
    const makeBox = (id: string, x: number): ShapeElement => ({
      id,
      type: "shape",
      kind: "rect",
      pageId: "p1",
      zIndex: "a0",
      x,
      y: 20,
      w: 80,
      h: 50,
      rotation: 0,
      locked: false,
      strokeColor: "#000",
      fillColor: "#fff",
      strokeWidth: 2,
      dash: "solid",
      opacity: 1,
    });
    const batchDoc = createEmptyBoardDocument("p1");
    batchDoc.elements.a = makeBox("a", 10);
    batchDoc.elements.b = makeBox("b", 120);
    const moveBatch = {
      op: "batch" as const,
      ops: [
        { op: "element.patch" as const, elementId: "a", patch: { x: 60 } },
        { op: "element.patch" as const, elementId: "b", patch: { x: 170 } },
      ],
    };
    const afterAlice = applyBoardOp(batchDoc, moveBatch);
    expect(afterAlice.ok).toBe(true);
    if (!afterAlice.ok) return;
    const invBatch = invertBoardOpFull(batchDoc, moveBatch)!;
    // Bob moves `a` to x=300
    const afterBob = applyBoardOp(afterAlice.doc, { op: "element.patch", elementId: "a", patch: { x: 300 } });
    expect(afterBob.ok).toBe(true);
    if (!afterBob.ok) return;
    expect(resolveCollaborativeUndoOp(afterBob.doc, moveBatch, invBatch)).toEqual({
      kind: "conflict",
      message: "Another collaborator changed this item",
    });

    // table.resize undo (r2 #1): undoing Alice's row append preserves Bob's concurrent height resize via delta
    const tDoc = createEmptyBoardDocument("p1");
    tDoc.elements[table.id] = { ...table, h: 120 };
    const appendRow = {
      op: "table.resize" as const,
      elementId: table.id,
      axis: "row" as const,
      action: "append" as const,
      index: 3,
      values: ["", "", ""],
      extent: 156,
    };
    const afterAppend = applyBoardOp(tDoc, appendRow);
    expect(afterAppend.ok).toBe(true);
    if (!afterAppend.ok) return;
    const invAppend = invertBoardOpFull(tDoc, appendRow)!;
    // Bob stretches height from 156 -> 300
    const afterBobStretch = applyBoardOp(afterAppend.doc, {
      op: "element.patch",
      elementId: table.id,
      patch: { h: 300 },
    });
    expect(afterBobStretch.ok).toBe(true);
    if (!afterBobStretch.ok) return;
    const resolvedResizeUndo = resolveCollaborativeUndoOp(afterBobStretch.doc, appendRow, invAppend);
    expect(resolvedResizeUndo.kind).toBe("apply");
    if (resolvedResizeUndo.kind !== "apply") return;
    const afterUndoResize = applyBoardOp(afterBobStretch.doc, resolvedResizeUndo.op);
    expect(afterUndoResize.ok).toBe(true);
    if (!afterUndoResize.ok) return;
    const undoneTable = afterUndoResize.doc.elements[table.id] as TableElement;
    expect(undoneTable.cells).toHaveLength(3);
    expect(undoneTable.h).toBe(264); // 300 - (156 - 120), preserving Bob's +144 resize

    // page.reorder undo (r2 #2): Alice swaps [p1, p2, p3] -> [p2, p1, p3], Bob swaps -> [p2, p3, p1]
    let pDoc = createEmptyBoardDocument("p1");
    for (const id of ["p2", "p3"]) {
      const ins = applyBoardOp(pDoc, { op: "page.insert", page: createPageRecord({ id }) });
      if (ins.ok) pDoc = ins.doc;
    }
    const aliceSwap = { op: "page.reorder" as const, pageIds: ["p2", "p1", "p3"] };
    const afterAliceSwap = applyBoardOp(pDoc, aliceSwap);
    expect(afterAliceSwap.ok).toBe(true);
    if (!afterAliceSwap.ok) return;
    const invAliceSwap = invertBoardOpFull(pDoc, aliceSwap)!;
    const afterBobSwap = applyBoardOp(afterAliceSwap.doc, { op: "page.reorder", pageIds: ["p2", "p3", "p1"] });
    expect(afterBobSwap.ok).toBe(true);
    if (!afterBobSwap.ok) return;
    expect(resolveCollaborativeUndoOp(afterBobSwap.doc, aliceSwap, invAliceSwap)).toEqual({
      kind: "conflict",
      message: "Another collaborator changed this item",
    });

    // Batch failure rolls back cleanly without mutating original doc.elements
    const failedBatch = applyBoardOp(batchDoc, {
      op: "batch",
      ops: [
        { op: "element.patch", elementId: "a", patch: { x: 999 } },
        { op: "element.patch", elementId: "nonexistent", patch: { x: 1 } },
      ],
    });
    expect(failedBatch.ok).toBe(false);
    expect(batchDoc.elements.a.x).toBe(10);
    expect(pageElements(doc0, "p1")).toHaveLength(0);
  });
});
