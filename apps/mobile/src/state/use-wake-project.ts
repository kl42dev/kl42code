import { useAtomValue } from "@effect/atom-react";
import {
  buildProjectGroups,
  projectGroupSnooze,
} from "@t3tools/client-runtime/state/project-grouping";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { HostOperateScope, sessionHasScope } from "@t3tools/client-runtime/state/session";
import { AsyncResult, Atom } from "effect/reactivity";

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
          sessionHasScope(
            get(environmentSession.sessionStateAtom(environmentId)),
            HostOperateScope,
          ) &&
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
    const wakeable = appAtomRegistry.get(projectSnoozeEnvironmentsAtom);
    const { snoozed } = projectGroupSnooze(group?.members.map((member) => member.project) ?? [], {
      now: new Date().toISOString(),
    });
    const targets = snoozed.filter((member) => wakeable.has(member.environmentId));
    let result: AtomCommandResult<unknown, unknown> = AsyncResult.success(undefined);
    // The thread's own machine first, so a failure elsewhere does not keep this thread quiet.
    for (const member of [
      ...targets.filter(isProject),
      ...targets.filter((target) => !isProject(target)),
    ]) {
      result = await wake(member);
      if (result._tag === "Failure") break;
    }
    return result;
  };
}
