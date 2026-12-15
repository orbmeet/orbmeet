import { renderToStaticMarkup } from "react-dom/server";
import { createEmptyBoardDocument, createPageRecord } from "@orbmeet/whiteboard-core/document";
import { describe, expect, it } from "vitest";
import { BoardController } from "../engine/controller.ts";
import { BoardStore } from "../engine/store.ts";
import { resolveWhiteboardChrome } from "./chrome.ts";
import { WhiteboardPageIndex, WhiteboardPageRail } from "./page-rail.tsx";
import { WhiteboardToolbar } from "./toolbar.tsx";
import { ViewportControls } from "./viewport-controls.tsx";

describe("Whiteboard HUD accessibility", () => {
  it("marks WhiteboardToolbar with data-wb-hud and exposes aria-pressed on tool buttons", () => {
    const store = new BoardStore({ initialDocument: createEmptyBoardDocument("page_1") });
    const controller = new BoardController(store, {
      initialCapabilities: { canEditWhiteboard: true, canControlSurface: true, canManageWhiteboard: true },
    });
    const chrome = resolveWhiteboardChrome({ isPhone: false, isPhonePortrait: false });

    const html = renderToStaticMarkup(
      <WhiteboardToolbar controller={controller} chrome={chrome} railOffsetPx={112} onPaste={() => {}} />,
    );

    expect(html).toContain('data-wb-hud="true"');
    expect(html).toContain('aria-label="Pen" aria-pressed="true"');
    expect(html).not.toContain('aria-label="Pan"');
    expect(html).toContain('aria-label="Select" aria-pressed="false"');
    expect(html).toContain('aria-label="Paste"');
  });

  it("hides the drawing toolbar for viewers who drag to pan", () => {
    const controller = new BoardController(new BoardStore());
    const chrome = resolveWhiteboardChrome({ isPhone: false, isPhonePortrait: false });
    expect(renderToStaticMarkup(<WhiteboardToolbar controller={controller} chrome={chrome} onPaste={() => {}} />)).toBe("");
  });

  it("marks ViewportControls with data-wb-hud and exposes toggle aria-pressed states for guests", () => {
    const store = new BoardStore({ initialDocument: createEmptyBoardDocument("page_1") });
    const controller = new BoardController(store, {
      initialCapabilities: { canEditWhiteboard: false, canControlSurface: false, canManageWhiteboard: false },
    });
    controller.patchUi({ pageRailOpen: true });

    const html = renderToStaticMarkup(
      <ViewportControls
        controller={controller}
        pageIndex={0}
        pageCount={2}
        zoomPercent={100}
        presents
        isPresenter={false}
        roam={false}
        following={false}
        showPageRailToggle
        editRequest={{ pending: true, onToggle: () => {} }}
        onPrevPage={() => {}}
        onNextPage={() => {}}
        onAddPage={() => {}}
        onZoomIn={() => {}}
        onZoomOut={() => {}}
        onZoomReset={() => {}}
        onToggleRoam={() => {}}
        onRejoinFollow={() => {}}
      />,
    );

    expect(html).toContain('data-wb-hud="true"');
    expect(html).toContain('aria-label="Toggle pages panel" aria-pressed="true"');
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain("Edit requested");
    expect(html).toContain("Follow presenter");
  });

  it("renders WhiteboardPageRail without nested interactive buttons and marks active page with aria-current", () => {
    const doc = createEmptyBoardDocument("page_1");
    doc.pages.push(createPageRecord({ id: "page_2", name: "Page 2" }));
    const store = new BoardStore({ initialDocument: doc });
    const controller = new BoardController(store, {
      initialCapabilities: { canEditWhiteboard: true, canControlSurface: true, canManageWhiteboard: true },
    });

    const html = renderToStaticMarkup(
      <WhiteboardPageRail
        doc={doc}
        pages={doc.pages}
        activePageId="page_1"
        controller={controller}
        resolveImage={() => null}
        canEdit
      />,
    );

    expect(html).toContain('data-wb-hud="true"');
    expect(html).toContain('aria-current="page"');
    expect(html).not.toContain('role="button"');
    expect(html).toContain('aria-label="Duplicate page"');
    expect(html).toContain('aria-label="Delete page"');
  });

  it("renders WhiteboardPageIndex with left-edge page numbers and active aria-current", () => {
    const doc = createEmptyBoardDocument("page_1");
    doc.pages.push(createPageRecord({ id: "page_2", name: "Page 2" }));
    doc.pages.push(createPageRecord({ id: "page_3", name: "Page 3" }));

    const html = renderToStaticMarkup(
      <WhiteboardPageIndex
        pages={doc.pages}
        activeIndex={1}
        canEdit
        onSelectPage={() => {}}
        onOpenThumbnails={() => {}}
        onAddPage={() => {}}
      />,
    );

    expect(html).toContain('data-wb-hud="true"');
    expect(html).toContain('aria-label="Page index"');
    expect(html).toContain('aria-label="Expand page thumbnails"');
    expect(html).toContain('aria-label="Page 2" aria-current="page"');
    expect(html).toContain('aria-label="Add page"');
  });
});
