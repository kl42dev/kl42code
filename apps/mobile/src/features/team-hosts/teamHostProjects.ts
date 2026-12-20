import type { OrchestrationV2ShellSnapshot, OrchestrationV2ThreadShell } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

export interface TeamHostListScope {
  readonly isChatMode: boolean;
  readonly environmentId: string | null;
  readonly projectKey: string | null;
  readonly searchQuery: string;
}

export function showTeamHostsInCode(scope: TeamHostListScope, count: number) {
  return (
    count > 0 &&
    !scope.isChatMode &&
    scope.environmentId === null &&
    scope.projectKey === null &&
    scope.searchQuery.trim() === ""
  );
}

/**
 * Before the first connection the directory only knows the host's environment id. The approved
 * origin's host name is the next best name; its scheme, port, path and credentials are dropped.
 */
export function teamHostRowLabel(row: {
  readonly label: string;
  readonly origin: string | null;
  readonly origins: ReadonlyArray<string>;
}) {
  if (row.origin !== null && row.label.trim()) return row.label;
  for (const origin of row.origins) {
    const hostname = webHostname(origin);
    if (hostname) return hostname;
  }
  return row.label;
}

function webHostname(origin: string) {
  try {
    const url = new URL(origin);
    return url.protocol === "https:" || url.protocol === "http:"
      ? url.hostname.replace(/\.+$/, "")
      : "";
  } catch {
    return "";
  }
}

export interface TeamHostProjectGroup {
  readonly key: string;
  /** Null when the host listed a thread without its project. */
  readonly title: string | null;
  readonly threads: ReadonlyArray<OrchestrationV2ThreadShell>;
}

export type TeamHostListItem =
  | {
      readonly type: "project";
      readonly key: string;
      readonly group: TeamHostProjectGroup;
      readonly total: number;
    }
  | { readonly type: "thread"; readonly key: string; readonly thread: OrchestrationV2ThreadShell }
  | {
      readonly type: "more";
      readonly key: string;
      readonly group: TeamHostProjectGroup;
      readonly hidden: number;
    };

/** Threads each project shows before "Show more" in a team host overview. */
export const TEAM_HOST_THREADS_PER_PROJECT = 5;

const updatedMs = (thread: OrchestrationV2ThreadShell) => DateTime.toEpochMillis(thread.updatedAt);

/**
 * The host's unarchived threads by project, the most recently updated first. Subagent children stay
 * listed: a team host has no parent thread view to reach them from, and their Tools need them.
 */
export function groupTeamHostThreads(
  snapshot: OrchestrationV2ShellSnapshot,
): ReadonlyArray<TeamHostProjectGroup> {
  const titles = new Map(snapshot.projects.map((project) => [project.id, project.title]));
  const byProject = new Map<
    OrchestrationV2ThreadShell["projectId"],
    OrchestrationV2ThreadShell[]
  >();
  for (const thread of snapshot.threads) {
    if (thread.archivedAt !== null || thread.deletedAt !== null) continue;
    const rows = byProject.get(thread.projectId);
    if (rows) rows.push(thread);
    else byProject.set(thread.projectId, [thread]);
  }
  return [...byProject.entries()]
    .map(([projectId, threads]) => {
      threads.sort((left, right) => updatedMs(right) - updatedMs(left));
      return {
        key: `project:${projectId}`,
        title: titles.get(projectId) ?? null,
        threads,
      };
    })
    .sort((left, right) => updatedMs(right.threads[0]!) - updatedMs(left.threads[0]!));
}

/**
 * Rows for one virtualized list. The overview shows each project's newest `perProject` threads;
 * a selected project shows all of its threads without a header.
 */
export function teamHostListItems(
  groups: ReadonlyArray<TeamHostProjectGroup>,
  options: { readonly projectId: string | null; readonly perProject?: number },
): ReadonlyArray<TeamHostListItem> {
  const threadItem = (thread: OrchestrationV2ThreadShell): TeamHostListItem => ({
    type: "thread",
    key: `thread:${thread.id}`,
    thread,
  });
  if (options.projectId !== null) {
    return groups.find((group) => group.key === options.projectId)?.threads.map(threadItem) ?? [];
  }
  return groups.flatMap((group): TeamHostListItem[] => {
    const shown = group.threads.slice(0, options.perProject ?? TEAM_HOST_THREADS_PER_PROJECT);
    const hidden = group.threads.length - shown.length;
    return [
      { type: "project", key: group.key, group, total: group.threads.length },
      ...shown.map(threadItem),
      ...(hidden > 0 ? [{ type: "more" as const, key: `more:${group.key}`, group, hidden }] : []),
    ];
  });
}
