import { describe, expect, it } from "vitest";
import { createEmptyBoardDocument, createPageRecord } from "@orbmeet/whiteboard-core/document";
import { applyBoardOp } from "@orbmeet/whiteboard-core/ops";
import { selectCapturedHandoutDocument } from "./handout-pages";

describe("selectCapturedHandoutDocument", () => {
  it("keeps shared pages in recorded order, skipping stale and duplicate markers", () => {
    const doc = createEmptyBoardDocument("one");
    doc.pages.push(createPageRecord({ id: "two" }), createPageRecord({ id: "private" }));
    const selected = selectCapturedHandoutDocument(doc, ["two", "deleted", "one", "two"]);
    expect(selected.pageIds).toEqual(["two", "one"]);
    expect(selected.document?.pages.map(page => page.id)).toEqual(selected.pageIds);
  });

  it("returns the full snapshot only when no handout page markers were recorded", () => {
    const doc0 = createEmptyBoardDocument("page_1");
    const applied = applyBoardOp(doc0, { op: "page.insert", page: createPageRecord({ id: "page_2" }) });
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;

    const selected = selectCapturedHandoutDocument(applied.doc, []);
    expect(selected.document?.pages.map((p) => p.id)).toEqual(["page_1", "page_2"]);
  });

  it("never falls back to unshared Space pages when recorded handout page IDs are stale", () => {
    const doc0 = createEmptyBoardDocument("page_private_1");
    const applied = applyBoardOp(doc0, { op: "page.insert", page: createPageRecord({ id: "page_private_2" }) });
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;

    const selected = selectCapturedHandoutDocument(applied.doc, ["page_deleted_during_meeting"]);
    expect(selected.document).toBeNull();
    expect(selected.pageIds).toEqual([]);
  });
});
