import {
  OmpConfigOperationError,
  type OmpGetModelRolesInput,
  type OmpGetSettingsInput,
  type OmpSetModelRoleInput,
  type OmpSetSettingInput,
  type ProjectId,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";

/** WS: OMP settings and model roles for one provider instance, optionally in a project. */
export const makeOmpConfiguration = Effect.gen(function* () {
  const providerInstances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const projectService = yield* ProjectService.ProjectService;

  const target = Effect.fn("ws.ompConfiguration.target")(function* (input: {
    readonly instanceId: ProviderInstanceId;
    readonly projectId: ProjectId | null;
  }) {
    const instance = yield* providerInstances.getInstance(input.instanceId);
    if (instance?.ompConfiguration === undefined) {
      return yield* new OmpConfigOperationError({
        reason: "instance_not_found",
        message: `Provider instance ${input.instanceId} does not expose OMP configuration.`,
      });
    }
    if (input.projectId === null) return { configuration: instance.ompConfiguration };
    const projectId = input.projectId;
    const project = yield* projectService.getById(projectId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );
    if (project === undefined) {
      return yield* new OmpConfigOperationError({
        reason: "project_not_found",
        message: `Project ${projectId} was not found.`,
      });
    }
    return { configuration: instance.ompConfiguration, cwd: project.workspaceRoot };
  });

  const setSetting = Effect.fn("ws.ompConfiguration.setSetting")(function* (
    input: OmpSetSettingInput,
  ) {
    const { configuration, cwd } = yield* target(input);
    return yield* configuration.setSetting({
      cwd,
      path: input.path,
      ...("value" in input ? { value: input.value } : {}),
    });
  });

  const setModelRole = Effect.fn("ws.ompConfiguration.setModelRole")(function* (
    input: OmpSetModelRoleInput,
  ) {
    const { configuration, cwd } = yield* target(input);
    const roles = yield* configuration.setModelRole({
      cwd,
      role: input.role,
      model: input.model,
      ...(input.scope === undefined ? {} : { scope: input.scope }),
    });
    // The picker's "Omp default" entry names the default role's model.
    if (input.role === "default")
      yield* providerRegistry.refreshInstance(input.instanceId).pipe(Effect.ignore);
    return roles;
  });

  // Each annotates the calling RPC's span, so these are plain functions rather than Effect.fn.
  return {
    getSettings: (input: OmpGetSettingsInput) =>
      Effect.annotateCurrentSpan({ "provider.instance_id": input.instanceId }).pipe(
        Effect.andThen(target(input)),
        Effect.flatMap(({ configuration, cwd }) => configuration.getSettings(cwd)),
      ),
    setSetting: (input: OmpSetSettingInput) =>
      Effect.annotateCurrentSpan({
        "provider.instance_id": input.instanceId,
        "omp.setting": input.path,
      }).pipe(Effect.andThen(setSetting(input))),
    getModelRoles: (input: OmpGetModelRolesInput) =>
      Effect.annotateCurrentSpan({ "provider.instance_id": input.instanceId }).pipe(
        Effect.andThen(target(input)),
        Effect.flatMap(({ configuration, cwd }) => configuration.getModelRoles(cwd)),
      ),
    setModelRole: (input: OmpSetModelRoleInput) =>
      Effect.annotateCurrentSpan({
        "provider.instance_id": input.instanceId,
        "omp.role": input.role,
      }).pipe(Effect.andThen(setModelRole(input))),
  };
});
