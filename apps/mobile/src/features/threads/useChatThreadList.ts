import type { HomeProjectScope } from "../home/homeThreadList";
import { effectiveProjectSnoozed } from "@t3tools/client-runtime/state/project-grouping";
import { sidebarThreadInGroup } from "@t3tools/client-runtime/state/sidebar-groups";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import {
  buildModeOlderSettledScopes,
  buildThreadListSearchInput,
  dateFromLocalCalendarDayKey,
  filterChatViewThreads,
  filterChatDateGroups,
  groupChatThreadsByDate,
  isCodeViewThread,
  isDraftInSidebarMode,
  localCalendarDayKey,
  type ChatDateGroup,
  type ChatThreadClassificationContext,
} from "@t3tools/client-runtime/state/chat-mode";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import type { SidebarGroupsState } from "@t3tools/client-runtime/state/sidebar-groups";
import { inTeamScope, type TeamScope } from "@t3tools/client-runtime/state/team-scope";
import type { EnvironmentId, SidebarMode } from "@t3tools/contracts";
import { useMessages } from "gt-react-native";
import { useMemo, useState } from "react";

import { scopedProjectKey, scopedThreadKey } from "../../lib/scopedEntities";
import { useOlderSettledShelf, useOlderSettledShelfGrowth } from "../../state/olderSettledShelf";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { useThreadSearch } from "../../state/queries";
import { useThreadListSearchMatches } from "./useThreadListSearchMatches";
import { steadyThreadListShells } from "../../state/threads";
import type { PendingNewTask } from "../../state/use-pending-new-tasks";
import {
  buildChatThreadListV2Items,
  threadListProjectsByKey,
  THREAD_LIST_V2_SETTLED_INITIAL_COUNT,
  THREAD_LIST_V2_SETTLED_PAGE_COUNT,
  type ThreadListV2ListItem,
  type ThreadListV2PendingListItem,
  type ThreadListV2ThreadListItem,
} from "./threadListV2";
import { useThreadListV2 } from "./useThreadListV2";

const EMPTY_THREADS: ReadonlyArray<EnvironmentThreadShell> = [];
const EMPTY_THREADS_ATOM = Atom.make(EMPTY_THREADS);
const EMPTY_PENDING: ReadonlyArray<PendingNewTask> = [];
const EMPTY_ITEMS: ReadonlyArray<ThreadListV2ListItem> = [];
const EMPTY_KEY_SET: ReadonlySet<string> = new Set();
const EMPTY_MATCHES: ReadonlyMap<string, never> = new Map<string, never>();
const EMPTY_DATE_GROUPS: ReadonlyArray<ChatDateGroup<EnvironmentThreadShell>> = [];

export interface MobileThreadListFooter {
  readonly hiddenCount: number;
  readonly loadOlder?: boolean;
  readonly state?: "loading" | "failed";
  readonly onPress: () => void;
}

export function useMobileChatThreadList(input: {
  readonly enabled: boolean;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly pendingTasks?: ReadonlyArray<PendingNewTask>;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly classificationContext: ChatThreadClassificationContext;
  readonly settlementEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly snoozeEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly queuedThreadKeys: ReadonlySet<string>;
  readonly searchQuery: string;
  readonly matchedThreadKeys: ReadonlySet<string>;
  readonly selectedThreadKey: string | null;
  readonly now: string;
}) {
  const m = useMessages();
  const locale = useFormattingLocale();
  const [visibleCount, setVisibleCount] = useState(THREAD_LIST_V2_SETTLED_INITIAL_COUNT);
  const isSearching = input.searchQuery.trim().length > 0;

  const chatThreads = input.enabled ? input.threads : EMPTY_THREADS;

  const chatOlderSettledScopes = useMemo(
    () =>
      input.enabled
        ? buildModeOlderSettledScopes({
            mode: "chat",
            environmentIds: [...input.settlementEnvironmentIds],
            projects: input.projects,
            context: input.classificationContext,
          })
        : [],
    [input.classificationContext, input.enabled, input.projects, input.settlementEnvironmentIds],
  );

  const olderSettledShelf = useOlderSettledShelf({
    scopes: chatOlderSettledScopes,
    expanded: input.enabled,
    visibleCount: isSearching ? 0 : visibleCount,
  });

  const localDayKey = input.enabled ? localCalendarDayKey(new Date(input.now)) : "";
  const dateGroups = useMemo(
    () =>
      input.enabled
        ? groupChatThreadsByDate(chatThreads, dateFromLocalCalendarDayKey(localDayKey), {
            locale,
            resolve: m,
          })
        : EMPTY_DATE_GROUPS,
    [input.enabled, locale, localDayKey, m, chatThreads],
  );
  const orderedChatThreads = useMemo(
    () => dateGroups.flatMap((group) => group.threads),
    [dateGroups],
  );
  const listedChatThreads = useMemo(
    () =>
      input.enabled && !isSearching
        ? orderedChatThreads.filter(olderSettledShelf.isListed)
        : EMPTY_THREADS,
    [input.enabled, isSearching, orderedChatThreads, olderSettledShelf.isListed],
  );
  useOlderSettledShelfGrowth(olderSettledShelf, listedChatThreads);

  const visible = useMemo(() => {
    if (!input.enabled || isSearching) return null;
    const keyOf = (thread: EnvironmentThreadShell) =>
      scopedThreadKey(thread.environmentId, thread.id);
    const keys = new Set(listedChatThreads.slice(0, visibleCount).map(keyOf));
    // A thread opened through a link or message search can be above the visible limit
    // or outside the loaded paging prefix.
    const selectedKey = input.selectedThreadKey;
    if (
      selectedKey !== null &&
      !keys.has(selectedKey) &&
      chatThreads.some((thread) => keyOf(thread) === selectedKey)
    ) {
      keys.add(selectedKey);
    }
    return {
      keys,
      preGrouped: filterChatDateGroups(dateGroups, (thread) => keys.has(keyOf(thread))),
    };
  }, [
    chatThreads,
    dateGroups,
    input.enabled,
    input.selectedThreadKey,
    isSearching,
    listedChatThreads,
    visibleCount,
  ]);

  const canPage =
    input.enabled &&
    !isSearching &&
    [...olderSettledShelf.environments.values()].some(({ pages }) => pages.frontier !== null);
  // Server counts include rows removed by the navigation filters, such as delegated children.
  const loadedThreads = useAtomValue(
    canPage ? steadyThreadListShells.threadShellsAtom : EMPTY_THREADS_ATOM,
  );
  const hiddenCount =
    visible === null
      ? 0
      : chatThreads.length -
        visible.keys.size +
        (canPage ? olderSettledShelf.unloadedCount(loadedThreads, { onlyPageable: true }) : 0);
  const preGrouped = visible?.preGrouped ?? dateGroups;

  const built = useMemo(
    () =>
      input.enabled
        ? buildChatThreadListV2Items(
            {
              threads: chatThreads,
              pendingTasks: input.pendingTasks ?? EMPTY_PENDING,
              preGrouped,
              now: input.now,
              searchQuery: input.searchQuery,
              matchedThreadKeys: input.matchedThreadKeys,
              queuedThreadKeys: input.queuedThreadKeys,
              snoozeEnvironmentIds: input.snoozeEnvironmentIds,
              settlementEnvironmentIds: input.settlementEnvironmentIds,
            },
            m,
          )
        : null,
    [
      input.enabled,
      input.matchedThreadKeys,
      input.now,
      input.pendingTasks,
      input.queuedThreadKeys,
      input.searchQuery,
      input.settlementEnvironmentIds,
      input.snoozeEnvironmentIds,
      m,
      preGrouped,
      chatThreads,
    ],
  );

  const showMore = () => setVisibleCount((count) => count + THREAD_LIST_V2_SETTLED_PAGE_COUNT);

  return {
    items: built?.items ?? EMPTY_ITEMS,
    contentOnlyThreadKeys: built?.contentOnlyThreadKeys ?? EMPTY_KEY_SET,
    hiddenCount,
    loading: !isSearching && olderSettledShelf.loading,
    failed: !isSearching && olderSettledShelf.failed,
    retry: olderSettledShelf.retry,
    showMore,
  };
}

/**
 * Shared Code/Chat thread list derivation mounted by both HomeScreen (phone / iOS native column)
 * and ThreadNavigationSidebar (Android split / iPad fallback). Keeps the hidden view dormant so
 * updates and search keystrokes only run work for the visible view.
 */
export function useMobileModeThreadList(list: {
  /** Limits every row, page and search of the list. */
  readonly teamScope: TeamScope;
  readonly sidebarMode: SidebarMode;
  readonly savedConnections: Readonly<Record<string, { readonly environmentLabel: string }>>;
  readonly showChatEnvironmentBadge: boolean;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly pendingTasks: ReadonlyArray<PendingNewTask>;
  readonly classificationContext: ChatThreadClassificationContext;
  readonly selectedEnvironmentId: EnvironmentId | null;
  readonly projectScopes?: readonly HomeProjectScope[];
  readonly selectedProjectRefs: Parameters<typeof useThreadListV2>[0]["projectRefs"];
  readonly searchQuery: string;
  readonly settlementEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly snoozeEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly pinReorderEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly activeReorderEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly queuedThreadKeys: ReadonlySet<string>;
  readonly settledVisibleCount: number;
  readonly onShowMoreCodeSettled: () => void;
  readonly now: string;
  readonly pendingOrder: Parameters<typeof useThreadListV2>[0]["pendingOrder"];
  readonly shelfPreferencesLoaded: boolean;
  readonly workingShelfEnabled: boolean;
  readonly workingShelfExpanded: boolean;
  readonly snoozedShelfExpanded: boolean;
  readonly settledShelfExpanded: boolean;
  readonly selectedThreadKey: string | null;
  readonly sidebarGroups: SidebarGroupsState | null;
  readonly collapsedSidebarGroupIds: ReadonlyArray<string>;
  readonly focusedSidebarGroupId: string | null;
}) {
  const { teamScope, classificationContext } = list;
  const threads = useMemo(() => inTeamScope(teamScope, list.threads), [list.threads, teamScope]);
  const projects = useMemo(() => inTeamScope(teamScope, list.projects), [list.projects, teamScope]);
  const pendingTasks = useMemo(
    () => inTeamScope(teamScope, list.pendingTasks),
    [list.pendingTasks, teamScope],
  );
  const settlementEnvironmentIds = useMemo(
    () => new Set([...list.settlementEnvironmentIds].filter(teamScope.includes)),
    [list.settlementEnvironmentIds, teamScope],
  );
  const scopedContext = useMemo(
    () => ({
      ...classificationContext,
      connectedEnvironmentIds: new Set(
        [...classificationContext.connectedEnvironmentIds].filter(teamScope.includes),
      ),
    }),
    [classificationContext, teamScope],
  );
  const input = {
    ...list,
    threads,
    projects,
    pendingTasks,
    settlementEnvironmentIds,
    classificationContext: scopedContext,
  };
  const isChatMode = input.sidebarMode === "chat";

  const activeThreads = useMemo(
    () =>
      isChatMode
        ? filterChatViewThreads(input.threads, input.classificationContext)
        : input.threads.filter((thread) => isCodeViewThread(thread, input.classificationContext)),
    [input.classificationContext, input.threads, isChatMode],
  );
  const searchInput = buildThreadListSearchInput({
    mode: input.sidebarMode,
    query: input.searchQuery,
    selectedEnvironmentId: input.selectedEnvironmentId,
    selectedProjectRefs: input.selectedProjectRefs ?? null,
    projects: input.projects,
    context: input.classificationContext,
  });
  const threadSearch = useThreadSearch(
    searchInput.environmentIds,
    input.searchQuery,
    searchInput.scope,
  );
  const searchMatches = useThreadListSearchMatches(activeThreads, threadSearch);
  const codePendingTasks = useMemo(
    () =>
      isChatMode
        ? EMPTY_PENDING
        : input.pendingTasks.filter((task) =>
            isDraftInSidebarMode(task, "code", input.classificationContext),
          ),
    [input.classificationContext, input.pendingTasks, isChatMode],
  );
  const codeOlderSettledScopes = useMemo(
    () =>
      isChatMode
        ? []
        : buildModeOlderSettledScopes({
            mode: "code",
            environmentIds:
              input.selectedEnvironmentId === null
                ? [...input.settlementEnvironmentIds]
                : [input.selectedEnvironmentId],
            projects: input.projects,
            selectedProjectKeys:
              input.selectedProjectRefs == null
                ? null
                : new Set(
                    input.selectedProjectRefs.map((ref) =>
                      scopedProjectKey(ref.environmentId, ref.projectId),
                    ),
                  ),
            context: input.classificationContext,
          }),
    [
      input.classificationContext,
      input.projects,
      input.selectedEnvironmentId,
      input.selectedProjectRefs,
      input.settlementEnvironmentIds,
      isChatMode,
    ],
  );

  const projectByKey = useMemo(() => threadListProjectsByKey(projects), [projects]);
  const snoozedProjects =
    isChatMode || list.searchQuery.trim()
      ? []
      : list.projectScopes?.filter((scope) =>
          scope.projects.some(
            (project) =>
              teamScope.includes(project.environmentId) &&
              (list.selectedEnvironmentId === null ||
                list.selectedEnvironmentId === project.environmentId) &&
              effectiveProjectSnoozed(project, { now: list.now }) &&
              (list.selectedProjectRefs == null ||
                list.selectedProjectRefs.some(
                  (ref) =>
                    ref.environmentId === project.environmentId && ref.projectId === project.id,
                )) &&
              (!list.sidebarGroups ||
                !list.focusedSidebarGroupId ||
                sidebarThreadInGroup(
                  list.sidebarGroups,
                  { environmentId: project.environmentId, projectId: project.id },
                  list.focusedSidebarGroupId,
                )),
          ),
        );
  const codeList = useThreadListV2({
    projectByKey,
    snoozedProjects,
    enabled: !isChatMode,
    threads: isChatMode ? EMPTY_THREADS : activeThreads,
    reorderThreads: isChatMode ? EMPTY_THREADS : threads,
    allThreads: list.threads,
    pendingTasks: codePendingTasks,
    environmentId: input.selectedEnvironmentId,
    projectRefs: input.selectedProjectRefs,
    olderSettledScopes: codeOlderSettledScopes,
    searchQuery: isChatMode ? "" : input.searchQuery,
    searchMatches: isChatMode ? EMPTY_MATCHES : searchMatches,
    settlementEnvironmentIds: input.settlementEnvironmentIds,
    snoozeEnvironmentIds: input.snoozeEnvironmentIds,
    pinReorderEnvironmentIds: input.pinReorderEnvironmentIds,
    activeReorderEnvironmentIds: input.activeReorderEnvironmentIds,
    queuedThreadKeys: input.queuedThreadKeys,
    settledLimit: input.settledVisibleCount,
    now: input.now,
    pendingOrder: input.pendingOrder,
    shelfPreferencesLoaded: input.shelfPreferencesLoaded,
    workingShelfEnabled: input.workingShelfEnabled,
    workingShelfExpanded: input.workingShelfExpanded,
    snoozedShelfExpanded: input.snoozedShelfExpanded,
    settledShelfExpanded: !isChatMode && input.settledShelfExpanded,
    selectedThreadKey: input.selectedThreadKey,
    sidebarGroups: input.sidebarGroups,
    collapsedSidebarGroupIds: input.collapsedSidebarGroupIds,
    focusedSidebarGroupId: isChatMode ? null : input.focusedSidebarGroupId,
  });

  const chatPendingTasks = useMemo(() => {
    if (!isChatMode || input.pendingTasks.length === 0) return EMPTY_PENDING;
    const drafts = input.pendingTasks.filter((task) =>
      isDraftInSidebarMode(task, "chat", input.classificationContext),
    );
    if (!drafts.some((task) => task.kind === "pending")) return drafts;
    const threadKeys = new Set(
      activeThreads.map((thread) => scopedThreadKey(thread.environmentId, thread.id)),
    );
    return drafts.filter(
      (task) =>
        task.kind === "draft" ||
        !threadKeys.has(scopedThreadKey(task.environmentId, task.message.threadId)),
    );
  }, [activeThreads, input.classificationContext, input.pendingTasks, isChatMode]);
  const chatMatchedThreadKeys = useMemo(
    () => (isChatMode && searchMatches.size > 0 ? new Set(searchMatches.keys()) : EMPTY_KEY_SET),
    [searchMatches, isChatMode],
  );
  const chatList = useMobileChatThreadList({
    enabled: isChatMode,
    threads: activeThreads,
    pendingTasks: chatPendingTasks,
    projects: input.projects,
    classificationContext: input.classificationContext,
    settlementEnvironmentIds: input.settlementEnvironmentIds,
    snoozeEnvironmentIds: input.snoozeEnvironmentIds,
    queuedThreadKeys: input.queuedThreadKeys,
    searchQuery: isChatMode ? input.searchQuery : "",
    matchedThreadKeys: chatMatchedThreadKeys,
    selectedThreadKey: input.selectedThreadKey,
    now: input.now,
  });

  const history = codeList.layout.settledHistory;
  const footer: MobileThreadListFooter | null = isChatMode
    ? chatList.hiddenCount > 0 || chatList.loading || chatList.failed
      ? {
          hiddenCount: chatList.hiddenCount,
          ...(chatList.loading
            ? { state: "loading" as const }
            : chatList.failed
              ? { state: "failed" as const }
              : {}),
          onPress: () => {
            chatList.retry();
            chatList.showMore();
          },
        }
      : null
    : input.settledShelfExpanded && (codeList.layout.hiddenSettledCount > 0 || history != null)
      ? {
          hiddenCount: codeList.layout.hiddenSettledCount,
          loadOlder: history != null,
          ...(codeList.olderSettledShelf.loading
            ? { state: "loading" as const }
            : codeList.olderSettledShelf.failed
              ? { state: "failed" as const }
              : {}),
          onPress: () => {
            if (history === "load-older") return codeList.olderSettledShelf.loadOlder();
            codeList.olderSettledShelf.retry();
            if (history === "retry") return;
            input.onShowMoreCodeSettled();
          },
        }
      : null;

  const showEnvironmentBadge = isChatMode
    ? input.showChatEnvironmentBadge
    : Object.keys(input.savedConnections).length > 1;
  const environmentLabelFor = (row: ThreadListV2ThreadListItem | ThreadListV2PendingListItem) => {
    if (!showEnvironmentBadge) return null;
    const environmentId =
      row.type === "v2-thread" ? row.item.thread.environmentId : row.pendingTask.environmentId;
    return input.savedConnections[environmentId]?.environmentLabel ?? null;
  };

  return {
    environmentLabelFor,
    activeThreads,
    threadSearch,
    searchMatches,
    items: isChatMode ? chatList.items : codeList.items,
    focusedGroup: isChatMode ? null : codeList.layout.focusedGroup,
    focusEmpty:
      !isChatMode &&
      codeList.layout.focusedGroup != null &&
      codeList.layout.workingCount === 0 &&
      !snoozedProjects?.length &&
      codeList.layout.snoozedCount === 0 &&
      codeList.layout.settledCount === 0 &&
      !input.searchQuery.trim() &&
      !codeList.items.some((item) => item.type === "v2-thread" || item.type === "v2-pending"),
    contentOnlyThreadKeys: isChatMode
      ? chatList.contentOnlyThreadKeys
      : codeList.contentOnlyThreadKeys,
    settledCount: isChatMode ? chatList.hiddenCount : codeList.layout.settledCount,
    footer,
  };
}
