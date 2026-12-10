import { describe, expect, it } from "vitest";
import {
  createEmptyBoardDocument,
  createPageRecord,
  elementPlainText,
  hasUnsafeObjectKeyDeep,
  type BoardElement,
} from "./document.ts";
import { generateKeyBetween } from "./fractional-index.ts";
import { plainTextToRichText } from "./math/rich-text.ts";
import { applyBoardOp, invertBoardOpFull } from "./ops.ts";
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
  });
});
