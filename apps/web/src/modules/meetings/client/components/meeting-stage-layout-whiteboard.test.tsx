// @vitest-environment jsdom
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { MeetingStageLayout, type MeetingStageSurface } from "./meeting-stage-layout";

vi.mock("./meeting-ui-modules", () => ({
  ESSENTIAL_MEETING_UI: {
    identity: () => Promise.resolve({ MeetingIdentity: () => null }),
    videoLayout: () => Promise.resolve({
      VideoGrid: () => <div data-testid="talk-grid">Talk</div>,
      SpeakerStage: () => <div data-testid="talk-spotlight">Talk</div>,
      ScreenShareStage: () => <div data-testid="screen-share-stage">Screen Share</div>,
      RoomFaces: () => null,
    }),
  },
  SECONDARY_MEETING_UI: {
    sideColumn: () => Promise.resolve({ MeetingSideColumn: () => null }),
  },
}));

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
});

describe("MeetingStageLayout keeps mounted whiteboard alive across Talk and screen share (C2)", () => {
  it("preserves the exact whiteboard component instance across Board -> Talk -> Board and screen share takeover", async () => {
    let mountCount = 0;
    let unmountCount = 0;
    let instanceDraft = "";

    function WhiteboardProbe() {
      const [draft] = React.useState(() => {
        instanceDraft = `unsynced-stroke-${++mountCount}`;
        return instanceDraft;
      });
      React.useEffect(() => {
        return () => {
          unmountCount += 1;
        };
      }, []);
      return <div data-testid="whiteboard-probe">{draft}</div>;
    }

    const baseProps = {
      code: "abc-defg-hij",
      meetingClock: { meetingStartedAtMs: 0, serverClockOffsetMs: 0, receivedAtMs: 0 },
      isRecording: false,
      isPhone: false,
      isLandscape: true,
      isNarrow: false,
      useBottomSheet: false,
      connectedParticipants: [],
      currentIdentity: "user-1",
      isConnecting: false,
      isReconnecting: false,
    };

    const renderStage = async (surface: MeetingStageSurface, showScreenShareStage = false) => {
      await act(async () => {
        root!.render(
          <MeetingStageLayout
            {...baseProps}
            showScreenShareStage={showScreenShareStage}
            surface={surface}
          />,
        );
      });
    };

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    const content = <WhiteboardProbe />;

    // 1. Board open and visible.
    await renderStage({ show: true, canMount: true, content });
    expect(mountCount).toBe(1);
    expect(unmountCount).toBe(0);
    expect(container.querySelector("[data-testid='whiteboard-probe']")?.textContent).toBe(instanceDraft);

    // 2. Switch to Talk: board stays mounted (same instance) while hidden and inert.
    await renderStage({ show: false, canMount: true, content });
    expect(mountCount).toBe(1);
    expect(unmountCount).toBe(0);
    const probeInTalk = container.querySelector("[data-testid='whiteboard-probe']");
    expect(probeInTalk?.textContent).toBe(instanceDraft);
    expect(probeInTalk?.closest("[aria-hidden='true']")).not.toBeNull();
    expect(container.querySelector("[data-testid='talk-grid']")).not.toBeNull();

    // 3. Switch back to Board: exact same instance, no remount, visible again.
    await renderStage({ show: true, canMount: true, content });
    expect(mountCount).toBe(1);
    expect(unmountCount).toBe(0);
    const probeBackOnBoard = container.querySelector("[data-testid='whiteboard-probe']");
    expect(probeBackOnBoard?.textContent).toBe(instanceDraft);
    expect(probeBackOnBoard?.closest("[aria-hidden='true']")).toBeNull();

    // 4. Screen share takes over the stage: board stays mounted behind it without unmounting.
    await renderStage({ show: true, canMount: true, content }, true);
    expect(mountCount).toBe(1);
    expect(unmountCount).toBe(0);
    expect(container.querySelector("[data-testid='screen-share-stage']")).not.toBeNull();
    expect(container.querySelector("[data-testid='whiteboard-probe']")?.closest("[aria-hidden='true']")).not.toBeNull();

    // 5. Screen share ends: exact same board instance is visible again.
    await renderStage({ show: true, canMount: true, content }, false);
    expect(mountCount).toBe(1);
    expect(unmountCount).toBe(0);
    expect(container.querySelector("[data-testid='whiteboard-probe']")?.closest("[aria-hidden='true']")).toBeNull();

    // 6. Shared whiteboard actually closes (`canMount: false`): unmounts cleanly.
    await renderStage({ show: false, canMount: false, content }, false);
    expect(mountCount).toBe(1);
    expect(unmountCount).toBe(1);
    expect(container.querySelector("[data-testid='whiteboard-probe']")).toBeNull();
  });
});
