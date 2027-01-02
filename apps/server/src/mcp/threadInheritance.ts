import {
  CommandId,
  ProviderDriverKind,
  DEFAULT_SERVER_SETTINGS,
  resolveEffectiveActivePromptSkills,
  type OrchestrationV2AppThread,
  type OrchestrationV2ThreadInheritance,
} from "@t3tools/contracts";
import { onlyOffToolOverrides } from "@t3tools/shared/agentTools";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { ProjectService } from "../project/ProjectService.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import { ServerSettingsService } from "../serverSettings.ts";

const isDriver = Schema.is(ProviderDriverKind);

export const makeThreadInheritance = Effect.gen(function* () {
  const settingsService = Option.getOrUndefined(yield* Effect.serviceOption(ServerSettingsService));
  const projects = Option.getOrUndefined(yield* Effect.serviceOption(ProjectService));
  const fs = Option.getOrUndefined(yield* Effect.serviceOption(FileSystem.FileSystem));
  const path = Option.getOrUndefined(yield* Effect.serviceOption(Path.Path));
  const loader =
    fs && path
      ? yield* T3ProjectFileLoader.make.pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
        )
      : undefined;
  return Effect.fn("Mcp.threadInheritance")(function* (
    thread: OrchestrationV2AppThread,
    targetProjectId: OrchestrationV2AppThread["projectId"] | null,
    admittedDriver?: ProviderDriverKind,
  ): Effect.fn.Return<OrchestrationV2ThreadInheritance> {
    const settings = settingsService
      ? yield* settingsService.getSettings.pipe(Effect.orElseSucceed(() => DEFAULT_SERVER_SETTINGS))
      : DEFAULT_SERVER_SETTINGS;
    const local = targetProjectId === thread.projectId;
    const project = local ? undefined : settings.projectSettingsOverrides[thread.projectId];
    const instance = thread.modelSelection.instanceId;
    const driver =
      admittedDriver ??
      settings.providerInstances[instance]?.driver ??
      (isDriver(instance) ? instance : undefined);
    const overrides = project?.activePromptSkillsByDriver;
    const driverPins =
      driver !== undefined && overrides && Object.hasOwn(overrides, driver)
        ? overrides[driver]
        : undefined;
    let projectFile: readonly string[] | undefined;
    if (
      !local &&
      loader &&
      settings.activePromptsEnabled &&
      thread.activePromptSkills === undefined &&
      driverPins === undefined &&
      project?.defaultActivePromptSkills === undefined
    ) {
      const cwd =
        thread.worktreePath ??
        (projects
          ? Option.getOrUndefined(
              yield* projects
                .getById(thread.projectId)
                .pipe(Effect.orElseSucceed(() => Option.none())),
            )?.workspaceRoot
          : undefined);
      if (cwd) projectFile = Option.getOrUndefined(yield* loader.load(cwd))?.library?.activePrompts;
    }
    const { effective } = resolveEffectiveActivePromptSkills({
      enabled: settings.activePromptsEnabled,
      thread: thread.activePromptSkills,
      driver: driverPins,
      project: project?.defaultActivePromptSkills,
      projectFile,
      environment: settings.defaultActivePromptSkills,
    });
    const policy = thread.contextPolicy ?? project?.contextPolicy;
    const revision =
      thread.contextPolicy === undefined
        ? project?.contextPolicyRevision
        : thread.contextPolicyRevision;
    const toolOverrides = local ? thread.toolOverrides : onlyOffToolOverrides(thread.toolOverrides);
    // Copying an inherited empty list would also turn off automatic instructions at the destination.
    return {
      ...(settings.activePromptsEnabled &&
      (thread.activePromptSkills !== undefined || (!local && effective.length > 0))
        ? { activePromptSkills: [...effective] }
        : {}),
      ...(policy && revision
        ? { contextPolicy: policy, contextPolicyRevision: CommandId.make(revision) }
        : {}),
      ...(toolOverrides === undefined ? {} : { toolOverrides }),
    };
  });
});
