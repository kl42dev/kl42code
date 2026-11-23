// @effect-diagnostics nodeBuiltinImport:off -- request IDs correlate exchanges on the private host socket.
import * as NodeCrypto from "node:crypto";

import type { ProviderInstanceConfig } from "@t3tools/contracts";
import { PiDurableApiKey } from "@t3tools/contracts/piDurableHost";
import { ProviderHost } from "@t3tools/provider-core/server/ProviderHost";
import { HostError, isHostError, type HostController } from "@t3tools/provider-pi-durable/server";
import { PiDurableSettings } from "@t3tools/provider-pi-durable/settings";
import { SecretResolver } from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const decodeSettings = Schema.decodeUnknownOption(PiDurableSettings);
const isApiKey = Schema.is(PiDurableApiKey);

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
>(controller: HostController, use: (modelRevision: string) => Effect.Effect<A, E, R>) {
  const { settings } = yield* ProviderHost;
  const agreement = controller.agreement.data;
  if (agreement.state !== "compatible" || !agreement.version.features.includes("instance-models")) {
    return yield* new HostError({ code: "unsupported-operation" });
  }
  return yield* settings.withSnapshot(
    Effect.fn("PiDurableInstanceModelConfig.withSnapshot")(function* (snapshot) {
      const config = yield* resolvePiDurableInstanceModelConfig(
        snapshot.providerInstances[controller.instanceId],
      );
      const reply = yield* Effect.tryPromise({
        try: (signal) =>
          controller.request(
            {
              kind: "session",
              method: "set-model-config",
              id: NodeCrypto.randomUUID(),
              generation: controller.generation,
              body: { config },
            },
            signal,
          ),
        catch: (cause) => (isHostError(cause) ? cause : new HostError({ code: "session-failed" })),
      });
      if (reply.kind !== "session-reply" || reply.result.method !== "set-model-config") {
        return yield* new HostError({ code: "invalid-frame" });
      }
      if (reply.result.revision === null)
        return yield* new HostError({ code: "credential-unavailable" });
      return yield* use(reply.result.revision);
    }),
  );
});
