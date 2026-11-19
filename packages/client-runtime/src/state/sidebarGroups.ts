import type { SidebarGroup, SidebarGroupAssignments } from "@t3tools/contracts/settings";

import type { EnvironmentThreadShell } from "./models.ts";

/**
 * Personal sidebar groups. Membership is keyed by concrete environment-scoped ids, so the same
 * project or thread id in two environments never collides, and a logical project combined
 * across checkouts is assigned per concrete checkout. A thread's own assignment, including
 * "ungrouped", wins over its project's.
 */
export const SIDEBAR_GROUP_UNGROUPED = "ungrouped";

export interface SidebarGroupsState {
  readonly groups: ReadonlyArray<SidebarGroup>;
  readonly assignments: SidebarGroupAssignments;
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
  return `project:${ref.environmentId}:${ref.projectId}`;
}

export function sidebarGroupThreadKey(thread: Pick<ThreadRef, "environmentId" | "id">): string {
  return `thread:${thread.environmentId}:${thread.id}`;
}

/** Groups apply only while the Labs switch is on and at least one group exists. */
export function sidebarGroupsActive(enabled: boolean, state: SidebarGroupsState): boolean {
  return enabled && state.groups.length > 0;
}

function knownGroupId(state: SidebarGroupsState, value: string | undefined): string | null {
  if (value === undefined || value === SIDEBAR_GROUP_UNGROUPED) return null;
  return state.groups.some((group) => group.id === value) ? value : null;
}

function projectGroupId(state: SidebarGroupsState, ref: ProjectRef): string | null {
  return knownGroupId(state, state.assignments[sidebarGroupProjectKey(ref)]);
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

/** `groupId` null moves every checkout to Ungrouped. Threads with their own assignment stay put. */
export function assignSidebarProjects(
  state: SidebarGroupsState,
  refs: ReadonlyArray<ProjectRef>,
  groupId: string | null,
): SidebarGroupsState {
  const assignments = { ...state.assignments };
  for (const ref of refs) {
    const key = sidebarGroupProjectKey(ref);
    if (groupId === null) delete assignments[key];
    else assignments[key] = groupId;
  }
  return { groups: state.groups, assignments };
}

/**
 * `groupId` null puts threads in Ungrouped: an explicit "ungrouped" where the project would
 * otherwise pull the thread into a group, and no entry where it would not.
 */
export function assignSidebarThreads(
  state: SidebarGroupsState,
  threads: ReadonlyArray<ThreadRef>,
  groupId: string | null,
): SidebarGroupsState {
  const assignments = { ...state.assignments };
  for (const thread of threads) {
    const key = sidebarGroupThreadKey(thread);
    if (groupId !== null) {
      assignments[key] = groupId;
    } else if (
      projectGroupId(state, {
        environmentId: thread.environmentId,
        projectId: thread.projectId,
      }) !== null
    ) {
      assignments[key] = SIDEBAR_GROUP_UNGROUPED;
    } else {
      delete assignments[key];
    }
  }
  return { groups: state.groups, assignments };
}

export function createSidebarGroup(
  state: SidebarGroupsState,
  group: SidebarGroup,
): SidebarGroupsState {
  const name = group.name.trim();
  if (name.length === 0 || state.groups.some((existing) => existing.id === group.id)) return state;
  return { groups: [...state.groups, { id: group.id, name }], assignments: state.assignments };
}

/**
 * Removes the group and only its sidebar membership; projects and threads are untouched. Its
 * displayed members land in Ungrouped: a thread assigned to it gets an explicit "ungrouped" when
 * its project sits in another group, so deleting never moves it somewhere else. `threadProjects`
 * names each thread's project; a thread it does not know is made explicitly Ungrouped.
 */
export function deleteSidebarGroup(
  state: SidebarGroupsState,
  groupId: string,
  threadProjects: ReadonlyMap<string, ProjectRef>,
): SidebarGroupsState {
  const groups = state.groups.filter((group) => group.id !== groupId);
  const remaining: SidebarGroupsState = { groups, assignments: state.assignments };
  const assignments: Record<string, string> = {};
  for (const [key, value] of Object.entries(state.assignments)) {
    if (value !== groupId) {
      assignments[key] = value;
      continue;
    }
    if (!key.startsWith("thread:")) continue;
    const project = threadProjects.get(key);
    if (project === undefined || projectGroupId(remaining, project) !== null) {
      assignments[key] = SIDEBAR_GROUP_UNGROUPED;
    }
  }
  return { groups, assignments };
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

const ACTIVE_RUN_STATUSES: ReadonlySet<string> = new Set([
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
]);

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
    if (!running && thread.runtime != null && ACTIVE_RUN_STATUSES.has(thread.runtime.status)) {
      running = true;
    }
  }
  return running ? "running" : null;
}

/** Accessible group name that says the status in words, not only by color. */
export function sidebarGroupAccessibleName(input: {
  readonly name: string;
  readonly collapsed: boolean;
  readonly threadCount: number;
  readonly status: SidebarGroupStatus | null;
}): string {
  const parts = [`${input.name} group`];
  if (input.collapsed) {
    parts.push(`${input.threadCount} ${input.threadCount === 1 ? "thread" : "threads"}`);
    if (input.status === "action") parts.push("needs your action");
    else if (input.status === "running") parts.push("agent running");
  }
  return parts.join(", ");
}
