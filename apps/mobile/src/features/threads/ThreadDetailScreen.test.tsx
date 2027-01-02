import type { ComposerStopSnapshot } from "@t3tools/client-runtime/state/remote-composer-stop";
import presentationFixture from "@t3tools/client-runtime/state/remote-composer-stop.fixture.json";
import {
  initialThreadTasksState,
  reduceThreadTasksFixture,
  resolveThreadTaskReceiptOutcome,
  selectThreadTasks,
  type ThreadTasksState,
} from "@t3tools/client-runtime/state/thread-tasks";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type ServerConfig,
} from "@t3tools/contracts";
import { INDEFINITE_SNOOZE_UNTIL } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import { AsyncResult } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { MobileComposerStopPressResult } from "../../state/remoteComposerStop";

const { Slot, mocks } = vi.hoisted(() => ({
  Slot: ({ children }: { children?: ReactNode }) => children,
  mocks: {
    navigate: vi.fn(),
    alert: vi.fn(),
    confirm: vi.fn(),
    runStop: null as {
      readonly state: "stopping" | "unresponsive";
      readonly runId?: RunId;
      readonly background?: boolean;
    } | null,
    tasksState: null as ThreadTasksState | null,
    targetedCalls: [] as Array<unknown>,
    canForceStopTasks: true,
    forceTaskPending: false,
    applyTaskAction: vi.fn(),
    canForceStopLegacy: true,
    forceStopLegacy: vi.fn(),
    interruptTurn: vi.fn(),
    visitThread: vi.fn(),
    project: null as { readonly snoozedUntil: string } | null,
    wakeProject: vi.fn(),
    canWakeProject: true,
    capturedStatusLines: [] as Array<{
      readonly key: string;
      readonly label: string;
      readonly onOpen?: () => void;
      readonly action: {
        readonly label: string;
        readonly accessibilityLabel?: string;
        readonly accessibilityHint?: string | undefined;
        readonly disabled: boolean;
        readonly onPress: () => void;
      };
    }>,
    capturedFloatingStatus: null as {
      readonly kind: string;
      readonly action?: {
        readonly label: string;
        readonly disabled: boolean;
        readonly onPress: () => void;
      } | null;
    } | null,
    capturedUserInput: null as {
      readonly requestId: RuntimeRequestId;
      readonly collapsed: boolean;
      readonly onToggleCollapsed: () => void;
    } | null,
    capturedComposer: null as {
      readonly canStopThread: boolean;
      readonly guardedStopHandlesPress?: boolean;
      readonly stopPending?: boolean;
      readonly cancellingWorktreeSetup?: boolean;
    } | null,
    capturedStopFeedback: null as ComposerStopSnapshot | null,
  },
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  AppState: { currentState: "active", addEventListener: () => ({ remove: () => {} }) },
  Keyboard: { dismiss: vi.fn() },
  View: Slot,
  useWindowDimensions: () => ({ width: 390, height: 844 }),
}));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ navigate: mocks.navigate }),
  useFocusEffect: () => {},
  useIsFocused: () => true,
}));
vi.mock("react-native-keyboard-controller", () => ({
  KeyboardController: { isVisible: () => false, dismiss: async () => {} },
  KeyboardStickyView: Slot,
  useKeyboardState: () => false,
  useReanimatedKeyboardAnimation: () => ({ height: { value: 0 } }),
}));
vi.mock("react-native-reanimated", () => {
  const Animated = { View: Slot, ScrollView: Slot };
  return {
    default: Animated,
    Easing: { out: () => () => 0, cubic: () => 0 },
    FadeInDown: { duration: () => ({}) },
    FadeOut: { duration: () => ({}) },
    ReduceMotion: { System: "system" },
    useAnimatedReaction: () => {},
    useAnimatedStyle: () => ({}),
    useDerivedValue: (fn: () => unknown) => ({ value: fn() }),
    useReducedMotion: () => false,
    useSharedValue: (initial: unknown) => ({ value: initial, set: () => {} }),
    withTiming: (value: unknown) => value,
  };
});
vi.mock("expo-haptics", () => ({ selectionAsync: async () => {} }));
vi.mock("@legendapp/list/keyboard", () => ({
  useKeyboardScrollToEnd: () => ({ freeze: { set: () => {} }, scrollMessageToEnd: async () => {} }),
}));
vi.mock("@effect/atom-react", () => ({
  useAtomMount: () => {},
  useAtomValue: (atom: { key?: string }) => {
    if (atom?.key === "runStop") return mocks.runStop;
    if (atom?.key === "forceStopLegacy") return mocks.canForceStopLegacy;
    if (atom?.key === "composerErrors") return {};
    if (atom?.key === "preferences") return { _tag: "Initial", waiting: false };
    return null;
  },
}));
vi.mock("../../components/RetryProviderHostRecoveryButton", () => ({
  RetryProviderHostRecoveryButton: () => null,
}));
vi.mock("../../components/ui/Dialog", () => ({
  alert: mocks.alert,
  confirm: mocks.confirm,
}));
vi.mock("../../components/ui/useBarInset", () => ({ useBarOverlap: () => 0 }));
vi.mock("../../components/ComposerSurface", () => ({ useComposerBottomInset: () => 0 }));
vi.mock("../../components/RenderErrorBoundary", () => ({
  RenderErrorBoundary: Slot,
  RenderFailureView: () => null,
}));
vi.mock("../../native/NativeLayoutObserver", () => ({ NativeLayoutObserver: () => null }));
vi.mock("../../native/NativeWorkspaceColumns", () => ({
  useNativeWorkspaceColumnsSupported: () => false,
}));
vi.mock("../../native/native-layout-metrics", () => ({
  useDeviceType: () => "phone",
  useNativeColumnLayoutMetrics: () => null,
}));
vi.mock("../layout/workspace-content-width", () => ({
  useWorkspaceContentWidth: () => null,
  WorkspaceSettledContentWidthContext: Slot,
  useWorkspaceSettledContentWidth: () => 390,
}));
vi.mock("../layout/workspace/useSystemWorkspaceTabBar", () => ({
  useSidebarWorkspaceTabs: () => "none",
}));
vi.mock("../layout/workspace/WorkspaceTabsContext", () => ({
  useWorkspaceTabs: () => null,
}));
vi.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeAppearance: "dark" }),
}));
vi.mock("../voice-input/VoiceInputProvider", () => ({
  useGlobalVoiceInput: () => ({
    session: { ownerKey: null, controller: { currentState: { phase: "idle" } } },
  }),
}));
vi.mock("../devices/threadDevicePreviews", () => ({ threadDevicePreviews: () => [] }));
vi.mock("../browser/ThreadBrowserFloat", () => ({ ThreadBrowserFloat: () => null }));
vi.mock("../../state/preview", () => ({ useThreadServerBrowserTabs: () => ({ tabs: [] }) }));
vi.mock("../../state/device", () => ({ deviceEnvironment: { state: () => ({}) } }));
vi.mock("../../state/query", () => ({ useEnvironmentQuery: () => ({ data: null }) }));
vi.mock("../../state/entities", () => ({
  useChildThreadInputs: () => [],
  useProject: () => mocks.project,
  useThreadReportedModelSelection: () => null,
}));
vi.mock("../../state/use-wake-project", () => ({
  useWakeProject: (project: unknown) =>
    project !== null && mocks.canWakeProject ? () => mocks.wakeProject(project) : null,
}));
vi.mock("../../state/preferences", () => ({ mobilePreferencesAtom: { key: "preferences" } }));
vi.mock("../../state/thread-composer-error", () => ({
  clearThreadComposerError: () => {},
  setThreadComposerError: () => {},
  threadComposerErrorsAtom: { key: "composerErrors" },
}));
vi.mock("../../state/threads", () => ({
  environmentThreadDetails: {
    runStopAtom: () => ({ key: "runStop" }),
    pendingRequestsAtom: () => ({ key: "pendingRequests" }),
  },
  environmentThreadShells: { threadShellAtom: () => ({ key: "shell" }) },
  threadEnvironment: {
    interruptTurn: { key: "interruptTurn" },
    unsnooze: { key: "unsnooze" },
    unsettle: { key: "unsettle" },
    updateMetadata: { key: "updateMetadata" },
    visit: { key: "visit" },
  },
}));
vi.mock("../../state/orchestration", () => ({
  orchestrationEnvironment: {
    forceStopThread: {
      key: "forceStopLegacy",
      permissionAtom: () => ({ key: "forceStopLegacy" }),
    },
  },
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (cmd: { key?: string }) => {
    if (cmd.key === "forceStopLegacy") return mocks.forceStopLegacy;
    if (cmd.key === "interruptTurn") return mocks.interruptTurn;
    if (cmd.key === "visit") return mocks.visitThread;
    return vi.fn(async () => ({ _tag: "Success" }));
  },
}));
vi.mock("../../state/threadTasks", () => ({
  useTargetedThreadTasks: (target: unknown) => {
    mocks.targetedCalls.push(target);
    const state = mocks.tasksState ?? initialThreadTasksState;
    return { state, view: selectThreadTasks(state) };
  },
  useThreadTaskActionPermission: () => mocks.canForceStopTasks,
  useThreadTaskActionPending: () => mocks.forceTaskPending,
  useApplyThreadTaskAction: () => mocks.applyTaskAction,
  useResolveThreadTaskReceiptOutcome:
    () =>
    async (input: {
      readonly receipt: Parameters<typeof resolveThreadTaskReceiptOutcome>[0]["receipt"];
      readonly row: Parameters<typeof resolveThreadTaskReceiptOutcome>[0]["row"];
      readonly selection?: Parameters<typeof resolveThreadTaskReceiptOutcome>[0]["selection"];
    }) =>
      resolveThreadTaskReceiptOutcome({
        receipt: input.receipt,
        row: input.row,
        ...(input.selection === undefined ? {} : { selection: input.selection }),
        isAuthorityCurrent: () => true,
        fetchTargets: async (operationId) => ({
          _tag: "Success",
          value: {
            version: 1,
            kind: "targets",
            operationId,
            revision: input.receipt.revision,
            targets: [
              {
                ordinal: 0,
                rowKey: "0".repeat(64),
                action: input.selection?.kind === "row" ? input.selection.action : "forceStop",
                expectedGeneration:
                  input.selection?.kind === "row"
                    ? input.selection.expectedGeneration
                    : "2".repeat(64),
                outcome: { state: "refused", reason: "stale_generation" },
              },
            ],
          },
        }),
      }),
}));
vi.mock("./ThreadFeed", () => ({
  ThreadFeed: (props: { statusLines?: typeof mocks.capturedStatusLines }) => {
    mocks.capturedStatusLines = props.statusLines ?? [];
    return null;
  },
}));
vi.mock("./floating-working-control", () => ({
  FLOATING_WORKING_CONTROL_COVERAGE: 44,
  FloatingWorkingControl: (props: { status?: typeof mocks.capturedFloatingStatus }) => {
    mocks.capturedFloatingStatus = props.status ?? null;
    return null;
  },
}));
vi.mock("./ThreadComposer", () => ({
  COMPOSER_COLLAPSED_CHROME: 64,
  ThreadComposer: (props: {
    readonly canStopThread: boolean;
    readonly guardedStopHandlesPress?: boolean;
    readonly stopPending?: boolean;
    readonly cancellingWorktreeSetup?: boolean;
  }) => {
    mocks.capturedComposer = {
      canStopThread: props.canStopThread,
      guardedStopHandlesPress: props.guardedStopHandlesPress,
      stopPending: props.stopPending,
      cancellingWorktreeSetup: props.cancellingWorktreeSetup,
    };
    return null;
  },
}));
vi.mock("./ComposerPopoverHost", () => ({ ComposerPopoverHost: Slot }));
vi.mock("./WorkspaceMutationIdProvider", () => ({ WorkspaceMutationIdProvider: Slot }));
vi.mock("../../state/threadRoster", () => ({
  useThreadRoster: () => null,
  useThreadRosterAccess: () => "unsupported",
  useThreadRosterPill: () => null,
}));
vi.mock("./ThreadQueueControl", () => ({ useThreadQueuedCount: () => 0 }));
vi.mock("./ThreadGuestShareBar", () => ({ ThreadGuestShareBar: () => null }));
vi.mock("./ThreadSideChatsRow", () => ({ ThreadSideChatsRow: () => null }));
vi.mock("./useOpenLinkedThread", () => ({ useOpenLinkedThread: () => vi.fn() }));
vi.mock("./thread-inspector-navigation", () => ({ useOpenThreadInspector: () => vi.fn() }));
vi.mock("./threadStreamHaptics", () => ({ threadStreamHaptics: () => ({}) }));
vi.mock("./threadMessageJump", () => ({
  finishThreadMessageJump: () => {},
  pendingThreadMessageJump: () => null,
  subscribeThreadMessageJump: () => () => {},
}));
vi.mock("expo-crypto", () => ({ randomUUID: () => "00000000-0000-4000-8000-000000000000" }));
vi.mock("./ChildThreadApprovals", () => ({ ChildThreadApprovals: () => null }));
vi.mock("./UsageLimitRecoveryCard", () => ({ UsageLimitRecoveryCard: () => null }));
vi.mock("./PendingApprovalCard", () => ({ PendingApprovalCard: () => null }));
vi.mock("./PendingUserInputCard", () => ({
  PendingUserInputCard: (props: {
    readonly pendingUserInput: { readonly requestId: RuntimeRequestId };
    readonly collapsed: boolean;
    readonly onToggleCollapsed: () => void;
  }) => {
    mocks.capturedUserInput = {
      requestId: props.pendingUserInput.requestId,
      collapsed: props.collapsed,
      onToggleCollapsed: props.onToggleCollapsed,
    };
    return null;
  },
}));
vi.mock("./ProviderSubagentBar", () => ({ ProviderSubagentBar: () => null }));
vi.mock("./ComposerErrorNotice", () => ({ ComposerErrorNotice: () => null }));
vi.mock("./ManagedRuntimeModeNotice", () => ({ ManagedRuntimeModeNotice: () => null }));
vi.mock("./FreshSessionNotice", () => ({ FreshSessionNotice: () => null }));
vi.mock("./ComposerFeedback", () => ({ ComposerFeedback: () => null }));
vi.mock("./ThreadComposerStopFeedback", () => ({
  ThreadComposerStopFeedback: (props: { readonly snapshot: ComposerStopSnapshot }) => {
    mocks.capturedStopFeedback = props.snapshot;
    return <div data-testid="stop-feedback-card" />;
  },
}));
vi.mock("./ComposerUsageLimits", () => ({ ComposerUsageLimits: () => null }));
vi.mock("./ThreadCreationFailedCard", () => ({ ThreadCreationFailedCard: () => null }));
vi.mock("./ComposerQueuedEdit", () => ({ ComposerQueuedEditBanner: () => null }));
vi.mock("../../state/edit-pending-thread-message", () => ({
  editPendingThreadMessage: async () => false,
}));
vi.mock("../../state/use-composer-drafts", () => ({
  captureComposerDraftInsertion: () => ({ text: "", start: 0, end: 0 }),
  getComposerDraftSnapshot: () => ({ text: "" }),
  setFreshSessionPending: () => {},
  insertComposerDraftText: () => {},
}));
vi.mock("../../state/atom-registry", () => ({
  appAtomRegistry: { get: () => null },
}));
vi.mock("../../connection/catalog", () => ({ environmentCatalog: { sessionGenerationAtom: {} } }));
vi.mock("@t3tools/client-runtime/state/thread-visits", () => ({
  createThreadVisitTracker: () => () => ({}),
}));

import { ThreadDetailScreen, type ThreadDetailScreenProps } from "./ThreadDetailScreen";
import { pendingThreadRequestFocus, requestThreadPendingRequestFocus } from "./threadRequestFocus";

function makeProps(
  overrides: {
    capabilities?: ServerConfig["environment"]["capabilities"];
    pendingBackgroundTasks?: ThreadDetailScreenProps["selectedThread"]["pendingBackgroundTasks"];
    onOpenTasksInspector?: () => void;
  } = {},
): ThreadDetailScreenProps {
  const envId = EnvironmentId.make("env-local");
  const threadId = ThreadId.make("thread");
  return {
    canOperateThread: true,
    selectedThread: {
      environmentId: envId,
      id: threadId,
      projectId: ProjectId.make("project"),
      title: "Thread",
      createdAt: "2026-10-22T00:00:00.000Z",
      updatedAt: "2026-10-22T00:00:00.000Z",
      archivedAt: null,
      branch: null,
      worktreePath: null,
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5.4",
      },
      runtimeMode: "full-access",
      interactionMode: "default",
      latestRun: null,
      runtime: null,
      latestUserMessageAt: null,
      lastVisitedAt: null,
      hasPendingApprovals: false,
      hasPendingUserInput: false,
      pendingBackgroundTasks: overrides.pendingBackgroundTasks ?? [],
      snoozedUntil: null,
      settledOverride: null,
      limitRecovery: null,
      goal: null,
      source: {
        id: threadId,
        projectId: ProjectId.make("project"),
        title: "Thread",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdAt: "2026-10-22T00:00:00.000Z",
        updatedAt: "2026-10-22T00:00:00.000Z",
        archivedAt: null,
        creationSource: "mobile",
        lineage: { relationshipToParent: null },
      },
    } as unknown as ThreadDetailScreenProps["selectedThread"],
    selectedThreadDetailRef: { environmentId: envId, threadId },
    contentPresentation: { kind: "ready" },
    screenTone: { label: "Connected", pillClassName: "", textClassName: "" },
    connectionError: null,
    environmentLabel: "Local",
    feedbackSubmissions: [],
    onDismissFeedback: () => {},
    selectedThreadFeed: [],
    activityRun: null,
    activeWorkStartedAt: null,
    isCompacting: false,
    creationState: null,
    activePendingApproval: null,
    activePendingApprovals: [],
    respondingApprovalId: null,
    activePendingUserInput: null,
    activePendingUserInputDrafts: {},
    activePendingUserInputAnswers: null,
    respondingUserInputId: null,
    connectionStateLabel: "connected",
    activeThreadBusy: false,
    canStopThread: false,
    queuedRunEdit: null,
    composerDraftKey: null,
    isSavingQueuedEdit: false,
    onCancelQueuedRunEdit: () => {},
    onRemoveQueuedEditAttachment: () => {},
    environmentId: envId,
    projectWorkspaceRoot: "/repo",
    threadCwd: "/repo",
    selectedThreadQueueCount: 0,
    queuedMessages: [],
    dispatchingMessageId: null,
    serverConfig: {
      environment: {
        capabilities: overrides.capabilities ?? {
          repositoryIdentity: false,
          threadTasksV1: true,
          threadTaskActionsV1: true,
          threadStop: true,
          threadForceStop: true,
        },
      },
      providers: [],
      usageLimitSources: [],
    } as unknown as ServerConfig,
    onOpenConnectionEditor: () => {},
    onChangeDraftMessage: () => {},
    onPickDraftMedia: async () => {},
    onPickDraftFiles: async () => {},
    onNativePasteImages: async () => false,
    onNativePasteText: async () => {},
    onRemoveDraftImage: () => {},
    onOpenTasksInspector: overrides.onOpenTasksInspector,
    onStopThread: () => {},
    onResumeQueue: null,
    offersSideChat: false,
    onSendMessage: async () => null,
    onSendCommand: async () => null,
    onReconnectEnvironment: () => {},
    canSwitchThreadProvider: false,
    onRespondToApproval: async () => undefined,
    onSelectUserInputOption: () => {},
    onChangeUserInputCustomAnswer: () => {},
    onSubmitUserInput: async () => {},
    onDismissUserInput: async () => {},
  };
}

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  root = createRoot(container);
  mocks.navigate.mockReset();
  mocks.alert.mockReset();
  mocks.confirm.mockReset();
  mocks.runStop = null;
  mocks.tasksState = reduceThreadTasksFixture(
    {
      owner: {
        environmentId: EnvironmentId.make("env-local"),
        threadId: ThreadId.make("thread"),
      },
      mode: "targeted",
      frames: [
        {
          version: 1,
          epoch: "a3b295b8-ed9c-4fda-a43d-dd447a8665d0",
          revision: 1,
          kind: "reset",
          ownerAvailability: "complete",
          totalCount: 1,
        },
        {
          version: 1,
          epoch: "a3b295b8-ed9c-4fda-a43d-dd447a8665d0",
          revision: 1,
          kind: "rows",
          index: 0,
          entries: [
            {
              kind: "row",
              row: {
                key: "1".repeat(64),
                kind: "run",
                status: "unresponsive",
                control: {
                  kind: "row",
                  action: "forceStop",
                  locator: { kind: "run", runId: RunId.make("run-live") },
                  expectedGeneration: "2".repeat(64),
                },
              },
            },
          ],
        },
        {
          version: 1,
          epoch: "a3b295b8-ed9c-4fda-a43d-dd447a8665d0",
          revision: 1,
          kind: "ready",
          totalCount: 1,
          finalChunkIndex: 0,
        },
      ],
    },
    "fixture",
    "test-session-access",
  );
  mocks.targetedCalls.length = 0;
  mocks.canForceStopTasks = true;
  mocks.forceTaskPending = false;
  mocks.applyTaskAction.mockReset();
  mocks.canForceStopLegacy = true;
  mocks.forceStopLegacy.mockReset();
  mocks.interruptTurn.mockReset();
  mocks.visitThread.mockReset();
  mocks.project = null;
  mocks.wakeProject.mockReset();
  mocks.canWakeProject = true;
  mocks.capturedStatusLines = [];
  mocks.capturedFloatingStatus = null;
  mocks.capturedStopFeedback = null;
});

afterEach(() => {
  act(() => root.unmount());
});

describe("ThreadDetailScreen retained Tasks controls", () => {
  it("without a generation proof, does not mount Tasks for Force and keeps legacy Force stop", async () => {
    mocks.runStop = { state: "unresponsive", runId: RunId.make("run-live") };
    mocks.forceStopLegacy.mockResolvedValue({
      _tag: "Success",
      value: { outcome: "stopped", sharedWithThreadIds: [] },
    });
    act(() => root.render(<ThreadDetailScreen {...makeProps()} />));
    expect(mocks.targetedCalls).toEqual([null]);

    const forceAction = mocks.capturedFloatingStatus?.action;
    expect(forceAction?.label).toBe("Force stop");
    await act(async () => forceAction!.onPress());
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(mocks.applyTaskAction).not.toHaveBeenCalled();
    expect(mocks.forceStopLegacy).toHaveBeenCalledExactlyOnceWith({
      environmentId: EnvironmentId.make("env-local"),
      input: { threadId: ThreadId.make("thread"), runId: RunId.make("run-live") },
    });

    // When threadForceStop is not advertised, no Force stop is offered without a generation proof.
    act(() =>
      root.render(
        <ThreadDetailScreen
          {...makeProps({
            capabilities: {
              repositoryIdentity: false,
              threadTasksV1: true,
              threadTaskActionsV1: true,
            },
          })}
        />,
      ),
    );
    expect(mocks.capturedFloatingStatus?.action).toBeNull();
  });

  it("with a proven attempt generation, mounts targeted Force only when unresponsive, rejects replaced attempts, and dispatches immediately", async () => {
    const genLive = "2".repeat(64);
    const genReplaced = "9".repeat(64);
    act(() =>
      root.render(<ThreadDetailScreen {...makeProps()} forceStopProvenGeneration={genLive} />),
    );
    expect(mocks.targetedCalls).toEqual([null]);

    mocks.runStop = { state: "unresponsive", runId: RunId.make("run-live") };
    // Replaced attempt (mismatched generation) hides Force and does not fall back to legacy Force.
    act(() =>
      root.render(<ThreadDetailScreen {...makeProps()} forceStopProvenGeneration={genReplaced} />),
    );
    expect(mocks.capturedFloatingStatus?.action).toBeNull();

    mocks.applyTaskAction.mockResolvedValue({
      kind: "receipt",
      receipt: {
        operationId: "94b1a75a-b872-4f90-ad16-88773835ae6e",
        revision: 1,
        selectionKind: "row",
        settled: true,
        requestedAt: DateTime.makeUnsafe("2026-10-22T00:00:05.000Z"),
        totals: {
          accepted: 0,
          outstanding: 0,
          confirmed: 0,
          ended: 0,
          refused: 1,
          unsupported: 0,
          failed: 0,
        },
      },
    });
    act(() =>
      root.render(<ThreadDetailScreen {...makeProps()} forceStopProvenGeneration={genLive} />),
    );
    expect(mocks.targetedCalls.at(-1)).toEqual({
      environmentId: EnvironmentId.make("env-local"),
      threadId: ThreadId.make("thread"),
      targets: [{ kind: "run", runId: RunId.make("run-live") }],
    });

    const forceAction = mocks.capturedFloatingStatus?.action;
    expect(forceAction?.label).toBe("Force stop");
    await act(async () => forceAction!.onPress());

    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(mocks.applyTaskAction).toHaveBeenCalledExactlyOnceWith({
      environmentId: EnvironmentId.make("env-local"),
      expectedAccessKey: "test-session-access",
      threadId: ThreadId.make("thread"),
      selection: expect.objectContaining({
        kind: "row",
        action: "forceStop",
        locator: { kind: "run", runId: RunId.make("run-live") },
        expectedGeneration: genLive,
      }),
    });
    expect(mocks.forceStopLegacy).not.toHaveBeenCalled();
    expect(mocks.alert).toHaveBeenCalledWith("Force stop update", "Changed before stop could run");
  });

  it("requires runId on older servers and dispatches legacy Force stop immediately without confirm", async () => {
    mocks.forceStopLegacy.mockResolvedValue({
      _tag: "Success",
      value: { outcome: "stopped", sharedWithThreadIds: [] },
    });
    mocks.runStop = { state: "unresponsive" };
    act(() =>
      root.render(
        <ThreadDetailScreen
          {...makeProps({ capabilities: { repositoryIdentity: false, threadForceStop: true } })}
        />,
      ),
    );
    expect(mocks.capturedFloatingStatus?.action).toBeNull();

    mocks.runStop = { state: "unresponsive", runId: RunId.make("run-old") };
    act(() =>
      root.render(
        <ThreadDetailScreen
          {...makeProps({ capabilities: { repositoryIdentity: false, threadForceStop: true } })}
        />,
      ),
    );
    await act(async () => mocks.capturedFloatingStatus!.action!.onPress());
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(mocks.forceStopLegacy).toHaveBeenCalledExactlyOnceWith({
      environmentId: EnvironmentId.make("env-local"),
      input: { threadId: ThreadId.make("thread"), runId: RunId.make("run-old") },
    });
  });

  it("opens Tasks on background status disclosure while preserving immediate Stop thread action", async () => {
    const onOpenTasksInspector = vi.fn();
    mocks.interruptTurn.mockResolvedValue({ _tag: "Success" });
    const bgTasks = [
      {
        taskId: "bg-1",
        kind: "command" as const,
        label: "vitest watch",
      },
    ];
    act(() =>
      root.render(
        <ThreadDetailScreen
          {...makeProps({
            pendingBackgroundTasks: bgTasks,
            onOpenTasksInspector,
          })}
        />,
      ),
    );

    const line = mocks.capturedStatusLines.find((entry) => entry.key === "background")!;
    expect(line.action.label).toBe("Stop thread");

    // Disclosure opens Tasks, not ThreadBackgroundWork.
    act(() => line.onOpen?.());
    expect(onOpenTasksInspector).toHaveBeenCalledTimes(1);
    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(mocks.interruptTurn).not.toHaveBeenCalled();

    // Broad Stop dispatches immediately without confirmation or opening Tasks.
    await act(async () => line.action.onPress());
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(mocks.interruptTurn).toHaveBeenCalledExactlyOnceWith({
      environmentId: EnvironmentId.make("env-local"),
      input: { threadId: ThreadId.make("thread") },
    });
    expect(onOpenTasksInspector).toHaveBeenCalledTimes(1);

    // Older server without threadTasksV1 keeps ThreadBackgroundWork sheet and legacy Stop label.
    act(() => root.unmount());
    root = createRoot(container);
    act(() =>
      root.render(
        <ThreadDetailScreen
          {...makeProps({
            capabilities: { repositoryIdentity: false },
            pendingBackgroundTasks: bgTasks,
            onOpenTasksInspector,
          })}
        />,
      ),
    );
    const oldLine = mocks.capturedStatusLines.find((entry) => entry.key === "background")!;
    expect(oldLine.action.label).toBe("Stop");
    act(() => oldLine.onOpen?.());
    expect(mocks.navigate).toHaveBeenCalledWith("ThreadBackgroundWork", {
      environmentId: EnvironmentId.make("env-local"),
      threadId: ThreadId.make("thread"),
    });
  });

  it("does not mount a targeted Force reader when connection status hides the Force banner", () => {
    mocks.runStop = { state: "unresponsive", runId: RunId.make("run-live") };
    act(() =>
      root.render(
        <ThreadDetailScreen
          {...makeProps()}
          forceStopProvenGeneration={"2".repeat(64)}
          connectionStateLabel="offline"
          connectionError="Lost connection"
        />,
      ),
    );
    expect(mocks.capturedFloatingStatus?.kind).toBe("connection");
    expect(mocks.targetedCalls).toEqual([null]);
  });

  it("expands a collapsed user-input card when Tasks focuses that named request and clears on unmount", () => {
    const reqId = RuntimeRequestId.make("req-focus-1");
    const props: ThreadDetailScreenProps = {
      ...makeProps(),
      activePendingUserInput: {
        requestId: reqId,
        createdAt: "2026-10-22T00:00:00.000Z",
        questions: [],
        responseCapability: "live",
      } as unknown as ThreadDetailScreenProps["activePendingUserInput"],
    };
    act(() => root.render(<ThreadDetailScreen {...props} />));
    expect(mocks.capturedUserInput?.requestId).toBe(reqId);
    expect(mocks.capturedUserInput?.collapsed).toBe(false);

    // User collapses the card.
    act(() => mocks.capturedUserInput!.onToggleCollapsed());
    expect(mocks.capturedUserInput?.collapsed).toBe(true);

    // Focusing a DIFFERENT request leaves this card collapsed.
    act(() =>
      requestThreadPendingRequestFocus(
        `${props.environmentId}:${props.selectedThread.id}`,
        RuntimeRequestId.make("req-other"),
      ),
    );
    expect(mocks.capturedUserInput?.collapsed).toBe(true);

    // Focusing THIS named request expands the card again.
    act(() =>
      requestThreadPendingRequestFocus(`${props.environmentId}:${props.selectedThread.id}`, reqId),
    );
    expect(mocks.capturedUserInput?.collapsed).toBe(false);

    // User can still collapse it again afterward.
    act(() => mocks.capturedUserInput!.onToggleCollapsed());
    expect(mocks.capturedUserInput?.collapsed).toBe(true);

    // Unmounting clears the thread's pending request focus.
    act(() => root.unmount());
    expect(
      pendingThreadRequestFocus(`${props.environmentId}:${props.selectedThread.id}`),
    ).toBeNull();
  });

  it("forwards cancellingWorktreeSetup to ThreadComposer while keeping Stop thread on the broad background control", () => {
    act(() =>
      root.render(
        <ThreadDetailScreen
          {...makeProps({
            pendingBackgroundTasks: [{ taskId: "bg-1", kind: "command", description: "vitest" }],
          })}
          canStopThread
          cancellingWorktreeSetup
        />,
      ),
    );
    expect(mocks.capturedComposer?.canStopThread).toBe(true);
    expect(mocks.capturedComposer?.cancellingWorktreeSetup).toBe(true);
    const bgLine = mocks.capturedStatusLines.find((entry) => entry.key === "background")!;
    expect(bgLine.action.label).toBe("Stop thread");
  });

  it("exposes the pending reason in accessibilityHint while model-owned background Stop is pending without changing gate-off labels", () => {
    act(() =>
      root.render(
        <ThreadDetailScreen
          {...makeProps({
            pendingBackgroundTasks: [
              { taskId: "remote-1", kind: "subagent", description: "Remote task" },
            ],
          })}
          composerStop={{
            snapshot: {
              action: { kind: "guarded_remote", enabled: true, label: "stop_thread" },
              handlesPress: true,
              phase: "pending",
              feedback: { headline: "pending", entries: [] },
              notice: null,
              canDismiss: true,
            },
            press: async () => ({ kind: "guarded" }),
            dismiss: () => {},
          }}
        />,
      ),
    );
    const pendingLine = mocks.capturedStatusLines.find((entry) => entry.key === "background")!;
    expect(pendingLine.action.disabled).toBe(true);
    expect(pendingLine.action.label).toBe("Stopping...");
    expect(pendingLine.action.accessibilityLabel).toBe("Stop thread");
    expect(pendingLine.action.accessibilityHint).toBe("Stopping...");

    // Gate off: existing label, accessibilityLabel, and omitted hint stay unchanged.
    act(() =>
      root.render(
        <ThreadDetailScreen
          {...makeProps({
            pendingBackgroundTasks: [{ taskId: "bg-1", kind: "command", description: "vitest" }],
          })}
        />,
      ),
    );
    const gateOffLine = mocks.capturedStatusLines.find((entry) => entry.key === "background")!;
    expect(gateOffLine.action.disabled).toBe(false);
    expect(gateOffLine.action.label).toBe("Stop thread");
    expect(gateOffLine.action.accessibilityLabel).toBe("Stop thread");
    expect(gateOffLine.action.accessibilityHint).toBeUndefined();
  });

  it("derives composer stopPending solely from snapshot.phase while handlesPress is true, and keeps legacy stopPending when handlesPress is false", () => {
    // Model-owned settled snapshot must NOT inherit a stale legacy stopPending=true.
    act(() =>
      root.render(
        <ThreadDetailScreen
          {...makeProps()}
          stopPending
          composerStop={{
            snapshot: {
              action: { kind: "guarded_remote", enabled: true, label: "stop_thread" },
              handlesPress: true,
              phase: "settled",
              feedback: { headline: "unverified", entries: [] },
              notice: null,
              canDismiss: true,
            },
            press: async () => ({ kind: "guarded" }),
            dismiss: () => {},
          }}
        />,
      ),
    );
    expect(mocks.capturedComposer).toMatchObject({
      canStopThread: true,
      guardedStopHandlesPress: true,
      stopPending: false,
    });

    // Model-owned pending snapshot drives stopPending=true even when legacy stopPending is false.
    act(() =>
      root.render(
        <ThreadDetailScreen
          {...makeProps()}
          stopPending={false}
          composerStop={{
            snapshot: {
              action: { kind: "ordinary", enabled: true, label: "stop_thread" },
              handlesPress: true,
              phase: "pending",
              feedback: null,
              notice: null,
              canDismiss: false,
            },
            press: async () => ({ kind: "ignored", reason: "in_flight" }),
            dismiss: () => {},
          }}
        />,
      ),
    );
    expect(mocks.capturedComposer).toMatchObject({
      canStopThread: true,
      guardedStopHandlesPress: true,
      stopPending: true,
    });

    // Gate off (handlesPress false): legacy stopPending controls ThreadComposer unchanged.
    act(() => root.render(<ThreadDetailScreen {...makeProps()} stopPending />));
    expect(mocks.capturedComposer).toMatchObject({
      canStopThread: false,
      guardedStopHandlesPress: false,
      stopPending: true,
    });
  });

  it("wakes the project of a thread its snooze hides, after the thread's own snooze", async () => {
    mocks.project = { snoozedUntil: INDEFINITE_SNOOZE_UNTIL };
    mocks.wakeProject.mockResolvedValue({ _tag: "Success" });
    const props = makeProps();
    const renderSnoozed = (snoozedUntil: string | null) =>
      act(() =>
        root.render(
          <ThreadDetailScreen
            {...props}
            selectedThread={{ ...props.selectedThread, snoozedUntil }}
          />,
        ),
      );
    renderSnoozed(INDEFINITE_SNOOZE_UNTIL);
    expect(mocks.capturedStatusLines).toMatchObject([
      { label: "Snoozed", action: { label: "Wake now" } },
    ]);
    renderSnoozed(null);
    expect(mocks.capturedStatusLines).toMatchObject([
      { label: "Project snoozed", action: { label: "Wake project", disabled: false } },
    ]);
    await act(async () => mocks.capturedStatusLines[0]!.action.onPress());
    expect(mocks.wakeProject).toHaveBeenCalledExactlyOnceWith(mocks.project);
    // A team host guest can use the thread, but its host refuses project changes.
    mocks.canWakeProject = false;
    renderSnoozed(null);
    expect(mocks.capturedStatusLines).toMatchObject([{ label: "Project snoozed", action: null }]);
  });

  it("retains a newer Dismiss request when an older model-owned background Stop succeeds", async () => {
    const followup = Promise.withResolvers<MobileComposerStopPressResult>();
    const visit = Promise.withResolvers<{ readonly _tag: "Success" }>();
    mocks.visitThread.mockReturnValue(visit.promise);
    const localWorkSnapshot = presentationFixture.local_work as ComposerStopSnapshot;
    const followUpPendingSnapshot =
      presentationFixture.local_work_follow_up_pending as ComposerStopSnapshot;
    const clearedSnapshot = presentationFixture.cleared as ComposerStopSnapshot;
    const renderView = (taskId: string, snapshot = localWorkSnapshot) => {
      const props = makeProps({
        pendingBackgroundTasks: [{ taskId, kind: "subagent", description: taskId }],
      });
      root.render(
        <ThreadDetailScreen
          {...props}
          selectedThread={{
            ...props.selectedThread,
            snoozedUntil: "2000-01-01T00:00:00.000Z",
          }}
          composerStop={{
            snapshot,
            press: () => followup.promise,
            dismiss: () => {},
          }}
        />,
      );
    };
    const statusAction = (key: "background" | "lifecycle") =>
      mocks.capturedStatusLines.find((line) => line.key === key)!.action;

    try {
      act(() => renderView("old-remote-task"));
      act(() => statusAction("background").onPress());
      mocks.capturedStopFeedback = null;
      act(() => renderView("old-remote-task", followUpPendingSnapshot));
      expect(statusAction("background").disabled).toBe(true);
      expect(statusAction("lifecycle").disabled).toBe(false);
      expect(statusAction("lifecycle").accessibilityLabel).toBe("Dismiss");
      expect(container.querySelector('[data-testid="stop-feedback-card"]')).not.toBeNull();
      expect(mocks.capturedStopFeedback).toMatchObject({
        phase: "pending",
        handlesPress: true,
        notice: "local_work",
        canDismiss: true,
        feedback: {
          headline: "unverified",
          entries: [expect.objectContaining({ state: "unverified", reason: "local_work" })],
        },
      });

      // Dismiss takes the legacy status slot while the model-owned background follow-up is still held.
      mocks.capturedStopFeedback = null;
      act(() => statusAction("lifecycle").onPress());
      expect(mocks.visitThread).toHaveBeenCalledTimes(1);
      expect(statusAction("lifecycle").disabled).toBe(true);
      expect(container.querySelector('[data-testid="stop-feedback-card"]')).not.toBeNull();
      expect(mocks.capturedStopFeedback).toMatchObject({
        phase: "pending",
        handlesPress: true,
        notice: "local_work",
        canDismiss: true,
        feedback: {
          headline: "unverified",
          entries: [expect.objectContaining({ state: "unverified", reason: "local_work" })],
        },
      });

      // Background tasks change and the older model-owned Stop resolves with a legacy success.
      await act(async () => {
        renderView("different-remote-task", clearedSnapshot);
        followup.resolve({ kind: "legacy", result: AsyncResult.success({ sequence: 1 }) });
      });
      expect(container.querySelector('[data-testid="stop-feedback-card"]')).toBeNull();

      // The newer in-flight Dismiss request must still hold the slot (disabled=true) so no duplicate visit runs.
      const stillPending = statusAction("lifecycle").disabled;
      if (!stillPending) act(() => statusAction("lifecycle").onPress());
      expect({ stillPending, commands: mocks.visitThread.mock.calls.length }).toEqual({
        stillPending: true,
        commands: 1,
      });

      // Completing the visit releases its own slot via the existing identity check.
      await act(async () => visit.resolve({ _tag: "Success" }));
      expect(statusAction("lifecycle").disabled).toBe(false);
    } finally {
      await act(async () => visit.resolve({ _tag: "Success" }));
    }
  });
});
