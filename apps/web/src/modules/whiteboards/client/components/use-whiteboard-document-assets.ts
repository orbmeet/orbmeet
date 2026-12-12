import { useCallback, useState } from "react";
import { buildWhiteboardAssetViewerUrl } from "@orbmeet/whiteboard-core/whiteboard-asset-key";
import type { WhiteboardUploadResult } from "@orbmeet/whiteboard-client/react";
import {
  finalizeWhiteboardUpload,
  getWhiteboardUploadUrl,
} from "@/modules/whiteboards/server/uploads.functions";
import { getServerErrorStatusCode } from "@/lib/error-inspection";

export type WhiteboardUploadItem = {
  id: string;
  name: string;
  progress: number | null;
};

interface WhiteboardDocumentAssetsOptions {
  whiteboardId: string;
  meeting?: {
    meetingId: string;
    connectionId: string;
  };
}

async function readImageDimensions(blob: Blob): Promise<{ width: number; height: number }> {
  if (typeof createImageBitmap === "function") {
    try {
      const bmp = await createImageBitmap(blob);
      const dims = { width: bmp.width, height: bmp.height };
      bmp.close();
      return dims;
    } catch {
      // fall through
    }
  }
  return { width: 800, height: 600 };
}

/**
 * Document-scoped two-phase presigned R2 asset upload & viewer URL resolver.
 * Commits metadata in D1 strictly before returning `src` to the canvas.
 */
export function useWhiteboardDocumentAssets({
  whiteboardId,
  meeting,
}: WhiteboardDocumentAssetsOptions) {
  const [uploads, setUploads] = useState<WhiteboardUploadItem[]>([]);
  const meetingId = meeting?.meetingId;
  const connectionId = meeting?.connectionId;

  const uploadImage = useCallback(
    async (blob: Blob, fileName = "image.png"): Promise<WhiteboardUploadResult> => {
      const uploadId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const mimeType = blob.type || "image/png";
      const dims = await readImageDimensions(blob);
      setUploads((current) => [...current, { id: uploadId, name: fileName, progress: null }]);

      let rollbackUpload: (() => Promise<void>) | null = null;
      try {
        const documentAuthority = meetingId ? { meetingId, connectionId } : {};
        const { uploadUrl, assetUrl } = await getWhiteboardUploadUrl({
          data: {
            filename: fileName,
            mimeType,
            fileSize: blob.size,
            whiteboardId,
            ...documentAuthority,
          },
        });

        let finalizing: Promise<void> | null = null;
        let chosenAction: "commit" | "rollback" | null = null;
        const finalize = (action: "commit" | "rollback"): Promise<void> => {
          if (chosenAction && chosenAction !== action) {
            return chosenAction === "commit"
              ? Promise.resolve()
              : Promise.reject(new Error("Whiteboard upload was rolled back"));
          }
          chosenAction = action;
          finalizing ??= finalizeWhiteboardUpload({
            data: { action, assetUrl, whiteboardId, ...documentAuthority },
          })
            .then(() => undefined)
            .catch((error: unknown) => {
              finalizing = null;
              if (action === "rollback" || getServerErrorStatusCode(error) !== undefined) {
                chosenAction = null;
              }
              throw error;
            });
          return finalizing;
        };
        rollbackUpload = () => finalize("rollback");

        setUploads((current) =>
          current.map((u) => (u.id === uploadId ? { ...u, progress: 0 } : u)),
        );

        await new Promise<void>((resolve, reject) => {
          const xhr = new XMLHttpRequest();
          xhr.upload.addEventListener("progress", (event) => {
            if (!event.lengthComputable) return;
            const progress = Math.round((event.loaded / event.total) * 100);
            setUploads((current) =>
              current.map((u) => (u.id === uploadId ? { ...u, progress } : u)),
            );
          });
          xhr.addEventListener("load", () => {
            if (xhr.status >= 200 && xhr.status < 300) resolve();
            else reject(new Error(`Upload failed: ${xhr.status}`));
          });
          xhr.addEventListener("error", () => reject(new Error("Upload failed")));
          xhr.addEventListener("abort", () => reject(new Error("Upload aborted")));
          xhr.addEventListener("timeout", () => reject(new Error("Upload timed out")));
          xhr.timeout = 120_000;
          xhr.open("PUT", uploadUrl);
          xhr.setRequestHeader("Content-Type", mimeType);
          xhr.send(blob);
        });

        await finalize("commit");
        return { src: assetUrl, width: dims.width, height: dims.height };
      } catch (error) {
        await rollbackUpload?.().catch(() => {});
        throw error;
      } finally {
        setUploads((current) => current.filter((u) => u.id !== uploadId));
      }
    },
    [connectionId, meetingId, whiteboardId],
  );

  const importPdf = useCallback(
    async (
      file: File,
      token: string,
      afterPageNumber?: number,
    ): Promise<{ insertedPageIds: string[]; firstPageNumber: number }> => {
      const uploadId = `pdf-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      setUploads((current) => [...current, { id: uploadId, name: `Importing ${file.name}…`, progress: null }]);
      try {
        const params = new URLSearchParams({ whiteboardId });
        if (afterPageNumber !== undefined) params.set("afterPageNumber", String(afterPageNumber));
        const res = await fetch(`/api/whiteboard/pdf-import?${params.toString()}`, {
          method: "POST",
          headers: {
            "Content-Type": "application/pdf",
            Authorization: `Bearer ${token}`,
          },
          body: file,
        });
        if (!res.ok) {
          const body = (await res.json().catch(() => ({}))) as { error?: string };
          throw new Error(body.error ?? `PDF import failed (${res.status})`);
        }
        return await res.json<{ insertedPageIds: string[]; firstPageNumber: number }>();
      } finally {
        setUploads((current) => current.filter((u) => u.id !== uploadId));
      }
    },
    [whiteboardId],
  );

  const resolveAssetUrl = useCallback(
    (src: string) => buildWhiteboardAssetViewerUrl(src, whiteboardId),
    [whiteboardId],
  );

  return {
    resolveAssetUrl,
    uploadImage,
    importPdf,
    uploads,
  };
}
