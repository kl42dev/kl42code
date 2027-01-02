import {
  sidebarThreadInGroup,
  type SidebarGroupsState,
} from "@t3tools/client-runtime/state/sidebar-groups";
import {
  effectiveProjectSnoozed,
  isPickableProjectMember,
  projectsSnoozedUntil,
  selectGroupDefaultProject,
} from "@t3tools/client-runtime/state/project-grouping";
import { shouldHideScratchProjectInCodeView } from "@t3tools/client-runtime/state/chat-mode";
import type { TeamScope } from "@t3tools/client-runtime/state/team-scope";
import type { EnvironmentId, ScopedProjectRef } from "@t3tools/contracts";

import {
  type ChatThreadActionContext,
  resolveThreadActionProjectRef,
} from "../../lib/chatThreadActions";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import type { EnvironmentPresentation } from "../../state/environments";
import {
  resolveScopedNewThreadProjectRef,
  shouldCreateNewThreadInCurrentProject,
} from "../Sidebar.logic";

type CodeViewContext = Parameters<typeof shouldHideScratchProjectInCodeView>[1];

export interface SidebarEnvironmentChoice {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

/** Disabled environments are left out; offline ones stay, so a dropped connection keeps the choice. */
export function sidebarEnvironmentChoices(
  environments: ReadonlyArray<
    Pick<EnvironmentPresentation, "environmentId" | "label"> & {
      readonly entry: Pick<EnvironmentPresentation["entry"], "enabled">;
    }
  >,
): SidebarEnvironmentChoice[] {
  return environments
    .filter((environment) => environment.entry.enabled)
    .map(({ environmentId, label }) => ({ environmentId, label }))
    .sort((left, right) => left.label.localeCompare(right.label));
}

/** A saved environment that is disabled or gone reads as all environments until it returns. */
export function resolveSidebarEnvironmentId(
  savedEnvironmentId: string | null,
  choices: ReadonlyArray<SidebarEnvironmentChoice>,
): EnvironmentId | null {
  return (
    choices.find((choice) => choice.environmentId === savedEnvironmentId)?.environmentId ?? null
  );
}

/** A filter with nothing to choose stays hidden, unless it is set and must stay clearable. */
export function showsSidebarEnvironmentFilter(
  choices: ReadonlyArray<SidebarEnvironmentChoice>,
  selectedEnvironmentId: EnvironmentId | null,
): boolean {
  return choices.length > 1 || selectedEnvironmentId !== null;
}

/** Projects in Code; scratch folders whose environments all list them in Chat are left out. */
export function codeProjectGroups(
  groups: ReadonlyArray<SidebarProjectSnapshot>,
  context: CodeViewContext,
): SidebarProjectSnapshot[] {
  return groups.filter(
    (group) =>
      !group.isScratch ||
      group.memberProjects.some((member) => !shouldHideScratchProjectInCodeView(member, context)),
  );
}

/** The project choices on an environment: those with a checkout there that Code lists as open. */
export function projectGroupsOnEnvironment(
  groups: ReadonlyArray<SidebarProjectSnapshot>,
  environmentId: EnvironmentId | null,
  context: CodeViewContext,
): ReadonlyArray<SidebarProjectSnapshot> {
  if (environmentId === null) return groups;
  return groups.filter((group) =>
    group.memberProjects.some(
      (member) =>
        member.environmentId === environmentId &&
        isPickableProjectMember(member) &&
        !shouldHideScratchProjectInCodeView(member, context),
    ),
  );
}

/**
 * The project as it exists on one environment, for actions that need a single checkout.
 * Its grouping identity is unchanged, so do not pin or regroup through the result.
 */
export function sidebarProjectOnEnvironment(
  group: SidebarProjectSnapshot,
  environmentId: EnvironmentId | null,
): SidebarProjectSnapshot {
  if (environmentId === null) return group;
  const members = group.memberProjects.filter((member) => member.environmentId === environmentId);
  const open = members.filter(isPickableProjectMember);
  const target =
    open.find((member) => member.environmentId === group.environmentId && member.id === group.id) ??
    selectGroupDefaultProject(open) ??
    members[0];
  if (target === undefined) return group;
  return {
    ...group,
    ...target,
    snoozedUntil: projectsSnoozedUntil(members),
    memberProjects: members,
    memberProjectRefs: group.memberProjectRefs.filter((ref) => ref.environmentId === environmentId),
  };
}

/** Where New thread and its shortcut start under the sidebar's filters; null asks for a project. */
export function resolveSidebarNewThreadProjectRef(input: {
  readonly shiftKey: boolean;
  readonly scope: TeamScope;
  readonly environmentId: EnvironmentId | null;
  /** The open projects on that environment, and those of them the user filtered to. */
  readonly openGroups: ReadonlyArray<SidebarProjectSnapshot>;
  readonly scopedGroups: ReadonlyArray<SidebarProjectSnapshot>;
  readonly projectGroupCount: number;
  readonly boringSidebarEnabled: boolean;
  readonly threadContext: ChatThreadActionContext;
}): ScopedProjectRef | null {
  const { shiftKey, scope, environmentId, openGroups, projectGroupCount } = input;
  // Shift asks for the open thread's project, wherever that is.
  const inScope = (thread: ChatThreadActionContext["activeDraftThread"] | undefined) =>
    thread && (shiftKey || scope.includes(thread.environmentId)) ? thread : null;
  const threadContext = {
    ...input.threadContext,
    activeThread: inScope(input.threadContext.activeThread),
    activeDraftThread: inScope(input.threadContext.activeDraftThread),
  };
  const onlyProjectOnEnvironment = environmentId !== null && openGroups.length === 1;
  // The folder sidebar otherwise always asks.
  const scopedGroups = input.boringSidebarEnabled ? [] : input.scopedGroups;
  const scopedProjectRef = resolveScopedNewThreadProjectRef({
    shiftKey,
    scopedProjectGroups: (onlyProjectOnEnvironment ? openGroups : scopedGroups).map((group) =>
      sidebarProjectOnEnvironment(group, environmentId),
    ),
    viewed: threadContext.activeThread ?? threadContext.activeDraftThread,
  });
  if (scopedProjectRef) return scopedProjectRef;
  return shouldCreateNewThreadInCurrentProject(shiftKey, openGroups.length, projectGroupCount)
    ? resolveThreadActionProjectRef(threadContext)
    : null;
}

export function snoozedSidebarProjects(
  projects: readonly SidebarProjectSnapshot[],
  input: {
    readonly environmentId: EnvironmentId | null;
    readonly groups: SidebarGroupsState | null;
    readonly focusedId: string | null;
    readonly now: string;
  },
) {
  return projects.filter((group) =>
    group.memberProjects.some(
      (member) =>
        (input.environmentId === null || member.environmentId === input.environmentId) &&
        effectiveProjectSnoozed(member, input) &&
        (!input.groups ||
          !input.focusedId ||
          sidebarThreadInGroup(
            input.groups,
            { environmentId: member.environmentId, projectId: member.id },
            input.focusedId,
          )),
    ),
  );
}
