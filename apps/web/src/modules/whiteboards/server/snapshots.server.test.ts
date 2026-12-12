import { createEmptyBoardDocument } from "@orbmeet/whiteboard-core/document";
import { SNAPSHOT_METADATA } from "@orbmeet/whiteboard-core/document-keys";
import { expect, it, vi } from "vitest";
import { copyStoredSnapshot, readStoredSnapshot, readStoredSnapshotMeta } from "./snapshots.server";

it("returns null for a missing snapshot", async () => {
  const env = { R2_BUCKET: { get: async () => null } } as unknown as Env;
  await expect(readStoredSnapshot(env, "missing")).resolves.toBeNull();
});

it("rejects malformed snapshot bytes before copying", async () => {
  const put = vi.fn();
  const env = { R2_BUCKET: { get: async () => new Response("{}"), put } } as unknown as Env;
  await expect(copyStoredSnapshot(env, "source", "copy")).rejects.toThrow("Corrupted whiteboard snapshot");
  expect(put).not.toHaveBeenCalled();
});

it("preserves the original bytes and clock and recomputes the content hash", async () => {
  const body = JSON.stringify(createEmptyBoardDocument(), null, 2);
  const put = vi.fn();
  const get = async () => ({
    arrayBuffer: async () => new TextEncoder().encode(body).buffer,
    customMetadata: { [SNAPSHOT_METADATA.documentClock]: "42", [SNAPSHOT_METADATA.hash]: "0".repeat(32) },
  });
  const env = { R2_BUCKET: { get, put } } as unknown as Env;
  const source = await readStoredSnapshotMeta(env, "source");
  const copy = await copyStoredSnapshot(env, "source", "copy");
  expect(copy).toEqual({ ...source, key: "copy", documentClock: 42 });
  expect(copy.hash).not.toBe("0".repeat(32));
  expect(put).toHaveBeenCalledWith("copy", new TextEncoder().encode(body), expect.objectContaining({
    customMetadata: { [SNAPSHOT_METADATA.documentClock]: "42", [SNAPSHOT_METADATA.hash]: copy.hash },
  }));
});
