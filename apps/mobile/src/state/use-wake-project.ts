import { buildProjectGroups } from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";

import { appAtomRegistry } from "./atom-registry";
import { connectedEnvironmentIdsAtom } from "./presentation";
import { useMobileProjectGroupingSettings } from "./project-grouping";
import { environmentProjects, projectEnvironment } from "./projects";
import { useAtomCommand } from "./use-atom-command";

/** Wakes a project on every connected machine that snoozed it, stopping at the first failure. */
export function useWakeProject() {
  const settings = useMobileProjectGroupingSettings();
  const updateProject = useAtomCommand(projectEnvironment.update, { reportFailure: false });
  return async (project: EnvironmentProject) => {
    const isProject = (candidate: EnvironmentProject) =>
      candidate.environmentId === project.environmentId && candidate.id === project.id;
    const connected = appAtomRegistry.get(connectedEnvironmentIdsAtom);
    const group = buildProjectGroups({
      projects: appAtomRegistry.get(environmentProjects.projectsAtom),
      settings,
    }).find((candidate) => candidate.members.some((member) => isProject(member.project)));
    const others = (group?.members ?? [])
      .map((member) => member.project)
      .filter(
        (member) =>
          !isProject(member) &&
          member.snoozedUntil != null &&
          connected.includes(member.environmentId),
      );
    const wake = (member: EnvironmentProject) =>
      updateProject({
        environmentId: member.environmentId,
        input: { projectId: member.id, snoozedUntil: null },
      });
    let result = await wake(project);
    for (const member of others) {
      if (result._tag === "Failure") break;
      result = await wake(member);
    }
    return result;
  };
}
