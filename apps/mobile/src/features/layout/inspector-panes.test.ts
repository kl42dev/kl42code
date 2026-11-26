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

const columnOnlyPreviewContent: InspectorContent = {
  active: "preview",
  panes: [
    { key: "preview", render: () => null, columnOnly: true },
    { key: "files", render: () => null, prewarm: true },
  ],
};

const otherThreadContent: InspectorContent = {
  active: "agent",
  resetKeys: ["env:thread-2"],
  panes: [
    { key: "agent", render: () => null },
    { key: "files", render: () => null, prewarm: true },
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
        label: "column-only preview requested while width is lost never opens an empty sheet",
        input: {
          columnSupported: false,
          workspacePage: false,
          sheetRoute: "Thread-1",
          inspectorActive: true,
          inspectorRouteKey: "Thread-1",
          content: columnOnlyPreviewContent,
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

  it("keeps a hidden tab's panes mounted without showing them and retries native collapse hide without a retry emptying the column", () => {
    // 1. Wide layout with Agent open in the active tab.
    let state = createNativeInspectorCollapseState(true);
    state = syncNativeInspectorCollapseState(state, {
      tabActive: true,
      usesSplitView: true,
      columnSupported: true,
      visible: true,
      sheetOpen: false,
      content: agentContent,
    });
    expect(
      resolveNativeColumnInspector({
        tabActive: true,
        tabVisited: true,
        columnSupported: true,
        visible: true,
        collapsed: state.collapsed,
        sheetOpen: false,
        awaitingCollapseHide: state.awaitingCollapseHide,
        content: agentContent,
        retainedContent: state.retainedContent,
      }),
    ).toEqual({ visible: true, content: agentContent });
    expect(nativeInspectorWidthForSplitHost(380, { visible: true, hideRevision: 0 })).toBe(380);

    // A hidden tab's split host never shows its inspector. A visited tab keeps its panes mounted while
    // columns exist and drops them at once, with no hide to wait for, when the split collapses.
    const hiddenTabRows = [
      { label: "hidden tab, column open", visited: true, visible: true, collapsed: false },
      { label: "hidden tab, column closed", visited: true, visible: false, collapsed: false },
      { label: "hidden tab, collapsed", visited: true, visible: true, collapsed: true },
      { label: "header-only tab slot", visited: false, visible: true, collapsed: false },
    ] as const;
    for (const row of hiddenTabRows) {
      const hidden = syncNativeInspectorCollapseState(
        row.collapsed ? handleNativeSplitCollapse(state, agentContent) : state,
        {
          tabActive: false,
          usesSplitView: !row.collapsed,
          columnSupported: !row.collapsed,
          visible: row.visible,
          sheetOpen: false,
          content: agentContent,
        },
      );
      expect(hidden.awaitingCollapseHide, row.label).toBe(false);
      expect(hidden.retainedContent, row.label).toBeUndefined();
      expect(handleNativeSplitCollapse(hidden, agentContent).awaitingCollapseHide, row.label).toBe(
        false,
      );
      expect(
        resolveNativeColumnInspector({
          tabActive: false,
          tabVisited: row.visited,
          columnSupported: !row.collapsed,
          visible: row.visible,
          collapsed: hidden.collapsed,
          sheetOpen: false,
          awaitingCollapseHide: hidden.awaitingCollapseHide,
          content: agentContent,
          retainedContent: hidden.retainedContent,
        }),
        row.label,
      ).toEqual({
        visible: false,
        content: row.visited && !row.collapsed ? agentContent : undefined,
      });
    }

    // 2. Table of unacknowledged retries, late acknowledgement, thread switch during hide, and iPad split resize.
    const hideScenarios: ReadonlyArray<{
      readonly label: string;
      readonly layout: {
        readonly usesSplitView: boolean;
        readonly columnSupported: boolean;
        readonly visible: boolean;
        readonly sheetOpen: boolean;
      };
      readonly nativeCollapse: boolean;
    }> = [
      {
        label: "compact fold without acknowledgement",
        layout: { usesSplitView: false, columnSupported: false, visible: false, sheetOpen: false },
        nativeCollapse: true,
      },
      {
        label: "iPad width change staying in split mode without acknowledgement",
        layout: { usesSplitView: true, columnSupported: false, visible: false, sheetOpen: false },
        nativeCollapse: false,
      },
    ];

    for (const scenario of hideScenarios) {
      let current = syncNativeInspectorCollapseState(state, {
        tabActive: true,
        ...scenario.layout,
        content: agentContent,
      });
      if (scenario.nativeCollapse) {
        current = handleNativeSplitCollapse(current, agentContent);
      }
      expect(current.awaitingCollapseHide, scenario.label).toBe(true);
      expect(current.retainedContent, scenario.label).toBe(agentContent);

      // Retries advance hideRevision to alternate columnMetrics without ever dropping the outgoing pane.
      const afterFirstRetry = retryNativeInspectorCollapseHide(current);
      const afterLastRetry = retryNativeInspectorCollapseHide(afterFirstRetry);
      expect(afterLastRetry.awaitingCollapseHide, scenario.label).toBe(true);
      expect(afterLastRetry.hideRevision, scenario.label).toBeGreaterThan(
        afterFirstRetry.hideRevision,
      );
      const firstRetryWidth = nativeInspectorWidthForSplitHost(260, {
        visible: false,
        hideRevision: afterFirstRetry.hideRevision,
      });
      const lastRetryWidth = nativeInspectorWidthForSplitHost(260, {
        visible: false,
        hideRevision: afterLastRetry.hideRevision,
      });
      expect(lastRetryWidth, scenario.label).not.toBe(firstRetryWidth);
      expect(lastRetryWidth, scenario.label).not.toBe(260);
      expect(
        resolveNativeColumnInspector({
          tabActive: true,
          tabVisited: true,
          columnSupported: scenario.layout.columnSupported,
          visible: scenario.layout.visible,
          collapsed: afterLastRetry.collapsed,
          sheetOpen: false,
          awaitingCollapseHide: afterLastRetry.awaitingCollapseHide,
          content: agentContent,
          retainedContent: afterLastRetry.retainedContent,
        }),
        scenario.label,
      ).toEqual({ visible: false, content: agentContent });

      // Thread switch during the hide keeps the outgoing thread's pane frozen rather than swapping in the new thread.
      const duringThreadSwitch = syncNativeInspectorCollapseState(afterLastRetry, {
        tabActive: true,
        ...scenario.layout,
        content: otherThreadContent,
      });
      expect(duringThreadSwitch.retainedContent, scenario.label).toBe(agentContent);
      expect(
        resolveNativeColumnInspector({
          tabActive: true,
          tabVisited: true,
          columnSupported: scenario.layout.columnSupported,
          visible: scenario.layout.visible,
          collapsed: duringThreadSwitch.collapsed,
          sheetOpen: false,
          awaitingCollapseHide: duringThreadSwitch.awaitingCollapseHide,
          content: otherThreadContent,
          retainedContent: duringThreadSwitch.retainedContent,
        }),
        scenario.label,
      ).toEqual({ visible: false, content: agentContent });

      // Late native acknowledgement (onInspectorHide) clears the retained pane and restores exact width.
      const hiddenLate = handleNativeInspectorHidden(duringThreadSwitch);
      expect(hiddenLate.awaitingCollapseHide, scenario.label).toBe(false);
      expect(hiddenLate.retainedContent, scenario.label).toBeUndefined();
      expect(hiddenLate.hideRevision, scenario.label).toBe(0);
      expect(
        nativeInspectorWidthForSplitHost(260, {
          visible: false,
          hideRevision: hiddenLate.hideRevision,
        }),
        scenario.label,
      ).toBe(260);
      expect(
        resolveNativeColumnInspector({
          tabActive: true,
          tabVisited: true,
          columnSupported: scenario.layout.columnSupported,
          visible: scenario.layout.visible,
          collapsed: hiddenLate.collapsed,
          sheetOpen: false,
          awaitingCollapseHide: hiddenLate.awaitingCollapseHide,
          content: otherThreadContent,
          retainedContent: hiddenLate.retainedContent,
        }),
        scenario.label,
      ).toEqual({ visible: false, content: undefined });
    }
  });

  it("handles onCollapse arriving before metrics, immediate folded sheet open, and re-unfolding", () => {
    let state = createNativeInspectorCollapseState(true);
    state = syncNativeInspectorCollapseState(state, {
      tabActive: true,
      usesSplitView: true,
      columnSupported: true,
      visible: true,
      sheetOpen: false,
      content: agentContent,
    });

    // Native onCollapse arrives before T3LayoutMetricsView reports compact width.
    state = handleNativeSplitCollapse(state, agentContent);
    expect(state.collapsed).toBe(true);
    expect(state.awaitingCollapseHide).toBe(true);
    expect(state.retainedContent).toBe(agentContent);
    expect(state.hideRevision).toBe(1);

    // Next render before metrics arrive still hides the inspector immediately and keeps the outgoing pane frozen across a thread switch.
    const syncedBeforeMetrics = syncNativeInspectorCollapseState(state, {
      tabActive: true,
      usesSplitView: true,
      columnSupported: true,
      visible: true,
      sheetOpen: false,
      content: otherThreadContent,
    });
    expect(syncedBeforeMetrics).toBe(state);
    expect(
      resolveNativeColumnInspector({
        tabActive: true,
        tabVisited: true,
        columnSupported: true,
        visible: true,
        collapsed: syncedBeforeMetrics.collapsed,
        sheetOpen: false,
        awaitingCollapseHide: syncedBeforeMetrics.awaitingCollapseHide,
        content: otherThreadContent,
        retainedContent: syncedBeforeMetrics.retainedContent,
      }),
    ).toEqual({ visible: false, content: agentContent });

    // If the user opens the folded sheet while awaitingCollapseHide, the column drops content at once so only one surface mounts.
    const withSheetOpening = syncNativeInspectorCollapseState(state, {
      tabActive: true,
      usesSplitView: false,
      columnSupported: false,
      visible: false,
      sheetOpen: true,
      content: agentContent,
    });
    expect(withSheetOpening.awaitingCollapseHide).toBe(false);
    expect(withSheetOpening.retainedContent).toBeUndefined();
    expect(
      resolveNativeColumnInspector({
        tabActive: true,
        tabVisited: true,
        columnSupported: false,
        visible: false,
        collapsed: withSheetOpening.collapsed,
        sheetOpen: true,
        awaitingCollapseHide: withSheetOpening.awaitingCollapseHide,
        content: agentContent,
        retainedContent: withSheetOpening.retainedContent,
      }),
    ).toEqual({ visible: false, content: undefined });

    // Unfolding resets collapse state and exact width cleanly.
    const expanded = handleNativeSplitExpand(state);
    expect(expanded.collapsed).toBe(false);
    expect(expanded.awaitingCollapseHide).toBe(false);
    expect(expanded.retainedContent).toBeUndefined();
    expect(expanded.hideRevision).toBe(0);
    expect(nativeInspectorWidthForSplitHost(380, { visible: true, hideRevision: 0 })).toBe(380);
  });
});
