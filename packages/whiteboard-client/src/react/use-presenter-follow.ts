import { useCallback, useEffect, useRef, type RefObject } from "react";
import type { BoardDocument, PageId } from "@orbmeet/whiteboard-core/document";
import type { PageStackEntry } from "@orbmeet/whiteboard-core/page-geometry";
import type { EphemeralEvent } from "@orbmeet/whiteboard-core/wire";
import {
  cameraForPage,
  followCameraTarget,
  isFocusInsideSafeZone,
  type CameraInsets,
  type CameraState,
} from "../camera/camera.ts";
import type { BoardController, BoardUiState } from "../engine/controller.ts";
import type { BoardStore } from "../engine/store.ts";
import type { WhiteboardSyncClient } from "../engine/sync-client.ts";

export interface UsePresenterFollowOptions {
  store: BoardStore;
  controller: BoardController;
  doc: BoardDocument;
  ui: BoardUiState;
  syncClientRef: RefObject<WhiteboardSyncClient | null>;
  presents: boolean;
  presentsRef: RefObject<boolean>;
  isPresenter: boolean;
  isPresenterRef: RefObject<boolean>;
  hydrated: boolean;
  userId: string;
  camera: CameraState;
  viewport: { width: number; height: number };
  viewportRef: RefObject<{ width: number; height: number }>;
  insets: CameraInsets;
  insetsRef: RefObject<CameraInsets>;
  stack: readonly PageStackEntry[];
  stackRef: RefObject<readonly PageStackEntry[]>;
  activePageIdx: number;
  isFitZoomRef: RefObject<boolean>;
  animateCameraTo: (computeTarget: (from: CameraState) => CameraState) => void;
}

/**
 * Coordinates presenter spotlight emission (`presenter.view`), presenter page
 * nav synchronization, follower camera tracking, and soft rubber-band re-attach.
 */
export function usePresenterFollow({
  store,
  controller,
  doc,
  ui,
  syncClientRef,
  presents,
  presentsRef,
  isPresenter,
  isPresenterRef,
  hydrated,
  userId,
  camera,
  viewport,
  viewportRef,
  insets,
  insetsRef,
  stack,
  stackRef,
  activePageIdx,
  isFitZoomRef,
  animateCameraTo,
}: UsePresenterFollowOptions) {
  const activePresenterSessionRef = useRef<{ sessionId: string; lastSeenAt: number } | null>(null);
  const lastPresenterSpotRef = useRef<{ pageId: PageId; focus: { x: number; y: number } } | null>(null);
  const hasPeekedAwayRef = useRef(false);
  const lastPresenterEmitAtRef = useRef(0);
  const lastPresenterActivityAtRef = useRef(0);
  const presenterEmitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingPresenterViewRef = useRef<{ pageId: PageId; focus: { x: number; y: number } } | null>(null);
  const presenterNavSyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (presenterEmitTimerRef.current !== null) clearTimeout(presenterEmitTimerRef.current);
    if (presenterNavSyncTimerRef.current !== null) clearTimeout(presenterNavSyncTimerRef.current);
  }, []);

  const clearPresenterSession = useCallback((sessionId: string) => {
    if (activePresenterSessionRef.current?.sessionId === sessionId) {
      activePresenterSessionRef.current = null;
    }
  }, []);

  const handleRemotePresenterView = useCallback(
    (msg: { sessionId: string; userId: string; event: EphemeralEvent }) => {
      const followPayload = msg.event.kind === "presenter.view"
        ? { pageId: msg.event.pageId, focus: msg.event.focus }
        : null;
      if (!followPayload || !presentsRef.current || isPresenterRef.current) return;

      const activePresenterId =
        controller.ui.roomState?.navigationControllerUserId
        ?? store.document.nav.presenterId
        ?? (
          (controller.ui.roomState?.connectedUsers ?? []).find((u) => u.canManage)?.userId ?? null
        );
      if (activePresenterId !== null && msg.userId !== activePresenterId) return;

      // Pin follow to one active presenter session so an idle second tab/device never pulls followers.
      const now = performance.now();
      const currentLock = activePresenterSessionRef.current;
      if (currentLock && currentLock.sessionId !== msg.sessionId && now - currentLock.lastSeenAt < 2500) {
        return;
      }
      activePresenterSessionRef.current = { sessionId: msg.sessionId, lastSeenAt: now };

      const pIdx = store.document.pages.findIndex((p) => p.id === followPayload.pageId);
      if (pIdx < 0) return;

      lastPresenterSpotRef.current = { pageId: followPayload.pageId, focus: followPayload.focus };

      if (!controller.ui.following || store.document.nav.roam) return;

      const pageChanged = followPayload.pageId !== controller.ui.activePageId;
      if (pageChanged) {
        controller.patchUi({ activePageId: followPayload.pageId });
      }
      animateCameraTo((curr) => {
        const pages = store.document.pages;
        const vp = viewportRef.current;
        const curInsets = insetsRef.current;
        const base = pageChanged && isFitZoomRef.current
          ? cameraForPage(pIdx, vp, curInsets, pages)
          : curr;
        return followCameraTarget(base, pIdx, followPayload.focus, vp, curInsets, pages);
      });
    },
    [controller, store, presentsRef, isPresenterRef, viewportRef, insetsRef, isFitZoomRef, animateCameraTo],
  );

  // Follow presenter page changes when `following && !roam` (including immediately on re-enabling follow).
  const lastNavKeyRef = useRef(`${doc.nav.pageId}:${doc.nav.roam}:${ui.following}`);
  useEffect(() => {
    const navKey = `${doc.nav.pageId}:${doc.nav.roam}:${ui.following}`;
    if (navKey === lastNavKeyRef.current) return;
    lastNavKeyRef.current = navKey;
    if (!presents || isPresenter || !ui.following || doc.nav.roam) return;
    const idx = doc.pages.findIndex((p) => p.id === doc.nav.pageId);
    if (idx >= 0) {
      controller.patchUi({ activePageId: doc.nav.pageId });
      const spot = lastPresenterSpotRef.current;
      animateCameraTo((curr) => {
        const framed = cameraForPage(idx, viewport, insets, doc.pages, isFitZoomRef.current ? undefined : curr.zoom);
        if (spot && spot.pageId === doc.nav.pageId) {
          return followCameraTarget(framed, idx, spot.focus, viewport, insets, doc.pages);
        }
        return framed;
      });
    }
  }, [presents, isPresenter, ui.following, doc.nav.roam, doc.nav.pageId, doc.pages, viewport, insets, controller, isFitZoomRef, animateCameraTo]);

  // Single unified presenter spotlight emitter (`presenter.view`, leading + trailing 100 ms throttle)
  // so pan/zoom and active drawing/pointing never fight each other and pen lifts emit nothing.
  const emitPresenterView = useCallback(
    (pageId: PageId, focus: { x: number; y: number }, options?: { immediate?: boolean; fromActivity?: boolean }) => {
      if (!presentsRef.current || !isPresenterRef.current || !store.hydrated) return;
      const now = performance.now();
      if (options?.fromActivity) {
        lastPresenterActivityAtRef.current = now;
      }
      const sendNow = (targetPageId: PageId, targetFocus: { x: number; y: number }) => {
        lastPresenterEmitAtRef.current = performance.now();
        pendingPresenterViewRef.current = null;
        syncClientRef.current?.sendEphemeral({
          kind: "presenter.view",
          pageId: targetPageId,
          focus: targetFocus,
        });
      };
      const elapsed = now - lastPresenterEmitAtRef.current;
      if (options?.immediate || elapsed >= 100) {
        if (presenterEmitTimerRef.current !== null) {
          clearTimeout(presenterEmitTimerRef.current);
          presenterEmitTimerRef.current = null;
        }
        sendNow(pageId, focus);
        return;
      }
      pendingPresenterViewRef.current = { pageId, focus };
      if (presenterEmitTimerRef.current === null) {
        presenterEmitTimerRef.current = setTimeout(() => {
          presenterEmitTimerRef.current = null;
          const pending = pendingPresenterViewRef.current;
          if (pending && presentsRef.current && isPresenterRef.current) {
            sendNow(pending.pageId, pending.focus);
          }
        }, 100 - elapsed);
      }
    },
    [store, presentsRef, isPresenterRef, syncClientRef],
  );

  const handlePresenterFocus = useCallback(
    (pageId: PageId, point: { x: number; y: number }) => {
      emitPresenterView(pageId, point, { fromActivity: true });
    },
    [emitPresenterView],
  );

  const cancelPresenterNavSync = useCallback(() => {
    if (presenterNavSyncTimerRef.current !== null) {
      clearTimeout(presenterNavSyncTimerRef.current);
      presenterNavSyncTimerRef.current = null;
    }
  }, []);

  // Keep `doc.nav.pageId` synchronized when the presenter scrolls onto another page so
  // late joiners, reconnects, and "Follow presenter" always land on the presenter's actual page.
  const schedulePresenterNavSync = useCallback(
    (pageId: PageId) => {
      if (!presentsRef.current || !isPresenterRef.current) return;
      cancelPresenterNavSync();
      presenterNavSyncTimerRef.current = setTimeout(() => {
        presenterNavSyncTimerRef.current = null;
        if (!presentsRef.current || !isPresenterRef.current) return;
        if (store.document.nav.pageId === pageId) return;
        if (!store.document.pages.some((p) => p.id === pageId)) return;
        controller.dispatchOp(
          { op: "nav.set", pageId, presenterId: userId },
          { recordHistory: false },
        );
      }, 350);
    },
    [cancelPresenterNavSync, store, controller, userId, presentsRef, isPresenterRef],
  );

  // Soft rubber-band check on follower manual pan/scroll:
  // never fights the viewer, and silently re-attaches once they scroll away and later back
  // onto the presenter's active spotlight (only while at fit-zoom, never overriding explicit zoom-in).
  const checkFollowerSoftReattach = useCallback(
    (nextCam: CameraState, vp: { width: number; height: number }, curInsets: CameraInsets) => {
      if (!presentsRef.current || isPresenterRef.current || store.document.nav.roam || !isFitZoomRef.current) {
        return;
      }
      const spot = lastPresenterSpotRef.current;
      if (!spot) return;
      const spotIdx = store.document.pages.findIndex((p) => p.id === spot.pageId);
      if (spotIdx < 0) return;
      const inside = isFocusInsideSafeZone(nextCam, spotIdx, spot.focus, vp, curInsets, stackRef.current);
      if (!inside) {
        hasPeekedAwayRef.current = true;
      } else if (hasPeekedAwayRef.current && !controller.ui.following) {
        hasPeekedAwayRef.current = false;
        controller.patchUi({ following: true });
      }
    },
    [store, controller, presentsRef, isPresenterRef, isFitZoomRef, stackRef],
  );

  // Emit presenter viewport center when presenter pans/zooms/switches pages.
  useEffect(() => {
    if (!presents || !isPresenter || !hydrated) return;
    // Skip redundant viewport emissions while an active drawing/pointing gesture is driving focus.
    if (performance.now() - lastPresenterActivityAtRef.current < 180) return;
    const entry = stack[activePageIdx];
    if (!entry) return;
    const centerScreenX = insets.left + (viewport.width - insets.left - insets.right) / 2;
    const centerScreenY = insets.top + (viewport.height - insets.top - insets.bottom) / 2;
    const vx = (centerScreenX - camera.panX) / camera.zoom - entry.x;
    const vy = (centerScreenY - camera.panY) / camera.zoom - entry.y;
    emitPresenterView(entry.id, { x: vx, y: vy });
  }, [presents, isPresenter, hydrated, camera, activePageIdx, stack, insets, viewport, emitPresenterView]);

  const rejoinFollow = useCallback(() => {
    isFitZoomRef.current = true;
    hasPeekedAwayRef.current = false;
    controller.patchUi({ following: true });
    const pages = store.document.pages;
    const spot = lastPresenterSpotRef.current;
    const targetPageId = spot && pages.some((p) => p.id === spot.pageId)
      ? spot.pageId
      : store.document.nav.pageId;
    const idx = pages.findIndex((p) => p.id === targetPageId);
    if (idx >= 0) {
      controller.patchUi({ activePageId: targetPageId });
      animateCameraTo(() => {
        const framed = cameraForPage(idx, viewport, insets, pages);
        if (spot && spot.pageId === targetPageId) {
          return followCameraTarget(framed, idx, spot.focus, viewport, insets, pages);
        }
        return framed;
      });
    }
  }, [controller, store, isFitZoomRef, viewport, insets, animateCameraTo]);

  return {
    hasPeekedAwayRef,
    clearPresenterSession,
    handleRemotePresenterView,
    emitPresenterView,
    handlePresenterFocus,
    cancelPresenterNavSync,
    schedulePresenterNavSync,
    checkFollowerSoftReattach,
    rejoinFollow,
  };
}
