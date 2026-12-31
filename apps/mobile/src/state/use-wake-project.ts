import { useAtomValue } from "@effect/atom-react";
import {
  buildProjectGroups,
  projectGroupSnooze,
} from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { sessionCanChangeProjects } from "@t3tools/client-runtime/state/session";
import { Atom } from "effect/reactivity";

import { appAtomRegistry } from "./atom-registry";
import { connectedEnvironmentIdsAtom } from "./presentation";
import { useMobileProjectGroupingSettings } from "./project-grouping";
import { environmentProjects, projectEnvironment } from "./projects";
import { serverEnvironment } from "./server";
import { environmentSession } from "./session";
import { useAtomCommand } from "./use-atom-command";

/** Connected machines that can snooze a project and let this connection do it. */
export const projectSnoozeEnvironmentsAtom = Atom.make(
  (get) =>
    new Set(
      get(connectedEnvironmentIdsAtom).filter(
        (environmentId) =>
          sessionCanChangeProjects(get(environmentSession.sessionStateAtom(environmentId))) &&
          get(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities
            .projectSnooze === true,
      ),
    ),
).pipe(Atom.withLabel("mobile-project-snooze-environments"));

/**
 * Wakes a project on every machine where it is still snoozed, stopping at the first failure.
 * Null when this connection cannot wake it on its own machine.
 */
export function useWakeProject(project: EnvironmentProject | null) {
  const settings = useMobileProjectGroupingSettings();
  const updateProject = useAtomCommand(projectEnvironment.update, { reportFailure: false });
  const environments = useAtomValue(projectSnoozeEnvironmentsAtom);
  if (project === null || !environments.has(project.environmentId)) return null;
  return async () => {
    const wake = (member: EnvironmentProject) =>
      updateProject({
        environmentId: member.environmentId,
        input: { projectId: member.id, snoozedUntil: null },
      });
    const isProject = (candidate: EnvironmentProject) =>
      candidate.environmentId === project.environmentId && candidate.id === project.id;
    const group = buildProjectGroups({
      projects: appAtomRegistry.get(environmentProjects.projectsAtom),
      settings,
    }).find((candidate) => candidate.members.some((member) => isProject(member.project)));
    const { snoozed } = projectGroupSnooze(group?.members.map((member) => member.project) ?? [], {
      now: new Date().toISOString(),
    });
    const wakeable = appAtomRegistry.get(projectSnoozeEnvironmentsAtom);
    let result = await wake(project);
    for (const member of snoozed) {
      if (result._tag === "Failure") break;
      if (!isProject(member) && wakeable.has(member.environmentId)) result = await wake(member);
    }
    return result;
  };
}
