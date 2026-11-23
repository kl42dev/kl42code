// @effect-diagnostics nodeBuiltinImport:off -- request IDs correlate exchanges on the private host socket.
import * as NodeCrypto from "node:crypto";

import type { ProviderInstanceConfig } from "@t3tools/contracts";
import {
  PiDurableApiKey,
  type PiDurableBinding,
  type PiDurableExecution,
  type PiDurableExecutionPolicy,
  type PiDurableSessionCommand,
} from "@t3tools/contracts/piDurableHost";
import type { ProviderAdapterV2RuntimePolicy } from "@t3tools/provider-core/server/ProviderAdapter";
import { ProviderHost } from "@t3tools/provider-core/server/ProviderHost";
import {
  allowsPiDurableExecution,
  HostError,
  isHostError,
  type HostController,
} from "@t3tools/provider-pi-durable/server";
import { PiDurableSettings } from "@t3tools/provider-pi-durable/settings";
import { SecretResolver } from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { makePiDurableExecution, piDurableExecutionPolicy } from "./piDurableExecution.ts";

const decodeSettings = Schema.decodeUnknownOption(PiDurableSettings);
const isApiKey = Schema.is(PiDurableApiKey);

export const requestPiDurableHost = Effect.fn("PiDurableInstanceModelConfig.hostRequest")(
  function* (controller: HostController, command: PiDurableSessionCommand) {
    const reply = yield* Effect.tryPromise({
      try: (signal) =>
        controller.request(
          {
            kind: "session",
            id: NodeCrypto.randomUUID(),
            generation: controller.generation,
            ...command,
          },
          signal,
        ),
      catch: (cause) => (isHostError(cause) ? cause : new HostError({ code: "session-failed" })),
    });
    if (reply.kind !== "session-reply" || reply.result.method !== command.method) {
      return yield* new HostError({ code: "invalid-frame" });
    }
    return reply.result;
  },
);

/** @public */
export const updatePiDurableExecutionPolicy = Effect.fn(
  "PiDurableInstanceModelConfig.updatePolicy",
)(function* (
  controller: HostController,
  binding: PiDurableBinding,
  policy: PiDurableExecutionPolicy,
) {
  yield* requestPiDurableHost(controller, {
    method: "set-execution-policy",
    body: { binding, policy },
  });
});

/** @public */
export const resolvePiDurableInstanceModelConfig = Effect.fn(
  "PiDurableInstanceModelConfig.resolve",
)(function* (instance: ProviderInstanceConfig | undefined) {
  if (instance === undefined || instance.driver !== "pi-durable" || instance.enabled === false) {
    return null;
  }
  const decoded = decodeSettings(instance.config ?? {});
  if (Option.isNone(decoded)) return null;
  const { enabled, model, credential } = decoded.value;
  if (!enabled || model === undefined || credential === undefined) return null;
  let reference;
  if ("environmentVariable" in credential) {
    const selected = instance.environment?.filter(
      ({ name }) => name === credential.environmentVariable,
    );
    const variable = selected?.length === 1 ? selected[0] : undefined;
    if (variable === undefined || typeof variable.value === "string") return null;
    reference = variable.value;
  } else {
    reference = credential;
  }

  const resolver = yield* SecretResolver;
  // An admission must use a current vault answer, even if an older cached value is readable.
  const [apiKey] = yield* resolver.read([reference], { fresh: true });
  return isApiKey(apiKey) ? { model, apiKey } : null;
});

/** @public */
export const withPiDurableModelConfig = Effect.fn("PiDurableInstanceModelConfig.admit")(function* <
  A,
  E,
  R,
>(
  controller: HostController,
  input: {
    runtimePolicy: ProviderAdapterV2RuntimePolicy;
    cwd: string;
    threadId: string;
    binding?: PiDurableBinding;
  },
  use: (modelRevision: string, execution: PiDurableExecution) => Effect.Effect<A, E, R>,
) {
  const { settings } = yield* ProviderHost;
  const agreement = controller.agreement.data;
  if (agreement.state !== "compatible" || !agreement.version.features.includes("instance-models")) {
    return yield* new HostError({ code: "unsupported-operation" });
  }
  return yield* settings.withSnapshot(
    Effect.fn("PiDurableInstanceModelConfig.withSnapshot")(function* (snapshot) {
      const instance = snapshot.providerInstances[controller.instanceId];
      const policy = piDurableExecutionPolicy(instance, input.runtimePolicy);
      if (input.binding !== undefined && !allowsPiDurableExecution(policy)) {
        yield* updatePiDurableExecutionPolicy(controller, input.binding, policy);
      }
      const execution = yield* makePiDurableExecution({
        policy,
        cwd: input.cwd,
        threadId: input.threadId,
      });
      const config = yield* resolvePiDurableInstanceModelConfig(instance);
      const result = yield* requestPiDurableHost(controller, {
        method: "set-model-config",
        body: { config },
      });
      if (result.method !== "set-model-config")
        return yield* new HostError({ code: "invalid-frame" });
      if (result.revision === null) return yield* new HostError({ code: "credential-unavailable" });
      return yield* use(result.revision, execution);
    }),
  );
});
