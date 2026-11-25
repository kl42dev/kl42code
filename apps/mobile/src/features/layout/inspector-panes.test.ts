import { describe, expect, it } from "vite-plus/test";

import {
  createNativeInspectorCollapseState,
  handleNativeInspectorHidden,
  handleNativeSplitCollapse,
  handleNativeSplitExpand,
  hasActiveInspectorPane,
  nativeInspectorWidthForSplitHost,
  nextInspectorSheetRoute,
  resolveInspectorSheetOpen,
  resolveNativeColumnInspector,
  retryNativeInspectorCollapseHide,
  syncNativeInspectorCollapseState,
  type InspectorContent,
} from "./inspector-panes";

const agentContent: InspectorContent = {
  active: "agent",
  panes: [
    { key: "agent", render: () => null },
    { key: "files", render: () => null, prewarm: true },
    { key: "git", render: () => null, prewarm: true },
  ],
};

const missingActiveContent: InspectorContent = {
  active: "agent",
  panes: [
    { key: "files", render: () => null, prewarm: true },
    { key: "git", render: () => null, prewarm: true },
  ],
};

describe("inspector-panes presentation rules", () => {
  it("opens the narrow sheet only when no column exists, the route matches, and the active pane is present", () => {
    expect(hasActiveInspectorPane(agentContent)).toBe(true);
    expect(hasActiveInspectorPane(missingActiveContent)).toBe(false);
    expect(hasActiveInspectorPane(undefined)).toBe(false);

    const cases: ReadonlyArray<{
      readonly label: string;
      readonly input: Parameters<typeof resolveInspectorSheetOpen>[0];
      readonly expected: boolean;
    }> = [
      {
        label: "folded sheet explicitly opened for active route with agent pane",
        input: {
          columnSupported: false,
          workspacePage: false,
          sheetRoute: "Thread-1",
          inspectorActive: true,
          inspectorRouteKey: "Thread-1",
          content: agentContent,
        },
        expected: true,
      },
      {
        label: "column open then collapsed to narrow without a sheet request stays closed",
        input: {
          columnSupported: false,
          workspacePage: false,
          sheetRoute: null,
          inspectorActive: true,
          inspectorRouteKey: "Thread-1",
          content: agentContent,
        },
        expected: false,
      },
      {
        label: "widened to column closes sheet even before route resets",
        input: {
          columnSupported: true,
          workspacePage: false,
          sheetRoute: "Thread-1",
          inspectorActive: true,
          inspectorRouteKey: "Thread-1",
          content: agentContent,
        },
        expected: false,
      },
      {
        label: "missing active pane never opens an empty sheet",
        input: {
          columnSupported: false,
          workspacePage: false,
          sheetRoute: "Thread-1",
          inspectorActive: true,
          inspectorRouteKey: "Thread-1",
          content: missingActiveContent,
        },
        expected: false,
      },
      {
        label: "thread switch to another route keeps the old route's sheet closed",
        input: {
          columnSupported: false,
          workspacePage: false,
          sheetRoute: "Thread-1",
          inspectorActive: true,
          inspectorRouteKey: "Thread-2",
          content: agentContent,
        },
        expected: false,
      },
      {
        label: "blurred route never opens a sheet",
        input: {
          columnSupported: false,
          workspacePage: false,
          sheetRoute: "Thread-1",
          inspectorActive: false,
          inspectorRouteKey: "Thread-1",
          content: agentContent,
        },
        expected: false,
      },
    ];

    for (const testCase of cases) {
      expect(resolveInspectorSheetOpen(testCase.input), testCase.label).toBe(testCase.expected);
    }

    // Widening from a folded sheet into a column clears the sheet route so folding back later does not pop open a stale sheet.
    const openedFolded = nextInspectorSheetRoute({
      currentRoute: "Thread-1",
      columnSupported: false,
    });
    expect(openedFolded).toBe("Thread-1");
    const widenedToColumn = nextInspectorSheetRoute({
      currentRoute: openedFolded,
      columnSupported: true,
    });
    expect(widenedToColumn).toBeNull();
    const foldedBack = nextInspectorSheetRoute({
      currentRoute: widenedToColumn,
      columnSupported: false,
    });
    expect(foldedBack).toBeNull();
    expect(
      resolveInspectorSheetOpen({
        columnSupported: false,
        workspacePage: false,
        sheetRoute: foldedBack,
        inspectorActive: true,
        inspectorRouteKey: "Thread-1",
        content: agentContent,
      }),
    ).toBe(false);
  });

  it("retains mounted inspector state across an ordinary wide tab switch and retries native collapse hide across a fold", () => {
    // 1. Wide layout with Agent open in the active tab.
    let state = createNativeInspectorCollapseState(true);
    state = syncNativeInspectorCollapseState(state, {
      usesSplitView: true,
      columnSupported: true,
      visible: true,
      sheetOpen: false,
    });
    expect(
      resolveNativeColumnInspector({
        columnSupported: true,
        visible: true,
        collapsed: state.collapsed,
        sheetOpen: false,
        awaitingCollapseHide: state.awaitingCollapseHide,
        content: agentContent,
      }),
    ).toEqual({ visible: true, content: agentContent });
    expect(nativeInspectorWidthForSplitHost(380, { visible: true, hideRevision: 0 })).toBe(380);

    // Switching away to a tab without an inspector (e.g. Usage) hides the column but keeps the visited tab's mounted pane state intact.
    const tabSwitchState = syncNativeInspectorCollapseState(state, {
      usesSplitView: true,
      columnSupported: true,
      visible: false,
      sheetOpen: false,
    });
    expect(tabSwitchState.awaitingCollapseHide).toBe(false);
    expect(
      resolveNativeColumnInspector({
        columnSupported: true,
        visible: false,
        collapsed: tabSwitchState.collapsed,
        sheetOpen: false,
        awaitingCollapseHide: tabSwitchState.awaitingCollapseHide,
        content: agentContent,
      }),
    ).toEqual({ visible: false, content: agentContent });

    // 2. Fold: metrics arrive first (compact, columnSupported=false), then native onCollapse fires.
    state = syncNativeInspectorCollapseState(state, {
      usesSplitView: false,
      columnSupported: false,
      visible: false,
      sheetOpen: false,
    });
    expect(state.collapsed).toBe(true);
    expect(state.awaitingCollapseHide).toBe(true);
    expect(
      resolveNativeColumnInspector({
        columnSupported: false,
        visible: false,
        collapsed: state.collapsed,
        sheetOpen: false,
        awaitingCollapseHide: state.awaitingCollapseHide,
        content: agentContent,
      }),
    ).toEqual({ visible: false, content: agentContent });

    // Native onCollapse bumps hideRevision, nudging Split.Host's unused collapsed inspector metrics to re-invoke hideColumn.
    state = handleNativeSplitCollapse(state);
    expect(state.hideRevision).toBe(1);
    const firstRetryWidth = nativeInspectorWidthForSplitHost(260, {
      visible: false,
      hideRevision: state.hideRevision,
    });
    expect(firstRetryWidth).toBe(260.01);

    // Post-transition retry alternates the nudge so RNSSplitHostComponentView sees a prop delta.
    state = retryNativeInspectorCollapseHide(state, { final: false });
    expect(state.hideRevision).toBe(2);
    const secondRetryWidth = nativeInspectorWidthForSplitHost(260, {
      visible: false,
      hideRevision: state.hideRevision,
    });
    expect(secondRetryWidth).toBe(260.02);
    expect(secondRetryWidth).not.toBe(firstRetryWidth);

    // Once onInspectorHide confirms dismissal (or final settle fires), the native column unmounts cleanly.
    const hiddenState = handleNativeInspectorHidden(state);
    expect(hiddenState.awaitingCollapseHide).toBe(false);
    expect(hiddenState.hideRevision).toBe(0);
    expect(
      resolveNativeColumnInspector({
        columnSupported: false,
        visible: false,
        collapsed: hiddenState.collapsed,
        sheetOpen: false,
        awaitingCollapseHide: hiddenState.awaitingCollapseHide,
        content: agentContent,
      }),
    ).toEqual({ visible: false, content: undefined });

    const finalSettledState = retryNativeInspectorCollapseHide(state, { final: true });
    expect(finalSettledState.awaitingCollapseHide).toBe(false);
    expect(finalSettledState.hideRevision).toBe(0);
    expect(
      nativeInspectorWidthForSplitHost(260, {
        visible: false,
        hideRevision: finalSettledState.hideRevision,
      }),
    ).toBe(260);
    expect(
      resolveNativeColumnInspector({
        columnSupported: false,
        visible: false,
        collapsed: finalSettledState.collapsed,
        sheetOpen: false,
        awaitingCollapseHide: finalSettledState.awaitingCollapseHide,
        content: agentContent,
      }),
    ).toEqual({ visible: false, content: undefined });
  });

  it("handles onCollapse arriving before metrics, immediate folded sheet open, and re-unfolding", () => {
    let state = createNativeInspectorCollapseState(true);
    state = syncNativeInspectorCollapseState(state, {
      usesSplitView: true,
      columnSupported: true,
      visible: true,
      sheetOpen: false,
    });

    // Native onCollapse arrives before T3LayoutMetricsView reports compact width.
    state = handleNativeSplitCollapse(state);
    expect(state.collapsed).toBe(true);
    expect(state.awaitingCollapseHide).toBe(true);
    expect(state.hideRevision).toBe(1);

    // Next render before metrics arrive still hides the inspector immediately and preserves awaitingCollapseHide.
    const syncedBeforeMetrics = syncNativeInspectorCollapseState(state, {
      usesSplitView: true,
      columnSupported: true,
      visible: true,
      sheetOpen: false,
    });
    expect(syncedBeforeMetrics).toBe(state);
    expect(
      resolveNativeColumnInspector({
        columnSupported: true,
        visible: true,
        collapsed: syncedBeforeMetrics.collapsed,
        sheetOpen: false,
        awaitingCollapseHide: syncedBeforeMetrics.awaitingCollapseHide,
        content: agentContent,
      }).visible,
    ).toBe(false);

    // If the user opens the folded sheet while awaitingCollapseHide, the column drops content at once so only one surface mounts.
    const withSheetOpening = syncNativeInspectorCollapseState(state, {
      usesSplitView: false,
      columnSupported: false,
      visible: false,
      sheetOpen: true,
    });
    expect(withSheetOpening.awaitingCollapseHide).toBe(false);
    expect(
      resolveNativeColumnInspector({
        columnSupported: false,
        visible: false,
        collapsed: withSheetOpening.collapsed,
        sheetOpen: true,
        awaitingCollapseHide: withSheetOpening.awaitingCollapseHide,
        content: agentContent,
      }),
    ).toEqual({ visible: false, content: undefined });

    // Unfolding resets collapse state and exact width cleanly.
    const expanded = handleNativeSplitExpand(state);
    expect(expanded.collapsed).toBe(false);
    expect(expanded.awaitingCollapseHide).toBe(false);
    expect(expanded.hideRevision).toBe(0);
    expect(nativeInspectorWidthForSplitHost(380, { visible: true, hideRevision: 0 })).toBe(380);
  });
});
