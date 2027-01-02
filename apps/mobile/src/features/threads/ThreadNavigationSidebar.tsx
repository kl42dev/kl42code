import { SidebarProjectSnooze } from "../threads/SidebarProjectSnooze";
import { useGT, useMessages } from "gt-react-native";
import { shouldHideScratchProjectInCodeView } from "@t3tools/client-runtime/state/chat-mode";
import { useActiveNewTask } from "../../state/active-new-task";
import { ThreadUndoNotice } from "../home/ThreadUndoNotice";
import { useContentTopInset } from "../../components/ui/useBarInset";
import { useAndroidControlSizing } from "../../components/ui/useAndroidControlSizing";
import { pickableProjectGroups } from "@t3tools/client-runtime/state/project-grouping";
import {
  useAppearancePreferences,
  useAndroidFloatingTabs,
} from "../settings/appearance/AppearancePreferencesProvider";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { threadSearchMatchKey } from "@t3tools/client-runtime/state/thread-search";
import { AnimatedLegendList } from "@legendapp/list/reanimated";
import type { LegendListRef } from "@legendapp/list/react-native";
import { THREAD_LIST_ROW_LAYOUT } from "./threadListAnimations";
import { useAtomValue } from "@effect/atom-react";
import { useMemo, useRef, useState } from "react";
import { Platform, StyleSheet, View } from "react-native";
import { GestureDetector, useNativeGesture } from "react-native-gesture-handler";
import type { SwipeableMethods } from "react-native-gesture-handler/ReanimatedSwipeable";
import { FLOATING_TABS } from "../layout/workspace/floating-workspace-tabs";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { scopedProjectKey, scopedThreadKey } from "../../lib/scopedEntities";
import { useProjects } from "../../state/entities";
import { steadyNavigationThreadShellsAtom } from "../../state/threads";
import { useThreadListV2ShelfPreferences } from "./use-thread-list-v2-shelf-preferences";
import { useThreadListNow } from "./use-thread-list-now";
import { usePendingThreadOrder } from "../../state/thread-order";
import { mobileSidebarProjectScopesAtom } from "../../state/sidebar-group-preferences";
import { clearFiltersHiding, useThreadListRevealTarget } from "../../state/thread-list-reveal";
import { threadListEnvironmentsAtom } from "../../state/presentation";
import {
  useLaunchingThreads,
  usePendingNewTasks,
  type PendingNewTask,
} from "../../state/use-pending-new-tasks";
import { useQueuedThreadKeys } from "../../state/use-thread-outbox";
import { useWorkspaceState } from "../../state/workspace";
import { useSavedRemoteConnections } from "../../state/use-remote-environment-registry";
import { useMobileSidebarGroups } from "../../state/sidebar-groups";
import { useMobileModeThreadList } from "./useChatThreadList";
import { inTeamScope } from "@t3tools/client-runtime/state/team-scope";
import { useTeamScope } from "../../state/team-scope";
import { TeamScopeEmptyState } from "../home/TeamScopeSwitcher";
import { useSidebarRowThreadKey } from "./useSidebarRowThreadKey";
import { useThreadJumpShortcuts } from "../keyboard/threadKeyboardShortcuts";
import { requestThreadMessageJump } from "./threadMessageJump";
import { formatMobileChatEmptyDetail, HomeChatHeader } from "../home/HomeChatHeader";
import { useMobileChatEnvironments, useMobileSidebarMode } from "../home/useChatMode";
import { useHomeListOptions } from "../home/home-list-options";
import {
  buildHomeListFilterMenuItems,
  homeListFilterEnvironments,
} from "../home/home-list-filter-menu";
import {
  buildHomeProjectScopes,
  resolveHomeProjectFilterScope,
  sortHomeProjectScopes,
} from "../home/homeThreadList";
import { SwipeableScrollGateProvider, useSwipeableScrollGate } from "../home/thread-swipe-actions";
import { usePendingTaskListActions } from "../home/usePendingTaskListActions";
import { useThreadListActions } from "../home/useThreadListActions";
import { useFabScroll } from "../home/FabScrollContext";
import { WorkspaceListHeader } from "../layout/workspace/WorkspaceListHeader";
import { WorkspaceSidebarColumn } from "../layout/workspace/WorkspaceSidebarColumn";
import {
  ThreadListV2PendingRow,
  ThreadListV2Row,
  ThreadListV2SectionDivider,
  ThreadListV2SettledShelfHeader,
  ThreadListV2ShowMoreRow,
  ThreadListV2SnoozedShelfHeader,
  ThreadListV2GroupHeader,
  ThreadListV2FocusNotice,
  ThreadListV2WorkingShelfHeader,
} from "./thread-list-v2-items";
import { useThreadRowProviderInstanceResolver } from "./thread-provider-instance";
import type { ThreadPrPresentation } from "../../state/thread-pr-presentation";
import { ThreadPrDemandProvider } from "../../state/thread-pr-demand";
import {
  isThreadListV2ListItem,
  threadListV2ListItemsAreEqual,
  THREAD_LIST_V2_SETTLED_INITIAL_COUNT,
  THREAD_LIST_V2_SETTLED_PAGE_COUNT,
  type ThreadListV2ListItem,
} from "./threadListV2";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { I18nProvider } from "../../i18n/I18nProvider";

type SidebarListItem =
  | ThreadListV2ListItem
  | {
      readonly type: "v2-show-more";
      readonly key: string;
      readonly hiddenCount: number;
      readonly loadOlder: boolean;
      readonly state?: "loading" | "failed";
    };

interface ThreadNavigationSidebarProps {
  readonly width: number;
  readonly visible: boolean;
  readonly selectedThreadKey: string | null;
  readonly onOpenSettings: () => void;
  readonly onOpenChatSettings: () => void;
  readonly onStartNewChat: () => void;
  readonly onOpenEnvironmentSettings: () => void;
  readonly onNewThreadOnBranch: (thread: EnvironmentThreadShell) => void;
  readonly onNewThreadInProject: (project: EnvironmentProject) => void;
  readonly onOpenPendingTask: (pendingTask: PendingNewTask) => void;
  readonly onSearchQueryChange: (query: string) => void;
  readonly onSelectThread: (thread: EnvironmentThreadShell) => void;
  readonly onOpenThreadPullRequests: (
    thread: EnvironmentThreadShell,
    pr: ThreadPrPresentation,
  ) => void;
  readonly onRequestVisibility: () => void;
  readonly searchQuery: string;
}

export function ThreadNavigationSidebar(props: ThreadNavigationSidebarProps) {
  return (
    <ThreadPrDemandProvider visible={props.visible}>
      <WorkspaceSidebarColumn width={props.width}>
        <I18nProvider>
          <ThreadNavigationSidebarPane {...props} />
        </I18nProvider>
      </WorkspaceSidebarColumn>
    </ThreadPrDemandProvider>
  );
}

function ThreadNavigationSidebarPane(props: ThreadNavigationSidebarProps) {
  const gt = useGT();
  const messages = useMessages();
  const floatingTabsEnabled = useAndroidFloatingTabs();
  const { themeVariables: materialTheme } = useAppearancePreferences();
  const drawerColor = materialTheme["--color-drawer"];
  const [sidebarMode, setSidebarMode] = useMobileSidebarMode();
  const isChatMode = sidebarMode === "chat";

  const insets = useSafeAreaInsets();
  const contentTopInset = useContentTopInset();
  const { fabClearance, fabSize } = useAndroidControlSizing();
  const teamScope = useTeamScope();
  const projects = inTeamScope(teamScope, useProjects());
  const threads = useAtomValue(steadyNavigationThreadShellsAtom);
  const selectedThreadKey = useSidebarRowThreadKey(props.selectedThreadKey);
  const { environments: workspaceEnvironments, state: catalogState } = useWorkspaceState();
  const { savedConnectionsById } = useSavedRemoteConnections();
  const openSwipeableRef = useRef<SwipeableMethods | null>(null);
  const listRef = useRef<LegendListRef>(null);
  const sidebarScrollGesture = useNativeGesture();
  const {
    archiveThread,
    confirmDeleteThread,
    settleThread,
    snoozeThread,
    unsnoozeThread,
    unsettleThread,
    pinThread,
    unpinThread,
    setThreadAutoSettle,
    moveThread,
    renameThread,
    regenerateThreadTitle,
  } = useThreadListActions();
  const pendingTasks = usePendingNewTasks();
  const launchingThreads = useLaunchingThreads(threads);
  const activeNewTask = useActiveNewTask();
  const queuedThreadKeys = useQueuedThreadKeys();
  const selectDetail = useSelectWorkspaceDetail();
  const { confirmDeletePendingTask } = usePendingTaskListActions((params) =>
    selectDetail({ name: "Thread", params }),
  );
  const environments = homeListFilterEnvironments(inTeamScope(teamScope, workspaceEnvironments));
  const chatEnvironments = useMobileChatEnvironments(teamScope);
  const availableEnvironmentIds = new Set(
    environments.map((environment) => environment.environmentId),
  );
  const { options, setSelectedEnvironmentId, setSelectedProjectKey } =
    useHomeListOptions(availableEnvironmentIds);
  const codeProjects = useMemo(
    () =>
      projects.filter(
        (project) =>
          !shouldHideScratchProjectInCodeView(project, chatEnvironments.classificationContext),
      ),
    [chatEnvironments.classificationContext, projects],
  );
  const projectScopes = useMemo(
    () =>
      buildHomeProjectScopes(
        {
          projects: codeProjects,
          environmentId: options.selectedEnvironmentId,
          projectGroupingMode: options.projectGroupingMode,
        },
        messages,
      ),
    [codeProjects, options.selectedEnvironmentId, options.projectGroupingMode, messages],
  );
  const projectFilterOptions = isChatMode
    ? []
    : pickableProjectGroups(
        sortHomeProjectScopes({
          scopes: projectScopes,
          threads,
          pendingTasks: [],
          projectSortOrder: "updated_at",
        }),
      ).map((scope) => ({
        key: scope.key,
        label: scope.title,
      }));
  const projectTitleByProjectKey = useMemo(
    () =>
      new Map(
        projectScopes.flatMap((scope) =>
          scope.projectRefs.map(
            (projectRef) =>
              [
                scopedProjectKey(projectRef.environmentId, projectRef.projectId),
                scope.title,
              ] as const,
          ),
        ),
      ),
    [projectScopes],
  );
  const selectedProjectScope = resolveHomeProjectFilterScope(projectScopes, codeProjects, options);
  const selectedProjectKey = selectedProjectScope?.key ?? null;
  const projectByKey = useMemo(() => {
    const map = new Map<string, EnvironmentProject>();
    for (const project of projects) {
      map.set(scopedProjectKey(project.environmentId, project.id), project);
    }
    return map;
  }, [projects]);

  const [settledVisibleCount, setSettledVisibleCount] = useState(
    THREAD_LIST_V2_SETTLED_INITIAL_COUNT,
  );
  const settledResetKey = `${teamScope.team?.id ?? "personal"}:${options.selectedEnvironmentId ?? "all"}:${selectedProjectKey ?? "all"}:${props.searchQuery.trim()}`;
  const [lastSettledResetKey, setLastSettledResetKey] = useState(settledResetKey);
  if (lastSettledResetKey !== settledResetKey) {
    setLastSettledResetKey(settledResetKey);
    setSettledVisibleCount(THREAD_LIST_V2_SETTLED_INITIAL_COUNT);
  }
  const showMoreSettled = () =>
    setSettledVisibleCount((count) => count + THREAD_LIST_V2_SETTLED_PAGE_COUNT);
  const {
    loaded: shelfPreferencesLoaded,
    settledShelfExpanded,
    snoozedShelfExpanded,
    workingShelfEnabled,
    workingShelfExpanded,
    toggleSettledShelf,
    toggleSnoozedShelf,
    toggleWorkingShelf,
  } = useThreadListV2ShelfPreferences();
  const now = useThreadListNow([...threads, ...projects]);
  const listEnvironments = useAtomValue(threadListEnvironmentsAtom);
  const {
    providersByEnvironmentId,
    machineByEnvironmentId,
    settlementEnvironmentIds,
    snoozeEnvironmentIds,
    snoozePresetsByEnvironmentId,
    pinningEnvironmentIds,
    autoSettleOptOutEnvironmentIds,
    pinReorderEnvironmentIds,
    activeReorderEnvironmentIds,
    titleRegenerationEnvironmentIds,
  } = listEnvironments;
  const resolveProviderInstance = useThreadRowProviderInstanceResolver(providersByEnvironmentId);
  const pendingOrder = usePendingThreadOrder();
  const sidebarGroups = useMobileSidebarGroups();
  const sidebarProjectScopes = useAtomValue(mobileSidebarProjectScopesAtom);
  const {
    items: threadListV2Items,
    focusedGroup,
    focusEmpty,
    contentOnlyThreadKeys,
    footer: listFooter,
    threadSearch,
    searchMatches: threadSearchMatchByKey,
    environmentLabelFor,
  } = useMobileModeThreadList({
    projectScopes,
    teamScope,
    sidebarMode,
    savedConnections: savedConnectionsById,
    showChatEnvironmentBadge: chatEnvironments.showEnvironmentBadge,
    threads: launchingThreads,
    projects,
    pendingTasks,
    classificationContext: chatEnvironments.classificationContext,
    selectedEnvironmentId: options.selectedEnvironmentId,
    selectedProjectRefs: selectedProjectScope === null ? null : selectedProjectScope.projectRefs,
    searchQuery: props.searchQuery,
    settlementEnvironmentIds,
    snoozeEnvironmentIds,
    pinReorderEnvironmentIds,
    activeReorderEnvironmentIds,
    queuedThreadKeys,
    settledVisibleCount,
    onShowMoreCodeSettled: showMoreSettled,
    now,
    pendingOrder,
    shelfPreferencesLoaded,
    workingShelfEnabled,
    workingShelfExpanded,
    snoozedShelfExpanded,
    settledShelfExpanded,
    selectedThreadKey,
    sidebarGroups: sidebarGroups.listGroups,
    collapsedSidebarGroupIds: sidebarGroups.collapsedIds,
    focusedSidebarGroupId: sidebarGroups.focusedId,
  });
  const listItems: readonly SidebarListItem[] = listFooter
    ? [
        ...threadListV2Items,
        {
          type: "v2-show-more",
          key: "v2-show-more",
          hiddenCount: listFooter.hiddenCount,
          loadOlder: listFooter.loadOlder === true,
          ...(listFooter.state === undefined ? {} : { state: listFooter.state }),
        },
      ]
    : threadListV2Items;
  useThreadListRevealTarget(
    listItems,
    (index) => void listRef.current?.scrollToIndex({ index, viewPosition: 0.5, animated: true }),
    props.visible,
    props.selectedThreadKey !== null && activeNewTask === null && selectedThreadKey !== null
      ? {
          routeKey: JSON.stringify([props.selectedThreadKey, selectedThreadKey, sidebarMode]),
          rowKey: selectedThreadKey,
        }
      : undefined,
    teamScope,
    (rowKey) => {
      const thread = threads.find(
        ({ environmentId, id }) => scopedThreadKey(environmentId, id) === rowKey,
      );
      if (!thread || isChatMode) return;
      clearFiltersHiding(thread, {
        selectedEnvironmentId: options.selectedEnvironmentId,
        selectedProjectRefs: selectedProjectScope?.projectRefs ?? null,
        sidebarGroups: sidebarGroups.listGroups,
        focusedSidebarGroupId: sidebarGroups.focusedId,
        clearEnvironment: () => setSelectedEnvironmentId(null),
        clearProject: () => setSelectedProjectKey(null),
        exitFocus: sidebarGroups.exitFocus,
      });
    },
  );

  const handleSwipeableWillOpen = (methods: SwipeableMethods) => {
    if (openSwipeableRef.current !== methods) {
      openSwipeableRef.current?.close();
      openSwipeableRef.current = methods;
    }
  };
  const handleSwipeableClose = (methods: SwipeableMethods) => {
    if (openSwipeableRef.current === methods) {
      openSwipeableRef.current = null;
    }
  };
  // Destructure callback props; capturing all props would invalidate these row-closing handlers on unrelated changes.
  const { onSelectThread, onOpenThreadPullRequests } = props;
  // A row listed for a message match opens the thread at that message, by
  // tap or by shortcut.
  const handleSelectThread = (thread: EnvironmentThreadShell) => {
    const key = threadSearchMatchKey({ environmentId: thread.environmentId, threadId: thread.id });
    const messageId = contentOnlyThreadKeys.has(key)
      ? threadSearchMatchByKey.get(key)?.messageId
      : undefined;
    if (messageId) {
      requestThreadMessageJump(scopedThreadKey(thread.environmentId, thread.id), messageId);
    }
    onSelectThread(thread);
    openSwipeableRef.current?.close();
  };
  const handleOpenThreadPullRequests = (
    thread: EnvironmentThreadShell,
    pr: ThreadPrPresentation,
  ) => {
    onOpenThreadPullRequests(thread, pr);
    openSwipeableRef.current?.close();
  };
  const handleScrollBeginDrag = () => {
    openSwipeableRef.current?.close();
  };
  const onFabScroll = useFabScroll();
  const { swipeEnabled, scrollGateHandlers } = useSwipeableScrollGate({
    onScroll: onFabScroll,
    onScrollBeginDrag: handleScrollBeginDrag,
  });
  // Recycle equality needs project/search data for titles and favicons; keep the minute clock on items to limit updates.
  const listExtraData = {
    activeNewTask,
    isChatMode,
    selectedThreadKey: selectedThreadKey ?? "",
    projectByKey,
    projectTitleByProjectKey,
    savedConnectionsById,
    listEnvironments,
    threadSearchMatchByKey,
    workingShelfEnabled,
    showChatEnvironmentBadge: chatEnvironments.showEnvironmentBadge,
  };
  useThreadJumpShortcuts(listItems, handleSelectThread, props.onOpenPendingTask);
  const sidebarItemsAreEqual = (previous: SidebarListItem, item: SidebarListItem): boolean => {
    if (isThreadListV2ListItem(previous) && isThreadListV2ListItem(item)) {
      return threadListV2ListItemsAreEqual(previous, item);
    }
    if (previous.type === "v2-show-more" && item.type === "v2-show-more") {
      return (
        previous.hiddenCount === item.hiddenCount &&
        previous.state === item.state &&
        previous.loadOlder === item.loadOlder
      );
    }
    return false;
  };
  const renderListItem = ({ item }: { readonly item: SidebarListItem }) => {
    switch (item.type) {
      case "v2-date-header":
        return <ThreadListV2SectionDivider label={item.label} pane="sidebar" />;
      case "v2-pending": {
        const pendingScopeKey = scopedProjectKey(
          item.pendingTask.environmentId,
          item.pendingTask.projectId,
        );
        return (
          <ThreadListV2PendingRow
            pendingTask={item.pendingTask}
            selected={
              activeNewTask?.pendingKey === item.pendingTask.key ||
              (item.pendingTask.kind === "pending" &&
                scopedThreadKey(
                  item.pendingTask.environmentId,
                  item.pendingTask.message.threadId,
                ) === selectedThreadKey)
            }
            project={projectByKey.get(pendingScopeKey) ?? null}
            environmentLabel={environmentLabelFor(item)}
            environmentMachine={machineByEnvironmentId.get(item.pendingTask.environmentId)}
            pane="sidebar"
            showPendingDivider={item.showPendingDivider}
            onSelectPendingTask={props.onOpenPendingTask}
            onDeletePendingTask={confirmDeletePendingTask}
            fullSwipeWidth={props.width - 20}
            onSwipeableClose={handleSwipeableClose}
            onSwipeableWillOpen={handleSwipeableWillOpen}
            simultaneousSwipeGesture={sidebarScrollGesture}
          />
        );
      }
      case "v2-thread": {
        const thread = item.item.thread;
        const scopeKey = scopedProjectKey(thread.environmentId, thread.projectId);
        return (
          <ThreadListV2Row
            onNewThreadOnBranch={isChatMode ? undefined : props.onNewThreadOnBranch}
            thread={thread}
            variant={item.item.variant}
            hasQueuedMessages={item.hasQueuedMessages}
            snoozed={item.item.snoozed}
            pinned={item.item.pinned}
            wokeAt={item.item.wokeAt}
            snoozePresetMinute={item.snoozePresetMinute ?? ""}
            snoozeWakeLabelText={item.snoozeWakeLabelText}
            timeLabel={item.timeLabel}
            project={projectByKey.get(scopeKey) ?? null}
            providerInstance={resolveProviderInstance(thread)}
            providers={providersByEnvironmentId.get(thread.environmentId)}
            environmentLabel={environmentLabelFor(item)}
            environmentMachine={machineByEnvironmentId.get(thread.environmentId)}
            searchMatch={
              // Only rows listed for their messages show one and open at it.
              contentOnlyThreadKeys.has(
                threadSearchMatchKey({ environmentId: thread.environmentId, threadId: thread.id }),
              )
                ? threadSearchMatchByKey.get(
                    threadSearchMatchKey({
                      environmentId: thread.environmentId,
                      threadId: thread.id,
                    }),
                  )
                : undefined
            }
            searchQuery={threadSearch.query}
            pane="sidebar"
            selected={
              !activeNewTask &&
              scopedThreadKey(thread.environmentId, thread.id) === selectedThreadKey
            }
            fullSwipeWidth={props.width - 20}
            onSelectThread={handleSelectThread}
            onOpenThreadPullRequests={handleOpenThreadPullRequests}
            onDeleteThread={confirmDeleteThread}
            onArchiveThread={archiveThread}
            onRenameThread={renameThread}
            onRegenerateThreadTitle={regenerateThreadTitle}
            titleRegenerationSupported={titleRegenerationEnvironmentIds.has(thread.environmentId)}
            settlementSupported={settlementEnvironmentIds.has(thread.environmentId)}
            onSettleThread={settleThread}
            snoozeSupported={snoozeEnvironmentIds.has(thread.environmentId)}
            snoozePresets={snoozePresetsByEnvironmentId.get(thread.environmentId)}
            pinningSupported={pinningEnvironmentIds.has(thread.environmentId)}
            autoSettleOptOutSupported={autoSettleOptOutEnvironmentIds.has(thread.environmentId)}
            reorderSupported={
              item.item.pinned
                ? pinReorderEnvironmentIds.has(thread.environmentId)
                : !workingShelfEnabled && activeReorderEnvironmentIds.has(thread.environmentId)
            }
            canMoveUp={item.canMoveUp}
            canMoveDown={item.canMoveDown}
            onSnoozeThread={snoozeThread}
            onUnsnoozeThread={unsnoozeThread}
            onUnsettleThread={unsettleThread}
            onPinThread={pinThread}
            onUnpinThread={unpinThread}
            onSetThreadAutoSettle={setThreadAutoSettle}
            onMoveThread={moveThread}
            onSwipeableClose={handleSwipeableClose}
            onSwipeableWillOpen={handleSwipeableWillOpen}
            simultaneousSwipeGesture={sidebarScrollGesture}
            sidebarProjectScope={
              sidebarProjectScopes.get(scopedProjectKey(thread.environmentId, thread.projectId)) ??
              null
            }
          />
        );
      }
      case "v2-group":
        return (
          <ThreadListV2GroupHeader
            group={item.group}
            expanded={item.expanded}
            hiddenCount={item.hiddenCount}
            status={item.status}
            pane="sidebar"
            onToggle={sidebarGroups.toggleCollapsed}
            focused={item.focused}
            onMenuAction={sidebarGroups.handleMenuAction}
          />
        );
      case "v2-working-shelf":
        return (
          <ThreadListV2WorkingShelfHeader
            count={item.count}
            disabled={item.disabled}
            expanded={item.expanded}
            onToggle={toggleWorkingShelf}
            pane="sidebar"
          />
        );
      case "v2-project":
        return <SidebarProjectSnooze scope={item.scope} shelf />;
      case "v2-snoozed-shelf":
        return (
          <ThreadListV2SnoozedShelfHeader
            count={item.count}
            disabled={item.disabled}
            expanded={item.expanded}
            onToggle={toggleSnoozedShelf}
            pane="sidebar"
          />
        );
      case "v2-settled-shelf":
        return (
          <ThreadListV2SettledShelfHeader
            count={item.count}
            disabled={item.disabled}
            expanded={item.expanded}
            onToggle={toggleSettledShelf}
            pane="sidebar"
          />
        );
      case "v2-show-more":
        return (
          <ThreadListV2ShowMoreRow
            pane="sidebar"
            hiddenCount={item.hiddenCount}
            loadOlder={item.loadOlder}
            {...(item.state === undefined ? {} : { state: item.state })}
            onPress={() => listFooter?.onPress()}
          />
        );
    }
  };
  const chatHeader = (
    <>
      {!isChatMode && selectedProjectScope && <SidebarProjectSnooze scope={selectedProjectScope} />}
      <HomeChatHeader
        mode={sidebarMode}
        onModeChange={setSidebarMode}
        primaryChatEnvironmentId={chatEnvironments.primaryChatEnvironmentId}
        selectableEnvironments={chatEnvironments.selectable}
        resolution={chatEnvironments.resolution}
        onSelectPrimaryEnvironment={chatEnvironments.setPrimaryChatEnvironmentId}
        onOpenChatSettings={props.onOpenChatSettings}
        onStartNewChat={props.onStartNewChat}
      />
    </>
  );
  const header = (
    <WorkspaceListHeader
      accessibilityLabel={gt("{appName}, Threads", { appName: "T3 Code" })}
      onOpenEnvironments={props.onOpenEnvironmentSettings}
      onOpenSettings={props.onOpenSettings}
      search={{
        value: props.searchQuery,
        onChangeText: props.onSearchQueryChange,
        placeholder: gt("Search", { $context: "search field placeholder" }),
        accessibilityLabel: isChatMode ? gt("Search chats") : gt("Search threads"),
      }}
      filter={{
        customized:
          !isChatMode && (options.selectedEnvironmentId !== null || selectedProjectKey !== null),
        items: isChatMode
          ? []
          : buildHomeListFilterMenuItems(
              {
                environments,
                projects: projectFilterOptions,
                selectedEnvironmentId: options.selectedEnvironmentId,
                selectedProjectKey,
                onEnvironmentChange: setSelectedEnvironmentId,
                onProjectChange: setSelectedProjectKey,
              },
              messages,
            ),
      }}
      sidebar={{
        width: props.width,
        visible: props.visible,
        onRequestVisibility: props.onRequestVisibility,
      }}
    />
  );
  const showAddEnvironment =
    !catalogState.isLoadingConnections &&
    !catalogState.hasReadyEnvironment &&
    !catalogState.hasConnectingEnvironment;
  const listEmpty =
    teamScope.team?.onDevice === false ? (
      <TeamScopeEmptyState team={teamScope.team} />
    ) : (
      <View>
        <Text
          className={
            Platform.OS === "android"
              ? "px-4 py-4 text-center text-sm text-drawer-foreground-muted"
              : "px-2 py-4 text-sm text-drawer-foreground-muted"
          }
        >
          {catalogState.isLoadingConnections
            ? gt("Loading threads…")
            : showAddEnvironment
              ? gt("No environments connected")
              : props.searchQuery.trim().length > 0
                ? threadSearch.isPending
                  ? gt("Searching thread messages…")
                  : threadSearch.failed
                    ? gt("Couldn't search thread messages")
                    : isChatMode
                      ? gt("No matching chats")
                      : gt("No matching threads")
                : isChatMode
                  ? formatMobileChatEmptyDetail(chatEnvironments.resolution, gt, messages)
                  : selectedProjectScope !== null
                    ? gt("No threads in {project}", { project: selectedProjectScope.title })
                    : gt("No threads yet")}
        </Text>
        {showAddEnvironment ? (
          <View className={Platform.OS === "android" ? "self-center" : "px-2"}>
            <Button
              tone="primary"
              size="compact"
              icon="plus"
              label={gt("Add environment")}
              onPress={props.onOpenEnvironmentSettings}
            />
          </View>
        ) : null}
      </View>
    );

  const focusNotice = focusedGroup && (
    <ThreadListV2FocusNotice
      group={focusedGroup}
      empty={focusEmpty}
      projectName={selectedProjectScope?.title ?? null}
      environmentName={
        environments.find(({ environmentId }) => environmentId === options.selectedEnvironmentId)
          ?.label ?? null
      }
      onShowAllProjects={() => setSelectedProjectKey(null)}
      onShowAllEnvironments={() => setSelectedEnvironmentId(null)}
      pane="sidebar"
      onExit={sidebarGroups.exitFocus}
    />
  );
  if (Platform.OS === "ios") {
    return (
      <>
        {header}
        {focusNotice ? <View style={{ paddingTop: contentTopInset }}>{focusNotice}</View> : null}
        <View className="flex-1">
          <SwipeableScrollGateProvider enabled={swipeEnabled}>
            <GestureDetector gesture={sidebarScrollGesture}>
              <AnimatedLegendList
                ref={listRef}
                renderScrollComponent={NativeScrollView}
                itemLayoutAnimation={THREAD_LIST_ROW_LAYOUT}
                data={listItems}
                drawDistance={500}
                estimatedItemSize={64}
                extraData={listExtraData}
                getItemType={(item) => item.type}
                itemsAreEqual={sidebarItemsAreEqual}
                keyExtractor={(item) => item.key}
                renderItem={renderListItem}
                ListHeaderComponent={chatHeader}
                automaticallyAdjustsScrollIndicatorInsets
                // The column lays the list under its bar, glass or solid; UIKit insets it past both.
                contentInsetAdjustmentBehavior="automatic"
                contentContainerStyle={[
                  styles.threadListContent,
                  {
                    paddingBottom: Math.max(insets.bottom, 16) + 16,
                    paddingTop: 6,
                  },
                ]}
                keyboardDismissMode="on-drag"
                keyboardShouldPersistTaps="handled"
                {...scrollGateHandlers}
                recycleItems
                scrollEventThrottle={16}
                showsVerticalScrollIndicator={false}
                style={styles.threadList}
                ListEmptyComponent={listEmpty}
              />
            </GestureDetector>
          </SwipeableScrollGateProvider>
          <ThreadUndoNotice visible={props.visible} />
        </View>
      </>
    );
  }

  // Android: the bar floats below the list.
  return (
    <View testID="thread-navigation-sidebar" className="flex-1 bg-header">
      <View
        className="flex-1"
        style={{
          marginHorizontal: 4,
          paddingBottom: insets.bottom,
          backgroundColor: drawerColor,
          borderTopLeftRadius: 28,
          borderTopRightRadius: 28,
          overflow: "hidden",
        }}
      >
        {focusNotice}
        {listItems.length === 0 ? (
          <View className="flex-1 pt-2">
            {chatHeader}
            <View className="flex-1 items-center justify-center">{listEmpty}</View>
          </View>
        ) : (
          <SwipeableScrollGateProvider enabled={swipeEnabled}>
            <GestureDetector gesture={sidebarScrollGesture}>
              {/* oxlint-disable-next-line t3code/require-registered-list-scroll -- The Android sidebar has no native header to register with. */}
              <AnimatedLegendList
                ref={listRef}
                itemLayoutAnimation={THREAD_LIST_ROW_LAYOUT}
                data={listItems}
                drawDistance={500}
                estimatedItemSize={64}
                extraData={listExtraData}
                getItemType={(item) => item.type}
                itemsAreEqual={sidebarItemsAreEqual}
                keyExtractor={(item) => item.key}
                renderItem={renderListItem}
                ListHeaderComponent={chatHeader}
                contentContainerStyle={{
                  paddingBottom: floatingTabsEnabled
                    ? FLOATING_TABS.bottom + FLOATING_TABS.edge + fabSize
                    : Math.max(insets.bottom, 16) + fabClearance - insets.bottom,
                  paddingTop: 6,
                }}
                keyboardDismissMode="on-drag"
                keyboardShouldPersistTaps="handled"
                {...scrollGateHandlers}
                recycleItems
                scrollEventThrottle={16}
                showsVerticalScrollIndicator={false}
                style={styles.threadList}
                ListEmptyComponent={listEmpty}
              />
            </GestureDetector>
          </SwipeableScrollGateProvider>
        )}
      </View>
      {header}
      <ThreadUndoNotice visible={props.visible} />
    </View>
  );
}

const styles = StyleSheet.create({
  threadList: {
    flex: 1,
  },
  threadListContent: {
    paddingHorizontal: 8,
  },
});
