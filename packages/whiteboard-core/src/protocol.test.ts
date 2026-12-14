import * as v from "valibot";
import { describe, expect, it } from "vitest";
import { createEmptyBoardDocument } from "./document.ts";
import {
  buildWhiteboardConnectUrl,
  reconcileEditAccessRequestPending,
} from "./protocol.ts";
import { ephemeralEventSchema } from "./wire.ts";

describe("protocol", () => {
  it("builds websocket connect url with token in fragment and preserves wss://", () => {
    const url = buildWhiteboardConnectUrl("https://app.example.com", "jwt-token");
    expect(url).toBe("wss://app.example.com/api/whiteboard/connect#token=jwt-token");
    const wssUrl = buildWhiteboardConnectUrl("wss://sync.example.com", "jwt-token");
    expect(wssUrl).toBe("wss://sync.example.com/api/whiteboard/connect#token=jwt-token");
  });

  it("reconciles pending edit access requests", () => {
    expect(reconcileEditAccessRequestPending(false, true)).toBe(true);
    expect(reconcileEditAccessRequestPending(true, true)).toBe(false);
    expect(reconcileEditAccessRequestPending(false, false)).toBe(false);
  });

  it("defaults blank pages to 1200x675 (16:9) and validates presenter.view ephemeral frames", () => {
    const doc = createEmptyBoardDocument("page_1");
    expect(doc.pages[0]?.width).toBe(1200);
    expect(doc.pages[0]?.height).toBe(675);

    const valid = v.safeParse(ephemeralEventSchema, {
      kind: "presenter.view",
      pageId: "page_1",
      focus: { x: 420, y: 310 },
    });
    expect(valid.success).toBe(true);

    const invalidMissingFocus = v.safeParse(ephemeralEventSchema, {
      kind: "presenter.view",
      pageId: "page_1",
      focus: null,
    });
    expect(invalidMissingFocus.success).toBe(false);
  });
});
