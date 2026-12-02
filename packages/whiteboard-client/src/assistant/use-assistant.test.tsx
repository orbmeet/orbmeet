// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { cleanup, fireEvent, render as renderRtl, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Editor, TLShapeId } from "tldraw";
import { WHITEBOARD_PAGE_SHAPE_TYPE } from "@orbmeet/whiteboard-core/page-shape-schema";
import type { PageManager } from "../pages/page-manager";
import { AssistantPanel } from "./assistant-panel";
import { SelectionAsk } from "./selection-ask";
import { useAssistant, type Assistant, type UseAssistantOptions } from "./use-assistant";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const channel = { on: () => () => {} } as unknown as UseAssistantOptions["channel"];
const tokenRef = { current: "token" };
const pageManagerRef: { current: PageManager | null } = { current: null };

let root: Root;
let latest: Assistant | null = null;
let fetchMock: ReturnType<typeof vi.fn>;

function Harness({
  syncOnline,
  editor = null,
}: {
  syncOnline: boolean;
  editor?: Editor | null;
}) {
  latest = useAssistant({
    channel,
    enabled: true,
    whiteboardUrl: "https://wb.example",
    tokenRef,
    participant: "user:alice",
    editor,
    pageManagerRef,
    canManageWhiteboard: false,
    syncOnline,
  });
  return null;
}

async function render(syncOnline: boolean, editor: Editor | null = null) {
  await act(async () => root.render(<Harness syncOnline={syncOnline} editor={editor} />));
}

function snapshot(runs: unknown[]) {
  return new Response(JSON.stringify({ available: true, entries: [], runs }), { status: 200 });
}

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = vi.fn();
  }
  pageManagerRef.current = null;
  root = createRoot(document.createElement("div"));
});

afterEach(() => {
  act(() => root.unmount());
  cleanup();
  vi.unstubAllGlobals();
  latest = null;
  pageManagerRef.current = null;
});

describe("useAssistant", () => {
  it("reloads the conversation each time the socket comes back online", async () => {
    const run = { id: "r1", requesterUserId: "alice", requesterName: "Alice", startedAt: 1 };
    fetchMock.mockResolvedValueOnce(snapshot([run])).mockResolvedValueOnce(snapshot([]));

    await render(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(latest?.runs).toHaveLength(1);

    // The run ends while the socket is down: its live event never arrives.
    await render(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await render(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(latest?.runs).toHaveLength(0);
  });

  it("catches canvas capture rejections in prompt() and resolves to an error message instead of rejecting", async () => {
    fetchMock.mockResolvedValueOnce(snapshot([]));
    const pageId = "shape:page1" as TLShapeId;
    const strokeId = "shape:stroke1" as TLShapeId;
    const pageShape = {
      id: pageId,
      type: WHITEBOARD_PAGE_SHAPE_TYPE,
      x: 0,
      y: 0,
      props: { w: 1600, h: 900, name: "Page 1" },
    };
    const strokeShape = {
      id: strokeId,
      type: "draw",
      parentId: pageId,
      x: 50,
      y: 50,
      props: {},
    };
    const fakeEditor = {
      getShape: (id: TLShapeId) => (id === pageId ? pageShape : id === strokeId ? strokeShape : null),
      getSortedChildIdsForParent: (id: TLShapeId) => (id === pageId ? [strokeId] : []),
      getShapePageBounds: () => ({ x: 50, y: 50, w: 100, h: 100 }),
      getSelectedShapeIds: () => [],
      toImage: vi.fn().mockRejectedValue(new Error("Canvas tainted")),
    } as unknown as Editor;

    pageManagerRef.current = {
      getPages: () => [{ id: pageId, number: 1, y: 0, width: 1600, height: 900 }],
      getCurrentPage: () => 1,
      getPageByNumber: () => ({ id: pageId, number: 1, y: 0, width: 1600, height: 900 }),
    } as unknown as PageManager;

    await render(true, fakeEditor);

    const result = await latest!.prompt("Explain this diagram");
    expect(result).toBe("Could not capture the whiteboard page. Please try again.");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("AssistantPanel and SelectionAsk error recovery", () => {
  it("unlocks the Send button and shows an error if onPrompt rejects in AssistantPanel", async () => {
    const onPrompt = vi
      .fn<() => Promise<string | null>>()
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce(null);

    renderRtl(
      <AssistantPanel
        entries={[]}
        run={null}
        available
        canPrompt
        canCancel={false}
        canClear={false}
        onPrompt={onPrompt}
        onCancel={vi.fn()}
        onClear={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const input = screen.getByLabelText("Message to Orb");
    const sendButton = screen.getByRole("button", { name: "Send" }) as HTMLButtonElement;

    fireEvent.change(input, { target: { value: "Hello Orb" } });
    expect(sendButton.disabled).toBe(false);

    fireEvent.click(sendButton);

    await waitFor(() => {
      expect(screen.getByText("The request could not be sent.")).toBeTruthy();
      expect(sendButton.disabled).toBe(false);
    });

    // User can retry immediately without Send being permanently locked.
    fireEvent.click(sendButton);
    await waitFor(() => {
      expect(onPrompt).toHaveBeenCalledTimes(2);
    });
  });

  it("handles prompt rejections cleanly in SelectionAsk without unhandled rejections or locking controls", async () => {
    const shapeId = "shape:sel1" as TLShapeId;
    const fakeEditor = {
      isIn: () => true,
      getInstanceState: () => ({ isChangingStyle: false }),
      getSelectedShapeIds: () => [shapeId],
      getShape: () => ({ id: shapeId, type: "geo" }),
      getShapePageBounds: () => ({ x: 100, y: 100, w: 120, h: 60 }),
      pageToViewport: (pt: { x: number; y: number }) => pt,
      getCamera: () => ({ x: 0, y: 0, z: 1 }),
      getViewportScreenBounds: () => ({ w: 1200, h: 800 }),
    } as unknown as Editor;

    const prompt = vi
      .fn<() => Promise<string | null>>()
      .mockRejectedValueOnce(new Error("capture failed"))
      .mockResolvedValueOnce(null);

    renderRtl(
      <SelectionAsk
        editor={fakeEditor}
        participant="user:alice"
        live
        entries={[]}
        runs={[]}
        prompt={prompt}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Ask Orb" }));
    const explainBtn = screen.getByRole("button", { name: "Explain" }) as HTMLButtonElement;
    fireEvent.click(explainBtn);

    await waitFor(() => {
      expect(screen.getByText("The request could not be sent.")).toBeTruthy();
      expect(explainBtn.disabled).toBe(false);
    });

    // Retry succeeds cleanly.
    fireEvent.click(explainBtn);
    await waitFor(() => {
      expect(prompt).toHaveBeenCalledTimes(2);
    });
  });
});
