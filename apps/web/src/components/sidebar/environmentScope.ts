import {
  isPickableProjectMember,
  selectGroupDefaultProject,
} from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentId } from "@t3tools/contracts";

import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import type { EnvironmentPresentation } from "../../state/environments";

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

/** The project choices on an environment: those with a checkout there that is not archived. */
export function projectGroupsOnEnvironment<
  TGroup extends Pick<SidebarProjectSnapshot, "memberProjects">,
>(groups: ReadonlyArray<TGroup>, environmentId: EnvironmentId | null): ReadonlyArray<TGroup> {
  if (environmentId === null) return groups;
  return groups.filter((group) =>
    group.memberProjects.some(
      (member) => member.environmentId === environmentId && isPickableProjectMember(member),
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
    memberProjects: members,
    memberProjectRefs: group.memberProjectRefs.filter((ref) => ref.environmentId === environmentId),
  };
}

/** A project scope without a checkout on the environment reads as all projects there. */
export function projectScopeOnEnvironment(
  scopedProjectKeys: ReadonlySet<string> | null,
  environmentId: string | null,
): ReadonlySet<string> | null {
  if (scopedProjectKeys === null || environmentId === null) return scopedProjectKeys;
  const prefix = `${environmentId}:`;
  return [...scopedProjectKeys].some((key) => key.startsWith(prefix)) ? scopedProjectKeys : null;
}
