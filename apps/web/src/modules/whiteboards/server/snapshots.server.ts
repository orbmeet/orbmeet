import "@tanstack/react-start/server-only";
import type { BoardDocument } from "@orbmeet/whiteboard-core/document";
import { readSnapshotMetadata, SNAPSHOT_METADATA } from "@orbmeet/whiteboard-core/document-keys";
import { computeBoardContentHash, extractBoardAssetKeys, validateBoardDocument } from "@orbmeet/whiteboard-core/snapshot";
import type { SnapshotMeta } from "@orbmeet/whiteboard-core/sync-commands";
import { Errors } from "@/lib/app-errors";

interface StoredSnapshot {
  document: BoardDocument;
  bytes: Uint8Array;
  documentClock: number;
}

export async function readStoredSnapshot(env: Env, key: string): Promise<StoredSnapshot | null> {
  const object = await env.R2_BUCKET.get(key);
  if (!object) return null;
  const bytes = new Uint8Array(await object.arrayBuffer());
  const validated = validateBoardDocument(bytes);
  if (!validated.ok) throw Errors.VALIDATION(`Corrupted whiteboard snapshot: ${validated.message}`);
  return {
    document: validated.document,
    bytes,
    documentClock: readSnapshotMetadata(object.customMetadata).documentClock ?? 0,
  };
}

async function snapshotMeta(key: string, snapshot: StoredSnapshot): Promise<SnapshotMeta> {
  return {
    key,
    hash: await computeBoardContentHash(snapshot.document),
    documentClock: snapshot.documentClock,
    size: snapshot.bytes.byteLength,
    assetKeys: extractBoardAssetKeys(snapshot.document),
  };
}

export async function readStoredSnapshotMeta(env: Env, key: string): Promise<SnapshotMeta | null> {
  const snapshot = await readStoredSnapshot(env, key);
  return snapshot ? snapshotMeta(key, snapshot) : null;
}

/** Keep the exact bytes of a meeting capture when saving it as an immutable revision. */
export async function copyStoredSnapshot(env: Env, sourceKey: string, destinationKey: string): Promise<SnapshotMeta> {
  const snapshot = await readStoredSnapshot(env, sourceKey);
  if (!snapshot) throw Errors.NOT_FOUND("Whiteboard snapshot");
  const meta = await snapshotMeta(destinationKey, snapshot);
  await env.R2_BUCKET.put(destinationKey, snapshot.bytes, {
    httpMetadata: { contentType: "application/json" },
    customMetadata: {
      [SNAPSHOT_METADATA.hash]: meta.hash,
      [SNAPSHOT_METADATA.documentClock]: String(meta.documentClock),
    },
  });
  return meta;
}
