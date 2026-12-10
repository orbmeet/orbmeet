import { describe, expect, it } from "vitest";
import { createEmptyBoardDocument } from "@orbmeet/whiteboard-core/document";
import { filterCapturedHandoutPageIds } from "./handout-pages";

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
