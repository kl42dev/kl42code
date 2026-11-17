import type { PreviewSessionSnapshot } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { resolveBrowserScreenTab } from "./browserTabs";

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
