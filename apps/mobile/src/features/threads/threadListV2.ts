import type { HomeProjectScope } from "../home/homeThreadList";
import type { ProjectSnooze } from "@t3tools/client-runtime/state/project-grouping";
import { msg } from "gt-react-native";
import {
  canSnooze,
  effectiveSnoozed,
  hiddenByProjectSnooze,
  hasQueuedTurnStart,
  pickSnoozePreset,
  QUEUED_TURN_START_GRACE_MS,
  resolveSnoozePresets,
  snoozeWakeLabel,
  threadWokeAt,
} from "@t3tools/client-runtime/state/thread-settled";
import {
  hasUnseenRunFailure,
  type SnoozePreset,
} from "@t3tools/client-runtime/state/thread-settled";
import {
  filterChatDateGroups,
  groupChatThreadsByDate,
  type ChatDateGroup,
} from "@t3tools/client-runtime/state/chat-mode";
import type {
  EnvironmentThreadShell,
  EnvironmentProject,
} from "@t3tools/client-runtime/state/shell";
import {
  focusedSettledShelf,
  type FocusedSettledHistory,
  type OlderSettledShelfEnvironment,
} from "@t3tools/client-runtime/state/threads";
import { resolveThreadProviderStack } from "@t3tools/client-runtime/state/models";
import {
  threadSearchMatchKey,
  threadSearchSubject,
} from "@t3tools/client-runtime/state/thread-search";
import { foldSearchQuery, rankSearchItems, scoreThreadSearch } from "@t3tools/shared/paletteSearch";
import {
  createInboxReturnTracker,
  isThreadWorking,
  sortInboxThreadsByReturn,
  sortWorkingThreadsBySend,
} from "@t3tools/client-runtime/state/thread-inbox";
import {
  sortActiveThreadsByOrderKey,
  resolveSettledThreadTimestamp,
  resolveThreadActivityTimestamp,
  sortPinnedThreadsByOrderKey,
  sortSettledThreads,
} from "@t3tools/client-runtime/state/thread-sort";
import {
  isListedThreadLineage,
  recoverySuspendsLiveWork,
  type EnvironmentId,
  type ProjectId,
} from "@t3tools/contracts";
import type { SidebarGroup, SnoozePresetSetting } from "@t3tools/contracts/settings";
import {
  partitionSidebarGroups,
  resolveSidebarGroupStatus,
  SIDEBAR_UNGROUPED_ID,
  sidebarThreadInGroup,
  type SidebarGroupStatus,
  type SidebarGroupsState,
} from "@t3tools/client-runtime/state/sidebar-groups";
import type { MenuAction } from "@react-native-menu/menu";

import type { ThreadListProvider } from "../../state/thread-list-environments";
import type { ThreadMoveAvailability } from "./threadOrder";

import { relativeTime } from "../../lib/time";
import type { PendingNewTask } from "../../state/use-pending-new-tasks";
import { m, type MessageResolver } from "../../i18n/messages";

import {
  applyPendingThreadOrder,
  reconcilePendingThreadOrder,
  type PendingThreadOrder,
} from "./threadOrder";

export const threadListInboxReturns = createInboxReturnTracker();

export function resolveThreadListV2ProviderDrivers(
  thread: Pick<EnvironmentThreadShell, "providerInstanceHistory" | "modelSelection" | "runtime">,
  providers: ReadonlyArray<ThreadListProvider> | undefined,
): ReadonlyArray<string> {
  if (providers === undefined) return [];
  const stack = resolveThreadProviderStack(thread);
  const drivers = stack.flatMap((instanceId) => {
    const driver = providers.find((provider) => provider.instanceId === instanceId)?.driver;
    return driver === undefined ? [] : [driver];
  });
  const currentDriver = providers.find(
    (provider) => provider.instanceId === stack[stack.length - 1],
  )?.driver;
  return currentDriver === undefined ? [] : drivers;
}

export type ThreadListV2Status =
  | "approval"
  | "input"
  | "request"
  | "recovery"
  | "working"
  | "waiting"
  | "failed"
  | "limited"
  | "ready";
export type ThreadListV2SwipeAction = "archive" | "settle" | "unsettle" | "snooze" | "unsnooze";

/**
 * Presets for a row's snooze menu, read at the list's minute instead of the
 * clock: the compiler keys a row's memo on its inputs, so a clock read inside
 * it would keep the times from the row's first render.
 */
export function resolveThreadListV2SnoozePresets(
  input: {
    readonly secondary: "snooze" | null;
    readonly now: string;
    readonly presets: ReadonlyArray<SnoozePresetSetting> | undefined;
  },
  resolve: MessageResolver = m,
): ReadonlyArray<SnoozePreset> {
  return input.secondary === "snooze"
    ? resolveSnoozePresets(new Date(input.now), presetOptions(input.presets), resolve)
    : [];
}

function presetOptions(presets: ReadonlyArray<SnoozePresetSetting> | undefined) {
  return presets ? { presets } : {};
}

export function resolveThreadListV2SnoozeMenuSelection(input: {
  readonly event: string;
  readonly displayedPresets: ReadonlyArray<SnoozePreset>;
  readonly now: Date;
  readonly presets: ReadonlyArray<SnoozePresetSetting> | undefined;
}):
  | { readonly _tag: "selected"; readonly preset: SnoozePreset }
  | { readonly _tag: "expired" }
  | { readonly _tag: "not-snooze" } {
  if (!input.event.startsWith("snooze:")) return { _tag: "not-snooze" };
  const preset = pickSnoozePreset({
    shown: input.displayedPresets,
    id: input.event.slice("snooze:".length),
    now: input.now,
    ...presetOptions(input.presets),
    resolve: m,
  });
  return preset ? { _tag: "selected", preset } : { _tag: "expired" };
}

export function resolveThreadListV2SwipeActions(input: {
  readonly variant: "card" | "slim";
  readonly settlementSupported: boolean;
  readonly snoozeSupported: boolean;
  readonly snoozable: boolean;
  readonly snoozed?: boolean;
}): {
  readonly primary: Exclude<ThreadListV2SwipeAction, "snooze">;
  readonly secondary: "snooze" | null;
} {
  if (input.snoozed === true) {
    return { primary: "unsnooze", secondary: null };
  }
  const primary = input.settlementSupported
    ? input.variant === "slim"
      ? "unsettle"
      : "settle"
    : "archive";
  return {
    primary,
    secondary: input.snoozeSupported && input.snoozable ? "snooze" : null,
  };
}

// Nested keeps iOS menus short: UIKit scrolls a taller menu, and that scroll
// cancels press-drag-release selection.
export function layoutThreadListV2RowMenuActions(
  input: {
    readonly nested: boolean;
    readonly direct: readonly MenuAction[];
    readonly reorder: readonly MenuAction[];
    readonly pin: readonly MenuAction[];
    readonly secondary: readonly MenuAction[];
  },
  resolve: MessageResolver = m,
): MenuAction[] {
  if (!input.nested) {
    return [...input.direct, ...input.reorder, ...input.pin, ...input.secondary];
  }
  return [
    ...input.direct,
    ...input.pin,
    {
      id: "more",
      title: resolve(msg("More", { $context: "menu that holds more thread actions" })),
      image: "ellipsis.circle",
      subactions: [
        ...(input.reorder.length > 1
          ? [
              {
                id: "arrange-menu",
                title: resolve(msg("Arrange", { $context: "submenu for reordering threads" })),
                image: "arrow.up.arrow.down",
                subactions: [...input.reorder],
              },
            ]
          : input.reorder),
        ...input.secondary,
      ],
    },
  ];
}

export function resolveThreadListV2SnoozeGateExpiryMs(
  thread: Pick<
    EnvironmentThreadShell,
    | "hasPendingApprovals"
    | "hasPendingUserInput"
    | "pendingSubagentRequest"
    | "latestRun"
    | "latestUserMessageAt"
    | "runtime"
  >,
  options: { readonly now: string },
): number | null {
  if (thread.hasPendingApprovals) return null;
  if (thread.pendingSubagentRequest != null) return null;
  if (!hasQueuedTurnStart(thread, options)) return null;
  const messageAtMs = Date.parse(thread.latestUserMessageAt ?? "");
  if (Number.isNaN(messageAtMs)) return null;
  return messageAtMs + QUEUED_TURN_START_GRACE_MS;
}

/** The earliest `snoozedUntil` strictly after `nowMs`, in epoch ms. */
export function nextSnoozeWakeAfter(
  threads: ReadonlyArray<{ readonly snoozedUntil?: string | null }>,
  nowMs: number,
): number | null {
  let next: number | null = null;
  for (const thread of threads) {
    if (thread.snoozedUntil == null) continue;
    const wakeAtMs = Date.parse(thread.snoozedUntil);
    if (wakeAtMs > nowMs && (next === null || wakeAtMs < next)) next = wakeAtMs;
  }
  return next;
}

// Outside search, the clock only changes list membership/order at snooze deadlines.
export function threadListV2LayoutTime(input: {
  readonly threads: ReadonlyArray<{ readonly snoozedUntil?: string | null }>;
  readonly now: string;
  readonly searchQuery: string;
}) {
  if (input.searchQuery !== "") return input.now;
  const nowMs = Date.parse(input.now);
  if (!Number.isFinite(nowMs)) return input.now;
  let previousWakeAt: number | undefined;
  let nextWakeAt: number | undefined;
  for (const thread of input.threads) {
    if (thread.snoozedUntil == null) continue;
    const wakeAt = Date.parse(thread.snoozedUntil);
    if (!Number.isFinite(wakeAt)) continue;
    if (wakeAt <= nowMs) previousWakeAt = Math.max(previousWakeAt ?? wakeAt, wakeAt);
    else nextWakeAt = Math.min(nextWakeAt ?? wakeAt, wakeAt);
  }
  return new Date(previousWakeAt ?? (nextWakeAt === undefined ? 0 : nextWakeAt - 1)).toISOString();
}

export const THREAD_LIST_V2_SETTLED_INITIAL_COUNT = 10;
export const THREAD_LIST_V2_SETTLED_PAGE_COUNT = 25;

export function threadHasUnseenCompletion(
  thread: Pick<EnvironmentThreadShell, "latestRun" | "lastVisitedAt">,
): boolean {
  const completedAt = thread.latestRun?.completedAt;
  if (!completedAt) return false;
  const status = thread.latestRun?.status;
  if (status === "interrupted" || status === "cancelled") return false;
  const completedAtMs = Date.parse(completedAt);
  if (Number.isNaN(completedAtMs)) return false;
  if (!thread.lastVisitedAt) return false;
  const lastVisitedAtMs = Date.parse(thread.lastVisitedAt);
  if (Number.isNaN(lastVisitedAtMs)) return true;
  return completedAtMs > lastVisitedAtMs;
}

export function resolveThreadListV2WokeAt(
  thread: EnvironmentThreadShell,
  options: { readonly now: string; readonly project?: ProjectSnooze | undefined },
): string | null {
  // Older servers cannot persist an acknowledgement.
  if (thread.lastVisitedAt === undefined || thread.settledOverride === "settled") return null;
  const wokeAt = threadWokeAt(thread, options);
  const wokeAtMs = Date.parse(wokeAt ?? "");
  const lastVisitedAtMs = Date.parse(thread.lastVisitedAt ?? "");
  return !Number.isNaN(wokeAtMs) && (Number.isNaN(lastVisitedAtMs) || lastVisitedAtMs < wokeAtMs)
    ? wokeAt
    : null;
}

export function resolveThreadListV2Status(
  thread: Pick<
    EnvironmentThreadShell,
    | "hasPendingApprovals"
    | "hasPendingUserInput"
    | "pendingSubagentRequest"
    | "pendingGuestMessageCount"
    | "runtime"
    | "blockedOnThreadWait"
  >,
): ThreadListV2Status {
  if (thread.hasPendingApprovals || thread.pendingSubagentRequest === "approval") {
    return "approval";
  }
  if (thread.hasPendingUserInput || thread.pendingSubagentRequest === "user_input") {
    return "input";
  }
  // A guest is waiting on the owner; the agent's own requests come first.
  if ((thread.pendingGuestMessageCount ?? 0) > 0) {
    return "request";
  }
  if (recoverySuspendsLiveWork(thread.runtime?.managedHostRecovery)) {
    return "recovery";
  }
  if (thread.runtime?.status === "running" && thread.blockedOnThreadWait === true) {
    return "waiting";
  }
  if (
    thread.runtime !== null &&
    ["preparing", "queued", "starting", "running", "waiting"].includes(thread.runtime.status)
  ) {
    return "working";
  }
  if (thread.runtime?.status === "idle") {
    return "waiting";
  }
  if (thread.runtime?.status === "failed") {
    return thread.runtime.lastErrorClass === "usage_limit" ? "limited" : "failed";
  }
  return "ready";
}

export function threadListV2RowAccessibilityLabel(
  input: {
    readonly title: string;
    readonly variant: "card" | "slim";
    readonly woke: boolean;
    readonly statusLabel: string | undefined;
    readonly timeLabel: string;
    readonly snoozeWakeLabel: string | undefined;
    readonly providerNameLabel: string | null;
    readonly hasQueuedMessages: boolean;
    readonly regeneratingTitle: boolean;
  },
  resolve: MessageResolver = m,
): string {
  // Mirrors the row's meta line: a card shows Woke, else its status, else the time.
  const meta =
    input.variant === "slim"
      ? (input.snoozeWakeLabel ?? input.timeLabel)
      : input.woke
        ? resolve(msg("Woke", { $context: "thread came back from snooze" }))
        : (input.statusLabel ?? input.timeLabel);
  return [
    input.title,
    meta,
    input.providerNameLabel,
    input.hasQueuedMessages ? resolve(msg("messages queued to send")) : null,
    input.regeneratingTitle ? resolve(msg("regenerating title")) : null,
  ]
    .filter((part) => part !== null)
    .join(", ");
}

/** Row status: a failure the user has already opened settles to ready, like Done. */
export function resolveThreadListV2RowStatus(
  thread: Parameters<typeof resolveThreadListV2Status>[0] &
    Pick<EnvironmentThreadShell, "latestRun" | "lastVisitedAt">,
): ThreadListV2Status {
  const status = resolveThreadListV2Status(thread);
  // A runtime failure without a failed run has nothing to date it, so it stays.
  if (status !== "failed" || thread.latestRun?.status !== "failed") return status;
  return hasUnseenRunFailure(thread) ? status : "ready";
}

function parseTimestampMs(isoDate: string): number {
  const parsed = Date.parse(isoDate);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function sortThreadsForListV2<
  T extends {
    readonly id: string;
    readonly createdAt: string;
    readonly unsettledAt?: string | null | undefined;
    readonly activeOrderKey?: string | null | undefined;
    readonly environmentId?: string | undefined;
  },
>(threads: readonly T[]): T[] {
  return sortActiveThreadsByOrderKey(threads);
}

export function threadListProjectsByKey(projects: readonly EnvironmentProject[]) {
  return new Map(projects.map((project) => [`${project.environmentId}:${project.id}`, project]));
}

export function getThreadListV2OrderedSection(input: {
  readonly projectByKey?: ReadonlyMap<string, ProjectSnooze> | undefined;
  readonly threads: readonly EnvironmentThreadShell[];
  readonly section: "pinned" | "active";
  readonly pendingOrder?: PendingThreadOrder | null;
  readonly now: string;
  readonly settlementEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly snoozeEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly queuedThreadKeys?: ReadonlySet<string>;
  readonly sidebarGroups?: SidebarGroupsState | null;
}): EnvironmentThreadShell[] {
  const queuedThreadKeys = input.queuedThreadKeys?.size ? input.queuedThreadKeys : undefined;
  const threads = input.threads.filter((thread) => {
    if (thread.archivedAt !== null || !isListedThreadLineage(thread.lineage)) return false;
    if (
      (input.settlementEnvironmentIds?.has(thread.environmentId) ?? true) &&
      thread.settledOverride === "settled" &&
      queuedThreadKeys?.has(`${thread.environmentId}:${thread.id}`) !== true
    ) {
      return false;
    }
    if (
      hiddenByProjectSnooze(thread, {
        now: input.now,
        project: input.projectByKey?.get(`${thread.environmentId}:${thread.projectId}`),
      }) ||
      ((input.snoozeEnvironmentIds?.has(thread.environmentId) ?? true) &&
        effectiveSnoozed(thread, { now: input.now }))
    ) {
      return false;
    }
    return (thread.pinnedAt != null) === (input.section === "pinned");
  });
  const sectionThreads =
    input.sidebarGroups == null
      ? threads
      : partitionSidebarGroups(input.sidebarGroups, threads).ungrouped;
  const ordered =
    input.section === "pinned"
      ? sortPinnedThreadsByOrderKey(sectionThreads)
      : sortActiveThreadsByOrderKey(sectionThreads);
  const pending =
    input.pendingOrder?.section === input.section
      ? reconcilePendingThreadOrder(input.pendingOrder, ordered)
      : null;
  return applyPendingThreadOrder(ordered, input.section, pending);
}

export interface ThreadListV2Item {
  readonly thread: EnvironmentThreadShell;
  readonly variant: "card" | "slim";
  readonly snoozed: boolean;
  readonly pinned: boolean;
  readonly wokeAt: string | null;
  readonly isLast: boolean;
}

/** A Labs group above the list, holding its inbox rows (pinned, active and working). */
export interface ThreadListV2GroupLayout {
  readonly group: SidebarGroup;
  readonly collapsed: boolean;
  /** Its rows; a collapsed group keeps only the selected thread. */
  readonly items: ThreadListV2Item[];
  readonly hiddenCount: number;
  readonly status: SidebarGroupStatus | null;
  readonly focused: boolean;
}

export interface ThreadListV2Layout {
  readonly items: ThreadListV2Item[];
  readonly groups: ReadonlyArray<ThreadListV2GroupLayout>;
  /**
   * The focused group, named by the notice the screens draw outside the rows, so the list's empty
   * and search messages still show. Ungrouped uses its reserved id.
   */
  readonly focusedGroup: SidebarGroup | null;
  readonly hiddenSettledCount: number;
  /**
   * The settled rows the shelf may list, before its visible limit, for page growth. Null while a
   * group is focused: that shelf reads older pages only on demand.
   */
  readonly listedSettledThreads: ReadonlyArray<EnvironmentThreadShell> | null;
  /** What a focused shelf offers below its rows; null outside focus. */
  readonly settledHistory: FocusedSettledHistory;
  readonly workingCount: number;
  readonly workingShelfHeaderIndex: number | null;
  readonly snoozedCount: number;
  readonly snoozedShelfHeaderIndex: number | null;
  readonly settledCount: number;
  readonly settledShelfHeaderIndex: number | null;
  /** Arm a timeout here to repartition at snooze expiry rather than the next minute tick. */
  readonly nextSnoozeWakeAt: string | null;
  /** Threads listed only because their messages match the search. */
  readonly contentOnlyThreadKeys: ReadonlySet<string>;
}

export interface ThreadListV2ThreadListItem {
  readonly type: "v2-thread";
  readonly key: string;
  readonly item: ThreadListV2Item;
  readonly snoozeWakeLabelText: string | undefined;
  readonly timeLabel: string;
  readonly snoozePresetMinute: string | undefined;
  readonly showTrailingDivider: boolean;
  /** Include queued state in item equality; outbox writes do not update thread shells. */
  readonly hasQueuedMessages: boolean;
  readonly canMoveUp: boolean;
  readonly canMoveDown: boolean;
}

export interface ThreadListV2GroupListItem {
  readonly type: "v2-group";
  readonly key: string;
  /** Ungrouped uses SIDEBAR_UNGROUPED_ID; its header names itself. */
  readonly group: SidebarGroup;
  readonly expanded: boolean;
  /** Rows a collapsed group hides. */
  readonly hiddenCount: number;
  /** The hidden rows' most urgent state; null while expanded or idle. */
  readonly status: SidebarGroupStatus | null;
  readonly focused: boolean;
}

export interface ThreadListV2PendingListItem {
  readonly type: "v2-pending";
  readonly key: string;
  readonly pendingTask: PendingNewTask;
  readonly showPendingDivider: boolean;
  readonly showTrailingDivider: boolean;
}

export interface ThreadListV2WorkingShelfListItem {
  readonly type: "v2-working-shelf";
  readonly key: "v2-working-shelf";
  readonly count: number;
  readonly expanded: boolean;
  readonly disabled: boolean;
}

export interface ThreadListV2SnoozedShelfListItem {
  readonly type: "v2-snoozed-shelf";
  readonly key: "v2-snoozed-shelf";
  readonly count: number;
  readonly expanded: boolean;
  /** Include disabled state in item equality; recycled cells ignore render-closure updates. */
  readonly disabled: boolean;
}

export interface ThreadListV2SettledShelfListItem {
  readonly type: "v2-settled-shelf";
  readonly key: "v2-settled-shelf";
  readonly count: number;
  readonly expanded: boolean;
  readonly disabled: boolean;
}

export interface ThreadListV2DateHeaderListItem {
  readonly type: "v2-date-header";
  readonly key: string;
  readonly label: string;
}

export type ThreadListV2ListItem =
  | ThreadListV2DateHeaderListItem
  | ThreadListV2GroupListItem
  | ThreadListV2ThreadListItem
  | ThreadListV2PendingListItem
  | ThreadListV2WorkingShelfListItem
  | { readonly type: "v2-project"; readonly key: string; readonly scope: HomeProjectScope }
  | ThreadListV2SnoozedShelfListItem
  | ThreadListV2SettledShelfListItem;

export function isThreadListV2ListItem(value: {
  readonly type: string;
}): value is ThreadListV2ListItem {
  return (
    value.type === "v2-date-header" ||
    value.type === "v2-group" ||
    value.type === "v2-thread" ||
    value.type === "v2-pending" ||
    value.type === "v2-working-shelf" ||
    value.type === "v2-project" ||
    value.type === "v2-snoozed-shelf" ||
    value.type === "v2-settled-shelf"
  );
}

/** Compare rebuilt items by content so minute ticks and partition runs do not re-render every mounted row. */
export function threadListV2ListItemsAreEqual(
  previous: ThreadListV2ListItem,
  item: ThreadListV2ListItem,
): boolean {
  switch (item.type) {
    case "v2-date-header":
      return (
        previous.type === "v2-date-header" &&
        previous.key === item.key &&
        previous.label === item.label
      );
    case "v2-group":
      return (
        previous.type === "v2-group" &&
        previous.key === item.key &&
        previous.group.name === item.group.name &&
        previous.expanded === item.expanded &&
        previous.hiddenCount === item.hiddenCount &&
        previous.status === item.status &&
        previous.focused === item.focused
      );
    case "v2-thread":
      return (
        previous.type === "v2-thread" &&
        previous.key === item.key &&
        previous.item.thread === item.item.thread &&
        previous.item.variant === item.item.variant &&
        previous.item.snoozed === item.item.snoozed &&
        previous.item.pinned === item.item.pinned &&
        previous.item.wokeAt === item.item.wokeAt &&
        previous.snoozeWakeLabelText === item.snoozeWakeLabelText &&
        previous.timeLabel === item.timeLabel &&
        previous.snoozePresetMinute === item.snoozePresetMinute &&
        previous.showTrailingDivider === item.showTrailingDivider &&
        previous.hasQueuedMessages === item.hasQueuedMessages &&
        previous.canMoveUp === item.canMoveUp &&
        previous.canMoveDown === item.canMoveDown
      );
    case "v2-pending":
      return (
        previous.type === "v2-pending" &&
        previous.key === item.key &&
        previous.pendingTask === item.pendingTask &&
        previous.showPendingDivider === item.showPendingDivider &&
        previous.showTrailingDivider === item.showTrailingDivider
      );
    case "v2-working-shelf":
      return (
        previous.type === "v2-working-shelf" &&
        previous.count === item.count &&
        previous.expanded === item.expanded &&
        previous.disabled === item.disabled
      );
    case "v2-project":
      return previous.type === "v2-project" && previous.scope === item.scope;
    case "v2-snoozed-shelf":
      return (
        previous.type === "v2-snoozed-shelf" &&
        previous.count === item.count &&
        previous.expanded === item.expanded &&
        previous.disabled === item.disabled
      );
    case "v2-settled-shelf":
      return (
        previous.type === "v2-settled-shelf" &&
        previous.count === item.count &&
        previous.expanded === item.expanded &&
        previous.disabled === item.disabled
      );
  }
}

function resolveThreadListV2ItemTimeLabel(
  item: ThreadListV2Item,
  showSnoozeWakeLabel: boolean,
  resolve: MessageResolver,
): string {
  const { thread, variant, snoozed } = item;
  if (showSnoozeWakeLabel) return "";
  if (
    variant === "card" &&
    (resolveThreadListV2RowStatus(thread) !== "ready" ||
      item.wokeAt !== null ||
      threadHasUnseenCompletion(thread))
  )
    return "";
  const settledTimestamp =
    variant === "slim" && !snoozed ? resolveSettledThreadTimestamp(thread) : null;
  return relativeTime(
    settledTimestamp ?? resolveThreadActivityTimestamp(thread) ?? thread.createdAt,
    undefined,
    resolve,
  );
}

/** Index of a thread's row among `buildThreadListV2ListItems`, by `scopedThreadKey`; -1 if unlisted. */
export function threadListV2RowIndex(
  items: ReadonlyArray<{ readonly key: string }>,
  threadKey: string,
): number {
  return items.findIndex((item) => item.key === `v2-thread:${threadKey}`);
}

function buildPendingThreadListItems(
  pendingTasks: ReadonlyArray<PendingNewTask>,
): ThreadListV2PendingListItem[] {
  return pendingTasks.map((pendingTask, index) => ({
    type: "v2-pending",
    key: `v2-${pendingTask.key}`,
    pendingTask,
    showPendingDivider: index === 0,
    showTrailingDivider: index + 1 < pendingTasks.length,
  }));
}

export function buildThreadListV2ListItems(input: {
  readonly items: ReadonlyArray<ThreadListV2Item>;
  readonly groups?: ReadonlyArray<ThreadListV2GroupLayout>;
  /** A focused shelf's history action, which keeps the Settled header even with no loaded member. */
  readonly settledHistory?: FocusedSettledHistory;
  readonly pendingTasks: ReadonlyArray<PendingNewTask>;
  readonly workingCount?: number;
  readonly workingShelfExpanded?: boolean;
  readonly workingShelfHeaderIndex?: number | null;
  readonly snoozedCount?: number;
  readonly snoozedProjects?: readonly HomeProjectScope[] | undefined;
  readonly snoozedShelfExpanded?: boolean;
  readonly snoozedShelfHeaderIndex?: number | null;
  readonly settledCount?: number;
  readonly settledShelfExpanded?: boolean;
  readonly settledShelfHeaderIndex?: number | null;
  readonly snoozeLabelNow?: string;
  readonly snoozeEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly queuedThreadKeys?: ReadonlySet<string>;
  readonly moveAvailability?: ReadonlyMap<string, ThreadMoveAvailability>;
  readonly shelfPreferencesLoading?: boolean;
  readonly resolve?: MessageResolver;
}): ThreadListV2ListItem[] {
  const resolve = input.resolve ?? m;
  const queuedThreadKeys = input.queuedThreadKeys?.size ? input.queuedThreadKeys : undefined;
  const toThreadItem = (item: ThreadListV2Item, grouped: boolean): ThreadListV2ListItem => {
    const snoozeWakeLabelText =
      item.snoozed && item.thread.snoozedUntil != null && input.snoozeLabelNow !== undefined
        ? snoozeWakeLabel(item.thread.snoozedUntil, { now: input.snoozeLabelNow }, resolve)
        : undefined;
    // Put the clock on items so recycler equality limits ticks to rows displaying snooze preset times.
    const snoozePresetMinute =
      !item.snoozed &&
      input.snoozeLabelNow !== undefined &&
      (input.snoozeEnvironmentIds?.has(item.thread.environmentId) ?? true) &&
      canSnooze(item.thread, { now: input.snoozeLabelNow })
        ? input.snoozeLabelNow
        : undefined;
    // Grouped rows sit outside their section, so section moves do not apply to them.
    const move =
      item.variant === "card" && !grouped
        ? input.moveAvailability?.get(`${item.thread.environmentId}:${item.thread.id}`)
        : undefined;
    return {
      type: "v2-thread",
      key: `v2-thread:${item.thread.environmentId}:${item.thread.id}`,
      item,
      snoozeWakeLabelText,
      timeLabel: resolveThreadListV2ItemTimeLabel(item, snoozeWakeLabelText !== undefined, resolve),
      snoozePresetMinute,
      showTrailingDivider: false,
      hasQueuedMessages:
        queuedThreadKeys?.has(`${item.thread.environmentId}:${item.thread.id}`) === true,
      canMoveUp: move?.canMoveUp === true,
      canMoveDown: move?.canMoveDown === true,
    };
  };
  const threadItems = input.items.map((item) => toThreadItem(item, false));
  const groupItems = (input.groups ?? []).flatMap((layout): ThreadListV2ListItem[] => [
    {
      type: "v2-group",
      key: `v2-group:${layout.group.id}`,
      group: layout.group,
      expanded: !layout.collapsed,
      hiddenCount: layout.hiddenCount,
      status: layout.status,
      focused: layout.focused,
    },
    ...layout.items.map((item) => toThreadItem(item, true)),
  ]);
  const pendingItems = buildPendingThreadListItems(input.pendingTasks);
  const workingCount = input.workingCount ?? 0;
  const workingShelfHeaderIndex = input.workingShelfHeaderIndex ?? null;
  const snoozedCount = (input.snoozedCount ?? 0) + (input.snoozedProjects?.length ?? 0);
  const snoozedShelfHeaderIndex =
    input.snoozedShelfHeaderIndex ??
    (snoozedCount > 0 ? (input.settledShelfHeaderIndex ?? threadItems.length) : null);
  const settledCount = input.settledCount ?? 0;
  const settledShelfHeaderIndex = input.settledShelfHeaderIndex ?? null;
  const snoozedEnd = settledShelfHeaderIndex ?? threadItems.length;
  const workingEnd = snoozedShelfHeaderIndex ?? snoozedEnd;
  const activeEnd = workingShelfHeaderIndex ?? workingEnd;
  const result: ThreadListV2ListItem[] = [
    ...pendingItems,
    ...groupItems,
    ...threadItems.slice(0, activeEnd),
  ];
  const shelfDisabled = input.shelfPreferencesLoading === true;
  if (workingShelfHeaderIndex !== null && workingCount > 0) {
    result.push({
      type: "v2-working-shelf",
      key: "v2-working-shelf",
      count: workingCount,
      expanded: input.workingShelfExpanded === true,
      disabled: shelfDisabled,
    });
    result.push(...threadItems.slice(workingShelfHeaderIndex, workingEnd));
  }
  if (snoozedShelfHeaderIndex !== null && snoozedCount > 0) {
    result.push({
      type: "v2-snoozed-shelf",
      key: "v2-snoozed-shelf",
      count: snoozedCount,
      expanded: input.snoozedShelfExpanded === true,
      disabled: shelfDisabled,
    });
    if (input.snoozedShelfExpanded)
      for (const scope of input.snoozedProjects ?? [])
        result.push({ type: "v2-project", key: `v2-project:${scope.key}`, scope });
    result.push(...threadItems.slice(snoozedShelfHeaderIndex, snoozedEnd));
  }
  if (
    settledShelfHeaderIndex !== null &&
    (settledCount > 0 || (input.settledHistory ?? null) !== null)
  ) {
    result.push({
      type: "v2-settled-shelf",
      key: "v2-settled-shelf",
      count: settledCount,
      expanded: input.settledShelfExpanded !== false,
      disabled: shelfDisabled,
    });
    result.push(...threadItems.slice(settledShelfHeaderIndex));
  }
  return result.map((entry, index) => {
    if (entry.type !== "v2-thread" && entry.type !== "v2-pending") return entry;
    const next = result[index + 1];
    const showTrailingDivider =
      next?.type === "v2-thread" || (next?.type === "v2-pending" && !next.showPendingDivider);
    return showTrailingDivider === entry.showTrailingDivider
      ? entry
      : { ...entry, showTrailingDivider };
  });
}

const UNGROUPED_GROUP: SidebarGroup = { id: SIDEBAR_UNGROUPED_ID, name: "" };
const NO_OLDER_SETTLED_ENVIRONMENTS: ReadonlyMap<EnvironmentId, OlderSettledShelfEnvironment> =
  new Map();

// Immutable shells and field-only sorting make element-identical inputs produce identical output.
let lastSettledInput: ReadonlyArray<EnvironmentThreadShell> = [];
let lastSettledOutput: ReadonlyArray<EnvironmentThreadShell> = [];

function sortSettledThreadsReusingLast(
  settled: ReadonlyArray<EnvironmentThreadShell>,
): ReadonlyArray<EnvironmentThreadShell> {
  if (settled.length === lastSettledInput.length) {
    let same = true;
    for (let index = 0; index < settled.length; index += 1) {
      if (settled[index] !== lastSettledInput[index]) {
        same = false;
        break;
      }
    }
    if (same) return lastSettledOutput;
  }
  lastSettledInput = settled;
  lastSettledOutput = sortSettledThreads(settled);
  return lastSettledOutput;
}

/** The slim shelf a thread lists in, or null for a card in the pinned, working or active rows. */
export function resolveThreadListV2SlimShelf(
  thread: EnvironmentThreadShell,
  input: {
    readonly now: string;
    readonly supportsSettlement: boolean;
    readonly supportsSnooze: boolean;
    readonly hasQueuedMessages: boolean;
  },
): "snoozed" | "settled" | null {
  if (input.supportsSnooze && effectiveSnoozed(thread, { now: input.now })) return "snoozed";
  return input.supportsSettlement &&
    thread.settledOverride === "settled" &&
    !input.hasQueuedMessages
    ? "settled"
    : null;
}

export function buildThreadListV2Items(input: {
  readonly projectByKey?: ReadonlyMap<string, ProjectSnooze> | undefined;
  readonly pendingOrder?: PendingThreadOrder | null;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  /** Every thread a move orders, when `threads` lists only some of them. */
  readonly reorderThreads?: ReadonlyArray<EnvironmentThreadShell>;
  readonly environmentId: EnvironmentId | null;
  readonly projectRefs?: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
  }> | null;
  readonly searchQuery: string;
  readonly matchedThreadKeys?: ReadonlySet<string>;
  readonly settlementEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly snoozeEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly settledLimit?: number;
  readonly now: string;
  readonly workingShelfEnabled?: boolean;
  readonly workingShelfExpanded?: boolean;
  readonly isWorking?: (thread: EnvironmentThreadShell) => boolean;
  readonly inboxReturnAt?: (thread: EnvironmentThreadShell) => number | undefined;
  readonly snoozedShelfExpanded?: boolean;
  readonly settledShelfExpanded?: boolean;
  readonly selectedThreadKey?: string | null;
  readonly queuedThreadKeys?: ReadonlySet<string>;
  /** Whether the shelf may list a settled row yet; older settled rows load in pages. */
  readonly isListedSettled?: (thread: EnvironmentThreadShell) => boolean;
  /** Settled threads in scope that are not local (older settled threads not loaded). */
  readonly unloadedSettledCount?: number;
  /** The older settled pages per environment, for a focused shelf's on-demand reads. */
  readonly olderSettledEnvironments?: ReadonlyMap<EnvironmentId, OlderSettledShelfEnvironment>;
  /** Labs groups; null or absent leaves the list exactly as without groups. */
  readonly groups?: {
    readonly state: SidebarGroupsState;
    readonly collapsedIds: ReadonlyArray<string>;
    /** A focused group id or SIDEBAR_UNGROUPED_ID, resolved against `state`. */
    readonly focusedId?: string | null;
  } | null;
}): ThreadListV2Layout {
  const now = input.now;
  const pending =
    input.pendingOrder == null
      ? null
      : reconcilePendingThreadOrder(
          input.pendingOrder,
          getThreadListV2OrderedSection({
            ...input,
            threads: input.reorderThreads ?? input.threads,
            section: input.pendingOrder.section,
            pendingOrder: null,
            sidebarGroups: input.groups?.state ?? null,
          }),
        );
  const query = foldSearchQuery(input.searchQuery);
  const nowMs = Date.parse(now);
  const groupsInput = input.groups ?? null;
  const focusedId = groupsInput?.focusedId ?? null;
  const inFocus =
    groupsInput === null || focusedId === null
      ? null
      : (thread: EnvironmentThreadShell) =>
          sidebarThreadInGroup(groupsInput.state, thread, focusedId);
  const focusOnGroup = inFocus !== null && focusedId !== SIDEBAR_UNGROUPED_ID;
  const focusedGroup =
    groupsInput === null || focusedId === null
      ? null
      : focusedId === SIDEBAR_UNGROUPED_ID
        ? UNGROUPED_GROUP
        : (groupsInput.state.groups.find((group) => group.id === focusedId) ?? null);
  const projectKeys = input.projectRefs
    ? new Set(input.projectRefs.map((ref) => `${ref.environmentId}:${ref.projectId}`))
    : null;

  const workingShelfEnabled = input.workingShelfEnabled === true;
  const pinned: EnvironmentThreadShell[] = [];
  const active: EnvironmentThreadShell[] = [];
  const working: EnvironmentThreadShell[] = [];
  const settled: EnvironmentThreadShell[] = [];
  const snoozed: EnvironmentThreadShell[] = [];
  let nextSnoozeWakeAt: string | null = null;
  const queuedThreadKeys = input.queuedThreadKeys?.size ? input.queuedThreadKeys : undefined;
  const listedThreads = input.threads.filter(
    (thread) =>
      thread.archivedAt === null &&
      isListedThreadLineage(thread.lineage) &&
      (input.environmentId === null || thread.environmentId === input.environmentId) &&
      (projectKeys === null || projectKeys.has(`${thread.environmentId}:${thread.projectId}`)),
  );
  // The same matches as the command palette, typo fallback included. Only
  // listed threads are ranked: a hidden exact match must not turn typos off.
  const rankedMatches =
    query.length > 0
      ? rankSearchItems(listedThreads, (thread, options) =>
          scoreThreadSearch(query, threadSearchSubject(thread, null), nowMs, {
            ...options,
            picks: false,
          }),
        ).map(({ item }) => item)
      : null;
  const matchingThreads = rankedMatches === null ? null : new Set(rankedMatches);
  // Threads listed only because their messages match; only their rows show
  // the message and open at it.
  const contentOnlyThreadKeys = new Set<string>();
  const optionsFor = (thread: EnvironmentThreadShell) => ({
    now,
    project: input.projectByKey?.get(`${thread.environmentId}:${thread.projectId}`),
  });
  for (const thread of listedThreads) {
    if (!query && hiddenByProjectSnooze(thread, optionsFor(thread))) continue;
    if (matchingThreads !== null && !matchingThreads.has(thread)) {
      const key = threadSearchMatchKey({
        environmentId: thread.environmentId,
        threadId: thread.id,
      });
      if (input.matchedThreadKeys?.has(key) !== true) continue;
      contentOnlyThreadKeys.add(key);
    }
    const hasQueuedMessages =
      queuedThreadKeys?.has(`${thread.environmentId}:${thread.id}`) === true;
    const shelf = resolveThreadListV2SlimShelf(thread, {
      now,
      supportsSettlement: input.settlementEnvironmentIds?.has(thread.environmentId) ?? true,
      supportsSnooze: input.snoozeEnvironmentIds?.has(thread.environmentId) ?? true,
      hasQueuedMessages,
    });
    if (shelf === "snoozed") {
      snoozed.push(thread);
      if (
        thread.snoozedUntil != null &&
        (nextSnoozeWakeAt === null ||
          parseTimestampMs(thread.snoozedUntil) < parseTimestampMs(nextSnoozeWakeAt))
      ) {
        nextSnoozeWakeAt = thread.snoozedUntil;
      }
      continue;
    }
    if (shelf === "settled") {
      settled.push(thread);
    } else if (thread.pinnedAt != null) {
      pinned.push(thread);
    } else if (workingShelfEnabled && (input.isWorking ?? isThreadWorking)(thread)) {
      working.push(thread);
    } else {
      active.push(thread);
    }
  }

  if (rankedMatches !== null) {
    // Searching lists every match by rank across shelves, as the palette and
    // the web sidebar do, then threads listed for their messages in the
    // server's order. Each row keeps its shelf's look.
    const slim = new Set([...snoozed, ...settled]);
    const snoozedThreads = new Set(snoozed);
    const pinnedThreads = new Set(pinned);
    const threadByKey = new Map(
      listedThreads.map((thread) => [
        threadSearchMatchKey({ environmentId: thread.environmentId, threadId: thread.id }),
        thread,
      ]),
    );
    const contentOnly = [...(input.matchedThreadKeys ?? [])].flatMap((key) => {
      const thread = contentOnlyThreadKeys.has(key) ? threadByKey.get(key) : undefined;
      return thread ? [thread] : [];
    });
    const results = [...rankedMatches, ...contentOnly];
    return {
      items: results.map((thread, index) => ({
        thread,
        variant: slim.has(thread) ? "slim" : "card",
        snoozed: snoozedThreads.has(thread),
        pinned: pinnedThreads.has(thread),
        wokeAt: slim.has(thread) ? null : resolveThreadListV2WokeAt(thread, optionsFor(thread)),
        isLast: index === results.length - 1,
      })),
      groups: [],
      focusedGroup,
      hiddenSettledCount: 0,
      listedSettledThreads: [],
      settledHistory: null,
      workingCount: 0,
      workingShelfHeaderIndex: null,
      snoozedCount: 0,
      snoozedShelfHeaderIndex: null,
      settledCount: 0,
      settledShelfHeaderIndex: null,
      nextSnoozeWakeAt,
      contentOnlyThreadKeys,
    };
  }

  const sortedPinned = applyPendingThreadOrder(
    sortPinnedThreadsByOrderKey(pinned),
    "pinned",
    pending,
  );
  const sortedActive = workingShelfEnabled
    ? sortInboxThreadsByReturn(active, input.inboxReturnAt)
    : applyPendingThreadOrder(sortThreadsForListV2(active), "active", pending);
  const sortedWorking = sortWorkingThreadsBySend(working);
  const selectedThreadKey = input.selectedThreadKey ?? null;
  // Groups take the inbox rows; Snoozed and Settled stay shelves below.
  const split =
    groupsInput === null
      ? null
      : {
          pinned: partitionSidebarGroups(groupsInput.state, sortedPinned),
          active: partitionSidebarGroups(groupsInput.state, sortedActive),
          working: partitionSidebarGroups(groupsInput.state, sortedWorking),
        };
  const isSelected = (thread: EnvironmentThreadShell) =>
    `${thread.environmentId}:${thread.id}` === selectedThreadKey;
  const orderedPinned = focusOnGroup ? [] : (split?.pinned.ungrouped ?? sortedPinned);
  const orderedActive = focusOnGroup ? [] : (split?.active.ungrouped ?? sortedActive);
  const orderedWorking = focusOnGroup ? [] : (split?.working.ungrouped ?? sortedWorking);
  const groups: ThreadListV2GroupLayout[] =
    groupsInput === null || split === null
      ? []
      : groupsInput.state.groups.flatMap((group) => {
          if (focusedId !== null && group.id !== focusedId) return [];
          const pinnedMembers = split.pinned.grouped.get(group.id) ?? [];
          const members = [
            ...pinnedMembers,
            ...(split.active.grouped.get(group.id) ?? []),
            ...(split.working.grouped.get(group.id) ?? []),
          ];
          // The filters leave out the groups they empty.
          const filtered = projectKeys !== null || input.environmentId !== null;
          if (focusedId === null && members.length === 0 && filtered) return [];
          const collapsed = focusedId === null && groupsInput.collapsedIds.includes(group.id);
          const visible = collapsed ? members.filter(isSelected) : members;
          const pinnedSet = new Set(pinnedMembers);
          return [
            {
              group,
              collapsed,
              items: visible.map((thread) => ({
                thread,
                variant: "card" as const,
                snoozed: false,
                pinned: pinnedSet.has(thread),
                wokeAt: resolveThreadListV2WokeAt(thread, optionsFor(thread)),
                isLast: false,
              })),
              hiddenCount: members.length - visible.length,
              status: collapsed ? resolveSidebarGroupStatus(members) : null,
              focused: group.id === focusedId,
            },
          ];
        });
  if (
    groupsInput &&
    !focusOnGroup &&
    (orderedPinned.length + orderedActive.length + orderedWorking.length > 0 ||
      focusedId === SIDEBAR_UNGROUPED_ID)
  ) {
    groups.push({
      group: UNGROUPED_GROUP,
      focused: focusedId === SIDEBAR_UNGROUPED_ID,
      collapsed: false,
      items: [],
      hiddenCount: 0,
      status: null,
    });
  }
  const orderedSnoozed = (inFocus === null ? [...snoozed] : snoozed.filter(inFocus)).sort(
    (left, right) =>
      parseTimestampMs(left.snoozedUntil ?? "") - parseTimestampMs(right.snoozedUntil ?? ""),
  );
  const visibleWorking =
    input.workingShelfExpanded === true
      ? orderedWorking
      : orderedWorking.filter(
          (thread) => `${thread.environmentId}:${thread.id}` === selectedThreadKey,
        );
  const visibleSnoozed =
    input.snoozedShelfExpanded === true
      ? orderedSnoozed
      : orderedSnoozed.filter(
          (thread) => `${thread.environmentId}:${thread.id}` === selectedThreadKey,
        );
  const allSettled = sortSettledThreadsReusingLast(settled);
  const settledLimit = input.settledLimit ?? Number.POSITIVE_INFINITY;
  // The server cannot page by group, so a focused shelf lists all its loaded members and reads
  // older history only when asked.
  const orderedSettled = inFocus === null ? allSettled : allSettled.filter(inFocus);
  const focusedShelf =
    inFocus === null
      ? null
      : focusedSettledShelf({
          members: orderedSettled,
          environments: input.olderSettledEnvironments ?? NO_OLDER_SETTLED_ENVIRONMENTS,
        });
  const listedSettled =
    focusedShelf !== null || input.isListedSettled === undefined
      ? orderedSettled
      : orderedSettled.filter(input.isListedSettled);
  const settledTotal =
    orderedSettled.length + (focusedShelf === null ? (input.unloadedSettledCount ?? 0) : 0);
  const limitedSettled =
    focusedShelf?.visible ??
    (listedSettled.length > settledLimit ? listedSettled.slice(0, settledLimit) : listedSettled);
  const selectedSettled =
    selectedThreadKey === null ||
    limitedSettled.some((thread) => `${thread.environmentId}:${thread.id}` === selectedThreadKey)
      ? undefined
      : orderedSettled.find(
          (thread) => `${thread.environmentId}:${thread.id}` === selectedThreadKey,
        );
  const pagedSettled =
    selectedSettled === undefined ? limitedSettled : [...limitedSettled, selectedSettled];
  const visibleSettled =
    input.settledShelfExpanded !== false
      ? pagedSettled
      : pagedSettled.filter(
          (thread) => `${thread.environmentId}:${thread.id}` === selectedThreadKey,
        );

  const items: ThreadListV2Item[] = [];
  for (const thread of orderedPinned) {
    items.push({
      thread,
      variant: "card",
      snoozed: false,
      pinned: true,
      wokeAt: resolveThreadListV2WokeAt(thread, optionsFor(thread)),
      isLast: false,
    });
  }
  for (const thread of orderedActive) {
    items.push({
      thread,
      variant: "card",
      snoozed: false,
      pinned: false,
      wokeAt: resolveThreadListV2WokeAt(thread, optionsFor(thread)),
      isLast: false,
    });
  }
  const workingShelfHeaderIndex = orderedWorking.length > 0 ? items.length : null;
  for (const thread of visibleWorking) {
    items.push({
      thread,
      variant: "card",
      snoozed: false,
      pinned: false,
      wokeAt: resolveThreadListV2WokeAt(thread, optionsFor(thread)),
      isLast: false,
    });
  }
  const snoozedShelfHeaderIndex = orderedSnoozed.length > 0 ? items.length : null;
  for (const thread of visibleSnoozed) {
    items.push({
      thread,
      variant: "slim",
      snoozed: true,
      pinned: false,
      wokeAt: null,
      isLast: false,
    });
  }
  const settledHistory = focusedShelf?.history ?? null;
  // A focused shelf keeps its header while it can still read older history.
  const settledShelfHeaderIndex = settledTotal > 0 || settledHistory !== null ? items.length : null;
  for (const thread of visibleSettled) {
    items.push({
      thread,
      variant: "slim",
      snoozed: false,
      pinned: false,
      wokeAt: null,
      isLast: false,
    });
  }
  const last = items.at(-1);
  if (last) {
    items[items.length - 1] = { ...last, isLast: true };
  }
  return {
    items,
    groups,
    focusedGroup,
    hiddenSettledCount: Math.max(0, settledTotal - pagedSettled.length),
    listedSettledThreads: focusedShelf === null ? listedSettled : null,
    settledHistory,
    workingCount: orderedWorking.length,
    workingShelfHeaderIndex,
    snoozedCount: orderedSnoozed.length,
    snoozedShelfHeaderIndex,
    settledCount: settledTotal,
    settledShelfHeaderIndex,
    nextSnoozeWakeAt,
    contentOnlyThreadKeys,
  };
}

export function buildChatThreadListV2Items(
  input: {
    readonly threads: ReadonlyArray<EnvironmentThreadShell>;
    readonly pendingTasks?: ReadonlyArray<PendingNewTask>;
    /** Pre-sorted date groups cached by local day so search edits filter in place without re-sorting. */
    readonly preGrouped?: ReadonlyArray<ChatDateGroup<EnvironmentThreadShell>>;
    readonly now: string;
    readonly locale?: string;
    readonly searchQuery: string;
    readonly matchedThreadKeys?: ReadonlySet<string>;
    readonly queuedThreadKeys?: ReadonlySet<string>;
    readonly snoozeEnvironmentIds?: ReadonlySet<EnvironmentId>;
    readonly settlementEnvironmentIds?: ReadonlySet<EnvironmentId>;
  },
  resolve: MessageResolver = m,
): {
  readonly items: ReadonlyArray<ThreadListV2ListItem>;
  readonly contentOnlyThreadKeys: ReadonlySet<string>;
} {
  const query = foldSearchQuery(input.searchQuery);
  const nowDate = new Date(input.now);
  const nowMs = Number.isNaN(nowDate.getTime()) ? 0 : nowDate.getTime();
  const contentOnlyThreadKeys = new Set<string>();
  const baseGroups =
    input.preGrouped ??
    groupChatThreadsByDate(input.threads, nowDate, {
      ...(input.locale !== undefined ? { locale: input.locale } : {}),
      resolve,
    });
  const groups =
    query.length > 0
      ? (() => {
          const titleMatches = new Set(
            rankSearchItems(
              baseGroups.flatMap((group) => group.threads),
              (thread, options) =>
                scoreThreadSearch(query, threadSearchSubject(thread, null), nowMs, {
                  ...options,
                  picks: false,
                }),
            ).map(({ item }) => item),
          );
          return filterChatDateGroups(baseGroups, (thread) => {
            if (titleMatches.has(thread)) return true;
            const matchKey = threadSearchMatchKey({
              environmentId: thread.environmentId,
              threadId: thread.id,
            });
            if (!input.matchedThreadKeys?.has(matchKey)) return false;
            contentOnlyThreadKeys.add(matchKey);
            return true;
          });
        })()
      : baseGroups;
  const snoozePresetMinute = `${input.now.slice(0, 16)}:00.000Z`;
  const pendingQuery = input.searchQuery.trim().toLocaleLowerCase();
  const listItems: ThreadListV2ListItem[] = buildPendingThreadListItems(
    (input.pendingTasks ?? []).filter(
      (task) => pendingQuery.length === 0 || task.title.toLocaleLowerCase().includes(pendingQuery),
    ),
  );
  for (const group of groups) {
    listItems.push({
      type: "v2-date-header",
      key: `v2-date:${group.key}`,
      label: group.label,
    });
    group.threads.forEach((thread, index) => {
      const hasQueuedMessages =
        input.queuedThreadKeys?.has(`${thread.environmentId}:${thread.id}`) === true;
      const supportsSnooze = input.snoozeEnvironmentIds?.has(thread.environmentId) ?? true;
      const supportsSettlement = input.settlementEnvironmentIds?.has(thread.environmentId) ?? true;
      const slimShelf = resolveThreadListV2SlimShelf(thread, {
        now: input.now,
        supportsSettlement,
        supportsSnooze,
        hasQueuedMessages,
      });
      const snoozed = slimShelf === "snoozed";
      const variant: ThreadListV2Item["variant"] = slimShelf !== null ? "slim" : "card";
      const wokeAt = !snoozed ? resolveThreadListV2WokeAt(thread, { now: input.now }) : null;
      const snoozeWakeLabelText =
        snoozed && thread.snoozedUntil != null
          ? snoozeWakeLabel(thread.snoozedUntil, { now: snoozePresetMinute }, resolve)
          : undefined;
      const item: ThreadListV2Item = {
        thread,
        variant,
        snoozed,
        pinned: thread.pinnedAt != null,
        wokeAt,
        isLast: index === group.threads.length - 1,
      };
      listItems.push({
        type: "v2-thread",
        key: `v2-thread:${thread.environmentId}:${thread.id}`,
        item,
        showTrailingDivider: index < group.threads.length - 1,
        snoozePresetMinute:
          !snoozed && supportsSnooze && canSnooze(thread, { now: snoozePresetMinute })
            ? snoozePresetMinute
            : undefined,
        snoozeWakeLabelText,
        timeLabel: resolveThreadListV2ItemTimeLabel(
          item,
          snoozeWakeLabelText !== undefined,
          resolve,
        ),
        hasQueuedMessages,
        canMoveUp: false,
        canMoveDown: false,
      });
    });
  }
  return { items: listItems, contentOnlyThreadKeys };
}
