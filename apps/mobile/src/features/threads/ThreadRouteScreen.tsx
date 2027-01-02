import { showThreadAccessRefusal } from "../../state/thread-composer-error";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { getMobileSidebarMode } from "../home/useChatMode";
import { startMobileThread } from "./startMobileThread";
import * as Dialog from "../../components/ui/Dialog";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { useRememberThreadProject } from "./useRememberThreadProject";
import { useRouteAppeared } from "./useRouteAppeared";
import { useOpenPullRequest } from "../../native/useOpenPullRequest";
import { makeTurnCommandMetadata } from "../../lib/commandMetadata";
import { buildProjectThreadStartTurnInput } from "../../lib/projectThreadStartTurn";
import { useWorktreeSetup } from "./use-worktree-setup";
import { worktreeSetupAgentStarted } from "@t3tools/client-runtime/worktree-setup";
import { AppBar } from "../../components/ui/AppBar";
import {
  StackActions,
  useIsFocused,
  useNavigation,
  useNavigationState,
  useRoute,
  type StaticScreenProps,
} from "@react-navigation/native";
import {
  createContext,
  memo,
  use,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useGT, useMessages } from "gt-react-native";
import * as Option from "effect/Option";
import {
  AuthOrchestrationOperateScope,
  AuthTerminalOperateScope,
  AuthTerminalReadScope,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  isProviderNativeSubagentThread,
  MessageId,
  ThreadId,
  type ProjectScript,
} from "@t3tools/contracts";
import {
  projectScriptCwd,
  projectScriptRuntimeEnv,
  projectScriptTerminalInput,
  resolveProjectScripts,
} from "@t3tools/shared/projectScripts";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useConnectionsReady } from "../../state/workspace";
import { useEnvironmentShellReadiness } from "../../state/shell";
import { restoredNewTaskDraftKey } from "../../state/new-task-draft-key";
import { captureNewThreadGroupFocus } from "../../state/sidebar-group-focus";
import { clearPendingThreadCreationOutcome } from "../../state/pending-thread-creation";
import { recoverFailedThreadDraft } from "../../state/recover-failed-thread-draft";
import { useEnvironmentQuery } from "../../state/query";
import { dismissGitActionResult, useGitActionProgress } from "../../state/use-vcs-action-state";
import { vcsEnvironment } from "../../state/vcs";
import { EmptyState } from "../../components/ui/EmptyState";
import { LoadingScreen } from "../../components/LoadingScreen";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { isModelSelectionUnavailable } from "../../lib/modelOptions";
import { useDelayedStatus } from "../../lib/useDelayedStatus";
import { connectionRetryLabel } from "./floating-working-status";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useThreadShell } from "../../state/entities";
import { NATIVE_LIQUID_GLASS_SUPPORTED } from "../../native/native-glass";
import { connectionTone } from "../connection/connectionTone";
import { runtimeConnectionErrorText } from "../connection/environmentStatusText";
import {
  useRemoteConnections,
  useRemoteConnectionStatus,
  useRemoteEnvironmentRuntime,
} from "../../state/use-remote-environment-registry";
import { useKnownTerminalSessions } from "../../state/use-terminal-session";
import { uuidv4 } from "../../lib/uuid";
import {
  isAtomCommandInterrupted,
  reportAtomCommandResult,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useIsTeamShare } from "../../state/presentation";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { useSelectedThreadDetailState } from "../../state/use-thread-detail";
import { useThreadSelection } from "../../state/use-thread-selection";
import { GitActionProgressOverlay } from "./GitActionProgressOverlay";
import {
  buildTerminalMenuSessions,
  nextOpenTerminalId,
  resolveProjectScriptTerminalId,
} from "../terminal/terminalMenu";
import {
  resolvePreferredThreadWorktreePath,
  stagePendingTerminalLaunch,
} from "../terminal/terminalLaunchContext";
import type { ThreadDetailScreenProps } from "./ThreadDetailScreen";
import { ThreadScreenBinding, ThreadScreenFallback, ThreadScreenHost } from "./ThreadScreenHost";
import { draftRouteIdentity, isThreadRouteActiveInNavigationState } from "./thread-route-state";
import { NewTaskDraftRouteScreen, type NewTaskDraftRouteParams } from "./NewTaskDraftRouteScreen";
import { GitOverviewSheet } from "./git/GitOverviewSheet";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSelectedThreadGitActions } from "../../state/use-selected-thread-git-actions";
import { useSelectedThreadGitState } from "../../state/use-selected-thread-git-state";
import { useSelectedThreadRequests } from "../../state/use-selected-thread-requests";
import { useSelectedThreadWorktree } from "../../state/use-selected-thread-worktree";
import { useRetainMobileComposerStop } from "../../state/remoteComposerStop";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import { createQueuedRunEditHold } from "@t3tools/client-runtime/queued-run-edit";
import { connectionAtomRuntime } from "../../connection/runtime";
import { isAppActive, subscribeAppState } from "../../lib/appState";
import { appAtomRegistry } from "../../state/atom-registry";
import { serverEnvironment } from "../../state/server";
import { useThreadComposerState } from "../../state/use-thread-composer-state";
import { resolveMergeBackTargetThreadId } from "@t3tools/client-runtime/state/thread-relationships";
import { resolveLatestMergeBackRun } from "@t3tools/client-runtime/state/thread-workflows";
import { useTeamScope } from "../../state/team-scope";
import { threadEnvironment } from "../../state/threads";
import { useThreadRoster } from "../../state/threadRoster";
import {
  EMPTY_ENVIRONMENT_THREAD_STATE,
  agentPanelCompactionBlocked,
  agentPanelMatchesSelection,
  threadErrorText,
} from "@t3tools/client-runtime/state/threads";
import { useProjects, useServerConfigs } from "../../state/entities";
import {
  projectThreadContentPresentation,
  threadSyncStatusLabel,
} from "./threadContentPresentation";
import {
  Inspector,
  useAdaptiveWorkspaceLayout,
  useWorkspacePaneState,
} from "../layout/AdaptiveWorkspaceLayout";
import { ThreadFileNavigatorPane } from "../files/thread-file-navigator-pane";
import { InspectorColumnVisibleContext } from "../layout/inspector-bar-store";
import { InspectorSheetContext } from "../layout/workspace-inspector-sheet";
import type { InspectorContent } from "../layout/inspector-panes";
import {
  threadDetailErrorIsCurrent,
  threadRouteIsHydrating,
  threadRouteOpensDraft,
  unavailableThreadReplacement,
} from "./thread-route-hydration";
import { ThreadHeader } from "./ThreadHeader";
import { AgentInspectorWhileVisible } from "./AgentInspector";
import { useFocusedThreadTasksOpener } from "../keyboard/hardwareKeyboardCommands";
import { resumeThread } from "./resume-thread";
import {
  useAndroidWorkspaceBack,
  useWorkspaceBackNavigation,
} from "../layout/workspace/useAndroidWorkspaceNavigation";
import { openSettings } from "../settings/settings-navigation";
import { ThreadInspectorHeader, type ThreadInspectorPresentation } from "./thread-inspector-header";
import { InspectorContentScope, ThreadInspectorPreview } from "./thread-inspector-preview";
import { useStartSideChat } from "./useStartSideChat";
import { useThreadStatusAnnouncements } from "./useThreadStatusAnnouncements";
import type { ThreadInspectorMode, ThreadInspectorTarget } from "./thread-inspector-navigation";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";

function firstRouteParam(value: string | string[] | undefined): string | null {
  const first = Array.isArray(value) ? value[0] : value;
  return first === undefined || first.trim().length === 0 ? null : first;
}

const RECONNECT_ERROR_DELAY_MS = 5_000;

// The inspector pane's bar belongs to ThreadInspectorHeader; the fallback must not draw its own.
const InspectorHeaderShownContext = createContext(false);

function ThreadRouteFallbackLayout(props: { readonly children: ReactNode }) {
  const gt = useGT();
  const goBack = useWorkspaceBackNavigation();
  const inspectorHeaderShown = use(InspectorHeaderShownContext);
  return (
    <ThreadScreenFallback
      header={
        inspectorHeaderShown ? undefined : (
          <AppBar title={gt("Thread")} onBackToList={goBack} hideBottomBorder />
        )
      }
    >
      {props.children}
    </ThreadScreenFallback>
  );
}

function OpeningThreadLoadingScreen() {
  const gt = useGT();
  return (
    <ThreadRouteFallbackLayout>
      <LoadingScreen message={gt("Opening thread…")} messagePlacement="above-spinner" embedded />
    </ThreadRouteFallbackLayout>
  );
}

type ThreadRouteScreenRouteProps = StaticScreenProps<{
  readonly environmentId?: string;
  readonly threadId?: string;
  readonly draft?: NewTaskDraftRouteParams;
  readonly inspector?: ThreadInspectorTarget;
  readonly prompt?: string | string[];
}>;

interface ThreadRouteScreenProps extends ThreadRouteScreenRouteProps {
  readonly inspectorPresentation?: ThreadInspectorPresentation;
  readonly onReturnToThread?: () => void;
  readonly renderInspector?: () => ReactNode;
}

function ThreadUnavailableScreen(props: {
  readonly actionLabel: string;
  readonly onAction: () => void;
}) {
  const gt = useGT();
  return (
    <ThreadRouteFallbackLayout>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={{
          flexGrow: 1,
          justifyContent: "center",
          paddingHorizontal: 24,
          paddingVertical: 32,
        }}
        className="bg-screen flex-1 android:bg-transparent"
      >
        <EmptyState
          title={gt("Thread unavailable")}
          detail={gt("This thread is not available in the current mobile snapshot.")}
          actionLabel={props.actionLabel}
          onAction={props.onAction}
        />
      </ScrollView>
    </ThreadRouteFallbackLayout>
  );
}

/** A thread that can't load leaves for the Chat list or a new Code task instead of a dead end. */
function UnavailableThreadDraftRedirect(props: { readonly environmentId: EnvironmentId }) {
  const navigation = useNavigation();
  const route = useRoute();
  const isFocused = useIsFocused();
  const projects = useProjects();
  const teamScope = useTeamScope();
  const serverConfigs = useServerConfigs();
  const leave = useEffectEvent(() => {
    const state = navigation.getState();
    if (!state) return;
    const top = state.routes[state.index];
    if (top?.key !== route.key || top.params !== route.params) return;
    const replace = (action: ReturnType<typeof StackActions.replace>) =>
      navigation.dispatch({ ...action, target: state.key });
    const replacement = unavailableThreadReplacement({
      teamScope,
      mode: getMobileSidebarMode(),
      environmentId: props.environmentId,
      projects,
      isScratch: (project) =>
        isScratchProject(project, serverConfigs.get(project.environmentId)?.scratchWorkspaceRoot),
    });
    if (replacement.kind === "home") {
      replace(StackActions.replace("Home"));
      return;
    }
    const { project } = replacement;
    startMobileThread({
      mode: "code",
      openThreadRoute: (params) => replace(StackActions.replace("Thread", params)),
      code: project
        ? {
            requestId: uuidv4(),
            environmentId: String(project.environmentId),
            projectId: String(project.id),
          }
        : { requestId: uuidv4() },
    });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a retained stack screen can redirect only when it is on top
  useEffect(() => {
    if (isFocused) leave();
  }, [isFocused]);
  return <OpeningThreadLoadingScreen />;
}

export function ThreadRouteScreen(props: ThreadRouteScreenProps) {
  const routeAppeared = useRouteAppeared();
  return (
    <ThreadScreenHost>
      {props.route.params?.draft ? (
        <NewTaskDraftRouteScreen
          key={draftRouteIdentity(props.route.params.draft)}
          route={{ ...props.route, params: props.route.params.draft }}
          routeAppeared={routeAppeared}
        />
      ) : (
        <LiveThreadRouteController {...props} />
      )}
    </ThreadScreenHost>
  );
}

function LiveThreadRouteController(props: ThreadRouteScreenProps) {
  const gt = useGT();
  useAndroidWorkspaceBack();
  const connectionsReady = useConnectionsReady();
  const { connectionState } = useRemoteConnectionStatus();
  const { selectedThread, selectedThreadDetailRef } = useThreadSelection();
  const params = props.route.params ?? {};
  const environmentIdRaw = firstRouteParam(params.environmentId);
  const threadIdRaw = firstRouteParam(params.threadId);
  const environmentId = environmentIdRaw ? EnvironmentId.make(environmentIdRaw) : null;
  const currentRoute = useRoute();
  const routeName = currentRoute.name;
  const routeKey = currentRoute.key;
  const routeThreadKey =
    environmentId !== null && threadIdRaw !== null
      ? scopedThreadKey(environmentId, ThreadId.make(threadIdRaw))
      : null;
  const tabActivity = use(NativeWorkspaceTabActivityContext);
  const tabActive = tabActivity === null || (tabActivity.active && tabActivity.headerOnly !== true);
  const routeActiveInStack = useNavigationState((state) =>
    isThreadRouteActiveInNavigationState(state, { routeKey, threadKey: routeThreadKey }),
  );
  const threadRouteActive = tabActive && routeActiveInStack;
  const retainedStopRef =
    threadRouteActive &&
    selectedThreadDetailRef !== null &&
    scopedThreadKey(selectedThreadDetailRef.environmentId, selectedThreadDetailRef.threadId) ===
      routeThreadKey
      ? selectedThreadDetailRef
      : null;
  useRetainMobileComposerStop(retainedStopRef, "direct");
  const routeEnvironmentRuntime = useRemoteEnvironmentRuntime(environmentId);
  const routeEnvironmentShellState = useEnvironmentShellReadiness(environmentId);
  const { onReconnectEnvironment } = useRemoteConnections();
  const navigation = useNavigation();
  const routeConnectionState =
    routeEnvironmentRuntime?.connectionState ?? (environmentId ? "available" : connectionState);
  const selectedThreadKey =
    selectedThread === null
      ? null
      : scopedThreadKey(selectedThread.environmentId, selectedThread.id);
  const selectedThreadDetailState = useSelectedThreadDetailState();
  const detailError = selectedThreadDetailState.error;
  const [errorBeforeConnected, setErrorBeforeConnected] = useState(() =>
    routeConnectionState === "connected" ? Option.none<string>() : detailError,
  );
  if (routeConnectionState !== "connected" && errorBeforeConnected !== detailError) {
    setErrorBeforeConnected(detailError);
  }
  const withInspectorHeader = (content: ReactNode) =>
    props.inspectorPresentation ? (
      <InspectorHeaderShownContext value>
        <ThreadInspectorHeader
          title={selectedThread?.title ?? gt("Thread")}
          {...props.inspectorPresentation}
        />
        {content}
      </InspectorHeaderShownContext>
    ) : (
      content
    );

  if (environmentId === null || threadIdRaw === null) {
    return withInspectorHeader(<OpeningThreadLoadingScreen />);
  }

  if (selectedThread !== null && selectedThreadKey === routeThreadKey) {
    // ThreadRouteContent draws its own inspector header so it can show the sync status.
    return (
      <InspectorHeaderShownContext value={props.inspectorPresentation !== undefined}>
        <ThreadRouteContent
          {...props}
          selectedThreadDetailState={selectedThreadDetailState}
          stopActive={threadRouteActive}
        />
      </InspectorHeaderShownContext>
    );
  }

  const stillHydrating = threadRouteIsHydrating({
    isLoadingConnections: !connectionsReady,
    environmentRegistered: routeEnvironmentRuntime !== null,
    localCacheRead:
      routeEnvironmentShellState.cacheRead &&
      selectedThreadDetailState !== EMPTY_ENVIRONMENT_THREAD_STATE,
    connectionState: routeConnectionState,
    shellStatus: routeEnvironmentShellState.status,
    shellHasError: routeEnvironmentShellState.hasError,
    detailStatus: selectedThreadDetailState.status,
    detailHasError: threadDetailErrorIsCurrent({
      connectionState: routeConnectionState,
      error: detailError,
      errorBeforeConnected,
    }),
  });

  if (stillHydrating) {
    return withInspectorHeader(<OpeningThreadLoadingScreen />);
  }

  if (
    routeName === "Thread" &&
    !props.inspectorPresentation &&
    threadRouteOpensDraft({
      connectionState: routeConnectionState,
      detailStatus: selectedThreadDetailState.status,
    })
  ) {
    return <UnavailableThreadDraftRedirect environmentId={environmentId} />;
  }

  return withInspectorHeader(
    <ThreadUnavailableScreen
      actionLabel={
        routeEnvironmentRuntime === null ? gt("Manage environments") : gt("Reconnect environment")
      }
      onAction={() => {
        if (routeEnvironmentRuntime !== null) {
          onReconnectEnvironment(environmentId);
          return;
        }
        openSettings(navigation, "SettingsEnvironments");
      }}
    />,
  );
}

const retainQueuedRunEditHold = createQueuedRunEditHold(
  connectionAtomRuntime,
  serverEnvironment,
  appAtomRegistry,
  { read: isAppActive, subscribe: subscribeAppState },
);

function ThreadRouteContent({
  route,
  inspectorPresentation,
  renderInspector,
  onReturnToThread,
  selectedThreadDetailState,
  stopActive,
}: ThreadRouteScreenProps & {
  readonly selectedThreadDetailState: ReturnType<typeof useSelectedThreadDetailState>;
  readonly stopActive: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const { layout, showInspector } = useAdaptiveWorkspaceLayout();
  const { connectionState } = useRemoteConnectionStatus();
  const { onReconnectEnvironment } = useRemoteConnections();
  const {
    selectedThread,
    selectedThreadCreation,
    selectedThreadDetailRef,
    selectedThreadProject,
    selectedEnvironmentConnection,
  } = useThreadSelection();
  useRememberThreadProject(selectedThreadProject);
  const canOperateThread = useEnvironmentScope(
    selectedThread?.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  const canReadTerminal = useEnvironmentScope(
    selectedThread?.environmentId ?? null,
    AuthTerminalReadScope,
  );
  const canOperateTerminal = useEnvironmentScope(
    selectedThread?.environmentId ?? null,
    AuthTerminalOperateScope,
  );
  const selectedThreadDetail = Option.getOrNull(selectedThreadDetailState.data);
  const { selectedThreadCwd } = useSelectedThreadWorktree();
  // A host keeps its files and git from a team it shares with.
  const isTeamShare = useIsTeamShare(selectedThread?.environmentId ?? null);
  const readableCwd = isTeamShare ? null : selectedThreadCwd;
  const startSideChat = useStartSideChat();
  const requests = useSelectedThreadRequests();
  const composer = useThreadComposerState({
    startSideChat,
    hasPendingApproval: requests.activePendingApprovals.length > 0,
    hasPendingQuestion:
      requests.activePendingUserInput !== null || selectedThread?.hasPendingUserInput === true,
    stopActive,
  });
  const editRunId = stopActive ? composer.queuedRunEdit?.runId : undefined;
  const editEnvironmentId = selectedThreadDetailRef?.environmentId;
  const editThreadId = selectedThreadDetailRef?.threadId;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Renews the server hold for the visible editor.
  useEffect(() => {
    if (editRunId && editEnvironmentId && editThreadId)
      return retainQueuedRunEditHold(
        { environmentId: editEnvironmentId, threadId: editThreadId },
        editRunId,
      );
  }, [editEnvironmentId, editRunId, editThreadId]);
  const gitState = useSelectedThreadGitState();
  const gitActions = useSelectedThreadGitActions();
  useThreadStatusAnnouncements({
    threadKey:
      selectedThread === null || isProviderNativeSubagentThread(selectedThread.source)
        ? null
        : scopedThreadKey(selectedThread.environmentId, selectedThread.id),
    // A preview beside its host names its thread, so the two threads' statuses can't be confused.
    subject:
      inspectorPresentation !== undefined && "onMaximize" in inspectorPresentation
        ? (selectedThread?.title ?? null)
        : null,
    approvalRequestId: requests.activePendingApproval?.requestId ?? null,
    userInputRequestId: requests.activePendingUserInput?.requestId ?? null,
    shellRequestId: selectedThread?.source.pendingRuntimeRequest?.id ?? null,
    shellPendingUserInput: selectedThread?.hasPendingUserInput === true,
    working: composer.activeWorkStartedAt !== null || composer.isCompacting,
    run: composer.selectedThreadAnnouncedRun,
    detailBehind: composer.selectedThreadDetailBehindShell,
  });
  const interruptThreadTurn = useAtomCommand(threadEnvironment.interruptTurn, "thread interrupt");
  const resumeThreadQueue = useAtomCommand(threadEnvironment.resumeThreadQueue, {
    label: "resume queue",
    reportFailure: false,
  });
  const continueThreadRun = useAtomCommand(threadEnvironment.startTurn, {
    label: "continue thread",
    reportFailure: false,
  });
  const setThreadRuntimeMode = useAtomCommand(threadEnvironment.setRuntimeMode, {
    label: "set thread runtime mode",
    reportFailure: false,
  });
  const setThreadInteractionMode = useAtomCommand(threadEnvironment.setInteractionMode, {
    label: "set thread interaction mode",
    reportFailure: false,
  });
  const loadEarlierHistory = useAtomCommand(threadEnvironment.loadEarlierHistory, {
    label: "load earlier thread history",
    reportFailure: false,
  });
  const historyControls = (() => {
    const history = selectedThreadDetailState.history;
    if (!selectedThread) {
      return undefined;
    }
    if (!history.hasMoreHistory && history.error === null) {
      return undefined;
    }
    return {
      hasMoreHistory: history.hasMoreHistory,
      loading: history.loading,
      error: history.error === null ? null : threadErrorText(history.error, m),
      onLoadEarlier: () => {
        void loadEarlierHistory({
          environmentId: selectedThread.environmentId,
          input: { threadId: selectedThread.id },
        });
      },
      onLoadThrough: (throughEntryId: string) => {
        void loadEarlierHistory({
          environmentId: selectedThread.environmentId,
          input: { threadId: selectedThread.id, throughEntryId },
        });
      },
    };
  })();
  const navigation = useNavigation();
  const selectDetail = useSelectWorkspaceDetail();
  const openPullRequest = useOpenPullRequest();
  const mergeBack = useAtomCommand(threadEnvironment.mergeBack, "merge thread back");
  const mergeBackTargetThreadId = resolveMergeBackTargetThreadId(selectedThreadDetail);
  const mergeBackRun =
    selectedThreadDetail === null ? null : resolveLatestMergeBackRun(selectedThreadDetail);
  const mergeBackBusyRef = useRef(false);
  const handleMergeBack = async () => {
    if (
      mergeBackBusyRef.current ||
      !selectedThread ||
      mergeBackTargetThreadId === null ||
      mergeBackRun === null
    ) {
      return;
    }
    mergeBackBusyRef.current = true;
    const result = await mergeBack({
      environmentId: selectedThread.environmentId,
      input: {
        sourceThreadId: selectedThread.id,
        targetThreadId: mergeBackTargetThreadId,
        runId: mergeBackRun.id,
        creationSource: "mobile",
      },
    });
    mergeBackBusyRef.current = false;
    if (result._tag !== "Success") return;
    selectDetail({
      name: "Thread",
      params: { environmentId: selectedThread.environmentId, threadId: mergeBackTargetThreadId },
    });
  };
  const params = route.params ?? {};
  const environmentIdRaw = firstRouteParam(params.environmentId);
  const environmentId = environmentIdRaw ? EnvironmentId.make(environmentIdRaw) : null;
  const threadId = firstRouteParam(params.threadId);
  const routeThreadIdentity =
    environmentIdRaw !== null && threadId !== null ? `${environmentIdRaw}:${threadId}` : null;
  // The chosen mode survives thread switches; "route" only applies while the route
  // supplies an inspector, which is also the default whenever it does.
  const [chosenInspectorMode, setChosenInspectorMode] = useState<ThreadInspectorMode | null>(null);
  const previewTarget = inspectorPresentation ? undefined : params.inspector;
  const revealPreview = useEffectEvent(() => showInspector());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens the workspace navigator's inspector pane when route params bring a preview target
  useEffect(() => {
    if (previewTarget) revealPreview();
  }, [previewTarget]);
  const routeEnvironmentRuntime = useRemoteEnvironmentRuntime(environmentId);
  const routeConnectionState =
    routeEnvironmentRuntime?.connectionState ?? (environmentId ? "available" : connectionState);
  const routeConnectionError = routeEnvironmentRuntime
    ? runtimeConnectionErrorText(routeEnvironmentRuntime, m)
    : null;
  const selectedThreadWithDraftSettings = selectedThread
    ? {
        ...selectedThread,
        modelSelection: composer.modelSelection ?? selectedThread.modelSelection,
        runtimeMode: composer.runtimeMode ?? selectedThread.runtimeMode,
        interactionMode: composer.interactionMode ?? selectedThread.interactionMode,
      }
    : null;

  const usesNativeHeaderGlass = NATIVE_LIQUID_GLASS_SUPPORTED;
  const delegatedFrom = selectedThread?.delegatedFrom ?? null;
  const delegatedFromRef =
    delegatedFrom === null
      ? null
      : scopeThreadRef(delegatedFrom.environmentId, delegatedFrom.threadId);
  // The title it had at delegation, until this client sees the parent itself.
  const delegatedFromThread = useThreadShell(delegatedFromRef);
  const launchedFrom = useThreadRoster(selectedThreadDetailRef)?.launchedFrom ?? null;
  const headerSubtitle = [
    selectedThreadProject?.title ?? null,
    selectedEnvironmentConnection?.environmentLabel ?? null,
    // Delegated or launched work names the thread it came from; other linked work its origin.
    delegatedFrom !== null
      ? gt("Subagent of {title}", { title: delegatedFromThread?.title ?? delegatedFrom.title })
      : launchedFrom !== null
        ? gt("Started by {title}", { title: launchedFrom.title ?? gt("Untitled thread") })
        : selectedThread?.linkOrigin
          ? gt("From {origin}", { origin: selectedThread.linkOrigin.label })
          : null,
  ]
    .filter(Boolean)
    .join(" · ");
  const gitStatus = useEnvironmentQuery(
    selectedThread !== null && readableCwd !== null
      ? vcsEnvironment.status({
          environmentId: selectedThread.environmentId,
          input: { cwd: readableCwd },
        })
      : null,
  );
  const { sessions: knownTerminalSessions } = useKnownTerminalSessions({
    environmentId: selectedThread?.environmentId ?? null,
    threadId: selectedThread?.id ?? null,
  });
  const terminalMenuSessions = buildTerminalMenuSessions(
    {
      knownSessions: knownTerminalSessions ?? [],
      workspaceRoot: selectedThreadProject?.workspaceRoot ?? null,
    },
    m,
  );
  const selectedThreadDetailWorktreePath = selectedThreadDetail?.thread.worktreePath ?? null;
  const handleReconnectEnvironment = () => {
    if (!environmentId) {
      return;
    }
    onReconnectEnvironment(environmentId);
  };

  const gitActionProgressTarget = {
    environmentId: selectedThread?.environmentId ?? null,
    cwd: selectedThreadCwd,
  };
  const gitActionProgress = useGitActionProgress(
    gitActionProgressTarget,
    selectedThread === null
      ? null
      : { environmentId: selectedThread.environmentId, threadId: selectedThread.id },
  );

  const handleOpenGitInspector = () => {
    navigation.setParams({ inspector: undefined });
    setChosenInspectorMode("git");
    showInspector();
  };
  const handleOpenFilesInspector = () => {
    if (selectedThread === null || selectedThreadCwd === null) {
      return;
    }
    navigation.setParams({ inspector: undefined });
    setChosenInspectorMode(renderInspector === undefined ? "files" : "route");
    showInspector();
  };
  const handleOpenAgentInspector = () => {
    navigation.setParams({ inspector: undefined });
    setChosenInspectorMode("agent");
    showInspector();
  };
  const routeFocused = useIsFocused();
  useFocusedThreadTasksOpener(
    !inspectorPresentation &&
      routeFocused &&
      routeEnvironmentRuntime?.serverConfig?.environment.capabilities.threadTasksV1 === true &&
      selectedThread !== null &&
      selectedThreadCreation === null
      ? { environmentId: selectedThread.environmentId, threadId: selectedThread.id }
      : null,
    handleOpenAgentInspector,
  );
  const handleOpenConnectionEditor = () => {
    void navigation.navigate("Connections");
  };
  const handleStopThread = async () => {
    if (composer.composerStop.snapshot.handlesPress) {
      const outcome = await composer.composerStop.press();
      if (outcome.kind === "timed_out" || outcome.kind === "guarded") return;
      if (outcome.kind === "ignored") {
        if (outcome.reason === "unavailable") {
          Dialog.alert(gt("Could not update thread"), gt("Try again."));
        }
        return;
      }
      if (outcome.result._tag === "Failure") {
        reportAtomCommandResult(outcome.result, { label: "thread interrupt" });
      }
      return;
    }
    if (
      !selectedThread ||
      !readEnvironmentScope(selectedThread.environmentId, AuthOrchestrationOperateScope) ||
      composer.interruptibleRunId === null
    ) {
      return;
    }
    const runId = composer.interruptibleRunId;
    composer.composerStop.dismiss();
    composer.setStopPending(runId, true);
    const result = await interruptThreadTurn({
      environmentId: selectedThread.environmentId,
      input: { threadId: selectedThread.id, runId },
    });
    if (result._tag === "Failure") composer.setStopPending(runId, false);
  };

  const handleResumeQueue = async () => {
    if (!selectedThread || !composer.canResume) return;
    const result = await resumeThread({
      thread: selectedThread,
      resumableRunId: composer.resumableRunId,
      queueHeld: composer.queueHeld,
      runtimeMode: composer.runtimeMode ?? selectedThread.runtimeMode,
      interactionMode: composer.interactionMode ?? selectedThread.interactionMode,
      modelSelection: composer.modelSelection,
      messageId: MessageId.make(uuidv4()),
      createdAt: new Date().toISOString(),
      setRuntimeMode: setThreadRuntimeMode,
      setInteractionMode: setThreadInteractionMode,
      startTurn: continueThreadRun,
      resumeQueue: resumeThreadQueue,
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      const threadKey = scopedThreadKey(selectedThread.environmentId, selectedThread.id);
      if (showThreadAccessRefusal(threadKey, error)) return;
      Dialog.alert(
        gt("Could not resume thread"),
        errorDisplayMessage(error, m) ?? gt("Try again."),
      );
    }
  };

  const handleOpenTerminal = (nextTerminalId?: string | null) => {
    if (
      !selectedThread ||
      !selectedThreadProject?.workspaceRoot ||
      (!readEnvironmentScope(selectedThread.environmentId, AuthTerminalReadScope) &&
        !readEnvironmentScope(selectedThread.environmentId, AuthTerminalOperateScope))
    ) {
      return;
    }

    void navigation.navigate("ThreadTerminal", {
      environmentId: String(selectedThread.environmentId),
      threadId: String(selectedThread.id),
      ...(nextTerminalId ? { terminalId: nextTerminalId } : {}),
    });
  };

  const handleOpenNewTerminal = () => {
    if (
      !selectedThread ||
      !selectedThreadProject?.workspaceRoot ||
      !readEnvironmentScope(selectedThread.environmentId, AuthTerminalOperateScope)
    ) {
      return;
    }

    const nextId = nextOpenTerminalId({
      listedTerminalIds: terminalMenuSessions.map((session) => session.terminalId),
      ...(knownTerminalSessions === null ||
      !readEnvironmentScope(selectedThread.environmentId, AuthTerminalReadScope)
        ? { uniqueSuffix: uuidv4() }
        : {}),
    });
    void navigation.navigate("ThreadTerminal", {
      environmentId: String(selectedThread.environmentId),
      threadId: String(selectedThread.id),
      terminalId: nextId,
    });
  };

  const handleRunProjectScript = async (script: ProjectScript) => {
    if (
      !selectedThread ||
      !selectedThreadProject?.workspaceRoot ||
      !readEnvironmentScope(selectedThread.environmentId, AuthTerminalOperateScope)
    ) {
      return;
    }

    const targetTerminalId = resolveProjectScriptTerminalId({
      existingTerminalIds: terminalMenuSessions.map((session) => session.terminalId),
      ...(knownTerminalSessions === null ||
      !readEnvironmentScope(selectedThread.environmentId, AuthTerminalReadScope)
        ? { uniqueSuffix: uuidv4() }
        : {}),
      hasRunningTerminal: terminalMenuSessions.some(
        (session) => session.status === "running" || session.status === "starting",
      ),
    });
    const preferredWorktreePath = resolvePreferredThreadWorktreePath({
      threadShellWorktreePath: selectedThread.worktreePath ?? null,
      threadDetailWorktreePath: selectedThreadDetailWorktreePath,
    });
    const cwd = projectScriptCwd({
      project: { cwd: selectedThreadProject.workspaceRoot },
      worktreePath: preferredWorktreePath,
    });
    const env = projectScriptRuntimeEnv({
      project: { cwd: selectedThreadProject.workspaceRoot },
      worktreePath: preferredWorktreePath,
    });
    stagePendingTerminalLaunch({
      target: {
        environmentId: selectedThread.environmentId,
        threadId: selectedThread.id,
        terminalId: targetTerminalId,
      },
      launch: {
        cwd,
        worktreePath: preferredWorktreePath,
        env,
        initialInput: projectScriptTerminalInput(script.command),
        stopOnSettle: script.stopOnSettle ?? false,
      },
    });

    void navigation.navigate("ThreadTerminal", {
      environmentId: String(selectedThread.environmentId),
      threadId: String(selectedThread.id),
      terminalId: targetTerminalId,
    });
  };
  const threadGitControlProps = {
    environmentId: environmentIdRaw ?? "",
    threadId: threadId ?? "",
    onOpenFilesInspector: readableCwd !== null ? handleOpenFilesInspector : undefined,
    onOpenGitInspector: handleOpenGitInspector,
    onMergeBack:
      !isTeamShare && mergeBackTargetThreadId !== null && mergeBackRun !== null
        ? () => void handleMergeBack()
        : undefined,
    currentBranch: selectedThread?.branch ?? null,
    tracksRepositories: (selectedThreadProject?.trackedFolders?.length ?? 0) > 0,
    gitStatus: gitStatus.data,
    gitOperationLabel: gitState.gitOperationLabel,
    canOpenTerminal:
      Boolean(selectedThreadProject?.workspaceRoot) && (canReadTerminal || canOperateTerminal),
    canOperateTerminal,
    canOpenFiles: Boolean(selectedThreadProject?.workspaceRoot),
    projectScripts: selectedThreadProject
      ? resolveProjectScripts(
          routeEnvironmentRuntime?.serverConfig?.settings ?? DEFAULT_SERVER_SETTINGS,
          selectedThreadProject,
        )
      : [],
    terminalSessions: terminalMenuSessions,
    onOpenTerminal: handleOpenTerminal,
    onOpenNewTerminal: handleOpenNewTerminal,
    onRunProjectScript: handleRunProjectScript,
    onPull: gitActions.onPullSelectedThreadBranch,
    onRunAction: gitActions.onRunSelectedThreadGitAction,
  };
  const handleEditFailedCreation = async () => {
    const creation = selectedThreadCreation?.message;
    if (!creation?.creation || routeThreadIdentity === null) {
      return;
    }
    // Open recovery by draft id or the sheet creates an empty draft and strands restored content.
    try {
      await recoverFailedThreadDraft(creation);
    } catch (error) {
      Dialog.alert(gt("Could not restore draft"), errorDisplayMessage(error, m) ?? String(error));
      return;
    }
    clearPendingThreadCreationOutcome(routeThreadIdentity);
    selectDetail({
      name: "Thread",
      params: {
        draft: {
          // Existing draft: reopen the composer recovered from the failed send.
          draftId: restoredNewTaskDraftKey(creation.messageId),
          environmentId: String(creation.environmentId),
          projectId: String(creation.creation.projectId),
          ...(selectedThreadProject ? { title: selectedThreadProject.title } : {}),
        },
      },
    });
  };
  const setupTurnStartedAt = composer.selectedThreadActivityRun?.startedAt ?? null;
  const { visible: worktreeSetup } = useWorktreeSetup({
    environmentId: selectedThread?.environmentId ?? null,
    threadId: selectedThread?.id ?? null,
    preparing:
      composer.selectedThreadActivityRun?.status === "preparing" ||
      selectedThread?.runtime?.status === "preparing" ||
      selectedThread?.worktreePath != null ||
      (selectedThreadCreation?.message.creation?.workspaceMode === "worktree" &&
        selectedThreadCreation.outcome == null),
    runs: selectedThreadDetail?.runs ?? [],
    followUpSent:
      composer.selectedThreadFeed.filter(
        (entry) => entry.type === "message" && entry.message.role === "user",
      ).length +
        composer.selectedThreadQueueCount >
      1,
  });
  const awaitingBootstrapTurn =
    worktreeSetup !== null
      ? worktreeSetup.phase === "running" && !worktreeSetupAgentStarted(worktreeSetup)
      : (selectedThreadDetail?.runs.some((run) => run.status === "preparing") ?? false);
  const cancelWorktreeSetup = useAtomCommand(vcsEnvironment.cancelWorktreeSetup);
  const handleCancelWorktreeSetup = () => {
    if (!selectedThread) return;
    void cancelWorktreeSetup({
      environmentId: selectedThread.environmentId,
      input: { threadId: selectedThread.id },
    });
  };
  const startLocalThread = useAtomCommand(threadEnvironment.startTurn, "work locally");
  const localResendBusy = useRef(false);
  const setupMessage = selectedThreadDetail?.messages.find((message) => message.role === "user");
  const handleWorkLocally = async () => {
    if (!selectedThread || !selectedThreadProject || !setupMessage || localResendBusy.current)
      return;
    localResendBusy.current = true;
    const recordNewThreadGroup = captureNewThreadGroupFocus();
    const result = await cancelWorktreeSetup({
      environmentId: selectedThread.environmentId,
      input: { threadId: selectedThread.id },
    });
    if (result._tag !== "Success" || !result.value.cancelled) {
      localResendBusy.current = false;
      return;
    }
    // V2 accepts launch before setup; cancellation cannot reject that delivery, so reuse server-owned prompt and uploads.
    // Local recovery resends the same failed worktree launch in its original project.
    const metadata = makeTurnCommandMetadata();
    const launched = await startLocalThread({
      environmentId: selectedThread.environmentId,
      input: buildProjectThreadStartTurnInput({
        ...metadata,
        projectId: selectedThread.projectId,
        projectCwd: selectedThreadProject.workspaceRoot,
        text: setupMessage.text,
        titleText: selectedThread.title,
        ...(setupMessage.context ? { context: setupMessage.context } : {}),
        uploadedAttachments: setupMessage.attachments,
        modelSelection: selectedThread.modelSelection,
        runtimeMode: selectedThread.runtimeMode,
        interactionMode: selectedThread.interactionMode,
        workspaceMode: "local",
        branch: null,
        worktreePath: null,
        startFromOrigin: false,
        worktreeBranchName: "",
        ...(selectedThread.issues ? { initialIssues: selectedThread.issues } : {}),
      }),
    });
    localResendBusy.current = false;
    if (launched._tag !== "Success") return;
    void recordNewThreadGroup({
      environmentId: selectedThread.environmentId,
      id: metadata.threadId,
      projectId: selectedThread.projectId,
    });
    navigation.dispatch(
      StackActions.replace("Thread", {
        environmentId: String(selectedThread.environmentId),
        threadId: metadata.threadId,
      }),
    );
  };
  const creationState = ((): ThreadDetailScreenProps["creationState"] => {
    if (selectedThreadCreation === null) {
      return awaitingBootstrapTurn
        ? { kind: "preparing", preparingWorktree: true, serverOwned: true }
        : null;
    }
    if (selectedThreadCreation.outcome?.kind === "failed") {
      return {
        kind: "failed",
        reason: selectedThreadCreation.outcome.reason,
        onEditTask: handleEditFailedCreation,
      };
    }
    return {
      kind: "preparing",
      preparingWorktree: selectedThreadCreation.message.creation?.workspaceMode === "worktree",
      serverOwned: false,
    };
  })();
  // Queued creation displays its prompt before server creation; temporary not-found is expected.
  const contentPresentation =
    creationState !== null
      ? { kind: "ready" as const }
      : projectThreadContentPresentation({
          hasDetail: selectedThreadDetail !== null,
          detailError: Option.getOrNull(selectedThreadDetailState.error),
          detailDeleted: selectedThreadDetailState.status === "deleted",
          connectionState: routeConnectionState,
          resolve: m,
        });
  const connectionRetrying =
    routeConnectionState === "connecting" || routeConnectionState === "reconnecting";
  // Connection failures survive retries and app suspension.
  const retryConnectionError = useDelayedStatus(
    `${environmentId}:${connectionRetrying && routeConnectionError !== null}`,
    connectionRetrying ? routeConnectionError : null,
    RECONNECT_ERROR_DELAY_MS,
  );
  const connectionStatusLabel = connectionRetryLabel(
    {
      connectionError: retryConnectionError,
      connectionState: routeConnectionState,
      connectionAwaitingApproval: routeEnvironmentRuntime?.connectionAwaitingApproval === true,
      connectionWaitingForConnect: routeEnvironmentRuntime?.connectionWaitingForConnect === true,
    },
    m,
  );
  // A thread this client is creating has nothing older to sync.
  const threadSyncLabel =
    creationState === null
      ? threadSyncStatusLabel(
          selectedThreadDetailState.status,
          contentPresentation.kind,
          Option.isSome(selectedThreadDetailState.error),
          m,
        )
      : null;
  // Transient states go in the header subtitle so the composer's status slot doesn't jump.
  const threadStatusLabel = useDelayedStatus(
    selectedThread === null ? "" : scopedThreadKey(selectedThread.environmentId, selectedThread.id),
    connectionStatusLabel !== null ? connectionStatusLabel : threadSyncLabel,
  );
  const inspectorHeader = inspectorPresentation ? (
    <ThreadInspectorHeader
      title={selectedThread?.title ?? gt("Thread")}
      subtitle={threadStatusLabel ?? undefined}
      {...inspectorPresentation}
    />
  ) : null;
  if (!environmentId || !threadId || !selectedThread) {
    return (
      <>
        {inspectorHeader}
        <OpeningThreadLoadingScreen />
      </>
    );
  }

  const canOpenAgentInspector = selectedThreadCreation === null;
  const inspectorMode = (() => {
    if (previewTarget) return "preview";
    const chosenMode =
      chosenInspectorMode === "agent" && !canOpenAgentInspector ? null : chosenInspectorMode;
    const mode =
      chosenMode === "route" || chosenMode === null
        ? renderInspector === undefined
          ? null
          : "route"
        : chosenMode;
    return mode === "files" && readableCwd === null ? null : mode;
  })();
  const serverConfig = routeEnvironmentRuntime?.serverConfig ?? null;
  const agentCompactDisabled = agentPanelCompactionBlocked({
    sendUnavailable:
      !canOperateThread ||
      routeConnectionState !== "connected" ||
      !canOpenAgentInspector ||
      selectedThread.latestUserMessageAt == null ||
      selectedThread.archivedAt !== null ||
      isProviderNativeSubagentThread(selectedThread.source) ||
      composer.pendingHandoff !== null ||
      !agentPanelMatchesSelection(selectedThread.modelSelection, composer.modelSelection) ||
      isModelSelectionUnavailable(serverConfig, composer.modelSelection, selectedThread.projectId),
    runActive: composer.activeThreadBusy || composer.runlessWorkActive || composer.isCompacting,
    awaitingInput:
      selectedThread.hasPendingApprovals ||
      selectedThread.hasPendingUserInput ||
      requests.activePendingApproval !== null ||
      requests.activePendingUserInput !== null,
    freshSessionPending: composer.freshSessionPending,
    queueHeld: composer.queueHeld,
    hasQueuedRuns: composer.hasQueuedRuns,
    recoveryBlocked: composer.managedHostRecovery !== null,
  });
  const renderThreadRouteBody = () => (
    <>
      <GitActionProgressOverlay
        progress={gitActionProgress}
        onDismiss={dismissGitActionResult}
        onOpenPullRequest={openPullRequest}
      />

      <>
        <ThreadScreenBinding
          header={
            inspectorPresentation ? null : (
              <ThreadHeader
                thread={selectedThread}
                skillsLaunch={{
                  environmentId: selectedThread.environmentId,
                  savedThreadId: selectedThread.id,
                  draftProjectId: null,
                  isScratch:
                    selectedThreadProject !== null &&
                    isScratchProject(selectedThreadProject, serverConfig?.scratchWorkspaceRoot),
                  requestedTab: "thread",
                  fileViewer: "thread",
                }}
                projectRef={{
                  environmentId: selectedThread.environmentId,
                  projectId: selectedThread.projectId,
                }}
                title={selectedThread.title}
                subtitle={threadStatusLabel ?? headerSubtitle}
                gitControls={threadGitControlProps}
                hasThreadCwd={readableCwd !== null}
                inspectorMode={inspectorMode}
                onOpenFilesInspector={handleOpenFilesInspector}
                onOpenAgentInspector={canOpenAgentInspector ? handleOpenAgentInspector : undefined}
                onReturnToThread={onReturnToThread}
              />
            )
          }
          canOperateThread={canOperateThread}
          selectedThread={selectedThreadWithDraftSettings ?? selectedThread}
          selectedThreadDetailRef={selectedThreadDetailRef}
          contentPresentation={contentPresentation}
          screenTone={connectionTone(routeConnectionState, routeEnvironmentRuntime, m)}
          connectionError={routeConnectionError}
          environmentLabel={selectedEnvironmentConnection?.environmentLabel ?? null}
          feedbackSubmissions={composer.feedbackSubmissions}
          onDismissFeedback={composer.dismissFeedback}
          selectedThreadFeed={composer.selectedThreadFeed}
          pendingHandoff={composer.pendingHandoff}
          activityRun={composer.selectedThreadActivityRun}
          activeWorkStartedAt={
            creationState?.kind === "preparing" ||
            (worktreeSetup !== null && setupTurnStartedAt === null)
              ? null
              : composer.activeWorkStartedAt
          }
          isCompacting={composer.isCompacting}
          compactBeforeSend={composer.compactBeforeSend}
          runlessWorkActive={composer.runlessWorkActive}
          extensionStatuses={composer.extensionStatuses}
          providerSubagentStatus={composer.providerSubagentStatus}
          creationState={creationState}
          worktreeSetup={
            worktreeSetup
              ? {
                  snapshot: worktreeSetup,
                  turnStarted: setupTurnStartedAt !== null,
                  onCancel: handleCancelWorktreeSetup,
                  onWorkLocally: setupMessage && selectedThreadProject ? handleWorkLocally : null,
                }
              : null
          }
          activePendingApproval={requests.activePendingApproval}
          activePendingApprovals={requests.activePendingApprovals}
          respondingApprovalId={requests.respondingApprovalId}
          activePendingUserInput={requests.activePendingUserInput}
          activePendingUserInputDrafts={requests.activePendingUserInputDrafts}
          activePendingUserInputAnswers={requests.activePendingUserInputAnswers}
          respondingUserInputId={requests.respondingUserInputId}
          connectionStateLabel={routeConnectionState}
          managedHostRecovery={composer.managedHostRecovery}
          historyControls={historyControls}
          activeThreadBusy={composer.activeThreadBusy}
          canStopThread={
            awaitingBootstrapTurn ||
            composer.interruptibleRunId !== null ||
            composer.composerStop.snapshot.handlesPress
          }
          composerStop={composer.composerStop}
          hasInterruptibleRecovery={
            !awaitingBootstrapTurn && composer.hasInterruptibleManagedHostRecovery
          }
          cancellingWorktreeSetup={awaitingBootstrapTurn}
          queuedRunEdit={composer.queuedRunEdit}
          composerDraftKey={composer.composerDraftKey}
          resolveDelivery={composer.resolveDelivery}
          activeRunTarget={composer.activeRunTarget}
          stopPending={composer.stopPending}
          isSavingQueuedEdit={composer.isSavingQueuedEdit}
          onCancelQueuedRunEdit={composer.cancelQueuedRunEdit}
          onRemoveQueuedEditAttachment={composer.onRemoveQueuedEditAttachment}
          environmentId={selectedThread.environmentId}
          projectWorkspaceRoot={selectedThreadProject?.workspaceRoot ?? null}
          threadCwd={selectedThreadCwd}
          selectedThreadQueueCount={composer.selectedThreadQueueCount}
          queuedMessages={
            selectedThreadCreation && selectedThreadCreation.outcome?.kind !== "delivered"
              ? [selectedThreadCreation.message, ...composer.selectedThreadQueuedMessages]
              : composer.selectedThreadQueuedMessages
          }
          dispatchingMessageId={composer.dispatchingQueuedMessageId}
          layoutVariant={layout.variant}
          usesAutomaticContentInsets={usesNativeHeaderGlass}
          onOpenConnectionEditor={handleOpenConnectionEditor}
          onChangeDraftMessage={composer.onChangeDraftMessage}
          onPickDraftMedia={composer.onPickDraftMedia}
          onPickDraftFiles={composer.onPickDraftFiles}
          onNativePasteImages={composer.onNativePasteImages}
          onNativePasteText={composer.onNativePasteText}
          onRemoveDraftImage={composer.onRemoveDraftImage}
          serverConfig={serverConfig}
          onOpenTasksInspector={
            !inspectorPresentation && canOpenAgentInspector ? handleOpenAgentInspector : undefined
          }
          onStopThread={awaitingBootstrapTurn ? handleCancelWorktreeSetup : handleStopThread}
          onResumeQueue={composer.canResume ? handleResumeQueue : null}
          resumeBlockedReason={composer.resumeBlockedReason}
          onSendMessage={composer.onSendMessage}
          offersSideChat={composer.sideChatUnavailableReason === null}
          onSendCommand={composer.onSendCommand}
          onReconnectEnvironment={handleReconnectEnvironment}
          canSwitchThreadProvider={composer.canSwitchThreadProvider}
          onUpdateThreadInteractionMode={composer.onUpdateInteractionMode}
          onRespondToApproval={requests.onRespondToApproval}
          onSelectUserInputOption={requests.onSelectUserInputOption}
          onChangeUserInputCustomAnswer={requests.onChangeUserInputCustomAnswer}
          onSubmitUserInput={requests.onSubmitUserInput}
          onDismissUserInput={requests.onDismissUserInput}
        />
      </>
    </>
  );

  return (
    <>
      {inspectorHeader}
      {!inspectorPresentation && inspectorMode !== null ? (
        <ThreadWorkspaceInspector
          mode={inspectorMode}
          environmentId={selectedThread.environmentId}
          threadId={selectedThread.id}
          routeThreadIdentity={routeThreadIdentity}
          routeFocused={routeFocused}
          cwd={selectedThreadCwd}
          projectName={selectedThreadProject?.title ?? null}
          projectPath={selectedThreadProject?.workspaceRoot ?? null}
          previewTarget={previewTarget}
          renderInspector={renderInspector}
          compactDisabled={agentCompactDisabled}
          onSendCommand={composer.onSendCommand}
        />
      ) : null}

      {renderThreadRouteBody()}
    </>
  );
}

const ThreadWorkspaceInspector = memo(function ThreadWorkspaceInspector({
  mode,
  environmentId,
  threadId,
  routeThreadIdentity,
  routeFocused,
  cwd,
  projectName,
  projectPath,
  previewTarget,
  renderInspector,
  compactDisabled,
  onSendCommand,
}: {
  readonly mode: ThreadInspectorMode;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly routeThreadIdentity: string | null;
  readonly routeFocused: boolean;
  readonly cwd: string | null;
  readonly projectName: string | null;
  readonly projectPath: string | null;
  readonly previewTarget: ThreadInspectorTarget | undefined;
  readonly renderInspector: ThreadRouteScreenProps["renderInspector"];
  readonly compactDisabled: boolean;
  readonly onSendCommand: ReturnType<typeof useThreadComposerState>["onSendCommand"];
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const { closeInspector } = useAdaptiveWorkspaceLayout();
  const selectFile = (path: string) => {
    navigation.navigate("ThreadFile", {
      environmentId,
      threadId,
      path: path.split("/").filter((segment) => segment.length > 0),
    });
  };
  const renderFiles = () =>
    cwd === null ? null : (
      <InspectorSheetContext.Consumer>
        {(closeInspectorSheet) => (
          <ThreadFileNavigatorPane
            cwd={cwd}
            environmentId={environmentId}
            projectName={projectName ?? gt("Files")}
            selectedPath={null}
            onSelectFile={(path) =>
              closeInspectorSheet ? closeInspectorSheet(() => selectFile(path)) : selectFile(path)
            }
          />
        )}
      </InspectorSheetContext.Consumer>
    );
  const renderGit = () => (
    <GitOverviewSheet presentation="inspector" route={{ params: { environmentId, threadId } }} />
  );
  const renderPreview = () =>
    previewTarget ? (
      <ThreadInspectorPreviewWhileVisible
        target={previewTarget}
        renderThread={(screen) => <ThreadRouteScreen {...screen} />}
        onClose={closeInspector}
        onOpen={(inspector) => {
          if (
            inspector.type === "thread" &&
            inspector.environmentId === environmentId &&
            inspector.threadId === threadId
          ) {
            closeInspector();
            return;
          }
          navigation.setParams({ inspector });
        }}
      />
    ) : null;
  const renderAgent = () => (
    <AgentInspectorWhileVisible
      key={scopedThreadKey(environmentId, threadId)}
      routeFocused={routeFocused}
      threadRef={scopeThreadRef(environmentId, threadId)}
      projectPath={projectPath}
      compactDisabled={compactDisabled}
      onSendCommand={onSendCommand}
    />
  );
  const content: InspectorContent = {
    active: mode,
    resetKeys: [routeThreadIdentity, cwd],
    panes: [
      ...(mode === "preview" ? [{ key: "preview", render: renderPreview, columnOnly: true }] : []),
      ...(mode === "agent" ? [{ key: "agent", render: renderAgent }] : []),
      { key: "files", render: renderFiles, prewarm: true },
      { key: "git", render: renderGit, prewarm: true },
      ...(renderInspector ? [{ key: "route", render: renderInspector }] : []),
    ],
  };
  return (
    <Inspector
      // A route's own inspector (files) opens once per thread; going back keeps the user's choice.
      revealKey={
        renderInspector !== undefined && cwd !== null
          ? (routeThreadIdentity ?? undefined)
          : undefined
      }
      content={content}
    />
  );
});

export function FullscreenThreadRouteScreen(
  props: StaticScreenProps<{
    readonly environmentId: string;
    readonly threadId: string;
  }>,
) {
  const navigation = useNavigation();
  return (
    <InspectorContentScope>
      <ThreadRouteScreen
        route={props.route}
        inspectorPresentation={{ onClose: () => navigation.goBack() }}
      />
    </InspectorContentScope>
  );
}

/**
 * Reads the pane state itself, so a sidebar toggle doesn't re-render the whole thread screen.
 * A hidden tab's host keeps this pane mounted, so the live preview also needs its column on screen.
 */
function ThreadInspectorPreviewWhileVisible(props: Parameters<typeof ThreadInspectorPreview>[0]) {
  const { panes } = useWorkspacePaneState();
  const columnVisible = use(InspectorColumnVisibleContext);
  return panes.auxiliaryPaneVisible && columnVisible ? <ThreadInspectorPreview {...props} /> : null;
}
