import type { SidebarGroup, SidebarGroupAssignments } from "@t3tools/contracts/settings";

import type { EnvironmentThreadShell } from "./models.ts";

const SIDEBAR_GROUP_UNGROUPED = "ungrouped";

export interface SidebarGroupsState {
  readonly groups: ReadonlyArray<SidebarGroup>;
  readonly assignments: SidebarGroupAssignments;
  readonly projectKeysByRef?: ReadonlyMap<string, string>;
}

interface ProjectRef {
  readonly environmentId: string;
  readonly projectId: string;
}

interface ThreadRef {
  readonly environmentId: string;
  readonly id: string;
  readonly projectId: string;
}

function sidebarGroupProjectKey(ref: ProjectRef): string {
  return `project:${JSON.stringify([ref.environmentId, ref.projectId])}`;
}

function sidebarGroupThreadKey(thread: Pick<ThreadRef, "environmentId" | "id">): string {
  return `thread:${JSON.stringify([thread.environmentId, thread.id])}`;
}

function logicalProjectAssignmentKey(key: string): string {
  return `logical-project:${key}`;
}

export function indexSidebarGroupProjects(
  projects: ReadonlyArray<{
    readonly key: string;
    readonly memberProjectRefs: readonly ProjectRef[];
  }>,
): ReadonlyMap<string, string> {
  const keys = new Map<string, string>();
  for (const project of projects) {
    for (const ref of project.memberProjectRefs) keys.set(sidebarGroupProjectKey(ref), project.key);
  }
  return keys;
}

/** Groups apply only while the Labs switch is on and at least one group exists. */
export function sidebarGroupsActive(enabled: boolean, state: SidebarGroupsState): boolean {
  return enabled && state.groups.length > 0;
}

const groupIdsByGroups = new WeakMap<ReadonlyArray<SidebarGroup>, ReadonlySet<string>>();

function knownGroupId(state: SidebarGroupsState, value: string | undefined): string | null {
  if (value === undefined || value === SIDEBAR_GROUP_UNGROUPED) return null;
  let groupIds = groupIdsByGroups.get(state.groups);
  if (groupIds === undefined) {
    groupIds = new Set(state.groups.map((group) => group.id));
    groupIdsByGroups.set(state.groups, groupIds);
  }
  return groupIds.has(value) ? value : null;
}

function projectGroupId(state: SidebarGroupsState, ref: ProjectRef): string | null {
  const refKey = sidebarGroupProjectKey(ref);
  const explicit = state.assignments[refKey];
  if (explicit === SIDEBAR_GROUP_UNGROUPED) return null;
  const logicalKey = state.projectKeysByRef?.get(refKey);
  return (
    knownGroupId(state, explicit) ??
    (logicalKey === undefined
      ? null
      : knownGroupId(state, state.assignments[logicalProjectAssignmentKey(logicalKey)]))
  );
}

/** The group a thread shows in, or null for Ungrouped. A stale group id falls back to the project. */
export function resolveSidebarThreadGroupId(
  state: SidebarGroupsState,
  thread: ThreadRef,
): string | null {
  const explicit = state.assignments[sidebarGroupThreadKey(thread)];
  if (explicit === SIDEBAR_GROUP_UNGROUPED) return null;
  return (
    knownGroupId(state, explicit) ??
    projectGroupId(state, { environmentId: thread.environmentId, projectId: thread.projectId })
  );
}

/** The group every checkout of a logical project shares: null for Ungrouped, undefined when they differ. */
export function resolveSidebarProjectGroupId(
  state: SidebarGroupsState,
  refs: ReadonlyArray<ProjectRef>,
): string | null | undefined {
  const ids = new Set(refs.map((ref) => projectGroupId(state, ref)));
  return ids.size === 1 ? [...ids][0] : undefined;
}

/** Splits threads by group, keeping each list in input order. */
export function partitionSidebarGroups<T extends ThreadRef>(
  state: SidebarGroupsState,
  threads: ReadonlyArray<T>,
): { readonly grouped: ReadonlyMap<string, T[]>; readonly ungrouped: T[] } {
  const grouped = new Map<string, T[]>();
  const ungrouped: T[] = [];
  for (const thread of threads) {
    const groupId = resolveSidebarThreadGroupId(state, thread);
    if (groupId === null) {
      ungrouped.push(thread);
      continue;
    }
    const list = grouped.get(groupId);
    if (list) list.push(thread);
    else grouped.set(groupId, [thread]);
  }
  return { grouped, ungrouped };
}

export function assignSidebarProjects(
  state: SidebarGroupsState,
  refs: ReadonlyArray<ProjectRef>,
  groupId: string | null,
  logicalProjectKey?: string,
): SidebarGroupsState {
  const assignments = { ...state.assignments };
  // The logical assignment covers newly discovered checkouts. Concrete assignments survive a
  // change in the project's grouping mode.
  if (logicalProjectKey !== undefined) {
    const key = logicalProjectAssignmentKey(logicalProjectKey);
    if (groupId === null) delete assignments[key];
    else assignments[key] = groupId;
  }
  for (const ref of refs) {
    assignments[sidebarGroupProjectKey(ref)] = groupId ?? SIDEBAR_GROUP_UNGROUPED;
  }
  return { ...state, assignments };
}

export function assignSidebarThreads(
  state: SidebarGroupsState,
  threads: ReadonlyArray<ThreadRef>,
  groupId: string | null,
): SidebarGroupsState {
  const assignments = { ...state.assignments };
  for (const thread of threads) {
    assignments[sidebarGroupThreadKey(thread)] = groupId ?? SIDEBAR_GROUP_UNGROUPED;
  }
  return { ...state, assignments };
}

export function createSidebarGroup(
  state: SidebarGroupsState,
  group: SidebarGroup,
): SidebarGroupsState {
  const name = group.name.trim();
  if (name.length === 0 || state.groups.some((existing) => existing.id === group.id)) return state;
  return { ...state, groups: [...state.groups, { id: group.id, name }] };
}

export function deleteSidebarGroup(state: SidebarGroupsState, groupId: string): SidebarGroupsState {
  const groups = state.groups.filter((group) => group.id !== groupId);
  const assignments: Record<string, string> = {};
  for (const [key, value] of Object.entries(state.assignments)) {
    if (value !== groupId) {
      assignments[key] = value;
    } else if (key.startsWith("thread:") || key.startsWith("project:")) {
      // A concrete member may otherwise inherit a different logical assignment on reconnect.
      assignments[key] = SIDEBAR_GROUP_UNGROUPED;
    }
  }
  return { ...state, groups, assignments };
}

export type SidebarGroupStatus = "action" | "running";

type StatusThread = Pick<
  EnvironmentThreadShell,
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "pendingSubagentRequest"
  | "pendingGuestMessageCount"
  | "runtime"
>;

/** The sidebar's attention states: an approval, a question, a guest message, or a usage limit. */
function threadNeedsAction(thread: StatusThread): boolean {
  return (
    thread.hasPendingApprovals ||
    thread.hasPendingUserInput ||
    thread.pendingSubagentRequest != null ||
    (thread.pendingGuestMessageCount ?? 0) > 0 ||
    (thread.runtime?.status === "failed" && thread.runtime.lastErrorClass === "usage_limit")
  );
}

/**
 * A collapsed group's indicator. A needed action outranks a running agent: the run finishes on
 * its own, the action waits for the user. Idle groups have none. Stops at the first action.
 */
export function resolveSidebarGroupStatus(
  threads: Iterable<StatusThread>,
): SidebarGroupStatus | null {
  let running = false;
  for (const thread of threads) {
    if (threadNeedsAction(thread)) return "action";
    if (thread.runtime?.status === "running") running = true;
  }
  return running ? "running" : null;
}
