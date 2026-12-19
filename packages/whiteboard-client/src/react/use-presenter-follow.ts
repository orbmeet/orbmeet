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
  isPresenter: boolean;
  hydrated: boolean;
  userId: string;
  camera: CameraState;
  viewport: { width: number; height: number };
  insets: CameraInsets;
  stack: readonly PageStackEntry[];
  activePageIdx: number;
  isFitZoomRef: RefObject<boolean>;
  isGestureActiveRef: RefObject<boolean>;
  animateCameraTo: (computeTarget: (from: CameraState) => CameraState) => void;
}

/**
 * Coordinates presenter spotlight emission (`presenter.view`), presenter page
 * nav synchronization, follower camera tracking (deferred during active pointer
 * gestures), and soft rubber-band re-attach.
 */
export function usePresenterFollow({
  store,
  controller,
  doc,
  ui,
  syncClientRef,
  presents,
  isPresenter,
  hydrated,
  userId,
  camera,
  viewport,
  insets,
  stack,
  activePageIdx,
  isFitZoomRef,
  isGestureActiveRef,
  animateCameraTo,
}: UsePresenterFollowOptions) {
  const latestRef = useRef({ presents, isPresenter, viewport, insets, stack });
  useEffect(() => {
    latestRef.current = { presents, isPresenter, viewport, insets, stack };
  }, [presents, isPresenter, viewport, insets, stack]);

  const activePresenterSessionRef = useRef<{ sessionId: string; lastSeenAt: number } | null>(null);
  const lastPresenterSpotRef = useRef<{ pageId: PageId; focus: { x: number; y: number } } | null>(null);
  const deferredFollowRef = useRef<{ pageId?: PageId; frameAlways?: boolean; forceFitZoom?: boolean } | null>(null);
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

  const applyFollowToSpotOrNav = useCallback(
    (options: { forceFitZoom?: boolean; pageId?: PageId; frameAlways?: boolean } = {}) => {
      const { presents: curPresents, isPresenter: curIsPresenter, viewport: vp, insets: curInsets } = latestRef.current;
      const curDoc = store.document;
      if (!curPresents || curIsPresenter || !controller.ui.following || curDoc.nav.roam) return;
      const spot = lastPresenterSpotRef.current;
      const pages = curDoc.pages;
      const targetPageId = options.pageId
        ?? (spot && pages.some((p) => p.id === spot.pageId) ? spot.pageId : curDoc.nav.pageId);
      const idx = pages.findIndex((p) => p.id === targetPageId);
      if (idx < 0) return;

      const pageChanged = targetPageId !== controller.ui.activePageId;
      if (pageChanged) controller.patchUi({ activePageId: targetPageId });
      animateCameraTo((curr) => {
        const useFit = options.forceFitZoom || isFitZoomRef.current;
        const base = options.forceFitZoom || options.frameAlways || pageChanged
          ? cameraForPage(idx, vp, curInsets, pages, useFit ? undefined : curr.zoom)
          : curr;
        return spot && spot.pageId === targetPageId
          ? followCameraTarget(base, idx, spot.focus, vp, curInsets, pages)
          : base;
      });
    },
    [store, controller, isFitZoomRef, animateCameraTo],
  );

  const flushDeferredFollow = useCallback(() => {
    if (!deferredFollowRef.current || isGestureActiveRef.current) return;
    const pending = deferredFollowRef.current;
    deferredFollowRef.current = null;
    applyFollowToSpotOrNav(pending);
  }, [applyFollowToSpotOrNav, isGestureActiveRef]);

  const handleRemotePresenterView = useCallback(
    (msg: { sessionId: string; userId: string; event: EphemeralEvent }) => {
      if (msg.event.kind !== "presenter.view") return;
      const { presents: curPresents, isPresenter: curIsPresenter } = latestRef.current;
      if (!curPresents || curIsPresenter) return;

      const activePresenterId =
        store.document.nav.presenterId
        ?? (controller.ui.roomState?.connectedUsers ?? []).find((u) => u.canManage)?.userId
        ?? null;
      if (activePresenterId !== null && msg.userId !== activePresenterId) return;

      // Pin follow to one active presenter session so an idle second tab/device never pulls followers.
      const now = performance.now();
      const currentLock = activePresenterSessionRef.current;
      if (currentLock && currentLock.sessionId !== msg.sessionId && now - currentLock.lastSeenAt < 2500) return;
      activePresenterSessionRef.current = { sessionId: msg.sessionId, lastSeenAt: now };

      if (!store.document.pages.some((p) => p.id === msg.event.pageId)) return;
      lastPresenterSpotRef.current = { pageId: msg.event.pageId, focus: msg.event.focus };

      if (!controller.ui.following || store.document.nav.roam) return;
      if (isGestureActiveRef.current) {
        deferredFollowRef.current = deferredFollowRef.current ?? {};
        return;
      }
      applyFollowToSpotOrNav();
    },
    [controller, store, isGestureActiveRef, applyFollowToSpotOrNav],
  );

  // Follow presenter page changes when `following && !roam` (including immediately on re-enabling follow).
  const lastNavPageIdRef = useRef(doc.nav.pageId);
  const lastNavKeyRef = useRef(`${doc.nav.pageId}:${doc.nav.roam}:${ui.following}`);
  useEffect(() => {
    if (doc.nav.pageId !== lastNavPageIdRef.current) {
      lastNavPageIdRef.current = doc.nav.pageId;
      if (lastPresenterSpotRef.current && lastPresenterSpotRef.current.pageId !== doc.nav.pageId) {
        lastPresenterSpotRef.current = null;
      }
    }
    const navKey = `${doc.nav.pageId}:${doc.nav.roam}:${ui.following}`;
    if (navKey === lastNavKeyRef.current) return;
    lastNavKeyRef.current = navKey;
    if (!presents || isPresenter || !ui.following || doc.nav.roam) return;
    const followOpts = { pageId: doc.nav.pageId, frameAlways: true };
    if (isGestureActiveRef.current) {
      deferredFollowRef.current = {
        ...deferredFollowRef.current,
        ...followOpts,
      };
      return;
    }
    applyFollowToSpotOrNav(followOpts);
  }, [presents, isPresenter, ui.following, doc.nav.roam, doc.nav.pageId, isGestureActiveRef, applyFollowToSpotOrNav]);

  // Single unified presenter spotlight emitter (`presenter.view`, leading + trailing 100 ms throttle)
  // so pan/zoom and active drawing/pointing never fight each other and pen lifts emit nothing.
  const emitPresenterView = useCallback(
    (pageId: PageId, focus: { x: number; y: number }, options?: { immediate?: boolean; fromActivity?: boolean }) => {
      if (!latestRef.current.presents || !latestRef.current.isPresenter || !store.hydrated) return;
      const now = performance.now();
      if (options?.fromActivity) lastPresenterActivityAtRef.current = now;
      const sendNow = (targetPageId: PageId, targetFocus: { x: number; y: number }) => {
        lastPresenterEmitAtRef.current = performance.now();
        pendingPresenterViewRef.current = null;
        syncClientRef.current?.sendEphemeral({ kind: "presenter.view", pageId: targetPageId, focus: targetFocus });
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
          if (pending && latestRef.current.presents && latestRef.current.isPresenter) {
            sendNow(pending.pageId, pending.focus);
          }
        }, 100 - elapsed);
      }
    },
    [store, syncClientRef],
  );

  const handlePresenterFocus = useCallback(
    (pageId: PageId, point: { x: number; y: number }) => emitPresenterView(pageId, point, { fromActivity: true }),
    [emitPresenterView],
  );

  const cancelPresenterNavSync = useCallback(() => {
    if (presenterNavSyncTimerRef.current !== null) {
      clearTimeout(presenterNavSyncTimerRef.current);
      presenterNavSyncTimerRef.current = null;
    }
  }, []);

  const schedulePresenterNavSync = useCallback(
    (pageId: PageId) => {
      if (!latestRef.current.presents || !latestRef.current.isPresenter) return;
      cancelPresenterNavSync();
      presenterNavSyncTimerRef.current = setTimeout(() => {
        presenterNavSyncTimerRef.current = null;
        if (!latestRef.current.presents || !latestRef.current.isPresenter) return;
        if (store.document.nav.pageId === pageId || !store.document.pages.some((p) => p.id === pageId)) return;
        controller.dispatchOp({ op: "nav.set", pageId, presenterId: userId }, { recordHistory: false });
      }, 350);
    },
    [cancelPresenterNavSync, store, controller, userId],
  );

  const checkFollowerSoftReattach = useCallback(
    (nextCam: CameraState, vp: { width: number; height: number }, curInsets: CameraInsets) => {
      const { presents: curPresents, isPresenter: curIsPresenter, stack: curStack } = latestRef.current;
      if (!curPresents || curIsPresenter || store.document.nav.roam || !isFitZoomRef.current) return;
      const spot = lastPresenterSpotRef.current;
      if (!spot) return;
      const spotIdx = store.document.pages.findIndex((p) => p.id === spot.pageId);
      if (spotIdx < 0) return;
      const inside = isFocusInsideSafeZone(nextCam, spotIdx, spot.focus, vp, curInsets, curStack);
      if (!inside) {
        hasPeekedAwayRef.current = true;
      } else if (hasPeekedAwayRef.current && !controller.ui.following) {
        hasPeekedAwayRef.current = false;
        controller.patchUi({ following: true });
      }
    },
    [store, controller, isFitZoomRef],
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
    deferredFollowRef.current = null;
    // Sync `lastNavKeyRef` before setting `following: true` so the nav effect
    // doesn't fire a second competing camera animation on the next render.
    const curNav = store.document.nav;
    lastNavPageIdRef.current = curNav.pageId;
    if (lastPresenterSpotRef.current && lastPresenterSpotRef.current.pageId !== curNav.pageId) {
      lastPresenterSpotRef.current = null;
    }
    lastNavKeyRef.current = `${curNav.pageId}:${curNav.roam}:true`;
    controller.patchUi({ following: true });
    applyFollowToSpotOrNav({ pageId: curNav.pageId, forceFitZoom: true });
  }, [controller, store, isFitZoomRef, applyFollowToSpotOrNav]);

  return {
    hasPeekedAwayRef,
    clearPresenterSession,
    handleRemotePresenterView,
    emitPresenterView,
    handlePresenterFocus,
    cancelPresenterNavSync,
    schedulePresenterNavSync,
    checkFollowerSoftReattach,
    flushDeferredFollow,
    rejoinFollow,
  };
}
