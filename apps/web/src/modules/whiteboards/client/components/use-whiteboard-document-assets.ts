import { useCallback, useEffect, useRef, useState } from "react";
import type { WhiteboardUploadResult } from "@orbmeet/whiteboard-client/react";
import { prepareImageForWhiteboard } from "./prepare-image";

export type WhiteboardUploadItem = {
  id: string;
  name: string;
  progress: number | null;
};

interface WhiteboardDocumentAssetsOptions {
  whiteboardId: string;
  getToken: () => string;
}

class HttpUploadError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

function sendXhrBinary<T>(options: {
  url: string;
  token: string;
  contentType: string;
  body: Blob;
  timeoutMs: number;
  onProgress?: (percent: number) => void;
  onUploadComplete?: () => void;
}): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.upload.addEventListener("progress", (event) => {
      if (!event.lengthComputable || event.total <= 0) return;
      const pct = Math.min(99, Math.round((event.loaded / event.total) * 100));
      options.onProgress?.(pct);
    });
    xhr.upload.addEventListener("load", () => {
      options.onUploadComplete?.();
    });
    xhr.addEventListener("load", () => {
      let parsed: unknown = null;
      try {
        parsed = xhr.responseText ? JSON.parse(xhr.responseText) : null;
      } catch {
        // Non-JSON response body.
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(parsed as T);
        return;
      }
      const message =
        parsed && typeof parsed === "object" && "error" in parsed && typeof (parsed as { error?: unknown }).error === "string"
          ? (parsed as { error: string }).error
          : `Upload failed (${xhr.status})`;
      reject(new HttpUploadError(message, xhr.status));
    });
    xhr.addEventListener("error", () => reject(new HttpUploadError("Network error while uploading", 0)));
    xhr.addEventListener("abort", () => reject(new HttpUploadError("Upload aborted", 0)));
    xhr.addEventListener("timeout", () => reject(new HttpUploadError("Upload timed out", 504)));
    xhr.timeout = options.timeoutMs;
    xhr.open("POST", options.url);
    xhr.setRequestHeader("Authorization", `Bearer ${options.token}`);
    xhr.setRequestHeader("Content-Type", options.contentType);
    xhr.send(options.body);
  });
}

function isRetryableUploadError(error: unknown): boolean {
  return error instanceof HttpUploadError && (error.status === 0 || error.status >= 500);
}

/**
 * Single-round-trip whiteboard image and PDF uploads authorized by the live
 * whiteboard bearer JWT (works identically in meetings and standalone boards).
 */
export function useWhiteboardDocumentAssets({
  whiteboardId,
  getToken,
}: WhiteboardDocumentAssetsOptions) {
  const [uploads, setUploads] = useState<WhiteboardUploadItem[]>([]);
  const getTokenRef = useRef(getToken);
  useEffect(() => {
    getTokenRef.current = getToken;
  }, [getToken]);

  const uploadImage = useCallback(
    async (blob: Blob, rawFileName = "image.png"): Promise<WhiteboardUploadResult> => {
      const uploadId = `img-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      setUploads((current) => [...current, { id: uploadId, name: rawFileName, progress: null }]);

      try {
        const prepared = await prepareImageForWhiteboard(blob, rawFileName);
        setUploads((current) =>
          current.map((u) => (u.id === uploadId ? { ...u, name: prepared.filename, progress: 0 } : u)),
        );

        const params = new URLSearchParams({
          whiteboardId,
          filename: prepared.filename,
        });
        const url = `/api/whiteboard/image-upload?${params.toString()}`;

        const attemptUpload = () =>
          sendXhrBinary<{ assetUrl: string; mimeType: string; size: number }>({
            url,
            token: getTokenRef.current(),
            contentType: prepared.mimeType,
            body: prepared.blob,
            timeoutMs: 60_000,
            onProgress: (progress) => {
              setUploads((current) =>
                current.map((u) => (u.id === uploadId ? { ...u, progress } : u)),
              );
            },
            onUploadComplete: () => {
              setUploads((current) =>
                current.map((u) => (u.id === uploadId ? { ...u, progress: 100 } : u)),
              );
            },
          });

        let result: { assetUrl: string; mimeType: string; size: number };
        try {
          result = await attemptUpload();
        } catch (error) {
          if (!isRetryableUploadError(error)) throw error;
          await new Promise((resolve) => setTimeout(resolve, 250));
          result = await attemptUpload();
        }

        return {
          src: result.assetUrl,
          width: prepared.width,
          height: prepared.height,
          mimeType: result.mimeType || prepared.mimeType,
          blob: prepared.blob,
        };
      } finally {
        setUploads((current) => current.filter((u) => u.id !== uploadId));
      }
    },
    [whiteboardId],
  );

  const importPdf = useCallback(
    async (
      file: File,
      afterPageNumber?: number,
    ): Promise<{ insertedPageIds: string[]; firstPageNumber: number }> => {
      const uploadId = `pdf-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      setUploads((current) => [...current, { id: uploadId, name: file.name, progress: 0 }]);

      try {
        const params = new URLSearchParams({ whiteboardId });
        if (afterPageNumber !== undefined) params.set("afterPageNumber", String(afterPageNumber));
        return await sendXhrBinary<{ insertedPageIds: string[]; firstPageNumber: number }>({
          url: `/api/whiteboard/pdf-import?${params.toString()}`,
          token: getTokenRef.current(),
          contentType: "application/pdf",
          body: file,
          timeoutMs: 180_000,
          onProgress: (progress) => {
            setUploads((current) =>
              current.map((u) => (u.id === uploadId ? { ...u, progress } : u)),
            );
          },
          onUploadComplete: () => {
            setUploads((current) =>
              current.map((u) =>
                u.id === uploadId ? { ...u, name: "Rendering PDF…", progress: null } : u,
              ),
            );
          },
        });
      } finally {
        setUploads((current) => current.filter((u) => u.id !== uploadId));
      }
    },
    [whiteboardId],
  );

  return {
    uploadImage,
    importPdf,
    uploads,
  };
}
