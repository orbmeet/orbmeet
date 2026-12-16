import * as React from "react";
import type { Room } from "livekit-client";
import { hasOpenOverlay, isEditableElement, isKey, isLetter } from "@orbmeet/ui/keyboard";
import { canSelectAudioOutput } from "./speaker-test";

// Chat notification sound. Its quietness is in the file itself: iOS ignores
// `HTMLMediaElement.volume`, so a level set here would play at full volume
// there.
const CHAT_NOTIFICATION_MIN_INTERVAL_MS = 300;
const CHAT_NOTIFICATION_SOUND_SRC = "/sounds/chat-notification.m4a";

/**
 * Point a sound the meeting plays itself at the speaker the meeting's voices
 * use. LiveKit routes every remote voice to the chosen output; a plain audio
 * element would play on the system default, so a ping meant for a headset
 * would come out of the laptop. Where the meeting offers no speaker choice,
 * both play on the default anyway.
 */
export async function followMeetingSpeaker(audio: HTMLAudioElement, room: Room | undefined): Promise<void> {
  if (!room || !canSelectAudioOutput()) return;
  // The default speaker is the empty id everywhere.
  const sinkId = room.getActiveDevice("audiooutput") ?? "";
  if (audio.sinkId !== sinkId) await audio.setSinkId(sinkId);
}

interface MeetingUIOptions {
  room: Room | undefined;
  remoteChatMessageCount: number;
  controlBarAutoHide: boolean;
  canModerate: boolean;
  isHandRaised: boolean;
  raiseHand: () => void;
  lowerHand: () => void;
}

/**
 * The one side panel the room shows at a time.
 *
 * `timeline` is the meeting's running record — chat, speech when captions are
 * on, and raised hands — in one column, so "what happened here" is never split
 * across three panels that each hide the other two. `people` is who is here and
 * what they may do.
 */
export type MeetingSidePanel = "timeline" | "people";

export interface MeetingUIState {
  panel: MeetingSidePanel | null;
  openPanel: (panel: MeetingSidePanel) => void;
  togglePanel: (panel: MeetingSidePanel) => void;
  closePanel: () => void;
  controlsVisible: boolean;
  /** A moderator's hand opens the timeline, where raised hands wait; anyone else's raises or lowers theirs. */
  handleHandRaiseAction: () => void;
  /** Override the moderator hand-queue toggle (e.g. to also focus the room thread). */
  setModeratorHandsHandler: (handler: (() => void) | null) => void;
}

export function useMeetingUI(opts: MeetingUIOptions): MeetingUIState {
  const {
    room,
    remoteChatMessageCount,
    controlBarAutoHide,
    canModerate,
    isHandRaised,
    raiseHand,
    lowerHand,
  } = opts;
  const [panel, setPanel] = React.useState<MeetingSidePanel | null>(null);
  const [controlsVisible, setControlsVisible] = React.useState(true);
  const hideTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  // The count belongs to the stay and outlives this view: what arrived before
  // it mounted was announced already.
  const previousRemoteMessageCountRef = React.useRef(remoteChatMessageCount);
  const chatNotificationAudioRef = React.useRef<HTMLAudioElement | null>(null);
  const lastChatSoundAtRef = React.useRef(0);
  const moderatorHandsHandlerRef = React.useRef<(() => void) | null>(null);
  const timelineOpen = panel === "timeline";

  // Auto-hide controls on phone landscape
  React.useEffect(() => {
    if (!controlBarAutoHide) {
      setControlsVisible(true);
      return;
    }
    if (panel !== null) {
      setControlsVisible(true);
      if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
      return;
    }
    const resetTimer = () => {
      setControlsVisible(true);
      if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
      hideTimerRef.current = setTimeout(() => setControlsVisible(false), 3000);
    };
    resetTimer();
    const listenerOptions: AddEventListenerOptions = { passive: true };
    window.addEventListener("pointerdown", resetTimer, listenerOptions);
    window.addEventListener("pointermove", resetTimer, listenerOptions);
    return () => {
      if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
      window.removeEventListener("pointerdown", resetTimer);
      window.removeEventListener("pointermove", resetTimer);
    };
  }, [controlBarAutoHide, panel]);

  const playChatNotificationSound = React.useCallback(() => {
    if (typeof window === "undefined") return;
    const now = Date.now();
    if (now - lastChatSoundAtRef.current < CHAT_NOTIFICATION_MIN_INTERVAL_MS) return;
    lastChatSoundAtRef.current = now;
    if (!chatNotificationAudioRef.current) {
      const audio = new Audio(CHAT_NOTIFICATION_SOUND_SRC);
      audio.preload = "auto";
      chatNotificationAudioRef.current = audio;
    }
    const audio = chatNotificationAudioRef.current;
    audio.currentTime = 0;
    // A ping is a courtesy: if the speaker has gone or the browser holds the
    // sound back until the page is interacted with, the unread count says it.
    followMeetingSpeaker(audio, room)
      .catch(() => {})
      .then(() => audio.play())
      .catch(() => {});
  }, [room]);

  // The chat history is bounded, so its length is not an event counter; the
  // conversation counts every message received, and the count only rises.
  React.useEffect(() => {
    const received = remoteChatMessageCount - previousRemoteMessageCountRef.current;
    if (!timelineOpen && received > 0) {
      playChatNotificationSound();
    }
    previousRemoteMessageCountRef.current = remoteChatMessageCount;
  }, [remoteChatMessageCount, timelineOpen, playChatNotificationSound]);

  // Cleanup audio element on unmount
  React.useEffect(() => {
    return () => {
      if (chatNotificationAudioRef.current) {
        chatNotificationAudioRef.current.pause();
        chatNotificationAudioRef.current.src = "";
        chatNotificationAudioRef.current = null;
      }
    };
  }, []);

  const openPanel = React.useCallback((next: MeetingSidePanel) => {
    setPanel(next);
  }, []);
  const closePanel = React.useCallback(() => setPanel(null), []);
  const togglePanel = React.useCallback(
    (next: MeetingSidePanel) => {
      if (panel === next) setPanel(null);
      else openPanel(next);
    },
    [openPanel, panel],
  );

  const setModeratorHandsHandler = React.useCallback((handler: (() => void) | null) => {
    moderatorHandsHandlerRef.current = handler;
  }, []);

  const handleHandRaiseAction = React.useCallback(() => {
    if (canModerate) {
      if (moderatorHandsHandlerRef.current) {
        moderatorHandsHandlerRef.current();
      } else {
        togglePanel("timeline");
      }
      return;
    }
    if (isHandRaised) {
      lowerHand();
    } else {
      raiseHand();
    }
  }, [canModerate, isHandRaised, lowerHand, raiseHand, togglePanel]);

  // Keyboard shortcuts
  React.useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (isEditableElement(event.target)) return;
      // Menus, popovers, sheets and confirmation dialogs own the keyboard
      // while open so single-letter room keys never fire behind them.
      if (hasOpenOverlay("any")) return;
      const target = event.target as HTMLElement | null;
      // The board has its own keys: Escape deselects, H is the hand tool. A
      // press meant for it must not also close the panel or raise a hand.
      if (target?.closest("[data-orbmeet-whiteboard-canvas]")) return;
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      // Each of these toggles: a held key would flip it at the repeat rate.
      if (event.repeat) return;

      if (isKey(event, "Escape")) {
        if (panel !== null) setPanel(null);
        return;
      }
      if (isLetter(event, "c")) {
        event.preventDefault();
        togglePanel("timeline");
      }
      if (isLetter(event, "h")) {
        event.preventDefault();
        handleHandRaiseAction();
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [panel, togglePanel, handleHandRaiseAction]);

  return {
    panel,
    openPanel,
    togglePanel,
    closePanel,
    controlsVisible,
    handleHandRaiseAction,
    setModeratorHandsHandler,
  };
}
