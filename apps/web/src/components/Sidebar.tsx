import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { msg, T, useGT, useMessages } from "gt-react";
import { m } from "../i18n/messages";
import { attachSidebarTree } from "../lib/sidebarTree";
import {
  type ContextMenuItem,
  type EnvironmentId,
  type ScopedProjectRef,
} from "@t3tools/contracts";
import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import {
  dropThreadContext,
  endThreadContextDrag,
  moveThreadContextDrag as moveThreadContextDragGhost,
} from "./chat/threadContextDrag";
import { contextMenuSourceOf } from "../contextMenuSource";
import { requestCustomSnooze } from "./CustomSnoozeDialog";
import {
  assignSidebarProjects,
  assignSidebarThreads,
  deleteSidebarGroup,
  indexSidebarGroupProjects,
  partitionSidebarGroups,
  resolveSidebarGroupFocus,
  resolveSidebarGroupStatus,
  SIDEBAR_UNGROUPED_ID,
  sidebarThreadInGroup,
  resolveSidebarProjectGroupId,
  resolveSidebarThreadGroupId,
  sidebarGroupsActive,
  type SidebarGroupStatus,
  type SidebarGroupsState,
} from "@t3tools/client-runtime/state/sidebar-groups";
import type { SidebarGroup as SidebarGroupRecord } from "@t3tools/contracts/settings";
import {
  applyMoveToGroup,
  buildMoveToGroupMenuItem,
  buildSidebarGroupMenuItems,
  renameSidebarGroupWithDialog,
  parseMoveToGroupSelection,
  updateSidebarGroups,
} from "../sidebarGroups";
import { FOCUSED_SIDEBAR_GROUP_KEY, FOCUSED_SIDEBAR_GROUP_SCHEMA } from "../sidebarGroupFocus";
import {
  SidebarGroupFocusNotice,
  SidebarGroupHeader,
  sidebarGroupRowId,
} from "./sidebar/SidebarGroupHeader";
import { useAtomValue } from "@effect/atom-react";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import * as Schema from "effect/Schema";
import {
  DndContext,
  useSensor,
  useSensors,
  type AutoScrollOptions,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
  type Modifier,
} from "@dnd-kit/core";
import { SortableContext } from "@dnd-kit/sortable";
import { restrictToFirstScrollableAncestor, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import {
  canSnooze,
  effectiveSnoozed,
  hiddenByProjectSnooze,
  threadWokeAt,
} from "@t3tools/client-runtime/state/thread-settled";
import {
  asLaunchingThread,
  createInboxReturnTracker,
  isThreadWorking,
} from "@t3tools/client-runtime/state/thread-inbox";
import { sortSettledThreads } from "@t3tools/client-runtime/state/thread-sort";
import {
  nextShownOrder,
  threadSearchMatchKey,
  threadSearchSubject,
  type ShownOrder,
} from "@t3tools/client-runtime/state/thread-search";
import { foldSearchQuery, rankMessageMatches } from "@t3tools/shared/paletteSearch";
import { findForMessageMatch, openThreadFindOnQuery } from "./chat/threadFindStore";
import {
  threadRuntimeCanArchive,
  type EnvironmentThreadShell,
  type EnvironmentProject,
} from "@t3tools/client-runtime/state/models";
import {
  parseScopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import {
  AuthOrchestrationOperateScope,
  type ContextMenuSource,
  ProjectId,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import {
  focusedSettledShelf,
  awakeOlderSettledScopes,
  resolveListedAncestorThreadRef,
  type OlderSettledScope,
} from "@t3tools/client-runtime/state/threads";

import {
  CheckIcon,
  ChevronDownIcon,
  FolderIcon,
  ListFilterIcon,
  PlusIcon,
  SettingsIcon,
} from "lucide-react";
import {
  useEffect,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { type AnyRouter, useRouter } from "@tanstack/react-router";

import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { isElectron } from "../env";
import {
  resolveShortcutCommand,
  shortcutLabelForCommand,
  threadJumpCommandForIndex,
  threadJumpIndexFromCommand,
  threadTraversalDirectionFromCommand,
} from "../keybindings";
import { isModelPickerOpen } from "../modelPickerVisibility";
import { isMacPlatform } from "~/lib/utils";
import { readLocalApi } from "../localApi";
import { configuredHostedAppUrl } from "../hostedPairing";
import { useSidebarPendingFileDropStore } from "../sidebarPendingFileDropStore";
import { SidebarFolderDrop } from "./sidebar/SidebarFolderDrop";
import {
  type ProjectSnooze,
  effectiveProjectSnoozed,
  pickableProjectGroups,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import {
  projectGroupsSpanEnvironments,
  resolveSidebarProjectScopeKeys,
  getSidebarProjectSettingsKey,
  getSidebarProjectSettingsSearch,
  type SidebarProjectSnapshot,
} from "../sidebarProjectGrouping";
import { resolveProjectExpanded, useUiStateStore } from "../uiStateStore";
import {
  getThreadKeysToDeselectAfterDelete,
  useThreadSelectionStore,
} from "../threadSelectionStore";
import {
  canTurnThreadIntoProject,
  useAcknowledgeThreadWoke,
  useThreadActions,
} from "../hooks/useThreadActions";
import { useHandleNewThread, useStartThread } from "../hooks/useHandleNewThread";
import { useOrderWhileOpen } from "../hooks/useOrderWhileOpen";
import { useProjectPin, useProjectSnooze } from "../hooks/useProjectGroupUpdate";
import { useSidebarProjectGroups } from "../hooks/useSidebarProjectGroups";
import { isCommandPaletteOpen, openCommandPalette } from "../commandPaletteBus";
import { registerSettleAndAdvance } from "../settleAndAdvance";
import { useClientSettings } from "../hooks/useSettings";
import { useCopyToClipboard } from "../hooks/useCopyToClipboard";
import { useLocalStorage } from "../hooks/useLocalStorage";
import { useNowMinute } from "../hooks/useNowMinute";
import {
  useEnvironmentIdentities,
  useConnectedEnvironmentIds,
  useEnvironmentMachines,
  usePrimaryEnvironmentId,
} from "../state/environments";
import {
  readThreadShell,
  useAllEnvironmentProjectSnapshotsReady,
  useDelegatedUnderParent,
  useProjects,
  useServerConfigs,
  useQuietThreadShells,
} from "../state/entities";
import { environmentPresentations, readIsTeamShare, useTeamShareIds } from "../state/presentation";
import { primaryServerKeybindingsAtom } from "../state/server";
import { environmentProjects } from "../state/projects";
import { threadEnvironment } from "../state/threads";
import { useOlderSettledShelf, useOlderSettledShelfGrowth } from "../state/olderSettledShelf";
import { useThreadSearch } from "../state/queries";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { readEnvironmentScope, useEnvironmentScope } from "../state/session";
import { HostOperateScope } from "@t3tools/client-runtime/state/session";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { canShareWithGuestAtom } from "./chat/guestShareAvailability";
import { openGuestShareDialog } from "./chat/guestShareDialogState";
import {
  buildThreadRouteParams,
  resolveActiveThreadRouteRef,
  resolveThreadRouteTarget,
} from "../threadRoutes";
import type { SidebarThreadSummary } from "../types";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { inTeamScope, type TeamScope } from "@t3tools/client-runtime/state/team-scope";
import { cn } from "~/lib/utils";
import { EnvironmentMachineIcon } from "./EnvironmentMachineIcon";
import { ProjectEnvironmentBadge } from "./ProjectEnvironmentBadge";
import { ProjectRowActions } from "./ProjectComboboxRow";
import {
  buildDraftActionMenuItems,
  buildThreadActionMenuItems,
  threadActionRequiresOperate,
} from "./threadActionMenu.logic";
import {
  applySidebarThreadDrop,
  buildChatSidebarThreadStates,
  filterSidebarV2VisibleThreads,
  groupSidebarThreadsByProject,
  sidebarFolderExpansionKeys,
  buildBulkTitleRegenerationContextMenuItem,
  buildBulkUnpinContextMenuItem,
  deleteSelectedThreadEntries,
  filterSidebarProjectScopeItems,
  firstValidTimestampMs,
  isSidebarNestedLinkClick,
  isTrailingDoubleClick,
  orderItemsByPreferredIds,
  planSidebarThreadDrop,
  reduceSidebarProjectScopeMenuState,
  resolveAdjacentThreadId,
  resolveSidebarSweepKeys,
  resolveSidebarDropTarget,
  resolveSidebarDropVerb,
  resolveSidebarThreadSection,
  resolveSidebarReorderableThreadKeys,
  searchSidebarThreads,
  shouldCreateNewThreadInCurrentProject,
  shouldNavigateAfterThreadPark,
  sidebarListItemId,
  sidebarThreadKeyAtY,
  sortInboxThreadsByReturn,
  sortPinnedThreadsForSidebar,
  sortThreadsForSidebar,
  sortWorkingThreadsBySend,
  useSnoozeWakeClock,
  threadShortcutContext,
  useThreadJumpHintsVisible,
  type SidebarListItem,
  type SidebarSection,
} from "./Sidebar.logic";
import {
  createSidebarCollisionDetection,
  createSidebarSortingStrategy,
  restrictBelowSidebarLabel,
} from "./Sidebar.drag";
import { SidebarPointerSensor } from "./Sidebar.pointer";
import { createSidebarListMotion } from "./Sidebar.motion";
import { createSidebarShiftGuard } from "./Sidebar.shiftGuard";
import {
  pickSnoozePreset,
  resolveSnoozePresets,
  snoozeWakeLabel,
  type SnoozePreset,
} from "./Sidebar.snooze";
import { ProjectFavicon } from "./ProjectFavicon";
import { deriveProviderEntriesByEnvironment } from "../providerInstances";
import { useStableCallback } from "../hooks/useStableCallback";
import {
  keepSidebarFilters,
  requestThreadReveal,
  resolveSidebarRouteReveal,
  type SidebarRouteReveal,
  useActiveRowReveal,
  useThreadOpenRequest,
} from "./sidebar/routeReveal";
import {
  codeProjectGroups,
  snoozedSidebarProjects,
  projectGroupsOnEnvironment,
  resolveSidebarNewThreadProjectRef,
  showsSidebarEnvironmentFilter,
  sidebarProjectOnEnvironment,
} from "./sidebar/environmentScope";
import {
  SidebarFilterEmptyState,
  SidebarEnvironmentFilter,
  SidebarEnvironmentFilterMark,
} from "./sidebar/SidebarEnvironmentFilter";
import { useSidebarEnvironmentFilter } from "./sidebar/useSidebarEnvironmentFilter";
import { stackedThreadToast, toastManager } from "./ui/toast";
import { titleRegenerationToast } from "./threadTitleRegenerationToast";
import { copyThreadReference } from "../lib/copyThreadReference";
import { threadChipCopyTarget } from "@t3tools/client-runtime/thread-reference";
import { Button } from "./ui/button";
import { isProjectPinShortcut, ProjectPinButton } from "./ProjectPinButton";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxSearchInput,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
  ComboboxTrigger,
  useComboboxFilter,
} from "./ui/combobox";
import { SidebarContent, SidebarGroup, useSidebar } from "./ui/sidebar";
import {
  buildModeOlderSettledScopes,
  buildThreadListSearchInput,
  dateFromLocalCalendarDayKey,
  filterChatViewThreads,
  groupChatThreadsByDate,
  isCodeViewThread,
  isDraftInSidebarMode,
  localCalendarDayKey,
  resolveSidebarModeForListedThread,
  type ChatDateGroup,
  type ChatThreadClassificationContext,
} from "@t3tools/client-runtime/state/chat-mode";
import {
  getSidebarMode,
  useChatEnvironments,
  useSyncSidebarModeForRoute,
  type WebChatEnvironmentCandidate,
} from "../hooks/useChatMode";
import { SidebarChatHeader } from "./sidebar/SidebarChatHeader";
import { SidebarChromeFooter, SidebarChromeHeader } from "./sidebar/SidebarChrome";
import { SidebarHeaderIconButton, SidebarThreadHeader } from "./sidebar/SidebarThreadHeader";
import { TooltipProvider } from "./ui/tooltip";
import {
  composerDraftHasUserContent,
  DraftId,
  useComposerDraftStore,
  usePromotingDraftThreadKeys,
} from "../composerDraftStore";
import { useShownThreadRouteTarget } from "../hooks/useShownThreadRouteTarget";
import {
  SidebarSearchResultRow,
  SortableThreadRow,
  type SidebarProviderEntry,
  type SidebarSweepAction,
} from "./sidebar/SidebarThreadRow";
import { SidebarDraftBlock, useSidebarDrafts } from "./sidebar/SidebarDraftBlock";
import { SidebarTeamEmptyState } from "./sidebar/SidebarTeamSwitcher";
import { chooseSidebarTeam, useSidebarTeamScope } from "./sidebar/useSidebarTeamScope";
import {
  SidebarProjectFolderHeader,
  sidebarFolderRowId,
} from "./sidebar/SidebarProjectFolderHeader";
import {
  SidebarDragBoundary,
  SidebarSectionHeader,
  SidebarSectionPlaceholder,
} from "./sidebar/SidebarListMarkers";

function sameSidebarProviderEntries(
  left: ReadonlyMap<string, SidebarProviderEntry>,
  right: ReadonlyMap<string, SidebarProviderEntry>,
): boolean {
  if (left.size !== right.size) return false;
  for (const [instanceId, entry] of right) {
    const other = left.get(instanceId);
    if (
      other === undefined ||
      other.driverKind !== entry.driverKind ||
      other.enabled !== entry.enabled ||
      other.displayName !== entry.displayName ||
      other.accentColor !== entry.accentColor ||
      other.acpRegistryAgentId !== entry.acpRegistryAgentId ||
      other.acpRegistryIconUrl !== entry.acpRegistryIconUrl ||
      other.models !== entry.models
    ) {
      return false;
    }
  }
  return true;
}

// Resolve providers per environment because default instance ids collide across environments.
const sidebarProviderEntriesAtom = Atom.make((get) => {
  const providersByEnvironment = get(environmentPresentations.providersByEnvironmentAtom);
  const derived = deriveProviderEntriesByEnvironment(
    [...get(environmentPresentations.serverConfigsAtom)].map(
      ([environmentId, config]) =>
        [environmentId, providersByEnvironment.get(environmentId) ?? [], config.settings] as const,
    ),
  );
  const previous = Option.getOrNull(
    get.self<ReadonlyMap<string, ReadonlyMap<string, SidebarProviderEntry>>>(),
  );
  const next = new Map<string, ReadonlyMap<string, SidebarProviderEntry>>();
  let changed = previous === null || previous.size !== derived.size;
  for (const [environmentId, entries] of derived) {
    const prior = previous?.get(environmentId);
    if (prior !== undefined && sameSidebarProviderEntries(prior, entries)) {
      next.set(environmentId, prior);
    } else {
      next.set(environmentId, entries);
      changed = true;
    }
  }
  return !changed && previous !== null ? previous : next;
}).pipe(Atom.withLabel("sidebar-provider-entries"));

const EMPTY_PROVIDER_ENTRIES: ReadonlyMap<string, SidebarProviderEntry> = new Map();
const EMPTY_THREADS: readonly EnvironmentThreadShell[] = [];
const EMPTY_DRAFT_IDS: readonly DraftId[] = [];

const SETTLED_TAIL_INITIAL_COUNT = 10;
const SETTLED_TAIL_PAGE_COUNT = 25;
const SETTLED_SHELF_EXPANDED_KEY = "t3code:sidebar:settled-expanded";
const SNOOZED_SHELF_EXPANDED_KEY = "t3code:sidebar:snoozed-expanded";
const WORKING_SHELF_EXPANDED_KEY = "t3code:sidebar:working-expanded";
const COLLAPSED_GROUPS_KEY = "t3code:sidebar:collapsed-groups";
const UNGROUPED_GROUP: SidebarGroupRecord = { id: SIDEBAR_UNGROUPED_ID, name: "" };
const NO_GROUP_IDS: readonly string[] = [];
const GROUP_IDS_SCHEMA = Schema.Array(Schema.String);
const THREAD_GROUP_MENU = "thread-group:";
const PROJECT_GROUP_MENU = "project-group:";

const inboxReturns = createInboxReturnTracker();

type SidebarOptimisticDrop = {
  readonly key: string;
  readonly sourceSection: SidebarSection;
  readonly section: "pinned" | "active" | "settled";
  readonly occurredAt: string;
  readonly clearsSnooze: boolean;
  readonly order: readonly string[] | null;
  readonly keysAtDrop: ReadonlyMap<string, string | null>;
  readonly assignedKeys: ReadonlyMap<string, string>;
};

interface SidebarGroupSection {
  readonly group: SidebarGroupRecord;
  readonly collapsed: boolean;
  readonly hiddenCount: number;
  readonly status: SidebarGroupStatus | null;
  /** Rows above the group's folders: all of them outside boring mode, pinned ones in it. */
  readonly leadingThreads: readonly EnvironmentThreadShell[];
  readonly folders: ReadonlyArray<{
    readonly group: SidebarProjectSnapshot;
    readonly collapsed: boolean;
    readonly threads: readonly EnvironmentThreadShell[];
    readonly hiddenThreads: readonly EnvironmentThreadShell[];
  }>;
  /** Boring-mode rows whose project has no folder. */
  readonly trailingThreads: readonly EnvironmentThreadShell[];
}

interface SidebarThreadPartitionInput {
  readonly projectByKey: ReadonlyMap<string, ProjectSnooze>;
  readonly threads: readonly EnvironmentThreadShell[];
  readonly environmentId: EnvironmentId | null;
  readonly scopedProjectKeys: ReadonlySet<string> | null;
  /** Tasks linked environments run for a listed thread; they show under it. */
  readonly delegatedUnderParent: ReadonlySet<string>;
  readonly serverConfigs: ReadonlyMap<EnvironmentId, EnvironmentServerConfig>;
  /** Connected environments whose threads the user may organize. */
  readonly writableEnvironmentIds: readonly EnvironmentId[];
  readonly optimisticDrop: SidebarOptimisticDrop | null;
  readonly workingShelfEnabled: boolean;
  /** Boring mode: folders list active threads by the user's latest message. */
  readonly sortActiveBySend: boolean;
  // Snooze wakes, the queued-turn grace and the Working shelf's exit grace depend
  // on the clock, so the minute tick, the precise snooze-wake tick and the inbox
  // tracker's expiry version are inputs: a new key repartitions.
  readonly clockKey: string;
}

function scrollSidebarToTop(content: HTMLElement | null) {
  content?.closest("[data-slot=scroll-area-viewport]")?.scrollTo({ top: 0 });
}

function threadShellKey(thread: Pick<SidebarThreadSummary, "environmentId" | "id">): string {
  return scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
}

const NO_DRAGGED_ORDER: readonly string[] = [];
const NO_DRAGGED_ORDERS: {
  readonly settledOrder: readonly string[];
  readonly activeOrder: readonly string[] | undefined;
} = { settledOrder: NO_DRAGGED_ORDER, activeOrder: undefined };

function resolveDraggedOrders(input: {
  readonly drag: { readonly activeKey: string; readonly occurredAt: string };
  readonly threadByKey: ReadonlyMap<string, EnvironmentThreadShell>;
  readonly settledThreads: readonly EnvironmentThreadShell[];
  readonly activeThreads: readonly EnvironmentThreadShell[];
  readonly workingShelfEnabled: boolean;
}): typeof NO_DRAGGED_ORDERS {
  const { drag, threadByKey, settledThreads, activeThreads, workingShelfEnabled } = input;
  const thread = threadByKey.get(drag.activeKey);
  if (thread === undefined) return NO_DRAGGED_ORDERS;
  const others = (list: readonly EnvironmentThreadShell[]) =>
    list.filter((candidate) => threadShellKey(candidate) !== drag.activeKey);
  return {
    settledOrder: sortSettledThreads([
      ...others(settledThreads),
      applySidebarThreadDrop(thread, "settled", drag.occurredAt),
    ]).map(threadShellKey),
    activeOrder: workingShelfEnabled
      ? sortInboxThreadsByReturn(
          [...others(activeThreads), applySidebarThreadDrop(thread, "active", drag.occurredAt)],
          inboxReturns.returnedAt,
        ).map(threadShellKey)
      : undefined,
  };
}

function routeThreadOnly(
  threads: readonly EnvironmentThreadShell[],
  routeThreadKey: string | null,
): readonly EnvironmentThreadShell[] {
  if (routeThreadKey === null) return EMPTY_THREADS;
  const routeThread = threads.find((thread) => threadShellKey(thread) === routeThreadKey);
  return routeThread === undefined ? EMPTY_THREADS : [routeThread];
}

const EMPTY_STRING_ARRAY: readonly string[] = [];
const EMPTY_STRING_SET: ReadonlySet<string> = new Set();
const EMPTY_SIDEBAR_THREAD_PARTITION = {
  pinnedThreads: EMPTY_THREADS,
  draggableThreadKeys: EMPTY_STRING_SET,
  activeReorderableThreadKeys: EMPTY_STRING_SET,
  activeThreads: EMPTY_THREADS,
  workingThreads: EMPTY_THREADS,
  snoozedThreads: EMPTY_THREADS,
  settledThreads: EMPTY_THREADS,
  visibleThreads: EMPTY_THREADS,
  projectHidden: EMPTY_THREADS,
  snoozeNow: "",
};
const subscribeWhileHidden = () => () => {};

// Separate hooks cache maps independently of later Sidebar hooks and preserve dnd-kit inputs.
function useSidebarThreads(input: {
  readonly projectByKey: ReadonlyMap<string, EnvironmentProject>;
  readonly enabled: boolean;
  /** Identifies the active filters; null while nothing is filtered. */
  readonly filterKey: string | null;
  readonly environmentId: EnvironmentId | null;
  readonly scopedProjectKeys: ReadonlySet<string> | null;
  readonly olderSettledScopes: ReadonlyArray<OlderSettledScope>;
  readonly serverConfigs: ReadonlyMap<EnvironmentId, EnvironmentServerConfig>;
  /** Connected environments whose threads the user may organize. */
  readonly writableEnvironmentIds: readonly EnvironmentId[];
  readonly optimisticDrop: SidebarOptimisticDrop | null;
  readonly threads: readonly EnvironmentThreadShell[];
  readonly delegatedUnderParent: ReadonlySet<string>;
  readonly routeRowThreadKey: string | null;
  // Set in boring mode: the project groups to fold active threads into, in order.
  readonly folderGroups: readonly SidebarProjectSnapshot[] | null;
  // Keeps folders with no active threads, so a project the user filtered to or pinned can start one.
  readonly keepEmptyFolders: (group: SidebarProjectSnapshot) => boolean;
  /** Labs groups, null while off or with no groups: the list is then exactly as before. */
  readonly sidebarGroups: SidebarGroupsState | null;
  readonly focusedGroupId: string | null;
}) {
  const {
    enabled,
    filterKey,
    environmentId,
    scopedProjectKeys,
    olderSettledScopes: codeOlderSettledScopes,
    serverConfigs,
    writableEnvironmentIds,
    optimisticDrop,
    threads: rawThreads,
    delegatedUnderParent,
    routeRowThreadKey,
    folderGroups,
    keepEmptyFolders: keepEmpty,
    sidebarGroups,
    focusedGroupId,
  } = input;
  const threads = enabled ? rawThreads : EMPTY_THREADS;
  // Folders already separate the work, so boring mode has no Working shelf.
  const workingShelfEnabled =
    useClientSettings((s) => s.sidebarWorkingShelfEnabled) && folderGroups === null;
  const inboxReturnsVersion = useSyncExternalStore(
    enabled ? inboxReturns.subscribe : subscribeWhileHidden,
    inboxReturns.getSnapshot,
  );
  const nowMinute = useNowMinute();
  // Minute-quantized clocks would delay second-precise snooze wakes by up to a minute.
  const snoozeWakeClock = useSnoozeWakeClock([...threads, ...input.projectByKey.values()]);
  const [settledShelfExpanded, setSettledShelfExpanded] = useLocalStorage(
    SETTLED_SHELF_EXPANDED_KEY,
    false,
    Schema.Boolean,
  );
  const [snoozedShelfExpanded, setSnoozedShelfExpanded] = useLocalStorage(
    SNOOZED_SHELF_EXPANDED_KEY,
    false,
    Schema.Boolean,
  );
  const [workingShelfExpanded, setWorkingShelfExpanded] = useLocalStorage(
    WORKING_SHELF_EXPANDED_KEY,
    false,
    Schema.Boolean,
  );
  // Shared with the old per-project sidebar, so folders keep their open state.
  const projectExpandedById = useUiStateStore((store) => store.projectExpandedById);
  const setProjectExpanded = useUiStateStore((store) => store.setProjectExpanded);
  const [settledTail, setSettledTail] = useState({
    scopeKey: filterKey,
    count: SETTLED_TAIL_INITIAL_COUNT,
  });
  if (settledTail.scopeKey !== filterKey) {
    setSettledTail({ scopeKey: filterKey, count: SETTLED_TAIL_INITIAL_COUNT });
  }
  const settledVisibleCount =
    settledTail.scopeKey === filterKey ? settledTail.count : SETTLED_TAIL_INITIAL_COUNT;

  const partition = enabled
    ? partitionSidebarThreads({
        projectByKey: input.projectByKey,
        threads,
        environmentId,
        scopedProjectKeys,
        delegatedUnderParent,
        serverConfigs,
        writableEnvironmentIds,
        optimisticDrop,
        workingShelfEnabled,
        sortActiveBySend: folderGroups !== null,
        clockKey: `${nowMinute}:${snoozeWakeClock}:${inboxReturnsVersion}`,
      })
    : EMPTY_SIDEBAR_THREAD_PARTITION;

  const inFocus =
    sidebarGroups === null || focusedGroupId === null
      ? null
      : (thread: EnvironmentThreadShell) =>
          sidebarThreadInGroup(sidebarGroups, thread, focusedGroupId);
  const focusOnGroup = inFocus !== null && focusedGroupId !== SIDEBAR_UNGROUPED_ID;
  const snoozedThreads =
    inFocus === null ? partition.snoozedThreads : partition.snoozedThreads.filter(inFocus);
  const settledThreads =
    inFocus === null ? partition.settledThreads : partition.settledThreads.filter(inFocus);

  const [collapsedGroupIds, setCollapsedGroupIds] = useLocalStorage(
    COLLAPSED_GROUPS_KEY,
    NO_GROUP_IDS,
    GROUP_IDS_SCHEMA,
  );
  // Groups take the inbox rows (pinned, active, working); Snoozed and Settled stay shelves.
  const grouping =
    !enabled || sidebarGroups === null
      ? null
      : {
          pinned: partitionSidebarGroups(sidebarGroups, partition.pinnedThreads),
          active: partitionSidebarGroups(sidebarGroups, partition.activeThreads),
          working: partitionSidebarGroups(sidebarGroups, partition.workingThreads),
        };
  const pinnedThreads = focusOnGroup
    ? EMPTY_THREADS
    : (grouping?.pinned.ungrouped ?? partition.pinnedThreads);
  const activeThreads = focusOnGroup
    ? EMPTY_THREADS
    : (grouping?.active.ungrouped ?? partition.activeThreads);
  const workingThreads = focusOnGroup
    ? EMPTY_THREADS
    : (grouping?.working.ungrouped ?? partition.workingThreads);
  // Older settled threads load in pages; the shelf lists them only as far as they are loaded.
  const olderSettledShelf = useOlderSettledShelf({
    scopes: enabled
      ? awakeOlderSettledScopes(
          codeOlderSettledScopes,
          input.projectByKey.values(),
          partition.snoozeNow,
        )
      : EMPTY_OLDER_SETTLED_SCOPES,
    expanded: enabled && settledShelfExpanded,
    visibleCount: settledVisibleCount,
  });
  const focusedShelf =
    inFocus === null
      ? null
      : focusedSettledShelf({
          members: settledThreads,
          environments: olderSettledShelf.environments,
        });
  const listedSettledThreads =
    enabled && focusedShelf === null
      ? settledThreads.filter(olderSettledShelf.isListed)
      : EMPTY_THREADS;
  useOlderSettledShelfGrowth(
    olderSettledShelf,
    focusedShelf === null ? listedSettledThreads : null,
  );
  const settledCount = enabled
    ? settledThreads.length +
      (focusedShelf === null ? olderSettledShelf.unloadedCount(partition.visibleThreads) : 0)
    : 0;
  const visibleSettledThreads = (() => {
    if (focusedShelf !== null) return focusedShelf.visible;
    const visible = listedSettledThreads.slice(0, settledVisibleCount);
    if (
      routeRowThreadKey !== null &&
      !visible.some((thread) => threadShellKey(thread) === routeRowThreadKey)
    ) {
      const routeThread = settledThreads.find(
        (thread) => threadShellKey(thread) === routeRowThreadKey,
      );
      if (routeThread !== undefined) visible.push(routeThread);
    }
    return visible.length === settledThreads.length ? settledThreads : visible;
  })();
  const renderedSettledThreads = settledShelfExpanded
    ? visibleSettledThreads
    : routeThreadOnly(visibleSettledThreads, routeRowThreadKey);
  const visibleSnoozedThreads = snoozedShelfExpanded
    ? snoozedThreads
    : routeThreadOnly(snoozedThreads, routeRowThreadKey);
  const visibleWorkingThreads = workingShelfExpanded
    ? workingThreads
    : routeThreadOnly(workingThreads, routeRowThreadKey);
  const showEmptyFolder = (group: SidebarProjectSnapshot) =>
    scopedProjectKeys !== null ||
    !effectiveProjectSnoozed(sidebarProjectOnEnvironment(group, environmentId), {
      now: partition.snoozeNow,
    });
  const projectFolders =
    !enabled || folderGroups === null || focusOnGroup
      ? null
      : groupSidebarThreadsByProject(
          folderGroups,
          activeThreads,
          (group) => keepEmpty(group) && showEmptyFolder(group),
        ).map((folder) => {
          const collapsed = !resolveProjectExpanded(
            projectExpandedById,
            sidebarFolderExpansionKeys(folder.group),
          );
          return {
            group: folder.group,
            collapsed,
            // A closed folder still shows the open thread, and hints at the rest.
            threads: collapsed
              ? routeThreadOnly(folder.threads, routeRowThreadKey)
              : folder.threads,
            hiddenThreads: collapsed
              ? folder.threads.filter((thread) => threadShellKey(thread) !== routeRowThreadKey)
              : EMPTY_THREADS,
          };
        });
  const projectFoldersByGroup = new Map<string, SidebarProjectSnapshot[]>();
  if (enabled && sidebarGroups !== null && folderGroups !== null) {
    for (const folder of folderGroups) {
      const groupId = resolveSidebarProjectGroupId(sidebarGroups, folder.memberProjectRefs);
      if (typeof groupId !== "string") continue;
      const assigned = projectFoldersByGroup.get(groupId);
      if (assigned) assigned.push(folder);
      else projectFoldersByGroup.set(groupId, [folder]);
    }
  }
  const groupSections =
    sidebarGroups === null || grouping === null
      ? null
      : sidebarGroups.groups.flatMap((group): SidebarGroupSection[] => {
          if (focusedGroupId !== null && group.id !== focusedGroupId) return [];
          const assignedProjects = projectFoldersByGroup.get(group.id) ?? [];
          const pinned = grouping.pinned.grouped.get(group.id) ?? EMPTY_THREADS;
          const unpinned = [
            ...(grouping.active.grouped.get(group.id) ?? EMPTY_THREADS),
            ...(grouping.working.grouped.get(group.id) ?? EMPTY_THREADS),
          ];
          const members = [...pinned, ...unpinned];
          if (
            focusedGroupId === null &&
            members.length === 0 &&
            (scopedProjectKeys !== null || environmentId !== null) &&
            assignedProjects.length === 0
          ) {
            return [];
          }
          const collapsed = focusedGroupId === null && collapsedGroupIds.includes(group.id);
          // A closed group still shows the open thread, like a closed folder.
          const leadingThreads = collapsed ? routeThreadOnly(members, routeRowThreadKey) : members;
          if (collapsed || folderGroups === null) {
            return [
              {
                group,
                collapsed,
                hiddenCount: members.length - leadingThreads.length,
                status: collapsed ? resolveSidebarGroupStatus(members) : null,
                leadingThreads,
                folders: [],
                trailingThreads: EMPTY_THREADS,
              },
            ];
          }
          // Direct thread assignments do not give the group a folder for an unassigned project.
          const folders = groupSidebarThreadsByProject(
            assignedProjects,
            unpinned,
            showEmptyFolder,
          ).map((folder) => {
            const folderCollapsed = !resolveProjectExpanded(
              projectExpandedById,
              sidebarFolderExpansionKeys(folder.group),
            );
            return {
              group: folder.group,
              collapsed: folderCollapsed,
              threads: folderCollapsed
                ? routeThreadOnly(folder.threads, routeRowThreadKey)
                : folder.threads,
              hiddenThreads: folderCollapsed
                ? folder.threads.filter((thread) => threadShellKey(thread) !== routeRowThreadKey)
                : EMPTY_THREADS,
            };
          });
          const foldered = new Set(
            folders.flatMap((folder) => [...folder.threads, ...folder.hiddenThreads]),
          );
          return [
            {
              group,
              collapsed,
              hiddenCount: 0,
              status: null,
              leadingThreads: pinned,
              folders,
              trailingThreads: unpinned.filter((thread) => !foldered.has(thread)),
            },
          ];
        });
  const groupedThreads =
    groupSections?.flatMap((section) => [
      ...section.leadingThreads,
      ...section.folders.flatMap((folder) => folder.threads),
      ...section.trailingThreads,
    ]) ?? EMPTY_THREADS;
  const groupedThreadKeys = new Set(
    grouping === null
      ? NO_GROUP_IDS
      : [grouping.pinned, grouping.active, grouping.working].flatMap((split) =>
          [...split.grouped.values()].flat().map(threadShellKey),
        ),
  );
  const orderedThreads = [
    ...groupedThreads,
    ...pinnedThreads,
    ...(projectFolders === null
      ? activeThreads
      : projectFolders.flatMap((folder) => folder.threads)),
    ...visibleWorkingThreads,
    ...visibleSnoozedThreads,
    ...renderedSettledThreads,
  ];
  const sectionByThreadKey = new Map<string, SidebarSection>();
  for (const [list, section] of [
    [partition.pinnedThreads, "pinned"],
    [partition.activeThreads, "active"],
    [partition.workingThreads, "working"],
    [partition.snoozedThreads, "snoozed"],
    [partition.settledThreads, "settled"],
  ] as const) {
    for (const thread of list) {
      if (inFocus === null || inFocus(thread)) {
        sectionByThreadKey.set(threadShellKey(thread), section);
      }
    }
  }
  return {
    ...partition,
    threads,
    workingShelfEnabled,
    pinnedThreads,
    activeThreads,
    workingThreads,
    snoozedThreads,
    settledThreads,
    settledHistory: focusedShelf?.history ?? null,
    searchableThreads: [
      ...partition.projectHidden,
      ...partition.pinnedThreads,
      ...partition.activeThreads,
      ...partition.workingThreads,
      ...partition.snoozedThreads,
      ...partition.settledThreads,
    ],
    groupSections,
    groupedThreadKeys,
    toggleGroup: (groupId: string) =>
      setCollapsedGroupIds((current) =>
        current.includes(groupId)
          ? current.filter((candidate) => candidate !== groupId)
          : [...current, groupId],
      ),
    settledVisibleCount,
    settledCount,
    olderSettledShelf,
    hiddenSettledCount: Math.max(0, settledCount - visibleSettledThreads.length),
    showMoreSettled: () =>
      setSettledTail((current) => ({
        scopeKey: current.scopeKey,
        count: current.count + SETTLED_TAIL_PAGE_COUNT,
      })),
    settledShelfExpanded,
    toggleSettledShelf: () => setSettledShelfExpanded((value) => !value),
    snoozedShelfExpanded,
    toggleSnoozedShelf: () => setSnoozedShelfExpanded((value) => !value),
    workingShelfExpanded,
    toggleWorkingShelf: () => setWorkingShelfExpanded((value) => !value),
    projectFolders,
    toggleProjectFolder: (group: SidebarProjectSnapshot) => {
      const keys = sidebarFolderExpansionKeys(group);
      setProjectExpanded(keys, !resolveProjectExpanded(projectExpandedById, keys));
    },
    renderedSettledThreads,
    visibleSnoozedThreads,
    visibleWorkingThreads,
    orderedThreadKeys: orderedThreads.map(threadShellKey),
    threadByKey: new Map(orderedThreads.map((thread) => [threadShellKey(thread), thread] as const)),
    settledThreadKeys: new Set(partition.settledThreads.map(threadShellKey)),
    snoozedThreadKeys: new Set(partition.snoozedThreads.map(threadShellKey)),
    sectionByThreadKey,
    pinnedKeys: pinnedThreads.map(threadShellKey),
    activeKeys: activeThreads.map(threadShellKey),
    pinnedKeysById: new Map(
      threads.map((thread) => [threadShellKey(thread), thread.pinOrderKey ?? null] as const),
    ),
    activeKeysById: new Map(
      threads.map((thread) => [threadShellKey(thread), thread.activeOrderKey ?? null] as const),
    ),
  };
}

function partitionSidebarThreads(input: SidebarThreadPartitionInput) {
  const {
    threads,
    environmentId,
    scopedProjectKeys,
    delegatedUnderParent,
    serverConfigs,
    optimisticDrop,
    workingShelfEnabled,
    sortActiveBySend,
  } = input;
  const preciseNow = new Date().toISOString();
  const visible = filterSidebarV2VisibleThreads(
    threads,
    scopedProjectKeys,
    delegatedUnderParent,
    environmentId,
  );
  const inboxObservation = inboxReturns.observe(workingShelfEnabled ? threads : null);
  const pinned: EnvironmentThreadShell[] = [];
  const active: EnvironmentThreadShell[] = [];
  const working: EnvironmentThreadShell[] = [];
  const inbox = (thread: EnvironmentThreadShell, manuallyMoved = false) =>
    workingShelfEnabled &&
    (manuallyMoved ? isThreadWorking(thread) : inboxObservation.isWorking(thread))
      ? working
      : active;
  const snoozed: EnvironmentThreadShell[] = [];
  const settled: EnvironmentThreadShell[] = [];
  const { draggableThreadKeys, activeReorderableThreadKeys } = resolveSidebarReorderableThreadKeys({
    threads: visible,
    serverConfigs,
    connectedEnvironmentIds: input.writableEnvironmentIds,
  });
  const projectHidden: EnvironmentThreadShell[] = [];
  for (const thread of visible) {
    if (
      hiddenByProjectSnooze(thread, {
        now: preciseNow,
        project: input.projectByKey.get(`${thread.environmentId}:${thread.projectId}`),
      })
    ) {
      projectHidden.push(thread);
      continue;
    }
    const configLoaded = serverConfigs.has(thread.environmentId);
    const threadKey = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    if (optimisticDrop?.key === threadKey) {
      const projected = applySidebarThreadDrop(
        thread,
        optimisticDrop.section,
        optimisticDrop.occurredAt,
        optimisticDrop.assignedKeys.get(threadKey),
      );
      (optimisticDrop.section === "pinned"
        ? pinned
        : optimisticDrop.section === "settled"
          ? settled
          : inbox(projected, true)
      ).push(
        optimisticDrop.clearsSnooze
          ? projected
          : { ...projected, snoozedAt: thread.snoozedAt, snoozedUntil: thread.snoozedUntil },
      );
    } else {
      const section = resolveSidebarThreadSection({
        snoozed: configLoaded && effectiveSnoozed(thread, { now: preciseNow }),
        settled: configLoaded && thread.settledOverride === "settled",
        pinned: thread.pinnedAt != null,
      });
      (section === "snoozed"
        ? snoozed
        : section === "settled"
          ? settled
          : section === "pinned"
            ? pinned
            : inbox(thread)
      ).push(thread);
    }
  }
  // Availability gates dragging only; sorting must stay consistent across clients.
  const sortedPinned = sortPinnedThreadsForSidebar(pinned);
  const sortedActive = sortActiveBySend
    ? sortWorkingThreadsBySend(active)
    : workingShelfEnabled
      ? sortInboxThreadsByReturn(active, inboxObservation.returnedAt)
      : sortThreadsForSidebar(active);
  return {
    pinnedThreads:
      optimisticDrop?.section !== "pinned" || optimisticDrop.order === null
        ? sortedPinned
        : orderItemsByPreferredIds({
            items: sortedPinned,
            preferredIds: optimisticDrop.order,
            getId: (thread) => scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
          }),
    draggableThreadKeys,
    activeReorderableThreadKeys,
    activeThreads:
      optimisticDrop?.section !== "active" || optimisticDrop.order === null
        ? sortedActive
        : orderItemsByPreferredIds({
            items: sortedActive,
            preferredIds: optimisticDrop.order,
            getId: (thread) => scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
          }),
    workingThreads: sortWorkingThreadsBySend(working),
    snoozedThreads: snoozed.toSorted(
      (left, right) =>
        firstValidTimestampMs(left.snoozedUntil ?? null) -
        firstValidTimestampMs(right.snoozedUntil ?? null),
    ),
    settledThreads: sortSettledThreads(settled),
    visibleThreads: visible,
    projectHidden,
    snoozeNow: preciseNow,
  };
}

function isOptimisticDropReleased(input: {
  readonly optimisticDrop: SidebarOptimisticDrop;
  readonly threads: readonly EnvironmentThreadShell[];
  readonly pinnedKeys: readonly string[];
  readonly activeKeys: readonly string[];
  readonly now: string;
}): boolean {
  const { optimisticDrop, threads, pinnedKeys, activeKeys, now } = input;
  const canonicalByKey = new Map(
    threads.map((thread) => [
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
      thread,
    ]),
  );
  const thread = canonicalByKey.get(optimisticDrop.key);
  if (thread === undefined || thread.archivedAt !== null) {
    return true;
  }
  const canonicalSection = effectiveSnoozed(thread, { now })
    ? "snoozed"
    : thread.settledOverride === "settled"
      ? "settled"
      : thread.pinnedAt != null
        ? "pinned"
        : "active";
  if (
    canonicalSection !== optimisticDrop.sourceSection &&
    canonicalSection !== optimisticDrop.section
  ) {
    return true;
  }
  if (optimisticDrop.order === null) {
    // Settle emits unpin/unsnooze too; hold projected fields and sort times until the whole move completes.
    if (
      canonicalSection === optimisticDrop.section &&
      thread.pinnedAt == null &&
      (!optimisticDrop.clearsSnooze || thread.snoozedUntil == null)
    ) {
      return true;
    }
    return false;
  }
  if (canonicalSection !== optimisticDrop.section) return false;
  if (optimisticDrop.clearsSnooze && thread.snoozedUntil != null) return false;
  const destinationKeys = optimisticDrop.section === "pinned" ? pinnedKeys : activeKeys;
  const canonicalDestination = destinationKeys.flatMap((key) => {
    const canonical = canonicalByKey.get(key);
    return canonical === undefined ? [] : [canonical];
  });
  const keyByThread = new Map(
    canonicalDestination.map((thread) => [
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
      (optimisticDrop.section === "pinned" ? thread.pinOrderKey : thread.activeOrderKey) ?? null,
    ]),
  );
  const heldOrder = optimisticDrop.order;
  const heldKeys = new Set(heldOrder);
  const membershipChanged =
    destinationKeys.length !== heldOrder.length ||
    destinationKeys.some((key) => !heldKeys.has(key));
  const foreignKeyLanded = destinationKeys.some((threadKey) => {
    const currentKey = keyByThread.get(threadKey) ?? null;
    if (currentKey === (optimisticDrop.keysAtDrop.get(threadKey) ?? null)) return false;
    return currentKey !== optimisticDrop.assignedKeys.get(threadKey);
  });
  const allAssignmentsLanded = [...optimisticDrop.assignedKeys].every(
    ([threadKey, orderKey]) => keyByThread.get(threadKey) === orderKey,
  );
  return membershipChanged || foreignKeyLanded || allAssignmentsLanded;
}

const CHAT_INITIAL_VISIBLE_COUNT = 50;
const CHAT_PAGE_COUNT = 50;
const EMPTY_OLDER_SETTLED_SCOPES: ReadonlyArray<OlderSettledScope> = [];
const EMPTY_CHAT_DATE_GROUPS: ReadonlyArray<ChatDateGroup<EnvironmentThreadShell>> = [];
const EMPTY_SECTION_MAP: ReadonlyMap<string, SidebarSection> = new Map();

function useChatSidebarThreads(input: {
  readonly enabled: boolean;
  readonly threads: readonly EnvironmentThreadShell[];
  readonly context: ChatThreadClassificationContext;
  readonly delegatedUnderParent: ReadonlySet<string>;
  readonly olderSettledScopes: ReadonlyArray<OlderSettledScope>;
}) {
  const {
    enabled,
    threads,
    context,
    delegatedUnderParent,
    olderSettledScopes: chatOlderSettledScopes,
  } = input;
  const messages = useMessages();
  const nowMinute = useNowMinute();
  const language = useClientSettings((s) => s.language);
  const [visibleCount, setVisibleCount] = useState(CHAT_INITIAL_VISIBLE_COUNT);
  const chatThreads = enabled
    ? filterChatViewThreads(threads, context, delegatedUnderParent)
    : EMPTY_THREADS;
  const snoozeWakeClock = useSnoozeWakeClock(chatThreads);
  const nowMinuteMs = Date.parse(`${nowMinute}:00.000Z`);
  const snoozeNow = new Date(
    Number.isFinite(nowMinuteMs) ? Math.max(snoozeWakeClock, nowMinuteMs) : snoozeWakeClock,
  ).toISOString();
  const loadedEnvironmentIds = enabled ? new Set(context.serverConfigByEnvironmentId.keys()) : null;
  const chatThreadStates =
    enabled && loadedEnvironmentIds !== null
      ? buildChatSidebarThreadStates({
          threads: chatThreads,
          loadedEnvironmentIds,
          now: snoozeNow,
        })
      : {
          settledThreadKeys: EMPTY_STRING_SET,
          snoozedThreadKeys: EMPTY_STRING_SET,
          sectionByThreadKey: EMPTY_SECTION_MAP,
        };
  const { settledThreadKeys, snoozedThreadKeys, sectionByThreadKey } = chatThreadStates;
  const olderSettled = useOlderSettledShelf({
    scopes: enabled ? chatOlderSettledScopes : EMPTY_OLDER_SETTLED_SCOPES,
    expanded: enabled,
    visibleCount,
  });
  useOlderSettledShelfGrowth(olderSettled, chatThreads);
  const locale = language === "system" ? undefined : language;
  const localDayKey = enabled
    ? localCalendarDayKey(new Date(Date.parse(`${nowMinute}:00.000Z`)))
    : "";
  const dateGroups = enabled
    ? groupChatThreadsByDate(chatThreads, dateFromLocalCalendarDayKey(localDayKey), {
        ...(locale !== undefined ? { locale } : {}),
        resolve: messages,
      })
    : EMPTY_CHAT_DATE_GROUPS;
  const orderedThreads = enabled ? dateGroups.flatMap((group) => group.threads) : EMPTY_THREADS;
  // The server counts settled children even when the sidebar renders them under a parent.
  const unloadedCount = enabled ? olderSettled.unloadedCount(threads, { onlyPageable: true }) : 0;
  return {
    chatThreads,
    dateGroups,
    orderedThreads,
    orderedThreadKeys: orderedThreads.map(threadShellKey),
    threadByKey: new Map(orderedThreads.map((thread) => [threadShellKey(thread), thread] as const)),
    settledThreadKeys,
    snoozedThreadKeys,
    sectionByThreadKey,
    snoozeNow,
    olderSettled,
    unloadedCount,
    showMore: () => setVisibleCount((count) => count + CHAT_PAGE_COUNT),
  };
}

// Build maps in a hook so the compiler can prove they are frozen and cache them.
function useSidebarLookups(scope: TeamScope) {
  const gt = useGT();
  const allProjects = useProjects();
  const projects = inTeamScope(scope, allProjects);
  const environments = useEnvironmentIdentities();
  const connectedEnvironmentIds = useConnectedEnvironmentIds();
  const serverConfigs = useServerConfigs();
  const providerEntriesByEnvironment = useAtomValue(sidebarProviderEntriesAtom);
  const allProjectGroups = useSidebarProjectGroups(scope);
  const connectedEnvironmentIdSet = new Set(connectedEnvironmentIds);
  const chatContext = {
    serverConfigByEnvironmentId: serverConfigs,
    connectedEnvironmentIds: connectedEnvironmentIdSet,
  };
  const projectGroups = codeProjectGroups(allProjectGroups, chatContext);
  const environmentLabelById = new Map(
    environments.map((environment) => [environment.environmentId, environment.label] as const),
  );
  const projectByKey = new Map(
    allProjects.map((project) => [`${project.environmentId}:${project.id}`, project] as const),
  );
  const projectDisplayNameByKey = new Map(
    allProjectGroups.flatMap((group) =>
      group.memberProjects.map(
        (project) => [`${project.environmentId}:${project.id}`, group.displayName] as const,
      ),
    ),
  );
  const projectGroupByScopeKey = new Map(
    projectGroups.map((project) => [project.projectKey, project] as const),
  );
  const projectScopeItems = [
    { value: "all", label: gt("All projects") },
    ...pickableProjectGroups(projectGroups).map((project) => ({
      value: project.projectKey,
      label: project.displayName,
    })),
  ];
  return {
    projects,
    serverConfigs,
    projectGroups,
    environmentLabelById,
    providerEntriesByEnvironment,
    projectByKey,
    projectDisplayNameByKey,
    projectGroupByScopeKey,
    projectScopeItems,
  };
}

function ProjectScopeRowIcon(props: { isSelected: boolean; children: ReactNode }) {
  return (
    <span className="relative flex shrink-0">
      {props.children}
      {props.isSelected ? (
        <span className="pointer-events-none absolute -right-1 -bottom-1 grid size-3 place-items-center rounded-full bg-primary ring-2 ring-popover">
          <CheckIcon className="size-2 text-primary-foreground" strokeWidth={4} aria-hidden />
        </span>
      ) : null}
    </span>
  );
}

function canOperateThreads(
  threads: ReadonlyArray<Pick<SidebarThreadSummary, "environmentId">>,
): boolean {
  return threads.every((thread) => readEnvironmentScope(thread.environmentId, HostOperateScope));
}

function checkThreadOperations(
  threads: ReadonlyArray<Pick<SidebarThreadSummary, "environmentId">>,
): boolean {
  if (canOperateThreads(threads)) return true;
  toastManager.add({
    type: "error",
    title: m(msg("Thread action unavailable")),
    description: m(msg("This connection cannot change one or more selected threads.")),
  });
  return false;
}

const SIDEBAR_DRAG_DISTANCE = 6;

// dnd-kit's 20% edge zone at full speed runs the list away while the pointer rests near the bottom.
const SIDEBAR_AUTO_SCROLL: AutoScrollOptions = { threshold: { x: 0, y: 0.05 }, acceleration: 3 };

const SIDEBAR_DRAG_LABEL_HEIGHT = 24;

const threadSearchResultId = (index: number) => `sidebar-thread-search-result-${index}`;

// Continuations that outlive a render read the open thread from the router.
function readRouteThreadKey(router: AnyRouter): string | null {
  const target = resolveThreadRouteTarget(router.state.matches.at(-1)?.params ?? {});
  const draft =
    target?.kind === "draft"
      ? useComposerDraftStore.getState().getDraftSession(target.draftId)
      : null;
  const ref = resolveActiveThreadRouteRef(target, draft);
  return ref === null ? null : scopedThreadKey(ref);
}

export default function Sidebar({ routeReveal }: { routeReveal: SidebarRouteReveal }) {
  const gt = useGT();
  const messages = useMessages();
  const { teams, scope: teamScope } = useSidebarTeamScope();
  const teamHasNoEnvironment = teamScope.team !== null && !teamScope.team.onDevice;
  const {
    primaryResolution: chatPrimaryResolution,
    candidates: chatEnvironmentCandidates,
    resolveDestination: resolveChatDestination,
    lastKnownOfferChat,
    selectableEnvironments: chatSelectableEnvironments,
    showEnvironmentBadge: showChatEnvironmentBadge,
    configuredPrimaryChatEnvironmentId,
    setPrimaryChatEnvironmentId,
  } = useChatEnvironments(null, teamScope);
  const [chatOfflinePrompt, setChatOfflinePrompt] = useState<{
    readonly primaryId: EnvironmentId | null;
    readonly preference: EnvironmentId | null;
    readonly chosenId: EnvironmentId | null;
  } | null>(null);
  const {
    projects,
    serverConfigs,
    projectGroups,
    environmentLabelById,
    providerEntriesByEnvironment,
    projectByKey,
    projectDisplayNameByKey,
    projectGroupByScopeKey,
    projectScopeItems: lookupProjectScopeItems,
  } = useSidebarLookups(teamScope);
  const delegatedUnderParent = useDelegatedUnderParent();
  const router = useRouter();
  const { isMobile, setOpenMobile } = useSidebar();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const confirmThreadDelete = useClientSettings((s) => s.confirmThreadDelete);
  const confirmThreadArchive = useClientSettings((s) => s.confirmThreadArchive);
  const timestampFormat = useClientSettings((s) => s.timestampFormat);
  const projectGroupingSettings = useClientSettings(selectProjectGroupingSettings);
  const {
    settleThread,
    unsettleThread,
    snoozeThread,
    unsnoozeThread,
    pinThread,
    unpinThread,
    confirmAndUnpinThread,
    setThreadAutoSettle,
    turnThreadIntoProject,
    reorderPinnedThread,
    reorderActiveThread,
    markThreadUnread,
    archiveThread,
    discardDraft,
    deleteThread,
  } = useThreadActions();
  const updateThreadMetadata = useOrchestrationCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  const regenerateThreadTitle = useOrchestrationCommand(threadEnvironment.regenerateTitle, {
    reportFailure: false,
  });
  const { copyToClipboard: copyPathToClipboard } = useCopyToClipboard<{ path: string }>({
    onError: (error) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt("Failed to copy path"),
          description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
        }),
      );
    },
  });
  const { copyToClipboard: copyBranchToClipboard } = useCopyToClipboard<{ branch: string }>({
    target: {
      target: "branch name",
      unavailableMessage: msg("Clipboard API is unavailable while copying branch name."),
      failureMessage: msg("Failed to copy branch name to the clipboard."),
    },
    onError: (error) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt("Failed to copy branch"),
          description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
        }),
      );
    },
  });
  const { copyToClipboard: copyThreadIdToClipboard } = useCopyToClipboard<{ threadId: ThreadId }>({
    onError: (error) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt("Failed to copy thread ID"),
          description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
        }),
      );
    },
  });
  const boringSidebarEnabled = useClientSettings((settings) => settings.boringSidebarEnabled);
  const folderRowsMultiline = useClientSettings((settings) => settings.boringSidebarMultilineRows);
  const sidebarGroupsEnabled = useClientSettings((settings) => settings.sidebarGroupsEnabled);
  const sidebarGroupList = useClientSettings((settings) => settings.sidebarGroups);
  const sidebarGroupAssignments = useClientSettings((settings) => settings.sidebarGroupAssignments);
  const sidebarGroupsState: SidebarGroupsState = {
    groups: sidebarGroupList,
    assignments: sidebarGroupAssignments,
    ...(sidebarGroupsEnabled && sidebarGroupList.length > 0
      ? {
          projectKeysByRef: indexSidebarGroupProjects(
            projectGroups.map(({ projectKey, memberProjectRefs }) => ({
              key: projectKey,
              memberProjectRefs,
            })),
          ),
        }
      : {}),
  };
  const listedSidebarGroups = sidebarGroupsActive(sidebarGroupsEnabled, sidebarGroupsState)
    ? sidebarGroupsState
    : null;
  const [storedFocusedGroupId, setPersistedFocusedGroupId] = useLocalStorage(
    FOCUSED_SIDEBAR_GROUP_KEY,
    null,
    FOCUSED_SIDEBAR_GROUP_SCHEMA,
  );
  // Turning groups off, or deleting the focused group, leaves no focus.
  const chosenFocusedGroupId = resolveSidebarGroupFocus(listedSidebarGroups, storedFocusedGroupId);
  const newThreadContext = useHandleNewThread();
  // Row callbacks capture only the handler; the rest of the context changes with the route.
  const startThread = useStartThread();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const clearSelection = useThreadSelectionStore((s) => s.clearSelection);
  const setSelectionAnchor = useThreadSelectionStore((s) => s.setAnchor);
  const toggleThreadSelection = useThreadSelectionStore((s) => s.toggleThread);
  const rangeSelectTo = useThreadSelectionStore((s) => s.rangeSelectTo);
  const acknowledgeWoke = useAcknowledgeThreadWoke();
  // A Settings or Usage modal keeps the thread behind it current.
  const routeTarget = useShownThreadRouteTarget().shownTarget;
  const routeDraftThread = useComposerDraftStore((store) =>
    routeTarget?.kind === "draft" ? store.getDraftSession(routeTarget.draftId) : null,
  );
  const routeDraftRedirect = useComposerDraftStore((store) =>
    routeTarget?.kind === "draft" ? store.getPromotedDraftRedirect(routeTarget.draftId) : null,
  );
  const environmentMachineById = useEnvironmentMachines();
  const projectGroupsRef = useRef(projectGroups);
  const { environmentChoices, chosenEnvironmentId, savedEnvironmentMissing } =
    useSidebarEnvironmentFilter(teamScope);
  const setPersistedEnvironmentId = useUiStateStore((store) => store.setSidebarEnvironmentId);
  const setPersistedProjectScopeKeys = useUiStateStore((store) => store.setSidebarProjectScopeKeys);
  const [projectScopeMenuState, dispatchProjectScopeMenu] = useReducer(
    reduceSidebarProjectScopeMenuState,
    { open: false, query: "" },
  );
  const projectScopeFilter = useComboboxFilter();
  const allProjectSnapshotsReady = useAllEnvironmentProjectSnapshotsReady();
  const allProjectConfigsReady = useAtomValue(environmentProjects.projectConfigsReadyAtom);
  // Safari may click after Ctrl+click opens settings; suppress that selection until the picker reopens.
  const suppressNextScopeChangeRef = useRef(false);
  const highlightedProjectScopeKeyRef = useRef<string | null>(null);
  const projectScopeSearchRef = useRef<HTMLInputElement>(null);
  // Hold dropped rows until server placement is confirmed; block another pickup from replacing the hold.
  const [optimisticDrop, setOptimisticDrop] = useState<SidebarOptimisticDrop | null>(null);
  const threadSearchInputRef = useRef<HTMLInputElement>(null);
  const [threadSearchQuery, setThreadSearchQuery] = useState("");
  const [searchHighlightKey, setSearchHighlightKey] = useState<string | null>(null);
  const teamShareIds = useTeamShareIds();
  const connectedEnvironmentIds = useConnectedEnvironmentIds();
  const queuePendingFileDrop = useSidebarPendingFileDropStore((s) => s.queuePendingFileDrop);
  const clearPendingFileDrop = useSidebarPendingFileDropStore((s) => s.clearPendingFileDrop);
  const [renamingThreadRef, setRenamingThreadRef] = useState<ScopedThreadRef | null>(null);
  const canOperateRenamingThread = useEnvironmentScope(
    renamingThreadRef?.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  // Losing operate access cancels the rename without committing the title, so
  // the editor does not return and take focus when access comes back.
  if (renamingThreadRef !== null && !canOperateRenamingThread) setRenamingThreadRef(null);
  const renamingThreadKey =
    renamingThreadRef !== null && canOperateRenamingThread
      ? scopedThreadKey(renamingThreadRef)
      : null;
  const [renamingTitle, setRenamingTitle] = useState("");
  const renamingOriginalTitleRef = useRef("");
  const settlingThreadKeysRef = useRef(new Set<string>());
  const threadListRef = useRef<HTMLUListElement | null>(null);
  const searchResultsListRef = useRef<HTMLUListElement | null>(null);
  const sidebarContentRef = useRef<HTMLDivElement | null>(null);
  const dragLabelOffsetRef = useRef(0);
  const listMotionRef = useRef<ReturnType<typeof createSidebarListMotion> | null>(null);
  const shiftGuardRef = useRef<ReturnType<typeof createSidebarShiftGuard> | null>(null);
  const [dragState, setDragState] = useState<{
    readonly activeKey: string;
    readonly activeSection: SidebarSection;
    readonly occurredAt: string;
    readonly activationY: number | null;
    readonly targetSection: SidebarSection | null;
    readonly contextDrag: boolean;
  } | null>(null);
  const dragSensorRef = useRef<SidebarPointerSensor | null>(null);
  const contextDragKeyRef = useRef<string | null>(null);
  const dragScrollRef = useRef<{ readonly viewport: Element; readonly top: number } | null>(null);
  const [actionSweep, setActionSweep] = useState<{
    action: SidebarSweepAction;
    keys: ReadonlySet<string>;
  } | null>(null);
  const snoozingThreadKeysRef = useRef(new Set<string>());
  const removeFromSelection = useThreadSelectionStore((s) => s.removeFromSelection);
  const openAddProjectCommandPalette = () => openCommandPalette({ open: "add-project" });
  const routeThreadRef = resolveActiveThreadRouteRef(
    routeTarget,
    routeDraftThread,
    routeDraftRedirect,
  );
  const routeThreadKey = routeThreadRef ? scopedThreadKey(routeThreadRef) : null;
  const routeDraftIdForRows = routeTarget?.kind === "draft" ? routeTarget.draftId : null;

  // A selection made under one scope can hold threads the next scope hides.
  // The viewport outlives the scope and does not anchor, so a new list starts at the top.
  const setProjectScopeKeys = (keys: readonly string[]) => {
    clearSelection();
    keepSidebarFilters(routeReveal, routeRowThreadKey);
    setPersistedProjectScopeKeys(keys);
    scrollSidebarToTop(sidebarContentRef.current);
  };
  const setEnvironmentFilter = (environmentId: EnvironmentId | null) => {
    clearSelection();
    keepSidebarFilters(routeReveal, routeRowThreadKey);
    setPersistedEnvironmentId(environmentId);
    scrollSidebarToTop(sidebarContentRef.current);
  };
  const setTeam = (teamId: string | null) => {
    clearSelection();
    keepSidebarFilters(routeReveal, routeRowThreadKey);
    chooseSidebarTeam(teamId);
    scrollSidebarToTop(sidebarContentRef.current);
  };
  // The layout effect on the focused group clears the selection and scrolls.
  const setFocusedGroupId = (groupId: string | null) => {
    keepSidebarFilters(routeReveal, routeRowThreadKey);
    setPersistedFocusedGroupId(groupId);
  };
  const threads = useQuietThreadShells();
  const promotingDraftThreadKeys = usePromotingDraftThreadKeys();
  const scopedThreads = inTeamScope(teamScope, threads);
  const listedThreads =
    promotingDraftThreadKeys.length === 0
      ? scopedThreads
      : scopedThreads.map((thread) =>
          promotingDraftThreadKeys.includes(threadShellKey(thread))
            ? asLaunchingThread(thread)
            : thread,
        );
  const connectedEnvironmentIdSet = new Set(connectedEnvironmentIds);
  const chatClassificationContext: ChatThreadClassificationContext = {
    projectByKey,
    serverConfigByEnvironmentId: serverConfigs,
    connectedEnvironmentIds: connectedEnvironmentIdSet,
    lastKnownOfferChatByEnvironmentId: lastKnownOfferChat,
  };
  const listedRoute =
    routeThreadRef !== null && (routeTarget?.kind === "server" || routeDraftThread === null)
      ? resolveSidebarModeForListedThread(routeThreadRef, threads, chatClassificationContext)
      : null;
  const routeModeResolution =
    listedRoute ??
    (routeDraftThread !== null &&
    routeDraftIdForRows !== null &&
    projectByKey.has(`${routeDraftThread.environmentId}:${routeDraftThread.projectId}`)
      ? {
          routeKey: `draft:${routeDraftIdForRows}`,
          expectedMode: isDraftInSidebarMode(routeDraftThread, "chat", chatClassificationContext)
            ? ("chat" as const)
            : ("code" as const),
        }
      : null);
  const sidebarMode = useSyncSidebarModeForRoute(routeModeResolution);
  const isChatMode = sidebarMode === "chat";
  // A scope whose project is gone reads as all projects once every snapshot has
  // loaded. The stored keys are left alone, so the scope returns with its project.
  // An archived project's scope reads as all projects, matching the menu.
  const persistedProjectScopeKeys = useUiStateStore((store) =>
    isChatMode ? EMPTY_STRING_ARRAY : store.sidebarProjectScopeKeys,
  );
  const openProjectGroups = pickableProjectGroups(projectGroups);
  const archivedProjectKeys = new Set(
    projectGroups.filter((project) => project.archived).map((project) => project.projectKey),
  );
  const chosenProjectScopeKeys = resolveSidebarProjectScopeKeys({
    groups: projectGroups,
    keys: persistedProjectScopeKeys,
    settings: projectGroupingSettings,
    canClearMissingScope: allProjectSnapshotsReady && allProjectConfigsReady,
  }).filter((key) => !archivedProjectKeys.has(key));
  const chosenProjectGroups = openProjectGroups.filter((project) =>
    chosenProjectScopeKeys.includes(project.projectKey),
  );
  // A project without a checkout on the chosen environment is not a choice there, so its scope
  // reads as all projects. The stored keys are left alone and return with All environments.
  const scopedGroupsOn = (environmentId: EnvironmentId | null) =>
    projectGroupsOnEnvironment(chosenProjectGroups, environmentId, chatClassificationContext);
  const scopedProjectKeysOn = (environmentId: EnvironmentId | null) => {
    const refs = scopedGroupsOn(environmentId).flatMap((project) => project.memberProjectRefs);
    return refs.length === 0
      ? null
      : new Set(refs.map((ref) => `${ref.environmentId}:${ref.projectId}`));
  };
  const chatPrimaryId = chatPrimaryResolution.primary?.environmentId ?? null;
  const chosenPromptTarget = chatEnvironmentCandidates.find(
    (candidate) => candidate.environmentId === chatOfflinePrompt?.chosenId,
  );
  const livePrompt =
    isChatMode &&
    chatOfflinePrompt !== null &&
    chatOfflinePrompt.preference === configuredPrimaryChatEnvironmentId &&
    chatOfflinePrompt.primaryId === chatPrimaryId
      ? chatOfflinePrompt.chosenId === null
        ? chatPrimaryResolution
        : chosenPromptTarget
          ? resolveChatDestination(chosenPromptTarget)
          : null
      : null;
  const unavailableChatDestination = livePrompt?.status === "ready" ? null : livePrompt;
  if (chatOfflinePrompt !== null && unavailableChatDestination === null) setChatOfflinePrompt(null);

  const codeListedThreads = isChatMode
    ? EMPTY_THREADS
    : listedThreads.filter((thread) => isCodeViewThread(thread, chatClassificationContext));
  const routeRowThreadKey =
    routeThreadRef === null
      ? null
      : (listedRoute?.listedThreadKey ??
        scopedThreadKey(resolveListedAncestorThreadRef(routeThreadRef, threads)));
  const isSearchingThreads = threadSearchQuery.trim().length > 0;
  // The open draft's first send names its thread in place; a finalized draft reached by
  // navigation resolves through its redirect instead, and still reveals.
  const routeKeyInPlace = routeDraftThread?.promotedTo != null;

  // History, search, the palette and links can open a thread the filters hide or the list
  // scrolled away; a remount starts at the top, so each mount scrolls to the open
  // thread once. Render decides the widening, so the first frame of the new route
  // already lists the row; the active row's ref callback scrolls to it.
  const routeOpensChat = isChatMode || routeModeResolution?.expectedMode === "chat";
  const openRequest = useThreadOpenRequest(routeThreadKey);
  const {
    widensScope: revealWidensScope,
    widensEnvironment,
    endsFocus,
  } = resolveSidebarRouteReveal({
    reveal: routeReveal,
    routeKey: routeRowThreadKey,
    routeIdentity:
      routeThreadKey === null && routeDraftThread === null
        ? null
        : JSON.stringify([routeThreadKey, routeRowThreadKey, routeModeResolution?.expectedMode]),
    routeKeyInPlace,
    openRequest,
    isSearching: isSearchingThreads,
    scopedProjectKeysOn:
      routeModeResolution?.expectedMode === "chat" ? () => null : scopedProjectKeysOn,
    selectedEnvironmentId: routeOpensChat ? null : chosenEnvironmentId,
    savedEnvironmentMissing: !routeOpensChat && savedEnvironmentMissing,
    delegatedUnderParent,
    inFocus:
      routeOpensChat || listedSidebarGroups === null || chosenFocusedGroupId === null
        ? null
        : (thread) => sidebarThreadInGroup(listedSidebarGroups, thread, chosenFocusedGroupId),
    findThread: (key) => threads.find((candidate) => threadShellKey(candidate) === key),
  });
  const focusedGroupId = endsFocus ? null : chosenFocusedGroupId;
  const focusedGroupName =
    focusedGroupId === null
      ? null
      : focusedGroupId === SIDEBAR_UNGROUPED_ID
        ? gt("Ungrouped")
        : (sidebarGroupList.find((group) => group.id === focusedGroupId)?.name ?? null);
  // Chat lists its own environments and ignores Code's filters.
  const selectedEnvironmentId = isChatMode || widensEnvironment ? null : chosenEnvironmentId;
  const selectedEnvironment =
    environmentChoices.find((choice) => choice.environmentId === selectedEnvironmentId) ?? null;
  const scopeGroups = projectGroupsOnEnvironment(
    openProjectGroups,
    selectedEnvironmentId,
    chatClassificationContext,
  );
  const scopeGroupKeys = new Set(scopeGroups.map((group) => group.projectKey));
  const scopedProjectGroups = revealWidensScope ? [] : scopedGroupsOn(selectedEnvironmentId);
  const projectScopeKeys = revealWidensScope
    ? []
    : selectedEnvironmentId === null
      ? chosenProjectScopeKeys
      : scopedProjectGroups.map((project) => project.projectKey);
  const filterKey =
    projectScopeKeys.length === 0 && selectedEnvironmentId === null && teamScope.team === null
      ? null
      : JSON.stringify([selectedEnvironmentId, projectScopeKeys, teamScope.team?.id]);
  const toggleProjectScopeKey = (key: string) =>
    setProjectScopeKeys(
      projectScopeKeys.includes(key)
        ? projectScopeKeys.filter((candidate) => candidate !== key)
        : [...projectScopeKeys, key],
    );
  // The widened filters outlive the reveal, so they are written back to the persisted
  // ones. Route changes arrive from history, links and the palette, and only this
  // component holds the project groups that decide a widening, so no single
  // navigation handler can make the write.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- writes a route reveal's widened filters back to the persisted sidebar filters and clears selection
  useEffect(() => {
    if (!revealWidensScope && !widensEnvironment && !endsFocus) return;
    clearSelection();
    if (revealWidensScope) setPersistedProjectScopeKeys([]);
    if (widensEnvironment) setPersistedEnvironmentId(null);
    if (endsFocus) setPersistedFocusedGroupId(null);
  }, [
    clearSelection,
    endsFocus,
    revealWidensScope,
    setPersistedEnvironmentId,
    setPersistedFocusedGroupId,
    setPersistedProjectScopeKeys,
    widensEnvironment,
  ]);
  const revealActiveRow = useActiveRowReveal(routeReveal, openRequest);
  const showProjectEnvironments = projectGroupsSpanEnvironments(projectGroups);
  const scratchMachineLabelFor = (
    thread: Pick<SidebarThreadSummary, "environmentId" | "projectId">,
  ) => {
    if (!showProjectEnvironments) return null;
    const project = projectByKey.get(`${thread.environmentId}:${thread.projectId}`);
    if (
      !project ||
      !isScratchProject(project, serverConfigs.get(thread.environmentId)?.scratchWorkspaceRoot)
    ) {
      return null;
    }
    return environmentLabelById.get(thread.environmentId) ?? null;
  };
  // Pinning from a row keeps rows in place while the menu is open.
  const projectScopeItems = useOrderWhileOpen(
    lookupProjectScopeItems.filter(
      (item) => item.value === "all" || scopeGroupKeys.has(item.value),
    ),
    (item) => item.value,
    projectScopeMenuState.open,
  );
  const selectedProjectScopeItem =
    projectScopeKeys.length > 1
      ? null
      : (projectScopeItems.find((item) => item.value === (projectScopeKeys[0] ?? "all")) ??
        projectScopeItems[0]!);
  const filteredProjectScopeItems = filterSidebarProjectScopeItems({
    items: projectScopeItems,
    query: projectScopeMenuState.query,
    matches: (item, query) =>
      projectScopeFilter.contains(item, query, (candidate) => candidate.label),
  });
  const scopedProjectRefs = scopedProjectGroups.flatMap((project) => project.memberProjectRefs);
  const scopedProjectKeys = revealWidensScope ? null : scopedProjectKeysOn(selectedEnvironmentId);
  const effectiveDraftScopeKeys = isChatMode ? null : scopedProjectKeys;
  const draftMatchesSidebar = (draft: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
  }) =>
    teamScope.includes(draft.environmentId) &&
    (selectedEnvironmentId === null || draft.environmentId === selectedEnvironmentId) &&
    isDraftInSidebarMode(draft, sidebarMode, chatClassificationContext) &&
    (isChatMode ||
      isSearchingThreads ||
      focusedGroupId === null ||
      listedSidebarGroups === null ||
      sidebarThreadInGroup(
        listedSidebarGroups,
        { environmentId: draft.environmentId, projectId: draft.projectId },
        focusedGroupId,
      ));
  const threadSearchInput = buildThreadListSearchInput({
    mode: sidebarMode,
    query: threadSearchQuery,
    selectedEnvironmentId,
    selectedProjectRefs: scopedProjectRefs.length === 0 ? null : scopedProjectRefs,
    projects,
    context: {
      ...chatClassificationContext,
      connectedEnvironmentIds: new Set(connectedEnvironmentIds.filter(teamScope.includes)),
    },
  });
  const threadSearch = useThreadSearch(
    threadSearchInput.environmentIds,
    threadSearchQuery,
    threadSearchInput.scope,
  );
  const visibleDraftSessionCount = useComposerDraftStore((store) => {
    let count = 0;
    for (const [draftKey, session] of Object.entries(store.draftThreadsByThreadKey)) {
      if (session.promotedTo != null) {
        continue;
      }
      if (!composerDraftHasUserContent(store.draftsByThreadKey[draftKey])) {
        continue;
      }
      if (!draftMatchesSidebar(session)) {
        continue;
      }
      if (
        effectiveDraftScopeKeys !== null &&
        !effectiveDraftScopeKeys.has(`${session.environmentId}:${session.projectId}`)
      ) {
        continue;
      }
      count += 1;
    }
    return count;
  });

  const openProjectSettings = useStableCallback(
    (projectGroup: SidebarProjectSnapshot, projectRef?: ScopedProjectRef) => {
      if (isMobile) {
        setOpenMobile(false);
      }
      if (projectRef) {
        void router.navigate({
          to: "/settings/projects",
          search: getSidebarProjectSettingsSearch(
            projectGroup,
            projectGroupingSettings,
            projects,
            projectRef,
          ),
        });
        return;
      }
      void router.navigate({
        to: "/projects/$projectKey",
        params: {
          projectKey: getSidebarProjectSettingsKey(projectGroup, projectGroupingSettings, projects),
        },
      });
    },
  );
  const {
    canPinProjectGroup: canPinProject,
    setProjectGroupPinned,
    toggleProjectGroupPin,
  } = useProjectPin();
  const handleProjectSettings = useStableCallback(
    (
      event: ReactMouseEvent<HTMLElement> | ReactKeyboardEvent<HTMLInputElement>,
      projectGroup: SidebarProjectSnapshot,
    ) => {
      event.preventDefault();
      event.stopPropagation();
      suppressNextScopeChangeRef.current = true;
      dispatchProjectScopeMenu({ type: "project-settings-opened" });
      openProjectSettings(projectGroup);
    },
  );
  const startThreadInProjectFolder = useStableCallback((group: SidebarProjectSnapshot) => {
    if (isMobile) setOpenMobile(false);
    const target = sidebarProjectOnEnvironment(group, selectedEnvironmentId);
    void startThread({
      mode: "code",
      code: { projectRef: scopeProjectRef(target.environmentId, target.id) },
    });
  });
  const previousFocus = useRef(focusedGroupId);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reset selection and viewport even when another surface deletes the focused group
  useLayoutEffect(() => {
    if (previousFocus.current === focusedGroupId) return;
    previousFocus.current = focusedGroupId;
    clearSelection();
    // Opening a thread that ends focus has just scrolled to its row.
    if (!endsFocus) scrollSidebarToTop(sidebarContentRef.current);
  }, [clearSelection, endsFocus, focusedGroupId]);
  const handleSidebarGroupContextMenu = useStableCallback(
    (group: SidebarGroupRecord, position: { x: number; y: number }, source: ContextMenuSource) => {
      const api = readLocalApi();
      if (!api) return;
      void (async () => {
        const clicked = await settlePromise(() =>
          api.contextMenu.show(
            buildSidebarGroupMenuItems({
              groupId: group.id,
              focused: focusedGroupId === group.id,
              labels: {
                focus: gt("Focus group"),
                "exit-focus": gt("Unfocus"),
                rename: gt("Rename group"),
                delete: gt("Delete group"),
              },
            }),
            position,
            source,
          ),
        );
        if (clicked._tag === "Failure") return;
        switch (clicked.value) {
          case "focus":
            setFocusedGroupId(group.id);
            return;
          case "exit-focus":
            setFocusedGroupId(null);
            return;
          case "rename":
            await renameSidebarGroupWithDialog(group);
            return;
          case "delete":
            break;
          default:
            return;
        }
        const confirmed = await settlePromise(() =>
          api.dialogs.confirm(
            [
              gt("Delete group “{name}”?", { name: group.name }),
              gt("Its projects and threads return to Ungrouped."),
            ].join("\n"),
            { variant: "destructive" },
          ),
        );
        if (confirmed._tag === "Failure" || !confirmed.value) return;
        if (focusedGroupId === group.id) setFocusedGroupId(null);
        await updateSidebarGroups((state) => deleteSidebarGroup(state, group.id));
      })();
    },
  );
  const { readProjectGroupSnooze, snoozeProjects, wakeProjects } = useProjectSnooze();
  const handleProjectFolderContextMenu = useStableCallback(
    (
      group: SidebarProjectSnapshot,
      position: { x: number; y: number },
      source: ContextMenuSource,
    ) => {
      const api = readLocalApi();
      if (!api) return;
      void (async () => {
        const target = sidebarProjectOnEnvironment(group, selectedEnvironmentId);
        const snooze = readProjectGroupSnooze(target.memberProjects, new Date().toISOString());
        const presets = resolveSnoozePresets(
          new Date(),
          timestampFormat,
          target.environmentId,
          messages,
        );
        const clicked = await settlePromise(() =>
          api.contextMenu.show(
            [
              { id: "new-thread", label: gt("New thread") },
              { id: "copy-path", label: gt("Copy path") },
              ...(canPinProject(group)
                ? [
                    group.pinned
                      ? { id: "unpin", label: gt("Unpin project"), icon: "pin-off" }
                      : { id: "pin", label: gt("Pin project"), icon: "pin" },
                  ]
                : []),
              ...(snooze.wakeable.length > 0
                ? [{ id: "wake-project", label: gt("Wake project"), icon: "clock" }]
                : []),
              ...(snooze.canSnooze && snooze.partialTotal !== null
                ? [
                    {
                      id: "snooze-project",
                      label: gt("Snooze project"),
                      icon: "clock",
                      children: [
                        ...presets.map((preset) => ({
                          id: `snooze:${preset.id}`,
                          label: preset.label,
                          detail: preset.whenLabel,
                        })),
                        { id: "snooze:custom", label: gt("Custom…"), separatorBefore: true },
                      ],
                    },
                  ]
                : []),
              { id: "project-settings", label: gt("Project settings"), icon: "settings" },
              ...(sidebarGroupsEnabled
                ? [
                    buildMoveToGroupMenuItem({
                      prefix: PROJECT_GROUP_MENU,
                      label: gt("Move to Group"),
                      ungroupedLabel: gt("Ungrouped"),
                      newGroupLabel: gt("New Group…"),
                      groups: sidebarGroupList,
                      currentGroupId: resolveSidebarProjectGroupId(
                        sidebarGroupsState,
                        group.memberProjectRefs,
                      ),
                    }),
                  ]
                : []),
            ],
            position,
            source,
          ),
        );
        if (clicked._tag === "Failure") return;
        if (clicked.value === "wake-project") {
          await wakeProjects(snooze.wakeable);
          return;
        }
        if (clicked.value?.startsWith("snooze:")) {
          const preset =
            clicked.value === "snooze:custom"
              ? await requestCustomSnooze("project")
              : pickSnoozePreset(
                  presets,
                  clicked.value.slice("snooze:".length),
                  timestampFormat,
                  target.environmentId,
                  messages,
                  gt("Could not snooze project"),
                );
          if (preset) await snoozeProjects(snooze.snoozable, preset.snoozedUntil);
          return;
        }
        const groupTarget =
          clicked.value === null
            ? null
            : parseMoveToGroupSelection(PROJECT_GROUP_MENU, clicked.value);
        if (groupTarget) {
          void applyMoveToGroup(groupTarget, (state, groupId) =>
            assignSidebarProjects(state, group.memberProjectRefs, groupId, group.projectKey),
          );
          return;
        }
        switch (clicked.value) {
          case "new-thread":
            startThreadInProjectFolder(group);
            return;
          case "copy-path": {
            const path = sidebarProjectOnEnvironment(group, selectedEnvironmentId).workspaceRoot;
            copyPathToClipboard(path, { path });
            return;
          }
          case "pin":
          case "unpin":
            setProjectGroupPinned(group, clicked.value === "pin");
            return;
          case "project-settings":
            openProjectSettings(group);
            return;
        }
      })();
    },
  );
  const handleProjectScopeContextMenu = (
    event: ReactMouseEvent<HTMLElement> | ReactKeyboardEvent<HTMLInputElement>,
    project: SidebarProjectSnapshot,
  ) => {
    event.preventDefault();
    event.stopPropagation();
    suppressNextScopeChangeRef.current = true;
    dispatchProjectScopeMenu({ type: "open-changed", open: false });
    if ("clientX" in event) {
      handleProjectFolderContextMenu(
        project,
        { x: event.clientX, y: event.clientY },
        contextMenuSourceOf(event),
      );
    } else {
      const { left, bottom } = event.currentTarget.getBoundingClientRect();
      handleProjectFolderContextMenu(project, { x: left, y: bottom }, "keyboard");
    }
  };

  const codeOlderSettledScopes = isChatMode
    ? EMPTY_OLDER_SETTLED_SCOPES
    : buildModeOlderSettledScopes({
        mode: "code",
        environmentIds: [...serverConfigs.keys()].filter(
          (id) =>
            teamScope.includes(id) &&
            (selectedEnvironmentId === null || id === selectedEnvironmentId),
        ),
        projects,
        selectedProjectKeys: scopedProjectKeys,
        context: chatClassificationContext,
      });
  const chatOlderSettledScopes = !isChatMode
    ? EMPTY_OLDER_SETTLED_SCOPES
    : buildModeOlderSettledScopes({
        mode: "chat",
        environmentIds: [...serverConfigs.keys()].filter(teamScope.includes),
        projects,
        context: chatClassificationContext,
      });

  const {
    workingShelfEnabled,
    pinnedThreads,
    draggableThreadKeys,
    activeReorderableThreadKeys,
    activeThreads,
    workingThreads,
    snoozedThreads,
    settledThreads,
    snoozeNow,
    searchableThreads,
    settledVisibleCount,
    settledCount,
    olderSettledShelf,
    hiddenSettledCount,
    settledHistory,
    showMoreSettled,
    settledShelfExpanded,
    toggleSettledShelf,
    snoozedShelfExpanded,
    toggleSnoozedShelf,
    workingShelfExpanded,
    toggleWorkingShelf,
    projectFolders,
    toggleProjectFolder,
    renderedSettledThreads,
    visibleSnoozedThreads,
    visibleWorkingThreads,
    orderedThreadKeys,
    threadByKey,
    settledThreadKeys,
    snoozedThreadKeys,
    sectionByThreadKey,
    pinnedKeys,
    activeKeys,
    pinnedKeysById,
    activeKeysById,
    groupSections,
    groupedThreadKeys,
    toggleGroup,
  } = useSidebarThreads({
    projectByKey,
    enabled: !isChatMode,
    filterKey,
    environmentId: selectedEnvironmentId,
    scopedProjectKeys,
    olderSettledScopes: codeOlderSettledScopes,
    serverConfigs,
    writableEnvironmentIds: connectedEnvironmentIds.filter((id) => !teamShareIds.has(id)),
    optimisticDrop,
    threads: codeListedThreads,
    delegatedUnderParent,
    routeRowThreadKey,
    folderGroups: boringSidebarEnabled
      ? scopedProjectGroups.length === 0
        ? // An archived project keeps a folder for its active threads, below the rest.
          [
            ...scopeGroups,
            ...projectGroups.filter(
              (project) =>
                !scopeGroupKeys.has(project.projectKey) &&
                (selectedEnvironmentId === null ||
                  project.memberProjects.some(
                    (member) => member.environmentId === selectedEnvironmentId,
                  )),
            ),
          ]
        : scopedProjectGroups
      : null,
    keepEmptyFolders: (group) =>
      (scopedProjectGroups.length > 0 || (group.pinned && scopeGroupKeys.has(group.projectKey))) &&
      // A project that sits in a sidebar group keeps its empty folder there instead.
      !(
        listedSidebarGroups !== null &&
        typeof resolveSidebarProjectGroupId(listedSidebarGroups, group.memberProjectRefs) ===
          "string"
      ),
    sidebarGroups: listedSidebarGroups,
    focusedGroupId: isChatMode ? null : focusedGroupId,
  });

  const snoozedProjects = snoozedSidebarProjects(
    scopedProjectGroups.length ? scopedProjectGroups : projectGroups,
    {
      environmentId: selectedEnvironmentId,
      groups: listedSidebarGroups,
      focusedId: focusedGroupId,
      now: snoozeNow,
    },
  );
  const shelfCount = snoozedThreads.length + snoozedProjects.length;
  const chatSidebar = useChatSidebarThreads({
    enabled: isChatMode,
    threads: listedThreads,
    context: chatClassificationContext,
    delegatedUnderParent,
    olderSettledScopes: chatOlderSettledScopes,
  });
  const activeSearchableThreads = isChatMode ? chatSidebar.chatThreads : searchableThreads;
  const activeOrderedThreadKeys = isChatMode ? chatSidebar.orderedThreadKeys : orderedThreadKeys;
  const activeThreadByKey = isChatMode ? chatSidebar.threadByKey : threadByKey;
  const activeSettledThreadKeys = isChatMode ? chatSidebar.settledThreadKeys : settledThreadKeys;
  const activeSnoozedThreadKeys = isChatMode ? chatSidebar.snoozedThreadKeys : snoozedThreadKeys;
  const activeSectionByThreadKey = isChatMode ? chatSidebar.sectionByThreadKey : sectionByThreadKey;
  const activeSnoozeNow = isChatMode ? chatSidebar.snoozeNow : snoozeNow;

  // Ranked across environments as the palette ranks them, so one
  // environment's list does not sit above another's better matches; rows
  // already shown keep their places while slower environments answer.
  const threadByMatchKey =
    threadSearch.matches.length === 0
      ? null
      : new Map(
          activeSearchableThreads.map((thread) => [
            threadSearchMatchKey({ environmentId: thread.environmentId, threadId: thread.id }),
            thread,
          ]),
        );
  const rankedServerMatches =
    threadByMatchKey === null
      ? []
      : rankMessageMatches(
          threadSearch.matches,
          (match) => {
            const thread = threadByMatchKey.get(threadSearchMatchKey(match));
            return thread ? threadSearchSubject(thread, null) : undefined;
          },
          foldSearchQuery(threadSearchQuery),
          // oxlint-disable-next-line react/purity -- Recency ranking samples the clock when the search matches change; the compiler recomputes it only then.
          Date.now(),
          // A list filter, as on mobile: a pick would move rows unexplained.
          { picks: false },
        );
  const serverMatchByKey = new Map(
    rankedServerMatches.map((match) => [threadSearchMatchKey(match), match] as const),
  );
  const [shownMessageOrder, setShownMessageOrder] = useState<ShownOrder | null>(null);
  const messageOrder = nextShownOrder(
    shownMessageOrder,
    threadSearch.query,
    [...serverMatchByKey.keys()],
    Number.POSITIVE_INFINITY,
  );
  if (messageOrder !== shownMessageOrder) setShownMessageOrder(messageOrder);
  const { titleMatches: threadTitleResults, contentMatches: threadContentResults } =
    searchSidebarThreads(activeSearchableThreads, threadSearchQuery, new Set(messageOrder.keys));
  const threadSearchResults = [...threadTitleResults, ...threadContentResults];
  // Only rows listed for their messages show one, and open find on it.
  const threadSearchMatchByKey = new Map(
    threadContentResults.flatMap((thread) => {
      const key = threadSearchMatchKey({
        environmentId: thread.environmentId,
        threadId: thread.id,
      });
      const match = serverMatchByKey.get(key);
      return match ? [[key, match] as const] : [];
    }),
  );
  const threadSearchResultKeys = threadSearchResults.map((thread) =>
    scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
  );

  // The highlight follows its thread, so rows that arrive late do not move
  // it under Enter; a new query starts at the top.
  const activeSearchResultIndex = Math.max(
    0,
    searchHighlightKey === null ? 0 : threadSearchResultKeys.indexOf(searchHighlightKey),
  );
  const setActiveSearchResultIndex = (index: number | ((index: number) => number)) =>
    setSearchHighlightKey(
      threadSearchResultKeys[
        typeof index === "function" ? index(activeSearchResultIndex) : index
      ] ?? null,
    );
  const moveSearchHighlight = (step: 1 | -1) => {
    const count = threadSearchResults.length;
    setActiveSearchResultIndex((activeSearchResultIndex + step + count) % count);
  };

  const orderedThreadKeysRef = useRef(activeOrderedThreadKeys);
  // Read changing maps/sets through refs so streamed events preserve row callbacks.
  const threadByKeyRef = useRef(activeThreadByKey);
  const settledThreadKeysRef = useRef(activeSettledThreadKeys);
  const snoozedThreadKeysRef = useRef(activeSnoozedThreadKeys);
  const sectionByThreadKeyRef = useRef(activeSectionByThreadKey);

  const { draftIds, routeDraftComposer } = useSidebarDrafts(
    effectiveDraftScopeKeys,
    routeDraftIdForRows,
    draftMatchesSidebar,
  );
  // Draft rows sit above the threads, so jumps and traversal reach them first.
  // Search hides them, so they drop out while it is open.
  const listedDraftIds = isSearchingThreads ? EMPTY_DRAFT_IDS : draftIds;
  const draftIdByRowKey = new Map<string, DraftId>(listedDraftIds.map((id) => [`draft:${id}`, id]));
  const orderedRowKeys = [...draftIdByRowKey.keys(), ...activeOrderedThreadKeys];
  const routeDraftRowKey = `draft:${routeDraftIdForRows}`;
  const routeRowKey = draftIdByRowKey.has(routeDraftRowKey) ? routeDraftRowKey : routeRowThreadKey;

  const jumpLabelByKey = (() => {
    const mapping = new Map<string, string>();
    for (const [index, rowKey] of orderedRowKeys.entries()) {
      const jumpCommand = threadJumpCommandForIndex(index);
      if (!jumpCommand) break;
      const label = shortcutLabelForCommand(keybindings, jumpCommand);
      if (label) mapping.set(rowKey, label);
    }
    return mapping;
  })();

  const navigateToThread = (threadRef: ScopedThreadRef) => {
    if (useThreadSelectionStore.getState().selectedThreadKeys.size > 0) {
      clearSelection();
    }
    setSelectionAnchor(scopedThreadKey(threadRef));
    if (isMobile) {
      setOpenMobile(false);
    }
    requestThreadReveal(threadRef);
    return router.navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(threadRef),
    });
  };

  const handleThreadFileDrop = async (threadRef: ScopedThreadRef, files: File[]) => {
    const dropId = queuePendingFileDrop({ threadRef, files });
    const landedBefore =
      router.buildLocation({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(threadRef),
      }).pathname === router.state.location.pathname;
    if (landedBefore) return;

    try {
      await navigateToThread(threadRef);
      const landed =
        router.buildLocation({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(threadRef),
        }).pathname === router.state.location.pathname;
      if (!landed) clearPendingFileDrop(dropId);
    } catch {
      clearPendingFileDrop(dropId);
    }
  };

  const navigateToDraft = (draftId: DraftId) => {
    clearSelection();
    if (isMobile) {
      setOpenMobile(false);
    }
    // Existing draft: reopen the selected saved composer.
    void router.navigate({ to: "/draft/$draftId", params: { draftId } });
  };

  const clearThreadSearch = () => {
    setThreadSearchQuery("");
    setSearchHighlightKey(null);
  };
  const selectThreadSearchResult = (thread: EnvironmentThreadShell) => {
    const ref = scopeThreadRef(thread.environmentId, thread.id);
    // A row listed for a message match opens find on it, as the palette does.
    const match = threadSearchMatchByKey.get(
      threadSearchMatchKey({ environmentId: thread.environmentId, threadId: thread.id }),
    );
    const query = threadSearch.query;
    clearThreadSearch();
    navigateToThread(ref);
    if (match) openThreadFindOnQuery(scopedThreadKey(ref), findForMessageMatch(match, query));
  };
  const handleThreadSearchKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape" && isSearchingThreads) {
      event.preventDefault();
      event.stopPropagation();
      clearThreadSearch();
      return;
    }
    if (threadSearchResults.length === 0) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      moveSearchHighlight(1);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      moveSearchHighlight(-1);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      const result = threadSearchResults[activeSearchResultIndex];
      if (result) selectThreadSearchResult(result);
    }
  };

  // The ref write stops the compiler memoizing this, and every row receives it.
  const startThreadRename = useStableCallback((threadRef: ScopedThreadRef, title: string) => {
    if (!readEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope)) return;
    setRenamingThreadRef(threadRef);
    setRenamingTitle(title);
    renamingOriginalTitleRef.current = title;
  });
  const cancelThreadRename = () => setRenamingThreadRef(null);
  const commitThreadRename = (threadRef: ScopedThreadRef, title: string) => {
    const originalTitle = renamingOriginalTitleRef.current;
    void (async () => {
      if (!readEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope)) return;
      const trimmed = title.trim();
      setRenamingThreadRef(null);
      if (trimmed.length === 0) {
        toastManager.add({ type: "warning", title: gt("Thread title cannot be empty") });
        return;
      }
      if (trimmed === originalTitle) return;
      const result = await updateThreadMetadata({
        environmentId: threadRef.environmentId,
        input: { threadId: threadRef.threadId, title: trimmed },
      });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt("Failed to rename thread"),
            description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
          }),
        );
      }
    })();
  };

  const readOpensPullRequestsInRightPanel = useStableCallback(() => routeThreadRef !== null);
  const handleThreadClick = (event: ReactMouseEvent, threadRef: ScopedThreadRef) => {
    if (isSidebarNestedLinkClick(event.target)) return;
    const isMac = isMacPlatform(navigator.platform);
    const isModClick = isMac ? event.metaKey : event.ctrlKey;
    const threadKey = scopedThreadKey(threadRef);
    if (isModClick) {
      event.preventDefault();
      toggleThreadSelection(threadKey);
      return;
    }
    if (event.shiftKey) {
      event.preventDefault();
      rangeSelectTo(threadKey, orderedThreadKeysRef.current);
      return;
    }
    if (isTrailingDoubleClick(event.detail)) {
      return;
    }
    navigateToThread(threadRef);
  };

  // Code parks follow the scoped list; useThreadActions advances within Chat.
  const planForwardNavigation = (
    threadKey: string,
    coParkingKeys?: ReadonlySet<string>,
  ): (() => void) | null => {
    if (readRouteThreadKey(router) !== threadKey || getSidebarMode() === "chat") return null;
    const shell = threadByKeyRef.current.get(threadKey);
    const orderedKeys = orderedThreadKeysRef.current;
    const settledKeys = settledThreadKeysRef.current;
    const snoozedKeys = snoozedThreadKeysRef.current;
    const currentIndex = orderedKeys.indexOf(threadKey);
    const nextCardKey =
      currentIndex === -1
        ? null
        : ([...orderedKeys.slice(currentIndex + 1), ...orderedKeys.slice(0, currentIndex)].find(
            (key) => !settledKeys.has(key) && !snoozedKeys.has(key) && !coParkingKeys?.has(key),
          ) ?? null);
    const nextThread = nextCardKey ? threadByKeyRef.current.get(nextCardKey) : null;
    return () => {
      if (getSidebarMode() === "chat") return;
      if (nextThread) navigateToThread(scopeThreadRef(nextThread.environmentId, nextThread.id));
      else if (shell) {
        void startThread({
          mode: "code",
          code: { projectRef: scopeProjectRef(shell.environmentId, shell.projectId) },
        });
      } else void router.navigate({ to: "/" });
    };
  };

  const attemptSettle = (
    threadRef: ScopedThreadRef,
    opts: { coSettlingKeys?: ReadonlySet<string> } = {},
  ) => {
    void (async () => {
      const threadKey = scopedThreadKey(threadRef);
      if (settlingThreadKeysRef.current.has(threadKey)) return;
      settlingThreadKeysRef.current.add(threadKey);
      const navigateAfterSettle = planForwardNavigation(threadKey, opts.coSettlingKeys);
      const result = await settleThread(threadRef, { coParkingKeys: opts.coSettlingKeys });
      settlingThreadKeysRef.current.delete(threadKey);
      if (result._tag === "Failure") {
        if (!isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: gt("Failed to settle thread"),
              description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
            }),
          );
        }
        return;
      }
      if (
        shouldNavigateAfterThreadPark({
          threadKey,
          currentThreadKey: readRouteThreadKey(router),
          action: "settle",
          now: new Date().toISOString(),
          thread: readThreadShell(threadRef),
        })
      ) {
        navigateAfterSettle?.();
      }
    })();
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers this sidebar's settle handler in the module-level settleAndAdvance registry
  useEffect(() => registerSettleAndAdvance(attemptSettle), [attemptSettle]);
  const settleThreads = (threadKeys: readonly string[]) => {
    const coSettlingKeys = new Set(threadKeys);
    for (const threadKey of threadKeys) {
      const thread = threadByKeyRef.current.get(threadKey);
      if (!thread || thread.settledOverride === "settled") continue;
      attemptSettle(scopeThreadRef(thread.environmentId, thread.id), { coSettlingKeys });
    }
  };
  const attemptUnsettle = (threadRef: ScopedThreadRef) => {
    void (async () => {
      const result = await unsettleThread(threadRef);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt("Failed to un-settle thread"),
            description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
          }),
        );
      }
    })();
  };
  const attemptUnsnooze = (threadRef: ScopedThreadRef) => {
    void (async () => {
      const result = await unsnoozeThread(threadRef);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt("Failed to wake thread"),
            description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
          }),
        );
      }
    })();
  };
  const restrictBelowPins: Modifier = (args) =>
    restrictBelowSidebarLabel(args, dragLabelOffsetRef.current);
  const dndModifiers = [
    restrictToVerticalAxis,
    restrictBelowPins,
    restrictToFirstScrollableAncestor,
  ];
  const attachListMotionRef = (node: HTMLUListElement) => {
    threadListRef.current = node;
    const motion = createSidebarListMotion(node);
    listMotionRef.current = motion;
    motion.update(false);
    const shiftGuard = createSidebarShiftGuard(node);
    shiftGuardRef.current = shiftGuard;
    return () => {
      // Search replaces this list while the Sidebar stays mounted, and a drag
      // whose rows are gone can never drop. The compiler memoizes this callback
      // with no deps (it reads only refs), so the cleanup runs only on unmount.
      dragSensorRef.current?.cancel();
      motion.dispose();
      shiftGuard.dispose();
      if (listMotionRef.current === motion) listMotionRef.current = null;
      if (shiftGuardRef.current === shiftGuard) shiftGuardRef.current = null;
      if (threadListRef.current === node) threadListRef.current = null;
    };
  };

  const attachTreeRef = (node: HTMLUListElement) => {
    const detachMotion = attachListMotionRef(node);
    const detachTree = attachSidebarTree(node);
    return () => {
      detachTree?.();
      detachMotion();
    };
  };

  // Folder rows only drag out to the composer; folders own their order, so nothing drops in the list.
  // Grouped rows also only drag out: the group, not a section, places them.
  const isContextDrag =
    projectFolders !== null ||
    dragState?.contextDrag === true ||
    dragState?.activeSection === "working" ||
    (dragState != null && groupedThreadKeys.has(dragState.activeKey));
  const dragTargetSection = isContextDrag ? null : (dragState?.targetSection ?? null);
  const finishThreadDrag = (started: boolean) => {
    dragSensorRef.current = null;
    contextDragKeyRef.current = null;
    dragScrollRef.current = null;
    endThreadContextDrag();
    if (started) {
      listMotionRef.current?.release();
      setDragState(null);
    }
  };
  const attachDragSensor = (sensor: SidebarPointerSensor) => {
    dragSensorRef.current = sensor;
  };
  const cancelThreadDrag = () => {
    dragSensorRef.current?.cancel();
  };
  const contextDragThreads = (): ReadonlyArray<ScopedThreadRef> => {
    const key = contextDragKeyRef.current;
    if (key === null) return [];
    const selected = useThreadSelectionStore.getState().selectedThreadKeys;
    // A selection can outlive a filter change; threads the filters hide stay out of the drop.
    const keys = selected.has(key)
      ? [...selected].filter((other) => other === key || sectionByThreadKeyRef.current.has(other))
      : [key];
    return keys.flatMap((candidate) => {
      const ref = parseScopedThreadKey(candidate);
      return ref ? [ref] : [];
    });
  };
  const pointerOutsideThreadList = (point: { x: number; y: number }) => {
    // Search results replace the thread list, so only one of them is mounted.
    const bounds = (threadListRef.current ?? searchResultsListRef.current)?.getBoundingClientRect();
    return bounds !== undefined && (point.x < bounds.left || point.x > bounds.right);
  };
  // The path out of the list often crosses dnd-kit's edge zone, which autoscrolls the sidebar.
  const restoreDragScroll = () => {
    const scroll = dragScrollRef.current;
    if (scroll && scroll.viewport.scrollTop !== scroll.top) scroll.viewport.scrollTop = scroll.top;
  };
  const moveThreadContextDrag = (point: { x: number; y: number }) => {
    // Search results cannot reorder, so their context preview starts inside the list.
    const contextDrag = searchResultsListRef.current !== null || pointerOutsideThreadList(point);
    setDragState((current) =>
      current === null || current.contextDrag === contextDrag
        ? current
        : { ...current, contextDrag },
    );
    if (!contextDrag) {
      endThreadContextDrag();
      return false;
    }
    restoreDragScroll();
    const threads = contextDragThreads();
    const threadRef = parseScopedThreadKey(contextDragKeyRef.current ?? "");
    const title = (threadRef && readThreadShell(threadRef)?.title.trim()) || gt("Thread");
    moveThreadContextDragGhost(point, { title, count: threads.length });
    return true;
  };
  const dropThreadContextDrag = (point: { x: number; y: number }) => {
    if (!pointerOutsideThreadList(point)) return false;
    restoreDragScroll();
    dropThreadContext(point, contextDragThreads());
    return true;
  };
  // useSensor memoizes options identity; fresh options rebuild DndContext and every sortable row.
  const pointerSensorOptions = {
    distance: SIDEBAR_DRAG_DISTANCE,
    onAttach: attachDragSensor,
    onFinish: finishThreadDrag,
    onMove: moveThreadContextDrag,
    onDrop: dropThreadContextDrag,
  };
  const dndSensors = useSensors(useSensor(SidebarPointerSensor, pointerSensorOptions));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes committed list data to refs read by stable drag and sweep callbacks
  useLayoutEffect(() => {
    projectGroupsRef.current = projectGroups;
    orderedThreadKeysRef.current = activeOrderedThreadKeys;
    threadByKeyRef.current = activeThreadByKey;
    settledThreadKeysRef.current = activeSettledThreadKeys;
    snoozedThreadKeysRef.current = activeSnoozedThreadKeys;
    sectionByThreadKeyRef.current = activeSectionByThreadKey;
  });
  const startActionSweep = useStableCallback(
    (threadRef: ScopedThreadRef, action: SidebarSweepAction, event: PointerEvent) => {
      const originKey = scopedThreadKey(threadRef);
      const originSection = sectionByThreadKeyRef.current.get(originKey);
      const canApply = (key: string) => {
        const thread = threadByKeyRef.current.get(key);
        return (
          thread !== undefined &&
          sectionByThreadKeyRef.current.get(key) === originSection &&
          serverConfigs.has(thread.environmentId)
        );
      };
      let targetKey: string | null = null;
      let sweptKeys: string[] = [];
      const sweepTo = (key: string | null) => {
        if (key === null || key === targetKey) return;
        targetKey = key;
        sweptKeys = resolveSidebarSweepKeys(orderedThreadKeysRef.current, originKey, key, canApply);
        setActionSweep({ action, keys: new Set(sweptKeys) });
      };
      dragSensorRef.current = new SidebarPointerSensor({
        active: originKey,
        event,
        options: {
          distance: SIDEBAR_DRAG_DISTANCE,
          onAttach: () => {},
          onFinish: () => {
            dragSensorRef.current = null;
            setActionSweep(null);
          },
        },
        onPending: () => {},
        onStart: () => sweepTo(originKey),
        onMove: ({ y }) =>
          sweepTo(threadListRef.current && sidebarThreadKeyAtY(threadListRef.current, y)),
        onEnd: () => {
          const keys = sweptKeys.filter(canApply);
          if (action === "settle") {
            settleThreads(keys);
            return;
          }
          for (const key of keys) {
            const ref = parseScopedThreadKey(key);
            if (ref === null) continue;
            if (action === "unsettle") attemptUnsettle(ref);
            else attemptUnsnooze(ref);
          }
        },
        onCancel: () => {},
        onAbort: () => {},
      });
    },
  );
  // Release during render when server state catches up so canonical order appears in the same frame.
  if (
    optimisticDrop !== null &&
    isOptimisticDropReleased({
      optimisticDrop,
      threads,
      pinnedKeys,
      activeKeys,
      now: snoozeNow,
    })
  ) {
    setOptimisticDrop(null);
  }
  const attemptPin = (threadRef: ScopedThreadRef) => {
    void (async () => {
      const result = await pinThread(threadRef);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt("Failed to pin thread"),
            description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
          }),
        );
      }
    })();
  };
  const attemptUnpin = (threadRef: ScopedThreadRef) => {
    void (async () => {
      const result = await confirmAndUnpinThread(threadRef);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt("Failed to unpin thread"),
            description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
          }),
        );
      }
    })();
  };

  const handleThreadDragStart = (event: DragStartEvent) => {
    const activeKey = String(event.active.id);
    contextDragKeyRef.current = activeKey;
    const activeSection = sectionByThreadKey.get(activeKey);
    if (activeSection === undefined) return;
    listMotionRef.current?.suspend();
    const list = threadListRef.current;
    const viewport = list?.closest('[data-slot="scroll-area-viewport"]');
    dragScrollRef.current = viewport ? { viewport, top: viewport.scrollTop } : null;
    const header = list?.querySelector<HTMLElement>('[data-testid="sidebar-pinned-header"]');
    if (list && header) {
      const listRect = list.getBoundingClientRect();
      const scale = list.offsetWidth > 0 ? listRect.width / list.offsetWidth : 1;
      dragLabelOffsetRef.current =
        header.getBoundingClientRect().top - listRect.top + SIDEBAR_DRAG_LABEL_HEIGHT * scale;
    } else {
      dragLabelOffsetRef.current = 0;
    }
    setDragState({
      activeKey,
      activeSection,
      targetSection: activeSection,
      contextDrag: false,
      occurredAt: new Date().toISOString(),
      activationY:
        event.activatorEvent instanceof PointerEvent ? event.activatorEvent.clientY : null,
    });
  };
  const hasProjectFolders = projectFolders !== null && projectFolders.length > 0;
  const sidebarListItemsFresh = ((): readonly SidebarListItem[] => {
    const rowsOf = (
      list: readonly EnvironmentThreadShell[],
      section: SidebarSection,
    ): SidebarListItem[] =>
      list.map((thread) => {
        const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
        return { kind: "thread", key, section };
      });
    // Boring mode keeps a pinned open project or one the user filtered to, so it can start a thread.
    if (
      !hasProjectFolders &&
      pinnedThreads.length +
        activeThreads.length +
        workingThreads.length +
        shelfCount +
        settledCount ===
        0 &&
      settledHistory === null
    ) {
      return [];
    }
    const items: SidebarListItem[] = [{ kind: "marker", marker: "pinned-header" }];
    const pinnedRows = rowsOf(pinnedThreads, "pinned");
    items.push(...pinnedRows);
    items.push({ kind: "marker", marker: "pinned-divider" });
    const activeRows = rowsOf(activeThreads, "active");
    items.push({ kind: "marker", marker: "active-placeholder" });
    items.push(...activeRows);
    if (workingThreads.length > 0) {
      items.push({ kind: "marker", marker: "working-header" });
      items.push(...rowsOf(visibleWorkingThreads, "working"));
    }
    if (shelfCount > 0) {
      items.push({ kind: "marker", marker: "snoozed-header" });
      items.push(...rowsOf(visibleSnoozedThreads, "snoozed"));
    }
    if (focusedGroupId !== null && settledCount === 0 && settledHistory === null) return items;
    items.push({ kind: "marker", marker: "settled-header" });
    const settledRows = rowsOf(renderedSettledThreads, "settled");
    items.push({ kind: "marker", marker: "settled-placeholder" });
    items.push(...settledRows);
    return items;
  })();
  // Preserve the list while streamed updates leave order unchanged to retain row memoization.
  const sidebarListItemsKey = sidebarListItemsFresh
    .map((item) => (item.kind === "thread" ? item.section + ":" + item.key : item.marker))
    .join("\n");
  const [sidebarListItemsState, setSidebarListItems] = useState(sidebarListItemsFresh);
  const [sidebarListItemsKeyState, setSidebarListItemsKeyState] = useState(sidebarListItemsKey);
  let sidebarListItems = sidebarListItemsState;
  if (sidebarListItemsKeyState !== sidebarListItemsKey) {
    setSidebarListItemsKeyState(sidebarListItemsKey);
    setSidebarListItems(sidebarListItemsFresh);
    // Update the local list too; threadByKey already omits rows moved into collapsed shelves.
    sidebarListItems = sidebarListItemsFresh;
  }
  const draggedThreadVisible = dragState === null || threadByKey.has(dragState.activeKey);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels the dnd-kit drag sensor when the dragged row leaves the list
  useEffect(() => {
    if (!draggedThreadVisible) cancelThreadDrag();
  }, [cancelThreadDrag, draggedThreadVisible]);
  // Only order, section, or draft changes need layout reads and motion.
  const listMotionLayoutKey = [
    sidebarListItemsKey,
    projectFolders
      ?.map((folder) => `${folder.group.projectKey}:${folder.threads.length}`)
      .join("\n") ?? "",
    groupSections
      ?.map(
        (section) =>
          `${section.group.id}:${section.collapsed}:${section.leadingThreads.length}:${section.trailingThreads.length}:${section.folders
            .map((folder) => `${folder.group.projectKey}:${folder.threads.length}`)
            .join(",")}`,
      )
      .join("\n") ?? "",
    visibleDraftSessionCount,
    routeDraftIdForRows ?? "",
  ].join("\0");
  const listMotionAnimate =
    dragState === null && sidebarListItems.length + visibleDraftSessionCount > 0;
  // Cache on both fields so layout-key changes trigger the effect even when animate is unchanged.
  const listMotionPass = { layoutKey: listMotionLayoutKey, animate: listMotionAnimate };
  const shelfExpansionKey = [workingShelfExpanded, snoozedShelfExpanded, settledShelfExpanded].join(
    ":",
  );
  const previousShelfExpansionKeyRef = useRef(shelfExpansionKey);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- records moved rows and updates list motion after each layout-affecting commit
  useLayoutEffect(() => {
    shiftGuardRef.current?.update();
    // Shelf rows would travel over stationary headers below the bottom-anchored shelf.
    const shelvesUnchanged = previousShelfExpansionKeyRef.current === shelfExpansionKey;
    previousShelfExpansionKeyRef.current = shelfExpansionKey;
    listMotionRef.current?.update(listMotionPass.animate && shelvesUnchanged);
  }, [listMotionPass, shelfExpansionKey]);
  const handleThreadDragOver = (event: DragOverEvent) => {
    const target = event.over
      ? resolveSidebarDropTarget(sidebarListItems, String(event.active.id), String(event.over.id))
      : null;
    setDragState((current) =>
      current === null || current.activeKey !== String(event.active.id)
        ? current
        : { ...current, targetSection: target?.section ?? null },
    );
  };
  const sortableIds = sidebarListItems.map(sidebarListItemId);
  // Keep non-drag orders constant to preserve sorting strategy and row identity during streaming.
  const { settledOrder: draggedSettledOrder, activeOrder: draggedActiveOrder } =
    dragState === null
      ? NO_DRAGGED_ORDERS
      : resolveDraggedOrders({
          drag: dragState,
          threadByKey,
          settledThreads,
          activeThreads,
          workingShelfEnabled,
        });
  const sidebarSortingStrategy = createSidebarSortingStrategy({
    items: sidebarListItems,
    enabled: !isContextDrag,
    boundaryLabelHeight: SIDEBAR_DRAG_LABEL_HEIGHT,
    settledOrder: draggedSettledOrder,
    ...(draggedActiveOrder === undefined ? {} : { activeOrder: draggedActiveOrder }),
    settledExpanded: settledShelfExpanded,
    settledVisibleCount,
    routeThreadKey: routeRowThreadKey,
    snoozedThreadCount: shelfCount,
  });
  const draggedThreadKey = dragState?.activeKey;
  const draggedFromSection = dragState?.activeSection;
  const dragActivationY = dragState?.activationY;
  const dndCollisionDetection = (() => {
    if (draggedThreadKey === undefined || draggedFromSection === undefined)
      return createSidebarCollisionDetection(() => true);
    const source = threadByKey.get(draggedThreadKey);
    if (source === undefined) return createSidebarCollisionDetection(() => false);
    return createSidebarCollisionDetection(
      (id) => {
        const target = resolveSidebarDropTarget(sidebarListItems, draggedThreadKey, id);
        if (target === null) return false;
        return (
          planSidebarThreadDrop({
            activeKey: draggedThreadKey,
            activeSection: draggedFromSection,
            activePinned: source.pinnedAt != null,
            activeSettled: source.settledOverride === "settled",
            supportsSettlement: serverConfigs.has(source.environmentId),
            target,
            pinnedOrder: pinnedKeys,
            pinnedKeysById,
            reorderableKeys: draggableThreadKeys,
            activeOrder: activeKeys,
            activeKeysById,
            activeReorderableKeys: activeReorderableThreadKeys,
            activeTimeOrdered: workingShelfEnabled,
          }).kind !== "none"
        );
      },
      {
        items: sidebarListItems,
        activationY: dragActivationY ?? null,
      },
    );
  })();
  const handleThreadDragEnd = (event: DragEndEvent) => {
    if (projectFolders !== null) return;
    const activeKey = String(event.active.id);
    if (groupedThreadKeys.has(activeKey)) return;
    const activeSection = sectionByThreadKey.get(activeKey);
    const target =
      event.over === null
        ? null
        : resolveSidebarDropTarget(sidebarListItems, activeKey, String(event.over.id));
    const activeThread = threadByKey.get(activeKey);
    if (activeSection === undefined || target === null || activeThread === undefined) return;
    const threadRef = scopeThreadRef(activeThread.environmentId, activeThread.id);
    const plan = planSidebarThreadDrop({
      activeKey,
      activeSection,
      activePinned: activeThread.pinnedAt != null,
      activeSettled: activeThread.settledOverride === "settled",
      supportsSettlement: serverConfigs.has(activeThread.environmentId),
      target,
      pinnedOrder: pinnedKeys,
      pinnedKeysById,
      reorderableKeys: draggableThreadKeys,
      activeOrder: activeKeys,
      activeKeysById,
      activeReorderableKeys: activeReorderableThreadKeys,
      activeTimeOrdered: workingShelfEnabled,
    });
    if (plan.kind === "none") return;
    if (plan.kind === "settle" && settlingThreadKeysRef.current.has(activeKey)) return;
    const assignments =
      plan.kind === "pin"
        ? [
            ...(plan.orderKey === undefined ? [] : [{ id: activeKey, orderKey: plan.orderKey }]),
            ...plan.extraAssignments,
          ]
        : plan.kind === "reorder-pinned" || plan.kind === "move-active"
          ? plan.assignments
          : [];
    if (
      !checkThreadOperations(
        [activeKey, ...assignments.map(({ id }) => id)].flatMap((key) => {
          const thread = threadByKey.get(key);
          return thread ? [thread] : [];
        }),
      )
    )
      return;
    const drop = {
      key: activeKey,
      sourceSection: activeSection,
      section: target.section,
      // oxlint-disable-next-line react/purity -- the drag-end handler samples the time of the drop.
      occurredAt: new Date().toISOString(),
      clearsSnooze:
        plan.kind === "pin" ||
        plan.kind === "settle" ||
        (plan.kind === "move-active" && plan.unsnooze),
      order: plan.kind === "settle" ? null : plan.order,
      keysAtDrop: target.section === "active" ? activeKeysById : pinnedKeysById,
      assignedKeys: new Map(assignments.map(({ id, orderKey }) => [id, orderKey])),
    };
    setOptimisticDrop(drop);
    void (async () => {
      const run = async (
        operation: Promise<AtomCommandResult<unknown, unknown>>,
        title: string,
      ) => {
        const result = await operation;
        if (result._tag === "Success") return true;
        setOptimisticDrop((current) => (current === drop ? null : current));
        if (!isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title,
              description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
            }),
          );
        }
        return false;
      };
      switch (plan.kind) {
        case "settle": {
          settlingThreadKeysRef.current.add(activeKey);
          const navigateAfterSettle = planForwardNavigation(activeKey);
          const settled = await run(settleThread(threadRef), gt("Failed to settle thread")).finally(
            () => settlingThreadKeysRef.current.delete(activeKey),
          );
          if (
            settled &&
            shouldNavigateAfterThreadPark({
              threadKey: activeKey,
              currentThreadKey: readRouteThreadKey(router),
              action: "settle",
              now: new Date().toISOString(),
              thread: readThreadShell(threadRef),
            })
          )
            navigateAfterSettle?.();
          return;
        }
        case "move-active":
          if (plan.unpin && !(await run(unpinThread(threadRef), gt("Failed to unpin thread"))))
            return;
          if (
            plan.unsettle &&
            !(await run(unsettleThread(threadRef), gt("Failed to un-settle thread")))
          )
            return;
          if (plan.unsnooze && !(await run(unsnoozeThread(threadRef), gt("Failed to wake thread"))))
            return;
          break;
        case "pin":
          if (
            !(await run(
              pinThread(threadRef, plan.orderKey === undefined ? {} : { orderKey: plan.orderKey }),
              gt("Failed to pin thread"),
            ))
          )
            return;
          break;
        case "reorder-pinned":
          break;
      }
      const keyWrites = plan.kind === "pin" ? plan.extraAssignments : plan.assignments;
      for (const assignment of keyWrites) {
        const thread = threadByKey.get(assignment.id);
        if (thread === undefined) continue;
        if (
          !(await run(
            (plan.kind === "move-active" ? reorderActiveThread : reorderPinnedThread)(
              scopeThreadRef(thread.environmentId, thread.id),
              assignment.orderKey,
            ),
            plan.kind === "move-active"
              ? gt("Failed to reorder active threads")
              : gt("Failed to reorder pinned threads"),
          ))
        )
          return;
      }
    })();
  };
  const performSnooze = async (
    threadRef: ScopedThreadRef,
    preset: Pick<SnoozePreset, "snoozedUntil">,
    opts: { coSnoozingKeys?: ReadonlySet<string> } = {},
  ) => {
    const threadKey = scopedThreadKey(threadRef);
    if (snoozingThreadKeysRef.current.has(threadKey)) {
      return { status: "skipped" } as const;
    }
    snoozingThreadKeysRef.current.add(threadKey);
    const navigateAfterSnooze = planForwardNavigation(threadKey, opts.coSnoozingKeys);
    const result = await snoozeThread(threadRef, preset.snoozedUntil, {
      coParkingKeys: opts.coSnoozingKeys,
    });
    snoozingThreadKeysRef.current.delete(threadKey);
    if (result._tag === "Failure") {
      return isAtomCommandInterrupted(result)
        ? ({ status: "interrupted" } as const)
        : ({ status: "failure", error: squashAtomCommandFailure(result) } as const);
    }
    if (
      shouldNavigateAfterThreadPark({
        threadKey,
        currentThreadKey: readRouteThreadKey(router),
        action: "snooze",
        now: new Date().toISOString(),
        thread: readThreadShell(threadRef),
      })
    ) {
      navigateAfterSnooze?.();
    }
    return { status: "success" } as const;
  };
  const attemptSnooze = useStableCallback(
    (
      threadRef: ScopedThreadRef,
      preset: Pick<SnoozePreset, "snoozedUntil">,
      opts: { coSnoozingKeys?: ReadonlySet<string> } = {},
    ) => {
      void (async () => {
        const outcome = await performSnooze(threadRef, preset, opts);
        if (outcome.status === "failure") {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: gt("Failed to snooze thread"),
              description: thrownErrorMessage(outcome.error, m) ?? gt("An error occurred."),
            }),
          );
          return;
        }
      })();
    },
  );

  const handleMultiSelectContextMenu = useStableCallback(
    async (position: { x: number; y: number }, source: ContextMenuSource) => {
      const api = readLocalApi();
      if (!api) return;
      const selectedThreadKeys = [...useThreadSelectionStore.getState().selectedThreadKeys];
      const threadKeys = selectedThreadKeys.filter((threadKey) =>
        threadByKeyRef.current.has(threadKey),
      );
      if (threadKeys.length === 0) return;
      const count = threadKeys.length;
      const selectionNow = new Date();
      const selectedThreads = threadKeys.flatMap((threadKey) => {
        const thread = threadByKeyRef.current.get(threadKey);
        return thread ? [thread] : [];
      });
      const settlingThreads = selectedThreads.filter(
        (thread) => thread.settledOverride !== "settled",
      );
      const canSnoozeSelection = selectedThreads.every(
        (thread) =>
          serverConfigs.has(thread.environmentId) &&
          canSnooze(thread, { now: selectionNow.toISOString() }),
      );
      const titleRegenerationThreads = selectedThreads.filter((thread) =>
        serverConfigs.has(thread.environmentId),
      );
      const regeneratableTitleThreads = titleRegenerationThreads.filter(
        (thread) => thread.titleRegeneration == null,
      );
      const titleRegenerationMenuItem = buildBulkTitleRegenerationContextMenuItem({
        supportedCount: titleRegenerationThreads.length,
        actionableCount: regeneratableTitleThreads.length,
      });
      const pinnedSelectedThreads = selectedThreads.filter(
        (thread) => serverConfigs.has(thread.environmentId) && thread.pinnedAt != null,
      );
      const unpinMenuItem = buildBulkUnpinContextMenuItem({
        pinnedCount: pinnedSelectedThreads.length,
      });
      // Presets sync across environments, so the first selected thread's stand for all.
      const menuOpenedAt = new Date();
      const snoozePresets = resolveSnoozePresets(
        menuOpenedAt,
        timestampFormat,
        selectedThreads[0]!.environmentId,
      );
      const clicked = await settlePromise(() =>
        api.contextMenu.show(
          [
            ...(unpinMenuItem
              ? [{ ...unpinMenuItem, disabled: !canOperateThreads(pinnedSelectedThreads) }]
              : []),
            {
              id: "settle",
              label: gt("Settle ({count})", { count }),
              disabled: settlingThreads.length === 0 || !canOperateThreads(settlingThreads),
            },
            ...(canSnoozeSelection
              ? [
                  {
                    id: "snooze",
                    label: gt("Snooze ({count})", { count }),
                    disabled: !canOperateThreads(selectedThreads),
                    children: [
                      ...snoozePresets.map((preset) => ({
                        id: `snooze:${preset.id}`,
                        label: preset.label,
                        detail: preset.whenLabel,
                        disabled: !canOperateThreads(selectedThreads),
                      })),
                      {
                        id: "snooze:custom",
                        label: gt("Custom…"),
                        separatorBefore: snoozePresets.length > 0,
                        disabled: !canOperateThreads(selectedThreads),
                      },
                    ],
                  },
                ]
              : []),
            ...(titleRegenerationMenuItem
              ? [
                  {
                    ...titleRegenerationMenuItem,
                    disabled:
                      titleRegenerationMenuItem.disabled ||
                      !canOperateThreads(regeneratableTitleThreads),
                  },
                ]
              : []),
            { id: "mark-unread", label: gt("Mark unread ({count})", { count }) },
            {
              id: "delete",
              label: gt("Delete ({count})", { count }),
              destructive: true,
              disabled: !canOperateThreads(selectedThreads),
            },
          ],
          position,
          source,
        ),
      );
      if (clicked._tag === "Failure" || clicked.value === null) return;
      const actionTargets =
        clicked.value === "unpin"
          ? pinnedSelectedThreads
          : clicked.value === "regenerate-title"
            ? regeneratableTitleThreads
            : clicked.value === "settle"
              ? settlingThreads.flatMap((thread) => {
                  const current = threadByKeyRef.current.get(
                    scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
                  );
                  return current && current.settledOverride !== "settled" ? [current] : [];
                })
              : selectedThreads;
      if (clicked.value === "settle" && actionTargets.length === 0) return;
      if (clicked.value !== "mark-unread" && !checkThreadOperations(actionTargets)) return;
      if (clicked.value?.startsWith("snooze:")) {
        const preset =
          clicked.value === "snooze:custom"
            ? await requestCustomSnooze()
            : pickSnoozePreset(
                snoozePresets,
                clicked.value.slice("snooze:".length),
                timestampFormat,
                selectedThreads[0]!.environmentId,
              );
        if (preset) {
          const coSnoozingKeys = new Set(threadKeys);
          clearSelection();
          const outcomes = await Promise.all(
            selectedThreads.map(async (thread) => {
              const threadRef = scopeThreadRef(thread.environmentId, thread.id);
              const outcome = await performSnooze(threadRef, preset, { coSnoozingKeys });
              return { outcome, threadRef };
            }),
          );
          const snoozedThreadRefs = outcomes.flatMap(({ outcome, threadRef }) =>
            outcome.status === "success" ? [threadRef] : [],
          );
          const failures = outcomes.flatMap(({ outcome }) =>
            outcome.status === "failure" ? [outcome.error] : [],
          );

          if (failures.length > 0) {
            const firstError = failures[0];
            toastManager.add(
              stackedThreadToast({
                type: "error",
                title:
                  snoozedThreadRefs.length > 0
                    ? gt(
                        "{count, plural, one {Failed to snooze {count} thread} other {Failed to snooze {count} threads}}",
                        { count: failures.length },
                      )
                    : gt("Failed to snooze threads"),
                description: thrownErrorMessage(firstError, m) ?? gt("An error occurred."),
              }),
            );
          }
        }
        return;
      }
      if (clicked.value === "unpin") {
        for (const thread of pinnedSelectedThreads) {
          attemptUnpin(scopeThreadRef(thread.environmentId, thread.id));
        }
        clearSelection();
        return;
      }
      if (clicked.value === "regenerate-title") {
        clearSelection();
        const toast = titleRegenerationToast(
          await Promise.all(
            regeneratableTitleThreads.map((thread) =>
              regenerateThreadTitle({
                environmentId: thread.environmentId,
                input: { threadId: thread.id },
              }),
            ),
          ),
        );
        if (toast) toastManager.add(toast);
        return;
      }
      if (clicked.value === "settle") {
        settleThreads(
          actionTargets.map((thread) =>
            scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
          ),
        );
        clearSelection();
        return;
      }
      if (clicked.value === "mark-unread") {
        for (const threadKey of threadKeys) {
          const thread = threadByKeyRef.current.get(threadKey);
          if (thread) markThreadUnread(scopeThreadRef(thread.environmentId, thread.id));
        }
        clearSelection();
        return;
      }
      if (clicked.value !== "delete") return;
      if (confirmThreadDelete) {
        const confirmed = await settlePromise(() =>
          api.dialogs.confirm(
            [
              gt("{count, plural, one {Delete {count} thread?} other {Delete {count} threads?}}", {
                count,
              }),
              gt("This permanently clears conversation history for these threads."),
            ].join("\n"),
            { variant: "destructive" },
          ),
        );
        if (confirmed._tag === "Failure" || !confirmed.value) return;
      }
      if (
        !checkThreadOperations(
          threadKeys.flatMap((threadKey) => {
            const thread = threadByKeyRef.current.get(threadKey);
            return thread ? [thread] : [];
          }),
        )
      )
        return;
      const { deletedThreadKeys, firstFailure } = await deleteSelectedThreadEntries({
        entries: threadKeys.map((threadKey) => ({ threadKey })),
        delete: async ({ threadKey }, deletedThreadKeys) => {
          const thread = threadByKeyRef.current.get(threadKey);
          if (!thread) return null;
          return deleteThread(scopeThreadRef(thread.environmentId, thread.id), {
            deletedThreadKeys,
          });
        },
      });
      if (firstFailure !== null) {
        const firstError = squashAtomCommandFailure(firstFailure);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt("Failed to delete threads"),
            description: thrownErrorMessage(firstError, m) ?? gt("An error occurred."),
          }),
        );
      }
      removeFromSelection(
        getThreadKeysToDeselectAfterDelete(selectedThreadKeys, deletedThreadKeys, (threadKey) => {
          const threadRef = parseScopedThreadKey(threadKey);
          return threadRef !== null && readThreadShell(threadRef) !== null;
        }),
      );
    },
  );

  const handleDraftContextMenu = useStableCallback(
    (draftId: DraftId, position: { x: number; y: number }, source: ContextMenuSource) => {
      void (async () => {
        const api = readLocalApi();
        const session = useComposerDraftStore.getState().getDraftSession(draftId);
        if (!api || !session || session.promotedTo) return;
        const projectGroup = projectGroupsRef.current.find((group) =>
          group.memberProjectRefs.some(
            (ref) =>
              ref.environmentId === session.environmentId && ref.projectId === session.projectId,
          ),
        );
        const workspacePath =
          session.worktreePath ??
          projectByKey.get(`${session.environmentId}:${session.projectId}`)?.workspaceRoot;
        const clicked = await settlePromise(() =>
          api.contextMenu.show(
            buildDraftActionMenuItems({
              hasPath: Boolean(workspacePath),
              hasBranch: Boolean(session.branch),
              hasProject: projectGroup != null,
            }),
            position,
            source,
          ),
        );
        if (clicked._tag === "Failure") return;
        switch (clicked.value) {
          case "project-settings":
            if (projectGroup)
              openProjectSettings(projectGroup, {
                environmentId: session.environmentId,
                projectId: session.projectId,
              });
            return;
          case "copy-path":
            if (workspacePath) copyPathToClipboard(workspacePath, { path: workspacePath });
            return;
          case "copy-branch":
            if (session.branch) copyBranchToClipboard(session.branch, { branch: session.branch });
            return;
          case "discard":
            await discardDraft(draftId);
            return;
        }
      })();
    },
  );

  const handleThreadContextMenu = useStableCallback(
    (
      threadRef: ScopedThreadRef,
      position: { x: number; y: number },
      source: ContextMenuSource,
      fromSearch = false,
    ) => {
      void (async () => {
        const api = readLocalApi();
        if (!api) return;
        const threadKey = scopedThreadKey(threadRef);
        const selectionState = useThreadSelectionStore.getState();
        // Search results are not selectable rows, so they always act on their own thread.
        if (
          !fromSearch &&
          selectionState.hasSelection() &&
          selectionState.selectedThreadKeys.has(threadKey)
        ) {
          await handleMultiSelectContextMenu(position, source);
          return;
        }
        // Search results also reach threads in collapsed shelves, which are not rendered rows.
        const thread =
          threadByKeyRef.current.get(threadKey) ??
          activeSearchableThreads.find((candidate) => threadShellKey(candidate) === threadKey);
        if (!thread) return;
        const threadWorkspacePath =
          thread.worktreePath ??
          projectByKey.get(`${thread.environmentId}:${thread.projectId}`)?.workspaceRoot ??
          null;
        const configLoaded = serverConfigs.has(thread.environmentId);
        const supportsAutoSettleOptOut =
          serverConfigs.get(thread.environmentId)?.environment.capabilities
            .threadAutoSettleOptOut === true;
        const isRegeneratingTitle = thread.titleRegeneration != null;
        const isSettled = settledThreadKeysRef.current.has(threadKey);
        const isSnoozed = snoozedThreadKeysRef.current.has(threadKey);
        const isPinned = thread.pinnedAt != null;
        const snoozePresets = resolveSnoozePresets(
          new Date(),
          timestampFormat,
          thread.environmentId,
        );
        const threadProjectGroup =
          projectGroupsRef.current.find((project) =>
            project.memberProjectRefs.some(
              (projectRef) =>
                projectRef.environmentId === thread.environmentId &&
                projectRef.projectId === thread.projectId,
            ),
          ) ?? null;
        const groupMenuItems: ContextMenuItem[] = sidebarGroupsEnabled
          ? [
              {
                ...buildMoveToGroupMenuItem({
                  prefix: THREAD_GROUP_MENU,
                  label: gt("Move to Group"),
                  ungroupedLabel: gt("Ungrouped"),
                  newGroupLabel: gt("New Group…"),
                  groups: sidebarGroupList,
                  currentGroupId: resolveSidebarThreadGroupId(sidebarGroupsState, thread),
                }),
                separatorBefore: true,
              },
              ...(threadProjectGroup
                ? [
                    buildMoveToGroupMenuItem({
                      prefix: PROJECT_GROUP_MENU,
                      label: gt("Move Project to Group"),
                      ungroupedLabel: gt("Ungrouped"),
                      newGroupLabel: gt("New Group…"),
                      groups: sidebarGroupList,
                      currentGroupId: resolveSidebarProjectGroupId(
                        sidebarGroupsState,
                        threadProjectGroup.memberProjectRefs,
                      ),
                    }),
                  ]
                : []),
            ]
          : [];
        const clicked = await settlePromise(() =>
          api.contextMenu.show<string>(
            [
              ...buildThreadActionMenuItems({
                canOperate: readEnvironmentScope(
                  threadRef.environmentId,
                  AuthOrchestrationOperateScope,
                ),
                isTeamShare: readIsTeamShare(threadRef.environmentId),
                branch: isChatMode ? null : (thread.branch ?? null),
                // An archived project is not a filter choice.
                projectFilter:
                  threadProjectGroup && !threadProjectGroup.archived
                    ? {
                        label: threadProjectGroup.displayName,
                        isActive: projectScopeKeys.includes(threadProjectGroup.projectKey),
                      }
                    : null,
                isPinned,
                isSettled,
                autoSettleEnabled: thread.autoSettleDisabledAt == null,
                isSnoozed,
                canSnoozeNow: canSnooze(thread, { now: new Date().toISOString() }),
                isRegeneratingTitle,
                isRunning: !threadRuntimeCanArchive(thread.runtime),
                canShareWithGuest: appAtomRegistry.get(
                  canShareWithGuestAtom(threadRef.environmentId),
                ),
                canTurnIntoProject: canTurnThreadIntoProject(threadRef),
                canRename: !fromSearch,
                supports: {
                  settlement: configLoaded,
                  autoSettleOptOut: supportsAutoSettleOptOut,
                  snooze: configLoaded,
                  pinning: configLoaded,
                  titleRegeneration: configLoaded,
                },
                snoozePresets,
              }),
              ...groupMenuItems,
            ],
            position,
            source,
          ),
        );
        if (clicked._tag === "Failure" || clicked.value === null) return;
        const threadGroupTarget = parseMoveToGroupSelection(THREAD_GROUP_MENU, clicked.value);
        if (threadGroupTarget) {
          void applyMoveToGroup(threadGroupTarget, (state, groupId) =>
            assignSidebarThreads(state, [thread], groupId),
          );
          return;
        }
        const projectGroupTarget = parseMoveToGroupSelection(PROJECT_GROUP_MENU, clicked.value);
        if (projectGroupTarget) {
          if (threadProjectGroup) {
            const refs = threadProjectGroup.memberProjectRefs;
            void applyMoveToGroup(projectGroupTarget, (state, groupId) =>
              assignSidebarProjects(state, refs, groupId, threadProjectGroup.projectKey),
            );
          }
          return;
        }
        // A team's operator may rename, which checks its own permission.
        if (
          clicked.value !== "rename" &&
          threadActionRequiresOperate(clicked.value) &&
          !checkThreadOperations([thread])
        ) {
          return;
        }
        if (clicked.value?.startsWith("snooze:")) {
          const preset =
            clicked.value === "snooze:custom"
              ? await requestCustomSnooze()
              : pickSnoozePreset(
                  snoozePresets,
                  clicked.value.slice("snooze:".length),
                  timestampFormat,
                  thread.environmentId,
                );
          if (preset) attemptSnooze(threadRef, preset);
          return;
        }
        switch (clicked.value) {
          case "filter-by-project":
            if (threadProjectGroup) {
              setProjectScopeKeys(
                projectScopeKeys.includes(threadProjectGroup.projectKey)
                  ? []
                  : [threadProjectGroup.projectKey],
              );
            }
            return;
          case "project-settings":
            if (threadProjectGroup)
              openProjectSettings(threadProjectGroup, {
                environmentId: threadRef.environmentId,
                projectId: thread.projectId,
              });
            return;
          case "new-thread-on-branch": {
            const result = await settlePromise(() =>
              startThread({
                mode: getSidebarMode(),
                code: {
                  projectRef: scopeProjectRef(thread.environmentId, thread.projectId),
                  options: {
                    branch: thread.branch,
                    worktreePath: thread.worktreePath,
                    envMode: thread.worktreePath ? "worktree" : "local",
                    startFromOrigin: false,
                  },
                },
              }),
            );
            if (result._tag === "Failure") {
              const error = squashAtomCommandFailure(result);
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: gt("Could not create thread"),
                  description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
                }),
              );
            }
            return;
          }
          case "settle":
            attemptSettle(threadRef);
            return;
          case "unsettle":
            attemptUnsettle(threadRef);
            return;
          case "unsnooze":
            attemptUnsnooze(threadRef);
            return;
          case "pin":
            attemptPin(threadRef);
            return;
          case "unpin":
            attemptUnpin(threadRef);
            return;
          case "turn-into-project": {
            const result = await turnThreadIntoProject(threadRef);
            if (result._tag === "Success") {
              toastManager.add({
                type: "success",
                title: gt("Project created"),
                description: thread.title,
              });
            } else if (!isAtomCommandInterrupted(result)) {
              const error = squashAtomCommandFailure(result);
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: gt("Could not turn thread into a project"),
                  description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
                }),
              );
            }
            return;
          }
          case "auto-settle:enabled":
          case "auto-settle:disabled": {
            const result = await setThreadAutoSettle(
              threadRef,
              clicked.value === "auto-settle:enabled",
            );
            if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
              const error = squashAtomCommandFailure(result);
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: gt("Failed to update auto-settle"),
                  description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
                }),
              );
            }
            return;
          }
          case "rename":
            startThreadRename(threadRef, thread.title);
            return;
          case "share-guest":
            openGuestShareDialog(threadRef);
            return;
          case "regenerate-title": {
            if (isRegeneratingTitle) return;
            const toast = titleRegenerationToast([
              await regenerateThreadTitle({
                environmentId: threadRef.environmentId,
                input: { threadId: threadRef.threadId },
              }),
            ]);
            if (toast) toastManager.add(toast);
            return;
          }
          case "mark-unread":
            markThreadUnread(threadRef);
            return;
          case "copy-path":
            if (!threadWorkspacePath) {
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: gt("Path unavailable"),
                  description: gt("This thread does not have a workspace path to copy."),
                }),
              );
              return;
            }
            copyPathToClipboard(threadWorkspacePath, { path: threadWorkspacePath });
            return;
          case "copy-branch":
            if (thread.branch) {
              copyBranchToClipboard(thread.branch, { branch: thread.branch });
            }
            return;
          case "copy-thread":
            void copyThreadReference(
              threadChipCopyTarget(threadRef, thread.title, configuredHostedAppUrl(), m),
            );
            return;
          case "copy-thread-id":
            copyThreadIdToClipboard(thread.id, { threadId: thread.id });
            return;
          case "archive": {
            if (confirmThreadArchive) {
              const confirmed = await settlePromise(() =>
                api.dialogs.confirm(gt('Archive thread "{title}"?', { title: thread.title })),
              );
              if (confirmed._tag === "Failure" || !confirmed.value) return;
            }
            let didArchive = false;
            const result = await archiveThread(threadRef, {
              onArchived: () => {
                didArchive = true;
              },
            });
            if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
              const error = squashAtomCommandFailure(result);
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: didArchive
                    ? gt("Thread archived, but navigation failed")
                    : gt("Failed to archive thread"),
                  description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
                }),
              );
              return;
            }
            return;
          }
          case "delete": {
            if (confirmThreadDelete) {
              const confirmed = await settlePromise(() =>
                api.dialogs.confirm(
                  [
                    gt('Delete thread "{title}"?', { title: thread.title }),
                    gt("This permanently clears conversation history for this thread."),
                  ].join("\n"),
                  { variant: "destructive" },
                ),
              );
              if (confirmed._tag === "Failure" || !confirmed.value) return;
            }
            const result = await deleteThread(threadRef);
            if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
              const error = squashAtomCommandFailure(result);
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: gt("Failed to delete thread"),
                  description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
                }),
              );
              return;
            }
            return;
          }
          default:
            return;
        }
      })();
    },
  );
  const handleSearchResultContextMenu = useStableCallback(
    (threadRef: ScopedThreadRef, position: { x: number; y: number }, source: ContextMenuSource) =>
      handleThreadContextMenu(threadRef, position, source, true),
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to window keydown for thread navigation shortcuts using the current thread list
  useEffect(() => {
    const onWindowKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || isCommandPaletteOpen() || isModelPickerOpen()) {
        return;
      }
      const command = resolveShortcutCommand(event, keybindings, {
        platform: navigator.platform,
        context: threadShortcutContext(routeThreadRef),
      });
      const navigateToRowKey = (targetRowKey: string | null) => {
        if (!targetRowKey) return false;
        const targetDraftId = draftIdByRowKey.get(targetRowKey);
        const targetThread = threadByKey.get(targetRowKey);
        if (targetDraftId === undefined && !targetThread) return false;
        event.preventDefault();
        event.stopPropagation();
        if (targetDraftId !== undefined) navigateToDraft(targetDraftId);
        else if (targetThread)
          navigateToThread(scopeThreadRef(targetThread.environmentId, targetThread.id));
        return true;
      };
      const traversalDirection = threadTraversalDirectionFromCommand(command);
      if (traversalDirection !== null) {
        navigateToRowKey(
          resolveAdjacentThreadId({
            threadIds: orderedRowKeys,
            currentThreadId: routeRowKey,
            direction: traversalDirection,
          }),
        );
        return;
      }
      const jumpIndex = threadJumpIndexFromCommand(command ?? "");
      if (jumpIndex === null) return;
      navigateToRowKey(orderedRowKeys[jumpIndex] ?? null);
    };
    window.addEventListener("keydown", onWindowKeyDown);
    return () => window.removeEventListener("keydown", onWindowKeyDown);
  }, [
    draftIdByRowKey,
    keybindings,
    navigateToDraft,
    navigateToThread,
    orderedRowKeys,
    routeRowKey,
    routeThreadRef,
    threadByKey,
  ]);

  const showJumpHints = useThreadJumpHintsVisible(keybindings, routeThreadRef);
  const draftJumpLabelById = showJumpHints
    ? new Map(
        listedDraftIds.flatMap((id) => {
          const label = jumpLabelByKey.get(`draft:${id}`);
          return label ? [[id, label] as const] : [];
        }),
      )
    : null;

  const handleNewThreadClick = (event?: ReactMouseEvent) => {
    const projectRef = resolveSidebarNewThreadProjectRef({
      shiftKey: event?.shiftKey ?? false,
      scope: teamScope,
      environmentId: selectedEnvironmentId,
      openGroups: scopeGroups,
      scopedGroups: scopedProjectGroups,
      projectGroupCount: projectGroups.length,
      boringSidebarEnabled,
      threadContext: newThreadContext,
    });
    if (isMobile) setOpenMobile(false);
    if (projectRef === null) openCommandPalette({ open: "new-thread-in" });
    else void startThread({ mode: "code", code: { projectRef } });
  };

  const startChatFromSidebar = (chosenPrimary?: WebChatEnvironmentCandidate) => {
    void startThread({
      mode: "chat",
      chat: {
        chosenPrimary: chosenPrimary ?? null,
        onUnavailable: (resolution) =>
          setChatOfflinePrompt({
            primaryId: chosenPrimary ? chatPrimaryId : (resolution.primary?.environmentId ?? null),
            preference: configuredPrimaryChatEnvironmentId,
            chosenId: chosenPrimary?.environmentId ?? null,
          }),
      },
    }).then((started) => {
      if (started) {
        setChatOfflinePrompt(null);
        if (isMobile) setOpenMobile(false);
      }
    });
  };
  const handleNewChatClick = () => startChatFromSidebar();
  const handleOpenChatSettings = () => {
    if (isMobile) setOpenMobile(false);
    void router.navigate({ to: "/settings/chat" });
  };

  const exitGroupFocus = () => {
    const header = threadListRef.current?.querySelector<HTMLElement>(
      '[data-sidebar-row^="group:"]',
    );
    (header ?? threadSearchInputRef.current)?.focus({ preventScroll: true });
    setFocusedGroupId(null);
  };
  const showsEnvironmentFilter = showsSidebarEnvironmentFilter(
    environmentChoices,
    selectedEnvironmentId,
  );
  const scopedProjectNames = scopedProjectGroups.map((project) => project.displayName);
  const projectScopeTriggerLabel = (() => {
    const projectNames = scopedProjectNames.join(", ");
    if (selectedEnvironment) {
      const environment = selectedEnvironment.label;
      return projectNames.length > 0
        ? gt("Filter threads: {projects} on {environment}", { projects: projectNames, environment })
        : gt("Filter threads by environment: {environment}", { environment });
    }
    if (projectNames.length > 0) {
      return gt("Filter threads by project: {projects}", { projects: projectNames });
    }
    return showsEnvironmentFilter
      ? gt("Filter threads by project or environment")
      : gt("Filter threads by project");
  })();
  const newThreadShortcutLabel =
    shortcutLabelForCommand(keybindings, "chat.new") ??
    (shouldCreateNewThreadInCurrentProject(false, scopeGroups.length, projectGroups.length)
      ? shortcutLabelForCommand(keybindings, "chat.newLocal")
      : undefined);
  const newThreadInProjectShortcutLabel = shortcutLabelForCommand(keybindings, "chat.newLocal");
  return (
    <SidebarFolderDrop>
      <SidebarChromeHeader
        isElectron={isElectron}
        teams={teams}
        team={teamScope.team}
        onSelectTeam={setTeam}
      />
      <SidebarContent
        ref={sidebarContentRef}
        className="min-h-full"
        fixedHeader={
          <SidebarGroup className="z-[1]">
            {isChatMode ? (
              <SidebarChatHeader
                primaryResolution={chatPrimaryResolution}
                selectableEnvironments={chatSelectableEnvironments}
                configuredPrimaryChatEnvironmentId={configuredPrimaryChatEnvironmentId}
                onSelectPrimaryEnvironment={setPrimaryChatEnvironmentId}
                onOpenChatSettings={handleOpenChatSettings}
                onNewChat={handleNewChatClick}
                onStartChatOnEnvironment={startChatFromSidebar}
                unavailableDestination={unavailableChatDestination}
                onDismissOfflinePrompt={() => setChatOfflinePrompt(null)}
                searchInputRef={threadSearchInputRef}
                searchQuery={threadSearchQuery}
                onSearchQueryChange={(value) => {
                  setThreadSearchQuery(value);
                  setSearchHighlightKey(null);
                }}
                onSearchKeyDown={handleThreadSearchKeyDown}
                isSearching={isSearchingThreads}
                searchResultCount={threadSearchResults.length}
                activeSearchResultIndex={activeSearchResultIndex}
                onClearSearch={clearThreadSearch}
              />
            ) : (
              <SidebarThreadHeader
                showAddProject={projectGroups.length > 0}
                showProjectScope={projectGroups.length > 0 || showsEnvironmentFilter}
                projectScope={
                  <Combobox
                    items={projectScopeItems}
                    filteredItems={filteredProjectScopeItems}
                    autoHighlight
                    itemToStringLabel={(item) => item.label}
                    isItemEqualToValue={(a, b) => a.value === b.value}
                    open={projectScopeMenuState.open}
                    onOpenChange={(open, eventDetails) => {
                      if (eventDetails.isCanceled) return;
                      if (open) suppressNextScopeChangeRef.current = false;
                      dispatchProjectScopeMenu({ type: "open-changed", open });
                    }}
                    onItemHighlighted={(item) => {
                      highlightedProjectScopeKeyRef.current = item?.value ?? null;
                    }}
                    value={selectedProjectScopeItem}
                    onValueChange={(item, eventDetails) => {
                      if (suppressNextScopeChangeRef.current) {
                        suppressNextScopeChangeRef.current = false;
                        return;
                      }
                      if (!item) return;
                      if (item.value === "all") {
                        setProjectScopeKeys([]);
                      } else if (
                        eventDetails.event instanceof MouseEvent &&
                        eventDetails.event.shiftKey
                      ) {
                        // Canceling skips Base UI's commit, which would freeze the search query, and its close.
                        eventDetails.cancel();
                        toggleProjectScopeKey(item.value);
                      } else {
                        setProjectScopeKeys([item.value]);
                      }
                    }}
                  >
                    <ComboboxTrigger
                      render={<SidebarHeaderIconButton label={projectScopeTriggerLabel} />}
                    >
                      {selectedEnvironment ? <SidebarEnvironmentFilterMark /> : null}
                      {scopedProjectGroups.length > 1 ? (
                        <span className="flex shrink-0">
                          {scopedProjectGroups.slice(0, 2).map((project, index) => (
                            <span
                              key={project.projectKey}
                              className={
                                index === 0
                                  ? "flex"
                                  : "-ml-1 flex rounded-[25%] bg-sidebar ring-2 ring-sidebar"
                              }
                            >
                              <ProjectFavicon project={project} className="size-3.5" />
                            </span>
                          ))}
                        </span>
                      ) : scopedProjectGroups[0] ? (
                        <span className="flex shrink-0">
                          <ProjectFavicon project={scopedProjectGroups[0]} className="size-4" />
                        </span>
                      ) : selectedEnvironment ? (
                        <EnvironmentMachineIcon
                          aria-hidden
                          kind={
                            environmentMachineById.get(selectedEnvironment.environmentId) ??
                            "server"
                          }
                          className="size-4"
                        />
                      ) : (
                        <ListFilterIcon className="size-4" />
                      )}
                    </ComboboxTrigger>
                    {/* Refocusing the trigger after a pointer close shows its focus ring and opens its tooltip. */}
                    <ComboboxPopup
                      align="start"
                      collisionAvoidance={{ side: "flip", align: "shift" }}
                      className="w-[min(18rem,var(--available-width))] overflow-hidden"
                      finalFocus={(closeType) => closeType === "keyboard"}
                    >
                      {showsEnvironmentFilter ? (
                        <SidebarEnvironmentFilter
                          choices={environmentChoices}
                          selected={selectedEnvironment}
                          machineByEnvironmentId={environmentMachineById}
                          onSelect={setEnvironmentFilter}
                          searchInputRef={projectScopeSearchRef}
                        />
                      ) : null}
                      <ComboboxSearchInput
                        ref={projectScopeSearchRef}
                        aria-label={gt("Search projects")}
                        placeholder={gt("Search projects...")}
                        value={projectScopeMenuState.query}
                        onKeyDown={(event) => {
                          if (
                            event.defaultPrevented ||
                            event.nativeEvent.isComposing ||
                            event.keyCode === 229
                          ) {
                            return;
                          }
                          const scopeKey = highlightedProjectScopeKeyRef.current;
                          const project = scopeKey ? projectGroupByScopeKey.get(scopeKey) : null;
                          // The thread pin shortcut pins the highlighted project here.
                          if (
                            project &&
                            canPinProject(project) &&
                            isProjectPinShortcut(event, keybindings)
                          ) {
                            event.preventDefault();
                            event.stopPropagation();
                            toggleProjectGroupPin(project);
                            return;
                          }
                          if (event.ctrlKey || event.altKey || event.metaKey) return;
                          if (event.shiftKey && event.key === "Enter") {
                            if (!project) return;
                            event.preventDefault();
                            toggleProjectScopeKey(project.projectKey);
                            return;
                          }
                          if (
                            event.key !== "ContextMenu" &&
                            !(event.shiftKey && event.key === "F10")
                          ) {
                            return;
                          }
                          if (project) handleProjectScopeContextMenu(event, project);
                        }}
                        onChange={(event) =>
                          dispatchProjectScopeMenu({
                            type: "query-changed",
                            query: event.target.value,
                          })
                        }
                      />
                      <ComboboxEmpty>
                        <T>No matching projects.</T>
                      </ComboboxEmpty>
                      <ComboboxList aria-multiselectable>
                        {(item: (typeof projectScopeItems)[number]) => {
                          const project = projectGroupByScopeKey.get(item.value) ?? null;
                          const isSelected = project
                            ? projectScopeKeys.includes(item.value)
                            : projectScopeKeys.length === 0;
                          return (
                            <ComboboxItem
                              key={item.value}
                              hideIndicator
                              value={item}
                              aria-selected={isSelected}
                              // The icon badge marks selection; Base UI's single value would shade one row.
                              data-selected={undefined}
                              onContextMenu={(event) => {
                                if (project) handleProjectScopeContextMenu(event, project);
                              }}
                            >
                              <ProjectScopeRowIcon isSelected={isSelected}>
                                {project ? (
                                  <ProjectFavicon project={project} className="size-4 shrink-0" />
                                ) : (
                                  <FolderIcon className="size-4 shrink-0" />
                                )}
                              </ProjectScopeRowIcon>
                              <span className="min-w-0 truncate text-sm">{item.label}</span>
                              {project && showProjectEnvironments ? (
                                <ProjectEnvironmentBadge
                                  group={project}
                                  primaryEnvironmentId={primaryEnvironmentId}
                                  machineByEnvironmentId={environmentMachineById}
                                />
                              ) : null}
                              {project ? (
                                <ProjectRowActions
                                  pin={
                                    canPinProject(project) ? (
                                      <ProjectPinButton
                                        name={project.displayName}
                                        pinned={project.pinned}
                                        shortcutLabel={shortcutLabelForCommand(
                                          keybindings,
                                          "thread.pin",
                                        )}
                                        onToggle={() => toggleProjectGroupPin(project)}
                                      />
                                    ) : null
                                  }
                                  settings={
                                    <Button
                                      size="icon-xs"
                                      variant="ghost-muted"
                                      tabIndex={-1}
                                      aria-hidden="true"
                                      title={gt("Project settings for {project}", {
                                        project: project.displayName,
                                      })}
                                      onPointerDown={(event) => event.stopPropagation()}
                                      onClick={(event) => {
                                        void handleProjectSettings(event, project);
                                      }}
                                    >
                                      <SettingsIcon className="size-3.5" />
                                    </Button>
                                  }
                                />
                              ) : (
                                // Keeps "All projects" as tall as the project rows.
                                <span className="ml-auto size-7 shrink-0 sm:size-6" />
                              )}
                            </ComboboxItem>
                          );
                        }}
                      </ComboboxList>
                    </ComboboxPopup>
                  </Combobox>
                }
                onNewProject={openAddProjectCommandPalette}
                onNewThread={handleNewThreadClick}
                newThreadDisabled={projects.length === 0}
                newThreadShortcutLabel={newThreadShortcutLabel}
                newThreadInProjectShortcutLabel={newThreadInProjectShortcutLabel}
                showNewThreadInProjectHint={
                  !shouldCreateNewThreadInCurrentProject(
                    false,
                    scopeGroups.length,
                    projectGroups.length,
                  )
                }
                searchInputRef={threadSearchInputRef}
                searchQuery={threadSearchQuery}
                onSearchQueryChange={(value) => {
                  setThreadSearchQuery(value);
                  setSearchHighlightKey(null);
                }}
                onSearchKeyDown={handleThreadSearchKeyDown}
                isSearching={isSearchingThreads}
                searchResultCount={threadSearchResults.length}
                activeSearchResultIndex={activeSearchResultIndex}
                onClearSearch={clearThreadSearch}
              />
            )}
            {!isChatMode && focusedGroupName !== null ? (
              <SidebarGroupFocusNotice name={focusedGroupName} onExit={exitGroupFocus} />
            ) : null}
          </SidebarGroup>
        }
      >
        <SidebarGroup className="flex-1" role="presentation">
          {isSearchingThreads ? (
            threadSearchResults.length > 0 ? (
              <TooltipProvider
                key="sidebar-thread-search-tooltips-150"
                delay={150}
                closeDelay={0}
                timeout={400}
              >
                <DndContext
                  sensors={dndSensors}
                  autoScroll={false}
                  onDragStart={(event) => {
                    contextDragKeyRef.current = String(event.active.id);
                  }}
                >
                  <ul
                    ref={searchResultsListRef}
                    id="sidebar-thread-search-results"
                    role="listbox"
                    aria-label={gt("Thread search results")}
                    className="flex flex-col gap-px"
                  >
                    {threadSearchResults.map((thread, index) => {
                      const threadKey = scopedThreadKey(
                        scopeThreadRef(thread.environmentId, thread.id),
                      );
                      return (
                        <SidebarSearchResultRow
                          isSettled={activeSettledThreadKeys.has(threadKey)}
                          key={threadKey}
                          thread={thread}
                          project={
                            projectByKey.get(`${thread.environmentId}:${thread.projectId}`) ?? null
                          }
                          projectDisplayName={
                            projectDisplayNameByKey.get(
                              `${thread.environmentId}:${thread.projectId}`,
                            ) ?? null
                          }
                          environmentLabel={environmentLabelById.get(thread.environmentId) ?? null}
                          environmentMachine={
                            environmentMachineById.get(thread.environmentId) ?? "server"
                          }
                          providerEntryByInstanceId={
                            providerEntriesByEnvironment.get(thread.environmentId) ??
                            EMPTY_PROVIDER_ENTRIES
                          }
                          isHighlighted={activeSearchResultIndex === index}
                          isRouteActive={routeRowThreadKey === threadKey}
                          resultId={threadSearchResultId(index)}
                          searchMatch={
                            threadSearchMatchByKey.get(
                              threadSearchMatchKey({
                                environmentId: thread.environmentId,
                                threadId: thread.id,
                              }),
                            ) ?? null
                          }
                          searchQuery={threadSearchQuery}
                          searchMatchQuery={threadSearch.query}
                          onHighlight={() => setActiveSearchResultIndex(index)}
                          onSelect={() => selectThreadSearchResult(thread)}
                          onContextMenu={handleSearchResultContextMenu}
                          onFileDropThreads={handleThreadFileDrop}
                        />
                      );
                    })}
                  </ul>
                </DndContext>
              </TooltipProvider>
            ) : (
              <p
                role="status"
                className="px-2 py-6 text-center text-xs text-sidebar-muted-foreground"
              >
                {threadSearch.isPending
                  ? gt("Searching thread messages…")
                  : threadSearch.failed
                    ? gt("Couldn't search thread messages")
                    : gt("No threads found")}
              </p>
            )
          ) : null}
          {teamScope.team !== null && teamHasNoEnvironment && !isSearchingThreads ? (
            <SidebarTeamEmptyState team={teamScope.team} />
          ) : null}
          {!isSearchingThreads &&
          !teamHasNoEnvironment &&
          isChatMode &&
          visibleDraftSessionCount === 0 &&
          chatSidebar.dateGroups.length === 0 ? (
            <div className="flex flex-col items-center gap-2 px-2 py-6 text-center text-xs text-muted-foreground/60">
              {chatPrimaryResolution.status === "none" ? (
                <>
                  <span>
                    <T>No connected environment offers Chat</T>
                  </span>
                  <button
                    type="button"
                    onClick={handleOpenChatSettings}
                    className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-sidebar-border px-2.5 py-1 text-2xs font-medium text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
                  >
                    <T>Chat settings</T>
                  </button>
                </>
              ) : (
                <>
                  <span>
                    <T>No chats yet</T>
                  </span>
                  <button
                    type="button"
                    onClick={handleNewChatClick}
                    className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-sidebar-border px-2.5 py-1 text-2xs font-medium text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
                  >
                    <PlusIcon className="-mx-0.5 size-3" />
                    <T>New chat</T>
                  </button>
                </>
              )}
            </div>
          ) : null}
          {/* A scope can hide every active thread; say so even when its project still has settled ones. */}
          {!isSearchingThreads &&
          !teamHasNoEnvironment &&
          !isChatMode &&
          visibleDraftSessionCount === 0 &&
          (focusedGroupId !== null
            ? sectionByThreadKey.size + snoozedProjects.length === 0
            : !hasProjectFolders &&
              (groupSections === null || groupSections.length === 0) &&
              pinnedThreads.length + activeThreads.length + workingThreads.length + shelfCount ===
                0 &&
              (settledCount === 0 || scopedProjectGroups.length > 0 || selectedEnvironment)) ? (
            <div className="flex flex-col items-center gap-2 px-2 py-6 text-center text-xs text-muted-foreground/60">
              {projects.length === 0 && !selectedEnvironment && focusedGroupName === null ? (
                <>
                  <span>
                    <T>No projects yet</T>
                  </span>
                  <button
                    type="button"
                    onClick={openAddProjectCommandPalette}
                    className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-sidebar-border px-2.5 py-1 text-2xs font-medium text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
                  >
                    <PlusIcon className="-mx-0.5 size-3" />
                    <T>Add project</T>
                  </button>
                </>
              ) : selectedEnvironment ||
                scopedProjectGroups.length > 0 ||
                focusedGroupName !== null ? (
                <SidebarFilterEmptyState
                  environmentLabel={selectedEnvironment?.label ?? null}
                  projectNames={scopedProjectNames}
                  groupName={focusedGroupName}
                  hasOtherThreads={settledCount > 0 || settledHistory !== null}
                  onShowAllEnvironments={() => setEnvironmentFilter(null)}
                  onShowAllProjects={() => setProjectScopeKeys([])}
                  onUnfocus={exitGroupFocus}
                />
              ) : (
                <T>No threads yet</T>
              )}
            </div>
          ) : null}
          {!isSearchingThreads ? (
            <TooltipProvider
              key="sidebar-thread-tooltips-150"
              delay={150}
              closeDelay={0}
              timeout={400}
            >
              <DndContext
                sensors={dndSensors}
                autoScroll={isContextDrag ? false : SIDEBAR_AUTO_SCROLL}
                collisionDetection={dndCollisionDetection}
                modifiers={dndModifiers}
                onDragStart={handleThreadDragStart}
                onDragOver={handleThreadDragOver}
                onDragEnd={handleThreadDragEnd}
              >
                <SortableContext items={sortableIds} strategy={sidebarSortingStrategy}>
                  <ul
                    ref={attachTreeRef}
                    // Presentation flattens VoiceOver's list interaction boundary while preserving descendant
                    // controls.
                    role="presentation"
                    className={cn(
                      "relative flex flex-col gap-px",
                      sidebarListItems.length > 0 && "flex-1",
                      actionSweep !== null && "**:pointer-events-none",
                      // Projected rows (two boundary labels, two hints) extend the scroll range; a range that
                      // shrinks as the target changes clamps scrollTop and flips the target under a still pointer.
                      dragState !== null &&
                        "after:pointer-events-none after:absolute after:inset-x-0 after:-bottom-30 after:h-px after:content-['']",
                    )}
                  >
                    {(() => {
                      const renderThreadRow = (
                        thread: EnvironmentThreadShell,
                        section: SidebarSection,
                        // The tree row of the project folder this row sits in.
                        folderRow?: string,
                        // The tree row of the sidebar group this row sits in, outside a folder.
                        groupRow?: string,
                      ) => {
                        const threadKey = scopedThreadKey(
                          scopeThreadRef(thread.environmentId, thread.id),
                        );
                        const grouped = groupedThreadKeys.has(threadKey);
                        const canOrganize =
                          serverConfigs.has(thread.environmentId) &&
                          !teamShareIds.has(thread.environmentId);
                        const isCard =
                          section === "active" || section === "pinned" || section === "working";
                        const rowVariant = folderRow
                          ? folderRowsMultiline
                            ? "folder-multiline"
                            : "folder"
                          : isCard
                            ? "card"
                            : "slim";
                        return (
                          <SortableThreadRow
                            key={threadKey}
                            sortableId={threadKey}
                            contextDrag={isContextDrag || grouped}
                            sortableDisabled={
                              isChatMode ||
                              renamingThreadKey === threadKey ||
                              !draggableThreadKeys.has(threadKey) ||
                              optimisticDrop !== null
                            }
                            thread={thread}
                            variant={rowVariant}
                            navigationParent={
                              folderRow ??
                              groupRow ??
                              (section === "working" ||
                              section === "snoozed" ||
                              section === "settled"
                                ? `shelf:${section}`
                                : undefined)
                            }
                            variantAction={
                              section === "snoozed"
                                ? "unsnooze"
                                : section === "settled"
                                  ? "unsettle"
                                  : "settle"
                            }
                            settlementSupported={canOrganize}
                            snoozeSupported={canOrganize}
                            pinningSupported={canOrganize}
                            isPinned={thread.pinnedAt != null}
                            dropVerb={
                              dragState?.activeKey === threadKey
                                ? resolveSidebarDropVerb(dragState.activeSection, dragTargetSection)
                                : null
                            }
                            dragOverPinned={
                              dragState?.activeKey === threadKey && dragTargetSection === "pinned"
                            }
                            sweepAction={
                              actionSweep?.keys.has(threadKey) ? actionSweep.action : null
                            }
                            snoozeWakeLabelText={
                              section === "snoozed" && thread.snoozedUntil != null
                                ? snoozeWakeLabel(
                                    thread.snoozedUntil,
                                    { now: new Date().toISOString() },
                                    messages,
                                  )
                                : null
                            }
                            wokeAt={threadWokeAt(thread, {
                              now: activeSnoozeNow,
                              project: projectByKey.get(
                                `${thread.environmentId}:${thread.projectId}`,
                              ),
                            })}
                            isActive={routeRowThreadKey === threadKey}
                            revealRef={
                              routeRowThreadKey === threadKey ? revealActiveRow : undefined
                            }
                            isRouteThread={routeThreadKey === threadKey}
                            readOpensPullRequestsInRightPanel={readOpensPullRequestsInRightPanel}
                            jumpLabel={
                              showJumpHints ? (jumpLabelByKey.get(threadKey) ?? null) : null
                            }
                            currentEnvironmentId={primaryEnvironmentId}
                            environmentLabel={
                              environmentLabelById.get(thread.environmentId) ?? null
                            }
                            environmentMachine={
                              environmentMachineById.get(thread.environmentId) ?? "server"
                            }
                            scratchMachineLabel={
                              isChatMode
                                ? showChatEnvironmentBadge
                                  ? (environmentLabelById.get(thread.environmentId) ?? null)
                                  : null
                                : scratchMachineLabelFor(thread)
                            }
                            project={
                              projectByKey.get(`${thread.environmentId}:${thread.projectId}`) ??
                              null
                            }
                            projectDisplayName={
                              isChatMode
                                ? null
                                : (projectDisplayNameByKey.get(
                                    `${thread.environmentId}:${thread.projectId}`,
                                  ) ?? null)
                            }
                            providerEntryByInstanceId={
                              providerEntriesByEnvironment.get(thread.environmentId) ??
                              EMPTY_PROVIDER_ENTRIES
                            }
                            timestampFormat={timestampFormat}
                            onThreadClick={handleThreadClick}
                            onThreadActivate={navigateToThread}
                            onStartRename={startThreadRename}
                            onRenameTitleChange={setRenamingTitle}
                            onCommitRename={commitThreadRename}
                            onCancelRename={cancelThreadRename}
                            isRenaming={renamingThreadKey === threadKey}
                            renamingTitle={renamingThreadKey === threadKey ? renamingTitle : ""}
                            onContextMenu={handleThreadContextMenu}
                            onSettle={attemptSettle}
                            onActionSweepStart={startActionSweep}
                            onUnsettle={attemptUnsettle}
                            onSnooze={attemptSnooze}
                            onUnsnooze={attemptUnsnooze}
                            onUnpin={attemptUnpin}
                            onAcknowledgeWoke={acknowledgeWoke}
                            onFileDropThreads={handleThreadFileDrop}
                          />
                        );
                      };
                      const from = isContextDrag ? null : (dragState?.activeSection ?? null);
                      const items: ReactNode[] = [
                        <SidebarDraftBlock
                          key="draft-sessions"
                          draftIds={draftIds}
                          routeDraftComposer={routeDraftComposer}
                          jumpLabelByDraftId={draftJumpLabelById}
                          projectByKey={projectByKey}
                          projectDisplayNameByKey={projectDisplayNameByKey}
                          routeDraftId={routeDraftIdForRows}
                          onNavigateToDraft={navigateToDraft}
                          onDiscardDraft={(draftId) => void discardDraft(draftId)}
                          onDraftContextMenu={handleDraftContextMenu}
                        />,
                      ];
                      if (isChatMode) {
                        for (const group of chatSidebar.dateGroups) {
                          items.push(
                            <li
                              key={`chat-date-group:${group.key}`}
                              className="list-none px-2 pt-3 pb-1 text-2xs font-medium text-sidebar-muted-foreground first:pt-1"
                            >
                              {group.label}
                            </li>,
                          );
                          for (const thread of group.threads) {
                            const section =
                              chatSidebar.sectionByThreadKey.get(threadShellKey(thread)) ??
                              "active";
                            items.push(renderThreadRow(thread, section));
                          }
                        }
                        return items;
                      }
                      for (const section of groupSections ?? []) {
                        const groupRow = sidebarGroupRowId(section.group.id);
                        const sectionOf = (thread: EnvironmentThreadShell) =>
                          sectionByThreadKey.get(threadShellKey(thread)) ?? "active";
                        items.push(
                          <SidebarGroupHeader
                            key={`sidebar-group:${section.group.id}`}
                            group={section.group}
                            focused={focusedGroupId === section.group.id}
                            collapsed={section.collapsed}
                            hiddenCount={section.hiddenCount}
                            status={section.status}
                            onToggle={toggleGroup}
                            onContextMenu={handleSidebarGroupContextMenu}
                          />,
                        );
                        for (const thread of section.leadingThreads) {
                          items.push(
                            renderThreadRow(thread, sectionOf(thread), undefined, groupRow),
                          );
                        }
                        for (const folder of section.folders) {
                          const folderRowId = `${groupRow}/${sidebarFolderRowId(folder.group.projectKey)}`;
                          items.push(
                            <SidebarProjectFolderHeader
                              key={`${groupRow}/project-folder:${folder.group.projectKey}`}
                              group={folder.group}
                              rowId={folderRowId}
                              parentRowId={groupRow}
                              collapsed={folder.collapsed}
                              hiddenThreads={folder.hiddenThreads}
                              onToggle={toggleProjectFolder}
                              onNewThread={startThreadInProjectFolder}
                              onContextMenu={handleProjectFolderContextMenu}
                            />,
                          );
                          for (const thread of folder.threads) {
                            items.push(renderThreadRow(thread, sectionOf(thread), folderRowId));
                          }
                        }
                        for (const thread of section.trailingThreads) {
                          items.push(
                            renderThreadRow(thread, sectionOf(thread), undefined, groupRow),
                          );
                        }
                      }
                      if (
                        listedSidebarGroups &&
                        (focusedGroupId === SIDEBAR_UNGROUPED_ID ||
                          (focusedGroupId === null &&
                            (pinnedThreads.length + activeThreads.length + workingThreads.length >
                              0 ||
                              hasProjectFolders)))
                      ) {
                        items.push(
                          <SidebarGroupHeader
                            key="sidebar-group:ungrouped"
                            group={UNGROUPED_GROUP}
                            focused={focusedGroupId === SIDEBAR_UNGROUPED_ID}
                            collapsed={false}
                            hiddenCount={0}
                            status={null}
                            onToggle={toggleGroup}
                            onContextMenu={handleSidebarGroupContextMenu}
                          />,
                        );
                      }
                      for (const item of sidebarListItems) {
                        if (item.kind === "thread") {
                          // Folders draw active rows in their own place below.
                          if (projectFolders !== null && item.section === "active") continue;
                          items.push(renderThreadRow(threadByKey.get(item.key)!, item.section));
                          continue;
                        }
                        if (projectFolders !== null && item.marker === "active-placeholder") {
                          for (const folder of projectFolders) {
                            items.push(
                              <SidebarProjectFolderHeader
                                key={`project-folder:${folder.group.projectKey}`}
                                group={folder.group}
                                collapsed={folder.collapsed}
                                hiddenThreads={folder.hiddenThreads}
                                onToggle={toggleProjectFolder}
                                onNewThread={startThreadInProjectFolder}
                                onContextMenu={handleProjectFolderContextMenu}
                              />,
                            );
                            for (const thread of folder.threads) {
                              items.push(
                                renderThreadRow(
                                  thread,
                                  "active",
                                  sidebarFolderRowId(folder.group.projectKey),
                                ),
                              );
                            }
                          }
                          continue;
                        }
                        switch (item.marker) {
                          case "pinned-header":
                            items.push(
                              <SidebarDragBoundary
                                key="pinned-header"
                                marker="pinned-header"
                                label={gt("Pinned", { $context: "sidebar section" })}
                                visible={from !== null}
                                isDropTarget={dragTargetSection === "pinned"}
                              />,
                            );
                            break;
                          case "pinned-divider":
                            items.push(
                              <SidebarDragBoundary
                                key="pinned-divider"
                                marker="pinned-divider"
                                label={gt("Active", { $context: "sidebar section" })}
                                visible={from !== null}
                                isDropTarget={dragTargetSection === "active"}
                              />,
                            );
                            break;
                          case "active-placeholder":
                            items.push(
                              <SidebarSectionPlaceholder
                                key="active-placeholder"
                                marker="active-placeholder"
                                label={gt("Active", { $context: "sidebar section" })}
                                showHint={
                                  from !== null &&
                                  (activeThreads.length === 0 ||
                                    (from === "active" &&
                                      activeThreads.length === 1 &&
                                      dragTargetSection !== null &&
                                      dragTargetSection !== "active"))
                                }
                                isDropTarget={dragTargetSection === "active"}
                              />,
                            );
                            break;
                          case "working-header":
                            items.push(
                              <SidebarSectionHeader
                                key="working-shelf-header"
                                marker="working-header"
                                className="mt-auto"
                                label={gt("Working", { $context: "sidebar section" })}
                                count={workingThreads.length}
                                toggle={{
                                  expanded: workingShelfExpanded,
                                  onToggle: toggleWorkingShelf,
                                }}
                              />,
                            );
                            break;
                          case "snoozed-header":
                            items.push(
                              <SidebarSectionHeader
                                key="snoozed-shelf-header"
                                marker="snoozed-header"
                                className={cn(workingThreads.length === 0 && "mt-auto")}
                                label={gt("Snoozed", { $context: "sidebar section" })}
                                count={shelfCount}
                                toggle={{
                                  expanded: snoozedShelfExpanded,
                                  onToggle: toggleSnoozedShelf,
                                }}
                              />,
                            );
                            if (snoozedShelfExpanded)
                              for (const project of snoozedProjects) {
                                const target = sidebarProjectOnEnvironment(
                                  project,
                                  selectedEnvironmentId,
                                );
                                const { wakeable, snoozedUntil, snoozed, partialTotal } =
                                  readProjectGroupSnooze(target.memberProjects, snoozeNow);
                                items.push(
                                  <div
                                    key={`sleep:${project.projectKey}`}
                                    className="flex items-center gap-2 px-2 py-1 text-xs"
                                    onContextMenu={(event) => {
                                      event.preventDefault();
                                      handleProjectFolderContextMenu(
                                        project,
                                        { x: event.clientX, y: event.clientY },
                                        contextMenuSourceOf(event),
                                      );
                                    }}
                                  >
                                    <button
                                      type="button"
                                      className="flex min-w-0 flex-1 items-center gap-2 text-sidebar-foreground"
                                      aria-label={[
                                        gt("Snoozed project: {name}", {
                                          name: project.displayName,
                                        }),
                                        snoozedUntil && partialTotal !== null
                                          ? gt("Snoozed on {count} of {total} checkouts.", {
                                              count: snoozed.length,
                                              total: partialTotal,
                                            })
                                          : null,
                                      ]
                                        .filter(Boolean)
                                        .join(" ")}
                                      onClick={(event) => {
                                        const rect = event.currentTarget.getBoundingClientRect();
                                        handleProjectFolderContextMenu(
                                          project,
                                          { x: rect.left, y: rect.bottom },
                                          "keyboard",
                                        );
                                      }}
                                    >
                                      <ProjectFavicon project={project} className="size-4" />
                                      <span className="truncate">{project.displayName}</span>
                                      {snoozedUntil && partialTotal !== null ? (
                                        <span>
                                          {snoozed.length}/{partialTotal}
                                        </span>
                                      ) : (
                                        snoozedUntil && (
                                          <span className="text-muted-foreground">
                                            {snoozeWakeLabel(
                                              snoozedUntil,
                                              { now: snoozeNow },
                                              messages,
                                            )}
                                          </span>
                                        )
                                      )}
                                    </button>
                                    {wakeable.length > 0 && (
                                      <button
                                        type="button"
                                        className="text-muted-foreground hover:text-foreground"
                                        onClick={() => void wakeProjects(wakeable)}
                                      >
                                        {gt("Wake project")}
                                      </button>
                                    )}
                                  </div>,
                                );
                              }
                            break;
                          case "settled-header":
                            items.push(
                              <SidebarSectionHeader
                                key="settled-shelf-header"
                                marker="settled-header"
                                className={cn(
                                  workingThreads.length + shelfCount === 0 && "mt-auto",
                                )}
                                label={gt("Settled", { $context: "sidebar section" })}
                                count={settledCount}
                                dragging={from !== null}
                                isDropTarget={dragTargetSection === "settled"}
                                toggle={{
                                  expanded: settledShelfExpanded,
                                  onToggle: toggleSettledShelf,
                                }}
                              />,
                            );
                            break;
                          case "settled-placeholder":
                            items.push(
                              <SidebarSectionPlaceholder
                                key="settled-placeholder"
                                marker="settled-placeholder"
                                label={gt("Settled", { $context: "sidebar section" })}
                                showHint={
                                  from !== null &&
                                  (renderedSettledThreads.length === 0 ||
                                    (from === "settled" &&
                                      renderedSettledThreads.length === 1 &&
                                      dragTargetSection !== null &&
                                      dragTargetSection !== "settled"))
                                }
                                isDropTarget={dragTargetSection === "settled"}
                              />,
                            );
                            break;
                        }
                      }
                      return items;
                    })()}
                    {isChatMode && chatSidebar.unloadedCount > 0 ? (
                      <li className="list-none">
                        <button
                          type="button"
                          data-sidebar-row="chat:more"
                          aria-disabled={chatSidebar.olderSettled.loading}
                          onClick={() => {
                            if (chatSidebar.olderSettled.loading) return;
                            chatSidebar.olderSettled.retry();
                            chatSidebar.showMore();
                          }}
                          className="flex h-9 w-full cursor-pointer items-center gap-2.5 rounded-md px-2.5 text-left text-sm text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground aria-disabled:cursor-default"
                        >
                          <ChevronDownIcon aria-hidden className="size-4 shrink-0" />
                          {chatSidebar.olderSettled.loading
                            ? gt("Loading")
                            : chatSidebar.olderSettled.failed
                              ? gt("Could not load older chats. Retry")
                              : gt(
                                  "{count, plural, one {Show {count} more} other {Show {count} more}}",
                                  {
                                    count: Math.min(chatSidebar.unloadedCount, CHAT_PAGE_COUNT),
                                  },
                                )}
                        </button>
                      </li>
                    ) : null}
                    {!isChatMode &&
                    settledShelfExpanded &&
                    (hiddenSettledCount > 0 || settledHistory !== null) ? (
                      <li className="list-none">
                        <button
                          type="button"
                          data-sidebar-row="settled:more"
                          data-sidebar-parent="shelf:settled"
                          aria-disabled={olderSettledShelf.loading}
                          onClick={() => {
                            if (olderSettledShelf.loading) return;
                            if (settledHistory === "load-older")
                              return olderSettledShelf.loadOlder();
                            olderSettledShelf.retry();
                            if (settledHistory === "retry") return;
                            showMoreSettled();
                          }}
                          className="flex h-9 w-full cursor-pointer items-center gap-2.5 rounded-md px-2.5 text-left text-sm text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground aria-disabled:cursor-default"
                        >
                          {/* Plus means "add", so revealing more uses a chevron. */}
                          <ChevronDownIcon aria-hidden className="size-4 shrink-0" />
                          {olderSettledShelf.loading
                            ? gt("Loading")
                            : olderSettledShelf.failed
                              ? gt("Could not load older threads. Retry")
                              : settledHistory === "load-older"
                                ? gt("Load older threads")
                                : gt(
                                    "{count, plural, one {Show {count} more} other {Show {count} more}}",
                                    {
                                      count: Math.min(hiddenSettledCount, SETTLED_TAIL_PAGE_COUNT),
                                    },
                                  )}
                        </button>
                      </li>
                    ) : null}
                  </ul>
                </SortableContext>
              </DndContext>
            </TooltipProvider>
          ) : null}
        </SidebarGroup>
      </SidebarContent>
      <SidebarChromeFooter />
    </SidebarFolderDrop>
  );
}
