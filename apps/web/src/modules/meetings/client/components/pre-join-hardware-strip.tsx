import * as React from "react";
import { CameraOff, Check, ChevronDown, Mic, MicOff, Video, Volume2 } from "lucide-react";
import {
  MenuContent,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuRoot,
  MenuTrigger,
} from "@orbmeet/ui/react";
import { focus, layout, motion, pressable } from "@orbmeet/ui/styles/atoms";
import * as stylex from "@stylexjs/stylex";
import { MicrophoneLevelMeter } from "@/modules/meetings/client/components/microphone-level-meter";
import { cleanMediaDeviceLabel, selectedDeviceLabel } from "@/modules/meetings/client/media/devices";
import type { PreJoinDevicesView } from "@/modules/meetings/client/media/use-meeting-media";
import { getDevicePickerPlaceholder } from "@/modules/meetings/client/pre-join-device-status";
import { canSelectAudioOutput, playSpeakerTestTone } from "@/modules/meetings/client/speaker-test";
import { preJoinStyles as styles } from "./pre-join-styles";

const PRE_JOIN_STRIP_MEDIA_QUERY = "(min-width: 640px)";

export function PreJoinHardwareStrip({ devices, sheetOpen }: { devices: PreJoinDevicesView; sheetOpen: boolean }) {
  const [speakerTestPending, setSpeakerTestPending] = React.useState(false);
  // Gate the live audio meter on the same `sm:` breakpoint that shows the strip
  // so phones never run a hidden AudioContext / rAF loop behind `display: none`.
  const [stripVisible, setStripVisible] = React.useState(false);
  React.useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia(PRE_JOIN_STRIP_MEDIA_QUERY);
    setStripVisible(mq.matches);
    const onChange = (event: MediaQueryListEvent) => setStripVisible(event.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  const concreteAudioDevices = devices.audioDevices.filter((d) => d.deviceId !== "default");
  const concreteVideoDevices = devices.videoDevices.filter((d) => d.deviceId !== "default");
  const concreteOutputDevices = devices.audioOutputDevices.filter((d) => d.deviceId !== "default");
  const outputSelectable = canSelectAudioOutput() && devices.audioOutputDevices.length > 0;

  const micLabel =
    devices.audioDevices.length === 0
      ? getDevicePickerPlaceholder("microphone", devices.microphoneStatus)
      : selectedDeviceLabel(devices.audioDevices, devices.effectiveAudioDeviceId, "microphone");
  const camLabel =
    devices.videoDevices.length === 0
      ? getDevicePickerPlaceholder("camera", devices.cameraStatus)
      : selectedDeviceLabel(devices.videoDevices, devices.effectiveVideoDeviceId, "camera");
  const selectedOutput = devices.selectedAudioOutputDevice
    ? devices.audioOutputDevices.find((d) => d.deviceId === devices.selectedAudioOutputDevice)
    : undefined;
  const speakerLabel =
    outputSelectable && selectedOutput
      ? cleanMediaDeviceLabel(selectedOutput.label) || "Speaker"
      : "System speaker";

  const handleSpeakerTest = async () => {
    if (speakerTestPending) return;
    setSpeakerTestPending(true);
    try {
      await playSpeakerTestTone(devices.selectedAudioOutputDevice);
    } catch {
      // Non-fatal in preview strip.
    } finally {
      setSpeakerTestPending(false);
    }
  };

  return (
    <div {...stylex.props(styles.hardwareWrap)}>
      <div {...stylex.props(styles.hardwareGrid)}>
        {/* Microphone */}
        <MenuRoot>
          <MenuTrigger
            disabled={devices.audioDevices.length === 0 || devices.isLoadingDevices}
            aria-label={`Microphone: ${micLabel}`}
            title={micLabel}
            {...stylex.props(
              pressable.base,
              motion.tint,
              focus.ring,
              styles.hardwareChip,
              (devices.audioDevices.length === 0 || devices.isLoadingDevices) && styles.hardwareChipDisabled,
            )}
          >
            {devices.audioEnabled ? (
              <Mic size={14} aria-hidden="true" {...stylex.props(styles.hardwareChipIcon)} />
            ) : (
              <MicOff size={14} aria-hidden="true" {...stylex.props(styles.hardwareChipIcon, styles.hardwareChipIconOff)} />
            )}
            <span {...stylex.props(styles.hardwareChipLabel, layout.truncate)}>{micLabel}</span>
            <ChevronDown size={13} aria-hidden="true" {...stylex.props(styles.hardwareChevron)} />
          </MenuTrigger>
          <MenuContent side="top" align="start" sx={styles.hardwareMenu}>
            <MenuGroup>
              <MenuGroupLabel>Microphone</MenuGroupLabel>
              <MenuItem onClick={() => devices.onAudioDeviceChange(undefined)}>
                <span {...stylex.props(styles.hardwareMenuItem)}>
                  <span {...stylex.props(layout.truncate)}>System default</span>
                  {!devices.selectedAudioDevice && <Check size={14} {...stylex.props(styles.hardwareCheck)} />}
                </span>
              </MenuItem>
              {concreteAudioDevices.map((d) => (
                <MenuItem key={d.deviceId} onClick={() => devices.onAudioDeviceChange(d.deviceId)}>
                  <span {...stylex.props(styles.hardwareMenuItem)}>
                    <span {...stylex.props(layout.truncate)}>
                      {cleanMediaDeviceLabel(d.label) || `Mic ${d.deviceId.slice(0, 8)}`}
                    </span>
                    {devices.selectedAudioDevice === d.deviceId && (
                      <Check size={14} {...stylex.props(styles.hardwareCheck)} />
                    )}
                  </span>
                </MenuItem>
              ))}
            </MenuGroup>
          </MenuContent>
        </MenuRoot>

        {/* Camera */}
        <MenuRoot>
          <MenuTrigger
            disabled={devices.videoDevices.length === 0 || devices.isLoadingDevices}
            aria-label={`Camera: ${camLabel}`}
            title={camLabel}
            {...stylex.props(
              pressable.base,
              motion.tint,
              focus.ring,
              styles.hardwareChip,
              (devices.videoDevices.length === 0 || devices.isLoadingDevices) && styles.hardwareChipDisabled,
            )}
          >
            {devices.videoEnabled ? (
              <Video size={14} aria-hidden="true" {...stylex.props(styles.hardwareChipIcon)} />
            ) : (
              <CameraOff size={14} aria-hidden="true" {...stylex.props(styles.hardwareChipIcon, styles.hardwareChipIconOff)} />
            )}
            <span {...stylex.props(styles.hardwareChipLabel, layout.truncate)}>{camLabel}</span>
            <ChevronDown size={13} aria-hidden="true" {...stylex.props(styles.hardwareChevron)} />
          </MenuTrigger>
          <MenuContent side="top" align="start" sx={styles.hardwareMenu}>
            <MenuGroup>
              <MenuGroupLabel>Camera</MenuGroupLabel>
              <MenuItem onClick={() => devices.onVideoDeviceChange(undefined)}>
                <span {...stylex.props(styles.hardwareMenuItem)}>
                  <span {...stylex.props(layout.truncate)}>System default</span>
                  {!devices.selectedVideoDevice && <Check size={14} {...stylex.props(styles.hardwareCheck)} />}
                </span>
              </MenuItem>
              {concreteVideoDevices.map((d) => (
                <MenuItem key={d.deviceId} onClick={() => devices.onVideoDeviceChange(d.deviceId)}>
                  <span {...stylex.props(styles.hardwareMenuItem)}>
                    <span {...stylex.props(layout.truncate)}>
                      {cleanMediaDeviceLabel(d.label) || `Camera ${d.deviceId.slice(0, 8)}`}
                    </span>
                    {devices.selectedVideoDevice === d.deviceId && (
                      <Check size={14} {...stylex.props(styles.hardwareCheck)} />
                    )}
                  </span>
                </MenuItem>
              ))}
            </MenuGroup>
          </MenuContent>
        </MenuRoot>

        {/* Speaker + 1-click Test */}
        <div {...stylex.props(styles.speakerChipWrap)}>
          {outputSelectable ? (
            <MenuRoot>
              <MenuTrigger
                aria-label={`Speaker: ${speakerLabel}`}
                title={speakerLabel}
                {...stylex.props(pressable.base, motion.tint, focus.ring, styles.speakerChipTrigger)}
              >
                <Volume2 size={14} aria-hidden="true" {...stylex.props(styles.hardwareChipIcon)} />
                <span {...stylex.props(styles.hardwareChipLabel, layout.truncate)}>{speakerLabel}</span>
                <ChevronDown size={13} aria-hidden="true" {...stylex.props(styles.hardwareChevron)} />
              </MenuTrigger>
              <MenuContent side="top" align="end" sx={styles.hardwareMenu}>
                <MenuGroup>
                  <MenuGroupLabel>Speaker</MenuGroupLabel>
                  <MenuItem onClick={() => devices.onAudioOutputDeviceChange(undefined)}>
                    <span {...stylex.props(styles.hardwareMenuItem)}>
                      <span {...stylex.props(layout.truncate)}>System default</span>
                      {!devices.selectedAudioOutputDevice && (
                        <Check size={14} {...stylex.props(styles.hardwareCheck)} />
                      )}
                    </span>
                  </MenuItem>
                  {concreteOutputDevices.map((d) => (
                    <MenuItem key={d.deviceId} onClick={() => devices.onAudioOutputDeviceChange(d.deviceId)}>
                      <span {...stylex.props(styles.hardwareMenuItem)}>
                        <span {...stylex.props(layout.truncate)}>
                          {cleanMediaDeviceLabel(d.label) || `Speaker ${d.deviceId.slice(0, 8)}`}
                        </span>
                        {devices.selectedAudioOutputDevice === d.deviceId && (
                          <Check size={14} {...stylex.props(styles.hardwareCheck)} />
                        )}
                      </span>
                    </MenuItem>
                  ))}
                </MenuGroup>
              </MenuContent>
            </MenuRoot>
          ) : (
            <span {...stylex.props(styles.speakerStatic)}>
              <Volume2 size={14} aria-hidden="true" {...stylex.props(styles.hardwareChipIcon)} />
              <span {...stylex.props(styles.hardwareChipLabel, layout.truncate)}>{speakerLabel}</span>
            </span>
          )}
          <button
            type="button"
            onClick={() => void handleSpeakerTest()}
            disabled={speakerTestPending}
            aria-label="Test speaker"
            {...stylex.props(pressable.base, motion.tint, focus.ring, styles.speakerTestBtn)}
          >
            {speakerTestPending ? "Playing…" : "Test"}
          </button>
        </div>
      </div>

      {devices.audioEnabled && stripVisible && !sheetOpen && (
        <div {...stylex.props(styles.hardwareMeterCard)}>
          <MicrophoneLevelMeter track={devices.audioPreviewTrack} enabled={devices.audioEnabled} />
        </div>
      )}
    </div>
  );
}

export function PreviewToggle({
  on,
  accent: accentTone,
  disabled,
  onClick,
  onIcon: OnIcon,
  offIcon: OffIcon,
  label,
  blockedReason,
}: {
  on: boolean;
  accent?: boolean;
  disabled?: boolean;
  onClick: () => void;
  onIcon: React.ElementType;
  offIcon: React.ElementType;
  label: string;
  /**
   * Why this kind cannot be turned on right now. The button stays enabled —
   * activating it re-probes, which is exactly what someone who just fixed a
   * permission wants — but it must say so. Left unexplained, a click that
   * cannot flip `aria-pressed` reads as a broken control, and that is the
   * single most-reported symptom of a blocked microphone.
   */
  blockedReason?: string | null;
}) {
  const Icon = on ? OnIcon : OffIcon;
  const describedById = React.useId();
  const accessibleLabel = blockedReason ? `${label} (unavailable)` : label;
  return (
    <>
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={accessibleLabel}
      aria-pressed={on}
      aria-describedby={blockedReason ? describedById : undefined}
      title={blockedReason ? `${label} — ${blockedReason}` : label}
      {...stylex.props(
        pressable.base,
        focus.ring,
        styles.previewToggle,
        accentTone
          ? on
            ? styles.previewAccentOn
            : styles.previewAccentOff
          : on
            ? styles.previewOn
            : styles.previewOff,
        disabled && styles.previewToggleDisabled,
      )}
    >
      <Icon size={20} />
    </button>
    {blockedReason && (
      <span id={describedById} {...stylex.props(layout.srOnly)}>
        {`${blockedReason} Activating this retries.`}
      </span>
    )}
    </>
  );
}

