import "./whiteboard-canvas.css";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { BoardDocument } from "@orbmeet/whiteboard-core/document";
import { computePageStack } from "@orbmeet/whiteboard-core/page-geometry";
import { buildWhiteboardAssetViewerUrl } from "@orbmeet/whiteboard-core/whiteboard-asset-key";
import * as stylex from "@stylexjs/stylex";
import {
  cameraForPage,
  clampCamera,
  visiblePageRange,
  zoomCameraAtPoint,
  type CameraState,
  type ViewportBox,
} from "../camera/camera.ts";
import { BoardController } from "../engine/controller.ts";
import { BoardStore } from "../engine/store.ts";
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
  const rootRef = useRef<HTMLDivElement | null>(null);
  const imageCacheRef = useRef<Map<string, HTMLImageElement>>(new Map());
  const [viewport, setViewport] = useState<ViewportBox>({ width: 960, height: 640 });
  const viewportRef = useRef(viewport);
  useEffect(() => {
    viewportRef.current = viewport;
  }, [viewport]);
  const [pageIndex, setPageIndex] = useState(initialPageIndex);
  const [camera, setCamera] = useState<CameraState>({ panX: 16, panY: 16, zoom: 0.75 });
  const panDragRef = useRef<{ startX: number; startY: number; origPanX: number; origPanY: number } | null>(null);
  const [tick, setTick] = useState(0);

  const controller = useMemo(
    () => new BoardController(new BoardStore({ initialDocument: document })),
    [document],
  );
  const stack = useMemo(() => computePageStack(document.pages), [document.pages]);

  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const update = () => {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) setViewport({ width: r.width, height: r.height });
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    setCamera(cameraForPage(pageIndex, viewport, READONLY_INSETS, document.pages));
  }, [pageIndex, viewport, document.pages]);

  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const vp = viewportRef.current;
      if (e.ctrlKey || e.metaKey) {
        setCamera((curr) =>
          zoomCameraAtPoint(
            curr,
            curr.zoom * Math.exp(-e.deltaY * 0.004),
            vp.width / 2,
            vp.height / 2,
            vp,
            READONLY_INSETS,
            document.pages,
          ),
        );
      } else {
        setCamera((curr) =>
          clampCamera(
            { panX: curr.panX - e.deltaX, panY: curr.panY - e.deltaY, zoom: curr.zoom },
            vp,
            READONLY_INSETS,
            document.pages,
          ),
        );
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [document.pages]);

  const resolveImage = useCallback(
    (src: string): HTMLImageElement | null => {
      void tick;
      const url = resolveAssetUrl ? resolveAssetUrl(src) : buildWhiteboardAssetViewerUrl(src, whiteboardId);
      if (!url) return null;
      const existing = imageCacheRef.current.get(url);
      if (existing) return existing;
      const img = new Image();
      img.onload = () => setTick((t) => t + 1);
      img.src = url;
      imageCacheRef.current.set(url, img);
      return img;
    },
    [resolveAssetUrl, whiteboardId, tick],
  );

  const visible = useMemo(() => visiblePageRange(camera, viewport, stack, 1), [camera, viewport, stack]);

  return (
    <div
      ref={rootRef}
      className="om-wb-root"
      onPointerDown={(e) => {
        if (e.target instanceof Element && e.target.closest("[data-wb-hud]")) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        panDragRef.current = {
          startX: e.clientX,
          startY: e.clientY,
          origPanX: camera.panX,
          origPanY: camera.panY,
        };
      }}
      onPointerMove={(e) => {
        const drag = panDragRef.current;
        if (!drag) return;
        setCamera((curr) =>
          clampCamera(
            {
              panX: drag.origPanX + (e.clientX - drag.startX),
              panY: drag.origPanY + (e.clientY - drag.startY),
              zoom: curr.zoom,
            },
            viewport,
            READONLY_INSETS,
            document.pages,
          ),
        );
      }}
      onPointerUp={(e) => {
        panDragRef.current = null;
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
      }}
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
