import { describe, expect, it } from "vite-plus/test";

import { shiftTabTogglesInteractionMode } from "./composerCommandKey";

describe("shiftTabTogglesInteractionMode", () => {
  it.each([
    { planModeUiEnabled: true, answeringPendingInput: false, isComposing: false, toggles: true },
    { planModeUiEnabled: false, answeringPendingInput: false, isComposing: false, toggles: false },
    { planModeUiEnabled: true, answeringPendingInput: true, isComposing: false, toggles: false },
    { planModeUiEnabled: true, answeringPendingInput: false, isComposing: true, toggles: false },
  ])(
    "plan $planModeUiEnabled, answering $answeringPendingInput, composing $isComposing",
    ({ toggles, ...input }) => {
      expect(shiftTabTogglesInteractionMode(input)).toBe(toggles);
    },
  );
});
