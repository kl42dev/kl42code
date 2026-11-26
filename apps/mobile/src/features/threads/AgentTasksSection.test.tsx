import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  initialThreadTasksState,
  reduceThreadTasks,
  reduceThreadTasksFixture as reduceFixture,
  selectThreadTasks,
  threadTaskSelectionPendingKey,
  type ThreadTaskActionFeedback,
  type ThreadTasksState,
} from "@t3tools/client-runtime/state/thread-tasks";
import {
  threadTasksFixtures,
  threadTaskStopReceiptFixtures,
} from "@t3tools/client-runtime/state/thread-tasks-fixtures";
import type { AgentPanel } from "@t3tools/client-runtime/state/threads";
import {
  EnvironmentId,
  NodeId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
  type ServerConfig,
  type ThreadTasksFrameV1,
  type ThreadTasksRowV1,
  type ThreadTaskStopPageV1,
  type ThreadTaskStopSummaryV1,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { Atom, AtomRegistry } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const reduceThreadTasksFixture = (
  fixture: Parameters<typeof reduceFixture>[0],
  connectionId?: string,
) => reduceFixture(fixture, connectionId, "test-session-access");

const { renderSlot, mocks } = vi.hoisted(() => ({
  renderSlot: ({ children }: { children?: ReactNode }) => children,
  mocks: {
    navigate: vi.fn(),
    dispatch: vi.fn(),
    openThread: vi.fn(),
    openLinkedThreadRead: vi.fn(),
    requestPendingFocus: vi.fn(),
    startScheduleById: vi.fn(),
    connectLinked: vi.fn(),
    applyTaskAction: vi.fn(),
    retryTasks: vi.fn(),
    exhausted: false,
    canAct: true,
    canEditSchedule: true,
    readAccess: {
      readable: true,
      accessKey: "test-session-access" as string | null,
      actionsSupported: true,
    },
    ownConnectedEnvironments: new Set<string>(),
    linkedPeerLabels: new Map<string, string>(),
    pending: false,
    feedback: null as ThreadTaskActionFeedback | null,
    receiptPages: [] as Array<unknown>,
    activeReceiptQueries: [] as Array<unknown>,
    receiptResponse: null as ThreadTaskStopPageV1 | null,
    receiptResponseByOperation: null as ReadonlyMap<string, ThreadTaskStopPageV1> | null,
    receiptResponseResolver: null as
      | ((atom: { page?: unknown; revision?: number }) => ThreadTaskStopPageV1 | null)
      | null,
    inspectedSubagentIds: [] as Array<string>,
    directTasksRenderCount: 0,
    linkedTasksRenderCount: 0,
    legendListWindowSize: Infinity,
    legendListMountedKeys: null as ReadonlySet<string> | null,
    legendListMountCount: 0,
    clockSubCount: 0,
    capabilities: { repositoryIdentity: false, threadStop: true } as Record<string, boolean>,
    platformOS: "ios" as "ios" | "android",
    screenReaderEnabled: false,
    screenReaderListeners: new Set<(enabled: boolean) => void>(),
    announceForAccessibility: vi.fn(),
    setAccessibilityFocus: vi.fn(),
    pendingByKey: new Set<string>(),
  },
}));

const directStateAtom = Atom.make<ThreadTasksState>(initialThreadTasksState).pipe(Atom.keepAlive);
const linkedStateAtom = Atom.make<ThreadTasksState>(initialThreadTasksState).pipe(Atom.keepAlive);
const directPanelAtom = Atom.make<AgentPanel | null>(null).pipe(Atom.keepAlive);
const linkedPanelAtom = Atom.make<AgentPanel | null>(null).pipe(Atom.keepAlive);
const feedbackByKeyAtom = Atom.make<ReadonlyMap<string, ThreadTaskActionFeedback>>(new Map()).pipe(
  Atom.keepAlive,
);
const canEditScheduleAtom = Atom.make(true).pipe(Atom.keepAlive);
const clockNowAtom = Atom.make<number>(Date.UTC(2026, 0, 1, 10, 5, 0)).pipe(Atom.keepAlive);

vi.mock("react-native", () => ({
  Platform: {
    get OS() {
      return mocks.platformOS;
    },
  },
  AccessibilityInfo: {
    announceForAccessibility: (message: string) => mocks.announceForAccessibility(message),
    setAccessibilityFocus: (tag: number) => mocks.setAccessibilityFocus(tag),
    isScreenReaderEnabled: () => Promise.resolve(mocks.screenReaderEnabled),
    addEventListener: (_event: string, listener: (enabled: boolean) => void) => {
      mocks.screenReaderListeners.add(listener);
      return { remove: () => mocks.screenReaderListeners.delete(listener) };
    },
  },
  View: ({
    children,
    ref,
    accessibilityRole,
  }: {
    children?: ReactNode;
    ref?: React.Ref<HTMLDivElement>;
    accessibilityRole?: string;
  }) =>
    ref !== undefined || accessibilityRole === "header" ? (
      <div ref={ref} tabIndex={-1} data-a11y-role={accessibilityRole}>
        {children}
      </div>
    ) : (
      children
    ),
  ScrollView: renderSlot,
  useWindowDimensions: () => ({ width: 390, height: 844, fontScale: 1 }),
  Pressable: ({
    children,
    ref,
    onPress,
    onFocus,
    onBlur,
    disabled,
    accessibilityLabel,
    className,
  }: {
    children?: ReactNode;
    ref?: React.Ref<HTMLButtonElement>;
    onPress?: () => void;
    onFocus?: () => void;
    onBlur?: () => void;
    disabled?: boolean;
    accessibilityLabel?: string;
    className?: string;
  }) => (
    <button
      ref={ref}
      aria-label={accessibilityLabel}
      disabled={disabled}
      data-class={className}
      onClick={onPress}
      onFocus={onFocus}
      onBlur={onBlur}
    >
      {children}
    </button>
  ),
}));
vi.mock("@react-navigation/native", () => ({
  StackActions: { push: (name: string, params: unknown) => ({ type: "PUSH", name, params }) },
  useNavigation: () => ({ navigate: mocks.navigate, dispatch: mocks.dispatch }),
}));
vi.mock("../../components/ui/AppBar", () => ({ AppBar: () => null }));
vi.mock("../../components/ui/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({
    children,
    accessibilityLiveRegion,
  }: {
    children?: ReactNode;
    accessibilityLiveRegion?: string;
  }) =>
    accessibilityLiveRegion === undefined ? (
      children
    ) : (
      <span data-live-region={accessibilityLiveRegion}>{children}</span>
    ),
}));
vi.mock("../../components/ui/ScreenScrollView", () => ({ ScreenScrollView: renderSlot }));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn(), confirm: vi.fn() }));
vi.mock("../../components/ui/IconButton", () => ({
  IconButton: ({
    accessibilityLabel,
    onPress,
  }: {
    accessibilityLabel: string;
    onPress: () => void;
  }) => (
    <button aria-label={accessibilityLabel} onClick={onPress}>
      {accessibilityLabel}
    </button>
  ),
}));
vi.mock("../../components/ui/Button", () => ({
  Button: ({
    label,
    disabled,
    onPress,
  }: {
    label: string;
    disabled?: boolean;
    onPress: () => void;
  }) => (
    <button disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../../lib/clock", () => ({ useDeadlinePassed: () => false }));
vi.mock("../../lib/copyTextWithHaptic", () => ({ tryCopyTextWithHaptic: async () => true }));
vi.mock("@legendapp/list/react-native", () => ({
  LegendList: <T,>(props: {
    readonly data: ReadonlyArray<T>;
    readonly keyExtractor: (item: T, index: number) => string;
    readonly renderItem: (input: { item: T; index: number }) => ReactNode;
    readonly ListEmptyComponent?: ReactNode;
    readonly ListFooterComponent?: ReactNode;
  }) => {
    mocks.legendListMountCount += 1;
    const mountedKeys = mocks.legendListMountedKeys;
    const windowed =
      mountedKeys === null
        ? props.data.slice(0, mocks.legendListWindowSize)
        : props.data.filter((item, index) => mountedKeys.has(props.keyExtractor(item, index)));
    return (
      <div data-testid="legend-list" data-total={props.data.length} data-mounted={windowed.length}>
        {props.data.length === 0
          ? props.ListEmptyComponent
          : windowed.map((item, index) => (
              <div key={props.keyExtractor(item, index)} data-testid="legend-list-item">
                {props.renderItem({ item, index })}
              </div>
            ))}
        {props.ListFooterComponent}
      </div>
    );
  },
}));
vi.mock("./use-visible-second-clock", () => ({
  useVisibleSecondClock: (enabled: boolean) => {
    if (enabled) mocks.clockSubCount += 1;
    const now = useAtomValue(clockNowAtom);
    return enabled ? now : Date.UTC(2026, 0, 1, 10, 5, 0);
  },
}));
vi.mock("./useOpenLinkedThread", () => ({
  useOpenLinkedThread: () => mocks.openThread,
  useOpenLinkedThreadRead: () => mocks.openLinkedThreadRead,
}));
vi.mock("./threadMessageJump", () => ({ requestThreadMessageJump: vi.fn() }));
vi.mock("./threadRequestFocus", () => ({
  requestThreadPendingRequestFocus: mocks.requestPendingFocus,
}));
vi.mock("../../state/environments", () => ({
  useEnvironments: () => ({
    presentationById: new Map(
      [...mocks.ownConnectedEnvironments].map((id) => [id, { connection: { phase: "connected" } }]),
    ),
  }),
}));
vi.mock("../../state/peerLinks", () => ({
  useLinkedEnvironments: () => new Map(mocks.linkedPeerLabels),
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    upsertScheduledTask: {
      permissionAtom: () => canEditScheduleAtom,
    },
  },
}));
vi.mock("../layout/workspace-inspector-sheet", async () => {
  const { createContext } = await import("react");
  return {
    InspectorSheetContext: createContext<((then?: () => void) => void) | null>(null),
  };
});
vi.mock("../settings/scheduled-task-editor-state", () => ({
  startScheduledTaskEditorById: mocks.startScheduleById,
}));
vi.mock("./NativeChildWorkSheet", () => ({
  NativeChildWorkSheet: ({ subagentId, onClose }: { subagentId?: string; onClose: () => void }) => {
    if (subagentId) mocks.inspectedSubagentIds.push(subagentId);
    return (
      <div data-testid="native-child-sheet">
        Inspecting {subagentId}
        <button onClick={onClose}>Close inspect</button>
      </div>
    );
  },
}));
vi.mock("../../state/entities", () => ({
  useEnvironmentServerConfig: () => ({
    environment: { label: "Local Mac", capabilities: mocks.capabilities },
  }),
}));
vi.mock("../../state/use-remote-environment-registry", () => ({
  useSavedRemoteConnection: () => ({ environmentLabel: "Local Mac" }),
}));
vi.mock("../../state/linkedThread", () => ({
  useConnectLinkedEnvironment: () => ({
    state: { phase: "idle" },
    connect: mocks.connectLinked,
  }),
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (atom: { page?: unknown; revision?: number } | null) => {
    mocks.activeReceiptQueries.push(atom ?? null);
    if (atom !== null) mocks.receiptPages.push(atom.page);
    const opId =
      atom !== null &&
      typeof atom.page === "object" &&
      atom.page !== null &&
      "kind" in atom.page &&
      (atom.page as { kind?: unknown }).kind === "targets" &&
      "operationId" in atom.page
        ? String((atom.page as { operationId?: unknown }).operationId)
        : null;
    const data =
      atom === null
        ? null
        : mocks.receiptResponseResolver !== null
          ? mocks.receiptResponseResolver(atom)
          : opId !== null && mocks.receiptResponseByOperation?.has(opId)
            ? (mocks.receiptResponseByOperation.get(opId) ?? null)
            : mocks.receiptResponse;
    return {
      data,
      error: null,
      isPending: false,
      refresh: vi.fn(),
    };
  },
}));
vi.mock("../../state/threadTasks", () => ({
  threadTasksEnvironment: {
    receiptPage: (input: { input: { page: unknown }; revision?: number }) => ({
      page: input.input.page,
      revision: input.revision,
    }),
  },
  useDirectThreadTasks: (target: unknown) => {
    const state = useAtomValue(directStateAtom);
    if (target !== null) mocks.directTasksRenderCount += 1;
    const effective = target === null ? initialThreadTasksState : state;
    return {
      state: effective,
      view: selectThreadTasks(effective),
      exhausted: mocks.exhausted,
      retry: mocks.retryTasks,
    };
  },
  useLinkedThreadTasks: (target: unknown) => {
    const state = useAtomValue(linkedStateAtom);
    if (target !== null) mocks.linkedTasksRenderCount += 1;
    const effective = target === null ? initialThreadTasksState : state;
    return {
      state: effective,
      view: selectThreadTasks(effective),
      exhausted: mocks.exhausted,
      retry: mocks.retryTasks,
    };
  },
  useThreadTaskActionPermission: () => mocks.canAct,
  useThreadTasksReadAccess: () => mocks.readAccess,
  useThreadTaskActionPending: (key: string | null) =>
    mocks.pending || (key !== null && mocks.pendingByKey.has(key)),
  useThreadTaskActionFeedback: (key: string | null, authorityKey?: string | null) => {
    const byKey = useAtomValue(feedbackByKeyAtom);
    return key === null || authorityKey === null ? null : (byKey.get(key) ?? mocks.feedback);
  },
  useApplyThreadTaskAction:
    () =>
    async (input: {
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly selection: Parameters<typeof threadTaskSelectionPendingKey>[2];
    }) => {
      const result = (await mocks.applyTaskAction(input)) as
        | { readonly kind: "receipt"; readonly receipt: ThreadTaskStopSummaryV1 }
        | { readonly kind: string }
        | undefined;
      if (result?.kind === "receipt" && "receipt" in result) {
        const key = threadTaskSelectionPendingKey(
          input.environmentId,
          input.threadId,
          input.selection,
        );
        const current = registry.get(feedbackByKeyAtom);
        if (!current.has(key)) {
          const next = new Map(current);
          next.set(key, {
            kind: "receipt",
            receipt: result.receipt,
            selection: input.selection,
          });
          registry.set(feedbackByKeyAtom, next);
        }
      }
      return result;
    },
}));
const inspectorConfig = Atom.make<ServerConfig | null>({
  environment: { capabilities: { threadTasksV1: true, peerThreadTasksRelayV1: true } },
} as ServerConfig);
vi.mock("../../state/session", () => ({
  environmentSession: { initialConfigValueAtom: () => inspectorConfig },
}));
vi.mock("./ContextPolicySection", () => ({ MobileContextPolicySection: () => null }));
vi.mock("./AgentToolsSection", () => ({ AgentToolsSection: () => null }));
vi.mock("./agentPanel.logic", () => ({
  useMobileAgentPanel: () => ({
    panel: useAtomValue(directPanelAtom),
    compactTarget: null,
    toolsTarget: { kind: "self" },
  }),
  useLinkedAgentPanel: () => ({ panel: useAtomValue(linkedPanelAtom) }),
  useDirectThreadTools: () => ({ state: { status: "collapsed" }, refresh: () => {} }),
  useMobileContextPolicyActions: () => ({ canEdit: false, savePolicy: async () => ({ ok: true }) }),
}));

import { InspectorSheetContext } from "../layout/workspace-inspector-sheet";
import { AgentInspector, LinkedAgentInspector } from "./AgentInspector";
import { AgentTasksSection } from "./AgentTasksSection";

let root: Root;
let container: HTMLDivElement;
let registry: AtomRegistry.AtomRegistry;

function buttonByLabel(pattern: string | RegExp) {
  return Array.from(container.querySelectorAll("button")).find((el) => {
    const text = el.getAttribute("aria-label") ?? el.textContent ?? "";
    return typeof pattern === "string"
      ? text === pattern || el.textContent === pattern
      : pattern.test(text);
  });
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  registry = AtomRegistry.make();
  registry.set(directStateAtom, reduceThreadTasksFixture(threadTasksFixtures.local));
  registry.set(linkedStateAtom, reduceThreadTasksFixture(threadTasksFixtures.linked));
  registry.set(directPanelAtom, null);
  registry.set(linkedPanelAtom, null);
  registry.set(feedbackByKeyAtom, new Map());
  registry.set(canEditScheduleAtom, true);
  registry.set(clockNowAtom, Date.UTC(2026, 0, 1, 10, 5, 0));
  mocks.navigate.mockReset();
  mocks.dispatch.mockReset();
  mocks.openThread.mockReset();
  mocks.openLinkedThreadRead.mockReset();
  mocks.requestPendingFocus.mockReset();
  mocks.startScheduleById.mockReset();
  mocks.connectLinked.mockReset();
  mocks.applyTaskAction.mockReset();
  mocks.applyTaskAction.mockResolvedValue({ kind: "skipped" });
  mocks.retryTasks.mockReset();
  mocks.exhausted = false;
  mocks.canAct = true;
  mocks.canEditSchedule = true;
  mocks.readAccess = {
    readable: true,
    accessKey: "test-session-access",
    actionsSupported: true,
  };
  mocks.ownConnectedEnvironments.clear();
  mocks.linkedPeerLabels.clear();
  mocks.pending = false;
  mocks.pendingByKey.clear();
  mocks.screenReaderEnabled = false;
  mocks.screenReaderListeners.clear();
  mocks.feedback = null;
  mocks.receiptPages.length = 0;
  mocks.activeReceiptQueries.length = 0;
  mocks.receiptResponse = null;
  mocks.receiptResponseByOperation = null;
  mocks.receiptResponseResolver = null;
  mocks.inspectedSubagentIds.length = 0;
  mocks.directTasksRenderCount = 0;
  mocks.linkedTasksRenderCount = 0;
  mocks.legendListWindowSize = Infinity;
  mocks.legendListMountedKeys = null;
  mocks.legendListMountCount = 0;
  mocks.clockSubCount = 0;
  mocks.capabilities = {
    repositoryIdentity: false,
    threadStop: true,
    scheduledTaskThreadModes: true,
  };
  mocks.platformOS = "ios";
  mocks.announceForAccessibility.mockReset();
  mocks.setAccessibilityFocus.mockReset();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  registry.dispose();
});

describe("AgentTasksSection fixtures and interactions", () => {
  it("renders local fixture rows, hold Stop all, OMP inspection (actionable + read-only), schedule edit, and receipt paging", async () => {
    const closeSheet = vi.fn((then?: () => void) => then?.());
    act(() =>
      root.render(
        <RegistryContext.Provider value={registry}>
          <InspectorSheetContext value={closeSheet}>
            <AgentTasksSection
              mode="direct"
              environmentId={threadTasksFixtures.local.owner.environmentId}
              threadId={threadTasksFixtures.local.owner.threadId}
            />
          </InspectorSheetContext>
        </RegistryContext.Provider>,
      ),
    );

    expect(container.textContent).toContain("Tasks");
    expect(container.textContent).toContain("14");
    expect(container.textContent).toContain(
      "Waiting messages and queued scheduled runs are held without deleting them; automatic wakes are removed.",
    );
    expect(container.textContent).toContain("3 items are not included in Stop all.");
    expect(container.textContent).toContain("Starting scheduled run…");
    expect(container.textContent).toContain(
      "Stopping this subagent also disposes its nested work.",
    );
    expect(container.textContent).toContain("Use Stop thread in the composer");

    // Stop all dispatches immediately with captured actionSetStamp (no confirm).
    await act(async () => buttonByLabel("Stop all")!.click());
    expect(mocks.applyTaskAction).toHaveBeenCalledWith({
      environmentId: threadTasksFixtures.local.owner.environmentId,
      threadId: threadTasksFixtures.local.owner.threadId,
      expectedAccessKey: "test-session-access",
      selection: expect.objectContaining({ kind: "all" }),
    });

    // Read-only OMP child exposes Inspect without an exact Stop button.
    expect(buttonByLabel("Inspect OMP child for inspection")).toBeDefined();
    expect(buttonByLabel("Stop OMP child for inspection")).toBeUndefined();
    act(() => buttonByLabel("Inspect OMP child for inspection")!.click());
    expect(mocks.inspectedSubagentIds).toEqual([NodeId.make("omp-read-only-child")]);
    act(() => buttonByLabel("Close inspect")!.click());

    // Bound schedule Edit dismisses inspector sheet and starts exact destination editor.
    act(() => buttonByLabel("Edit schedule Daily review")!.click());
    expect(closeSheet).toHaveBeenCalledTimes(1);
    expect(mocks.startScheduleById).toHaveBeenCalledExactlyOnceWith({
      environmentId: threadTasksFixtures.local.owner.environmentId,
      environmentLabel: "Local Mac",
      scheduleId: ScheduledTaskId.make("schedule"),
    });
    expect(mocks.navigate).toHaveBeenCalledWith("SettingsScheduledTaskEdit");

    // Recent stops disclosure reads history and expands target breakdown via direct receiptPage.
    mocks.receiptResponse = threadTaskStopReceiptFixtures.targets;
    act(() => buttonByLabel("Recent stops")!.click());
    expect(container.textContent).toContain("1 target changed or was refused");
    act(() => buttonByLabel(/Stop all: 1 target changed/)!.click());
    expect(mocks.receiptPages).toContainEqual(expect.objectContaining({ kind: "targets" }));
    expect(container.textContent).toContain("Changed before stop could run");
  });

  it("keeps linked and Team Host viewer cuts read-only without OMP inspection or Stop actions", () => {
    act(() =>
      root.render(
        <RegistryContext.Provider value={registry}>
          <AgentTasksSection
            mode="linked"
            viaEnvironmentId={EnvironmentId.make("env-via")}
            environmentId={threadTasksFixtures.linked.owner.environmentId}
            threadId={threadTasksFixtures.linked.owner.threadId}
            environmentLabel="Remote Mac"
          />
        </RegistryContext.Provider>,
      ),
    );
    expect(container.textContent).toContain("Read-only view of work on Remote Mac.");
    expect(container.textContent).not.toContain("stop or manage");
    expect(buttonByLabel("Connect to Remote Mac to manage work")).toBeDefined();
    expect(buttonByLabel("Stop all")).toBeUndefined();
    expect(buttonByLabel("Inspect OMP child for inspection")).toBeUndefined();
    expect(buttonByLabel("Inspect OMP native child")).toBeUndefined();

    // Team Host viewer cut also exposes no Stop all, no row Stop, and no OMP Inspect.
    act(() => {
      registry.set(directStateAtom, reduceThreadTasksFixture(threadTasksFixtures.teamHostViewer));
      root.render(
        <RegistryContext.Provider value={registry}>
          <AgentTasksSection
            mode="direct"
            environmentId={threadTasksFixtures.teamHostViewer.owner.environmentId}
            threadId={threadTasksFixtures.teamHostViewer.owner.threadId}
          />
        </RegistryContext.Provider>,
      );
    });
    expect(buttonByLabel("Stop all")).toBeUndefined();
    expect(buttonByLabel("Inspect OMP child for inspection")).toBeUndefined();
    expect(container.textContent).toContain("Schedules · This connection cannot read Tasks here.");
  });

  it("renders idle empty state, older-server unsupported state, and suspends controls while stale", () => {
    registry.set(directStateAtom, reduceThreadTasksFixture(threadTasksFixtures.idle));
    act(() =>
      root.render(
        <RegistryContext.Provider value={registry}>
          <AgentTasksSection
            mode="direct"
            environmentId={threadTasksFixtures.idle.owner.environmentId}
            threadId={threadTasksFixtures.idle.owner.threadId}
          />
        </RegistryContext.Provider>,
      ),
    );
    expect(container.textContent).toContain("No running or waiting work.");
    expect(buttonByLabel("Stop all")).toBeUndefined();

    // When action capability is off, idle cuts hide Recent stops, and cuts with live receipts
    // show live summaries with no paging controls and zero receiptPage requests.
    mocks.readAccess = {
      readable: true,
      accessKey: "test-session-access",
      actionsSupported: false,
    };
    act(() =>
      root.render(
        <RegistryContext.Provider value={registry}>
          <AgentTasksSection
            mode="direct"
            environmentId={threadTasksFixtures.idle.owner.environmentId}
            threadId={threadTasksFixtures.idle.owner.threadId}
          />
        </RegistryContext.Provider>,
      ),
    );
    expect(buttonByLabel("Recent stops")).toBeUndefined();
    mocks.receiptPages.length = 0;
    act(() => registry.set(directStateAtom, reduceThreadTasksFixture(threadTasksFixtures.local)));
    expect(buttonByLabel("Recent stops")).toBeDefined();
    act(() => buttonByLabel("Recent stops")!.click());
    expect(container.textContent).toContain("1 target changed or was refused");
    expect(buttonByLabel("Load earlier stops")).toBeUndefined();
    expect(buttonByLabel(/Stop all: 1 target changed/)).toBeUndefined();
    expect(mocks.receiptPages).toEqual([]);
    mocks.readAccess = {
      readable: true,
      accessKey: "test-session-access",
      actionsSupported: true,
    };

    // Stale offline cut retains rows, suspends controls, and mentions paused actions only when action-capable.
    const localReady = reduceThreadTasksFixture(threadTasksFixtures.local);
    const staleOffline = reduceThreadTasks(localReady, {
      kind: "unavailable",
      connectionId: "fixture",
      reason: "offline",
    });
    act(() => registry.set(directStateAtom, staleOffline));
    expect(container.textContent).toContain(
      "Reconnecting… Actions are paused until Tasks refreshes.",
    );
    expect(buttonByLabel("Stop all")).toBeUndefined();
    expect(buttonByLabel("Stop OMP native child")).toBeUndefined();

    mocks.readAccess = {
      readable: true,
      accessKey: "test-session-access",
      actionsSupported: false,
    };
    act(() =>
      root.render(
        <RegistryContext.Provider value={registry}>
          <AgentTasksSection
            mode="direct"
            environmentId={threadTasksFixtures.local.owner.environmentId}
            threadId={threadTasksFixtures.local.owner.threadId}
          />
        </RegistryContext.Provider>,
      ),
    );
    expect(container.textContent).toContain("Showing last complete list while reconnecting.");
    expect(container.textContent).not.toMatch(/actions are paused/i);

    // Read-only native row (or missing action permission) hides the nested-work stop disposal note.
    const readOnlyNativeCut = reduceThreadTasksFixture({
      ...threadTasksFixtures.local,
      frames: threadTasksFixtures.local.frames.map((frame) =>
        frame.kind !== "rows"
          ? frame
          : {
              ...frame,
              entries: frame.entries.map((entry) =>
                entry.kind === "row" && entry.row.kind === "native"
                  ? {
                      ...entry,
                      row: {
                        ...entry.row,
                        disposesNestedWork: true as const,
                        control: { kind: "readOnly" as const, reason: "read_only" as const },
                      },
                    }
                  : entry,
              ),
            },
      ),
    });
    mocks.readAccess = {
      readable: true,
      accessKey: "test-session-access",
      actionsSupported: true,
    };
    act(() => registry.set(directStateAtom, readOnlyNativeCut));
    expect(container.textContent).not.toContain(
      "Stopping this subagent also disposes its nested work.",
    );
    mocks.canAct = false;
    act(() => registry.set(directStateAtom, localReady));
    expect(container.textContent).not.toContain(
      "Stopping this subagent also disposes its nested work.",
    );
    mocks.canAct = true;

    // Older server without Tasks capability renders clear unsupported notice.
    const unsupported = reduceThreadTasks(
      reduceThreadTasks(initialThreadTasksState, {
        kind: "connect",
        connectionId: "old",
        owner: threadTasksFixtures.local.owner,
        mode: "direct",
        retainCut: false,
      }),
      { kind: "unavailable", connectionId: "old", reason: "unsupported" },
    );
    act(() => registry.set(directStateAtom, unsupported));
    expect(container.textContent).toContain("Tasks requires a newer server.");
  });

  it("clears loaded receipt pages, expanded target queries, disclosure, and local feedback on read-authority loss or session change", async () => {
    const owner = threadTasksFixtures.local.owner;
    mocks.feedback = { kind: "error", reason: "unavailable" };
    act(() =>
      root.render(
        <RegistryContext.Provider value={registry}>
          <AgentTasksSection
            mode="direct"
            environmentId={owner.environmentId}
            threadId={owner.threadId}
          />
        </RegistryContext.Provider>,
      ),
    );

    // Submit Stop all so lastStopAllKey is populated, then open Recent stops, page history, and expand a receipt.
    await act(async () => buttonByLabel("Stop all")!.click());
    expect(container.textContent).toContain("The destination is temporarily unavailable.");

    mocks.receiptResponseResolver = (atom) =>
      (atom.page as { kind?: string } | undefined)?.kind === "history"
        ? threadTaskStopReceiptFixtures.history
        : threadTaskStopReceiptFixtures.targets;
    act(() => buttonByLabel("Recent stops")!.click());
    act(() => buttonByLabel("Load earlier stops")!.click());
    act(() => buttonByLabel("Load earlier stops")!.click());
    act(() => buttonByLabel(/Stop all: 1 target changed/)!.click());
    expect(container.textContent).toContain("Changed before stop could run");

    // Revoke read authority: cut clears via permission_denied.
    mocks.activeReceiptQueries.length = 0;
    const denied = reduceThreadTasks(registry.get(directStateAtom), {
      kind: "unavailable",
      connectionId: "fixture",
      reason: "permission_denied",
    });
    act(() => registry.set(directStateAtom, denied));

    expect({
      oldReceiptStillVisible: container.textContent?.includes("1 target changed or was refused"),
      oldTargetStillVisible: container.textContent?.includes("Changed before stop could run"),
      oldTargetQueryStillMounted: mocks.activeReceiptQueries.some(
        (entry) =>
          entry !== null &&
          typeof entry === "object" &&
          typeof (entry as { page?: { kind?: string } }).page === "object" &&
          (entry as { page?: { kind?: string } }).page?.kind === "targets",
      ),
      disclosureStillVisible: buttonByLabel("Recent stops") !== undefined,
      localStopAllFeedbackStillVisible: container.textContent?.includes(
        "The destination is temporarily unavailable.",
      ),
    }).toEqual({
      oldReceiptStillVisible: false,
      oldTargetStillVisible: false,
      oldTargetQueryStillMounted: false,
      disclosureStillVisible: false,
      localStopAllFeedbackStillVisible: false,
    });

    // Owner cut with ownerAvailability !== "complete" keeps Recent stops disclosure unavailable.
    const ownerDeniedCut = reduceThreadTasks(
      reduceThreadTasks(
        reduceThreadTasks(initialThreadTasksState, {
          kind: "connect",
          connectionId: "session-2",
          owner,
          mode: "direct",
        }),
        {
          kind: "frame",
          connectionId: "session-2",
          frame: {
            version: 1,
            epoch: "b3b295b8-ed9c-4fda-a43d-dd447a8665d0",
            revision: 1,
            kind: "reset",
            ownerAvailability: "permission_denied",
            totalCount: 0,
          },
        },
      ),
      {
        kind: "frame",
        connectionId: "session-2",
        frame: {
          version: 1,
          epoch: "b3b295b8-ed9c-4fda-a43d-dd447a8665d0",
          revision: 1,
          kind: "ready",
          totalCount: 0,
          finalChunkIndex: null,
        },
      },
    );
    act(() => registry.set(directStateAtom, ownerDeniedCut));
    expect(buttonByLabel("Recent stops")).toBeUndefined();

    // Reconnecting on a new session identity resets any previously opened disclosure.
    act(() =>
      registry.set(
        directStateAtom,
        reduceThreadTasksFixture(threadTasksFixtures.local, "session-3"),
      ),
    );
    expect(container.textContent).not.toContain("Changed before stop could run");
    act(() => buttonByLabel("Recent stops")!.click());
    mocks.receiptResponse = threadTaskStopReceiptFixtures.targets;
    act(() => buttonByLabel(/Stop all: 1 target changed/)!.click());
    expect(container.textContent).toContain("Changed before stop could run");

    // Switching to another session identity ("session-4") collapses disclosure and unmounts target query.
    mocks.activeReceiptQueries.length = 0;
    act(() =>
      registry.set(
        directStateAtom,
        reduceThreadTasksFixture(threadTasksFixtures.local, "session-4"),
      ),
    );
    expect(container.textContent).not.toContain("Changed before stop could run");
    expect(mocks.activeReceiptQueries.filter((entry) => entry !== null)).toEqual([]);
  });

  it("replays ambiguous requests by requestId and retries definite failures against original generation even after generation B arrives", async () => {
    const owner = threadTasksFixtures.local.owner;
    const initialState = reduceThreadTasksFixture(threadTasksFixtures.local);
    const queuedRowA = selectThreadTasks(initialState).rows.find(
      (row) => row.kind === "queue" && row.control.kind === "row",
    );
    expect(queuedRowA?.control.kind).toBe("row");
    if (!queuedRowA || queuedRowA.control.kind !== "row") throw new Error("missing queued row");
    const selectionA = queuedRowA.control;
    const keyA = threadTaskSelectionPendingKey(owner.environmentId, owner.threadId, selectionA);
    const requestIdA = "11111111-1111-4111-8111-111111111111";

    // Build a later cut where the same row has a newer generation B.
    const selectionB = {
      ...selectionA,
      expectedGeneration: "b".repeat(64),
    };
    const nextFrames = threadTasksFixtures.local.frames.map((frame) => {
      if (frame.kind !== "rows") return frame;
      return {
        ...frame,
        entries: frame.entries.map((entry) =>
          entry.kind === "row" && entry.row.key === queuedRowA.key
            ? { ...entry, row: { ...entry.row, control: selectionB } }
            : entry,
        ),
      };
    });
    const nextStateB = reduceThreadTasksFixture(
      { ...threadTasksFixtures.local, frames: nextFrames },
      "fixture",
    );

    // 1. Ambiguous lost transport reply on generation A, followed by generation B arriving.
    registry.set(
      feedbackByKeyAtom,
      new Map([
        [
          keyA,
          {
            kind: "ambiguous",
            request: {
              environmentId: owner.environmentId,
              threadId: owner.threadId,
              selection: selectionA,
              requestId: requestIdA as never,
            },
            reason: "unavailable",
          } as ThreadTaskActionFeedback,
        ],
      ]),
    );

    act(() =>
      root.render(
        <RegistryContext.Provider value={registry}>
          <AgentTasksSection
            mode="direct"
            environmentId={owner.environmentId}
            threadId={owner.threadId}
          />
        </RegistryContext.Provider>,
      ),
    );

    const queuedTitle = queuedRowA.title ?? "Scheduled message";
    const removeLabel = `Remove ${queuedTitle}`;
    await act(async () => buttonByLabel(removeLabel)!.click());
    mocks.applyTaskAction.mockClear();

    // Generation B arrives before the user taps Try again.
    act(() => registry.set(directStateAtom, nextStateB));
    const retryButton = buttonByLabel(`Try again for ${queuedTitle}`);
    expect(retryButton).toBeDefined();
    await act(async () => retryButton!.click());
    expect(mocks.applyTaskAction).toHaveBeenCalledWith({
      environmentId: owner.environmentId,
      threadId: owner.threadId,
      expectedAccessKey: "test-session-access",
      selection: selectionA,
      requestId: requestIdA,
    });

    // 2. Definite retryable failure on generation A: Try again uses a new requestId with generation A (not B).
    mocks.applyTaskAction.mockClear();
    act(() =>
      registry.set(
        feedbackByKeyAtom,
        new Map([
          [
            keyA,
            {
              kind: "error",
              reason: "unavailable",
              retryable: true,
              selection: selectionA,
            } as ThreadTaskActionFeedback,
          ],
        ]),
      ),
    );
    await act(async () => buttonByLabel(`Try again for ${queuedTitle}`)!.click());
    expect(mocks.applyTaskAction).toHaveBeenCalledWith({
      environmentId: owner.environmentId,
      threadId: owner.threadId,
      expectedAccessKey: "test-session-access",
      selection: selectionA,
    });

    // 3. Definite stale refusal hides Try again; pressing main Remove uses the new generation B.
    mocks.applyTaskAction.mockClear();
    act(() =>
      registry.set(
        feedbackByKeyAtom,
        new Map([
          [
            keyA,
            {
              kind: "receipt",
              receipt: threadTaskStopReceiptFixtures.history.receipts[0]!,
              selection: selectionA,
            } as ThreadTaskActionFeedback,
          ],
        ]),
      ),
    );
    expect(buttonByLabel(`Try again for ${queuedTitle}`)).toBeUndefined();
    await act(async () => buttonByLabel(removeLabel)!.click());
    expect(mocks.applyTaskAction).toHaveBeenCalledWith({
      environmentId: owner.environmentId,
      threadId: owner.threadId,
      expectedAccessKey: "test-session-access",
      selection: selectionB,
    });
  });

  it("windows a large mixed cut and receipt list and ticks only visible timestamp leaves", () => {
    const owner = threadTasksFixtures.local.owner;
    const epoch = "c3b295b8-ed9c-4fda-a43d-dd447a8665d0";
    // Build 50 mixed rows: first 5 have startedAt, remaining 45 do not; plus 25 receipts.
    const entries: Array<
      | { readonly kind: "row"; readonly row: any }
      | { readonly kind: "receipt"; readonly receipt: any }
    > = [];
    const baseReceipt = threadTaskStopReceiptFixtures.history.receipts[0]!;
    for (let i = 0; i < 50; i += 1) {
      const hex = i.toString(16).padStart(64, "0");
      entries.push({
        kind: "row",
        row: {
          key: hex,
          kind: "tool",
          tool: "tool",
          status: "running",
          title: `Large task ${i}`,
          ...(i < 4 ? { startedAt: baseReceipt.requestedAt } : {}),
          control: { kind: "readOnly", reason: "provider_unsupported" },
        },
      });
    }
    for (let i = 0; i < 25; i += 1) {
      entries.push({
        kind: "receipt",
        receipt: {
          ...baseReceipt,
          operationId: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
        },
      });
    }
    const largeState = reduceThreadTasksFixture({
      owner,
      mode: "direct",
      frames: [
        {
          version: 1,
          epoch,
          revision: 1,
          kind: "reset",
          ownerAvailability: "complete",
          totalCount: 50,
        },
        {
          version: 1,
          epoch,
          revision: 1,
          kind: "rows",
          index: 0,
          entries: entries as never,
        },
        {
          version: 1,
          epoch,
          revision: 1,
          kind: "ready",
          totalCount: 50,
          finalChunkIndex: 0,
        },
      ],
    });

    mocks.legendListWindowSize = 10;
    registry.set(directStateAtom, largeState);
    act(() =>
      root.render(
        <RegistryContext.Provider value={registry}>
          <AgentTasksSection
            mode="direct"
            environmentId={owner.environmentId}
            threadId={owner.threadId}
          />
        </RegistryContext.Provider>,
      ),
    );

    // Inventory list is windowed via LegendList: only 10 of 50 rows mounted.
    const lists = Array.from(container.querySelectorAll('[data-testid="legend-list"]'));
    expect(lists.length).toBeGreaterThanOrEqual(1);
    expect(lists[0]!.getAttribute("data-total")).toBe("50");
    expect(lists[0]!.getAttribute("data-mounted")).toBe("10");

    // Only the 4 mounted rows with startedAt subscribe to the second clock (not all 10, not AgentTasksSection).
    expect(mocks.clockSubCount).toBe(4);
    const sectionRendersBeforeTick = mocks.directTasksRenderCount;
    mocks.clockSubCount = 0;

    // A second tick updates ONLY the 4 visible timestamp leaves, with 0 AgentTasksSection re-renders.
    act(() => registry.set(clockNowAtom, Date.UTC(2026, 0, 1, 10, 5, 1)));
    expect(mocks.directTasksRenderCount).toBe(sectionRendersBeforeTick);
    expect(mocks.clockSubCount).toBe(4);

    // Recent stops receipt list is also windowed via LegendList: only 10 of 25 receipts mounted.
    act(() => buttonByLabel("Recent stops")!.click());
    const listsAfterReceipts = Array.from(
      container.querySelectorAll('[data-testid="legend-list"]'),
    );
    expect(
      listsAfterReceipts.some(
        (el) => el.getAttribute("data-total") === "25" && el.getAttribute("data-mounted") === "10",
      ),
    ).toBe(true);
  });

  it("refreshes expanded receipt targets on revision change and updates immediate feedback from newer receipts including vanished rows", async () => {
    const owner = threadTasksFixtures.local.owner;
    const baseReceipt = threadTaskStopReceiptFixtures.history.receipts[0]!;
    const queuedRow = selectThreadTasks(
      reduceThreadTasksFixture(threadTasksFixtures.local),
    ).rows.find((row) => row.kind === "queue" && row.control.kind === "row")!;
    expect(queuedRow.control.kind).toBe("row");

    // 1. Expand a receipt at revision 1, then advance the cut's receipt to revision 2.
    mocks.receiptResponse = threadTaskStopReceiptFixtures.targets;
    act(() =>
      root.render(
        <RegistryContext.Provider value={registry}>
          <AgentTasksSection
            mode="direct"
            environmentId={owner.environmentId}
            threadId={owner.threadId}
          />
        </RegistryContext.Provider>,
      ),
    );

    // Pre-press Stop all note includes target classes and complete hold policy.
    expect(container.textContent).toContain("Waiting messages and queued scheduled runs are held");
    expect(container.textContent).toContain("automatic wakes are removed");

    act(() => buttonByLabel("Recent stops")!.click());
    act(() => buttonByLabel(/Stop all: 1 target changed/)!.click());
    expect(container.textContent).toContain("Changed before stop could run");

    // Now the cut delivers revision 2 of the same receipt with confirmed disposition.
    const rev2Receipt = {
      ...baseReceipt,
      revision: baseReceipt.revision + 1,
      settled: true,
      totals: {
        accepted: 0,
        outstanding: 0,
        confirmed: 1,
        ended: 0,
        refused: 0,
        unsupported: 0,
        failed: 0,
      },
    };
    const rev2Targets: ThreadTaskStopPageV1 = {
      version: 1,
      kind: "targets",
      operationId: baseReceipt.operationId,
      revision: rev2Receipt.revision,
      targets: [
        {
          ordinal: 0,
          rowKey: queuedRow.key,
          action: "holdQueued",
          outcome: { state: "confirmed", disposition: "held" },
        },
      ],
    };
    mocks.receiptResponse = rev2Targets;
    mocks.activeReceiptQueries.length = 0;

    const rev2Frames = threadTasksFixtures.local.frames.map((frame) => {
      if (frame.kind !== "rows") return frame;
      return {
        ...frame,
        entries: frame.entries.map((entry) =>
          entry.kind === "receipt" && entry.receipt.operationId === baseReceipt.operationId
            ? { ...entry, receipt: rev2Receipt }
            : entry,
        ),
      };
    });
    act(() =>
      registry.set(
        directStateAtom,
        reduceThreadTasksFixture({ ...threadTasksFixtures.local, frames: rev2Frames }, "fixture"),
      ),
    );
    // Expanded receipt query must include the new revision and display the refreshed target disposition.
    expect(
      mocks.activeReceiptQueries.some(
        (entry) =>
          entry !== null &&
          typeof entry === "object" &&
          (entry as { revision?: number }).revision === rev2Receipt.revision,
      ),
    ).toBe(true);
    expect(container.textContent).toContain("Queue paused");
    expect(container.textContent).not.toContain("Changed before stop could run");

    // 2. Submit a row action, then the row vanishes while its receipt settles with a typed disposition.
    const opId = "22222222-2222-4222-8222-222222222222" as never;
    const initialRowReceipt = {
      ...baseReceipt,
      operationId: opId,
      revision: 1,
      selectionKind: "row" as const,
      settled: false,
      totals: {
        accepted: 1,
        outstanding: 0,
        confirmed: 0,
        ended: 0,
        refused: 0,
        unsupported: 0,
        failed: 0,
      },
    };
    mocks.applyTaskAction.mockResolvedValue({ kind: "receipt", receipt: initialRowReceipt });
    await act(async () => buttonByLabel("Remove Scheduled message")!.click());

    // Row disappears from the cut, while cut receives settled revision 2 receipt + target page shows "Removed".
    const settledRowReceipt = {
      ...initialRowReceipt,
      revision: 2,
      settled: true,
      totals: {
        accepted: 0,
        outstanding: 0,
        confirmed: 1,
        ended: 0,
        refused: 0,
        unsupported: 0,
        failed: 0,
      },
    };
    mocks.receiptResponse = {
      version: 1,
      kind: "targets",
      operationId: opId,
      revision: 2,
      targets: [
        {
          ordinal: 0,
          rowKey: queuedRow.key,
          action: "removeQueued",
          outcome: { state: "confirmed", disposition: "removed" },
        },
      ],
    };
    const vanishedFrames = threadTasksFixtures.local.frames.map((frame) => {
      if (frame.kind === "reset" || frame.kind === "ready") {
        return { ...frame, totalCount: frame.totalCount - 1 };
      }
      if (frame.kind !== "rows") return frame;
      const filtered = frame.entries.filter(
        (entry) => !(entry.kind === "row" && entry.row.key === queuedRow.key),
      );
      return {
        ...frame,
        entries: [...filtered, { kind: "receipt" as const, receipt: settledRowReceipt }],
      };
    });
    act(() =>
      registry.set(
        directStateAtom,
        reduceThreadTasksFixture(
          { ...threadTasksFixtures.local, frames: vanishedFrames },
          "fixture",
        ),
      ),
    );
    // Even after the row vanishes, immediate feedback updates to the settled typed disposition ("Removed").
    expect(container.textContent).toContain("Removed");
  });

  it("uses authorized linked/pairing child navigation, gates schedule Edit on grant and capability, and routes named requests from sheet and wide pane", () => {
    const owner = threadTasksFixtures.local.owner;
    const viaEnv = EnvironmentId.make("env-via");
    const remoteOwner = threadTasksFixtures.linked.owner;
    const unpairedEnv = EnvironmentId.make("env-unpaired");
    const epoch = "d3b295b8-ed9c-4fda-a43d-dd447a8665d0";
    const reqId = RuntimeRequestId.make("approval-42");

    // 1. Linked Tasks child navigation: child on linked owner opens read-only via intermediary, never direct openThread;
    //    unpaired remote child offers Connect (ConnectionsNew) rather than unavailable direct thread.
    const linkedNavState = reduceThreadTasksFixture({
      owner: remoteOwner,
      mode: "linked",
      frames: [
        {
          version: 1,
          epoch,
          revision: 1,
          kind: "reset",
          ownerAvailability: "complete",
          totalCount: 2,
        },
        {
          version: 1,
          epoch,
          revision: 1,
          kind: "rows",
          index: 0,
          entries: [
            {
              kind: "row",
              row: {
                key: "1".repeat(64),
                kind: "child",
                status: "active",
                title: "Linked child",
                control: { kind: "readOnly", reason: "read_only" },
                navigation: {
                  kind: "thread",
                  environmentId: remoteOwner.environmentId,
                  threadId: ThreadId.make("child-on-remote"),
                },
              },
            },
            {
              kind: "row",
              row: {
                key: "2".repeat(64),
                kind: "child",
                status: "active",
                title: "Unpaired child",
                control: { kind: "readOnly", reason: "read_only" },
                navigation: {
                  kind: "thread",
                  environmentId: unpairedEnv,
                  threadId: ThreadId.make("child-unpaired"),
                },
              },
            },
          ],
        },
        {
          version: 1,
          epoch,
          revision: 1,
          kind: "ready",
          totalCount: 2,
          finalChunkIndex: 0,
        },
      ],
    });
    registry.set(linkedStateAtom, linkedNavState);
    act(() =>
      root.render(
        <RegistryContext.Provider value={registry}>
          <AgentTasksSection
            mode="linked"
            viaEnvironmentId={viaEnv}
            environmentId={remoteOwner.environmentId}
            threadId={remoteOwner.threadId}
            environmentLabel="Build host"
          />
        </RegistryContext.Provider>,
      ),
    );
    act(() => buttonByLabel("Open thread Linked child")!.click());
    expect(mocks.openThread).not.toHaveBeenCalled();
    expect(mocks.openLinkedThreadRead).toHaveBeenCalledExactlyOnceWith(
      {
        environmentId: remoteOwner.environmentId,
        threadId: ThreadId.make("child-on-remote"),
      },
      { viaEnvironmentId: viaEnv, label: "Build host" },
      "Linked child",
      { source: { environmentId: remoteOwner.environmentId, threadId: remoteOwner.threadId } },
    );

    act(() => buttonByLabel("Connect to open Unpaired child")!.click());
    expect(mocks.openThread).not.toHaveBeenCalled();
    expect(mocks.dispatch).toHaveBeenCalledWith({
      type: "PUSH",
      name: "ConnectionsNew",
      params: { linked: unpairedEnv },
    });

    // 2. Direct schedule Edit requires BOTH upsertScheduledTask grant AND scheduledTaskThreadModes capability.
    act(() => {
      registry.set(canEditScheduleAtom, false);
      root.render(
        <RegistryContext.Provider value={registry}>
          <AgentTasksSection
            mode="direct"
            environmentId={owner.environmentId}
            threadId={owner.threadId}
          />
        </RegistryContext.Provider>,
      );
    });
    expect(buttonByLabel("Edit schedule Daily review")).toBeUndefined();

    mocks.capabilities = {
      repositoryIdentity: false,
      threadStop: true,
      scheduledTaskThreadModes: false,
    };
    act(() => {
      registry.set(canEditScheduleAtom, true);
      root.render(
        <RegistryContext.Provider value={registry}>
          <AgentTasksSection
            mode="direct"
            environmentId={owner.environmentId}
            threadId={owner.threadId}
          />
        </RegistryContext.Provider>,
      );
    });
    expect(buttonByLabel("Edit schedule Daily review")).toBeUndefined();

    // 3. Direct request row exposes Respond in BOTH wide pane (no InspectorSheetContext) and folded sheet, targeting named requestId.
    const requestState = reduceThreadTasksFixture({
      owner,
      mode: "direct",
      frames: [
        {
          version: 1,
          epoch,
          revision: 1,
          kind: "reset",
          ownerAvailability: "complete",
          totalCount: 1,
        },
        {
          version: 1,
          epoch,
          revision: 1,
          kind: "rows",
          index: 0,
          entries: [
            {
              kind: "row",
              row: {
                key: "3".repeat(64),
                kind: "request",
                request: "approval",
                title: "Run tests",
                control: { kind: "readOnly", reason: "awaiting_input" },
                navigation: { kind: "request", requestId: reqId },
              },
            },
          ],
        },
        {
          version: 1,
          epoch,
          revision: 1,
          kind: "ready",
          totalCount: 1,
          finalChunkIndex: 0,
        },
      ],
    });
    // Unfolded wide pane (InspectorSheetContext = null)
    act(() => {
      registry.set(directStateAtom, requestState);
      root.render(
        <RegistryContext.Provider value={registry}>
          <AgentTasksSection
            mode="direct"
            environmentId={owner.environmentId}
            threadId={owner.threadId}
          />
        </RegistryContext.Provider>,
      );
    });
    const wideRespond = buttonByLabel("Return to Run tests");
    expect(wideRespond).toBeDefined();
    act(() => wideRespond!.click());
    expect(mocks.requestPendingFocus).toHaveBeenCalledWith(
      `${owner.environmentId}:${owner.threadId}`,
      reqId,
    );

    // Folded sheet (InspectorSheetContext provided): dismisses sheet AND targets named requestId.
    mocks.requestPendingFocus.mockClear();
    const closeSheet = vi.fn((then?: () => void) => then?.());
    act(() =>
      root.render(
        <RegistryContext.Provider value={registry}>
          <InspectorSheetContext value={closeSheet}>
            <AgentTasksSection
              mode="direct"
              environmentId={owner.environmentId}
              threadId={owner.threadId}
            />
          </InspectorSheetContext>
        </RegistryContext.Provider>,
      ),
    );
    act(() => buttonByLabel("Return to Run tests")!.click());
    expect(closeSheet).toHaveBeenCalledTimes(1);
    expect(mocks.requestPendingFocus).toHaveBeenCalledWith(
      `${owner.environmentId}:${owner.threadId}`,
      reqId,
    );
  });

  it("announces submitted Stop all, row, and vanished-row outcomes to VoiceOver on iOS and moves focus only when a focused row disappears", async () => {
    const owner = threadTasksFixtures.local.owner;
    const epoch = "a3b295b8-ed9c-4fda-a43d-dd447a8665d0";
    const keyA = "a".repeat(64);
    const keyB = "b".repeat(64);
    const keyC = "c".repeat(64);
    const makeRow = (key: string, title: string, ordinal: number): ThreadTasksRowV1 => ({
      key,
      kind: "queue",
      status: "waiting",
      origin: "human",
      ordinal,
      requestedAt: DateTime.makeUnsafe("2026-10-22T00:00:01.000Z"),
      title,
      control: {
        kind: "row",
        action: "removeQueued",
        locator: { kind: "run", runId: RunId.make(`run-${ordinal}`) },
        expectedGeneration: key,
      },
    });
    const makeCut = (rows: ReadonlyArray<ThreadTasksRowV1>, revision: number) => {
      const frames: Array<ThreadTasksFrameV1> = [
        {
          version: 1,
          epoch,
          revision,
          kind: "reset",
          ownerAvailability: "complete",
          totalCount: rows.length,
        },
      ];
      if (rows.length > 0) {
        frames.push({
          version: 1,
          epoch,
          revision,
          kind: "rows",
          index: 0,
          entries: rows.map((row) => ({ kind: "row" as const, row })),
        });
        frames.push({
          version: 1,
          epoch,
          revision,
          kind: "ready",
          totalCount: rows.length,
          finalChunkIndex: 0,
        });
      } else {
        frames.push({
          version: 1,
          epoch,
          revision,
          kind: "ready",
          totalCount: 0,
          finalChunkIndex: null,
        });
      }
      return reduceThreadTasksFixture({
        owner,
        mode: "direct",
        frames,
      });
    };

    // 1. Stop all announces its submitted outcome on iOS VoiceOver.
    const stopAllReceipt = threadTaskStopReceiptFixtures.history.receipts[0]!;
    mocks.applyTaskAction.mockImplementationOnce(async (input) => {
      const pendingKey = threadTaskSelectionPendingKey(
        input.environmentId,
        input.threadId,
        input.selection,
      );
      registry.set(
        feedbackByKeyAtom,
        new Map([[pendingKey, { kind: "receipt", receipt: stopAllReceipt }]]),
      );
      return { kind: "receipt", receipt: stopAllReceipt };
    });
    act(() =>
      root.render(
        <RegistryContext.Provider value={registry}>
          <AgentTasksSection
            mode="direct"
            environmentId={owner.environmentId}
            threadId={owner.threadId}
          />
        </RegistryContext.Provider>,
      ),
    );
    expect(mocks.announceForAccessibility).not.toHaveBeenCalled();

    await act(async () => buttonByLabel("Stop all")!.click());
    expect(mocks.announceForAccessibility).toHaveBeenCalledWith(expect.stringContaining("stopped"));

    // 2. Row action announces on iOS and keeps announcing when the row vanishes with typed disposition.
    mocks.announceForAccessibility.mockClear();
    const rowReceipt = {
      ...stopAllReceipt,
      operationId: "54b1a75a-b872-4f90-ad16-88773835ae6e",
      selectionKind: "row" as const,
      totals: {
        accepted: 0,
        outstanding: 0,
        confirmed: 1,
        ended: 0,
        refused: 0,
        unsupported: 0,
        failed: 0,
      },
    };
    mocks.applyTaskAction.mockImplementationOnce(async () => ({
      kind: "receipt",
      receipt: rowReceipt,
    }));
    act(() => {
      registry.set(
        directStateAtom,
        makeCut(
          [
            makeRow(keyA, "First task", 1),
            makeRow(keyB, "Second task", 2),
            makeRow(keyC, "Third task", 3),
          ],
          1,
        ),
      );
    });

    // Unfocused row removal MUST NOT steal focus.
    act(() => {
      registry.set(
        directStateAtom,
        makeCut([makeRow(keyA, "First task", 1), makeRow(keyC, "Third task", 3)], 2),
      );
    });
    expect(mocks.setAccessibilityFocus).not.toHaveBeenCalled();

    // Restore 3 rows, focus First task, then remove Third task -> focus stays untouched.
    act(() => {
      registry.set(
        directStateAtom,
        makeCut(
          [
            makeRow(keyA, "First task", 1),
            makeRow(keyB, "Second task", 2),
            makeRow(keyC, "Third task", 3),
          ],
          3,
        ),
      );
    });
    const firstBtn = buttonByLabel("Remove First task")!;
    act(() => firstBtn.focus());
    expect(document.activeElement).toBe(firstBtn);
    act(() => {
      registry.set(
        directStateAtom,
        makeCut([makeRow(keyA, "First task", 1), makeRow(keyB, "Second task", 2)], 4),
      );
    });
    expect(mocks.setAccessibilityFocus).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(firstBtn);

    // Focus Second task, press Remove (submits action), then remove Second task -> announces vanished outcome AND moves focus to nearest remaining row (First task).
    const secondBtn = buttonByLabel("Remove Second task")!;
    act(() => secondBtn.focus());
    await act(async () => secondBtn.click());
    act(() => {
      registry.set(directStateAtom, makeCut([makeRow(keyA, "First task", 1)], 5));
    });
    expect(mocks.announceForAccessibility).toHaveBeenCalledWith(
      expect.stringContaining("Second task"),
    );
    expect(document.activeElement).toBe(buttonByLabel("Remove First task"));

    // Focus last remaining row (First task) and remove it -> empty list falls back to Tasks heading.
    mocks.setAccessibilityFocus.mockClear();
    act(() => buttonByLabel("Remove First task")!.focus());
    act(() => {
      registry.set(directStateAtom, makeCut([], 6));
    });
    const heading = container.querySelector('[data-a11y-role="header"]');
    expect(heading).not.toBeNull();
    expect(document.activeElement).toBe(heading);
  });

  it("does not cross-wire B's retryable row outcome onto submission A, ignores non-retryable failed counts, and suspends Retry during partial transfer (P2-1)", async () => {
    const owner = threadTasksFixtures.local.owner;
    const initialState = reduceThreadTasksFixture(threadTasksFixtures.local);
    const queuedRowA = selectThreadTasks(initialState).rows.find(
      (row) => row.kind === "queue" && row.control.kind === "row",
    );
    if (!queuedRowA || queuedRowA.control.kind !== "row") throw new Error("missing queued row");
    const selectionA = queuedRowA.control;
    const keyA = threadTaskSelectionPendingKey(owner.environmentId, owner.threadId, selectionA);
    const opA = "aaaa1111-1111-4111-8111-111111111111";
    const opB = "bbbb2222-2222-4222-8222-222222222222";
    const nonRetryableFailedReceipt = {
      ...threadTaskStopReceiptFixtures.history.receipts[0]!,
      operationId: opA,
      selectionKind: "row" as const,
      totals: {
        accepted: 0,
        outstanding: 0,
        confirmed: 0,
        ended: 0,
        refused: 0,
        unsupported: 0,
        failed: 1,
      },
    };
    const selectionB = {
      ...selectionA,
      expectedGeneration: "b".repeat(64),
    };
    const stateBWithRetryableOpB = reduceThreadTasksFixture(
      {
        ...threadTasksFixtures.local,
        frames: threadTasksFixtures.local.frames.map((frame) => {
          if (frame.kind !== "rows") return frame;
          return {
            ...frame,
            entries: frame.entries.map((entry) =>
              entry.kind === "row" && entry.row.key === queuedRowA.key
                ? {
                    ...entry,
                    row: {
                      ...entry.row,
                      control: selectionB,
                      stop: {
                        operationId: opB as never,
                        outcome: {
                          state: "failed" as const,
                          reason: "execution_failed" as const,
                          retryable: true,
                        },
                      },
                    },
                  }
                : entry,
            ),
          };
        }),
      },
      "fixture",
    );

    mocks.applyTaskAction.mockImplementationOnce(async () => {
      registry.set(
        feedbackByKeyAtom,
        new Map([
          [
            keyA,
            {
              kind: "receipt",
              receipt: nonRetryableFailedReceipt,
              selection: selectionA,
            } as ThreadTaskActionFeedback,
          ],
        ]),
      );
      return { kind: "receipt", receipt: nonRetryableFailedReceipt };
    });

    act(() =>
      root.render(
        <RegistryContext.Provider value={registry}>
          <AgentTasksSection
            mode="direct"
            environmentId={owner.environmentId}
            threadId={owner.threadId}
          />
        </RegistryContext.Provider>,
      ),
    );

    const queuedTitle = queuedRowA.title ?? "Scheduled message";
    await act(async () => buttonByLabel(`Remove ${queuedTitle}`)!.click());

    // 1. Non-retryable failed receipt (no retryable target evidence) MUST NOT offer Retry.
    expect(buttonByLabel(`Try again for ${queuedTitle}`)).toBeUndefined();

    // 2. Generation B arrives with B's own retryable failure (opB): MUST NOT offer Retry targeting A!
    act(() => registry.set(directStateAtom, stateBWithRetryableOpB));
    const retryAfterB = buttonByLabel(`Try again for ${queuedTitle}`);
    if (retryAfterB !== undefined) {
      mocks.applyTaskAction.mockClear();
      await act(async () => retryAfterB.click());
      expect(mocks.applyTaskAction).not.toHaveBeenCalledWith(
        expect.objectContaining({ selection: selectionA }),
      );
    }

    // 3. During partial transfer (receiving with retained cut), BOTH row and Stop all Retry MUST be suspended.
    const stopAllAction = selectThreadTasks(initialState).stopAllAction!;
    const stopAllKey = threadTaskSelectionPendingKey(
      owner.environmentId,
      owner.threadId,
      stopAllAction.selection,
    );
    act(() => {
      registry.set(
        feedbackByKeyAtom,
        new Map([
          [
            keyA,
            {
              kind: "error",
              reason: "unavailable",
              retryable: true,
              selection: selectionA,
            } as ThreadTaskActionFeedback,
          ],
          [
            stopAllKey,
            {
              kind: "error",
              reason: "unavailable",
              retryable: true,
              selection: stopAllAction.selection,
            } as ThreadTaskActionFeedback,
          ],
        ]),
      );
      registry.set(directStateAtom, initialState);
    });
    expect(buttonByLabel(`Try again for ${queuedTitle}`)).toBeDefined();
    expect(buttonByLabel("Try Stop all again")).toBeDefined();

    const receivingPartial = reduceThreadTasks(initialState, {
      kind: "frame",
      connectionId: initialState.connectionId ?? "fixture",
      frame: {
        version: 1,
        epoch: initialState.cut!.epoch,
        revision: initialState.cut!.revision + 1,
        kind: "reset",
        ownerAvailability: "complete",
        totalCount: initialState.cut!.rows.size,
      },
    });
    act(() => registry.set(directStateAtom, receivingPartial));
    expect(buttonByLabel(`Try again for ${queuedTitle}`)).toBeUndefined();
    expect(buttonByLabel("Try Stop all again")).toBeUndefined();
  });

  it("isolates crossed Stop all A (held) and vanished Remove B (removed) target pages and ignores mismatched row.stop operationId (P2-2)", async () => {
    const owner = threadTasksFixtures.local.owner;
    const initialState = reduceThreadTasksFixture(threadTasksFixtures.local);
    const queuedRow = selectThreadTasks(initialState).rows.find(
      (row) => row.kind === "queue" && row.control.kind === "row",
    );
    if (!queuedRow || queuedRow.control.kind !== "row") throw new Error("missing queued row");
    const queuedTitle = queuedRow.title ?? "Scheduled message";
    const opA = "aaaa0000-1111-4111-8111-111111111111";
    const opB = "bbbb0000-2222-4222-8222-222222222222";
    const opC = "cccc0000-3333-4333-8333-333333333333";

    const stopAllReceiptA = {
      ...threadTaskStopReceiptFixtures.history.receipts[0]!,
      operationId: opA,
      revision: 1,
      selectionKind: "all" as const,
      settled: true,
      totals: {
        accepted: 0,
        outstanding: 0,
        confirmed: 1,
        ended: 0,
        refused: 0,
        unsupported: 0,
        failed: 0,
      },
    };
    const removeReceiptBRev1 = {
      ...stopAllReceiptA,
      operationId: opB,
      revision: 1,
      selectionKind: "row" as const,
      settled: false,
      totals: {
        accepted: 1,
        outstanding: 0,
        confirmed: 0,
        ended: 0,
        refused: 0,
        unsupported: 0,
        failed: 0,
      },
    };
    const removeReceiptBRev2 = {
      ...stopAllReceiptA,
      operationId: opB,
      revision: 2,
      selectionKind: "row" as const,
      settled: true,
    };

    const targetsByOp = new Map<string, ThreadTaskStopPageV1>([
      [
        opA,
        {
          version: 1,
          kind: "targets",
          operationId: opA,
          revision: 1,
          targets: [
            {
              ordinal: 0,
              rowKey: queuedRow.key,
              action: "removeQueued",
              expectedGeneration: queuedRow.control.expectedGeneration,
              outcome: { state: "confirmed", disposition: "held" },
            },
          ],
        },
      ],
      [
        opB,
        {
          version: 1,
          kind: "targets",
          operationId: opB,
          revision: 2,
          targets: [
            {
              ordinal: 0,
              rowKey: queuedRow.key,
              action: "removeQueued",
              expectedGeneration: queuedRow.control.expectedGeneration,
              outcome: { state: "confirmed", disposition: "removed" },
            },
          ],
        },
      ],
    ]);
    mocks.receiptResponseByOperation = targetsByOp;

    mocks.applyTaskAction
      .mockImplementationOnce(async (input) => {
        const key = threadTaskSelectionPendingKey(
          input.environmentId,
          input.threadId,
          input.selection,
        );
        registry.set(
          feedbackByKeyAtom,
          new Map([
            [key, { kind: "receipt", receipt: stopAllReceiptA, selection: input.selection }],
          ]),
        );
        return { kind: "receipt", receipt: stopAllReceiptA };
      })
      .mockImplementationOnce(async (input) => {
        const key = threadTaskSelectionPendingKey(
          input.environmentId,
          input.threadId,
          input.selection,
        );
        const next = new Map(registry.get(feedbackByKeyAtom));
        next.set(key, { kind: "receipt", receipt: removeReceiptBRev1, selection: input.selection });
        registry.set(feedbackByKeyAtom, next);
        return { kind: "receipt", receipt: removeReceiptBRev1 };
      });

    act(() =>
      root.render(
        <RegistryContext.Provider value={registry}>
          <AgentTasksSection
            mode="direct"
            environmentId={owner.environmentId}
            threadId={owner.threadId}
          />
        </RegistryContext.Provider>,
      ),
    );

    // 1. Submit Stop all A (1 held target -> "Queue paused").
    await act(async () => buttonByLabel("Stop all")!.click());
    expect(container.textContent).toContain("Queue paused");

    // 2. Submit Remove B (1 removed target) while A's feedback persists; update row with unrelated opC outcome first.
    mocks.announceForAccessibility.mockClear();
    await act(async () => buttonByLabel(`Remove ${queuedTitle}`)!.click());
    const stateWithOtherOpC = reduceThreadTasksFixture({
      ...threadTasksFixtures.local,
      frames: threadTasksFixtures.local.frames.map((frame) => {
        if (frame.kind !== "rows") return frame;
        return {
          ...frame,
          entries: frame.entries.map((entry) =>
            entry.kind === "row" && entry.row.key === queuedRow.key
              ? {
                  ...entry,
                  row: {
                    ...entry.row,
                    stop: {
                      operationId: opC as never,
                      outcome: { state: "refused" as const, reason: "policy_denied" as const },
                    },
                  },
                }
              : entry,
          ),
        };
      }),
    });
    act(() => registry.set(directStateAtom, stateWithOtherOpC));
    // Must NOT announce unrelated opC's refusal as opB!
    expect(mocks.announceForAccessibility).not.toHaveBeenCalledWith(
      expect.stringContaining("Not allowed"),
    );

    // 3. Now let row B vanish while Stop all A's held feedback persists: B MUST announce "Removed", NOT "Held"!
    mocks.announceForAccessibility.mockClear();
    const stateWithoutQueued = reduceThreadTasksFixture({
      ...threadTasksFixtures.local,
      frames: threadTasksFixtures.local.frames.map((frame) => {
        if (frame.kind === "reset") {
          return { ...frame, totalCount: frame.totalCount - 1 };
        }
        if (frame.kind === "ready") {
          return { ...frame, totalCount: frame.totalCount - 1 };
        }
        if (frame.kind !== "rows") return frame;
        return {
          ...frame,
          entries: [
            ...frame.entries.filter(
              (entry) => !(entry.kind === "row" && entry.row.key === queuedRow.key),
            ),
            { kind: "receipt" as const, receipt: removeReceiptBRev2 },
          ],
        };
      }),
    });
    act(() => registry.set(directStateAtom, stateWithoutQueued));
    expect(container.textContent).toContain(`${queuedTitle}: Removed`);
    expect(container.textContent).not.toContain(`${queuedTitle}: Queue paused`);
    expect(mocks.announceForAccessibility).toHaveBeenCalledWith(`${queuedTitle}: Removed`);
  });

  it("recovers focus to an actually mounted neighbor or heading at the virtualized window boundary and decouples touch press from focus (P2-6)", async () => {
    const owner = threadTasksFixtures.local.owner;
    const epoch = "b4c395b8-ed9c-4fda-a43d-dd447a8665d0";
    const keyA = "a".repeat(64);
    const keyB = "b".repeat(64);
    const keyC = "c".repeat(64);
    const makeRow = (key: string, title: string, ordinal: number): ThreadTasksRowV1 => ({
      key,
      kind: "queue",
      status: "waiting",
      origin: "human",
      ordinal,
      requestedAt: DateTime.makeUnsafe("2026-10-22T00:00:01.000Z"),
      title,
      control: {
        kind: "row",
        action: "removeQueued",
        locator: { kind: "run", runId: RunId.make(`run-p26-${ordinal}`) },
        expectedGeneration: key,
      },
    });
    const makeCut = (rows: ReadonlyArray<ThreadTasksRowV1>, revision: number) =>
      reduceThreadTasksFixture({
        owner,
        mode: "direct",
        frames: [
          {
            version: 1,
            epoch,
            revision,
            kind: "reset",
            ownerAvailability: "complete",
            totalCount: rows.length,
          },
          ...(rows.length > 0
            ? [
                {
                  version: 1 as const,
                  epoch,
                  revision,
                  kind: "rows" as const,
                  index: 0,
                  entries: rows.map((row) => ({ kind: "row" as const, row })),
                },
              ]
            : []),
          {
            version: 1,
            epoch,
            revision,
            kind: "ready",
            totalCount: rows.length,
            finalChunkIndex: rows.length > 0 ? 0 : null,
          },
        ],
      });

    // 1. Virtualized window mounts ONLY [keyA, keyB]; keyC is logical successor outside the window.
    mocks.legendListMountedKeys = new Set([keyA, keyB]);
    registry.set(
      directStateAtom,
      makeCut([makeRow(keyA, "Row A", 1), makeRow(keyB, "Row B", 2), makeRow(keyC, "Row C", 3)], 1),
    );
    act(() =>
      root.render(
        <RegistryContext.Provider value={registry}>
          <AgentTasksSection
            mode="direct"
            environmentId={owner.environmentId}
            threadId={owner.threadId}
          />
        </RegistryContext.Provider>,
      ),
    );
    // Focus Row B (at the bottom edge of the mounted window), then remove Row B while Row C stays unmounted.
    act(() => buttonByLabel("Remove Row B")!.focus());
    expect(document.activeElement).toBe(buttonByLabel("Remove Row B"));
    mocks.setAccessibilityFocus.mockClear();
    act(() => {
      registry.set(
        directStateAtom,
        makeCut([makeRow(keyA, "Row A", 1), makeRow(keyC, "Row C", 3)], 2),
      );
    });
    // Must pick actually mounted neighbor Row A rather than unmounted logical successor Row C.
    expect(document.activeElement).toBe(buttonByLabel("Remove Row A"));

    // 2. Now remove Row A while Row C is still outside the mounted window (0 mounted neighbors remain).
    mocks.setAccessibilityFocus.mockClear();
    act(() => {
      registry.set(directStateAtom, makeCut([makeRow(keyC, "Row C", 3)], 3));
    });
    // Must fall back to the Tasks heading rather than calling focusNativeElement(undefined).
    const heading = container.querySelector('[data-a11y-role="header"]');
    expect(heading).not.toBeNull();
    expect(document.activeElement).toBe(heading);

    // 3. Touch press (onPress without onFocus) MUST NOT record focus or trigger focus recovery on delayed removal.
    mocks.legendListMountedKeys = null;
    act(() => {
      registry.set(
        directStateAtom,
        makeCut([makeRow(keyA, "Row A", 1), makeRow(keyB, "Row B", 2)], 4),
      );
    });
    act(() => (document.activeElement as HTMLElement | null)?.blur());
    mocks.setAccessibilityFocus.mockClear();
    // Click (onPress) WITHOUT focusing the button first.
    await act(async () => buttonByLabel("Remove Row B")!.click());
    // Delayed removal of Row B MUST NOT move focus onto Row A or the heading.
    act(() => {
      registry.set(directStateAtom, makeCut([makeRow(keyA, "Row A", 1)], 5));
    });
    expect(mocks.setAccessibilityFocus).not.toHaveBeenCalled();
  });

  it("keeps unknown status over an unrelated row.stop and shows the reconciled receipt on a surviving row after session replacement", async () => {
    const owner = threadTasksFixtures.local.owner;
    const epoch = "a6d495b8-ed9c-4fda-a43d-dd447a8665d0";
    const rowKey = "1".repeat(64) as ThreadTasksRowV1["key"];
    const genA = "a".repeat(64);
    const opA = "55555555-5555-4555-8555-555555555554" as ThreadTaskStopSummaryV1["operationId"];
    const unrelatedOp =
      "55555555-5555-4555-8555-555555555599" as ThreadTaskStopSummaryV1["operationId"];
    const selectionA = {
      kind: "row" as const,
      action: "removeQueued" as const,
      locator: { kind: "run" as const, runId: RunId.make("run-q-1") },
      expectedGeneration: genA,
    };
    const makeRow = (stop?: ThreadTasksRowV1["stop"]): ThreadTasksRowV1 => ({
      key: rowKey,
      kind: "queue",
      status: "waiting",
      origin: "human",
      ordinal: 1,
      requestedAt: DateTime.makeUnsafe("2026-01-01T10:00:00.000Z"),
      title: "Queued work",
      ...(stop === undefined ? {} : { stop }),
      control: selectionA,
    });
    const makeCut = (
      accessKey: string,
      revision: number,
      row: ThreadTasksRowV1,
      receipts: ReadonlyArray<ThreadTaskStopSummaryV1> = [],
    ) =>
      reduceFixture(
        {
          owner,
          mode: "direct",
          frames: [
            {
              version: 1,
              epoch,
              revision,
              kind: "reset",
              ownerAvailability: "complete",
              totalCount: 1,
            },
            {
              version: 1,
              epoch,
              revision,
              kind: "rows",
              index: 0,
              entries: [
                { kind: "row", row },
                ...receipts.map((receipt) => ({ kind: "receipt" as const, receipt })),
              ],
            },
            { version: 1, epoch, revision, kind: "ready", totalCount: 1, finalChunkIndex: 0 },
          ],
        },
        `conn-${revision}`,
        accessKey,
      );

    mocks.readAccess = { readable: true, accessKey: "session-A", actionsSupported: true };
    const key = threadTaskSelectionPendingKey(owner.environmentId, owner.threadId, selectionA);
    act(() => {
      registry.set(directStateAtom, makeCut("session-A", 1, makeRow()));
      registry.set(feedbackByKeyAtom, new Map());
    });
    mocks.applyTaskAction.mockResolvedValueOnce({
      kind: "ambiguous",
      request: {
        environmentId: owner.environmentId,
        threadId: owner.threadId,
        selection: selectionA,
        requestId: opA,
        authorityKey: "session-A",
      },
      reason: "unavailable",
    });

    await act(async () => {
      root.render(
        <RegistryContext.Provider value={registry}>
          <AgentTasksSection
            mode="direct"
            environmentId={owner.environmentId}
            threadId={owner.threadId}
          />
        </RegistryContext.Provider>,
      );
    });
    await act(async () => buttonByLabel("Remove Queued work")!.click());

    // Step 1: Replacement session B shows unknown status and ignores an unrelated earlier row.stop.
    mocks.readAccess = { readable: true, accessKey: "session-B", actionsSupported: true };
    act(() => {
      registry.set(feedbackByKeyAtom, new Map([[key, { kind: "unknown", operationId: opA }]]));
      registry.set(
        directStateAtom,
        makeCut(
          "session-B",
          2,
          makeRow({
            operationId: unrelatedOp,
            outcome: { state: "refused", reason: "stale_generation" },
          }),
        ),
      );
    });
    expect(container.textContent).not.toContain("Changed before stop could run");
    expect(container.textContent).toContain("Status unknown");
    expect(container.textContent).not.toContain("reconnect");
    expect(buttonByLabel(/Try again/)).toBeUndefined();

    // Step 2: Same unknown status without row.stop stays non-actionable.
    act(() => {
      registry.set(directStateAtom, makeCut("session-B", 2, makeRow()));
    });
    expect(container.textContent).toContain("Status unknown");
    expect(container.textContent).not.toContain("reconnect");
    expect(buttonByLabel(/Try again/)).toBeUndefined();

    // Step 3: Session B cut publishes opA's receipt and reconciles the unknown entry on the surviving row.
    const reconciledReceipt: ThreadTaskStopSummaryV1 = {
      operationId: opA,
      revision: 3,
      selectionKind: "row",
      settled: true,
      requestedAt: DateTime.makeUnsafe("2026-01-01T10:00:00.000Z"),
      totals: {
        accepted: 0,
        outstanding: 0,
        confirmed: 0,
        ended: 1,
        refused: 0,
        unsupported: 0,
        failed: 0,
      },
    };
    act(() => {
      registry.set(feedbackByKeyAtom, new Map());
      registry.set(directStateAtom, makeCut("session-B", 3, makeRow(), [reconciledReceipt]));
    });
    expect(container.textContent).toContain("1 target already ended");
  });
});

function makeAgentPanel(tokens: number, environment: string): AgentPanel {
  return {
    session: {
      title: "Streaming thread",
      projectPath: "/repo",
      environment,
      instanceId: ProviderInstanceId.make("codex"),
      providerName: "Codex",
      account: { kind: "unknown" },
      limits: undefined,
      status: { kind: "known", value: "active" },
      backgroundWork: { kind: "known", value: 1 },
      model: { kind: "known", value: "GPT-5.4" },
      options: [],
      nativeSessionId: { kind: "known", value: "sess-1" },
      selection: null,
      recovery: null,
    },
    context: {
      window: {
        kind: "known",
        value: {
          usedTokens: tokens,
          maxTokens: 200_000,
          autoCompactThreshold: null,
          remainingTokens: 200_000 - tokens,
          usedPercentage: Math.round((tokens / 200_000) * 100),
          remainingPercentage: 100 - Math.round((tokens / 200_000) * 100),
          updatedAt: "2026-01-01T10:05:00.000Z",
        },
      },
      autoCompactThreshold: null,
      lastCompaction: { kind: "unknown" },
      manualCompaction: false,
      showObservedAutoCompactEstimate: false,
      policy: null,
      meterMarkers: [],
    },
    stats: {
      codingPlanSubscription: false,
      totals: {
        tokens: [{ key: "input", measurement: { kind: "known", value: tokens } }],
        cost: { kind: "unknown", hasUnpricedTurns: undefined },
      },
      lastTurn: {
        tokens: [{ key: "input", measurement: { kind: "known", value: tokens } }],
        usageStatus: undefined,
        cost: { kind: "unknown" },
        duration: { kind: "known", value: 1_000 },
        toolUses: { kind: "known", value: 1 },
      },
    },
  };
}

describe("AgentInspector Tasks availability and streaming isolation", () => {
  it("keeps Tasks available when Agent details are unavailable and skips Tasks renders during streaming", () => {
    const threadRef = threadTasksFixtures.local.owner;
    act(() =>
      root.render(
        <RegistryContext.Provider value={registry}>
          <AgentInspector
            threadRef={threadRef}
            projectPath="/repo"
            compactDisabled={false}
            onSendCommand={async () => null}
          />
        </RegistryContext.Provider>,
      ),
    );

    // Even when panel === null, Tasks renders first and remains interactive above the unavailable notice.
    expect(container.textContent).toContain("Tasks");
    expect(container.textContent).toContain("OMP native child");
    expect(container.textContent).toContain("Agent details are unavailable.");
    const rendersAfterMount = mocks.directTasksRenderCount;
    expect(rendersAfterMount).toBe(1);

    // Simulate rapid parent wrapper re-renders (e.g. streaming agent panel updates / compactDisabled changes).
    for (let chunk = 1; chunk <= 5; chunk += 1) {
      act(() => {
        registry.set(directPanelAtom, makeAgentPanel(chunk * 1_000, "Local Mac"));
      });
    }
    // Zero extra renders of AgentTasksSection during streaming updates!
    expect(mocks.directTasksRenderCount).toBe(rendersAfterMount);

    // Semantic Tasks cut update DOES re-render AgentTasksSection.
    act(() => {
      registry.set(directStateAtom, reduceThreadTasksFixture(threadTasksFixtures.idle));
    });
    expect(mocks.directTasksRenderCount).toBe(rendersAfterMount + 1);
    expect(container.textContent).toContain("No running or waiting work.");
  });

  it("keeps linked Tasks available when projection is unavailable and isolated from linked panel updates", () => {
    const target = {
      viaEnvironmentId: EnvironmentId.make("env-via"),
      environmentId: threadTasksFixtures.linked.owner.environmentId,
      threadId: threadTasksFixtures.linked.owner.threadId,
      label: "Remote Mac",
      title: null,
    };
    act(() =>
      root.render(
        <RegistryContext.Provider value={registry}>
          <LinkedAgentInspector target={target} />
        </RegistryContext.Provider>,
      ),
    );

    expect(container.textContent).toContain("Tasks");
    expect(container.textContent).toContain("Read-only view of work on Remote Mac.");
    expect(container.textContent).toContain("Agent details are unavailable.");
    const rendersAfterMount = mocks.linkedTasksRenderCount;
    expect(rendersAfterMount).toBe(1);

    act(() => {
      registry.set(linkedPanelAtom, makeAgentPanel(2_000, "Remote Mac"));
    });
    expect(mocks.linkedTasksRenderCount).toBe(rendersAfterMount);
  });

  it("shows neutral exhausted copy with read-only Refresh tasks and no spinner or reconnecting copy (R2-2)", () => {
    const base = reduceThreadTasksFixture({
      ...threadTasksFixtures.local,
      frames: threadTasksFixtures.local.frames.map((frame) =>
        frame.kind === "rows"
          ? {
              ...frame,
              entries: frame.entries.map((entry) =>
                entry.kind === "row" && entry.row.kind === "run"
                  ? {
                      ...entry,
                      row: {
                        ...entry.row,
                        startedAt: DateTime.makeUnsafe("2026-01-01T10:04:50.000Z"),
                      },
                    }
                  : entry,
              ),
            }
          : frame,
      ),
    });
    const offlineStale = reduceThreadTasks(base, {
      kind: "unavailable",
      connectionId: base.connectionId!,
      reason: "offline",
    });
    mocks.exhausted = true;
    registry.set(directStateAtom, offlineStale);
    act(() =>
      root.render(
        <RegistryContext.Provider value={registry}>
          <AgentTasksSection
            mode="direct"
            environmentId={threadTasksFixtures.local.owner.environmentId}
            threadId={threadTasksFixtures.local.owner.threadId}
          />
        </RegistryContext.Provider>,
      ),
    );

    const staleText = container.textContent;
    act(() => registry.set(clockNowAtom, Date.UTC(2026, 0, 1, 10, 5, 1)));
    expect(container.textContent).toBe(staleText);
    expect(mocks.clockSubCount).toBe(0);
    expect(container.textContent).toContain("Live Tasks updates are not available right now.");
    expect(container.textContent).not.toMatch(/Reconnecting|Retrying/i);
    expect(container.querySelector("[data-testid='activity-indicator']")).toBeNull();
    const refreshBtn = buttonByLabel("Refresh tasks");
    expect(refreshBtn).toBeDefined();
    act(() => refreshBtn!.click());
    expect(mocks.retryTasks).toHaveBeenCalledTimes(1);
    expect(mocks.applyTaskAction).not.toHaveBeenCalled();

    // Terminal permission_denied never offers Refresh tasks.
    const denied = reduceThreadTasks(base, {
      kind: "unavailable",
      connectionId: base.connectionId!,
      reason: "permission_denied",
    });
    act(() => registry.set(directStateAtom, denied));
    expect(container.textContent).toContain("This connection cannot read Tasks here.");
    expect(buttonByLabel("Refresh tasks")).toBeUndefined();
  });

  it("keeps receipt history and target pages bounded to one revision, restarts page 1 on mid-pagination revision change, and offers First page (R2-3)", () => {
    const owner = threadTasksFixtures.local.owner;
    const baseReceipt = threadTaskStopReceiptFixtures.history.receipts[0]!;
    const rev2Page1: ThreadTaskStopPageV1 = {
      version: 1,
      kind: "targets",
      operationId: baseReceipt.operationId,
      revision: baseReceipt.revision,
      cursor: "ord-2",
      targets: [
        {
          ordinal: 0,
          rowKey: "a".repeat(64),
          action: "interruptTurn",
          outcome: { state: "refused", reason: "stale_generation" },
        },
      ],
    };
    const rev3Suffix: ThreadTaskStopPageV1 = {
      version: 1,
      kind: "targets",
      operationId: baseReceipt.operationId,
      revision: baseReceipt.revision + 1,
      targets: [
        {
          ordinal: 2,
          rowKey: "b".repeat(64),
          action: "removeQueued",
          outcome: { state: "confirmed", disposition: "removed" },
        },
      ],
    };
    const rev3Page1: ThreadTaskStopPageV1 = {
      version: 1,
      kind: "targets",
      operationId: baseReceipt.operationId,
      revision: baseReceipt.revision + 1,
      cursor: "ord-3",
      targets: [
        {
          ordinal: 0,
          rowKey: "c".repeat(64),
          action: "holdQueued",
          outcome: { state: "confirmed", disposition: "held" },
        },
      ],
    };
    const rev3Page2: ThreadTaskStopPageV1 = {
      version: 1,
      kind: "targets",
      operationId: baseReceipt.operationId,
      revision: baseReceipt.revision + 1,
      targets: [
        {
          ordinal: 1,
          rowKey: "d".repeat(64),
          action: "stopNativeChild",
          outcome: { state: "unsupported", reason: "provider_unsupported" },
        },
      ],
    };
    let phase: "rev2-p1" | "rev3" = "rev2-p1";
    mocks.receiptResponseResolver = (atom) => {
      const page = atom.page as { kind?: string; cursor?: string } | undefined;
      if (phase === "rev2-p1") return rev2Page1;
      if (page?.cursor === "ord-2") return rev3Suffix;
      if (page?.cursor === "ord-3") return rev3Page2;
      return rev3Page1;
    };
    act(() =>
      root.render(
        <RegistryContext.Provider value={registry}>
          <AgentTasksSection
            mode="direct"
            environmentId={owner.environmentId}
            threadId={owner.threadId}
          />
        </RegistryContext.Provider>,
      ),
    );
    act(() => buttonByLabel("Recent stops")!.click());
    act(() => buttonByLabel(/Stop all:/)!.click());
    expect(container.textContent).toContain("Changed before stop could run");

    // Advance to page 2, but server returns revision 3 suffix mid-pagination.
    phase = "rev3";
    mocks.activeReceiptQueries.length = 0;
    act(() => buttonByLabel("Load more targets")!.click());

    // Must NOT combine revision 2 prefix ("Changed before stop could run") with revision 3 suffix ("Removed"),
    // and must immediately restart from page 1 (cursor undefined) at revision 3 and show rev-3 page 1 ("Queue paused")
    // without leaking rev-3 confirmed "held" counts into the rev-2 receipt summary header.
    expect(container.textContent).not.toContain("Changed before stop could run");
    expect(container.textContent).not.toContain("Removed");
    expect(container.textContent).toContain("Queue paused");
    expect(container.textContent).toContain("1 target changed or was refused");
    expect(container.textContent).not.toContain("1 held");
    const lastTargetQuery = mocks.activeReceiptQueries.at(-1) as {
      page?: { kind?: string; cursor?: string };
      revision?: number;
    } | null;
    expect(lastTargetQuery?.page?.cursor).toBeUndefined();
    expect(lastTargetQuery?.revision).toBe(baseReceipt.revision + 1);

    // On a same-revision page 2, page 2 replaces page 1 (no accumulation) and offers "First page".
    act(() => buttonByLabel("Load more targets")!.click());
    expect(container.textContent).toContain("Provider cannot stop this target");
    expect(container.textContent).not.toContain("Queue paused");
    const firstPageBtn = buttonByLabel("First page");
    expect(firstPageBtn).toBeDefined();
    act(() => firstPageBtn!.click());
    expect(container.textContent).toContain("Queue paused");
  });

  it("announces only the latest submitted row when an older reply arrives late", async () => {
    const platform = process.env.T3_MOBILE_TEST_PLATFORM === "android" ? "android" : "ios";
    mocks.platformOS = platform;
    const owner = threadTasksFixtures.local.owner;
    const epoch = "b4c395b8-ed9c-4fda-a43d-dd447a8665d0";
    const row = (key: string, title: string, ordinal: number): ThreadTasksRowV1 => ({
      key,
      kind: "queue",
      status: "waiting",
      origin: "human",
      ordinal,
      requestedAt: DateTime.makeUnsafe("2026-10-22T00:00:01.000Z"),
      title,
      control: {
        kind: "row",
        action: "removeQueued",
        locator: { kind: "run", runId: RunId.make(`probe-run-${ordinal}`) },
        expectedGeneration: key,
      },
    });
    const cut = (rows: ReadonlyArray<ThreadTasksRowV1>, revision: number) =>
      reduceThreadTasksFixture({
        owner,
        mode: "direct",
        frames: [
          {
            version: 1,
            epoch,
            revision,
            kind: "reset",
            ownerAvailability: "complete",
            totalCount: rows.length,
          },
          ...(rows.length > 0
            ? [
                {
                  version: 1 as const,
                  epoch,
                  revision,
                  kind: "rows" as const,
                  index: 0,
                  entries: rows.map((entry) => ({ kind: "row" as const, row: entry })),
                },
              ]
            : []),
          {
            version: 1,
            epoch,
            revision,
            kind: "ready",
            totalCount: rows.length,
            finalChunkIndex: rows.length > 0 ? 0 : null,
          },
        ],
      });
    const a = row("a".repeat(64), "Older request", 1);
    const b = row("b".repeat(64), "Most recent request", 2);
    registry.set(directStateAtom, cut([a, b], 1));
    const receiptA = {
      ...threadTaskStopReceiptFixtures.history.receipts[0]!,
      operationId: "aaaa0000-0000-4000-8000-000000000002",
      selectionKind: "row" as const,
      settled: true,
      totals: {
        accepted: 0,
        outstanding: 0,
        confirmed: 1,
        ended: 0,
        refused: 0,
        unsupported: 0,
        failed: 0,
      },
    };
    const receiptB = { ...receiptA, operationId: "bbbb0000-0000-4000-8000-000000000002" };
    let finishA!: (result: unknown) => void;
    let finishB!: (result: unknown) => void;
    mocks.applyTaskAction
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishA = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishB = resolve;
          }),
      );
    act(() =>
      root.render(
        <RegistryContext.Provider value={registry}>
          <AgentTasksSection
            mode="direct"
            environmentId={owner.environmentId}
            threadId={owner.threadId}
          />
        </RegistryContext.Provider>,
      ),
    );
    act(() => buttonByLabel("Remove Older request")!.click());
    act(() => buttonByLabel("Remove Most recent request")!.click());
    expect(mocks.applyTaskAction).toHaveBeenCalledTimes(2);
    if (platform === "ios") act(() => registry.set(directStateAtom, cut([], 2)));
    const liveResults = () =>
      [...container.querySelectorAll('[data-live-region="polite"]')]
        .map((node) => node.textContent)
        .filter((text) => text?.endsWith("Removed"));
    await act(async () => finishB({ kind: "receipt", receipt: receiptB }));
    const currentLiveResults = liveResults();
    if (platform === "android") {
      const liveText = container.querySelector('[data-live-region="polite"]')?.textContent;
      expect(currentLiveResults, liveText ?? "Live region missing").toHaveLength(1);
    } else expect(container.textContent).toContain("Most recent request: Removed");

    mocks.announceForAccessibility.mockClear();
    await act(async () => finishA({ kind: "receipt", receipt: receiptA }));
    if (platform === "android") {
      expect(liveResults()).toEqual(currentLiveResults);
      expect(liveResults()).toEqual(["Most recent request: Removed"]);
      expect(buttonByLabel("Remove Older request")).toBeDefined();
    } else {
      expect(container.textContent).toContain("Most recent request: Removed");
      expect(container.textContent).not.toContain("Older request: Removed");
    }
    expect(mocks.announceForAccessibility).not.toHaveBeenCalledWith(
      expect.stringContaining("Older request"),
    );
  });

  it("uses shared receipt targets for captured mobile row presentation and Retry with a fresh request ID, and rejects uncaptured inline Retry (R2-6)", async () => {
    const owner = threadTasksFixtures.local.owner;
    const initialState = reduceThreadTasksFixture(threadTasksFixtures.local);
    const queuedRowA = selectThreadTasks(initialState).rows.find(
      (row) => row.kind === "queue" && row.control.kind === "row",
    );
    if (!queuedRowA || queuedRowA.control.kind !== "row") throw new Error("missing queued row");
    const selectionA = queuedRowA.control;
    const opA = "aaaa6666-1111-4111-8111-111111111111";
    const failedReceiptA = {
      ...threadTaskStopReceiptFixtures.history.receipts[0]!,
      operationId: opA,
      revision: 2,
      selectionKind: "row" as const,
      settled: true,
      totals: {
        accepted: 0,
        outstanding: 0,
        confirmed: 0,
        ended: 0,
        refused: 0,
        unsupported: 0,
        failed: 1,
      },
    };
    const selectionB = { ...selectionA, expectedGeneration: "b".repeat(64) };

    // Uncaptured inline retryable failure MUST NOT offer Retry before the user captures/submits it.
    const uncapturedInlineCut = reduceThreadTasksFixture({
      ...threadTasksFixtures.local,
      frames: threadTasksFixtures.local.frames.map((frame) => {
        if (frame.kind !== "rows") return frame;
        return {
          ...frame,
          entries: frame.entries.map((entry) =>
            entry.kind === "row" && entry.row.key === queuedRowA.key
              ? {
                  ...entry,
                  row: {
                    ...entry.row,
                    stop: {
                      operationId: "cccc6666-1111-4111-8111-111111111111",
                      outcome: { state: "failed", reason: "execution_failed", retryable: true },
                    },
                  },
                }
              : entry,
          ),
        };
      }),
    });
    registry.set(directStateAtom, uncapturedInlineCut);
    act(() =>
      root.render(
        <RegistryContext.Provider value={registry}>
          <AgentTasksSection
            mode="direct"
            environmentId={owner.environmentId}
            threadId={owner.threadId}
          />
        </RegistryContext.Provider>,
      ),
    );
    expect(buttonByLabel(/Try again/)).toBeUndefined();

    // Capture selectionA, then update row to generation B without inline row.stop while keeping A's failed receipt + target page.
    act(() => registry.set(directStateAtom, initialState));
    mocks.receiptResponseByOperation = new Map([
      [
        opA,
        {
          version: 1,
          kind: "targets",
          operationId: opA,
          revision: 2,
          targets: [
            {
              ordinal: 0,
              rowKey: queuedRowA.key,
              action: selectionA.action,
              expectedGeneration: selectionA.expectedGeneration,
              outcome: { state: "failed", reason: "unissued_runtime_lost", retryable: true },
            },
          ],
        },
      ],
    ]);
    mocks.applyTaskAction.mockResolvedValueOnce({ kind: "receipt", receipt: failedReceiptA });
    await act(async () => buttonByLabel("Remove Scheduled message")!.click());

    const cutGenBNoInlineStop = reduceThreadTasksFixture({
      ...threadTasksFixtures.local,
      frames: threadTasksFixtures.local.frames.map((frame) => {
        if (frame.kind !== "rows") return frame;
        return {
          ...frame,
          entries: [
            ...frame.entries.map((entry) =>
              entry.kind === "row" && entry.row.key === queuedRowA.key
                ? { ...entry, row: { ...entry.row, control: selectionB, stop: undefined } }
                : entry,
            ),
            { kind: "receipt" as const, receipt: failedReceiptA },
          ],
        };
      }),
    });
    act(() => registry.set(directStateAtom, cutGenBNoInlineStop));

    // Row MUST show the typed target outcome from opA's target page AND offer Try again.
    expect(container.textContent).toContain("Runtime disconnected before stop was sent");
    const retryBtn = buttonByLabel(/Try again/);
    expect(retryBtn).toBeDefined();

    // Pressing Try again MUST dispatch captured selectionA without a reused request ID.
    mocks.applyTaskAction.mockClear();
    mocks.applyTaskAction.mockResolvedValueOnce({ kind: "skipped" });
    await act(async () => retryBtn!.click());
    expect(mocks.applyTaskAction).toHaveBeenCalledWith(
      expect.objectContaining({
        selection: selectionA,
        expectedAccessKey: "test-session-access",
      }),
    );
  });

  it("keeps the pending control mounted and recovers keyboard focus without inferring assistive focus", async () => {
    const owner = threadTasksFixtures.local.owner;
    const epoch = "c5d495b8-ed9c-4fda-a43d-dd447a8665d0";
    const makeRow = (key: string, title: string, ordinal: number): ThreadTasksRowV1 => ({
      key,
      kind: "queue",
      status: "waiting",
      origin: "human",
      ordinal,
      requestedAt: DateTime.makeUnsafe("2026-10-22T00:00:01.000Z"),
      title,
      control: {
        kind: "row",
        action: "removeQueued",
        locator: { kind: "run", runId: RunId.make(`r28-run-${ordinal}`) },
        expectedGeneration: key,
      },
    });
    const makeCut = (rows: ReadonlyArray<ThreadTasksRowV1>, revision: number) =>
      reduceThreadTasksFixture({
        owner,
        mode: "direct",
        frames: [
          {
            version: 1,
            epoch,
            revision,
            kind: "reset",
            ownerAvailability: "complete",
            totalCount: rows.length,
          },
          ...(rows.length > 0
            ? [
                {
                  version: 1 as const,
                  epoch,
                  revision,
                  kind: "rows" as const,
                  index: 0,
                  entries: rows.map((row) => ({ kind: "row" as const, row })),
                },
              ]
            : []),
          {
            version: 1,
            epoch,
            revision,
            kind: "ready",
            totalCount: rows.length,
            finalChunkIndex: rows.length > 0 ? 0 : null,
          },
        ],
      });

    // 1. Check platform touch sizes on local fixture pills (Recent stops, Stop all, action, navigation).
    act(() =>
      root.render(
        <RegistryContext.Provider value={registry}>
          <AgentTasksSection
            mode="direct"
            environmentId={owner.environmentId}
            threadId={owner.threadId}
          />
        </RegistryContext.Provider>,
      ),
    );
    const pillButtons = Array.from(container.querySelectorAll("button[data-class]"));
    expect(pillButtons.length).toBeGreaterThan(0);
    for (const btn of pillButtons) {
      const classes = btn.getAttribute("data-class") ?? "";
      expect(classes).toContain("min-h-[44px]");
      expect(classes).toContain("android:min-h-[48px]");
    }

    // 2. Disabled neighbor MUST NEVER be chosen as recovery target.
    const rowA = makeRow("a".repeat(64), "Row A", 1);
    const rowB = makeRow("b".repeat(64), "Row B", 2);
    const rowC = makeRow("c".repeat(64), "Row C", 3);
    if (rowB.control.kind !== "row") throw new Error("expected row control");
    const pendingKeyB = threadTaskSelectionPendingKey(
      owner.environmentId,
      owner.threadId,
      rowB.control,
    );
    mocks.pendingByKey.add(pendingKeyB);
    act(() => registry.set(directStateAtom, makeCut([rowA, rowB, rowC], 1)));
    const btnA = buttonByLabel("Remove Row A")!;
    const btnB = buttonByLabel(/Removing.*Row B/)!;
    const btnC = buttonByLabel("Remove Row C")!;
    expect(btnB.disabled).toBe(true);
    act(() => btnA.focus());
    mocks.setAccessibilityFocus.mockClear();
    act(() => registry.set(directStateAtom, makeCut([rowB, rowC], 2)));
    expect(document.activeElement).not.toBe(btnB);
    expect(document.activeElement).toBe(btnC);

    // 3. Plain touch (screenReaderEnabled=false) NEVER sets focus or triggers recovery.
    mocks.pendingByKey.clear();
    act(() => registry.set(directStateAtom, makeCut([rowA, rowC], 3)));
    act(() => (document.activeElement as HTMLElement | null)?.blur());
    mocks.setAccessibilityFocus.mockClear();
    await act(async () => buttonByLabel("Remove Row A")!.click());
    act(() => registry.set(directStateAtom, makeCut([rowC], 4)));
    expect(mocks.setAccessibilityFocus).not.toHaveBeenCalled();

    const commitRows = async (rows: ReadonlyArray<ThreadTasksRowV1>, revision: number) =>
      act(async () => registry.set(directStateAtom, makeCut(rows, revision)));

    // Receiving a press with a screen reader active never infers focus, the pending button stays mounted,
    // and moving keyboard focus elsewhere during a deferred reply is never stolen.
    mocks.screenReaderEnabled = true;
    act(() => {
      for (const listener of mocks.screenReaderListeners) listener(true);
    });
    await commitRows([rowA, rowB, rowC], 5);
    const deferred = Promise.withResolvers<{ kind: "skipped" }>();
    mocks.applyTaskAction.mockReturnValueOnce(deferred.promise);
    const actionA = buttonByLabel("Remove Row A")!;
    act(() => actionA.click());
    if (rowA.control.kind !== "row") throw new Error("expected row control");
    mocks.pendingByKey.add(
      threadTaskSelectionPendingKey(owner.environmentId, owner.threadId, rowA.control),
    );
    await commitRows([rowA, rowB, rowC], 6);
    expect(buttonByLabel(/Removing.*Row A/)).toBe(actionA);
    const focusC = buttonByLabel("Remove Row C")!;
    act(() => focusC.focus());
    mocks.setAccessibilityFocus.mockClear();
    await commitRows([rowB, rowC], 7);
    await act(async () => deferred.resolve({ kind: "skipped" }));
    expect(document.activeElement).toBe(focusC);
    expect(mocks.setAccessibilityFocus).not.toHaveBeenCalled();

    // An update from another client removes a keyboard-focused control without a local press.
    const actionB = buttonByLabel("Remove Row B")!;
    const actionC = buttonByLabel("Remove Row C")!;
    act(() => actionB.focus());
    await commitRows([rowC], 8);
    expect(document.activeElement).toBe(actionC);
    expect(mocks.setAccessibilityFocus).not.toHaveBeenCalled();

    // The same row key can remain while the keyboard-focused control becomes unavailable.
    await commitRows([rowB, rowC], 9);
    const currentB = buttonByLabel("Remove Row B")!;
    act(() => currentB.focus());
    await commitRows(
      [{ ...rowB, control: { kind: "readOnly", reason: "permission_denied" } }, rowC],
      10,
    );
    expect(buttonByLabel("Remove Row B")).toBeUndefined();
    expect(document.activeElement).toBe(buttonByLabel("Remove Row C"));
    expect(mocks.setAccessibilityFocus).not.toHaveBeenCalled();
  });
});
