import { Spinner } from "@orbmeet/ui/react";
import { focus, motion, pressable } from "@orbmeet/ui/styles/atoms";
import { surfaces } from "@orbmeet/ui/styles/surfaces";
import { ink, neutral, surface } from "@orbmeet/ui/tokens/colors.stylex";
import { radii } from "@orbmeet/ui/tokens/radii.stylex";
import { space } from "@orbmeet/ui/tokens/space.stylex";
import { text, weight } from "@orbmeet/ui/tokens/typography.stylex";
import * as stylex from "@stylexjs/stylex";
import { useQuery } from "@tanstack/react-query";
import { Download } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { downloadRecording } from "@/modules/meetings/client/components/recording-download";
import { recordingPlaybackQueryOptions } from "@/modules/meetings/client/meetings.queries";
import { glass } from "@orbmeet/ui/tokens/wash.stylex";
import { env } from "@orbmeet/ui/tokens/media.stylex";

const styles = stylex.create({
  /** Same corner as every other card on the page. */
  card: { borderRadius: radii.card },
  playerBed: { backgroundColor: neutral.n950 },
  failure: {
    display: "flex",
    height: 192,
    flexDirection: "column",
    alignItems: "center",
    justifyContent: "center",
    gap: space.s3,
  },
  failureCopy: { margin: 0, fontSize: text.sm, color: ink.muted },
  /** The one action left when playback is impossible, so it is the loudest thing in the box. */
  failureDownload: {
    display: "inline-flex",
    alignItems: "center",
    gap: space.s1_5,
    borderRadius: radii.pill,
    backgroundColor: { default: `${glass.veil}`, [env.hoverable]: { default: `${glass.veil}`, ":hover": `color-mix(in oklab, ${surface.raised} 20%, transparent)` } },
    paddingInline: space.s3,
    paddingBlock: space.s1_5,
    fontSize: text.xs,
    fontWeight: weight.medium,
    color: ink.onDark,
  },
  loading: { display: "flex", height: 192, alignItems: "center", justifyContent: "center" },
  /** The player itself must keep the camera's own shape or the poster letterboxes. */
  player: { display: "block", aspectRatio: "16 / 9", width: "100%", backgroundColor: neutral.n950 },
});

interface RecordingPlayerProps {
  /** meeting_artifacts.id for the recording row. */
  artifactId: string;
}

/** A point to play from: seconds into the recording, and a key that changes with every ask. */
export interface RecordingSeek {
  seconds: number;
  key: number;
}

/**
 * The recording itself: a card holding the player. Its heading and download
 * action belong to the page section around it, not to the player.
 */
export function RecordingPlayer({ artifactId, seek }: RecordingPlayerProps & { seek?: RecordingSeek | null }) {
  const playbackQuery = useQuery(recordingPlaybackQueryOptions(artifactId));
  const url = playbackQuery.data?.url;
  const handleDownload = () => downloadRecording(artifactId);
  const videoRef = useRef<HTMLVideoElement>(null);

  // Playback position preserved across signed-URL refreshes (both background
  // TanStack Query refetches and error-triggered recoveries after URL expiry).
  const savedPositionRef = useRef<{ time: number; shouldPlay: boolean } | null>(null);
  const lastKnownRef = useRef<{ time: number; playing: boolean }>({ time: 0, playing: false });
  const consecutiveErrorRefreshesRef = useRef(0);
  const previousUrlRef = useRef<string | undefined>(undefined);
  const [mediaState, setMediaState] = useState<{
    artifactId: string;
    status: "ready" | "recovering" | "failed";
  }>({ artifactId, status: "ready" });

  const mediaStatus = mediaState.artifactId === artifactId ? mediaState.status : "ready";

  useEffect(() => {
    savedPositionRef.current = null;
    lastKnownRef.current = { time: 0, playing: false };
    consecutiveErrorRefreshesRef.current = 0;
    previousUrlRef.current = undefined;
    lastAppliedSeekKeyRef.current = null;
  }, [artifactId]);

  // Carry the viewer's position over if a background refetch replaces the URL.
  useEffect(() => {
    const previousUrl = previousUrlRef.current;
    previousUrlRef.current = url;
    if (previousUrl && url && previousUrl !== url && !savedPositionRef.current && lastKnownRef.current.time > 0) {
      savedPositionRef.current = {
        time: lastKnownRef.current.time,
        shouldPlay: lastKnownRef.current.playing,
      };
    }
  }, [url]);

  // A failed background URL refresh must not replace an already-loaded video:
  // only show failure when media playback itself failed or no playable URL exists.
  const showFailure = mediaStatus === "failed" || (playbackQuery.isError && !url);
  const showVideo = !showFailure && mediaStatus === "ready" && Boolean(url);

  const lastAppliedSeekKeyRef = useRef<number | null>(null);

  // Restore position after a URL refresh, or jump to an explicit `seek` target.
  useEffect(() => {
    const video = videoRef.current;
    if (!showVideo || !video || !url) return;
    const isFreshSeek = seek != null && seek.key !== lastAppliedSeekKeyRef.current;
    const target = isFreshSeek
      ? { time: seek.seconds, shouldPlay: true, consumeSaved: true, seekKey: seek.key }
      : savedPositionRef.current
        ? { ...savedPositionRef.current, consumeSaved: true, seekKey: null }
        : null;
    if (!target) return;

    const applyTarget = () => {
      if (target.seekKey !== null) lastAppliedSeekKeyRef.current = target.seekKey;
      if (target.consumeSaved) savedPositionRef.current = null;
      video.currentTime = target.time;
      if (target.shouldPlay) void video.play().catch(() => {});
    };
    if (video.readyState >= HTMLMediaElement.HAVE_METADATA) {
      applyTarget();
      return;
    }
    video.addEventListener("loadedmetadata", applyTarget, { once: true });
    return () => video.removeEventListener("loadedmetadata", applyTarget);
  }, [seek, showVideo, url]);

  const handleTimeUpdate = () => {
    const video = videoRef.current;
    if (!video) return;
    lastKnownRef.current = {
      time: video.currentTime,
      playing: !video.paused && !video.ended,
    };
  };

  const handleLoadedData = () => {
    consecutiveErrorRefreshesRef.current = 0;
  };

  const handleMediaError = () => {
    const video = videoRef.current;
    const resumeTime = video && video.currentTime > 0 ? video.currentTime : lastKnownRef.current.time;
    const shouldPlay = video ? (!video.paused && !video.ended) || lastKnownRef.current.playing : lastKnownRef.current.playing;

    if (consecutiveErrorRefreshesRef.current >= 1) {
      setMediaState({ artifactId, status: "failed" });
      return;
    }

    consecutiveErrorRefreshesRef.current += 1;
    if (resumeTime > 0) {
      savedPositionRef.current = { time: resumeTime, shouldPlay };
    }
    setMediaState({ artifactId, status: "recovering" });
    const erroredUrl = url;
    void playbackQuery.refetch().then(
      (result) => {
        if (result.isError || !result.data?.url || result.data.url === erroredUrl) {
          setMediaState({ artifactId, status: "failed" });
          return;
        }
        setMediaState({ artifactId, status: "ready" });
      },
      () => {
        setMediaState({ artifactId, status: "failed" });
      },
    );
  };

  return (
    // `surfaces.card`, overflow included.
    <div {...stylex.props(surfaces.card, styles.card)}>
      <div {...stylex.props(styles.playerBed)}>
        {showFailure ? (
          <div {...stylex.props(styles.failure)}>
            <p {...stylex.props(styles.failureCopy)}>This recording couldn&apos;t be played here.</p>
            <button
              onClick={handleDownload}
              {...stylex.props(pressable.base, motion.tint, focus.ring, styles.failureDownload)}
            >
              <Download size={13} />
              Download it instead
            </button>
          </div>
        ) : showVideo ? (
          // oxlint-disable-next-line jsx-a11y/media-has-caption -- transcript is rendered alongside the player on the summary page
          <video
            ref={videoRef}
            key={url}
            src={url}
            controls
            playsInline
            preload="metadata"
            aria-label="Meeting recording"
            onTimeUpdate={handleTimeUpdate}
            onPlay={handleTimeUpdate}
            onPause={handleTimeUpdate}
            onLoadedData={handleLoadedData}
            onError={handleMediaError}
            {...stylex.props(styles.player)}
          />
        ) : (
          <div {...stylex.props(styles.loading)}>
            <Spinner size="md" brand />
          </div>
        )}
      </div>
    </div>
  );
}
