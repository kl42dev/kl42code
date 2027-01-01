import type {
  ComposerStopController,
  ComposerStopSnapshot,
} from "@t3tools/client-runtime/state/remote-composer-stop";
import {
  createComposerStopStore,
  createRemoteComposerStop,
} from "@t3tools/client-runtime/state/remote-composer-stop";
import presentationFixture from "@t3tools/client-runtime/state/remote-composer-stop.fixture.json";
import {
  initialThreadTasksState,
  selectThreadTasks,
} from "@t3tools/client-runtime/state/thread-tasks";
import {
  createEnvironmentThreadDetailAtoms,
  createEnvironmentThreadStateAtoms,
} from "@t3tools/client-runtime/state/threads";
import {
  AuthOrchestrationOperateScope,
  CommandId,
  EnvironmentId,
  MessageId,
  NodeId,
  ORCHESTRATION_V2_WS_METHODS,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  REMOTE_COMPOSER_STOP_MAX_TARGETS,
  RemoteComposerStopFeedbackV1,
  RunId,
  ThreadId,
  ThreadTasksError,
  type AuthSessionState,
  type ScopedThreadRef,
  type ServerConfig,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import {
  act,
  createContext,
  Profiler,
  use,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../../../../../packages/client-runtime/src/connection/model.ts";
import { EnvironmentRegistry, EnvironmentSupervisor } from "@t3tools/client-runtime/connection";
import { EnvironmentCacheStore } from "../../../../../packages/client-runtime/src/platform/persistence.ts";
import type { WsRpcProtocolClient } from "../../../../../packages/client-runtime/src/rpc/protocol.ts";
import type { RpcSession } from "../../../../../packages/client-runtime/src/rpc/session.ts";
import {
  v2Now,
  v2Projection,
} from "../../../../../packages/client-runtime/src/state/orchestrationV2TestFixtures.ts";
import { ThreadSnapshotLoader } from "../../../../../packages/client-runtime/src/state/threadSnapshotHttp.ts";
import wireFixture from "../../../../../packages/contracts/src/__fixtures__/remoteComposerStop.json";
import type { PendingUserInput } from "../../lib/threadActivity";
import type { PendingThreadCreation } from "../../state/pending-thread-creation";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import {
  EMPTY_COMPOSER_STOP_SNAPSHOT,
  useMobileComposerStopBinding,
  useRetainMobileComposerStop,
} from "../../state/remoteComposerStop";

const RAW_PROTOCOL_TAGS = [
  "guarded_remote",
  "interrupt_run",
  "phase_unsupported",
  "unproven_binding",
  "stale_generation",
  "mode_limit",
  "thread_deleted",
  "peer_offline",
  "peer_unsupported",
  "cohort_exceeded",
  "local_work",
  "already_ended",
  "connect_directly",
  "permission_denied",
  "no_work",
  "stop_thread",
  "stop_agent",
  "open_child",
  "trusted-operator",
] as const;

const decodeFeedbackFrame = Schema.decodeUnknownSync(RemoteComposerStopFeedbackV1);

const { Slot, mocks } = vi.hoisted(() => ({
  Slot: ({ children }: { children?: ReactNode }) => children,
  mocks: {
    navigate: vi.fn(),
    dispatch: vi.fn(),
    selectDetail: vi.fn(),
    recoverFailedThreadDraft: vi.fn(),
    clearCreationOutcome: vi.fn(),
    transition: {} as Record<string, (event: { data: { closing: boolean } }) => void>,
    draftRouteAppeared: false,
    alert: vi.fn(),
    confirm: vi.fn(),
    openDirectThread: vi.fn(),
    openLinkedThreadRead: vi.fn(),
    keyboardDismiss: vi.fn(),
    openThreadLinkCalls: [] as Array<
      readonly [EnvironmentId | null, { readonly readPeerNames?: boolean } | undefined]
    >,
    environmentsHookCalls: 0,
    environmentPresentations: new Map<
      EnvironmentId,
      { readonly connection: { readonly phase: string } }
    >(),
    linkedEnvironmentNames: new Map<EnvironmentId, string>(),
    peerNameQueries: [] as Array<EnvironmentId | null>,
    interruptTurn: vi.fn(),
    reportAtomCommandResult: vi.fn(),
    announceForAccessibility: vi.fn(),
    announceForAccessibilityWithOptions: vi.fn(),
    platformOs: "ios" as "ios" | "android",
    canOperateThread: true,
    activePendingUserInput: null as PendingUserInput | null,
    interruptibleRunId: null as RunId | null,
    canResume: false,
    queueHeld: false,
    pendingBackgroundTasks: [] as Array<{
      readonly taskId: string;
      readonly kind: "command" | "subagent";
      readonly label: string;
    }>,
    selectedThreadCreation: null as PendingThreadCreation | null,
    selectedThreadRef: {
      environmentId: "env-local" as EnvironmentId,
      threadId: "thread-1" as ThreadId,
    } as ScopedThreadRef,
    serverConfig: {
      environment: {
        capabilities: {
          repositoryIdentity: false,
          threadTasksV1: true,
          threadTaskActionsV1: true,
          threadStop: true,
          threadForceStop: true,
          remoteComposerStopReadV1: true,
        },
      },
      providers: [],
      usageLimitSources: [],
    } as unknown as ServerConfig,
    controllers: new Map<string, ComposerStopController<unknown>>(),
    bindStopOverride: undefined as
      | ((thread: ScopedThreadRef) => ComposerStopController<unknown>)
      | undefined,
    localSetup: false,
    startLocal: vi.fn(),
    cancelSetup: vi.fn(),
    captureFocus: vi.fn(),
    detailRefReady: true,
    threadMissing: false,
    detailStatus: "ready" as "ready" | "deleted",
    navState: undefined as
      | {
          readonly key?: string;
          readonly index: number;
          readonly routes: ReadonlyArray<{
            readonly key: string;
            readonly name: string;
            readonly params?: object;
          }>;
        }
      | undefined,
    capturedComposerProps: null as {
      readonly canStopThread: boolean;
      readonly guardedStopHandlesPress?: boolean;
      readonly stopPending?: boolean;
      readonly canOperateThread: boolean;
      readonly onStopThread: () => void;
      readonly onResumeQueue: (() => Promise<void>) | null;
      readonly serverConfig: ServerConfig | null;
    } | null,
    composerRenderCount: 0,
  },
}));

function routeKey(thread: ScopedThreadRef, access: string) {
  return `${thread.environmentId}:${thread.threadId}:${access}`;
}

function makeStubController(initial: ComposerStopSnapshot = EMPTY_COMPOSER_STOP_SNAPSHOT) {
  let snapshot = initial;
  const listeners = new Set<() => void>();
  let subscriberCount = 0;
  const press = vi.fn<ComposerStopController<unknown>["press"]>(async () => ({ kind: "guarded" }));
  const dismiss = vi.fn(() => {
    snapshot = {
      ...snapshot,
      phase: "cleared",
      feedback: null,
      notice: null,
      canDismiss: false,
    };
    for (const listener of listeners) listener();
  });
  const controller: ComposerStopController<unknown> = {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      subscriberCount += 1;
      return () => {
        if (listeners.delete(listener)) {
          subscriberCount -= 1;
        }
      };
    },
    press,
    dismiss,
  };
  return {
    controller,
    press,
    dismiss,
    getSubscriberCount: () => subscriberCount,
    setSnapshot: (next: ComposerStopSnapshot) => {
      snapshot = next;
      for (const listener of listeners) listener();
    },
  };
}

function makeSelectedThread(ref: ScopedThreadRef) {
  return {
    environmentId: ref.environmentId,
    id: ref.threadId,
    projectId: ProjectId.make("project-1"),
    title: "Remote thread",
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
    pendingBackgroundTasks: mocks.pendingBackgroundTasks,
    snoozedUntil: null,
    settledOverride: null,
    limitRecovery: null,
    goal: null,
    delegatedFrom: null,
    linkOrigin: null,
    source: {
      id: ref.threadId,
      projectId: ProjectId.make("project-1"),
      title: "Remote thread",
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
      pendingRuntimeRequest: null,
    },
  };
}

vi.mock("react-native", () => ({
  Platform: {
    get OS() {
      return mocks.platformOs;
    },
  },
  AccessibilityInfo: {
    announceForAccessibility: (...args: unknown[]) => mocks.announceForAccessibility(...args),
    announceForAccessibilityWithOptions: (...args: unknown[]) =>
      mocks.announceForAccessibilityWithOptions(...args),
  },
  AppState: { addEventListener: () => ({ remove: () => {} }) },
  Keyboard: { dismiss: () => mocks.keyboardDismiss() },
  View: ({ children, className }: { children?: ReactNode; className?: string }) => (
    <div data-classname={className}>{children}</div>
  ),
  ScrollView: ({ children, style }: { children?: ReactNode; style?: object }) => (
    <div data-testid="stop-feedback-scroll" data-style={JSON.stringify(style ?? {})}>
      {children}
    </div>
  ),
  Pressable: (props: {
    accessibilityRole?: string;
    accessibilityLabel?: string;
    accessibilityHint?: string | undefined;
    disabled?: boolean;
    onPress?: () => void;
    children?: ReactNode;
  }) => (
    <button
      type="button"
      role={props.accessibilityRole === "link" ? "link" : "button"}
      aria-label={props.accessibilityLabel}
      aria-description={props.accessibilityHint}
      disabled={props.disabled === true}
      onClick={props.disabled === true ? undefined : props.onPress}
    >
      {props.children}
    </button>
  ),
  useWindowDimensions: () => ({ width: 390, height: 844 }),
}));
const TestRouteContext = createContext<{
  readonly key: string;
  readonly name: string;
  readonly params?: { readonly environmentId?: string; readonly threadId?: string };
} | null>(null);

vi.mock("@react-navigation/native", () => ({
  StackActions: {
    replace: (name: string, params?: unknown) => ({ type: "REPLACE", name, params }),
  },
  useNavigation: () => ({
    navigate: mocks.navigate,
    setParams: vi.fn(),
    dispatch: mocks.dispatch,
    getState: () => mocks.navState,
    addListener: (type: string, listener: (typeof mocks.transition)["transitionEnd"]) => {
      mocks.transition[type] = listener;
      return () => {};
    },
  }),
  useNavigationState: (selector: (state: typeof mocks.navState) => unknown) =>
    selector(mocks.navState),
  useFocusEffect: () => {},
  useIsFocused: () => {
    const route = use(TestRouteContext);
    if (mocks.navState === undefined || route === null) return true;
    return mocks.navState.routes[mocks.navState.index]?.key === route.key;
  },
  useRoute: () =>
    use(TestRouteContext) ?? {
      key: "Thread-default",
      name: "Thread",
      params: {
        environmentId: String(mocks.selectedThreadRef.environmentId),
        threadId: String(mocks.selectedThreadRef.threadId),
      },
    },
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
vi.mock("expo-crypto", () => ({ randomUUID: () => "00000000-0000-4000-8000-000000000000" }));
vi.mock("@legendapp/list/keyboard", () => ({
  useKeyboardScrollToEnd: () => ({ freeze: { set: () => {} }, scrollMessageToEnd: async () => {} }),
}));
vi.mock("@effect/atom-react", () => ({
  useAtomMount: () => {},
  useAtomValue: (atom: { key?: string }) => {
    if (atom?.key === "composerErrors") return {};
    if (atom?.key === "preferences") return { _tag: "Initial", waiting: false };
    return null;
  },
}));
vi.mock("@t3tools/client-runtime/state/runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@t3tools/client-runtime/state/runtime")>();
  return {
    ...actual,
    reportAtomCommandResult: (...args: unknown[]) => mocks.reportAtomCommandResult(...args),
  };
});
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({
    children,
    accessibilityLiveRegion,
  }: {
    children?: ReactNode;
    accessibilityLiveRegion?: string;
  }) => (
    <span aria-live={accessibilityLiveRegion === "polite" ? "polite" : undefined}>{children}</span>
  ),
}));
vi.mock("../../components/ui/AppBar", () => ({ AppBar: () => null }));
vi.mock("../../components/ui/Dialog", () => ({
  alert: mocks.alert,
  confirm: mocks.confirm,
}));
vi.mock("../../components/ui/EmptyState", () => ({ EmptyState: () => null }));
vi.mock("../../components/ui/ScreenContent", () => ({ ScreenContent: Slot }));
vi.mock("../../components/ui/ScreenScrollView", () => ({ ScreenScrollView: Slot }));
vi.mock("../../components/ui/useBarInset", () => ({ useBarOverlap: () => 0 }));
vi.mock("../../components/ComposerSurface", () => ({ useComposerBottomInset: () => 0 }));
vi.mock("../../components/LoadingScreen", () => ({ LoadingScreen: () => null }));
vi.mock("../../components/RenderErrorBoundary", () => ({
  RenderErrorBoundary: Slot,
  RenderFailureView: () => null,
}));
vi.mock("../../components/RetryProviderHostRecoveryButton", () => ({
  RetryProviderHostRecoveryButton: () => null,
}));
vi.mock("../../native/NativeLayoutObserver", () => ({ NativeLayoutObserver: () => null }));
vi.mock("../../native/NativeWorkspaceColumns", () => ({
  useNativeWorkspaceColumnsSupported: () => false,
}));
vi.mock("../../native/native-glass", () => ({ NATIVE_LIQUID_GLASS_SUPPORTED: false }));
vi.mock("../../native/native-layout-metrics", () => ({
  useDeviceType: () => "phone",
  useNativeColumnLayoutMetrics: () => null,
}));
vi.mock("../../native/useOpenPullRequest", () => ({ useOpenPullRequest: () => vi.fn() }));
vi.mock("../home/useChatMode", () => ({ getMobileSidebarMode: () => "code" }));
vi.mock("../layout/AdaptiveWorkspaceLayout", () => ({
  Inspector: () => null,
  useAdaptiveWorkspaceLayout: () => ({ layout: { variant: "phone" }, showInspector: vi.fn() }),
  useWorkspacePaneState: () => ({ inspectorVisible: false }),
}));
vi.mock("../layout/inspector-bar-store", async () => {
  const React = await import("react");
  return { InspectorColumnVisibleContext: React.createContext(false) };
});
vi.mock("../layout/workspace-content-width", () => ({
  useWorkspaceContentWidth: () => null,
  WorkspaceSettledContentWidthContext: Slot,
  useWorkspaceSettledContentWidth: () => 390,
}));
vi.mock("../layout/workspace-inspector-sheet", async () => {
  const React = await import("react");
  return { InspectorSheetContext: React.createContext(null) };
});
vi.mock("../layout/workspace/useAndroidWorkspaceNavigation", () => ({
  useAndroidWorkspaceBack: () => {},
  useWorkspaceBackNavigation: () => () => {},
}));
vi.mock("../layout/workspace/useSelectWorkspaceDetail", () => ({
  useSelectWorkspaceDetail: () => mocks.selectDetail,
}));
vi.mock("../layout/workspace/useSystemWorkspaceTabBar", () => ({
  useSidebarWorkspaceTabs: () => "none",
}));
vi.mock("../layout/workspace/WorkspaceTabsContext", () => ({
  useWorkspaceTabs: () => null,
}));
vi.mock("../files/thread-file-navigator-pane", () => ({ ThreadFileNavigatorPane: () => null }));
vi.mock("../keyboard/hardwareKeyboardCommands", () => ({
  useFocusedThreadTasksOpener: () => {},
}));
vi.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeAppearance: "dark" }),
}));
vi.mock("../settings/settings-navigation", () => ({ openSettings: vi.fn() }));
vi.mock("../terminal/terminalLaunchContext", () => ({
  resolvePreferredThreadWorktreePath: () => null,
  stagePendingTerminalLaunch: () => {},
}));
vi.mock("../terminal/terminalMenu", () => ({
  buildTerminalMenuSessions: () => [],
  nextOpenTerminalId: () => "term-1",
  resolveProjectScriptTerminalId: () => "term-1",
}));
vi.mock("../voice-input/VoiceInputProvider", () => ({
  useGlobalVoiceInput: () => ({
    session: { ownerKey: null, controller: { currentState: { phase: "idle" } } },
  }),
}));
vi.mock("../devices/threadDevicePreviews", () => ({ threadDevicePreviews: () => [] }));
vi.mock("../browser/ThreadBrowserFloat", () => ({ ThreadBrowserFloat: () => null }));
vi.mock("../../lib/modelOptions", () => ({ isModelSelectionUnavailable: () => false }));
vi.mock("../../lib/uuid", () => ({ uuidv4: () => "00000000-0000-4000-8000-000000000000" }));
vi.mock("../../connection/catalog", () => ({ environmentCatalog: { sessionGenerationAtom: {} } }));
vi.mock("../../state/atom-registry", () => ({
  appAtomRegistry: { get: () => null },
}));
vi.mock("../../state/device", () => ({ deviceEnvironment: { state: () => ({}) } }));
vi.mock("../../state/edit-pending-thread-message", () => ({
  editPendingThreadMessage: async () => false,
}));
vi.mock("../../state/entities", () => ({
  useChildThreadInputs: () => [],
  useLiveThreadLinkLabels: (markdown: string) => markdown,
  useProjects: () => [],
  useServerConfigs: () => new Map(),
  useThreadReportedModelSelection: () => null,
  useThreadShell: () => null,
}));
vi.mock("../../state/new-task-draft-key", () => ({
  restoredNewTaskDraftKey: (messageId: string) => `new-task:restored-${messageId}`,
}));
vi.mock("../../state/orchestration", () => ({
  orchestrationEnvironment: {
    forceStopThread: {
      key: "forceStopLegacy",
      permissionAtom: () => ({ key: "forceStopLegacy" }),
    },
  },
}));
vi.mock("../../state/pending-thread-creation", () => ({
  clearPendingThreadCreationOutcome: () => mocks.clearCreationOutcome(),
}));
vi.mock("../../state/sidebar-group-focus", () => ({
  captureNewThreadGroupFocus: mocks.captureFocus,
}));
vi.mock("../../state/preferences", () => ({ mobilePreferencesAtom: { key: "preferences" } }));
vi.mock("../../state/preview", () => ({ useThreadServerBrowserTabs: () => ({ tabs: [] }) }));
vi.mock("../../state/query", () => ({ useEnvironmentQuery: () => ({ data: null }) }));
vi.mock("../../state/recover-failed-thread-draft", () => ({
  recoverFailedThreadDraft: mocks.recoverFailedThreadDraft,
}));
vi.mock("../../state/presentation", () => ({ useIsTeamShare: () => false }));
vi.mock("../../state/session", () => ({
  readEnvironmentScope: () => mocks.canOperateThread,
  useEnvironmentScope: () => mocks.canOperateThread,
}));
vi.mock("../../state/team-scope", () => ({
  useTeamScope: () => ({ team: null, includes: () => true, settled: true }),
}));
vi.mock("../../state/shell", () => ({
  useEnvironmentShellReadiness: () => ({ cacheRead: true, status: "ready", hasError: false }),
}));
vi.mock("../../state/thread-composer-error", () => ({
  clearThreadComposerError: () => {},
  setThreadComposerError: () => {},
  threadComposerErrorsAtom: { key: "composerErrors" },
}));
vi.mock("../../state/threads", () => ({
  bindMobileComposerStop: (
    _registry: unknown,
    thread: ScopedThreadRef,
    options: { readonly access: string },
  ) => {
    if (mocks.bindStopOverride !== undefined) return mocks.bindStopOverride(thread);
    const key = routeKey(thread, options.access);
    let existing = mocks.controllers.get(key);
    if (existing === undefined) {
      existing = makeStubController().controller;
      mocks.controllers.set(key, existing);
    }
    return existing;
  },
  environmentThreadDetails: {
    runStopAtom: () => ({ key: "runStop" }),
    pendingRequestsAtom: () => ({ key: "pendingRequests" }),
  },
  environmentThreadShells: { threadShellAtom: () => ({ key: "shell" }) },
  threadEnvironment: {
    interruptTurn: { key: "interruptTurn" },
    resumeThreadQueue: { key: "resumeThreadQueue" },
    startTurn: { key: "startTurn" },
    setRuntimeMode: { key: "setRuntimeMode" },
    setInteractionMode: { key: "setInteractionMode" },
    loadEarlierHistory: { key: "loadEarlierHistory" },
    mergeBack: { key: "mergeBack" },
    unsnooze: { key: "unsnooze" },
    unsettle: { key: "unsettle" },
    updateMetadata: { key: "updateMetadata" },
    visit: { key: "visit" },
  },
}));
vi.mock("../../state/threadTasks", () => ({
  useTargetedThreadTasks: () => ({
    state: initialThreadTasksState,
    view: selectThreadTasks(initialThreadTasksState),
  }),
  useThreadTaskActionPermission: () => false,
  useThreadTaskActionPending: () => false,
  useApplyThreadTaskAction: () => vi.fn(),
  useResolveThreadTaskReceiptOutcome: () => vi.fn(),
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (cmd: { key?: string }) => {
    if (cmd.key === "startTurn") return mocks.startLocal;
    if (cmd.key === "cancelWorktreeSetup") return mocks.cancelSetup;
    if (cmd.key === "interruptTurn") return mocks.interruptTurn;
    return vi.fn(async () => ({ _tag: "Success" }));
  },
}));
vi.mock("../../state/use-composer-drafts", () => ({
  captureComposerDraftInsertion: () => ({ text: "", start: 0, end: 0 }),
  getComposerDraftSnapshot: () => ({ text: "" }),
  setFreshSessionPending: () => {},
  insertComposerDraftText: () => {},
}));
vi.mock("../../state/use-remote-environment-registry", () => ({
  useRemoteConnections: () => ({ onReconnectEnvironment: vi.fn() }),
  useRemoteConnectionStatus: () => ({ connectionState: "connected" }),
  useRemoteEnvironmentRuntime: () => ({
    connectionState: "connected",
    connectionAwaitingApproval: false,
    serverConfig: mocks.serverConfig,
  }),
}));
vi.mock("../../state/use-selected-thread-git-actions", () => ({
  useSelectedThreadGitActions: () => ({}),
}));
vi.mock("../../state/use-selected-thread-git-state", () => ({
  useSelectedThreadGitState: () => ({ summary: null }),
}));
vi.mock("../../state/use-selected-thread-requests", () => ({
  useQuestionRefusal: () => undefined,
  useSelectedThreadRequests: () => ({
    activePendingApproval: null,
    activePendingApprovals: [],
    respondingApprovalId: null,
    activePendingUserInput: mocks.activePendingUserInput,
    activePendingUserInputDrafts: {},
    activePendingUserInputAnswers: null,
    respondingUserInputId: null,
    onRespondToApproval: async () => undefined,
    onSelectUserInputOption: () => {},
    onChangeUserInputCustomAnswer: () => {},
    onSubmitUserInput: async () => {},
    onDismissUserInput: async () => {},
  }),
}));
vi.mock("../../state/use-selected-thread-worktree", () => ({
  useSelectedThreadWorktree: () => ({ selectedThreadCwd: "/repo" }),
}));
vi.mock("../../connection/runtime", () => ({ connectionAtomRuntime: Atom.runtime(Layer.empty) }));
vi.mock("../../state/server", () => ({
  serverEnvironment: { sessionCapabilitiesAtom: () => Atom.make(null) },
}));
vi.mock("../../state/use-terminal-session", () => ({
  useKnownTerminalSessions: () => ({ sessions: [] }),
}));
vi.mock("../../state/use-thread-composer-state", () => ({
  useThreadComposerState: (input?: { readonly stopActive?: boolean }) => {
    const route = use(TestRouteContext);
    const activeRef: ScopedThreadRef =
      route?.params?.environmentId && route.params.threadId
        ? {
            environmentId: EnvironmentId.make(route.params.environmentId),
            threadId: ThreadId.make(route.params.threadId),
          }
        : mocks.selectedThreadRef;
    const composerStop = useMobileComposerStopBinding(
      mocks.detailRefReady && input?.stopActive !== false ? activeRef : null,
      "direct",
    );
    const [legacyStopPending, setLegacyStopPending] = useState(false);
    return {
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      activeWorkStartedAt: null,
      isCompacting: false,
      compactBeforeSend: false,
      runlessWorkActive: false,
      extensionStatuses: [],
      providerSubagentStatus: null,
      selectedThreadAnnouncedRun: null,
      selectedThreadDetailBehindShell: false,
      selectedThreadFeed: [],
      pendingHandoff: null,
      selectedThreadActivityRun: null,
      feedbackSubmissions: [],
      dismissFeedback: () => {},
      managedHostRecovery: null,
      activeThreadBusy: false,
      interruptibleRunId: mocks.interruptibleRunId,
      hasInterruptibleManagedHostRecovery: false,
      queuedRunEdit: null,
      composerDraftKey: null,
      resolveDelivery: undefined,
      activeRunTarget: null,
      composerStop,
      stopPending: legacyStopPending,
      setStopPending: (_runId: RunId, pending: boolean) => setLegacyStopPending(pending),
      isSavingQueuedEdit: false,
      cancelQueuedRunEdit: () => {},
      onRemoveQueuedEditAttachment: () => {},
      selectedThreadQueueCount: 0,
      selectedThreadQueuedMessages: [],
      dispatchingQueuedMessageId: null,
      onChangeDraftMessage: () => {},
      onPickDraftMedia: async () => {},
      onPickDraftFiles: async () => {},
      onNativePasteImages: async () => false,
      onNativePasteText: async () => {},
      onRemoveDraftImage: () => {},
      canResume: mocks.canResume,
      resumableRunId: null,
      queueHeld: mocks.queueHeld,
      resumeBlockedReason: null,
      hasQueuedRuns: false,
      freshSessionPending: false,
      onSendMessage: async () => null,
      sideChatUnavailableReason: "unavailable",
      onSendCommand: async () => null,
      canSwitchThreadProvider: false,
      onUpdateInteractionMode: async () => {},
    };
  },
}));
vi.mock("../../state/use-thread-detail", () => ({
  useSelectedThreadDetailState: () => ({
    status: mocks.detailStatus,
    data: Option.some({
      ...v2Projection,
      thread: { ...v2Projection.thread, worktreePath: null },
      runs: [],
      messages: mocks.localSetup ? [{ role: "user", text: "Start work", attachments: [] }] : [],
    }),
    error: Option.none(),
    history: { hasMoreHistory: false, loading: false, error: null },
  }),
}));
vi.mock("../../state/use-thread-selection", () => ({
  useThreadSelection: () => {
    const route = use(TestRouteContext);
    const ref: ScopedThreadRef =
      route?.params?.environmentId && route.params.threadId
        ? {
            environmentId: EnvironmentId.make(route.params.environmentId),
            threadId: ThreadId.make(route.params.threadId),
          }
        : mocks.selectedThreadRef;
    const selectedThread = mocks.threadMissing ? null : makeSelectedThread(ref);
    return {
      selectedThread,
      selectedThreadCreation: mocks.selectedThreadCreation,
      selectedThreadDetailRef: mocks.detailRefReady ? ref : null,
      selectedThreadProject: {
        environmentId: ref.environmentId,
        id: ProjectId.make("project-1"),
        title: "Project",
        workspaceRoot: "/repo",
        scripts: [],
      },
      selectedEnvironmentConnection: { environmentLabel: "Local" },
    };
  },
}));
vi.mock("../../state/use-vcs-action-state", () => ({
  dismissGitActionResult: () => {},
  useGitActionProgress: () => null,
}));
vi.mock("../../state/vcs", () => ({
  vcsEnvironment: { status: () => ({}), cancelWorktreeSetup: { key: "cancelWorktreeSetup" } },
  vcsActionManager: { stateAtom: () => ({}) },
}));
vi.mock("../../state/workspace", () => ({ useConnectionsReady: () => true }));
vi.mock("@t3tools/client-runtime/state/thread-visits", () => ({
  createThreadVisitTracker: () => () => ({}),
}));
vi.mock("./AgentInspector", () => ({ AgentInspectorWhileVisible: () => null }));
vi.mock("./ChildThreadApprovals", () => ({ ChildThreadApprovals: () => null }));
vi.mock("./ComposerErrorNotice", () => ({ ComposerErrorNotice: () => null }));
vi.mock("./ComposerFeedback", () => ({ ComposerFeedback: () => null }));
vi.mock("./ComposerPopoverHost", () => ({ ComposerPopoverHost: Slot }));
vi.mock("./ComposerQueuedEdit", () => ({ ComposerQueuedEditBanner: () => null }));
vi.mock("./ComposerUsageLimits", () => ({ ComposerUsageLimits: () => null }));
vi.mock("./FreshSessionNotice", () => ({ FreshSessionNotice: () => null }));
vi.mock("./GitActionProgressOverlay", () => ({ GitActionProgressOverlay: () => null }));
vi.mock("./ManagedRuntimeModeNotice", () => ({ ManagedRuntimeModeNotice: () => null }));
vi.mock("./NewTaskDraftRouteScreen", () => ({
  NewTaskDraftRouteScreen: ({ routeAppeared }: { routeAppeared: boolean }) => {
    mocks.draftRouteAppeared = routeAppeared;
    return null;
  },
}));
vi.mock("./PendingApprovalCard", () => ({ PendingApprovalCard: () => null }));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/Button", () => ({ Button: () => null }));
vi.mock("../../components/ui/useAndroidControlSizing", () => ({
  useAndroidControlSizing: () => ({ scale: 1, smallIconSize: 16 }),
}));
vi.mock("./QuestionAttachments", () => ({ QuestionAttachments: () => null }));
vi.mock("../files/FileMarkdownPreview", () => ({
  useMarkdownPreviewStyles: () => ({ nativeTextStyle: {} }),
}));
vi.mock("../../native/SelectableMarkdownText", () => ({ SelectableMarkdownText: () => null }));
vi.mock("../browser/useOpenLoopbackLink", () => ({ useOpenLoopbackLink: () => () => false }));
vi.mock("./ProviderSubagentBar", () => ({ ProviderSubagentBar: () => null }));
vi.mock("../../state/threadRoster", () => ({
  useThreadRoster: () => null,
  useThreadRosterAccess: () => "unsupported",
  useThreadRosterPill: () => null,
}));
vi.mock("./ThreadComposer", () => ({
  COMPOSER_COLLAPSED_CHROME: 64,
  ThreadComposer: (props: {
    readonly canStopThread: boolean;
    readonly guardedStopHandlesPress?: boolean;
    readonly stopPending?: boolean;
    readonly canOperateThread: boolean;
    readonly cancellingWorktreeSetup?: boolean;
    readonly onStopThread: () => void;
    readonly onResumeQueue: (() => Promise<void>) | null;
    readonly serverConfig: ServerConfig | null;
  }) => {
    mocks.composerRenderCount += 1;
    mocks.capturedComposerProps = props;
    return (
      <div data-testid="composer-actions">
        {props.canStopThread ? (
          <button type="button" data-testid="composer-stop-button" onClick={props.onStopThread}>
            Stop
          </button>
        ) : null}
        {props.onResumeQueue !== null ? (
          <button
            type="button"
            data-testid="composer-resume-button"
            onClick={() => void props.onResumeQueue?.()}
          >
            Resume
          </button>
        ) : null}
      </div>
    );
  },
}));
vi.mock("./ThreadCreationFailedCard", () => ({
  ThreadCreationFailedCard: (props: { readonly onEditTask: () => void }) => (
    <button type="button" data-testid="edit-failed-creation" onClick={props.onEditTask}>
      Edit task
    </button>
  ),
}));
vi.mock("./thread-work-log", () => ({ ShimmeringWorkContent: () => null }));
vi.mock("./ThreadFeed", () => ({
  ThreadFeed: (props: {
    readonly statusLines?: ReadonlyArray<ThreadStatusLineModel>;
    readonly worktreeSetup?: { readonly onWorkLocally?: () => void };
  }) => (
    <div data-testid="thread-status-lines">
      {props.worktreeSetup?.onWorkLocally ? (
        <button type="button" data-testid="local" onClick={props.worktreeSetup.onWorkLocally}>
          Work locally
        </button>
      ) : null}
      {(props.statusLines ?? []).map((line) => (
        <div key={line.key} data-testid={`status-line-${line.key}`}>
          <ThreadStatusLine line={line} iconColor="#888" />
        </div>
      ))}
    </div>
  ),
}));
vi.mock("./ThreadGuestShareBar", () => ({ ThreadGuestShareBar: () => null }));
vi.mock("./ThreadHeader", () => ({ ThreadHeader: () => null }));
vi.mock("./ThreadQueueControl", () => ({ useThreadQueuedCount: () => 0 }));
vi.mock("./ThreadSideChatsRow", () => ({ ThreadSideChatsRow: () => null }));
vi.mock("./UsageLimitRecoveryCard", () => ({ UsageLimitRecoveryCard: () => null }));
vi.mock("./WorkspaceMutationIdProvider", () => ({ WorkspaceMutationIdProvider: Slot }));
vi.mock("./floating-working-control", () => ({
  FLOATING_WORKING_CONTROL_COVERAGE: 44,
  FloatingWorkingControl: () => null,
}));
vi.mock("./git/GitOverviewSheet", () => ({ GitOverviewSheet: () => null }));
vi.mock("./resume-thread", () => ({ resumeThread: vi.fn(async () => ({ _tag: "Success" })) }));
vi.mock("./thread-inspector-header", () => ({ ThreadInspectorHeader: () => null }));
vi.mock("./thread-inspector-preview", () => ({
  InspectorContentScope: Slot,
  ThreadInspectorPreview: () => null,
}));
vi.mock("./thread-inspector-navigation", () => ({ useOpenThreadInspector: () => vi.fn() }));
vi.mock("./threadMessageJump", () => ({
  finishThreadMessageJump: () => {},
  pendingThreadMessageJump: () => null,
  subscribeThreadMessageJump: () => () => {},
}));
vi.mock("./threadStreamHaptics", () => ({ threadStreamHaptics: () => ({}) }));
vi.mock("../../state/environments", () => ({
  useEnvironments: () => {
    mocks.environmentsHookCalls += 1;
    return { presentationById: mocks.environmentPresentations };
  },
}));
vi.mock("../../state/peerLinks", () => ({
  useLinkedEnvironments: (envId: EnvironmentId | null) => {
    mocks.peerNameQueries.push(envId);
    return mocks.linkedEnvironmentNames;
  },
}));
vi.mock("./use-worktree-setup", () => ({
  useWorktreeSetup: () => ({ visible: mocks.localSetup ? { phase: "running", stages: [] } : null }),
}));
vi.mock("./useOpenLinkedThread", () => ({
  useOpenLinkedThread: () => mocks.openDirectThread,
  useOpenLinkedThreadRead: () => mocks.openLinkedThreadRead,
}));
vi.mock("./useOpenThreadLink", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./useOpenThreadLink")>();
  return {
    useOpenThreadLink: (
      viaEnvironmentId: EnvironmentId | null,
      options?: { readonly readPeerNames?: boolean },
    ) => {
      mocks.openThreadLinkCalls.push([viaEnvironmentId, options]);
      return actual.useOpenThreadLink(viaEnvironmentId, options);
    },
  };
});
vi.mock("./useRememberThreadProject", () => ({ useRememberThreadProject: () => {} }));
vi.mock("./useStartSideChat", () => ({ useStartSideChat: () => vi.fn() }));
vi.mock("./useThreadStatusAnnouncements", () => ({ useThreadStatusAnnouncements: () => {} }));

import { ThreadComposerStopFeedback } from "./ThreadComposerStopFeedback";
import { ThreadRouteScreen } from "./ThreadRouteScreen";
import { ThreadStatusLine, type ThreadStatusLineModel } from "./thread-context-divider";

const FIXTURE_ENTRIES = Object.entries(presentationFixture) as ReadonlyArray<
  readonly [string, ComposerStopSnapshot]
>;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  root = createRoot(container);
  mocks.navigate.mockReset();
  mocks.dispatch.mockReset();
  mocks.selectDetail.mockReset();
  mocks.recoverFailedThreadDraft.mockReset();
  mocks.clearCreationOutcome.mockReset();
  mocks.alert.mockReset();
  mocks.confirm.mockReset();
  mocks.openDirectThread.mockReset();
  mocks.openLinkedThreadRead.mockReset();
  mocks.keyboardDismiss.mockReset();
  mocks.openThreadLinkCalls.length = 0;
  mocks.environmentsHookCalls = 0;
  mocks.environmentPresentations.clear();
  mocks.linkedEnvironmentNames.clear();
  mocks.peerNameQueries.length = 0;
  mocks.interruptTurn.mockReset();
  mocks.reportAtomCommandResult.mockReset();
  mocks.announceForAccessibility.mockReset();
  mocks.announceForAccessibilityWithOptions.mockReset();
  mocks.platformOs = "ios";
  mocks.canOperateThread = true;
  mocks.activePendingUserInput = null;
  mocks.interruptibleRunId = null;
  mocks.canResume = false;
  mocks.queueHeld = false;
  mocks.pendingBackgroundTasks = [];
  mocks.selectedThreadCreation = null;
  mocks.selectedThreadRef = {
    environmentId: EnvironmentId.make("env-local"),
    threadId: ThreadId.make("thread-1"),
  };
  mocks.serverConfig = {
    environment: {
      capabilities: {
        repositoryIdentity: false,
        threadTasksV1: true,
        threadTaskActionsV1: true,
        threadStop: true,
        threadForceStop: true,
        remoteComposerStopReadV1: true,
      },
    },
    providers: [],
    usageLimitSources: [],
  } as unknown as ServerConfig;
  mocks.controllers.clear();
  mocks.bindStopOverride = undefined;
  mocks.localSetup = false;
  mocks.detailRefReady = true;
  mocks.threadMissing = false;
  mocks.detailStatus = "ready";
  mocks.navState = undefined;
  mocks.capturedComposerProps = null;
  mocks.composerRenderCount = 0;
});

afterEach(() => {
  act(() => root.unmount());
});

describe("ThreadComposerStopFeedback presentation fixture coverage", () => {
  it("mounts every entry of remoteComposerStop.fixture.json without raw tags and with exact copy, notices, links, and coarse forms", () => {
    expect(FIXTURE_ENTRIES).toHaveLength(30);

    for (const [name, snapshot] of FIXTURE_ENTRIES) {
      expect(typeof snapshot.handlesPress, `entry ${name} handlesPress`).toBe("boolean");
      const onDismiss = vi.fn();
      const onOpenChild = vi.fn();
      act(() => {
        root.render(
          <ThreadComposerStopFeedback
            snapshot={snapshot}
            onDismiss={onDismiss}
            onOpenChild={onOpenChild}
          />,
        );
      });

      const text = container.textContent ?? "";
      if (snapshot.feedback === null) {
        expect(text, `entry ${name} should render nothing`).toBe("");
        continue;
      }

      expect(text.length, `entry ${name} should render feedback`).toBeGreaterThan(0);

      for (const rawTag of RAW_PROTOCOL_TAGS) {
        expect(text, `entry ${name} leaked raw tag ${rawTag}`).not.toContain(rawTag);
      }

      // No continuously repainting animations anywhere in the feedback surface.
      expect(container.innerHTML).not.toContain("animate-spin");
      expect(container.innerHTML).not.toContain("animate-pulse");

      // Headline matches contract.
      const expectedHeadline =
        snapshot.feedback.headline === "pending"
          ? "Stopping remote work…"
          : snapshot.feedback.headline === "confirmed"
            ? "Remote work stopped"
            : "Remote stop could not be verified";
      expect(text, `entry ${name} headline`).toContain(expectedHeadline);

      // Notices match required sentences verbatim.
      if (snapshot.notice === "local_work") {
        expect(text).toContain(
          "This thread also has local work. Press Stop again to stop it here.",
        );
      } else if (snapshot.notice === "unsupported") {
        expect(text).toContain("Stop could not be sent this way. Press Stop again.");
      } else if (snapshot.notice === "disconnected") {
        expect(text).toContain(
          "Connection interrupted before the remote stop could be verified. Reconnect to check or try again.",
        );
      }

      // "Running on {environment}" appears only when an entry carries a destination label.
      const labeledEntries = snapshot.feedback.entries.filter(
        (entry) => entry.destinationLabel !== null && entry.destinationLabel.trim().length > 0,
      );
      if (labeledEntries.length > 0) {
        for (const entry of labeledEntries) {
          expect(text, `entry ${name} destination`).toContain(
            `Running on ${entry.destinationLabel}`,
          );
        }
      } else {
        expect(text, `entry ${name} should omit destination label`).not.toContain("Running on ");
      }

      // Open-child links appear only for reverseAction.kind === "open_child" and name the destination.
      const openChildEntries = snapshot.feedback.entries.filter(
        (entry) => entry.reverseAction.kind === "open_child",
      );
      const links = container.querySelectorAll('button[role="link"]');
      expect(links, `entry ${name} open-child links`).toHaveLength(openChildEntries.length);
      for (let i = 0; i < openChildEntries.length; i += 1) {
        const entry = openChildEntries[i]!;
        const link = links[i] as HTMLButtonElement;
        expect(link.textContent).toBe("Open the child thread to stop it there");
        if (entry.destinationLabel !== null) {
          expect(link.getAttribute("aria-label")).toBe(
            `Open the child thread on ${entry.destinationLabel} to stop it there`,
          );
        }
        act(() => link.click());
        expect(onOpenChild).toHaveBeenLastCalledWith(
          entry.reverseAction.kind === "open_child" ? entry.reverseAction.child : null,
          entry.destinationLabel,
        );
      }

      // Trusted-operator frames stay coarse (no entries, no Running on, no child links).
      if (name.startsWith("trusted_operator_")) {
        expect(snapshot.feedback.entries).toEqual([]);
        expect(text).not.toContain("Running on ");
        expect(links).toHaveLength(0);
      }

      // Dismiss appears iff canDismiss is true.
      const dismissButton = container.querySelector(
        'button[aria-label="Dismiss stop status"]',
      ) as HTMLButtonElement | null;
      if (snapshot.canDismiss) {
        expect(dismissButton, `entry ${name} dismiss button`).not.toBeNull();
        act(() => dismissButton!.click());
        expect(onDismiss).toHaveBeenCalledTimes(1);
      } else {
        expect(dismissButton, `entry ${name} should hide dismiss`).toBeNull();
      }
    }
  });

  it("caps displayed entries at eight targets and announces each feedback state transition once", () => {
    const baseEntry = (presentationFixture.phase_unsupported as ComposerStopSnapshot).feedback!
      .entries[0]!;
    const tenEntries: ComposerStopSnapshot = {
      action: { kind: "guarded_remote", enabled: true, label: "stop_thread" },
      handlesPress: true,
      phase: "settled",
      feedback: {
        headline: "unverified",
        entries: Array.from({ length: 10 }, (_, index) => ({
          ...baseEntry,
          destinationLabel: `Peer ${index + 1}`,
        })),
      },
      notice: null,
      canDismiss: true,
    };

    act(() => {
      root.render(
        <ThreadComposerStopFeedback
          snapshot={tenEntries}
          onDismiss={() => {}}
          onOpenChild={() => {}}
        />,
      );
    });
    expect(REMOTE_COMPOSER_STOP_MAX_TARGETS).toBe(8);
    expect(container.querySelectorAll('button[role="link"]')).toHaveLength(8);
    expect(container.textContent).toContain("Running on Peer 8");
    expect(container.textContent).not.toContain("Running on Peer 9");

    // Reset and verify once-per-state-change announcements across transitions.
    act(() => {
      root.render(
        <ThreadComposerStopFeedback
          snapshot={presentationFixture.cleared as ComposerStopSnapshot}
          onDismiss={() => {}}
          onOpenChild={() => {}}
        />,
      );
    });
    mocks.announceForAccessibilityWithOptions.mockReset();

    act(() => {
      root.render(
        <ThreadComposerStopFeedback
          snapshot={presentationFixture.optimistic_pending as ComposerStopSnapshot}
          onDismiss={() => {}}
          onOpenChild={() => {}}
        />,
      );
    });
    expect(mocks.announceForAccessibilityWithOptions).toHaveBeenCalledTimes(1);
    expect(mocks.announceForAccessibilityWithOptions).toHaveBeenLastCalledWith(
      "Stopping remote work…",
      { queue: true },
    );

    // Moving from optimistic_pending to pending keeps the same pending announcement (no duplicate).
    act(() => {
      root.render(
        <ThreadComposerStopFeedback
          snapshot={presentationFixture.pending as ComposerStopSnapshot}
          onDismiss={() => {}}
          onOpenChild={() => {}}
        />,
      );
    });
    expect(mocks.announceForAccessibilityWithOptions).toHaveBeenCalledTimes(1);

    // Settling to confirmed announces once.
    act(() => {
      root.render(
        <ThreadComposerStopFeedback
          snapshot={presentationFixture.removed as ComposerStopSnapshot}
          onDismiss={() => {}}
          onOpenChild={() => {}}
        />,
      );
    });
    expect(mocks.announceForAccessibilityWithOptions).toHaveBeenCalledTimes(2);
    expect(mocks.announceForAccessibilityWithOptions).toHaveBeenLastCalledWith(
      "Remote work stopped. Removed from the remote queue before it started.",
      { queue: true },
    );

    // Re-rendering the same settled snapshot does not announce again.
    act(() => {
      root.render(
        <ThreadComposerStopFeedback
          snapshot={{ ...(presentationFixture.removed as ComposerStopSnapshot) }}
          onDismiss={() => {}}
          onOpenChild={() => {}}
        />,
      );
    });
    expect(mocks.announceForAccessibilityWithOptions).toHaveBeenCalledTimes(2);
  });
});

it.each(["deleted", "ready"] as const)(
  "redirects a missing thread with %s detail only when its route comes to the top",
  (detailStatus) => {
    const { environmentId, threadId } = mocks.selectedThreadRef;
    const home = { key: "Home", name: "Home" };
    const thread = { key: "Thread-missing", name: "Thread", params: { environmentId, threadId } };
    const draft = {
      key: "Thread-restored",
      name: "Thread",
      params: { draft: { draftId: "new-task:restored-message" } },
    };
    mocks.threadMissing = true;
    mocks.detailStatus = detailStatus;
    const show = (routes: NonNullable<typeof mocks.navState>["routes"]) => {
      mocks.navState = { key: "Workspace", index: routes.length - 1, routes };
      act(() =>
        root.render(
          <TestRouteContext value={{ ...thread }}>
            <ThreadRouteScreen route={{ params: thread.params }} />
          </TestRouteContext>,
        ),
      );
    };

    show([home, draft]);
    show([home, thread, draft]);
    show([home, { ...draft, key: thread.key }]);
    expect(mocks.dispatch).not.toHaveBeenCalled();

    show([home, thread, draft]);

    show([home, thread]);
    expect(mocks.dispatch).toHaveBeenCalledExactlyOnceWith({
      type: "REPLACE",
      name: "Thread",
      params: { draft: { requestId: expect.any(String) } },
      target: "Workspace",
    });
  },
);

it("opens a failed creation as one restored draft selection", async () => {
  const { environmentId, threadId } = mocks.selectedThreadRef;
  const message = {
    environmentId,
    threadId,
    messageId: MessageId.make("message-failed"),
    commandId: CommandId.make("command-failed"),
    text: "Restore this prompt",
    attachments: [],
    creation: {
      projectId: ProjectId.make("project-1"),
      workspaceMode: "local" as const,
      branch: null,
      worktreePath: null,
    },
    createdAt: "2027-01-01T20:00:00.000Z",
  };
  mocks.selectedThreadCreation = {
    message,
    outcome: { kind: "failed", message, reason: "Model unavailable" },
  };
  act(() => root.render(<ThreadRouteScreen route={{ params: { environmentId, threadId } }} />));

  await act(async () =>
    container.querySelector<HTMLButtonElement>('[data-testid="edit-failed-creation"]')!.click(),
  );

  expect(mocks.recoverFailedThreadDraft).toHaveBeenCalledExactlyOnceWith(message);
  expect(mocks.clearCreationOutcome).toHaveBeenCalledOnce();
  expect(mocks.selectDetail).toHaveBeenCalledExactlyOnceWith({
    name: "Thread",
    params: {
      draft: {
        draftId: "new-task:restored-message-failed",
        environmentId: String(environmentId),
        projectId: "project-1",
        title: "Project",
      },
    },
  });
});

it("Work locally assigns the replacement thread to the group focused before cancellation", async () => {
  mocks.localSetup = true;
  let focus = "ops";
  const placements = new Map<string, string>();
  mocks.captureFocus.mockImplementation(() => {
    const captured = focus;
    return (ref: { environmentId: string; projectId: string; id: string }) =>
      placements.set([ref.environmentId, ref.projectId, ref.id].join("/"), captured);
  });
  mocks.cancelSetup.mockImplementation(async () => {
    focus = "other";
    return AsyncResult.success({ cancelled: true });
  });
  mocks.startLocal.mockResolvedValue(AsyncResult.success({}));
  const { environmentId, threadId } = mocks.selectedThreadRef;
  act(() => root.render(<ThreadRouteScreen route={{ params: { environmentId, threadId } }} />));
  await act(async () =>
    container.querySelector<HTMLButtonElement>('[data-testid="local"]')!.click(),
  );
  const { input } = mocks.startLocal.mock.calls[0]![0];
  expect(input.threadId).not.toBe(threadId);
  expect(
    placements.get(
      [environmentId, input.bootstrap.createThread.projectId, input.threadId].join("/"),
    ),
  ).toBe("ops");
});

it("tells a draft when its page is on screen, also when no transition shows it", () => {
  vi.useFakeTimers();
  using _timers = { [Symbol.dispose]: () => vi.useRealTimers() };
  const open = (requestId: string) =>
    act(() => root.render(<ThreadRouteScreen route={{ params: { draft: { requestId } } }} />));
  const transition = (type: "transitionStart" | "transitionEnd", closing: boolean) =>
    act(() => mocks.transition[type]!({ data: { closing } }));
  open("first");
  transition("transitionStart", false);
  act(() => vi.advanceTimersByTime(5_000));
  transition("transitionEnd", true);
  expect(mocks.draftRouteAppeared).toBe(false);
  transition("transitionEnd", false);
  expect(mocks.draftRouteAppeared).toBe(true);
  // A new draft in the same route changes the page in place.
  open("second");
  expect(mocks.draftRouteAppeared).toBe(true);

  act(() => root.unmount());
  root = createRoot(container);
  open("third");
  expect(mocks.draftRouteAppeared).toBe(false);
  act(() => vi.advanceTimersByTime(1_000));
  expect(mocks.draftRouteAppeared).toBe(true);
});

describe("ThreadRouteScreen guarded remote Stop and handlesPress routing", () => {
  function renderRoute(ref: ScopedThreadRef = mocks.selectedThreadRef) {
    act(() => {
      root.render(
        <ThreadRouteScreen
          route={{
            params: { environmentId: String(ref.environmentId), threadId: String(ref.threadId) },
          }}
        />,
      );
    });
  }

  function statusLineAction(key: string): HTMLButtonElement | null {
    const buttons = container.querySelectorAll<HTMLButtonElement>(
      `[data-testid="status-line-${key}"] button`,
    );
    return buttons.length > 0 ? buttons[buttons.length - 1]! : null;
  }

  function createTestStopStore(options?: {
    readonly prefix?: string;
    readonly legacy?: (
      runId: RunId | undefined,
    ) => Promise<
      | Exit.Exit<{ readonly sequence: number }, unknown>
      | AsyncResult.AsyncResult<{ readonly sequence: number }, unknown>
    >;
    readonly guarded?: (id: CommandId) => Promise<"accepted" | "unsupported">;
  }) {
    let work = { remoteOnly: true, hasWork: true, runId: null as RunId | null };
    let socket: { readonly generation: number } | null = { generation: 1 };
    let notifyFacts: (() => void) | undefined;
    let seq = 0;
    const guardedCalls: CommandId[] = [];
    const legacyCalls: Array<RunId | undefined> = [];
    const legacySignals: Array<AbortSignal | undefined> = [];
    const readers: Array<{
      readonly emit: (frame: RemoteComposerStopFeedbackV1) => boolean;
      readonly signal: AbortSignal;
    }> = [];
    const store = createComposerStopStore(
      mocks.selectedThreadRef,
      { client: "mobile", access: "direct" },
      {
        read: () => ({
          work,
          connection: socket,
          guarded: true,
          canOperate: true,
          threadStop: true,
        }),
        subscribe: (listener) => {
          notifyFacts = listener;
          return () => {
            notifyFacts = undefined;
          };
        },
        now: () => 0,
        after: () => () => {},
        commandId: async () => CommandId.make(`${options?.prefix ?? "cmd-route"}-${++seq}`),
        legacy: (runId, signal) => {
          legacyCalls.push(runId);
          legacySignals.push(signal);
          return options?.legacy
            ? options.legacy(runId)
            : Promise.resolve(Exit.succeed({ sequence: 1 }));
        },
        guarded: async (_connection, id) => {
          guardedCalls.push(id);
          return options?.guarded ? options.guarded(id) : "accepted";
        },
        feedback: (_connection, _id, receive, signal) => {
          const deferred = Promise.withResolvers<void>();
          signal.addEventListener("abort", () => deferred.resolve(), { once: true });
          readers.push({
            signal,
            emit: (frame) => {
              const done = receive(frame);
              if (done) deferred.resolve();
              return done;
            },
          });
          return deferred.promise;
        },
      },
    );
    return {
      store,
      guardedCalls,
      legacyCalls,
      legacySignals,
      readers,
      setWork: (next: typeof work) => {
        work = next;
        notifyFacts?.();
      },
      setSocket: (next: typeof socket) => {
        socket = next;
        notifyFacts?.();
      },
    };
  }

  it("shows primary Stop on a no-run remote-only thread, routes composer and background Stop to one shared controller, and tracks pending from phase", async () => {
    const stub = makeStubController(presentationFixture.cleared as ComposerStopSnapshot);
    expect(stub.controller.getSnapshot().handlesPress).toBe(true);
    mocks.controllers.set(routeKey(mocks.selectedThreadRef, "direct"), stub.controller);
    mocks.pendingBackgroundTasks = [
      { taskId: "remote-1", kind: "subagent", label: "Remote worker" },
    ];
    mocks.interruptibleRunId = null;

    renderRoute();

    const composerStop = container.querySelector(
      '[data-testid="composer-stop-button"]',
    ) as HTMLButtonElement | null;
    expect(composerStop).not.toBeNull();
    expect(mocks.capturedComposerProps).toMatchObject({
      canStopThread: true,
      guardedStopHandlesPress: true,
      stopPending: false,
    });

    const bgStop = statusLineAction("background");
    expect(bgStop).not.toBeNull();
    expect(bgStop!.textContent).toBe("Stop thread");
    expect(bgStop!.disabled).toBe(false);

    // Press composer Stop -> calls controller.press().
    await act(async () => {
      composerStop!.click();
    });
    expect(stub.press).toHaveBeenCalledTimes(1);
    expect(mocks.interruptTurn).not.toHaveBeenCalled();

    // While phase is pending, composer reports stopPending and real ThreadStatusLine disables with "Stopping..." hint.
    act(() => stub.setSnapshot(presentationFixture.pending as ComposerStopSnapshot));
    expect(mocks.capturedComposerProps?.stopPending).toBe(true);
    const pendingBg = statusLineAction("background")!;
    expect(pendingBg.textContent).toBe("Stopping...");
    expect(pendingBg.disabled).toBe(true);
    expect(pendingBg.getAttribute("aria-description")).toBe("Stopping...");
    expect(container.textContent).toContain("Stopping remote work…");

    // Once phase settles to phase_unsupported, pending and hint clear and background Stop reaches the same controller.
    act(() => stub.setSnapshot(presentationFixture.phase_unsupported as ComposerStopSnapshot));
    expect(mocks.capturedComposerProps?.stopPending).toBe(false);
    const settledBgStop = statusLineAction("background")!;
    expect(settledBgStop.textContent).toBe("Stop thread");
    expect(settledBgStop.disabled).toBe(false);
    expect(settledBgStop.getAttribute("aria-description")).toBeNull();

    await act(async () => {
      settledBgStop.click();
    });
    expect(stub.press).toHaveBeenCalledTimes(2);
    expect(mocks.interruptTurn).not.toHaveBeenCalled();
  });

  it("mounts the child-link opener only while feedback is visible and routes links across all three connection cases", () => {
    const stub = makeStubController(EMPTY_COMPOSER_STOP_SNAPSHOT);
    mocks.controllers.set(routeKey(mocks.selectedThreadRef, "direct"), stub.controller);
    renderRoute();

    // With no feedback, the route mounts no child-link opener and does not subscribe to environments.
    expect(mocks.openThreadLinkCalls).toEqual([]);
    expect(mocks.environmentsHookCalls).toBe(0);
    expect(mocks.peerNameQueries).toEqual([]);

    const phaseUnsupported = presentationFixture.phase_unsupported as ComposerStopSnapshot;
    act(() => stub.setSnapshot(phaseUnsupported));
    expect(mocks.openThreadLinkCalls).toEqual([
      [mocks.selectedThreadRef.environmentId, { readPeerNames: false }],
    ]);
    expect(mocks.environmentsHookCalls).toBeGreaterThan(0);

    const link = () => container.querySelector('button[role="link"]') as HTMLButtonElement;
    expect(link().getAttribute("aria-label")).toContain("Remote environment");

    // Case 1: Unpaired peer with empty peer names -> linked read through parent using the frame's label.
    act(() => link().click());
    expect(mocks.keyboardDismiss).toHaveBeenCalledTimes(1);
    expect(mocks.openDirectThread).not.toHaveBeenCalled();
    expect(mocks.openLinkedThreadRead).toHaveBeenCalledExactlyOnceWith(
      { environmentId: "peer", threadId: "child" },
      { viaEnvironmentId: mocks.selectedThreadRef.environmentId, label: "Remote environment" },
      null,
    );
    // Card does not subscribe to the parent's peer-names query just to open frame-supplied child links.
    expect(mocks.peerNameQueries.every((envId) => envId === null)).toBe(true);

    // Case 2: Unpaired peer with missing destinationLabel -> linked read falls back to child environment id.
    mocks.openDirectThread.mockReset();
    mocks.openLinkedThreadRead.mockReset();
    mocks.keyboardDismiss.mockReset();
    act(() =>
      stub.setSnapshot({
        ...phaseUnsupported,
        feedback: {
          ...phaseUnsupported.feedback!,
          entries: phaseUnsupported.feedback!.entries.map((entry) => ({
            ...entry,
            destinationLabel: null,
          })),
        },
      }),
    );
    act(() => link().click());
    expect(mocks.keyboardDismiss).toHaveBeenCalledTimes(1);
    expect(mocks.openDirectThread).not.toHaveBeenCalled();
    expect(mocks.openLinkedThreadRead).toHaveBeenCalledExactlyOnceWith(
      { environmentId: "peer", threadId: "child" },
      { viaEnvironmentId: mocks.selectedThreadRef.environmentId, label: "peer" },
      null,
    );
    expect(mocks.peerNameQueries.every((envId) => envId === null)).toBe(true);

    // Case 3: Live direct connection to the child environment -> prefers direct thread navigation.
    mocks.openDirectThread.mockReset();
    mocks.openLinkedThreadRead.mockReset();
    mocks.keyboardDismiss.mockReset();
    mocks.environmentPresentations.set(EnvironmentId.make("peer"), {
      connection: { phase: "connected" },
    });
    renderRoute();
    act(() => link().click());
    expect(mocks.keyboardDismiss).toHaveBeenCalledTimes(1);
    expect(mocks.openLinkedThreadRead).not.toHaveBeenCalled();
    expect(mocks.openDirectThread).toHaveBeenCalledExactlyOnceWith({
      environmentId: "peer",
      threadId: "child",
    });

    // Clearing feedback unmounts the opener; subsequent route renders mount no opener or environment hook.
    act(() => stub.setSnapshot(EMPTY_COMPOSER_STOP_SNAPSHOT));
    mocks.openThreadLinkCalls.length = 0;
    mocks.environmentsHookCalls = 0;
    mocks.peerNameQueries.length = 0;
    renderRoute();
    expect(mocks.openThreadLinkCalls).toEqual([]);
    expect(mocks.environmentsHookCalls).toBe(0);
    expect(mocks.peerNameQueries).toEqual([]);
  });

  it.each([
    {
      name: "local_work",
      snapshot: presentationFixture.local_work as ComposerStopSnapshot,
      noticeText: "This thread also has local work. Press Stop again to stop it here.",
    },
    {
      name: "unsupported",
      snapshot: presentationFixture.unsupported_dispatch as ComposerStopSnapshot,
      noticeText: "Stop could not be sent this way. Press Stop again.",
    },
  ])(
    "handles legacy outcomes from controller.press() after $name on both composer and background Stop",
    async ({ snapshot, noticeText }) => {
      const stub = makeStubController(snapshot);
      expect(stub.controller.getSnapshot().handlesPress).toBe(true);
      const failureResult = Exit.fail(new ThreadTasksError({ reason: "conflict" }));
      stub.press.mockResolvedValue({ kind: "legacy", result: failureResult });
      mocks.controllers.set(routeKey(mocks.selectedThreadRef, "direct"), stub.controller);
      mocks.pendingBackgroundTasks = [{ taskId: "bg-1", kind: "command", label: "build" }];

      renderRoute();

      expect(container.textContent).toContain(noticeText);

      const composerStop = container.querySelector(
        '[data-testid="composer-stop-button"]',
      ) as HTMLButtonElement;
      await act(async () => {
        composerStop.click();
      });
      expect(stub.press).toHaveBeenCalledTimes(1);
      expect(mocks.reportAtomCommandResult).toHaveBeenCalledExactlyOnceWith(failureResult, {
        label: "thread interrupt",
      });

      const bgStop = statusLineAction("background")!;
      await act(async () => {
        bgStop.click();
      });
      expect(stub.press).toHaveBeenCalledTimes(2);
      expect(mocks.alert).toHaveBeenCalledTimes(1);
    },
  );

  it("keeps legacy run interrupt on a known running run, removes visible stale remote feedback before interrupting, and exposes Resume on none/no_work with a held queue", async () => {
    const staleSnapshot: ComposerStopSnapshot = {
      ...(presentationFixture.known_mobile_run as ComposerStopSnapshot),
      feedback: (presentationFixture.phase_unsupported as ComposerStopSnapshot).feedback,
      canDismiss: true,
    };
    const stub = makeStubController(staleSnapshot);
    expect(stub.controller.getSnapshot().handlesPress).toBe(false);
    const callOrder: string[] = [];
    stub.dismiss.mockImplementation(() => {
      callOrder.push("dismiss");
      stub.setSnapshot({ ...staleSnapshot, feedback: null, canDismiss: false });
    });
    mocks.controllers.set(routeKey(mocks.selectedThreadRef, "direct"), stub.controller);
    mocks.interruptibleRunId = RunId.make("run-live");
    mocks.interruptTurn.mockImplementation(async () => {
      callOrder.push("interruptTurn");
      return { _tag: "Success" };
    });

    renderRoute();

    // Stale remote feedback card is visibly rendered before pressing legacy Stop.
    expect(container.textContent).toContain("Remote stop could not be verified");

    const composerStop = container.querySelector(
      '[data-testid="composer-stop-button"]',
    ) as HTMLButtonElement;
    await act(async () => {
      composerStop.click();
    });
    expect(stub.press).not.toHaveBeenCalled();
    expect(callOrder).toEqual(["dismiss", "interruptTurn"]);
    expect(container.textContent).not.toContain("Remote stop could not be verified");
    expect(mocks.interruptTurn).toHaveBeenCalledExactlyOnceWith({
      environmentId: mocks.selectedThreadRef.environmentId,
      input: { threadId: mocks.selectedThreadRef.threadId, runId: RunId.make("run-live") },
    });

    // Switch to none/no_work with a held queue -> Resume handler offered, Stop absent.
    mocks.interruptibleRunId = null;
    mocks.canResume = true;
    mocks.queueHeld = true;
    act(() => stub.setSnapshot(presentationFixture.no_work as ComposerStopSnapshot));
    renderRoute();

    expect(mocks.capturedComposerProps).toMatchObject({
      canStopThread: false,
      guardedStopHandlesPress: false,
    });
    expect(mocks.capturedComposerProps?.onResumeQueue).toEqual(expect.any(Function));
    expect(container.querySelector('[data-testid="composer-stop-button"]')).toBeNull();
    expect(container.querySelector('[data-testid="composer-resume-button"]')).not.toBeNull();
  });

  it("matches base behavior with the gate off (handlesPress false, feedback null)", async () => {
    const stub = makeStubController(
      presentationFixture.ordinary_no_capability as ComposerStopSnapshot,
    );
    expect(stub.controller.getSnapshot().handlesPress).toBe(false);
    mocks.controllers.set(routeKey(mocks.selectedThreadRef, "direct"), stub.controller);
    mocks.interruptibleRunId = null;
    mocks.pendingBackgroundTasks = [{ taskId: "bg-1", kind: "command", label: "vitest" }];
    mocks.interruptTurn.mockResolvedValue({ _tag: "Success" });
    mocks.serverConfig = {
      environment: { capabilities: { repositoryIdentity: false } },
      providers: [],
      usageLimitSources: [],
    } as unknown as ServerConfig;

    renderRoute();

    expect(mocks.capturedComposerProps).toMatchObject({
      canStopThread: false,
      guardedStopHandlesPress: false,
      stopPending: false,
    });
    expect(container.querySelector('[data-testid="composer-stop-button"]')).toBeNull();
    expect(container.querySelector('button[aria-label="Dismiss stop status"]')).toBeNull();

    const bgStop = statusLineAction("background")!;
    expect(bgStop.textContent).toBe("Stop");
    await act(async () => {
      bgStop.click();
    });
    expect(stub.press).not.toHaveBeenCalled();
    expect(mocks.interruptTurn).toHaveBeenCalledExactlyOnceWith({
      environmentId: mocks.selectedThreadRef.environmentId,
      input: { threadId: mocks.selectedThreadRef.threadId },
    });
  });

  it("clears a local_work notice on Dismiss while keeping guarded Stop routed through the model", async () => {
    const harness = createTestStopStore({ prefix: "cmd-local-work" });
    mocks.controllers.set(routeKey(mocks.selectedThreadRef, "direct"), harness.store);
    mocks.pendingBackgroundTasks = [{ taskId: "bg-1", kind: "command", label: "build" }];
    renderRoute();

    await act(async () => {
      (
        container.querySelector('[data-testid="composer-stop-button"]') as HTMLButtonElement
      ).click();
    });
    act(() => {
      harness.readers[0]!.emit(
        decodeFeedbackFrame({
          ...wireFixture.local_work,
          commandId: CommandId.make("cmd-local-work-1"),
          threadId: mocks.selectedThreadRef.threadId,
        }),
      );
    });
    expect(container.textContent).toContain("Press Stop again to stop it here.");

    act(() => {
      (
        container.querySelector('button[aria-label="Dismiss stop status"]') as HTMLButtonElement
      ).click();
    });
    expect(harness.store.getSnapshot()).toMatchObject({
      handlesPress: true,
      phase: "cleared",
      feedback: null,
      notice: null,
    });
    expect(container.textContent).not.toContain("Press Stop again to stop it here.");

    await act(async () => {
      (
        container.querySelector('[data-testid="composer-stop-button"]') as HTMLButtonElement
      ).click();
    });
    expect(harness.guardedCalls).toEqual([
      CommandId.make("cmd-local-work-1"),
      CommandId.make("cmd-local-work-2"),
    ]);
    expect(mocks.interruptTurn).not.toHaveBeenCalled();
  });

  it.each([
    {
      notice: "local_work" as const,
      noticeText: "This thread also has local work. Press Stop again to stop it here.",
    },
    {
      notice: "unsupported" as const,
      noticeText: "Stop could not be sent this way. Press Stop again.",
    },
  ])(
    "keeps the $notice refusal card visible while the follow-up is pending, disables Stop controls, and lets Dismiss end the refusal and abort the follow-up",
    async ({ notice, noticeText }) => {
      const legacyReply =
        Promise.withResolvers<AsyncResult.AsyncResult<{ readonly sequence: number }, unknown>>();
      const harness = createTestStopStore({
        prefix: `cmd-followup-card-${notice}`,
        guarded: async () => (notice === "unsupported" ? "unsupported" : "accepted"),
        legacy: () => legacyReply.promise,
      });
      mocks.controllers.set(routeKey(mocks.selectedThreadRef, "direct"), harness.store);
      mocks.pendingBackgroundTasks = [
        { taskId: "remote-1", kind: "subagent", label: "Remote task" },
      ];
      renderRoute();

      await act(async () => {
        (
          container.querySelector('[data-testid="composer-stop-button"]') as HTMLButtonElement
        ).click();
      });
      if (notice === "local_work") {
        act(() => {
          harness.readers[0]!.emit(
            decodeFeedbackFrame({
              ...wireFixture.local_work,
              commandId: CommandId.make(`cmd-followup-card-${notice}-1`),
              threadId: mocks.selectedThreadRef.threadId,
            }),
          );
        });
      }
      expect(container.textContent).toContain("Remote stop could not be verified");
      expect(container.textContent).toContain(noticeText);

      // Start the ordinary follow-up from the background Stop control and hold its reply.
      try {
        await act(async () => {
          statusLineAction("background")!.click();
        });
        expect(harness.legacyCalls).toHaveLength(1);
        expect(harness.legacySignals[0]?.aborted).toBe(false);
        expect(harness.store.getSnapshot()).toMatchObject({
          handlesPress: true,
          phase: "pending",
          notice,
          canDismiss: true,
        });

        // F-10: real card stays visible with the refusal headline, notice, and Dismiss button while controls disable.
        expect(container.textContent).toContain("Remote stop could not be verified");
        expect(container.textContent).toContain(noticeText);
        const dismissButton = container.querySelector(
          'button[aria-label="Dismiss stop status"]',
        ) as HTMLButtonElement | null;
        expect(dismissButton).not.toBeNull();
        expect(mocks.capturedComposerProps).toMatchObject({
          guardedStopHandlesPress: true,
          stopPending: true,
        });
        const pendingBg = statusLineAction("background")!;
        expect(pendingBg.disabled).toBe(true);
        expect(pendingBg.textContent).toBe("Stopping...");
        expect(pendingBg.getAttribute("aria-description")).toBe("Stopping...");

        // Tapping Dismiss ends the refusal, removes the card, aborts the follow-up's wait, and re-enables controls.
        act(() => {
          dismissButton!.click();
        });
        expect(harness.legacySignals[0]?.aborted).toBe(true);
        expect(harness.store.getSnapshot()).toMatchObject({
          action: { kind: "guarded_remote", enabled: true },
          handlesPress: true,
          phase: "cleared",
          feedback: null,
          notice: null,
          canDismiss: false,
        });
        expect(container.textContent).not.toContain("Remote stop could not be verified");
        expect(container.textContent).not.toContain(noticeText);
        expect(container.querySelector('button[aria-label="Dismiss stop status"]')).toBeNull();
        expect(mocks.capturedComposerProps?.stopPending).toBe(false);
        const reenabledBg = statusLineAction("background")!;
        expect(reenabledBg.disabled).toBe(false);
        expect(reenabledBg.textContent).toBe("Stop thread");
        expect(reenabledBg.getAttribute("aria-description")).toBeNull();
      } finally {
        await act(async () => {
          legacyReply.resolve(AsyncResult.fromExit(Exit.interrupt()));
        });
      }

      // Settling the aborted follow-up with an interrupt failure produces no alert and does not resurrect the refusal.
      expect(mocks.alert).not.toHaveBeenCalled();
      expect(harness.store.getSnapshot()).toMatchObject({
        phase: "cleared",
        feedback: null,
        notice: null,
      });
    },
  );

  it("keeps composer and real background ThreadStatusLine in sync during a held guarded press and stays silent on duplicate taps", async () => {
    const guardedReply = Promise.withResolvers<"accepted">();
    const harness = createTestStopStore({
      prefix: "cmd-in-flight",
      guarded: () => guardedReply.promise,
    });
    mocks.controllers.set(routeKey(mocks.selectedThreadRef, "direct"), harness.store);
    mocks.pendingBackgroundTasks = [{ taskId: "remote-1", kind: "subagent", label: "Remote task" }];
    renderRoute();

    try {
      await act(async () => {
        statusLineAction("background")!.click();
      });
      expect(mocks.capturedComposerProps).toMatchObject({
        guardedStopHandlesPress: true,
        stopPending: true,
      });
      const pendingBg = statusLineAction("background")!;
      expect(pendingBg.disabled).toBe(true);
      expect(pendingBg.getAttribute("aria-description")).toBe("Stopping...");

      await act(async () => {
        (
          container.querySelector('[data-testid="composer-stop-button"]') as HTMLButtonElement
        ).click();
      });
      expect(harness.guardedCalls).toEqual([CommandId.make("cmd-in-flight-1")]);
      expect(mocks.alert).not.toHaveBeenCalled();
      expect(mocks.reportAtomCommandResult).not.toHaveBeenCalled();
    } finally {
      await act(async () => {
        guardedReply.resolve("accepted");
      });
    }

    act(() => {
      harness.readers[0]!.emit(
        decodeFeedbackFrame({
          ...wireFixture.removed,
          commandId: CommandId.make("cmd-in-flight-1"),
          threadId: mocks.selectedThreadRef.threadId,
        }),
      );
    });
    expect(container.textContent).toContain("Remote work stopped");
    expect(mocks.capturedComposerProps?.stopPending).toBe(false);
    expect(statusLineAction("background")!.disabled).toBe(false);
    expect(statusLineAction("background")!.getAttribute("aria-description")).toBeNull();
  });

  it("releases guarded background pending immediately on socket replacement before an old guarded reply settles", async () => {
    const reply = Promise.withResolvers<"accepted">();
    const harness = createTestStopStore({
      prefix: "cmd-p2-1",
      guarded: () => reply.promise,
    });
    mocks.controllers.set(routeKey(mocks.selectedThreadRef, "direct"), harness.store);
    mocks.pendingBackgroundTasks = [{ taskId: "remote-1", kind: "subagent", label: "Remote task" }];
    renderRoute();

    try {
      await act(async () => {
        statusLineAction("background")!.click();
      });
      expect(harness.guardedCalls).toEqual([CommandId.make("cmd-p2-1-1")]);
      expect(statusLineAction("background")!.disabled).toBe(true);

      // Replacing the socket settles the model before the old guarded RPC resolves.
      act(() => {
        harness.setSocket({ generation: 2 });
      });
      expect(harness.store.getSnapshot().phase).toBe("settled");
      const settledBg = statusLineAction("background")!;
      expect(settledBg.disabled).toBe(false);
      expect(settledBg.textContent).toBe("Stop thread");
    } finally {
      await act(async () => {
        reply.resolve("accepted");
      });
    }
  });

  it.each(["composer", "background"] as const)(
    "alerts on an unavailable %s Stop tap during socket loss with zero commands, while in_flight, unbound, and timed_out stay silent",
    async (control) => {
      const harness = createTestStopStore({ prefix: "cmd-unavail" });
      mocks.controllers.set(routeKey(mocks.selectedThreadRef, "direct"), harness.store);
      mocks.pendingBackgroundTasks = [
        { taskId: "remote-1", kind: "subagent", label: "Remote task" },
      ];
      renderRoute();

      const button =
        control === "composer"
          ? (container.querySelector('[data-testid="composer-stop-button"]') as HTMLButtonElement)
          : statusLineAction("background")!;
      expect(button.disabled).toBe(false);

      // Socket becomes unavailable right before the tap is delivered to the button's handler.
      await act(async () => {
        harness.setSocket(null);
        button.click();
      });

      expect(harness.guardedCalls).toEqual([]);
      expect(harness.legacyCalls).toEqual([]);
      expect(mocks.interruptTurn).not.toHaveBeenCalled();
      expect(mocks.alert).toHaveBeenCalledExactlyOnceWith("Could not update thread", "Try again.");

      // in_flight, unbound, and timed_out stay silent on both controls.
      mocks.alert.mockReset();
      for (const entry of [
        { key: "in_flight", outcome: { kind: "ignored", reason: "in_flight" } },
        { key: "unbound", outcome: { kind: "ignored", reason: "unbound" } },
        { key: "timed_out", outcome: { kind: "timed_out" } },
      ] as const) {
        const ref: ScopedThreadRef = {
          environmentId: mocks.selectedThreadRef.environmentId,
          threadId: ThreadId.make(`thread-ignored-${control}-${entry.key}`),
        };
        mocks.selectedThreadRef = ref;
        const stub = makeStubController(presentationFixture.cleared as ComposerStopSnapshot);
        stub.press.mockResolvedValue(entry.outcome);
        mocks.controllers.set(routeKey(ref, "direct"), stub.controller);
        renderRoute(ref);
        await act(async () => {
          const target =
            control === "composer"
              ? (container.querySelector(
                  '[data-testid="composer-stop-button"]',
                ) as HTMLButtonElement)
              : statusLineAction("background")!;
          target.click();
        });
        expect(stub.press).toHaveBeenCalledTimes(1);
        expect(mocks.alert).not.toHaveBeenCalled();
        expect(mocks.reportAtomCommandResult).not.toHaveBeenCalled();
      }
    },
  );

  function makePendingQuestion(): PendingUserInput {
    return {
      requestId: "req-question-stop",
      responseCapability: "resumable",
      questions: [
        {
          id: "q-1",
          header: "Confirmation",
          question: "Proceed?",
          options: [],
          allowCustomAnswer: false,
        },
      ],
    } as unknown as PendingUserInput;
  }

  it("disables both question card Stop pills with pending hint during a model-owned guarded press and re-enables them on settlement", async () => {
    const guardedReply = Promise.withResolvers<"accepted">();
    const harness = createTestStopStore({
      prefix: "cmd-question-guarded",
      guarded: () => guardedReply.promise,
    });
    mocks.controllers.set(routeKey(mocks.selectedThreadRef, "direct"), harness.store);
    mocks.activePendingUserInput = makePendingQuestion();
    renderRoute();

    const initialStops = [
      ...container.querySelectorAll<HTMLButtonElement>('button[aria-label="Stop"]'),
    ];
    expect(initialStops).toHaveLength(2);
    expect(initialStops.map((button) => button.disabled)).toEqual([false, false]);
    expect(initialStops.map((button) => button.getAttribute("aria-description"))).toEqual([
      null,
      null,
    ]);

    try {
      await act(async () => {
        initialStops[0]!.click();
      });
      expect(harness.guardedCalls).toEqual([CommandId.make("cmd-question-guarded-1")]);
      expect(harness.store.getSnapshot()).toMatchObject({ handlesPress: true, phase: "pending" });

      const pendingStops = [
        ...container.querySelectorAll<HTMLButtonElement>('button[aria-label="Stop"]'),
      ];
      expect(pendingStops).toHaveLength(2);
      expect(pendingStops.map((button) => button.disabled)).toEqual([true, true]);
      expect(pendingStops.map((button) => button.getAttribute("aria-description"))).toEqual([
        "Stopping...",
        "Stopping...",
      ]);
    } finally {
      await act(async () => {
        guardedReply.resolve("accepted");
      });
    }

    act(() => {
      harness.readers[0]!.emit(
        decodeFeedbackFrame({
          ...wireFixture.removed,
          commandId: CommandId.make("cmd-question-guarded-1"),
          threadId: mocks.selectedThreadRef.threadId,
        }),
      );
    });
    expect(harness.store.getSnapshot().phase).toBe("settled");
    const settledStops = [
      ...container.querySelectorAll<HTMLButtonElement>('button[aria-label="Stop"]'),
    ];
    expect(settledStops).toHaveLength(2);
    expect(settledStops.map((button) => button.disabled)).toEqual([false, false]);
    expect(settledStops.map((button) => button.getAttribute("aria-description"))).toEqual([
      null,
      null,
    ]);
  });

  it("hands the question card Stop back to the legacy control when a local run starts during a held local_work follow-up", async () => {
    const legacyReply = Promise.withResolvers<Exit.Exit<{ readonly sequence: number }, never>>();
    const harness = createTestStopStore({
      prefix: "cmd-question-f11",
      legacy: () => legacyReply.promise,
    });
    mocks.controllers.set(routeKey(mocks.selectedThreadRef, "direct"), harness.store);
    mocks.interruptTurn.mockResolvedValue({ _tag: "Success" });
    renderRoute();

    await act(async () => {
      (
        container.querySelector('[data-testid="composer-stop-button"]') as HTMLButtonElement
      ).click();
    });
    act(() => {
      harness.readers[0]!.emit(
        decodeFeedbackFrame({
          ...wireFixture.local_work,
          commandId: CommandId.make("cmd-question-f11-1"),
          threadId: mocks.selectedThreadRef.threadId,
        }),
      );
    });
    await act(async () => {
      (
        container.querySelector('[data-testid="composer-stop-button"]') as HTMLButtonElement
      ).click();
    });
    expect(harness.legacyCalls).toHaveLength(1);
    expect(harness.legacySignals[0]?.aborted).toBe(false);
    expect(harness.store.getSnapshot()).toMatchObject({
      handlesPress: true,
      phase: "pending",
      notice: "local_work",
    });

    try {
      // F-11: starting a live local run ends the refusal, aborts the follow-up wait, and hands question Stop back to legacy.
      const localRunId = RunId.make("run-question");
      act(() => {
        harness.setWork({ remoteOnly: false, hasWork: true, runId: localRunId });
        mocks.interruptibleRunId = localRunId;
        mocks.activePendingUserInput = makePendingQuestion();
      });
      renderRoute();

      expect(harness.legacySignals[0]?.aborted).toBe(true);
      expect(harness.store.getSnapshot()).toMatchObject({
        handlesPress: false,
        phase: "cleared",
        notice: null,
        feedback: null,
      });

      const legacyStops = [
        ...container.querySelectorAll<HTMLButtonElement>('button[aria-label="Stop"]'),
      ];
      expect(legacyStops).toHaveLength(2);
      expect(legacyStops.map((button) => button.disabled)).toEqual([false, false]);
      expect(legacyStops.map((button) => button.getAttribute("aria-description"))).toEqual([
        null,
        null,
      ]);

      await act(async () => {
        legacyStops[0]!.click();
      });
      expect(mocks.interruptTurn).toHaveBeenCalledExactlyOnceWith({
        environmentId: mocks.selectedThreadRef.environmentId,
        input: { threadId: mocks.selectedThreadRef.threadId, runId: localRunId },
      });

      // Legacy permission gating applies once handlesPress is false.
      mocks.canOperateThread = false;
      renderRoute();
      const deniedStops = [
        ...container.querySelectorAll<HTMLButtonElement>('button[aria-label="Stop"]'),
      ];
      expect(deniedStops.map((button) => button.disabled)).toEqual([true, true]);
      expect(deniedStops.map((button) => button.getAttribute("aria-description"))).toEqual([
        null,
        null,
      ]);
    } finally {
      await act(async () => {
        legacyReply.resolve(Exit.succeed({ sequence: 1 }));
      });
    }
  });
});

describe("mobile remote Stop lifetime across remounts and thread navigation", () => {
  it("survives composer remounts while the thread route stays mounted and clears immediately on leaving the thread", async () => {
    const threadA: ScopedThreadRef = {
      environmentId: EnvironmentId.make("env-local"),
      threadId: ThreadId.make("thread-a"),
    };
    const threadB: ScopedThreadRef = {
      environmentId: EnvironmentId.make("env-local"),
      threadId: ThreadId.make("thread-b"),
    };
    const socket = { generation: 1 };
    const reads: Array<{
      readonly emit: (frame: RemoteComposerStopFeedbackV1) => boolean;
      readonly signal: AbortSignal;
    }> = [];
    const storeA = createComposerStopStore(
      threadA,
      { client: "mobile", access: "direct" },
      {
        read: () => ({
          work: { remoteOnly: true, hasWork: true, runId: null },
          connection: socket,
          guarded: true,
          canOperate: true,
          threadStop: true,
        }),
        subscribe: () => () => {},
        now: () => 0,
        after: () => () => {},
        commandId: async () => CommandId.make("cmd-lifetime"),
        legacy: async () => ({ _tag: "Success" }),
        guarded: async () => "accepted",
        feedback: (_connection, _id, receive, signal) => {
          const deferred = Promise.withResolvers<void>();
          signal.addEventListener("abort", () => deferred.resolve(), { once: true });
          reads.push({
            signal,
            emit: (frame) => {
              const done = receive(frame);
              if (done) deferred.resolve();
              return done;
            },
          });
          return deferred.promise;
        },
      },
    );
    mocks.controllers.set(routeKey(threadA, "direct"), storeA);

    function ComposerChild(props: { readonly thread: ScopedThreadRef }) {
      const binding = useMobileComposerStopBinding(props.thread, "direct");
      return (
        <div>
          <button type="button" data-testid="press-stop" onClick={() => void binding.press()}>
            Stop
          </button>
          <ThreadComposerStopFeedback
            snapshot={binding.snapshot}
            announcementTracker={binding.announcementTracker ?? null}
            onDismiss={() => binding.dismiss()}
            onOpenChild={() => {}}
          />
        </div>
      );
    }

    function RouteHost(props: {
      readonly thread: ScopedThreadRef;
      readonly showComposer: boolean;
      readonly composerInstanceKey: number;
    }) {
      useRetainMobileComposerStop(props.thread, "direct");
      return props.showComposer ? (
        <ComposerChild key={props.composerInstanceKey} thread={props.thread} />
      ) : null;
    }

    act(() => {
      root.render(<RouteHost thread={threadA} showComposer composerInstanceKey={1} />);
    });
    await act(async () => {
      (container.querySelector('[data-testid="press-stop"]') as HTMLButtonElement).click();
    });
    act(() => {
      reads[0]!.emit(
        decodeFeedbackFrame({
          ...wireFixture.phase_unsupported,
          commandId: CommandId.make("cmd-lifetime"),
          threadId: threadA.threadId,
        }),
      );
    });
    expect(container.textContent).toContain("Remote stop could not be verified");
    expect(container.textContent).toContain("Running on Remote environment");

    // Unmount and remount the composer child (e.g., rotation / Duo fold-unfold-split / sheet): feedback persists.
    act(() => {
      root.render(<RouteHost thread={threadA} showComposer={false} composerInstanceKey={1} />);
    });
    expect(storeA.getSnapshot().feedback?.headline).toBe("unverified");

    act(() => {
      root.render(<RouteHost thread={threadA} showComposer composerInstanceKey={2} />);
    });
    expect(container.textContent).toContain("Remote stop could not be verified");
    expect(container.textContent).toContain("Running on Remote environment");

    // Navigate to another thread: the route releases its subscription and clears threadA's feedback.
    act(() => {
      root.render(<RouteHost thread={threadB} showComposer composerInstanceKey={3} />);
    });
    expect(storeA.getSnapshot()).toMatchObject({
      phase: "cleared",
      feedback: null,
      notice: null,
      canDismiss: false,
    });
    expect(container.textContent).not.toContain("Remote stop could not be verified");
  });

  it("retains feedback under a sheet over the same thread, and clears it when a different Thread is pushed above a retained Thread route", async () => {
    const threadA: ScopedThreadRef = {
      environmentId: EnvironmentId.make("env-local"),
      threadId: ThreadId.make("thread-a"),
    };
    const threadB: ScopedThreadRef = {
      environmentId: EnvironmentId.make("env-local"),
      threadId: ThreadId.make("thread-b"),
    };
    const socket = { generation: 1 };
    const reads: Array<{ readonly emit: (frame: RemoteComposerStopFeedbackV1) => boolean }> = [];
    const storeA = createComposerStopStore(
      threadA,
      { client: "mobile", access: "direct" },
      {
        read: () => ({
          work: { remoteOnly: true, hasWork: true, runId: null },
          connection: socket,
          guarded: true,
          canOperate: true,
          threadStop: true,
        }),
        subscribe: () => () => {},
        now: () => 0,
        after: () => () => {},
        commandId: async () => CommandId.make("cmd-stack"),
        legacy: async () => ({ _tag: "Success" }),
        guarded: async () => "accepted",
        feedback: (_connection, _id, receive, signal) => {
          const deferred = Promise.withResolvers<void>();
          signal.addEventListener("abort", () => deferred.resolve(), { once: true });
          reads.push({
            emit: (frame) => {
              const done = receive(frame);
              if (done) deferred.resolve();
              return done;
            },
          });
          return deferred.promise;
        },
      },
    );
    mocks.controllers.set(routeKey(threadA, "direct"), storeA);

    const routeA = {
      key: "Thread-a",
      name: "Thread",
      params: { environmentId: String(threadA.environmentId), threadId: String(threadA.threadId) },
    };
    const routeB = {
      key: "Thread-b",
      name: "Thread",
      params: { environmentId: String(threadB.environmentId), threadId: String(threadB.threadId) },
    };
    const sheetRoute = {
      key: "ThreadSettingsSheet-1",
      name: "ThreadSettingsSheet",
      params: { environmentId: String(threadA.environmentId), threadId: String(threadA.threadId) },
    };

    const renderStack = (
      routes: ReadonlyArray<{
        readonly key: string;
        readonly name: string;
        readonly params?: object;
      }>,
      showB: boolean,
      tabActive = true,
    ) => {
      mocks.navState = { index: routes.length - 1, routes };
      act(() => {
        root.render(
          <NativeWorkspaceTabActivityContext
            value={{ active: tabActive, isActive: () => tabActive }}
          >
            <div hidden={showB}>
              <TestRouteContext value={routeA}>
                <ThreadRouteScreen route={{ params: routeA.params }} />
              </TestRouteContext>
            </div>
            {showB ? (
              <div>
                <TestRouteContext value={routeB}>
                  <ThreadRouteScreen route={{ params: routeB.params }} />
                </TestRouteContext>
              </div>
            ) : null}
          </NativeWorkspaceTabActivityContext>,
        );
      });
    };

    renderStack([{ key: "Home-1", name: "Home" }, routeA], false);
    await act(async () => {
      (
        container.querySelector('[data-testid="composer-stop-button"]') as HTMLButtonElement
      ).click();
    });
    act(() => {
      reads[0]!.emit(
        decodeFeedbackFrame({
          ...wireFixture.removed,
          commandId: CommandId.make("cmd-stack"),
          threadId: threadA.threadId,
        }),
      );
    });
    expect(container.textContent).toContain("Remote work stopped");

    // Presenting a sheet over Thread A blurs Thread A but does NOT clear its feedback.
    renderStack([{ key: "Home-1", name: "Home" }, routeA, sheetRoute], false);
    expect(storeA.getSnapshot().feedback?.headline).toBe("confirmed");

    // Pushing Thread B above retained Thread A clears Thread A's feedback even while mounted.
    renderStack([{ key: "Home-1", name: "Home" }, routeA, routeB], true);
    expect(storeA.getSnapshot().feedback).toBeNull();

    // Popping back to Thread A does not show stale feedback.
    renderStack([{ key: "Home-1", name: "Home" }, routeA], false);
    expect(container.textContent).not.toContain("Remote work stopped");

    // Switching away from a retained iOS workspace tab also clears feedback while Thread A stays mounted.
    await act(async () => {
      (
        container.querySelector('[data-testid="composer-stop-button"]') as HTMLButtonElement
      ).click();
    });
    act(() => {
      reads[1]!.emit(
        decodeFeedbackFrame({
          ...wireFixture.removed,
          commandId: CommandId.make("cmd-stack"),
          threadId: threadA.threadId,
        }),
      );
    });
    expect(storeA.getSnapshot().feedback?.headline).toBe("confirmed");
    renderStack([{ key: "Home-1", name: "Home" }, routeA], false, false);
    expect(storeA.getSnapshot().feedback).toBeNull();
  });

  it("does not re-announce an unchanged Stop result across card remounts while retained, and resets on Dismiss, a new press, and thread exit", async () => {
    const threadA: ScopedThreadRef = {
      environmentId: EnvironmentId.make("env-local"),
      threadId: ThreadId.make("thread-announce-a"),
    };
    const threadB: ScopedThreadRef = {
      environmentId: EnvironmentId.make("env-local"),
      threadId: ThreadId.make("thread-announce-b"),
    };
    const socket = { generation: 1 };
    const reads: Array<{ readonly emit: (frame: RemoteComposerStopFeedbackV1) => boolean }> = [];
    let seq = 0;
    const storeA = createComposerStopStore(
      threadA,
      { client: "mobile", access: "direct" },
      {
        read: () => ({
          work: { remoteOnly: true, hasWork: true, runId: null },
          connection: socket,
          guarded: true,
          canOperate: true,
          threadStop: true,
        }),
        subscribe: () => () => {},
        now: () => 0,
        after: () => () => {},
        commandId: async () => CommandId.make(`cmd-ann-${++seq}`),
        legacy: async () => ({ _tag: "Success" }),
        guarded: async () => "accepted",
        feedback: (_connection, _id, receive, signal) => {
          const deferred = Promise.withResolvers<void>();
          signal.addEventListener("abort", () => deferred.resolve(), { once: true });
          reads.push({
            emit: (frame) => {
              const done = receive(frame);
              if (done) deferred.resolve();
              return done;
            },
          });
          return deferred.promise;
        },
      },
    );
    mocks.controllers.set(routeKey(threadA, "direct"), storeA);

    const routeA = {
      key: "Thread-ann-a",
      name: "Thread",
      params: { environmentId: String(threadA.environmentId), threadId: String(threadA.threadId) },
    };
    const fullscreenA = {
      key: "ThreadInspectorFullscreen-ann-a",
      name: "ThreadInspectorFullscreen",
      params: { environmentId: String(threadA.environmentId), threadId: String(threadA.threadId) },
    };
    const routeB = {
      key: "Thread-ann-b",
      name: "Thread",
      params: { environmentId: String(threadB.environmentId), threadId: String(threadB.threadId) },
    };

    const renderView = (
      routes: ReadonlyArray<{
        readonly key: string;
        readonly name: string;
        readonly params?: object;
      }>,
      options: { readonly fullscreenKey?: string; readonly showB?: boolean } = {},
    ) => {
      mocks.navState = { index: routes.length - 1, routes };
      act(() => {
        root.render(
          <>
            <TestRouteContext value={routeA}>
              <ThreadRouteScreen route={{ params: routeA.params }} />
            </TestRouteContext>
            {options.fullscreenKey ? (
              <TestRouteContext key={options.fullscreenKey} value={fullscreenA}>
                <ThreadRouteScreen route={{ params: fullscreenA.params }} />
              </TestRouteContext>
            ) : null}
            {options.showB ? (
              <TestRouteContext value={routeB}>
                <ThreadRouteScreen route={{ params: routeB.params }} />
              </TestRouteContext>
            ) : null}
          </>,
        );
      });
    };

    const announcements = () =>
      mocks.announceForAccessibilityWithOptions.mock.calls.map(([msg]) => msg as string);

    const pressAndSettle = async (index: number) => {
      await act(async () => {
        (
          container.querySelector('[data-testid="composer-stop-button"]') as HTMLButtonElement
        ).click();
      });
      act(() => {
        reads[index]!.emit(
          decodeFeedbackFrame({
            ...wireFixture.removed,
            commandId: CommandId.make(`cmd-ann-${index + 1}`),
            threadId: threadA.threadId,
          }),
        );
      });
    };

    const settledMsg = "Remote work stopped. Removed from the remote queue before it started.";

    renderView([{ key: "Home-1", name: "Home" }, routeA]);
    await pressAndSettle(0);
    expect(announcements()).toEqual(["Stopping remote work…", settledMsg]);

    // Opening same-thread fullscreen (and remounting it) must NOT re-announce the same settled result.
    renderView([{ key: "Home-1", name: "Home" }, routeA, fullscreenA], { fullscreenKey: "fs-1" });
    renderView([{ key: "Home-1", name: "Home" }, routeA, fullscreenA], { fullscreenKey: "fs-2" });
    expect(announcements()).toEqual(["Stopping remote work…", settledMsg]);

    // Returning to Thread A and pressing Dismiss clears announcement identity for the next press.
    renderView([{ key: "Home-1", name: "Home" }, routeA]);
    act(() => {
      (
        container.querySelector('button[aria-label="Dismiss stop status"]') as HTMLButtonElement
      ).click();
    });
    await pressAndSettle(1);
    expect(announcements()).toEqual([
      "Stopping remote work…",
      settledMsg,
      "Stopping remote work…",
      settledMsg,
    ]);

    // A new press directly from a settled state also announces its new pending and settled results.
    await pressAndSettle(2);
    expect(announcements()).toEqual([
      "Stopping remote work…",
      settledMsg,
      "Stopping remote work…",
      settledMsg,
      "Stopping remote work…",
      settledMsg,
    ]);

    // Leaving Thread A (pushing Thread B) and returning resets announcement identity as well.
    renderView([{ key: "Home-1", name: "Home" }, routeA, routeB], { showB: true });
    renderView([{ key: "Home-1", name: "Home" }, routeA]);
    await pressAndSettle(3);
    expect(announcements().filter((msg) => msg === settledMsg)).toHaveLength(4);
  });

  it("does not reset or repeat VoiceOver announcements on a refusal follow-up press or unavailable tap, while still announcing eventual results", async () => {
    const threadA: ScopedThreadRef = {
      environmentId: EnvironmentId.make("env-local"),
      threadId: ThreadId.make("thread-announce-f10"),
    };
    let work = { remoteOnly: true, hasWork: true, runId: null as RunId | null };
    const socket = { generation: 1 };
    let seq = 0;
    const reads: Array<{ readonly emit: (frame: RemoteComposerStopFeedbackV1) => boolean }> = [];
    const legacyReplies = [
      Promise.withResolvers<Exit.Exit<{ readonly sequence: number }, ThreadTasksError>>(),
      Promise.withResolvers<Exit.Exit<{ readonly sequence: number }, ThreadTasksError>>(),
    ];
    let legacyIndex = 0;
    const storeA = createComposerStopStore(
      threadA,
      { client: "mobile", access: "direct" },
      {
        read: () => ({
          work,
          connection: socket,
          guarded: true,
          canOperate: true,
          threadStop: true,
        }),
        subscribe: () => () => {},
        now: () => 0,
        after: () => () => {},
        commandId: async () => CommandId.make(`cmd-ann-f10-${++seq}`),
        legacy: () => legacyReplies[legacyIndex++]!.promise,
        guarded: async () => "accepted",
        feedback: (_connection, _id, receive, signal) => {
          const deferred = Promise.withResolvers<void>();
          signal.addEventListener("abort", () => deferred.resolve(), { once: true });
          reads.push({
            emit: (frame) => {
              const done = receive(frame);
              if (done) deferred.resolve();
              return done;
            },
          });
          return deferred.promise;
        },
      },
    );
    mocks.controllers.set(routeKey(threadA, "direct"), storeA);

    const routeA = {
      key: "Thread-ann-f10",
      name: "Thread",
      params: { environmentId: String(threadA.environmentId), threadId: String(threadA.threadId) },
    };
    const fullscreenA = {
      key: "ThreadInspectorFullscreen-ann-f10",
      name: "ThreadInspectorFullscreen",
      params: { environmentId: String(threadA.environmentId), threadId: String(threadA.threadId) },
    };

    const renderView = (
      routes: ReadonlyArray<{
        readonly key: string;
        readonly name: string;
        readonly params?: object;
      }>,
      fullscreenKey?: string,
    ) => {
      mocks.navState = { index: routes.length - 1, routes };
      act(() => {
        root.render(
          <>
            <TestRouteContext value={routeA}>
              <ThreadRouteScreen route={{ params: routeA.params }} />
            </TestRouteContext>
            {fullscreenKey ? (
              <TestRouteContext key={fullscreenKey} value={fullscreenA}>
                <ThreadRouteScreen route={{ params: fullscreenA.params }} />
              </TestRouteContext>
            ) : null}
          </>,
        );
      });
    };

    const announcements = () =>
      mocks.announceForAccessibilityWithOptions.mock.calls.map(([msg]) => msg as string);

    const localWorkMsg =
      "Remote stop could not be verified. This thread also has local work. Press Stop again to stop it here.";
    const settledMsg = "Remote work stopped. Removed from the remote queue before it started.";

    renderView([{ key: "Home-1", name: "Home" }, routeA]);
    await act(async () => {
      (
        container.querySelector('[data-testid="composer-stop-button"]') as HTMLButtonElement
      ).click();
    });
    act(() => {
      reads[0]!.emit(
        decodeFeedbackFrame({
          ...wireFixture.local_work,
          commandId: CommandId.make("cmd-ann-f10-1"),
          threadId: threadA.threadId,
        }),
      );
    });
    expect(announcements()).toEqual(["Stopping remote work…", localWorkMsg]);

    // F-10: starting a follow-up keeps the exact refusal on screen and must NOT reset/repeat VoiceOver.
    try {
      await act(async () => {
        (
          container.querySelector('[data-testid="composer-stop-button"]') as HTMLButtonElement
        ).click();
      });
      expect(storeA.getSnapshot()).toMatchObject({ phase: "pending", notice: "local_work" });
      renderView([{ key: "Home-1", name: "Home" }, routeA, fullscreenA], "fs-follow-up-pending");
      expect(announcements()).toEqual(["Stopping remote work…", localWorkMsg]);
    } finally {
      await act(async () => {
        legacyReplies[0]!.resolve(Exit.fail(new ThreadTasksError({ reason: "conflict" })));
      });
    }

    // Returning to the same refusal after a rejected follow-up still announces nothing new.
    renderView([{ key: "Home-1", name: "Home" }, routeA, fullscreenA], "fs-follow-up-rejected");
    expect(announcements()).toEqual(["Stopping remote work…", localWorkMsg]);

    // Once the follow-up succeeds (clearing the refusal), a later press announces pending and its eventual result.
    renderView([{ key: "Home-1", name: "Home" }, routeA]);
    await act(async () => {
      (
        container.querySelector('[data-testid="composer-stop-button"]') as HTMLButtonElement
      ).click();
      legacyReplies[1]!.resolve(Exit.succeed({ sequence: 1 }));
    });
    expect(storeA.getSnapshot().feedback).toBeNull();

    await act(async () => {
      (
        container.querySelector('[data-testid="composer-stop-button"]') as HTMLButtonElement
      ).click();
    });
    act(() => {
      reads[1]!.emit(
        decodeFeedbackFrame({
          ...wireFixture.removed,
          commandId: CommandId.make("cmd-ann-f10-2"),
          threadId: threadA.threadId,
        }),
      );
    });
    expect(announcements()).toEqual([
      "Stopping remote work…",
      localWorkMsg,
      "Stopping remote work…",
      settledMsg,
    ]);

    // A stale unavailable press (local run starts before changed() flushed) must NOT reset/repeat VoiceOver either.
    work = { remoteOnly: false, hasWork: true, runId: RunId.make("run-f8") };
    await act(async () => {
      (
        container.querySelector('[data-testid="composer-stop-button"]') as HTMLButtonElement
      ).click();
    });
    expect(mocks.alert).toHaveBeenCalledExactlyOnceWith("Could not update thread", "Try again.");
    renderView([{ key: "Home-1", name: "Home" }, routeA, fullscreenA], "fs-unavailable");
    expect(announcements()).toEqual([
      "Stopping remote work…",
      localWorkMsg,
      "Stopping remote work…",
      settledMsg,
    ]);
  });
});

describe("mobile remote Stop zero cost when unused and burst render count", () => {
  it.effect(
    "opens zero subscriptions or requests before Stop is pressed and triggers zero re-renders across streamed chunks and keystrokes",
    () =>
      Effect.gen(function* () {
        const threadRef: ScopedThreadRef = {
          environmentId: EnvironmentId.make("env-burst"),
          threadId: ThreadId.make("thread-burst"),
        };
        const mutations: CommandId[] = [];
        const feedbackStreams: CommandId[] = [];
        const session: RpcSession = {
          client: {
            [ORCHESTRATION_V2_WS_METHODS.dispatchGuardedRemoteComposerStop]: ({ commandId }) =>
              Effect.sync(() => {
                mutations.push(commandId);
                return { sequence: 1 };
              }),
            [ORCHESTRATION_V2_WS_METHODS.subscribeRemoteComposerStop]: ({ commandId }) =>
              Stream.suspend(() => {
                feedbackStreams.push(commandId);
                return Stream.empty;
              }),
          } as Pick<
            WsRpcProtocolClient,
            | typeof ORCHESTRATION_V2_WS_METHODS.dispatchGuardedRemoteComposerStop
            | typeof ORCHESTRATION_V2_WS_METHODS.subscribeRemoteComposerStop
          > as WsRpcProtocolClient,
          initialConfig: Effect.die("unused"),
          subscribeServerConfig: () => Stream.empty,
          ready: Effect.void,
          probe: Effect.void,
          inboundFrames: Effect.succeed(0),
          closed: Effect.never,
        };
        const origin = "https://environment.example.test";
        const target = new PrimaryConnectionTarget({
          environmentId: threadRef.environmentId,
          label: "Local",
          httpBaseUrl: origin,
          wsBaseUrl: "wss://environment.example.test",
        });
        const prepared: PreparedConnection = {
          environmentId: threadRef.environmentId,
          label: target.label,
          httpBaseUrl: origin,
          socketUrl: "wss://environment.example.test/ws",
          httpAuthorization: null,
          target,
        };
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target,
          state: yield* SubscriptionRef.make<SupervisorConnectionState>({
            ...AVAILABLE_CONNECTION_STATE,
            phase: "connected",
          }),
          session: yield* SubscriptionRef.make(Option.some(session)),
          prepared: yield* SubscriptionRef.make(Option.some(prepared)),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        });
        const authSession: AuthSessionState = {
          authenticated: true,
          auth: {
            policy: "remote-reachable",
            bootstrapMethods: [],
            sessionMethods: [],
            sessionCookieName: "test",
          },
          permissions: [AuthOrchestrationOperateScope],
        };
        const runtime = Atom.runtime(
          Layer.mergeAll(
            Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, {
              followStream: (_id, stream) =>
                Stream.provideService(
                  stream,
                  EnvironmentSupervisor.EnvironmentSupervisor,
                  supervisor,
                ),
              run: (_id, effect) =>
                Effect.provideService(
                  effect,
                  EnvironmentSupervisor.EnvironmentSupervisor,
                  supervisor,
                ),
              runStream: (_id, stream) =>
                Stream.provideService(
                  stream,
                  EnvironmentSupervisor.EnvironmentSupervisor,
                  supervisor,
                ),
            } as EnvironmentRegistry.EnvironmentRegistry["Service"]),
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make((request) =>
                Effect.sync(() => HttpClientResponse.fromWeb(request, Response.json(authSession))),
              ),
            ),
            Layer.succeed(
              SecureRandom.SecureRandom,
              SecureRandom.make((size) => new Uint8Array(size)),
            ),
          ),
        );

        const remoteSubagent = {
          id: NodeId.make("remote-node"),
          threadId: threadRef.threadId,
          runId: null,
          parentNodeId: NodeId.make("root"),
          origin: "app_owned" as const,
          createdBy: "agent" as const,
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: v2Projection.thread.providerInstanceId,
          providerThreadId: null,
          childThreadId: null,
          remoteChild: {
            environmentId: EnvironmentId.make("peer"),
            threadId: ThreadId.make("child"),
            label: "Peer",
          },
          nativeTaskRef: null,
          prompt: "",
          title: null,
          model: null,
          status: "running" as const,
          result: null,
          startedAt: v2Now,
          completedAt: null,
          updatedAt: v2Now,
        };

        const quietAtom = Atom.make({
          environmentId: threadRef.environmentId,
          projection: {
            ...v2Projection,
            subagents: [remoteSubagent],
            messages: [],
          },
        });
        const draftAtom = Atom.make("");
        const capsAtom = Atom.make({
          session,
          capabilities: {
            repositoryIdentity: false,
            threadStop: true,
            remoteComposerStopReadV1: true,
          } as const,
        });
        const registry = AtomRegistry.make();
        const bind = createRemoteComposerStop(runtime, {
          quietThreadAtom: () => quietAtom,
          server: { sessionCapabilitiesAtom: () => capsAtom },
          interruptTurn: { label: "legacy", run: () => Effect.die("unexpected legacy interrupt") },
        });
        const controller = bind(registry, threadRef, { client: "mobile", access: "direct" });

        const onRender = vi.fn();
        function StopConsumer() {
          const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
          return <span data-handles={String(snapshot.handlesPress)} />;
        }

        yield* Effect.promise(async () => {
          vi.useFakeTimers();
          try {
            act(() => {
              root.render(
                <Profiler id="stop-consumer" onRender={onRender}>
                  <StopConsumer />
                </Profiler>,
              );
            });
            await act(async () => {
              await vi.advanceTimersByTimeAsync(0);
            });
            expect(controller.getSnapshot().handlesPress).toBe(true);
            expect(mutations).toEqual([]);
            expect(feedbackStreams).toEqual([]);

            const rendersAfterSettle = onRender.mock.calls.length;

            // Stream a burst of 100 assistant/output chunks and 50 composer draft keystrokes.
            act(() => {
              for (let i = 0; i < 100; i += 1) {
                const current = registry.get(quietAtom);
                registry.set(quietAtom, {
                  ...current,
                  projection: {
                    ...current.projection,
                    messages: [
                      {
                        id: `msg-${i}`,
                        role: "assistant",
                        text: `chunk ${i}`,
                        createdAt: v2Now,
                      } as unknown as (typeof current.projection.messages)[number],
                    ],
                  },
                });
              }
              for (let i = 0; i < 50; i += 1) {
                registry.set(draftAtom, `draft-${i}`);
              }
            });

            expect(onRender.mock.calls.length).toBe(rendersAfterSettle);
            expect(mutations).toEqual([]);
            expect(feedbackStreams).toEqual([]);
          } finally {
            act(() => root.unmount());
            registry.dispose();
            vi.useRealTimers();
          }
        });
      }),
  );

  it.effect("causes zero extra route or composer renders across gate-off thread updates", () =>
    Effect.gen(function* () {
      const threadRef = mocks.selectedThreadRef;
      const gateOffCapabilities = {
        repositoryIdentity: false,
        threadStop: true,
      } as const;
      mocks.serverConfig = {
        environment: { capabilities: gateOffCapabilities },
        providers: [],
        usageLimitSources: [],
      } as unknown as ServerConfig;
      const mutations: CommandId[] = [];
      const feedbackStreams: CommandId[] = [];
      const session: RpcSession = {
        client: {
          [ORCHESTRATION_V2_WS_METHODS.dispatchGuardedRemoteComposerStop]: ({ commandId }) =>
            Effect.sync(() => {
              mutations.push(commandId);
              return { sequence: 1 };
            }),
          [ORCHESTRATION_V2_WS_METHODS.subscribeRemoteComposerStop]: ({ commandId }) =>
            Stream.suspend(() => {
              feedbackStreams.push(commandId);
              return Stream.empty;
            }),
        } as Pick<
          WsRpcProtocolClient,
          | typeof ORCHESTRATION_V2_WS_METHODS.dispatchGuardedRemoteComposerStop
          | typeof ORCHESTRATION_V2_WS_METHODS.subscribeRemoteComposerStop
        > as WsRpcProtocolClient,
        initialConfig: Effect.die("unused"),
        subscribeServerConfig: () => Stream.empty,
        ready: Effect.void,
        probe: Effect.void,
        inboundFrames: Effect.succeed(0),
        closed: Effect.never,
      };
      const origin = "https://environment.example.test";
      const target = new PrimaryConnectionTarget({
        environmentId: threadRef.environmentId,
        label: "Local",
        httpBaseUrl: origin,
        wsBaseUrl: "wss://environment.example.test",
      });
      const prepared: PreparedConnection = {
        environmentId: threadRef.environmentId,
        label: target.label,
        httpBaseUrl: origin,
        socketUrl: "wss://environment.example.test/ws",
        httpAuthorization: null,
        target,
      };
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target,
        state: yield* SubscriptionRef.make<SupervisorConnectionState>({
          ...AVAILABLE_CONNECTION_STATE,
          phase: "connected",
        }),
        session: yield* SubscriptionRef.make(Option.some(session)),
        prepared: yield* SubscriptionRef.make(Option.some(prepared)),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      });
      const authSession: AuthSessionState = {
        authenticated: true,
        auth: {
          policy: "remote-reachable",
          bootstrapMethods: [],
          sessionMethods: [],
          sessionCookieName: "test",
        },
        permissions: [AuthOrchestrationOperateScope],
      };
      const runtime = Atom.runtime(
        Layer.mergeAll(
          Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, {
            followStream: (_id, stream) =>
              Stream.provideService(
                stream,
                EnvironmentSupervisor.EnvironmentSupervisor,
                supervisor,
              ),
            run: (_id, effect) =>
              Effect.provideService(
                effect,
                EnvironmentSupervisor.EnvironmentSupervisor,
                supervisor,
              ),
            runStream: (_id, stream) =>
              Stream.provideService(
                stream,
                EnvironmentSupervisor.EnvironmentSupervisor,
                supervisor,
              ),
          } as EnvironmentRegistry.EnvironmentRegistry["Service"]),
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make((request) =>
              Effect.sync(() => HttpClientResponse.fromWeb(request, Response.json(authSession))),
            ),
          ),
          Layer.succeed(
            SecureRandom.SecureRandom,
            SecureRandom.make((size) => new Uint8Array(size)),
          ),
        ),
      );

      const remoteSubagent = {
        id: NodeId.make("remote-node-gate-off"),
        threadId: threadRef.threadId,
        runId: null,
        parentNodeId: NodeId.make("root"),
        origin: "app_owned" as const,
        createdBy: "agent" as const,
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: v2Projection.thread.providerInstanceId,
        providerThreadId: null,
        childThreadId: null,
        remoteChild: {
          environmentId: EnvironmentId.make("peer"),
          threadId: ThreadId.make("child"),
          label: "Peer",
        },
        nativeTaskRef: null,
        prompt: "",
        title: null,
        model: null,
        status: "running" as const,
        result: null,
        startedAt: v2Now,
        completedAt: null,
        updatedAt: v2Now,
      };
      const localSubagent = {
        ...remoteSubagent,
        id: NodeId.make("local-node-gate-off"),
        origin: "provider_native" as const,
        remoteChild: undefined,
      };

      const quietAtom = Atom.make({
        environmentId: threadRef.environmentId,
        projection: {
          ...v2Projection,
          subagents: [] as typeof v2Projection.subagents,
          messages: [] as typeof v2Projection.messages,
        },
      });
      const capsAtom = Atom.make({
        session,
        capabilities: gateOffCapabilities,
      });
      const registry = AtomRegistry.make();
      const bind = createRemoteComposerStop(runtime, {
        quietThreadAtom: () => quietAtom,
        server: { sessionCapabilitiesAtom: () => capsAtom },
        interruptTurn: { label: "legacy", run: () => Effect.die("unexpected legacy interrupt") },
      });
      mocks.bindStopOverride = (ref) => bind(registry, ref, { client: "mobile", access: "direct" });

      const onRouteRender = vi.fn();
      yield* Effect.promise(async () => {
        vi.useFakeTimers();
        try {
          act(() => {
            root.render(
              <Profiler id="thread-route-gate-off" onRender={onRouteRender}>
                <ThreadRouteScreen
                  route={{
                    params: {
                      environmentId: String(threadRef.environmentId),
                      threadId: String(threadRef.threadId),
                    },
                  }}
                />
              </Profiler>,
            );
          });
          await act(async () => {
            await vi.advanceTimersByTimeAsync(0);
          });
          expect(mocks.capturedComposerProps?.guardedStopHandlesPress).toBe(false);
          expect(mutations).toEqual([]);
          expect(feedbackStreams).toEqual([]);

          const routeRendersAfterSettle = onRouteRender.mock.calls.length;
          const composerRendersAfterSettle = mocks.composerRenderCount;

          // Stream 100 assistant/output chunks into the quiet thread atom.
          act(() => {
            for (let i = 0; i < 100; i += 1) {
              const current = registry.get(quietAtom);
              registry.set(quietAtom, {
                ...current,
                projection: {
                  ...current.projection,
                  messages: [
                    {
                      id: `msg-gate-off-${i}`,
                      role: "assistant",
                      text: `chunk ${i}`,
                      createdAt: v2Now,
                    } as unknown as (typeof current.projection.messages)[number],
                  ],
                },
              });
            }
          });
          expect(onRouteRender.mock.calls.length).toBe(routeRendersAfterSettle);
          expect(mocks.composerRenderCount).toBe(composerRendersAfterSettle);

          // Transition work states (idle -> remote subagent -> idle -> local subagent -> idle) with gate off.
          for (const subagents of [[remoteSubagent], [], [localSubagent], []] as const) {
            act(() => {
              const current = registry.get(quietAtom);
              registry.set(quietAtom, {
                ...current,
                projection: {
                  ...current.projection,
                  subagents: [...subagents],
                },
              });
            });
          }

          expect(onRouteRender.mock.calls.length).toBe(routeRendersAfterSettle);
          expect(mocks.composerRenderCount).toBe(composerRendersAfterSettle);
          expect(mutations).toEqual([]);
          expect(feedbackStreams).toEqual([]);
          expect(mocks.interruptTurn).not.toHaveBeenCalled();
          expect(mocks.announceForAccessibilityWithOptions).not.toHaveBeenCalled();
          expect(mocks.openThreadLinkCalls).toEqual([]);
          expect(mocks.environmentsHookCalls).toBe(0);
        } finally {
          act(() => root.unmount());
          registry.dispose();
          vi.useRealTimers();
        }
      });
    }),
  );

  it("causes zero extra route or composer renders across work changes while a capability-loss Stop card remains dismissible", async () => {
    const threadRef = mocks.selectedThreadRef;
    let guarded = true;
    let work = { remoteOnly: true, hasWork: true, runId: null as RunId | null };
    const socket = { generation: 1 };
    let notifyFacts: (() => void) | undefined;
    let seq = 0;
    const guardedCalls: CommandId[] = [];
    const readers: Array<{ readonly signal: AbortSignal }> = [];
    const store = createComposerStopStore(
      threadRef,
      { client: "mobile", access: "direct" },
      {
        read: () => ({
          work,
          connection: socket,
          guarded,
          canOperate: true,
          threadStop: true,
        }),
        subscribe: (listener) => {
          notifyFacts = listener;
          return () => {
            notifyFacts = undefined;
          };
        },
        now: () => 0,
        after: () => () => {},
        commandId: async () => CommandId.make(`cmd-cap-loss-${++seq}`),
        legacy: () => Promise.resolve(Exit.succeed({ sequence: 1 })),
        guarded: async (_connection, id) => {
          guardedCalls.push(id);
          return "accepted";
        },
        feedback: (_connection, _id, _receive, signal) => {
          const deferred = Promise.withResolvers<void>();
          signal.addEventListener("abort", () => deferred.resolve(), { once: true });
          readers.push({ signal });
          return deferred.promise;
        },
      },
    );
    mocks.controllers.set(routeKey(threadRef, "direct"), store);

    const onRouteRender = vi.fn();
    act(() => {
      root.render(
        <Profiler id="thread-route-cap-loss" onRender={onRouteRender}>
          <ThreadRouteScreen
            route={{
              params: {
                environmentId: String(threadRef.environmentId),
                threadId: String(threadRef.threadId),
              },
            }}
          />
        </Profiler>,
      );
    });

    await act(async () => {
      (
        container.querySelector('[data-testid="composer-stop-button"]') as HTMLButtonElement
      ).click();
    });
    expect(guardedCalls).toEqual([CommandId.make("cmd-cap-loss-1")]);
    expect(readers).toHaveLength(1);
    expect(readers[0]!.signal.aborted).toBe(false);
    expect(container.textContent).toContain("Stopping remote work…");

    // Lose the guarded capability while the reader is open; the unverified card stays dismissible.
    act(() => {
      guarded = false;
      notifyFacts?.();
    });
    expect(readers[0]!.signal.aborted).toBe(true);
    expect(mocks.capturedComposerProps?.guardedStopHandlesPress).toBe(false);
    expect(container.textContent).toContain("Remote stop could not be verified");
    const dismissButton = () =>
      container.querySelector<HTMLButtonElement>('button[aria-label="Dismiss stop status"]');
    expect(dismissButton()).not.toBeNull();
    const settledAfterLoss = store.getSnapshot();
    expect(settledAfterLoss).toMatchObject({
      handlesPress: false,
      phase: "settled",
      notice: null,
      canDismiss: true,
    });

    const routeCommitsAfterLoss = onRouteRender.mock.calls.length;
    const composerRendersAfterLoss = mocks.composerRenderCount;

    // Three work changes flip only snapshot.action (ordinary <-> none) while the card stays on screen.
    for (const nextWork of [
      { remoteOnly: false, hasWork: false, runId: null },
      { remoteOnly: true, hasWork: true, runId: null },
      { remoteOnly: false, hasWork: false, runId: null },
    ] as const) {
      act(() => {
        work = nextWork;
        notifyFacts?.();
      });
    }

    expect(store.getSnapshot().action.kind).toBe("none");
    expect(store.getSnapshot().feedback).toBe(settledAfterLoss.feedback);
    expect(onRouteRender.mock.calls.length).toBe(routeCommitsAfterLoss);
    expect(mocks.composerRenderCount).toBe(composerRendersAfterLoss);
    expect(container.textContent).toContain("Remote stop could not be verified");
    expect(dismissButton()).not.toBeNull();

    // Tapping Dismiss still re-renders and removes the retained card.
    act(() => {
      dismissButton()!.click();
    });
    expect(onRouteRender.mock.calls.length).toBeGreaterThan(routeCommitsAfterLoss);
    expect(mocks.composerRenderCount).toBeGreaterThan(composerRendersAfterLoss);
    expect(dismissButton()).toBeNull();
    expect(container.textContent).not.toContain("Remote stop could not be verified");
  });

  it.effect.each([
    { name: "an older server", capabilities: { repositoryIdentity: false } },
    {
      name: "the gate off with ordinary Stop still supported",
      capabilities: { repositoryIdentity: false, threadStop: true },
    },
  ] as const)(
    "keeps detail loading deferred during local creation with $name",
    ({ capabilities }) =>
      Effect.gen(function* () {
        const thread = mocks.selectedThreadRef;
        mocks.detailRefReady = false;
        mocks.serverConfig = {
          environment: { capabilities },
          providers: [],
          usageLimitSources: [],
        } as unknown as ServerConfig;
        const collected: ThreadId[] = [];
        const currentTarget = new PrimaryConnectionTarget({
          environmentId: thread.environmentId,
          label: "Fixture",
          httpBaseUrl: "https://qa.example.test",
          wsBaseUrl: "wss://qa.example.test",
        });
        const prepared: PreparedConnection = {
          environmentId: thread.environmentId,
          label: currentTarget.label,
          httpBaseUrl: currentTarget.httpBaseUrl,
          socketUrl: currentTarget.wsBaseUrl,
          httpAuthorization: null,
          target: currentTarget,
        };
        const session: RpcSession = {
          client: {} as WsRpcProtocolClient,
          initialConfig: Effect.succeed(mocks.serverConfig),
          subscribeServerConfig: () => Stream.empty,
          ready: Effect.void,
          probe: Effect.void,
          inboundFrames: Effect.succeed(0),
          closed: Effect.never,
        };
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: currentTarget,
          state: yield* SubscriptionRef.make<SupervisorConnectionState>({
            ...AVAILABLE_CONNECTION_STATE,
            phase: "connected",
          }),
          session: yield* SubscriptionRef.make(Option.some(session)),
          prepared: yield* SubscriptionRef.make(Option.some(prepared)),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        });
        const runtime = Atom.runtime(
          Layer.mergeAll(
            Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, {
              followStream: (_id, stream) =>
                Stream.provideService(
                  stream,
                  EnvironmentSupervisor.EnvironmentSupervisor,
                  supervisor,
                ),
            } as EnvironmentRegistry.EnvironmentRegistry["Service"]),
            Layer.succeed(
              EnvironmentCacheStore,
              EnvironmentCacheStore.of({
                loadShell: () => Effect.succeedNone,
                saveShell: () => Effect.void,
                loadThread: () => Effect.succeedNone,
                saveThread: () => Effect.void,
                removeThread: () => Effect.void,
                loadServerConfig: () => Effect.succeedNone,
                saveServerConfig: () => Effect.void,
                loadVcsRefs: () => Effect.succeedNone,
                saveVcsRefs: () => Effect.void,
                removeVcsRefs: () => Effect.void,
                clearVcsRefs: () => Effect.void,
                clear: () => Effect.void,
              }),
            ),
            Layer.succeed(
              ThreadSnapshotLoader,
              ThreadSnapshotLoader.of({
                load: (_prepared, id) =>
                  Effect.sync(() => {
                    collected.push(id);
                  }).pipe(Effect.andThen(Effect.never)),
              }),
            ),
            Layer.succeed(
              SecureRandom.SecureRandom,
              SecureRandom.make((size) => new Uint8Array(size)),
            ),
          ),
        );
        const raw = createEnvironmentThreadStateAtoms(runtime);
        const detail = createEnvironmentThreadDetailAtoms(raw.stateAtom);
        const caps = Atom.make({ session, capabilities });
        const registry = AtomRegistry.make();
        const bind = createRemoteComposerStop(runtime, {
          quietThreadAtom: detail.quietThreadAtom,
          server: { sessionCapabilitiesAtom: () => caps },
          interruptTurn: { label: "legacy", run: () => Effect.die("unexpected mutation") },
        });
        mocks.bindStopOverride = (ref) =>
          bind(registry, ref, { client: "mobile", access: "direct" });
        yield* Effect.promise(async () => {
          try {
            await act(async () => {
              root.render(
                <ThreadRouteScreen
                  route={{
                    params: {
                      environmentId: String(thread.environmentId),
                      threadId: String(thread.threadId),
                    },
                  }}
                />,
              );
            });
            expect(collected).toEqual([]);
          } finally {
            act(() => root.unmount());
            registry.dispose();
          }
        });
      }),
  );
});
