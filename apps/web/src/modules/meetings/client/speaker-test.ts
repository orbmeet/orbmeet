import { supportsAudioOutputSelection } from "livekit-client";

/**
 * Whether the meeting can play through a chosen speaker. That is LiveKit's
 * call, not the browser's: it plays every remote voice and declines to route
 * output in Safari even where Safari has `setSinkId`. Offering a choice the
 * meeting would then ignore is worse than offering none.
 */
export function canSelectAudioOutput(): boolean {
  return supportsAudioOutputSelection();
}

/** Longer than the tone; how long a stalled audio clock can hold the test. */
const TONE_SETTLE_TIMEOUT_MS = 2_000;

/** Plays a short, quiet two-note tone through the requested output device. */
export async function playSpeakerTestTone(deviceId?: string): Promise<void> {
  if (typeof window.AudioContext !== "function") {
    throw new Error("Audio playback is unavailable in this browser.");
  }

  let context: AudioContext | null = null;
  let destination: MediaStreamAudioDestinationNode | null = null;
  let gain: GainNode | null = null;
  let oscillator: OscillatorNode | null = null;
  let audio: HTMLAudioElement | null = null;

  try {
    context = new window.AudioContext();
    // Resume synchronously before any `await` so browsers keep the click's
    // transient user activation for the AudioContext.
    const resumePromise = context.state === "suspended" ? context.resume() : null;
    gain = context.createGain();
    oscillator = context.createOscillator();
    oscillator.type = "sine";

    const useSinkElement = Boolean(deviceId && "setSinkId" in HTMLMediaElement.prototype);
    if (useSinkElement) {
      destination = context.createMediaStreamDestination();
      oscillator.connect(gain).connect(destination);
      audio = new Audio();
      audio.srcObject = destination.stream;
      await (audio as HTMLAudioElement & { setSinkId: (id: string) => Promise<void> }).setSinkId(
        deviceId as string,
      );
      if (resumePromise) await resumePromise;
      await audio.play();
    } else {
      // Connect directly to the AudioContext destination when no sink routing is
      // requested (including Safari/iOS/iPadOS), avoiding MediaStreamDestination
      // silence bugs and extra async gesture boundaries.
      oscillator.connect(gain).connect(context.destination);
      if (resumePromise) await resumePromise;
    }

    // Schedule the envelope AFTER async setSinkId/play/resume so Bluetooth or
    // USB sink activation latency never eats into the 0.50s tone window.
    const startTime = context.currentTime;
    oscillator.frequency.setValueAtTime(440, startTime);
    oscillator.frequency.setValueAtTime(554.37, startTime + 0.22);
    gain.gain.setValueAtTime(0.0001, startTime);
    gain.gain.exponentialRampToValueAtTime(0.12, startTime + 0.025);
    gain.gain.setValueAtTime(0.12, startTime + 0.36);
    gain.gain.exponentialRampToValueAtTime(0.0001, startTime + 0.5);

    const osc = oscillator;
    await new Promise<void>((resolve) => {
      // Settles even if the clock stalls, so the test button always recovers.
      const fallback = setTimeout(resolve, TONE_SETTLE_TIMEOUT_MS);
      osc.addEventListener("ended", () => {
        clearTimeout(fallback);
        resolve();
      }, { once: true });
      osc.start(startTime);
      osc.stop(startTime + 0.52);
    });
  } finally {
    if (audio) {
      audio.pause();
      audio.srcObject = null;
    }
    destination?.stream.getTracks().forEach((track) => track.stop());
    oscillator?.disconnect();
    gain?.disconnect();
    await context?.close().catch(() => undefined);
  }
}
