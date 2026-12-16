import { useCallback, useEffect, useRef, useState } from "react";
import { buildWhiteboardAssetViewerUrl, WHITEBOARD_ASSET_API_PREFIX } from "@orbmeet/whiteboard-core/whiteboard-asset-key";

interface CachedImage {
  image: HTMLImageElement;
  objectUrl?: string;
  retry?: ReturnType<typeof setTimeout>;
}

export function useBoardImageCache(whiteboardId?: string, resolveAssetUrl?: (src: string) => string) {
  const cache = useRef(new Map<string, CachedImage>());
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    const images = cache.current;
    return () => {
      for (const { image, objectUrl, retry } of images.values()) {
        clearTimeout(retry);
        image.onload = image.onerror = null;
        if (objectUrl && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
          URL.revokeObjectURL(objectUrl);
        }
      }
      images.clear();
    };
  }, []);

  const toUrl = useCallback(
    (src: string) => (resolveAssetUrl ? resolveAssetUrl(src) : buildWhiteboardAssetViewerUrl(src, whiteboardId)),
    [resolveAssetUrl, whiteboardId],
  );

  /**
   * Pre-populate the cache with a just-uploaded local Blob so uploaded, pasted,
   * and snipped images paint instantaneously without waiting for a round-trip
   * re-download from object storage.
   */
  const seedImage = useCallback(
    (src: string, blob: Blob) => {
      const url = toUrl(src);
      if (!url || cache.current.has(url)) return;
      if (typeof URL === "undefined" || typeof URL.createObjectURL !== "function") return;
      const objectUrl = URL.createObjectURL(blob);
      const image = new Image();
      const entry: CachedImage = { image, objectUrl };
      image.decoding = "async";
      image.onload = () => setRevision((n) => n + 1);
      image.onerror = () => {
        // Evict a blob that failed to decode locally so the next render falls
        // back to fetching the transcoded asset URL from object storage.
        if (cache.current.get(url) === entry) {
          cache.current.delete(url);
        }
        if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
          URL.revokeObjectURL(objectUrl);
        }
        setRevision((n) => n + 1);
      };
      cache.current.set(url, entry);
      image.src = objectUrl;
    },
    [toUrl],
  );

  // A new resolver reference repaints page canvases and thumbnails after a load.
  const resolveImage = useCallback(
    (src: string): HTMLImageElement | null => {
      void revision;
      const url = toUrl(src);
      if (!url) return null;
      const cached = cache.current.get(url);
      if (cached) return cached.image;

      const image = new Image();
      const entry: CachedImage = { image };
      cache.current.set(url, entry);
      image.decoding = "async";
      image.onload = () => setRevision((n) => n + 1);
      if (!resolveAssetUrl && url.startsWith(WHITEBOARD_ASSET_API_PREFIX)) {
        let attempts = 0;
        image.onerror = () => {
          if (attempts >= 4) return;
          const delay = 500 * 2 ** attempts;
          attempts += 1;
          entry.retry = setTimeout(() => {
            image.src = `${url}${url.includes("?") ? "&" : "?"}attempt=${attempts}`;
          }, delay);
        };
      }
      image.src = url;
      return image;
    },
    [resolveAssetUrl, toUrl, revision],
  );

  return { resolveImage, seedImage };
}

export function useBoardImages(whiteboardId?: string, resolveAssetUrl?: (src: string) => string) {
  return useBoardImageCache(whiteboardId, resolveAssetUrl).resolveImage;
}
