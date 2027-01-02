import { type ProjectMutation } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { type ProjectCloneTracker } from "./ProjectCloneTracker.ts";
import { ProjectInvalidError, type ProjectService } from "./ProjectService.ts";

type ProjectMutations = Pick<ProjectService["Service"], "create" | "delete" | "update">;

export const projectMutationOperation = Effect.fn("projectMutationOperation")(function* (
  projects: ProjectMutations,
  mutation: ProjectMutation,
  admission: "client" | "operator" | undefined = undefined,
) {
  switch (mutation.type) {
    case "project.create":
      return yield* projects.create(
        {
          commandId: mutation.commandId,
          projectId: mutation.projectId,
          title: mutation.title,
          workspaceRoot: mutation.workspaceRoot,
          ...(mutation.createWorkspaceRootIfMissing === undefined
            ? {}
            : { createWorkspaceRootIfMissing: mutation.createWorkspaceRootIfMissing }),
          ...(mutation.defaultModelSelection === undefined
            ? {}
            : { defaultModelSelection: mutation.defaultModelSelection }),
          ...(mutation.scripts === undefined ? {} : { scripts: mutation.scripts }),
          ...(mutation.trackedFolders === undefined
            ? {}
            : { trackedFolders: mutation.trackedFolders }),
        },
        admission !== undefined,
      );

    case "project.update":
      if (mutation.checkoutAdmission !== undefined && admission !== "operator")
        return yield* new ProjectInvalidError({
          projectId: mutation.projectId,
          detail: "Checkout confirmation requires project add on the destination server.",
        });
      if (mutation.checkoutAdmission !== undefined)
        return yield* projects.update(
          { commandId: mutation.commandId, projectId: mutation.projectId },
          mutation.checkoutAdmission,
        );
      return yield* projects.update(
        {
          commandId: mutation.commandId,
          projectId: mutation.projectId,
          ...(mutation.title === undefined ? {} : { title: mutation.title }),
          ...(mutation.workspaceRoot === undefined
            ? {}
            : { workspaceRoot: mutation.workspaceRoot }),
          ...(mutation.defaultModelSelection === undefined
            ? {}
            : { defaultModelSelection: mutation.defaultModelSelection }),
          ...(mutation.autoPull === undefined ? {} : { autoPull: mutation.autoPull }),
          ...(mutation.projectIcon === undefined ? {} : { projectIcon: mutation.projectIcon }),
          ...(mutation.faviconPath === undefined ? {} : { faviconPath: mutation.faviconPath }),
          ...(mutation.defaultThreadEnvMode === undefined
            ? {}
            : { defaultThreadEnvMode: mutation.defaultThreadEnvMode }),
          ...(mutation.scripts === undefined ? {} : { scripts: mutation.scripts }),
          ...(mutation.trackedFolders === undefined
            ? {}
            : { trackedFolders: mutation.trackedFolders }),
          ...(mutation.trackFolders === undefined ? {} : { trackFolders: mutation.trackFolders }),
          ...(mutation.untrackFolders === undefined
            ? {}
            : { untrackFolders: mutation.untrackFolders }),
          ...(mutation.pinned === undefined ? {} : { pinned: mutation.pinned }),
          ...(mutation.archived === undefined ? {} : { archived: mutation.archived }),
          ...(mutation.snoozedUntil === undefined ? {} : { snoozedUntil: mutation.snoozedUntil }),
        },
        admission === undefined ? undefined : true,
      );

    case "project.delete":
      return yield* projects.delete({
        commandId: mutation.commandId,
        projectId: mutation.projectId,
        ...(mutation.force === undefined ? {} : { force: mutation.force }),
      });
  }
});

// A disconnect after deletion commits must not leave the in-memory clone record behind.
export const mutateProjectWithClone = Effect.fn("mutateProjectWithClone")(function* (
  projects: ProjectMutations,
  clones: Pick<ProjectCloneTracker["Service"], "discard">,
  mutation: ProjectMutation,
  admission: "client" | "operator" | undefined = undefined,
) {
  if (mutation.type !== "project.delete")
    return yield* projectMutationOperation(projects, mutation, admission);
  return yield* projectMutationOperation(projects, mutation).pipe(
    Effect.tap(() => clones.discard(mutation.projectId)),
    Effect.uninterruptible,
  );
});
