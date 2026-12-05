// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PageManager } from "../pages/page-manager";
import {
  WhiteboardToolbarContext,
  type WhiteboardOverlayActions,
  type WhiteboardToolbarContextValue,
} from "./whiteboard-toolbar-context";
import { WhiteboardPdfImport } from "./whiteboard-pdf-import";

const importMock = vi.hoisted(() => ({
  calls: [] as Array<{ signal?: AbortSignal }>,
}));

vi.mock("../chrome/use-whiteboard-toast", () => ({
  useWhiteboardToast: () => vi.fn(),
}));

vi.mock("../assets/import-pdf", async () => {
  const actual = await vi.importActual<typeof import("../assets/import-pdf")>("../assets/import-pdf");
  return {
    ...actual,
    importPdfToWhiteboard: vi.fn((opts: { signal?: AbortSignal }) => {
      importMock.calls.push({ signal: opts.signal });
      return new Promise((_, reject) => {
        opts.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("Aborted", "AbortError")),
          { once: true },
        );
      });
    }),
  };
});

function createContext(
  overlayActionsRef: { current: WhiteboardOverlayActions },
  overrides: Partial<WhiteboardToolbarContextValue> = {},
): WhiteboardToolbarContextValue {
  return {
    pageManager: { getPages: () => [] } as unknown as PageManager,
    currentPage: 1,
    pages: [],
    canEditWhiteboard: true,
    editAccess: true,
    canManagePages: true,
    whiteboardUrl: "https://whiteboard.example",
    whiteboardToken: "token",
    pdfLibrary: {
      list: vi.fn(async () => [
        { id: "file_1", filename: "slides.pdf", size: 1024, createdAt: "2026-01-01T00:00:00Z" },
      ]),
      save: vi.fn(async () => ({ fileId: "file_1" })),
    },
    overlayActionsRef,
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  importMock.calls = [];
  vi.clearAllMocks();
});

async function startImportFlow(overlayActionsRef: { current: WhiteboardOverlayActions }) {
  await act(async () => {
    overlayActionsRef.current.openPdfPicker?.();
  });
  await act(async () => {
    fireEvent.click(await screen.findByText("slides.pdf"));
  });
  await act(async () => {
    fireEvent.click(screen.getByText("Add after page 1"));
  });
  await vi.waitFor(() => {
    expect(importMock.calls).toHaveLength(1);
  });
}

describe("WhiteboardPdfImport cancellation and edit revocation", () => {
  it("aborts an active PDF import when editAccess is revoked", async () => {
    const overlayActionsRef: { current: WhiteboardOverlayActions } = { current: {} };
    const { rerender } = render(
      <WhiteboardToolbarContext.Provider value={createContext(overlayActionsRef)}>
        <WhiteboardPdfImport />
      </WhiteboardToolbarContext.Provider>,
    );

    await startImportFlow(overlayActionsRef);
    expect(importMock.calls).toHaveLength(1);
    expect(importMock.calls[0].signal?.aborted).toBe(false);

    rerender(
      <WhiteboardToolbarContext.Provider
        value={createContext(overlayActionsRef, { editAccess: false, canEditWhiteboard: false })}
      >
        <WhiteboardPdfImport />
      </WhiteboardToolbarContext.Provider>,
    );

    expect(importMock.calls[0].signal?.aborted).toBe(true);
  });

  it("aborts an active PDF import when the user clicks Cancel on the progress chip", async () => {
    const overlayActionsRef: { current: WhiteboardOverlayActions } = { current: {} };
    render(
      <WhiteboardToolbarContext.Provider value={createContext(overlayActionsRef)}>
        <WhiteboardPdfImport />
      </WhiteboardToolbarContext.Provider>,
    );

    await startImportFlow(overlayActionsRef);
    expect(importMock.calls).toHaveLength(1);
    expect(importMock.calls[0].signal?.aborted).toBe(false);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    });
    expect(importMock.calls[0].signal?.aborted).toBe(true);
  });

  it("aborts cleanly when Cancel is clicked while Space file save is still in flight", async () => {
    let resolveSave!: (value: { fileId: string }) => void;
    const savePromise = new Promise<{ fileId: string }>((resolve) => {
      resolveSave = resolve;
    });
    const overlayActionsRef: { current: WhiteboardOverlayActions } = { current: {} };
    const ctx = createContext(overlayActionsRef, {
      pdfLibrary: {
        list: vi.fn(async () => []),
        save: vi.fn(() => savePromise),
      },
    });

    const { container } = render(
      <WhiteboardToolbarContext.Provider value={ctx}>
        <WhiteboardPdfImport />
      </WhiteboardToolbarContext.Provider>,
    );

    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    const pdfFile = new File(["%PDF-1.4"], "notes.pdf", { type: "application/pdf" });
    await act(async () => {
      fireEvent.change(fileInput, { target: { files: [pdfFile] } });
    });

    await act(async () => {
      fireEvent.click(screen.getByText("Add after page 1"));
    });

    // Progress chip is visible while awaiting Space upload.
    expect(screen.getByText("Adding to this Space's files…")).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    });

    // Cancel exits importing state immediately.
    expect(screen.queryByText("Adding to this Space's files…")).toBeNull();
    expect(importMock.calls).toHaveLength(0);

    // Late resolution of save must not start importing pages.
    await act(async () => {
      resolveSave({ fileId: "file_late" });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(importMock.calls).toHaveLength(0);
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
  });
});
