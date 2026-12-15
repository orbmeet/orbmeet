import * as React from "react";
import { useCommittedRef } from "@orbmeet/ui/react";
import { ParticipantEvent, Track, TrackEvent, type LocalVideoTrack } from "livekit-client";
import type { TrackReference } from "@/modules/meetings/client/livekit-react";
import {
  shouldMirrorCameraTrack,
  subscribeCameraTrackChange,
} from "@/modules/meetings/client/media/camera-channel";
import { isWebKit } from "@/modules/meetings/client/media/constraints";

/**
 * Whether a rendered `TrackReference` should mirror horizontally.
 * Only local camera feeds mirror, and rear-facing (`environment`) cameras
 * never mirror so text/whiteboards stay legible.
 */
export function shouldMirrorTrackRef(trackRef: TrackReference | undefined): boolean {
  if (!trackRef || !trackRef.participant.isLocal) return false;
  if (trackRef.source !== Track.Source.Camera) return false;
  const localTrack = trackRef.publication?.track as LocalVideoTrack | undefined;
  return shouldMirrorCameraTrack(localTrack);
}

/**
 * WebKit keeps painting a <video> at its stale intrinsic size after the
 * srcObject's dimensions change (e.g. the camera track flips portrait <->
 * landscape on device rotation), leaving the frame letterboxed inside the
 * element until something forces a fresh layer. This ref detects the
 * orientation flip via the element's `resize` event and re-attaches the
 * stream to force that repaint. No-op outside Safari/iOS.
 */
export function useRotationRepaintRef(resetKey?: unknown): React.RefCallback<HTMLVideoElement> {
  const attachedRef = React.useRef<{
    el: HTMLVideoElement;
    lastPortrait: boolean | null;
    raf: number;
    pendingStream: MediaProvider | null;
    onResize: () => void;
  } | null>(null);

  const detach = React.useCallback(() => {
    const state = attachedRef.current;
    if (!state) return;
    attachedRef.current = null;
    cancelAnimationFrame(state.raf);
    if (state.pendingStream !== null && state.el.srcObject === null) {
      state.el.srcObject = state.pendingStream;
      state.el.play().catch(() => {});
    }
    state.pendingStream = null;
    state.el.removeEventListener("resize", state.onResize);
  }, []);

  // Reset tracked orientation whenever the bound track changes (e.g. switching
  // active speakers in SpeakerStage) so a portrait <-> landscape speaker swap
  // does not trigger a 1-frame `srcObject = null` black flash.
  React.useEffect(() => {
    if (attachedRef.current) {
      attachedRef.current.lastPortrait = null;
    }
  }, [resetKey]);

  React.useEffect(() => detach, [detach]);

  return React.useCallback(
    (el: HTMLVideoElement | null) => {
      if (!el) {
        detach();
        return;
      }
      if (!isWebKit()) return;
      if (attachedRef.current?.el === el) return;
      detach();

      const state: NonNullable<typeof attachedRef.current> = {
        el,
        lastPortrait: null,
        raf: 0,
        pendingStream: null,
        onResize: () => {
          if (!el.videoWidth || !el.videoHeight) return;
          const portrait = el.videoHeight > el.videoWidth;
          const flipped = state.lastPortrait !== null && portrait !== state.lastPortrait;
          state.lastPortrait = portrait;
          if (!flipped || !el.srcObject) return;

          const stream = el.srcObject;
          state.pendingStream = stream;
          el.srcObject = null;
          state.raf = requestAnimationFrame(() => {
            const pending = state.pendingStream;
            state.pendingStream = null;
            // LiveKit may have re-attached in between; don't clobber it.
            if (pending !== null && el.srcObject === null) {
              el.srcObject = pending;
              el.play().catch(() => {});
            }
          });
        },
      };

      attachedRef.current = state;
      el.addEventListener("resize", state.onResize);
    },
    [detach],
  );
}

export interface MeetingVideoTrackProps extends React.VideoHTMLAttributes<HTMLVideoElement> {
  trackRef: TrackReference;
}

/**
 * A participant's video. Attaches the LiveKit track directly to `<video>`
 * (avoiding `@livekit/components-react`'s `useImperativeHandle` ref churn).
 * Picture-in-picture is off: Safari otherwise lays a large "Pop out this
 * video" button across the middle of a tile on hover.
 */
export function MeetingVideoTrack({ trackRef, ...videoProps }: MeetingVideoTrackProps) {
  const { participant, publication } = trackRef;
  const [, setVersion] = React.useState(0);
  const track = publication?.track;
  const repaintRef = useRotationRepaintRef(track);
  const videoElRef = React.useRef<HTMLVideoElement | null>(null);
  const renderedTrackRef = useCommittedRef(track);

  React.useEffect(() => {
    const refresh = () => setVersion((v) => v + 1);
    participant.on(ParticipantEvent.TrackSubscribed, refresh);
    participant.on(ParticipantEvent.TrackUnsubscribed, refresh);
    participant.on(ParticipantEvent.LocalTrackPublished, refresh);
    participant.on(ParticipantEvent.LocalTrackUnpublished, refresh);
    // Reconcile if the track finished subscribing between render and effect mount.
    if (publication?.track !== renderedTrackRef.current) {
      refresh();
    }
    return () => {
      participant.off(ParticipantEvent.TrackSubscribed, refresh);
      participant.off(ParticipantEvent.TrackUnsubscribed, refresh);
      participant.off(ParticipantEvent.LocalTrackPublished, refresh);
      participant.off(ParticipantEvent.LocalTrackUnpublished, refresh);
    };
  }, [participant, publication, renderedTrackRef]);

  const trackRefLatest = useCommittedRef(trackRef);

  React.useEffect(() => {
    const el = videoElRef.current;
    if (!el || !track) return;
    track.attach(el);
    const syncMirror = () => {
      const current = trackRefLatest.current;
      if (!current.participant.isLocal || current.source !== Track.Source.Camera) return;
      el.style.transform = shouldMirrorTrackRef(current) ? "scaleX(-1)" : "none";
    };
    syncMirror();
    const unsubscribeCameraTrack =
      trackRefLatest.current.participant.isLocal && trackRefLatest.current.source === Track.Source.Camera
        ? subscribeCameraTrackChange(track as LocalVideoTrack, syncMirror)
        : undefined;
    if (typeof track.on === "function") {
      track.on(TrackEvent.Restarted, syncMirror);
    }
    return () => {
      unsubscribeCameraTrack?.();
      if (typeof track.off === "function") {
        track.off(TrackEvent.Restarted, syncMirror);
      }
      el.style.transform = "";
      track.detach(el);
    };
  }, [track, trackRefLatest]);

  const setRef = React.useCallback(
    (el: HTMLVideoElement | null) => {
      videoElRef.current = el;
      repaintRef(el);
    },
    [repaintRef],
  );

  // oxlint-disable-next-line jsx-a11y/media-has-caption -- live meeting video stream; captions render separately
  return <video ref={setRef} autoPlay playsInline muted disablePictureInPicture {...videoProps} />;
}
