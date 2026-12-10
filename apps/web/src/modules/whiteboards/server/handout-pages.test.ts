import { describe, expect, it } from "vitest";
import { createEmptyBoardDocument, createPageRecord } from "@orbmeet/whiteboard-core/document";
import { applyBoardOp } from "@orbmeet/whiteboard-core/ops";
import { filterCapturedHandoutPageIds, selectCapturedHandoutDocument } from "./handout-pages";

describe("filterCapturedHandoutPageIds", () => {
  it("keeps only page IDs present in the captured BoardDocument", () => {
    const doc = createEmptyBoardDocument();
    const firstPageId = doc.pages[0].id;

    expect(filterCapturedHandoutPageIds(doc, [
      "page_deleted",
      firstPageId,
      "el_not_a_page",
    ])).toEqual([firstPageId]);
  });

  it("fails closed for a malformed Snapshot", () => {
    expect(filterCapturedHandoutPageIds({}, ["page_1"])).toEqual([]);
  });
});

describe("selectCapturedHandoutDocument", () => {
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
