import * as React from "react";
import { RoomEvent, type Room } from "livekit-client";
import { logError } from "@/lib/logger";
import { useCommittedRef, type useToast } from "@orbmeet/ui/react";
import {
  getConcreteMediaDevices,
  hasUnexposedMediaDevices,
  resolveRefreshedMediaDeviceSelection,
} from "@/modules/meetings/client/device-selection";
import { emitMeetingEntryDiagnostic } from "@/modules/meetings/client/entry/diagnostics";
import { canSelectAudioOutput } from "@/modules/meetings/client/speaker-test";
import { MediaOperationQueue } from "./media-operation-queue";

export function useMeetingAudioDevice({
  roomInstance,
  initialAudioDeviceId,
  initialAudioOutputDeviceId,
  operationQueue,
  addToast,
  onChoice,
  onInputAvailable,
  onSwitchFailure,
}: {
  roomInstance: Room | undefined;
  initialAudioDeviceId: string | undefined;
  initialAudioOutputDeviceId: string | undefined;
  /** Shared audio queue so mic toggles and device switches never race. */
  operationQueue?: MediaOperationQueue;
  addToast: ReturnType<typeof useToast>["add"];
  /** A microphone or speaker the participant picked and LiveKit switched to. */
  onChoice?: (
    choice: { audioDeviceId: string | undefined } | { audioOutputDeviceId: string | undefined },
  ) => void;
  /** A refresh found a microphone to use and pointed the room at it. */
  onInputAvailable?: () => void;
  /** Called when a mic switch AND rollback both fail so interruption detection runs immediately. */
  onSwitchFailure?: () => void;
}) {
  const onChoiceRef = useCommittedRef(onChoice);
  const onInputAvailableRef = useCommittedRef(onInputAvailable);
  const onSwitchFailureRef = useCommittedRef(onSwitchFailure);
  const unmountedRef = React.useRef(false);
  const [audioDevices, setAudioDevices] = React.useState<MediaDeviceInfo[]>([]);
  const [currentAudioDeviceId, setCurrentAudioDeviceId] = React.useState<string | undefined>(
    initialAudioDeviceId,
  );
  const currentAudioDeviceIdRef = React.useRef(initialAudioDeviceId);
  const [fallbackQueue] = React.useState(() => new MediaOperationQueue());
  const mediaOperationQueue = operationQueue ?? fallbackQueue;

  React.useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      if (!operationQueue) fallbackQueue.dispose();
    };
  }, [fallbackQueue, operationQueue]);

  const enqueueMediaOperation = React.useCallback(
    (operation: () => Promise<void>) =>
      mediaOperationQueue.enqueue(async () => {
        if (unmountedRef.current) return;
        await operation();
      }),
    [mediaOperationQueue],
  );

  // ── Output device (speaker) ──
  const [audioOutputDevices, setAudioOutputDevices] = React.useState<MediaDeviceInfo[]>([]);
  const [currentAudioOutputDeviceId, setCurrentAudioOutputDeviceId] = React.useState<
    string | undefined
  >(undefined);
  const currentAudioOutputDeviceIdRef = React.useRef<string | undefined>(undefined);

  const refreshAudioDevices = React.useCallback(
    () =>
      enqueueMediaOperation(async () => {
        try {
          if (!navigator.mediaDevices?.enumerateDevices) return;
          const devices = await navigator.mediaDevices.enumerateDevices();
          if (unmountedRef.current) return;
          const uniqueDevices = getConcreteMediaDevices(devices, "audioinput");
          setAudioDevices(uniqueDevices);

          const outputDevices = canSelectAudioOutput()
            ? getConcreteMediaDevices(devices, "audiooutput")
            : [];
          setAudioOutputDevices(outputDevices);

          // Reconcile unplugged speakers so UI doesn't stay pointing at a missing sink.
          if (
            currentAudioOutputDeviceIdRef.current &&
            outputDevices.length > 0 &&
            !outputDevices.some((device) => device.deviceId === currentAudioOutputDeviceIdRef.current)
          ) {
            currentAudioOutputDeviceIdRef.current = undefined;
            setCurrentAudioOutputDeviceId(undefined);
            if (roomInstance) {
              await roomInstance.switchActiveDevice("audiooutput", "").catch(() => undefined);
            }
          }

          const refreshedSelection = resolveRefreshedMediaDeviceSelection({
            selectedDeviceId: currentAudioDeviceIdRef.current,
            activeDeviceId: roomInstance?.getActiveDevice("audioinput"),
            devices: uniqueDevices,
            hasUnexposedDevices: hasUnexposedMediaDevices(devices, "audioinput"),
          });
          if (refreshedSelection.selectedDeviceId !== currentAudioDeviceIdRef.current) {
            currentAudioDeviceIdRef.current = refreshedSelection.selectedDeviceId;
            setCurrentAudioDeviceId(refreshedSelection.selectedDeviceId);
          }
          if (roomInstance && refreshedSelection.shouldSwitchToDefault) {
            try {
              await roomInstance.switchActiveDevice("audioinput", "default", false);
            } catch (err) {
              if (unmountedRef.current) return;
              logError("[Meeting] Failed to recover microphone after device change:", err);
              addToast({
                title: "Microphone disconnected",
                description:
                  "Could not switch to the system microphone. Reconnect a microphone and try again.",
                data: { variant: "error" },
              });
              return;
            }
          }
          if (!unmountedRef.current && uniqueDevices.length > 0) onInputAvailableRef.current?.();
        } catch (err) {
          if (!unmountedRef.current) {
            logError("[Meeting] Failed to enumerate audio devices:", err);
          }
        }
      }),
    [addToast, enqueueMediaOperation, onInputAvailableRef, roomInstance],
  );

  React.useEffect(() => {
    void refreshAudioDevices();
  }, [refreshAudioDevices]);

  React.useEffect(() => {
    currentAudioDeviceIdRef.current = initialAudioDeviceId;
    setCurrentAudioDeviceId(initialAudioDeviceId);
  }, [initialAudioDeviceId, roomInstance]);

  // Verify the pre-join speaker against BOTH enumerated outputs (because
  // `switchActiveDevice("audiooutput")` resolves vacuously in an empty room)
  // AND LiveKit's `switchActiveDevice`.
  React.useEffect(() => {
    currentAudioOutputDeviceIdRef.current = undefined;
    setCurrentAudioOutputDeviceId(undefined);
    if (!roomInstance || !initialAudioOutputDeviceId || !canSelectAudioOutput()) {
      return;
    }

    let active = true;
    void enqueueMediaOperation(async () => {
      if (!active || unmountedRef.current) return;
      try {
        if (navigator.mediaDevices?.enumerateDevices) {
          const devices = await navigator.mediaDevices.enumerateDevices();
          if (!active || unmountedRef.current) return;
          const outputs = getConcreteMediaDevices(devices, "audiooutput");
          if (outputs.length > 0 && !outputs.some((d) => d.deviceId === initialAudioOutputDeviceId)) {
            throw new Error("The selected speaker is no longer connected.");
          }
        }
        await roomInstance.switchActiveDevice("audiooutput", initialAudioOutputDeviceId, true);
        if (!active || unmountedRef.current) return;
        currentAudioOutputDeviceIdRef.current = initialAudioOutputDeviceId;
        setCurrentAudioOutputDeviceId(initialAudioOutputDeviceId);
      } catch (err) {
        if (!active || unmountedRef.current) return;
        logError("[Meeting] Failed to apply the pre-join speaker:", err);
        await roomInstance.switchActiveDevice("audiooutput", "").catch(() => undefined);
        addToast({
          title: "Using system speaker",
          description: "The selected speaker is no longer available.",
          data: { variant: "info" },
        });
      }
    });

    return () => {
      active = false;
    };
  }, [addToast, enqueueMediaOperation, initialAudioOutputDeviceId, roomInstance]);

  React.useEffect(() => {
    if (!navigator.mediaDevices?.addEventListener) return;
    const handleDeviceChange = () => {
      void refreshAudioDevices();
    };
    navigator.mediaDevices.addEventListener("devicechange", handleDeviceChange);
    return () => {
      navigator.mediaDevices.removeEventListener("devicechange", handleDeviceChange);
    };
  }, [refreshAudioDevices]);

  React.useEffect(() => {
    if (!roomInstance) return;
    const handleActiveDeviceChanged = (kind: MediaDeviceKind, deviceId: string) => {
      if (kind === "audioinput") {
        emitMeetingEntryDiagnostic("active_audio_device_changed", {
          kind,
          hasExplicitSelection: Boolean(currentAudioDeviceIdRef.current),
          deviceIdPresent: deviceId.length > 0,
        });
        if (!currentAudioDeviceIdRef.current) return;
        const nextDeviceId = deviceId === "default" || deviceId === "" ? undefined : deviceId;
        if (nextDeviceId === currentAudioDeviceIdRef.current) return;
        currentAudioDeviceIdRef.current = nextDeviceId;
        setCurrentAudioDeviceId(nextDeviceId);
        return;
      }
      if (kind === "audiooutput") {
        if (!currentAudioOutputDeviceIdRef.current) return;
        const nextDeviceId = deviceId === "default" || deviceId === "" ? undefined : deviceId;
        if (nextDeviceId === currentAudioOutputDeviceIdRef.current) return;
        currentAudioOutputDeviceIdRef.current = nextDeviceId;
        setCurrentAudioOutputDeviceId(nextDeviceId);
      }
    };
    roomInstance.on(RoomEvent.ActiveDeviceChanged, handleActiveDeviceChanged);
    return () => {
      roomInstance.off(RoomEvent.ActiveDeviceChanged, handleActiveDeviceChanged);
    };
  }, [roomInstance]);

  const handleSelectAudioDevice = React.useCallback(
    (deviceId: string | undefined) =>
      enqueueMediaOperation(async () => {
        if (!roomInstance || unmountedRef.current) return;
        // Capture `previous` BEFORE `switchActiveDevice` runs: LiveKit can emit
        // `ActiveDeviceChanged` with a fallback device before returning `false`,
        // which would otherwise overwrite `currentAudioDeviceIdRef.current`.
        const previous = currentAudioDeviceIdRef.current;
        if (deviceId === previous) return;
        try {
          const switched = await roomInstance.switchActiveDevice(
            "audioinput",
            deviceId ?? "default",
            Boolean(deviceId),
          );
          if (deviceId && !switched) {
            throw new Error("The browser did not activate the requested microphone.");
          }
          if (unmountedRef.current) return;
          currentAudioDeviceIdRef.current = deviceId;
          setCurrentAudioDeviceId(deviceId);
          onChoiceRef.current?.({ audioDeviceId: deviceId });
        } catch (err) {
          if (unmountedRef.current) return;
          logError("[Meeting] Failed to switch microphone:", err);
          const restored = await roomInstance
            .switchActiveDevice("audioinput", previous ?? "default", Boolean(previous))
            .then((switched) => !previous || switched, () => false);
          if (unmountedRef.current) return;
          if (restored) {
            currentAudioDeviceIdRef.current = previous;
            setCurrentAudioDeviceId(previous);
          } else {
            // LiveKit stopped the previous track before trying the new one;
            // notify MicrophoneInterruption immediately so the user sees the
            // resume banner if rollback also left the track ended.
            onSwitchFailureRef.current?.();
          }
          addToast({
            title: "Microphone switch failed",
            description: restored
              ? "Could not switch to the selected microphone, so you're still on the previous one."
              : "Could not switch to the selected microphone. Choose another one.",
            data: { variant: "error" },
          });
        }
      }),
    [addToast, enqueueMediaOperation, onChoiceRef, onSwitchFailureRef, roomInstance],
  );

  const handleSelectAudioOutputDevice = React.useCallback(
    (deviceId: string | undefined) =>
      enqueueMediaOperation(async () => {
        if (!roomInstance || unmountedRef.current) return;
        if (deviceId === currentAudioOutputDeviceIdRef.current) return;
        try {
          await roomInstance.switchActiveDevice("audiooutput", deviceId ?? "");
          if (unmountedRef.current) return;
          currentAudioOutputDeviceIdRef.current = deviceId;
          setCurrentAudioOutputDeviceId(deviceId);
          onChoiceRef.current?.({ audioOutputDeviceId: deviceId });
        } catch (err) {
          if (unmountedRef.current) return;
          logError("[Meeting] Failed to switch speaker:", err);
          addToast({
            title: "Speaker switch failed",
            description: "Could not switch to the selected speaker. Please try again.",
            data: { variant: "error" },
          });
        }
      }),
    [addToast, enqueueMediaOperation, onChoiceRef, roomInstance],
  );

  return {
    audioDevices,
    currentAudioDeviceId,
    handleSelectAudioDevice,
    audioOutputDevices,
    currentAudioOutputDeviceId,
    handleSelectAudioOutputDevice,
  };
}
