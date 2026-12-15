import { afterEach, describe, expect, it, vi } from "vitest";

const verifyActiveWhiteboardBearerMock = vi.hoisted(() => vi.fn());
const enforceRateLimitMock = vi.hoisted(() => vi.fn());
const loadSpaceEntitlementMock = vi.hoisted(() => vi.fn());
const reserveUploadBytesMock = vi.hoisted(() => vi.fn());
const releaseUploadReservationMock = vi.hoisted(() => vi.fn());
const enqueueR2ObjectCleanupMock = vi.hoisted(() => vi.fn());
const keepR2ObjectStatementMock = vi.hoisted(() => vi.fn(() => ({ kind: "keep" })));
const releaseUploadReservationStatementMock = vi.hoisted(() => vi.fn(() => ({ kind: "release" })));
const insertCommittedWhiteboardAssetStatementMock = vi.hoisted(() => vi.fn(() => ({ kind: "insert" })));
const dbFindFirstMock = vi.hoisted(() => vi.fn());
const dbBatchMock = vi.hoisted(() => vi.fn());

vi.mock("@orbmeet/db", () => ({
  createDb: () => ({
    query: { whiteboards: { findFirst: dbFindFirstMock } },
    batch: dbBatchMock,
  }),
}));
vi.mock("./active-whiteboard-auth", () => ({
  verifyActiveWhiteboardBearer: verifyActiveWhiteboardBearerMock,
}));
vi.mock("@/platform/http/rate-limit.server", () => ({
  enforceRateLimit: enforceRateLimitMock,
  rateLimitErrorResponse: (err: unknown) => Response.json({ error: String(err) }, { status: 429 }),
}));
vi.mock("@/modules/billing/server/entitlements.server", () => ({
  loadSpaceEntitlement: loadSpaceEntitlementMock,
}));
vi.mock("@/modules/assets/server/upload-reservations", () => ({
  reserveUploadBytes: reserveUploadBytesMock,
  releaseUploadReservation: releaseUploadReservationMock,
  releaseUploadReservationStatement: releaseUploadReservationStatementMock,
}));
vi.mock("@/modules/assets/server/r2-cleanup.server", () => ({
  enqueueR2ObjectCleanup: enqueueR2ObjectCleanupMock,
  keepR2ObjectStatement: keepR2ObjectStatementMock,
}));
vi.mock("@/modules/whiteboards/server/assets", () => ({
  insertCommittedWhiteboardAssetStatement: insertCommittedWhiteboardAssetStatementMock,
}));

import { handleWhiteboardImageUpload } from "./whiteboard-image-upload";

const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

function makeEnv(r2Put = vi.fn(async () => ({ size: PNG_BYTES.byteLength, etag: "e1" }))): Env {
  return {
    DB: {},
    R2_BUCKET: { put: r2Put },
  } as unknown as Env;
}

function makeRequest(body: Uint8Array, contentType = "image/png", search = "?whiteboardId=wb_1&filename=shot.png") {
  return new Request(`https://orbmeet.com/api/whiteboard/image-upload${search}`, {
    method: "POST",
    headers: {
      Authorization: "Bearer wb-jwt",
      "Content-Type": contentType,
    },
    body: new Uint8Array(body),
  });
}

afterEach(() => {
  vi.clearAllMocks();
});

describe("POST /api/whiteboard/image-upload", () => {
  it("uploads directly to final R2 key, retries transient R2 10001, and commits in one D1 batch", async () => {
    verifyActiveWhiteboardBearerMock.mockResolvedValue({
      meetingId: "meeting_1",
      syncRoomId: "room_1",
      token: "wb-jwt",
      access: { canEditWhiteboard: true, userId: "user_1", admissionId: null },
    });
    dbFindFirstMock.mockResolvedValue({ id: "wb_1", syncRoomId: "room_1", spaceId: "space_1" });
    loadSpaceEntitlementMock.mockResolvedValue({
      billingPrincipal: { type: "user", id: "user_1" },
      limits: { maxStorageBytes: 100 * 1024 * 1024 },
    });
    dbBatchMock.mockResolvedValue([{ meta: { changes: 1 } }]);

    let attempts = 0;
    const r2Put = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error("put: We encountered an internal error. Please try again. (10001)");
      }
      return { size: PNG_BYTES.byteLength, etag: "e1" };
    });

    const response = await handleWhiteboardImageUpload(makeRequest(PNG_BYTES), makeEnv(r2Put));
    expect(response.status).toBe(200);
    const body = await response.json<{ assetUrl: string; mimeType: string; size: number }>();
    expect(body.assetUrl).toMatch(/^\/api\/wb-assets\/whiteboards\/wb_1\/assets\/.+\.png$/);
    expect(body.mimeType).toBe("image/png");
    expect(body.size).toBe(PNG_BYTES.byteLength);
    expect(attempts).toBe(2);
    expect(enqueueR2ObjectCleanupMock).toHaveBeenCalledOnce();
    expect(dbBatchMock).toHaveBeenCalledOnce();
    expect(releaseUploadReservationMock).not.toHaveBeenCalled();
  });

  it("rejects mismatched magic bytes before reserving quota or writing R2", async () => {
    verifyActiveWhiteboardBearerMock.mockResolvedValue({
      meetingId: "meeting_1",
      syncRoomId: "room_1",
      token: "wb-jwt",
      access: { canEditWhiteboard: true, userId: "user_1", admissionId: null },
    });
    dbFindFirstMock.mockResolvedValue({ id: "wb_1", syncRoomId: "room_1", spaceId: "space_1" });

    const r2Put = vi.fn();
    const fakeBytes = new TextEncoder().encode("<html>not a png image</html>");
    const response = await handleWhiteboardImageUpload(makeRequest(fakeBytes, "image/png"), makeEnv(r2Put));

    expect(response.status).toBe(400);
    expect(r2Put).not.toHaveBeenCalled();
    expect(reserveUploadBytesMock).not.toHaveBeenCalled();
  });

  it("rejects callers without whiteboard edit access", async () => {
    verifyActiveWhiteboardBearerMock.mockResolvedValue({
      meetingId: "meeting_1",
      syncRoomId: "room_1",
      token: "wb-jwt",
      access: { canEditWhiteboard: false, userId: "user_1", admissionId: null },
    });

    const response = await handleWhiteboardImageUpload(makeRequest(PNG_BYTES), makeEnv());
    expect(response.status).toBe(403);
  });
});
