import { isModelGatewayInstanceId, WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type { Atom } from "effect/reactivity";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { requestGuarded } from "../rpc/client.ts";
import { createEnvironmentRpcCommand } from "./runtime.ts";

export function createProjectSetupCommands<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    inspect: createEnvironmentRpcCommand(runtime, {
      label: "project-setup:inspect",
      tag: WS_METHODS.projectSetupInspect,
      execute: (input) =>
        requestGuarded(WS_METHODS.projectSetupInspect, input).pipe(
          Effect.map((inventory) => ({
            ...inventory,
            aiGenerators: inventory.aiGenerators.filter(({ id }) => !isModelGatewayInstanceId(id)),
          })),
        ),
    }),
    preview: createEnvironmentRpcCommand(runtime, {
      label: "project-setup:preview",
      tag: WS_METHODS.projectSetupPreview,
    }),
    apply: createEnvironmentRpcCommand(runtime, {
      label: "project-setup:apply",
      tag: WS_METHODS.projectSetupApply,
    }),
    advise: createEnvironmentRpcCommand(runtime, {
      label: "project-setup:advise",
      tag: WS_METHODS.projectSetupAdvise,
    }),
  };
}
