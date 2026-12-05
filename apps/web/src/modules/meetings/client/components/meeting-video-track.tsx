import * as React from "react";
import { ParticipantEvent } from "livekit-client";
import type { TrackReference } from "@/modules/meetings/client/livekit-react";
import { isWebKit } from "@/modules/meetings/client/media-quality";

/**
 * WebKit keeps painting a <video> at its stale intrinsic size after the
 * srcObject's dimensions change (e.g. the camera track flips portrait ↔
 * landscape on device rotation), leaving the frame letterboxed inside the
 * element until something forces a fresh layer. This ref detects the
 * orientation flip via the element's `resize` event and re-attaches the
 * stream to force that repaint. No-op outside Safari/iOS.
 *
 * `@livekit/components-react`'s `<VideoTrack>` uses `useImperativeHandle` with
 * no dependency array, so in React 19 any ref passed to it is re-invoked on
 * every render (`ref(null)` then `ref(sameEl)`). State is held per element and
 * torn down only when the DOM node changes or the component unmounts, so a
 * render never drops orientation state or strands `srcObject = null`.
 */
export function useRotationRepaintRef(): React.RefCallback<HTMLVideoElement> {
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

  React.useEffect(() => detach, [detach]);

  return React.useCallback(
    (el: HTMLVideoElement | null) => {
      if (!el || !isWebKit()) return;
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
  const repaintRef = useRotationRepaintRef();
  const videoElRef = React.useRef<HTMLVideoElement | null>(null);
  const { participant, publication } = trackRef;
  const [, setVersion] = React.useState(0);

  React.useEffect(() => {
    const refresh = () => setVersion((v) => v + 1);
    participant.on(ParticipantEvent.TrackSubscribed, refresh);
    participant.on(ParticipantEvent.TrackUnsubscribed, refresh);
    participant.on(ParticipantEvent.LocalTrackPublished, refresh);
    participant.on(ParticipantEvent.LocalTrackUnpublished, refresh);
    return () => {
      participant.off(ParticipantEvent.TrackSubscribed, refresh);
      participant.off(ParticipantEvent.TrackUnsubscribed, refresh);
      participant.off(ParticipantEvent.LocalTrackPublished, refresh);
      participant.off(ParticipantEvent.LocalTrackUnpublished, refresh);
    };
  }, [participant]);

  const track = publication?.track;
  React.useEffect(() => {
    const el = videoElRef.current;
    if (!el || !track) return;
    track.attach(el);
    return () => {
      track.detach(el);
    };
  }, [track]);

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
