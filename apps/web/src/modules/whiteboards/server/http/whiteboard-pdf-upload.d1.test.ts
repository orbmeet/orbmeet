import { beforeEach, describe, expect, it } from "vitest";
import { env as testEnv } from "cloudflare:workers";
import { files, meetingArtifacts, meetingLinks, meetings, r2ObjectCleanupTasks, users } from "@orbmeet/db/schema";
import { createTestDb, type TestDb } from "@/test/db";
import { seedPersonalSpace } from "@/test/fixtures";
import { meetingWhiteboardHandoutKey, stagingWhiteboardPdfKey } from "@/platform/storage/r2-keys";
import { publishMeetingWhiteboardPdf } from "./whiteboard-pdf-upload";

let db: TestDb;
const T0 = new Date(Math.floor((Date.now() - 60_000) / 1000) * 1000);
const PDF_BYTES = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a]); // "%PDF-1.7\n"

function memoryR2() {
  type Stored = { bytes: Uint8Array; etag: string; customMetadata?: Record<string, string> };
  const objects = new Map<string, Stored>();
  let generation = 0;
  const describeObject = (key: string, object: Stored) => ({
    key,
    size: object.bytes.length,
    etag: object.etag,
    customMetadata: object.customMetadata,
  });
  const bucket = {
    head: async (key: string) => {
      const object = objects.get(key);
      return object ? describeObject(key, object) : null;
    },
    get: async (key: string, options?: R2GetOptions) => {
      const object = objects.get(key);
      if (!object) return null;
      const onlyIf = options?.onlyIf as R2Conditional | undefined;
      if (onlyIf?.etagMatches && onlyIf.etagMatches !== object.etag) return describeObject(key, object);
      const range = options?.range as { length?: number } | undefined;
      const bytes = object.bytes.slice(0, range?.length);
      return {
        ...describeObject(key, object),
        body: new Response(bytes).body,
        arrayBuffer: async () => bytes.buffer,
      };
    },
    put: async (
      key: string,
      value: ReadableStream | ArrayBuffer | ArrayBufferView | string,
      options?: R2PutOptions,
    ) => {
      const bytes = value instanceof Uint8Array
        ? value
        : typeof value === "string"
          ? new TextEncoder().encode(value)
          : new Uint8Array(await new Response(value as BodyInit).arrayBuffer());
      const ifNoneMatch = options?.onlyIf instanceof Headers ? options.onlyIf.get("If-None-Match") : null;
      if (ifNoneMatch === "*" && objects.has(key)) return null;
      const object: Stored = {
        bytes,
        etag: String(++generation),
        customMetadata: options?.customMetadata,
      };
      objects.set(key, object);
      return describeObject(key, object);
    },
    delete: async (key: string | string[]) => {
      for (const item of Array.isArray(key) ? key : [key]) objects.delete(item);
    },
  };
  return { bucket: bucket as unknown as R2Bucket, objects };
}

const envWith = (bucket: R2Bucket) => ({ DB: testEnv.DB, R2_BUCKET: bucket }) as unknown as Env;

beforeEach(async () => {
  db = await createTestDb();
  await db.insert(users).values({
    id: "host",
    name: "Host",
    email: "host@example.com",
    normalizedEmail: "host@example.com",
    role: "user",
    createdAt: T0,
    updatedAt: T0,
  });
  await seedPersonalSpace(db, "host", { now: T0 });
  await db.insert(meetingLinks).values({
    id: "link_1",
    code: "abc-defg-hij",
    spaceId: "host_space",
    spaceKind: "personal",
    allowGuests: true,
    createdAt: T0,
    updatedAt: T0,
  });
  await db.insert(meetings).values({
    id: "meeting_1",
    meetingLinkId: "link_1",
    spaceId: "host_space",
    spaceKind: "personal",
    startedByUserId: "host",
    status: "ended",
    billingPrincipalType: "user",
    billingPrincipalId: "host",
    billingPlan: "free",
    allowGuests: true,
    recordingEnabled: false,
    joinPolicy: "open",
    startedAt: T0,
    endedAt: T0,
    updatedAt: T0,
  });
});

describe("publishMeetingWhiteboardPdf", () => {
  it("does not let a retry of an older handout publish replace the latest handout", async () => {
    const r2 = memoryR2();
    const uploadA = "11111111-1111-4111-8111-111111111111";
    const uploadB = "22222222-2222-4222-8222-222222222222";
    const keyA = meetingWhiteboardHandoutKey("meeting_1", uploadA);
    const keyB = meetingWhiteboardHandoutKey("meeting_1", uploadB);
    await r2.bucket.put(stagingWhiteboardPdfKey("meeting_1", uploadA), PDF_BYTES);
    await r2.bucket.put(stagingWhiteboardPdfKey("meeting_1", uploadB), PDF_BYTES);

    await expect(publishMeetingWhiteboardPdf(db, envWith(r2.bucket), {
      kind: "publishMeetingWhiteboardPdf",
      meetingId: "meeting_1",
      uploadId: uploadA,
      fileSize: PDF_BYTES.byteLength,
      userId: "host",
    })).resolves.toEqual({ kind: "published", r2Key: keyA });

    await expect(publishMeetingWhiteboardPdf(db, envWith(r2.bucket), {
      kind: "publishMeetingWhiteboardPdf",
      meetingId: "meeting_1",
      uploadId: uploadB,
      fileSize: PDF_BYTES.byteLength,
      userId: "host",
    })).resolves.toEqual({ kind: "published", r2Key: keyB });

    // A's final object is still in R2 awaiting its cleanup grace period.
    expect(await r2.bucket.head(keyA)).not.toBeNull();

    // Retrying A must return idempotently without overwriting B or queueing B for deletion.
    await expect(publishMeetingWhiteboardPdf(db, envWith(r2.bucket), {
      kind: "publishMeetingWhiteboardPdf",
      meetingId: "meeting_1",
      uploadId: uploadA,
      fileSize: PDF_BYTES.byteLength,
      userId: "host",
    })).resolves.toEqual({ kind: "published", r2Key: keyA });

    const current = await db.query.meetingArtifacts.findMany({
      where: { meetingId: "meeting_1", type: "whiteboard_pdf" },
    });
    expect(current.map((row) => row.r2Key)).toEqual([keyB]);

    const cleanupTasks = await db.select({ r2Key: r2ObjectCleanupTasks.r2Key }).from(r2ObjectCleanupTasks);
    expect(cleanupTasks.map((row) => row.r2Key)).toEqual([keyA]);
  });

  it("treats a retry of an already-committed handout as published without double-counting quota", async () => {
    const r2 = memoryR2();
    const uploadA = "33333333-3333-4333-8333-333333333333";
    const keyA = meetingWhiteboardHandoutKey("meeting_1", uploadA);
    // Free plan storage limit is 100 MiB; leave room for exactly PDF_BYTES.
    const freePlanLimitBytes = 100 * 1024 * 1024;
    await db.insert(files).values({
      id: "file_near_limit",
      spaceId: "host_space",
      type: "pdf",
      status: "committed",
      r2Key: "spaces/host_space/uploads/fill.pdf",
      filename: "fill.pdf",
      mimeType: "application/pdf",
      size: freePlanLimitBytes - PDF_BYTES.byteLength,
      uploadedByUserId: "host",
      committedAt: T0,
      createdAt: T0,
    });
    await r2.bucket.put(stagingWhiteboardPdfKey("meeting_1", uploadA), PDF_BYTES);

    await expect(publishMeetingWhiteboardPdf(db, envWith(r2.bucket), {
      kind: "publishMeetingWhiteboardPdf",
      meetingId: "meeting_1",
      uploadId: uploadA,
      fileSize: PDF_BYTES.byteLength,
      userId: "host",
    })).resolves.toEqual({ kind: "published", r2Key: keyA });

    // Replaying finalize now that the handout itself fills the remaining quota
    // must still succeed rather than returning quota_exceeded.
    await expect(publishMeetingWhiteboardPdf(db, envWith(r2.bucket), {
      kind: "publishMeetingWhiteboardPdf",
      meetingId: "meeting_1",
      uploadId: uploadA,
      fileSize: PDF_BYTES.byteLength,
      userId: "host",
    })).resolves.toEqual({ kind: "published", r2Key: keyA });

    const current = await db.select({ r2Key: meetingArtifacts.r2Key }).from(meetingArtifacts);
    expect(current.map((row) => row.r2Key)).toEqual([keyA]);
  });
});
