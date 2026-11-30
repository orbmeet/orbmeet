import { Toolbar } from "@base-ui/react/toolbar";
import { SelfControls, type SelfControlsProps } from "./self-controls";

// The strip's shared look lives in dock-primitives; these re-exports keep the
// contract tests and layout pointed at the controls they describe.
export { dockAccessibleName, dockItemStyles } from "./dock-primitives";
export { MeetingStageSwitch, type MeetingStageSwitchProps } from "./meeting-stage-switch";
export { MeetingRoomActions, type MeetingRoomActionsProps } from "./meeting-room-actions";

export interface MeetingControlDockProps {
  self: SelfControlsProps;
}

/** Your controls: mic, camera and hand, with their settings. */
export function MeetingControlDock({ self }: MeetingControlDockProps) {
  return (
    // Toolbar.Root, not a bare role="toolbar": the role promises roving
    // tabindex and arrow-key navigation, and Base UI is what implements them.
    <Toolbar.Root aria-label="Your controls">
      <SelfControls {...self} />
    </Toolbar.Root>
  );
}
