import { useCallback, type RefObject } from "react";
import type { BoardElement, ElementId, PageRecord, Rect } from "@orbmeet/whiteboard-core/document";
import type { PageStackEntry } from "@orbmeet/whiteboard-core/page-geometry";
import type { CameraInsets, CameraState } from "../camera/camera.ts";
import { compositePageToCanvas } from "../engine/capture.ts";
import {
  pastedImageFilename,
  pastePosition,
  type PasteTarget,
} from "../engine/clipboard.ts";
import type { BoardController } from "../engine/controller.ts";
import type { BoardStore } from "../engine/store.ts";
import type { PageSurfaceNodes } from "./page-view.tsx";

export interface BoardImageUploadResult {
  src: string;
  width?: number;
  height?: number;
  mimeType?: string;
  blob?: Blob;
}

export interface UseBoardUploadsOptions {
  store: BoardStore;
  controller: BoardController;
  rootRef: RefObject<HTMLDivElement | null>;
  cameraRef: RefObject<CameraState>;
  viewportRef: RefObject<{ width: number; height: number }>;
  insetsRef: RefObject<CameraInsets>;
  stackRef: RefObject<readonly PageStackEntry[]>;
  uploadImage?: (file: Blob, fileName?: string) => Promise<BoardImageUploadResult>;
  seedImage: (src: string, blob: Blob) => void;
  resolveImage: (src: string) => HTMLImageElement | null;
}

/**
 * Handles visible-area placement targeting, single/batch image uploads,
 * clipboard image paste, and composite snip-to-image capture.
 */
export function useBoardUploads({
  store,
  controller,
  rootRef,
  cameraRef,
  viewportRef,
  insetsRef,
  stackRef,
  uploadImage,
  seedImage,
  resolveImage,
}: UseBoardUploadsOptions) {
  // Center pasted/uploaded content in the visible part of the active page, excluding the tools.
  const getPasteTarget = useCallback((): PasteTarget => {
    const { panX, panY, zoom } = cameraRef.current;
    const { width, height } = viewportRef.current;
    const { left, top, right, bottom } = insetsRef.current;
    const page = stackRef.current.find((p) => p.id === controller.ui.activePageId) ?? stackRef.current[0];
    const center = (start: number, end: number, size: number) => {
      const from = Math.max(0, start);
      const to = Math.min(size, end);
      return from < to ? (from + to) / 2 : size / 2;
    };
    return {
      pageId: page.id,
      x: center((left - panX) / zoom - page.x, (width - right - panX) / zoom - page.x, page.width),
      y: center((top - panY) / zoom - page.y, (height - bottom - panY) / zoom - page.y, page.height),
    };
  }, [controller, cameraRef, viewportRef, insetsRef, stackRef]);

  const insertUploadedImages = useCallback(
    async (
      items: ReadonlyArray<{ blob: Blob; fileName?: string }>,
      targetPageId = controller.ui.activePageId,
      baseTarget?: PasteTarget,
    ) => {
      if (!uploadImage || !controller.canMutate || items.length === 0) return;
      const taskId = `img_upload_${Date.now()}`;
      const label = items.length === 1 ? "Uploading image…" : `Uploading ${items.length} images…`;
      controller.setProgressTask({ id: taskId, label }, taskId);
      const insertedIds: ElementId[] = [];
      let failed = 0;
      let lastErrorMessage: string | null = null;
      try {
        const uploadedResults = await Promise.allSettled(
          items.map(async ({ blob, fileName }) => ({
            blob,
            fileName,
            uploaded: await uploadImage(blob, fileName),
          })),
        );
        const page = store.document.pages.find((p) => p.id === targetPageId);
        if (!page || !controller.canMutate || !rootRef.current) return;

        const succeeded = uploadedResults.flatMap((res) => {
          if (res.status === "fulfilled") return [res.value];
          failed += 1;
          lastErrorMessage = res.reason instanceof Error ? res.reason.message : "Image upload failed";
          return [];
        });

        if (succeeded.length > 0) {
          const fallbackTarget = getPasteTarget();
          const anchor = baseTarget
            ?? (fallbackTarget.pageId === page.id
              ? fallbackTarget
              : { pageId: page.id, x: page.width / 2, y: page.height / 2 });
          const zIndices = controller.nextZIndices(page.id, succeeded.length);
          const elements: BoardElement[] = [];
          const assets: Array<{
            id: string;
            src: string;
            mimeType: string;
            width: number;
            height: number;
            name?: string;
          }> = [];

          succeeded.forEach(({ blob, fileName, uploaded }, index) => {
            seedImage(uploaded.src, uploaded.blob ?? blob);
            const natW = Math.max(1, uploaded.width ?? 600);
            const natH = Math.max(1, uploaded.height ?? 450);
            const fitScale = Math.min((page.width * 0.7) / natW, (page.height * 0.7) / natH);
            const scale =
              natW < 40 && natH < 40
                ? Math.min(fitScale, 40 / Math.max(natW, natH))
                : Math.min(1, fitScale);
            const w = Math.max(1, Math.round(natW * scale));
            const h = Math.max(1, Math.round(natH * scale));
            const assetId = `asset_${crypto.randomUUID().slice(0, 12)}`;
            const elementId = `img_${crypto.randomUUID().slice(0, 12)}`;
            const offset = index * 28;
            const placement: PasteTarget = {
              pageId: page.id,
              x: anchor.x + offset,
              y: anchor.y + offset,
            };
            elements.push({
              id: elementId,
              type: "image",
              pageId: page.id,
              zIndex: zIndices[index],
              ...pastePosition(page, placement, w, h),
              w,
              h,
              rotation: 0,
              locked: false,
              assetId,
              opacity: 1,
              isPageBackground: false,
            });
            assets.push({
              id: assetId,
              src: uploaded.src,
              mimeType: uploaded.mimeType ?? (blob.type || "image/png"),
              width: natW,
              height: natH,
              ...(fileName ? { name: fileName } : {}),
            });
            insertedIds.push(elementId);
          });

          const inserted = controller.insertElements(elements, assets);
          if (!inserted) throw new Error("Couldn’t insert image");
          // Select the inserted image(s) unless the user started an inline edit while uploading.
          if (!controller.ui.editingElementId) {
            controller.select(insertedIds);
          }
        }

        if (failed > 0) {
          controller.showToast(
            succeeded.length > 0
              ? `Placed ${succeeded.length} image${succeeded.length === 1 ? "" : "s"}, ${failed} failed`
              : (lastErrorMessage ?? "Image upload failed"),
            "error",
          );
        }
      } catch (error) {
        controller.showToast(
          error instanceof Error ? error.message : "Image upload failed",
          "error",
        );
      } finally {
        controller.setProgressTask(null, taskId);
      }
    },
    [uploadImage, controller, store, rootRef, seedImage, getPasteTarget],
  );

  const insertUploadedImage = useCallback(
    async (file: Blob, fileName?: string, targetPageId = controller.ui.activePageId, target?: PasteTarget) => {
      await insertUploadedImages([{ blob: file, fileName }], targetPageId, target);
    },
    [controller, insertUploadedImages],
  );

  const pasteImages = useCallback(async (blobs: readonly Blob[], target: PasteTarget) => {
    if (!uploadImage) {
      controller.showToast("Image uploads are unavailable on this board.", "error");
      return;
    }
    await insertUploadedImages(
      blobs.map((blob) => ({ blob, fileName: pastedImageFilename(blob) })),
      target.pageId,
      target,
    );
  }, [controller, insertUploadedImages, uploadImage]);

  // Composite Snip tool handler (includes Canvas2D ink/shapes AND KaTeX text/tables!)
  const handleSnipCapture = useCallback(
    (page: PageRecord, rect: Rect, nodes: PageSurfaceNodes) => {
      if (!uploadImage) return;
      void (async () => {
        const out = await compositePageToCanvas({
          doc: store.document,
          page,
          resolveImage,
          staticCanvas: nodes.canvas,
          domOverlay: nodes.domOverlay,
          cropRect: rect,
          scale: 2,
        });
        out.toBlob((blob) => {
          if (blob) void insertUploadedImage(blob, "snip.png", page.id);
        }, "image/png");
      })();
    },
    [uploadImage, store, resolveImage, insertUploadedImage],
  );

  return {
    getPasteTarget,
    insertUploadedImages,
    pasteImages,
    handleSnipCapture,
  };
}
