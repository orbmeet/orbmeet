import { useCallback, useEffect, useRef, useState } from "react";
import { buildWhiteboardAssetViewerUrl, WHITEBOARD_ASSET_API_PREFIX } from "@orbmeet/whiteboard-core/whiteboard-asset-key";

interface CachedImage {
  image: HTMLImageElement;
  retry?: ReturnType<typeof setTimeout>;
}

export function useBoardImages(whiteboardId?: string, resolveAssetUrl?: (src: string) => string) {
  const cache = useRef(new Map<string, CachedImage>());
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    const images = cache.current;
    return () => {
      for (const { image, retry } of images.values()) {
        clearTimeout(retry);
        image.onload = image.onerror = null;
      }
      images.clear();
    };
  }, []);

  // A new resolver reference repaints page canvases and thumbnails after a load.
  return useCallback((src: string): HTMLImageElement | null => {
    void revision;
    const url = resolveAssetUrl ? resolveAssetUrl(src) : buildWhiteboardAssetViewerUrl(src, whiteboardId);
    if (!url) return null;
    const cached = cache.current.get(url);
    if (cached) return cached.image;

    const image = new Image();
    const entry: CachedImage = { image };
    cache.current.set(url, entry);
    image.decoding = "async";
    image.onload = () => setRevision(n => n + 1);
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
  }, [resolveAssetUrl, whiteboardId, revision]);
}
