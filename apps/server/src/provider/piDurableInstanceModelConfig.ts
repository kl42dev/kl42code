import { resolveProviderInstanceEnabled, type ProviderInstanceConfig } from "@t3tools/contracts";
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
  isPiDurableDriver,
  type PiDurablePeer,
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
  function* <C extends PiDurableSessionCommand>(peer: PiDurablePeer, command: C) {
    return yield* Effect.tryPromise({
      try: () => peer.request(command),
      catch: (cause) => (isHostError(cause) ? cause : new HostError({ code: "session-failed" })),
    });
  },
);

/** @public */
export const updatePiDurableExecutionPolicy = Effect.fn(
  "PiDurableInstanceModelConfig.updatePolicy",
)(function* (peer: PiDurablePeer, binding: PiDurableBinding, policy: PiDurableExecutionPolicy) {
  yield* requestPiDurableHost(peer, {
    method: "set-execution-policy",
    body: { binding, policy },
  });
});

/** @public */
export const resolvePiDurableInstanceModelConfig = Effect.fn(
  "PiDurableInstanceModelConfig.resolve",
)(function* (instance: ProviderInstanceConfig | undefined) {
  if (
    instance === undefined ||
    !isPiDurableDriver(instance.driver) ||
    !resolveProviderInstanceEnabled(instance)
  ) {
    return null;
  }
  const decoded = decodeSettings(instance.config ?? {});
  if (Option.isNone(decoded)) return null;
  const { model, credential } = decoded.value;
  if (model === undefined || credential === undefined) return null;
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

interface BindingPolicy {
  readonly runtimePolicy: ProviderAdapterV2RuntimePolicy;
  readonly threadId: string;
  readonly binding?: PiDurableBinding;
}

const executionFor = Effect.fn("PiDurableInstanceModelConfig.execution")(function* (
  peer: PiDurablePeer,
  input: BindingPolicy,
  instance: ProviderInstanceConfig | undefined,
) {
  const policy = piDurableExecutionPolicy(instance, input.runtimePolicy);
  if (input.binding !== undefined && !allowsPiDurableExecution(policy)) {
    yield* updatePiDurableExecutionPolicy(peer, input.binding, policy);
  }
  const cwd = input.runtimePolicy.cwd;
  if (cwd === null) return yield* new HostError({ code: "unsafe-path" });
  return yield* makePiDurableExecution({ policy, cwd, threadId: input.threadId });
});

export const preparePiDurableBinding = Effect.fn("PiDurableInstanceModelConfig.bind")(function* (
  peer: PiDurablePeer,
  input: BindingPolicy,
) {
  const { settings } = yield* ProviderHost;
  return yield* settings
    .withSnapshot((snapshot) =>
      executionFor(peer, input, snapshot.providerInstances[peer.instanceId]),
    )
    .pipe(
      Effect.mapError((cause) =>
        isHostError(cause) ? cause : new HostError({ code: "session-failed" }),
      ),
    );
});

export const withPiDurableModelConfig = Effect.fn("PiDurableInstanceModelConfig.admit")(function* <
  A,
>(
  peer: PiDurablePeer,
  input: BindingPolicy,
  use: (modelRevision: string, execution: PiDurableExecution) => Effect.Effect<A, HostError>,
) {
  const { settings } = yield* ProviderHost;
  const agreement = peer.agreement.data;
  if (agreement.state !== "compatible" || !agreement.version.features.includes("instance-models")) {
    return yield* new HostError({ code: "unsupported-operation" });
  }
  return yield* settings
    .withSnapshot(
      Effect.fn("PiDurableInstanceModelConfig.withSnapshot")(function* (snapshot) {
        const instance = snapshot.providerInstances[peer.instanceId];
        const execution = yield* executionFor(peer, input, instance);
        const config = yield* resolvePiDurableInstanceModelConfig(instance);
        const result = yield* requestPiDurableHost(peer, {
          method: "set-model-config",
          body: { config },
        });
        if (result.revision === null)
          return yield* new HostError({ code: "credential-unavailable" });
        return yield* use(result.revision, execution);
      }),
    )
    .pipe(
      Effect.catchTags({
        ServerSettingsError: () => Effect.fail(new HostError({ code: "session-failed" })),
      }),
    );
});
