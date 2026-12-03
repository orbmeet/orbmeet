import type { Database } from "@orbmeet/db";
import { promoteImmutableUpload } from "./immutable-upload";
import { enqueueR2ObjectCleanup, keepR2ObjectStatement } from "./r2-cleanup.server";
import { commitReservedFileMetadata } from "./register";

const PDF_SIGNATURE = [0x25, 0x50, 0x44, 0x46, 0x2d] as const; // "%PDF-"
const UPLOAD_COMMIT_WINDOW_MS = 10 * 60_000;

/**
 * Turn a reserved, staged Space PDF into a permanent object plus its metadata.
 *
 * The final key is pre-owed to `r2_object_cleanup_tasks` with a commit window
 * before promotion so a crash between R2 promote and D1 commit is cleaned up
 * automatically by the existing R2 GC once the window lapses; any committed
 * `files` row keeps the object referenced and clears the cleanup task.
 */
export async function commitSpacePdfUpload(
  db: Database,
  bucket: R2Bucket,
  input: {
    assetId: string;
    /** Links the committed file as the Whiteboard's reusable source when given. */
    whiteboardId?: string;
    spaceId: string;
    filename: string;
    /** The authenticated uploader; the promote validates object ownership against it. */
    owner: string;
    stagedR2Key: string;
    r2Key: string;
    reservationPrincipal: string;
    reservationScope: string;
    /** The reserved byte count the promoted object must match exactly. */
    expectedSize: number;
    maxSize: number;
  },
): Promise<R2Object> {
  await enqueueR2ObjectCleanup(db, [input.r2Key], new Date(), {
    referenceWithinMs: UPLOAD_COMMIT_WINDOW_MS,
  });
  const finalObject = await promoteImmutableUpload(bucket, {
    stagingKey: input.stagedR2Key,
    finalKey: input.r2Key,
    owner: input.owner,
    mimeType: "application/pdf",
    maxSize: input.maxSize,
    expectedSize: input.expectedSize,
    signature: PDF_SIGNATURE,
  });
  await commitReservedFileMetadata(db, {
    id: input.assetId,
    whiteboardId: input.whiteboardId,
    spaceId: input.spaceId,
    type: "pdf",
    r2Key: input.r2Key,
    filename: input.filename,
    mimeType: "application/pdf",
    size: finalObject.size,
    uploadedByUserId: input.owner,
    createdAt: new Date(),
    reservationPrincipal: input.reservationPrincipal,
    reservationScope: input.reservationScope,
  });
  await keepR2ObjectStatement(db, input.r2Key).catch(() => undefined);
  await bucket.delete(input.stagedR2Key).catch(() => undefined);
  return finalObject;
}
