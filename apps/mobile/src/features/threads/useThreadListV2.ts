import type { HomeProjectScope } from "../home/homeThreadList";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  awakeOlderSettledScopes,
  type OlderSettledScope,
} from "@t3tools/client-runtime/state/threads";
import {
  sidebarThreadInGroup,
  type SidebarGroupsState,
} from "@t3tools/client-runtime/state/sidebar-groups";
import type { EnvironmentId } from "@t3tools/contracts";
import { useMemo, useSyncExternalStore } from "react";

import { keepMarked } from "../../i18n/messages";
import { scopedProjectKey } from "../../lib/scopedEntities";
import { useOlderSettledShelf, useOlderSettledShelfGrowth } from "../../state/olderSettledShelf";
import type { PendingNewTask } from "../../state/use-pending-new-tasks";
import {
  buildThreadListV2Items,
  buildThreadListV2ListItems,
  getThreadListV2OrderedSection,
  threadListInboxReturns,
  threadListV2LayoutTime,
} from "./threadListV2";
import { computeThreadMoveAvailability } from "./threadOrder";

/**
 * Screens' select handlers read the content-only key set; a fresh one per list rebuild gave
 * every row a new handler whenever any thread shell changed. Keyed by a string, the set keeps
 * its identity until its keys change.
 */
function useKeySet(newlineSeparatedKeys: string): ReadonlySet<string> {
  return useMemo(
    () => new Set(newlineSeparatedKeys.length === 0 ? [] : newlineSeparatedKeys.split("\n")),
    [newlineSeparatedKeys],
  );
}

type LayoutInput = Parameters<typeof buildThreadListV2Items>[0];
const subscribeWhileHidden = () => () => {};

/**
 * The React Compiler drops unread dependencies, so pass the expired-grace version through
 * this call to keep inbox updates tied to its subscription.
 */
function observeInbox(
  threads: Parameters<typeof threadListInboxReturns.observe>[0],
  _expiredGraceVersion: number,
) {
  return threadListInboxReturns.observe(threads);
}

/**
 * Shelf callbacks prevent compiler caching across the whole derivation, so each stage keeps
 * its own memo boundary to preserve the list's identity during unrelated navigation renders.
 */
export function useThreadListV2(input: {
  readonly enabled?: boolean;
  readonly projectByKey?: ReadonlyMap<string, EnvironmentProject>;
  readonly snoozedProjects?: readonly HomeProjectScope[] | undefined;
  readonly threads: LayoutInput["threads"];
  readonly reorderThreads: LayoutInput["threads"];
  readonly allThreads: LayoutInput["threads"];
  readonly pendingTasks: ReadonlyArray<PendingNewTask>;
  readonly environmentId: EnvironmentId | null;
  readonly projectRefs: LayoutInput["projectRefs"];
  readonly searchQuery: string;
  /** Threads that match the search by content, keyed like `threadSearchMatchKey`. */
  readonly searchMatches: ReadonlyMap<string, unknown>;
  readonly settlementEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly snoozeEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly pinReorderEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly activeReorderEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly queuedThreadKeys: ReadonlySet<string>;
  readonly settledLimit: number;
  readonly now: string;
  readonly pendingOrder: LayoutInput["pendingOrder"];
  readonly shelfPreferencesLoaded: boolean;
  readonly workingShelfEnabled: boolean;
  readonly workingShelfExpanded: boolean;
  readonly snoozedShelfExpanded: boolean;
  readonly settledShelfExpanded: boolean;
  readonly selectedThreadKey: string | null;
  /** Labs groups, from `useMobileSidebarGroups().listGroups`; null keeps the plain list. */
  readonly sidebarGroups: SidebarGroupsState | null;
  readonly collapsedSidebarGroupIds: ReadonlyArray<string>;
  readonly focusedSidebarGroupId: string | null;
  /** Explicit older-settled scopes matching the caller's Code/Chat partition; defaults to projectRefs. */
  readonly olderSettledScopes?: ReadonlyArray<OlderSettledScope>;
}) {
  const { threads, reorderThreads, workingShelfEnabled, enabled = true } = input;
  const { now, searchQuery } = input;
  const layoutTime = useMemo(
    () =>
      threadListV2LayoutTime({
        threads: input.projectByKey
          ? [...reorderThreads, ...input.projectByKey.values()]
          : reorderThreads,
        now,
        searchQuery,
      }),
    [reorderThreads, input.projectByKey, now, searchQuery],
  );
  // A thread can stop working when the threads change, or when its exit grace expires.
  const inboxVersion = useSyncExternalStore(
    enabled ? threadListInboxReturns.subscribe : subscribeWhileHidden,
    threadListInboxReturns.getSnapshot,
  );
  const inbox = useMemo(
    () =>
      enabled
        ? observeInbox(workingShelfEnabled ? threads : null, inboxVersion)
        : threadListInboxReturns,
    [enabled, threads, workingShelfEnabled, inboxVersion],
  );
  // Compute move availability per section; per-row planning is quadratic.
  const moveAvailability = useMemo(() => {
    const sectionAvailability = (section: "pinned" | "active") =>
      computeThreadMoveAvailability({
        allThreads: input.allThreads,
        section,
        pendingOrder: input.pendingOrder,
        reorderableEnvironmentIds:
          section === "pinned" ? input.pinReorderEnvironmentIds : input.activeReorderEnvironmentIds,
        ordered: getThreadListV2OrderedSection({
          projectByKey: input.projectByKey,
          threads: reorderThreads,
          section,
          pendingOrder: input.pendingOrder,
          now: layoutTime,
          settlementEnvironmentIds: input.settlementEnvironmentIds,
          snoozeEnvironmentIds: input.snoozeEnvironmentIds,
          queuedThreadKeys: input.queuedThreadKeys,
          sidebarGroups: input.sidebarGroups,
        }),
      });
    return new Map([
      ...sectionAvailability("pinned"),
      ...(workingShelfEnabled ? [] : sectionAvailability("active")),
    ]);
  }, [
    input.projectByKey,
    input.allThreads,
    reorderThreads,
    input.pendingOrder,
    input.pinReorderEnvironmentIds,
    input.activeReorderEnvironmentIds,
    layoutTime,
    input.settlementEnvironmentIds,
    input.snoozeEnvironmentIds,
    input.queuedThreadKeys,
    input.sidebarGroups,
    workingShelfEnabled,
  ]);
  // Older settled threads load in pages; the shelf lists them only as far as they are loaded.
  const historyScopes = useMemo(
    () =>
      input.olderSettledScopes ??
      olderSettledScopes({
        environmentId: input.environmentId,
        projectRefs: input.projectRefs,
        settlementEnvironmentIds: input.settlementEnvironmentIds,
      }),
    [
      input.olderSettledScopes,
      input.environmentId,
      input.projectRefs,
      input.settlementEnvironmentIds,
    ],
  );
  const scopes = useMemo(
    () =>
      input.projectByKey
        ? awakeOlderSettledScopes(historyScopes, input.projectByKey.values(), layoutTime)
        : historyScopes,
    [historyScopes, input.projectByKey, layoutTime],
  );
  const olderSettledShelf = useOlderSettledShelf({
    scopes,
    expanded: input.settledShelfExpanded,
    // A search lists only matches, so the shelf would page forever; loaded pages stay.
    visibleCount: input.searchQuery.trim().length === 0 ? input.settledLimit : 0,
  });
  const { isListed, unloadedCount, environments: olderSettledEnvironments } = olderSettledShelf;
  const sidebarGroups = input.sidebarGroups;
  const collapsedGroupIds = input.collapsedSidebarGroupIds;
  const focusedGroupId = input.focusedSidebarGroupId;
  const groups = useMemo(
    () =>
      sidebarGroups === null
        ? null
        : {
            state: sidebarGroups,
            collapsedIds: collapsedGroupIds,
            focusedId: focusedGroupId,
          },
    [sidebarGroups, collapsedGroupIds, focusedGroupId],
  );
  const layout = useMemo(
    () =>
      buildThreadListV2Items({
        projectByKey: input.projectByKey,
        pendingOrder: input.pendingOrder,
        threads: threads.filter((thread) => thread.archivedAt === null),
        reorderThreads,
        environmentId: input.environmentId,
        projectRefs: input.projectRefs,
        searchQuery: input.searchQuery,
        matchedThreadKeys: new Set(input.searchMatches.keys()),
        settlementEnvironmentIds: input.settlementEnvironmentIds,
        snoozeEnvironmentIds: input.snoozeEnvironmentIds,
        queuedThreadKeys: input.queuedThreadKeys,
        settledLimit: input.settledLimit,
        now: layoutTime,
        workingShelfEnabled,
        workingShelfExpanded: input.workingShelfExpanded,
        inboxReturnAt: inbox.returnedAt,
        isWorking: inbox.isWorking,
        snoozedShelfExpanded: input.snoozedShelfExpanded,
        settledShelfExpanded: input.settledShelfExpanded,
        selectedThreadKey: input.selectedThreadKey,
        groups,
        isListedSettled: isListed,
        olderSettledEnvironments,
        unloadedSettledCount: unloadedCount(
          threads.filter(
            (thread) =>
              thread.archivedAt === null &&
              scopes.some(
                (scope) =>
                  scope.environmentId === thread.environmentId &&
                  (scope.projectIds === null || scope.projectIds.includes(thread.projectId)),
              ),
          ),
        ),
      }),
    [
      input.projectByKey,
      input.pendingOrder,
      threads,
      reorderThreads,
      input.environmentId,
      input.projectRefs,
      input.searchQuery,
      input.searchMatches,
      input.settlementEnvironmentIds,
      input.snoozeEnvironmentIds,
      input.queuedThreadKeys,
      input.settledLimit,
      layoutTime,
      workingShelfEnabled,
      input.workingShelfExpanded,
      inbox.returnedAt,
      inbox.isWorking,
      input.snoozedShelfExpanded,
      input.settledShelfExpanded,
      input.selectedThreadKey,
      isListed,
      unloadedCount,
      olderSettledEnvironments,
      scopes,
      groups,
    ],
  );
  useOlderSettledShelfGrowth(olderSettledShelf, layout.listedSettledThreads);
  const contentOnlyThreadKeys = useKeySet([...layout.contentOnlyThreadKeys].sort().join("\n"));
  const pendingTasks = useMemo(() => {
    const scopedProjectKeys =
      input.projectRefs == null
        ? null
        : new Set(
            input.projectRefs.map((ref) => scopedProjectKey(ref.environmentId, ref.projectId)),
          );
    const searchQuery = input.searchQuery.trim().toLocaleLowerCase();
    return input.pendingTasks.filter(
      (pendingTask) =>
        (input.environmentId === null || pendingTask.environmentId === input.environmentId) &&
        (scopedProjectKeys === null ||
          scopedProjectKeys.has(
            scopedProjectKey(pendingTask.environmentId, pendingTask.projectId),
          )) &&
        (searchQuery.length > 0
          ? pendingTask.title.toLocaleLowerCase().includes(searchQuery)
          : groups === null ||
            groups.focusedId === null ||
            sidebarThreadInGroup(
              groups.state,
              pendingTask.kind === "pending"
                ? {
                    environmentId: pendingTask.environmentId,
                    projectId: pendingTask.projectId,
                    id: pendingTask.message.threadId,
                  }
                : pendingTask,
              groups.focusedId,
            )),
    );
  }, [input.projectRefs, input.searchQuery, input.pendingTasks, input.environmentId, groups]);
  const items = useMemo(
    () =>
      buildThreadListV2ListItems({
        items: layout.items,
        groups: layout.groups,
        settledHistory: layout.settledHistory,
        pendingTasks,
        workingCount: layout.workingCount,
        workingShelfExpanded: input.workingShelfExpanded,
        workingShelfHeaderIndex: layout.workingShelfHeaderIndex,
        snoozedProjects: input.snoozedProjects,
        snoozedCount: layout.snoozedCount,
        snoozedShelfExpanded: input.snoozedShelfExpanded,
        snoozedShelfHeaderIndex: layout.snoozedShelfHeaderIndex,
        settledCount: layout.settledCount,
        settledShelfExpanded: input.settledShelfExpanded,
        settledShelfHeaderIndex: layout.settledShelfHeaderIndex,
        snoozeLabelNow: `${input.now.slice(0, 16)}:00.000Z`,
        snoozeEnvironmentIds: input.snoozeEnvironmentIds,
        queuedThreadKeys: input.queuedThreadKeys,
        moveAvailability,
        shelfPreferencesLoading: !input.shelfPreferencesLoaded,
        resolve: keepMarked,
      }),
    [
      layout,
      input.snoozedProjects,
      pendingTasks,
      input.workingShelfExpanded,
      input.snoozedShelfExpanded,
      input.settledShelfExpanded,
      input.now,
      input.snoozeEnvironmentIds,
      input.queuedThreadKeys,
      moveAvailability,
      input.shelfPreferencesLoaded,
    ],
  );
  return { layout, items, contentOnlyThreadKeys, olderSettledShelf };
}

/** The list's scope per environment: its projects there, or every project. */
function olderSettledScopes(input: {
  readonly environmentId: EnvironmentId | null;
  readonly projectRefs: LayoutInput["projectRefs"];
  readonly settlementEnvironmentIds: ReadonlySet<EnvironmentId>;
}): ReadonlyArray<OlderSettledScope> {
  const environmentIds =
    input.environmentId === null ? [...input.settlementEnvironmentIds] : [input.environmentId];
  return environmentIds.flatMap((environmentId): ReadonlyArray<OlderSettledScope> => {
    if (input.projectRefs == null) return [{ environmentId, projectIds: null }];
    const projectIds = input.projectRefs.flatMap((ref) =>
      ref.environmentId === environmentId ? [ref.projectId] : [],
    );
    return projectIds.length === 0 ? [] : [{ environmentId, projectIds }];
  });
}
