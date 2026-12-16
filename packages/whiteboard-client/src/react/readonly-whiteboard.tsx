import "./whiteboard-canvas.css";
import { useEffect, useMemo, useRef, useState } from "react";
import type { BoardDocument } from "@orbmeet/whiteboard-core/document";
import { computePageStack } from "@orbmeet/whiteboard-core/page-geometry";
import * as stylex from "@stylexjs/stylex";
import {
  activePageIndexForCamera,
  cameraForPage,
  clampCamera,
  visiblePageRange,
  zoomCameraAtPoint,
  type CameraState,
} from "../camera/camera.ts";
import { BoardController } from "../engine/controller.ts";
import { BoardStore } from "../engine/store.ts";
import { useBoardImages } from "./use-board-images.ts";
import { useBoardViewport } from "./use-board-viewport.ts";
import { PageView } from "./page-view.tsx";

const styles = stylex.create({
  stage: {
    position: "relative",
    width: "100%",
    height: "100%",
    overflow: "hidden",
  },
  world: (transform: string) => ({
    position: "absolute",
    top: 0,
    left: 0,
    transformOrigin: "0 0",
    transform,
  }),
  pager: {
    position: "absolute",
    bottom: 12,
    left: "50%",
    transform: "translateX(-50%)",
    display: "inline-flex",
    alignItems: "center",
    gap: 8,
    paddingBlock: 4,
    paddingInline: 12,
    borderRadius: 999,
    backgroundColor: "rgba(255, 255, 255, 0.94)",
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "rgba(15, 23, 42, 0.12)",
    boxShadow: "0 2px 10px rgba(15, 23, 42, 0.1)",
    fontSize: 13,
    fontWeight: 500,
    color: "#0f172a",
    zIndex: 10,
  },
  btn: {
    borderWidth: 0,
    backgroundColor: "transparent",
    color: "#334155",
    cursor: "pointer",
    paddingBlock: 2,
    paddingInline: 6,
    fontWeight: 600,
  },
});

export interface ReadOnlyWhiteboardProps {
  document: BoardDocument;
  whiteboardId?: string;
  resolveAssetUrl?: (src: string) => string;
  initialPageIndex?: number;
  showPager?: boolean;
}

const READONLY_INSETS = { left: 16, right: 16, top: 16, bottom: 52 };

/** Zero-sync read-only board viewer for meeting recaps, history, and guest handoff. */
export function ReadOnlyWhiteboard({
  document,
  whiteboardId,
  resolveAssetUrl,
  initialPageIndex = 0,
  showPager = true,
}: ReadOnlyWhiteboardProps) {
  const { rootRef, viewport, viewportRef } = useBoardViewport({ width: 960, height: 640 });
  const resolveImage = useBoardImages(whiteboardId, resolveAssetUrl);
  const [rawPageIndex, setPageIndex] = useState(initialPageIndex);
  const maxPageIndex = Math.max(0, document.pages.length - 1);
  const pageIndex = Math.max(0, Math.min(rawPageIndex, maxPageIndex));
  const pageIndexRef = useRef(pageIndex);
  useEffect(() => {
    pageIndexRef.current = pageIndex;
  }, [pageIndex]);
  const [camera, setCamera] = useState<CameraState>({ panX: 16, panY: 16, zoom: 0.75 });
  const cameraRef = useRef<CameraState>(camera);
  useEffect(() => {
    cameraRef.current = camera;
  }, [camera]);
  const panDragRef = useRef<{ pointerId: number; startX: number; startY: number; origPanX: number; origPanY: number } | null>(null);
  const skipCameraResetRef = useRef(false);

  const controller = useMemo(
    () => new BoardController(new BoardStore({ initialDocument: document })),
    [document],
  );
  const stack = useMemo(() => computePageStack(document.pages), [document.pages]);
  const stackRef = useRef(stack);
  useEffect(() => {
    stackRef.current = stack;
  }, [stack]);

  useEffect(() => {
    if (skipCameraResetRef.current) {
      skipCameraResetRef.current = false;
      return;
    }
    setCamera(cameraForPage(pageIndex, viewport, READONLY_INSETS, document.pages));
  }, [pageIndex, viewport, document.pages]);

  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const vp = viewportRef.current;
      if (e.ctrlKey || e.metaKey) {
        const rect = el.getBoundingClientRect();
        const originX = rect.width > 0 ? e.clientX - rect.left : vp.width / 2;
        const originY = rect.height > 0 ? e.clientY - rect.top : vp.height / 2;
        setCamera((curr) =>
          zoomCameraAtPoint(
            curr,
            curr.zoom * Math.exp(-e.deltaY * 0.004),
            originX,
            originY,
            vp,
            READONLY_INSETS,
            document.pages,
          ),
        );
      } else {
        const next = clampCamera(
          { panX: cameraRef.current.panX - e.deltaX, panY: cameraRef.current.panY - e.deltaY, zoom: cameraRef.current.zoom },
          vp,
          READONLY_INSETS,
          document.pages,
        );
        cameraRef.current = next;
        setCamera(next);
        const visibleIdx = activePageIndexForCamera(next, vp, READONLY_INSETS, stackRef.current);
        if (visibleIdx >= 0 && visibleIdx !== pageIndexRef.current) {
          skipCameraResetRef.current = true;
          pageIndexRef.current = visibleIdx;
          setPageIndex(visibleIdx);
        }
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [document.pages, rootRef, viewportRef]);

  const visible = useMemo(() => visiblePageRange(camera, viewport, stack, 1), [camera, viewport, stack]);

  const endPanDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (panDragRef.current?.pointerId !== e.pointerId) return;
    panDragRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  };

  return (
    <div
      ref={rootRef}
      className="om-wb-root"
      onPointerDown={(e) => {
        if (e.target instanceof Element && e.target.closest("[data-wb-hud]")) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        panDragRef.current = {
          pointerId: e.pointerId,
          startX: e.clientX,
          startY: e.clientY,
          origPanX: cameraRef.current.panX,
          origPanY: cameraRef.current.panY,
        };
      }}
      onPointerMove={(e) => {
        const drag = panDragRef.current;
        if (!drag || drag.pointerId !== e.pointerId) return;
        const next = clampCamera(
          {
            panX: drag.origPanX + (e.clientX - drag.startX),
            panY: drag.origPanY + (e.clientY - drag.startY),
            zoom: cameraRef.current.zoom,
          },
          viewport,
          READONLY_INSETS,
          document.pages,
        );
        cameraRef.current = next;
        setCamera(next);
        const visibleIdx = activePageIndexForCamera(next, viewport, READONLY_INSETS, stack);
        if (visibleIdx >= 0 && visibleIdx !== pageIndex) {
          skipCameraResetRef.current = true;
          setPageIndex(visibleIdx);
        }
      }}
      onPointerUp={endPanDrag}
      onPointerCancel={endPanDrag}
    >
      <div {...stylex.props(styles.stage)}>
        <div
          {...stylex.props(
            styles.world(`translate3d(${camera.panX}px, ${camera.panY}px, 0) scale(${camera.zoom})`),
          )}
        >
          {stack.slice(visible.start, visible.end + 1).map((entry) => {
            const page = document.pages[entry.index];
            if (!page) return null;
            return (
              <PageView
                key={page.id}
                doc={document}
                page={page}
                stackX={entry.x}
                stackY={entry.y}
                zoom={camera.zoom}
                controller={controller}
                resolveImage={resolveImage}
                readOnly
              />
            );
          })}
        </div>

        {showPager && document.pages.length > 1 && (
          <div data-wb-hud="true" {...stylex.props(styles.pager)}>
            <button
              type="button"
              aria-label="Previous page"
              {...stylex.props(styles.btn)}
              disabled={pageIndex <= 0}
              onClick={() => setPageIndex((i) => Math.max(0, i - 1))}
            >
              ‹
            </button>
            <span>
              {pageIndex + 1} / {document.pages.length}
            </span>
            <button
              type="button"
              aria-label="Next page"
              {...stylex.props(styles.btn)}
              disabled={pageIndex >= document.pages.length - 1}
              onClick={() => setPageIndex((i) => Math.min(document.pages.length - 1, i + 1))}
            >
              ›
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
