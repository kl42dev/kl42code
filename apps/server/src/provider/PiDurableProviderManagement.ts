import {
  StopProviderHostError,
  type StopProviderHostInput,
  type StopProviderHostResult,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import {
  emptyManagedHost,
  isPiDurableDriver,
  managedHostFromStatus,
  PI_DURABLE_DRIVER,
} from "@t3tools/provider-pi-durable/server";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Settings from "../serverSettings.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { disallowedDriverReason } from "../policy/managedProviders.ts";
import * as Lifecycle from "./PiDurableHostLifecycle.ts";

export class PiDurableProviderManagement extends Context.Service<
  PiDurableProviderManagement,
  {
    readonly stop: (
      input: StopProviderHostInput,
    ) => Effect.Effect<StopProviderHostResult, StopProviderHostError>;
  }
>()("t3/provider/PiDurableProviderManagement") {}

const make = Effect.gen(function* () {
  const lifecycle = yield* Lifecycle.PiDurableHostLifecycle;
  const settings = yield* Settings.ServerSettingsService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const accepted = new Map<ProviderInstanceId, string>();

  const stop = Effect.fn("PiDurableProviderManagement.stop")(function* ({
    instanceId,
    expectedEpoch,
  }: StopProviderHostInput) {
    return yield* settings
      .withSettingsSnapshot(
        Effect.fnUntraced(function* (current) {
          const instance = current.providerInstances[instanceId];
          if (instance !== undefined && !isPiDurableDriver(instance.driver)) {
            return yield* new StopProviderHostError({ reason: "provider-mismatch" });
          }
          if (disallowedDriverReason(settings.managedPolicy, PI_DURABLE_DRIVER) !== undefined) {
            return yield* new StopProviderHostError({ reason: "policy-denied" });
          }
          const found = yield* lifecycle
            .status(instanceId)
            .pipe(Effect.mapError(() => new StopProviderHostError({ reason: "host-unreachable" })));
          if (found === undefined) {
            if (accepted.get(instanceId) === expectedEpoch) return { host: emptyManagedHost() };
            return yield* new StopProviderHostError({
              reason: instance === undefined ? "provider-mismatch" : "stale-epoch",
            });
          }
          if (found.status.epoch !== expectedEpoch) {
            return yield* new StopProviderHostError({ reason: "stale-epoch" });
          }
          return yield* Effect.uninterruptible(
            Effect.gen(function* () {
              const outcome = yield* orchestrator
                .withProviderQueuesHeld(
                  instanceId,
                  lifecycle.stop(instanceId, expectedEpoch).pipe(
                    Effect.mapError(
                      (error) =>
                        new StopProviderHostError({
                          reason: error.code === "stale-epoch" ? "stale-epoch" : "host-unreachable",
                        }),
                    ),
                  ),
                )
                .pipe(
                  Effect.mapError((error) =>
                    error._tag === "StopProviderHostError"
                      ? error
                      : new StopProviderHostError({ reason: "queue-hold-failed" }),
                  ),
                );
              accepted.set(instanceId, expectedEpoch);
              return {
                host:
                  outcome.state === "stopped"
                    ? emptyManagedHost()
                    : managedHostFromStatus(outcome.status),
              };
            }),
          );
        }),
      )
      .pipe(
        Effect.catchTags({
          ServerSettingsError: () =>
            Effect.fail(new StopProviderHostError({ reason: "host-unreachable" })),
        }),
      );
  });

  return PiDurableProviderManagement.of({ stop });
});

export const layer = Layer.effect(PiDurableProviderManagement, make);
