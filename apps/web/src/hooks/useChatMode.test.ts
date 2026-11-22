import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  __resetWindowSidebarModeForTests,
  getSidebarMode,
  latchWindowSidebarModeFromSettings,
  setSidebarMode,
  setWindowSidebarMode,
} from "./useChatMode";
import * as useSettings from "./useSettings";

afterEach(() => {
  __resetWindowSidebarModeForTests();
  useSettings.__resetClientSettingsPersistenceForTests();
});

describe("window-local sidebar mode", () => {
  it("route-driven switches change only this window without persisting to ClientSettings", () => {
    useSettings.__setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      sidebarMode: "code",
    });
    const persistSpy = vi
      .spyOn(useSettings, "persistClientSettingsPatch")
      .mockResolvedValue(undefined);

    setWindowSidebarMode("chat");

    expect(getSidebarMode()).toBe("chat");
    expect(persistSpy).not.toHaveBeenCalled();
    expect(useSettings.getClientSettings().sidebarMode).toBe("code");
  });

  it("manual switches persist the default for future windows while isolating already-open windows", () => {
    useSettings.__setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      sidebarMode: "code",
    });
    latchWindowSidebarModeFromSettings();
    expect(getSidebarMode()).toBe("code");

    // Simulate another tab writing sidebarMode: "chat" into ClientSettings.
    useSettings.__setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      sidebarMode: "chat",
    });
    // This already-open window keeps its own latched mode.
    expect(getSidebarMode()).toBe("code");

    // A fresh window (or reload) restores the persisted manual default.
    __resetWindowSidebarModeForTests();
    expect(getSidebarMode()).toBe("chat");

    // Manual toggle updates this window and persists to ClientSettings.
    const persistSpy = vi
      .spyOn(useSettings, "persistClientSettingsPatch")
      .mockResolvedValue(undefined);
    setSidebarMode("code");
    expect(getSidebarMode()).toBe("code");
    expect(persistSpy).toHaveBeenCalledWith({ sidebarMode: "code" });
  });
});
