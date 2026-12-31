import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { AuthOrchestrationOperateScope, type ProjectIconOverride } from "@t3tools/contracts";
import {
  buildProjectGroups,
  projectsSnoozedUntil,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  isAtomCommandInterrupted,
  mapAtomCommandResult,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { AsyncResult } from "effect/reactivity";
import * as Cause from "effect/Cause";
import { msg } from "gt-react";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { m } from "../i18n/messages";
import type { SidebarProjectGroupMember } from "../sidebarProjectGrouping";
import { readProjects, useProjects, useServerConfigs } from "../state/entities";
import { readEnvironment, useEnvironments } from "../state/environments";
import { projectEnvironment } from "../state/projects";
import { getClientSettings } from "./useSettings";
import { readEnvironmentScope, useEnvironmentsWithScope } from "../state/session";
import { useOrchestrationCommand } from "../state/use-orchestration-command";

export type ProjectGroupUpdate = Partial<{
  title: string;
  faviconPath: string | null;
  projectIcon: ProjectIconOverride | null;
  pinned: boolean;
  archived: boolean;
  /** Null wakes the project. */
  snoozedUntil: string | null;
}>;

type ProjectGroupMember = Pick<
  SidebarProjectGroupMember,
  "environmentId" | "id" | "environmentLabel"
>;

/**
 * Writes one update to each checkout of a project, one machine at a time, and
 * reports the first failure as a toast. Every machine must be connected first.
 */
export function useProjectGroupUpdate() {
  const serverConfigs = useServerConfigs();
  const updateProject = useOrchestrationCommand(projectEnvironment.update, {
    reportFailure: false,
  });

  const updateProjectGroup = async <TMember extends ProjectGroupMember>(
    members: ReadonlyArray<TMember>,
    input: ProjectGroupUpdate | ((member: TMember) => ProjectGroupUpdate),
    failureTitle: string,
  ): Promise<AtomCommandResult<void, unknown>> => {
    const denied = checkProjectAccess(members, failureTitle);
    if (denied) return denied;
    const unavailable = members.find((member) => {
      const environment = readEnvironment(member.environmentId);
      return environment?.connection.phase !== "connected" || !environment.serverConfig;
    });
    if (unavailable) {
      return failWith(
        failureTitle,
        unavailable.environmentLabel == null
          ? m(msg("Connect the selected environment and try again."))
          : m(
              msg("Connect {environment} and try again.", {
                environment: unavailable.environmentLabel,
              }),
            ),
      );
    }
    for (const member of members) {
      // Access can be revoked between writes.
      const revoked = checkProjectAccess([member], failureTitle);
      if (revoked) return revoked;
      const result = mapAtomCommandResult(
        await updateProject({
          environmentId: member.environmentId,
          input: {
            projectId: member.id,
            ...(typeof input === "function" ? input(member) : input),
          },
        }),
        () => undefined,
      );
      if (result._tag === "Failure") {
        reportProjectFailure(
          members.length > 1
            ? member.environmentLabel == null
              ? m(msg("{title} on the current environment", { title: failureTitle }))
              : m(
                  msg("{title} on {environment}", {
                    title: failureTitle,
                    environment: member.environmentLabel,
                  }),
                )
            : failureTitle,
          result,
        );
        return result;
      }
    }
    return AsyncResult.success(undefined);
  };

  /** Older servers drop pin and archive, so their projects do not offer them. */
  const canOrganizeProjectGroup = (members: ReadonlyArray<ProjectGroupMember>) =>
    members.every(
      (member) =>
        serverConfigs.get(member.environmentId)?.environment.capabilities.projectOrganization ===
        true,
    );

  return { updateProjectGroup, canOrganizeProjectGroup };
}

/** Pin state for a project group, shared by every list that can pin or unpin a project. */
export function useProjectPin() {
  const { updateProjectGroup, canOrganizeProjectGroup } = useProjectGroupUpdate();
  const environments = [...new Set(useProjects().map((project) => project.environmentId))].map(
    (environmentId) => ({ environmentId }),
  );
  const operableEnvironmentIds = useEnvironmentsWithScope(
    environments,
    AuthOrchestrationOperateScope,
  );
  type PinnableGroup = {
    readonly memberProjects: ReadonlyArray<ProjectGroupMember>;
    readonly pinned: boolean;
  };
  const canPinProjectGroup = (group: PinnableGroup) =>
    canOrganizeProjectGroup(group.memberProjects) &&
    group.memberProjects.every((member) => operableEnvironmentIds.has(member.environmentId));
  const setProjectGroupPinned = (group: PinnableGroup, pinned: boolean) => {
    void updateProjectGroup(
      group.memberProjects,
      { pinned },
      pinned ? m(msg("Failed to pin project")) : m(msg("Failed to unpin project")),
    );
  };
  return {
    canPinProjectGroup,
    setProjectGroupPinned,
    toggleProjectGroupPin: (group: PinnableGroup) => setProjectGroupPinned(group, !group.pinned),
  };
}

/**
 * Snooze for a project group. It reaches the connected machines only: an offline one must not keep
 * the rest awake, but a connected server too old to snooze would, so then it is not offered.
 */
export function useProjectSnooze() {
  const { updateProjectGroup } = useProjectGroupUpdate();
  const connected = useEnvironments().environments.filter(
    (environment) => environment.connection.phase === "connected" && environment.serverConfig,
  );
  const operable = useEnvironmentsWithScope(connected, AuthOrchestrationOperateScope);
  const connectedById = new Map(connected.map((entry) => [entry.environmentId, entry]));
  const connectedMembers = <TMember extends ProjectGroupMember>(members: ReadonlyArray<TMember>) =>
    members.filter((member) => connectedById.has(member.environmentId));
  const canSnoozeProjectGroup = (members: ReadonlyArray<ProjectGroupMember>) => {
    const reachable = connectedMembers(members);
    return (
      reachable.length > 0 &&
      reachable.every(
        ({ environmentId }) =>
          operable.has(environmentId) &&
          connectedById.get(environmentId)?.serverConfig?.environment.capabilities.projectSnooze ===
            true,
      )
    );
  };
  const readProjectGroupSnoozedUntil = (members: ReadonlyArray<SidebarProjectGroupMember>) =>
    projectsSnoozedUntil(connectedMembers(members));
  const setProjectGroupSnoozedUntil = (
    members: ReadonlyArray<ProjectGroupMember>,
    snoozedUntil: string | null,
  ) =>
    updateProjectGroup(
      connectedMembers(members),
      { snoozedUntil },
      snoozedUntil === null ? m(msg("Failed to wake project")) : m(msg("Failed to snooze project")),
    );
  /** Wakes the whole project a thread belongs to, on every machine that snoozed it. */
  const wakeProject = (project: Pick<EnvironmentProject, "environmentId" | "id">) => {
    const isProject = (candidate: Pick<EnvironmentProject, "environmentId" | "id">) =>
      candidate.environmentId === project.environmentId && candidate.id === project.id;
    const group = buildProjectGroups({
      projects: readProjects(),
      settings: selectProjectGroupingSettings(getClientSettings()),
    }).find((candidate) => candidate.members.some((member) => isProject(member.project)));
    const snoozed = (group?.members ?? [])
      .map((member) => member.project)
      .filter((member) => isProject(member) || member.snoozedUntil != null);
    return setProjectGroupSnoozedUntil(
      snoozed.map(({ environmentId, id }) => ({
        environmentId,
        id,
        environmentLabel: connectedById.get(environmentId)?.label ?? null,
      })),
      null,
    );
  };
  return {
    canSnoozeProjectGroup,
    readProjectGroupSnoozedUntil,
    setProjectGroupSnoozedUntil,
    wakeProject,
  };
}

/** Reports the first member this connection cannot change, and returns that failure. */
export function checkProjectAccess(
  members: ReadonlyArray<ProjectGroupMember>,
  failureTitle: string,
): AtomCommandResult<void, unknown> | null {
  const denied = members.find(
    (member) => !readEnvironmentScope(member.environmentId, AuthOrchestrationOperateScope),
  );
  return denied
    ? failWith(
        failureTitle,
        denied.environmentLabel == null
          ? m(msg("This connection cannot change projects in this environment."))
          : m(
              msg("This connection cannot change projects in {environment}.", {
                environment: denied.environmentLabel,
              }),
            ),
      )
    : null;
}

export function reportProjectFailure(title: string, result: AtomCommandResult<unknown, unknown>) {
  if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
  const error = squashAtomCommandFailure(result);
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title,
      description: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
    }),
  );
}

function failWith(title: string, message: string): AtomCommandResult<void, unknown> {
  const result = AsyncResult.failure<void, Error>(Cause.fail(new Error(message)));
  reportProjectFailure(title, result);
  return result;
}
