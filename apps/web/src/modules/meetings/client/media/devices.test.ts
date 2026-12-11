import { describe, expect, it } from "vitest";
import { cleanMediaDeviceLabel, selectedDeviceLabel } from "./devices";

describe("cleanMediaDeviceLabel", () => {
  it("strips trailing USB/PCI vendor:product hex suffixes", () => {
    expect(cleanMediaDeviceLabel("FaceTime HD Camera (1C1C:B782)")).toBe("FaceTime HD Camera");
    expect(cleanMediaDeviceLabel("MacBook Pro Microphone (Built-in)")).toBe("MacBook Pro Microphone (Built-in)");
    expect(cleanMediaDeviceLabel("USB PnP Audio Device (0d8c:0014)")).toBe("USB PnP Audio Device");
    expect(cleanMediaDeviceLabel("   AirPods Pro   ")).toBe("AirPods Pro");
  });

  it("cleans labels returned by selectedDeviceLabel", () => {
    const label = selectedDeviceLabel(
      [{ deviceId: "cam-1", label: "HD Pro Webcam C920 (046D:082D)" }],
      "cam-1",
      "camera",
    );
    expect(label).toBe("HD Pro Webcam C920");
  });
});
