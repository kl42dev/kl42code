import { useEffect, useState, type ReactNode } from "react";

export interface InspectorPane {
  readonly key: string;
  readonly render: () => ReactNode;
  /** Opening one of these panes soon mounts the others too, so switching between them is instant. */
  readonly prewarm?: boolean;
  /** Renders only inside a side column; never opens the narrow inspector sheet. */
  readonly columnOnly?: boolean;
}

/** What a route shows in the workspace's inspector: its panes and the one on screen. */
export interface InspectorContent {
  readonly panes: ReadonlyArray<InspectorPane>;
  readonly active: string;
  /** A failed pane renders again when one of these changes. */
  readonly resetKeys?: ReadonlyArray<unknown>;
}

function activeInspectorPane(content: InspectorContent | undefined): InspectorPane | undefined {
  return content?.panes.find((pane) => pane.key === content.active);
}

export function hasActiveInspectorPane(content: InspectorContent | undefined): boolean {
  return activeInspectorPane(content) !== undefined;
}

/**
 * Clears the narrow-sheet route once a side column is available, so widening from a sheet into a
 * column and later folding back closes the inspector consistently instead of reopening a stale sheet.
 */
export function nextInspectorSheetRoute(input: {
  readonly currentRoute: string | null;
  readonly columnSupported: boolean;
}): string | null {
  return input.columnSupported ? null : input.currentRoute;
}

/**
 * Only opens the narrow inspector sheet when the layout has no column, the top workspace route
 * requested it, and the registered inspector actually supplies a sheet-capable active pane.
 */
export function resolveInspectorSheetOpen(input: {
  readonly columnSupported: boolean;
  readonly workspacePage: boolean;
  readonly sheetRoute: string | null;
  readonly inspectorActive: boolean;
  readonly inspectorRouteKey: string | undefined;
  readonly content: InspectorContent | undefined;
}): boolean {
  const activePane = activeInspectorPane(input.content);
  return (
    !input.columnSupported &&
    !input.workspacePage &&
    input.sheetRoute !== null &&
    input.inspectorActive &&
    input.inspectorRouteKey === input.sheetRoute &&
    activePane !== undefined &&
    activePane.columnOnly !== true
  );
}

export interface NativeInspectorCollapseState {
  readonly usesSplitView: boolean;
  readonly collapsed: boolean;
  readonly wasVisible: boolean;
  readonly awaitingCollapseHide: boolean;
  readonly retainedContent: InspectorContent | undefined;
  readonly hideRevision: number;
}

export function createNativeInspectorCollapseState(
  usesSplitView: boolean,
): NativeInspectorCollapseState {
  return {
    usesSplitView,
    collapsed: !usesSplitView,
    wasVisible: false,
    awaitingCollapseHide: false,
    retainedContent: undefined,
    hideRevision: 0,
  };
}

function sameNativeInspectorCollapseState(
  left: NativeInspectorCollapseState,
  right: NativeInspectorCollapseState,
): boolean {
  return (
    left.usesSplitView === right.usesSplitView &&
    left.collapsed === right.collapsed &&
    left.wasVisible === right.wasVisible &&
    left.awaitingCollapseHide === right.awaitingCollapseHide &&
    left.retainedContent === right.retainedContent &&
    left.hideRevision === right.hideRevision
  );
}

/**
 * Tracks when a visible native split inspector collapses out of column mode so UIKit's collapsed
 * inspector presentation is explicitly hidden after collapse settles rather than emptied in place.
 * The outgoing pane stays frozen in `retainedContent` until native reports hidden, the host
 * releases it after its hide retries, the split expands again, or the narrow sheet opens.
 */
export function syncNativeInspectorCollapseState(
  state: NativeInspectorCollapseState,
  input: {
    readonly tabActive: boolean;
    readonly usesSplitView: boolean;
    readonly columnSupported: boolean;
    readonly visible: boolean;
    readonly sheetOpen: boolean;
    readonly content: InspectorContent | undefined;
  },
): NativeInspectorCollapseState {
  const collapsed =
    state.usesSplitView !== input.usesSplitView ? !input.usesSplitView : state.collapsed;
  const hasPane = hasActiveInspectorPane(input.content);
  const activeVisible =
    input.tabActive && input.columnSupported && input.visible && !collapsed && hasPane;

  let next: NativeInspectorCollapseState;
  if (activeVisible) {
    next = {
      usesSplitView: input.usesSplitView,
      collapsed,
      wasVisible: true,
      awaitingCollapseHide: false,
      retainedContent: undefined,
      hideRevision: 0,
    };
  } else if (!input.tabActive || input.sheetOpen) {
    next = {
      usesSplitView: input.usesSplitView,
      collapsed,
      wasVisible: false,
      awaitingCollapseHide: false,
      retainedContent: undefined,
      hideRevision: 0,
    };
  } else if (state.wasVisible && (!input.columnSupported || collapsed)) {
    next = {
      usesSplitView: input.usesSplitView,
      collapsed,
      wasVisible: false,
      awaitingCollapseHide: hasPane,
      retainedContent: hasPane ? input.content : undefined,
      hideRevision: hasPane ? state.hideRevision : 0,
    };
  } else if (state.wasVisible || (input.usesSplitView && !collapsed && input.columnSupported)) {
    next = {
      usesSplitView: input.usesSplitView,
      collapsed,
      wasVisible: false,
      awaitingCollapseHide: false,
      retainedContent: undefined,
      hideRevision: 0,
    };
  } else {
    next = {
      ...state,
      usesSplitView: input.usesSplitView,
      collapsed,
    };
  }

  return sameNativeInspectorCollapseState(state, next) ? state : next;
}

export function handleNativeSplitCollapse(
  state: NativeInspectorCollapseState,
  content?: InspectorContent | undefined,
): NativeInspectorCollapseState {
  const retainedContent = state.awaitingCollapseHide
    ? state.retainedContent
    : state.wasVisible && hasActiveInspectorPane(content)
      ? content
      : undefined;
  const needsHide = retainedContent !== undefined;
  const next: NativeInspectorCollapseState = {
    ...state,
    collapsed: true,
    wasVisible: false,
    awaitingCollapseHide: needsHide,
    retainedContent,
    hideRevision: needsHide ? state.hideRevision + 1 : state.hideRevision,
  };
  return sameNativeInspectorCollapseState(state, next) ? state : next;
}

export function handleNativeSplitExpand(
  state: NativeInspectorCollapseState,
): NativeInspectorCollapseState {
  const next: NativeInspectorCollapseState = {
    ...state,
    collapsed: false,
    awaitingCollapseHide: false,
    retainedContent: undefined,
    hideRevision: 0,
  };
  return sameNativeInspectorCollapseState(state, next) ? state : next;
}

export function handleNativeInspectorHidden(
  state: NativeInspectorCollapseState,
): NativeInspectorCollapseState {
  if (
    !state.awaitingCollapseHide &&
    state.retainedContent === undefined &&
    state.hideRevision === 0
  )
    return state;
  return {
    ...state,
    awaitingCollapseHide: false,
    retainedContent: undefined,
    hideRevision: 0,
  };
}

/** Asks the native split host to hide again without ever dropping the retained outgoing pane. */
export function retryNativeInspectorCollapseHide(
  state: NativeInspectorCollapseState,
): NativeInspectorCollapseState {
  if (!state.awaitingCollapseHide) return state;
  return { ...state, hideRevision: state.hideRevision + 1 };
}

export function resolveNativeColumnInspector(input: {
  readonly tabActive: boolean;
  /** False for a tab slot that exists only for its header and has never been on screen. */
  readonly tabVisited: boolean;
  readonly columnSupported: boolean;
  readonly visible: boolean;
  readonly collapsed: boolean;
  readonly sheetOpen: boolean;
  readonly awaitingCollapseHide: boolean;
  readonly content: InspectorContent | undefined;
  readonly retainedContent?: InspectorContent | undefined;
}): {
  readonly visible: boolean;
  readonly content: InspectorContent | undefined;
} {
  if (!input.tabActive) {
    // A hidden tab's split host never shows its inspector, so a collapse has nothing of it to
    // present; a visited tab keeps its panes mounted while columns exist so their state survives
    // the tab switch.
    const mounted =
      input.tabVisited &&
      input.columnSupported &&
      !input.collapsed &&
      hasActiveInspectorPane(input.content);
    return { visible: false, content: mounted ? input.content : undefined };
  }
  if (input.awaitingCollapseHide && !input.sheetOpen) {
    const outgoing = "retainedContent" in input ? input.retainedContent : input.content;
    return {
      visible: false,
      content: hasActiveInspectorPane(outgoing) ? outgoing : undefined,
    };
  }
  const hasPane = hasActiveInspectorPane(input.content);
  const visible = input.columnSupported && input.visible && !input.collapsed && hasPane;
  if (input.columnSupported) {
    return { visible, content: hasPane ? input.content : undefined };
  }
  return {
    visible: false,
    content: undefined,
  };
}

/**
 * RNSSplitHostComponentView only re-runs toggleSplitViewInspector when an appearance prop changes.
 * Nudging the unused collapsed inspector column metrics by 0.01pt forces a post-collapse hide call
 * without affecting expanded layout or failing min/max width validation.
 */
export function nativeInspectorWidthForSplitHost(
  inspectorWidth: number,
  input: { readonly visible: boolean; readonly hideRevision: number },
): number {
  if (input.visible || input.hideRevision <= 0) return inspectorWidth;
  return inspectorWidth + (input.hideRevision % 2 === 1 ? 0.01 : 0.02);
}

const PREWARM_DELAY_MS = 350;

/**
 * The panes to keep mounted: every pane opened since the inspector appeared, plus prewarmed ones.
 * A mounted pane keeps its state and scroll position while another is on screen.
 */
export function useMountedInspectorPanes(content: InspectorContent | undefined) {
  const [opened, setOpened] = useState<ReadonlySet<string>>(() => new Set());
  const active = content?.active;
  const prewarms = content?.panes.filter((pane) => pane.prewarm) ?? [];
  const prewarmSignature = prewarms.some((pane) => pane.key === active)
    ? prewarms.map((pane) => pane.key).join("\n")
    : "";

  if (active !== undefined && !opened.has(active)) {
    setOpened(new Set([...opened, active]));
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- prewarms the other panes on a timer after one opens
  useEffect(() => {
    if (prewarmSignature === "") return;
    const timeout = setTimeout(() => {
      setOpened((current) => {
        const keys = prewarmSignature.split("\n");
        return keys.every((key) => current.has(key)) ? current : new Set([...current, ...keys]);
      });
    }, PREWARM_DELAY_MS);
    return () => clearTimeout(timeout);
  }, [prewarmSignature]);

  return content?.panes.filter((pane) => opened.has(pane.key)) ?? [];
}
