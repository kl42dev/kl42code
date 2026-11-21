import type { PreviewSessionSnapshot } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { loopbackUrlForDevice, resolveBrowserScreenTab } from "./browserTabs";

const tab = (tabId: string, updatedAt: string) =>
  ({ tabId, updatedAt, navStatus: { _tag: "Idle" } }) as unknown as PreviewSessionSnapshot;

describe("resolveBrowserScreenTab", () => {
  const older = tab("tab_old", "2026-01-01T00:00:00.000Z");
  const opened = tab("tab_new", "2026-01-02T00:00:00.000Z");

  it.each([
    ["shows a just-opened tab as opening before it is listed", [older], false, null, true],
    ["opens on the just-opened tab once it is listed", [older, opened], false, "tab_new", false],
    ["falls back once a newer list proves it closed", [older], true, "tab_old", false],
    ["has nothing to show once a newer list proves the last tab closed", [], true, null, false],
  ] as const)("%s", (_name, tabs, listedSincePending, tabId, opening) => {
    const result = resolveBrowserScreenTab({
      tabs,
      selectedTabId: "tab_new",
      pendingTabId: "tab_new",
      listedSincePending,
    });
    expect({ tabId: result.tab?.tabId ?? null, opening: result.opening }).toEqual({
      tabId,
      opening,
    });
  });

  it("selects the chosen tab, else the latest, without a pending tab", () => {
    const input = { tabs: [older, opened], pendingTabId: null, listedSincePending: false };
    expect(resolveBrowserScreenTab({ ...input, selectedTabId: "tab_old" }).tab).toBe(older);
    expect(resolveBrowserScreenTab({ ...input, selectedTabId: "tab_gone" }).tab).toBe(opened);
  });
});

describe("loopbackUrlForDevice", () => {
  it("opens only the environment's loopback pages on this device", () => {
    expect(loopbackUrlForDevice("http://localhost:5173/app?x=1")).toBe(
      "http://localhost:5173/app?x=1",
    );
    expect(loopbackUrlForDevice("http://127.0.0.1:3000/")).toBe("http://127.0.0.1:3000/");
    expect(loopbackUrlForDevice("http://[::1]:3000/")).toBe("http://[::1]:3000/");
    // The unspecified address would name the phone's own interfaces.
    expect(loopbackUrlForDevice("http://0.0.0.0:3000/")).toBe("http://localhost:3000/");
    expect(loopbackUrlForDevice("http://[::]:3000/")).toBe("http://localhost:3000/");
    expect(loopbackUrlForDevice("https://example.com/")).toBeNull();
    expect(loopbackUrlForDevice("http://192.168.1.5:3000/")).toBeNull();
    expect(loopbackUrlForDevice("file:///tmp/a.html")).toBeNull();
    expect(loopbackUrlForDevice("")).toBeNull();
  });
});
