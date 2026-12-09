import * as React from "react";
import * as stylex from "@stylexjs/stylex";
import { ink, live, neutral } from "@orbmeet/ui/tokens/colors.stylex";
import { radii } from "@orbmeet/ui/tokens/radii.stylex";
import { space } from "@orbmeet/ui/tokens/space.stylex";
import { text } from "@orbmeet/ui/tokens/typography.stylex";
import { onNextUserGesture } from "@/modules/meetings/client/media/user-gesture";

const styles = stylex.create({
  row: {
    marginTop: space.s2,
    display: "flex",
    alignItems: "center",
    gap: space.s2,
  },
  track: {
    position: "relative",
    flexGrow: 1,
    height: 6,
    overflow: "hidden",
    borderRadius: radii.pill,
    backgroundColor: neutral.n200,
  },
  fill: {
    width: "100%",
    height: "100%",
    borderRadius: radii.pill,
    transform: "scaleX(0)",
    transformOrigin: "left",
    transitionProperty: "transform, background-color",
    transitionDuration: "80ms",
    transitionTimingFunction: "linear",
  },
  fillLive: {
    backgroundColor: live.l500,
  },
  fillIdle: {
    backgroundColor: neutral.n300,
  },
  caption: {
    width: 56,
    textAlign: "end",
    flexShrink: 0,
    fontSize: text.xs2,
    color: ink.muted,
    fontVariantNumeric: "tabular-nums",
  },
});

/** Maps a raw PCM RMS value into a 0..1 bar fill, suppressing room-tone floor. */
export function normalizeMicrophoneLevel(rms: number): number {
  if (!Number.isFinite(rms)) return 0;
  return Math.min(1, Math.max(0, (rms - 0.008) * 10));
}

/** Live microphone input meter driven directly on a DOM ref without React re-renders. */
export function MicrophoneLevelMeter({
  track,
  enabled,
}: {
  track: MediaStreamTrack | null;
  enabled: boolean;
}) {
  const fillRef = React.useRef<HTMLDivElement>(null);
  const meterRef = React.useRef<HTMLDivElement>(null);

  React.useEffect(() => {
    const fill = fillRef.current;
    const meter = meterRef.current;
    if (!enabled || !track || track.readyState === "ended" || !fill || !meter) {
      fill?.style.setProperty("transform", "scaleX(0)");
      meter?.setAttribute("aria-valuenow", "0");
      return;
    }

    if (typeof window.AudioContext !== "function") {
      fill.style.setProperty("transform", "scaleX(0)");
      return;
    }

    let context: AudioContext | null = null;
    let analyser: AnalyserNode | null = null;
    let source: MediaStreamAudioSourceNode | null = null;
    try {
      context = new window.AudioContext();
      analyser = context.createAnalyser();
      analyser.fftSize = 256;
      source = context.createMediaStreamSource(new MediaStream([track]));
      source.connect(analyser);
    } catch {
      source?.disconnect();
      analyser?.disconnect();
      void context?.close().catch(() => undefined);
      return;
    }

    let disarmGesture: (() => void) | null = null;
    const ensureRunning = () => {
      if (!context || context.state === "running" || context.state === "closed") return;
      void context.resume().catch(() => undefined);
    };
    ensureRunning();
    if (context.state === "suspended") {
      disarmGesture = onNextUserGesture(ensureRunning);
    }

    const samples = new Float32Array(256);
    let lastPercentage = -1;
    let frame = 0;
    const activeAnalyser = analyser;
    const activeContext = context;

    const update = () => {
      if (activeContext.state !== "running") {
        frame = 0;
        return;
      }
      activeAnalyser.getFloatTimeDomainData(samples);
      let sum = 0;
      for (const sample of samples) sum += sample * sample;
      const rms = Math.sqrt(sum / samples.length);
      const level = normalizeMicrophoneLevel(rms);
      const percentage = Math.round(level * 100);
      fill.style.transform = `scaleX(${level})`;
      if (percentage !== lastPercentage) {
        lastPercentage = percentage;
        meter.setAttribute("aria-valuenow", String(percentage));
      }
      frame = window.requestAnimationFrame(update);
    };

    const startLoopIfRunning = () => {
      if (activeContext.state === "running" && frame === 0) {
        frame = window.requestAnimationFrame(update);
      }
    };
    activeContext.addEventListener("statechange", startLoopIfRunning);
    startLoopIfRunning();

    return () => {
      disarmGesture?.();
      activeContext.removeEventListener("statechange", startLoopIfRunning);
      if (frame !== 0) window.cancelAnimationFrame(frame);
      source?.disconnect();
      analyser?.disconnect();
      void context?.close().catch(() => undefined);
    };
  }, [enabled, track]);

  const isLive = enabled && Boolean(track) && track?.readyState !== "ended";

  return (
    <div {...stylex.props(styles.row)}>
      <div
        ref={meterRef}
        role="meter"
        aria-label="Microphone input level"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={0}
        {...stylex.props(styles.track)}
      >
        <div
          ref={fillRef}
          {...stylex.props(styles.fill, isLive ? styles.fillLive : styles.fillIdle)}
        />
      </div>
      <span {...stylex.props(styles.caption)}>
        {!enabled ? "Muted" : isLive ? "Mic level" : "Starting…"}
      </span>
    </div>
  );
}
