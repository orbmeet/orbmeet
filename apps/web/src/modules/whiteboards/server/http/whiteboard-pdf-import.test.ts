import { it, expect, vi } from "vitest";
import { handlePdfImport } from "./whiteboard-pdf-import";
const mocks = vi.hoisted(() => ({
  commit: vi.fn(),
  retire: vi.fn(async () => {}),
  enqueueCleanup: vi.fn(async () => {}),
  sync: vi.fn(),
}));
vi.mock("@orbmeet/db", () => ({
  createDb: () => ({
    query: { whiteboards: { findFirst: async () => ({ id: "board", syncRoomId: "room", spaceId: "space" }) } },
  }),
}));
vi.mock("./active-whiteboard-auth", () => ({
  verifyActiveWhiteboardBearer: async () => ({
    syncRoomId: "room",
    access: { userId: "user", capabilities: { canEditWhiteboard: true } },
  }),
}));
vi.mock("@/platform/http/rate-limit.server", () => ({ enforceRateLimit: vi.fn() }));
vi.mock("@/modules/assets/server/r2-cleanup.server", () => ({
  enqueueR2ObjectCleanup: mocks.enqueueCleanup,
}));
vi.mock("@/modules/assets/server/upload-reservations", () => ({
  reserveUploadBytes: vi.fn(),
  releaseUploadReservation: vi.fn(async () => {}),
}));
vi.mock("@/modules/billing/server/entitlements.server", () => ({
  loadSpaceEntitlement: async () => ({
    billingPrincipal: { type: "user", id: "user" },
    limits: { maxStorageBytes: 1e9 },
  }),
}));
vi.mock("../assets", () => ({ commitPdfImportAssets: mocks.commit, retireUnplacedPdfImportAssets: mocks.retire }));
vi.mock("../board-placement.server", () => ({ placeBoard: async () => ({ node: {}, generation: 1 }) }));
vi.mock("../pdf-sidecar.server", () => ({
  rasterizePdfOnNode: async () => ({
    totalPages: 1,
    pages: [{ pageNumber: 1, assetKey: "page-1.png", width: 400, height: 500, bytes: 1000 }],
  }),
}));
vi.mock("../config.server", () => ({ isWhiteboardConfigured: () => true }));
vi.mock("../sync-command-transport.server", () => ({ postSyncCommand: mocks.sync }));
it.each([
  ["too_large", 413, 1],
  ["unavailable", 503, 0],
])("retirement on %s", async (reason, statusCode, calls) => {
  mocks.retire.mockClear();
  mocks.commit.mockClear();
  mocks.sync.mockResolvedValueOnce({ ok: false, reason, message: "test" });
  const env = { R2_BUCKET: { put: vi.fn(), delete: async () => {} } };
  const req = new Request("https://example.test/api/whiteboard/pdf-import?whiteboardId=board", {
    method: "POST",
    body: "%PDF-test",
  });
  await expect(handlePdfImport(req, env as unknown as Env)).rejects.toMatchObject({ statusCode });
  expect(mocks.commit).toHaveBeenCalledTimes(1);
  expect(mocks.retire).toHaveBeenCalledTimes(calls);
});

it("retires partially committed rows when commitPdfImportAssets fails", async () => {
  mocks.retire.mockClear();
  mocks.enqueueCleanup.mockClear();
  mocks.commit.mockRejectedValueOnce(new Error("chunk 2 failed"));
  const env = { R2_BUCKET: { put: vi.fn(), delete: async () => {} } };
  const req = new Request("https://example.test/api/whiteboard/pdf-import?whiteboardId=board", {
    method: "POST",
    body: "%PDF-test",
  });
  await expect(handlePdfImport(req, env as unknown as Env)).rejects.toThrow("chunk 2 failed");
  expect(mocks.retire).toHaveBeenCalledTimes(1);
  expect(mocks.enqueueCleanup).toHaveBeenCalledWith(expect.anything(), ["page-1.png"]);
});
