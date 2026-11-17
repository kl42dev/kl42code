import type { PreviewSessionSnapshot } from "@t3tools/contracts";

function latestBrowserTab(tabs: ReadonlyArray<PreviewSessionSnapshot>) {
  return tabs.reduce<PreviewSessionSnapshot | null>(
    (latest, tab) => (latest === null || tab.updatedAt > latest.updatedAt ? tab : latest),
    null,
  );
}

export function browserTabUrl(tab: PreviewSessionSnapshot) {
  return tab.navStatus._tag === "Idle" ? "" : tab.navStatus.url;
}

export function browserTabTitle(tab: PreviewSessionSnapshot) {
  if (tab.navStatus._tag === "Idle") return "New tab";
  if (tab.navStatus.title.trim()) return tab.navStatus.title;
  try {
    return new URL(tab.navStatus.url).host || tab.navStatus.url;
  } catch {
    return tab.navStatus.url;
  }
}

/**
 * A tab handed to the screen right after it opened may not be listed yet: it shows as opening
 * until it is, or until a list fetched since proves it closed.
 */
export function resolveBrowserScreenTab(input: {
  readonly tabs: ReadonlyArray<PreviewSessionSnapshot>;
  readonly selectedTabId: string | null;
  readonly pendingTabId: string | null;
  readonly listedSincePending: boolean;
}): { readonly tab: PreviewSessionSnapshot | null; readonly opening: boolean } {
  const opening =
    input.pendingTabId !== null &&
    !input.listedSincePending &&
    !input.tabs.some((tab) => tab.tabId === input.pendingTabId);
  if (opening) return { tab: null, opening };
  return {
    tab:
      input.tabs.find((tab) => tab.tabId === input.selectedTabId) ?? latestBrowserTab(input.tabs),
    opening,
  };
}
