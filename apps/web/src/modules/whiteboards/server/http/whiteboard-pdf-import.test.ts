import { beforeEach, it, expect, vi } from "vitest";
import { handlePdfImport } from "./whiteboard-pdf-import";
const mocks = vi.hoisted(() => ({
  rasterize: vi.fn(async () => ({
    totalPages: 1,
    pages: [{ pageNumber: 1, assetKey: "page-1.png", width: 400, height: 500, bytes: 1000 }],
  })),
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
vi.mock("../pdf-sidecar.server", () => ({
  pickPdfSidecarNode: async () => ({}),
  rasterizePdfOnNode: mocks.rasterize,
}));
vi.mock("../config.server", () => ({ isWhiteboardConfigured: () => true }));
vi.mock("../sync-commands.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../sync-commands.server")>()),
  sendSyncCommand: mocks.sync,
}));

beforeEach(() => {
  vi.clearAllMocks();
});

it.each([
  [100, 0, 413],
  [100, 99, 413],
  [2, 1, 502],
])("rejects a %i-page PDF with %i pages rendered before registering assets", async (totalPages, rendered, status) => {
  mocks.rasterize.mockResolvedValueOnce({
    totalPages,
    pages: Array.from({ length: rendered }, (_, i) => ({
      pageNumber: i + 1, assetKey: `page-${i + 1}.png`, width: 400, height: 500, bytes: 1000,
    })),
  });
  const remove = vi.fn(async () => {});
  const env = { R2_BUCKET: { put: vi.fn(), delete: remove, list: async () => ({ objects: [] }) } };
  const req = new Request("https://example.test/api/whiteboard/pdf-import?whiteboardId=board", {
    method: "POST", body: "%PDF-test",
  });
  const response = await handlePdfImport(req, env as unknown as Env);
  expect(response.status).toBe(status);
  expect(mocks.commit).not.toHaveBeenCalled();
  expect(mocks.sync).not.toHaveBeenCalled();
  expect(remove).toHaveBeenCalledTimes(rendered + 1); // Rendered pages plus the staged source.
});

it.each([
  ["too_large", 413, 1],
  ["unavailable", 503, 0],
])("retirement on %s", async (reason, statusCode, calls) => {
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
