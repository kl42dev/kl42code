import type { ProviderInstanceId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";

// Executions share `room` and an update drains it. A Semaphore lets a smaller request overtake a
// waiting larger one, so an update first holds `turnstile` and new executions queue behind it.
interface InstanceGate {
  readonly turnstile: Semaphore.Semaphore;
  readonly room: Semaphore.Semaphore;
}

const ROOM_PERMITS = Number.MAX_SAFE_INTEGER;
const instanceGateKey = (instanceId: ProviderInstanceId) => `instance:${instanceId}`;
const sharedRootGateKey = (rootKey: string) => `root:${rootKey}`;

export class ProviderInstallationGate extends Context.Service<
  ProviderInstallationGate,
  {
    /** Runs provider work once no update of the instance's installation is running or waiting. */
    readonly execute: <A, E, R>(
      instanceId: ProviderInstanceId,
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
    /** Runs shared-root work once no maintenance of that runtime root is running or waiting. */
    readonly executeSharedRoot: <A, E, R>(
      rootKey: string,
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
    /** Runs an installation update after the instances' in-flight work, excluding new work. */
    readonly update: <A, E, R>(
      instanceIds: ReadonlyArray<ProviderInstanceId>,
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
    /** Runs maintenance at a shared runtime root alongside zero or more sharing instances. */
    readonly updateSharedRoot: <A, E, R>(
      input: {
        readonly rootKey: string;
        readonly instanceIds: ReadonlyArray<ProviderInstanceId>;
      },
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
  }
>()("t3/provider/ProviderInstallationGate") {}

export const layer = Layer.sync(ProviderInstallationGate, () => {
  // Instances and shared roots are few and configured, so their gates stay for the server's lifetime.
  const gates = new Map<string, InstanceGate>();
  const gateFor = (key: string) =>
    Effect.sync(() => {
      const existing = gates.get(key);
      if (existing) return existing;
      const gate = {
        turnstile: Semaphore.makeUnsafe(1),
        room: Semaphore.makeUnsafe(ROOM_PERMITS),
      };
      gates.set(key, gate);
      return gate;
    });

  const executeKey = Effect.fn("ProviderInstallationGate.executeKey")(function* <A, E, R>(
    key: string,
    effect: Effect.Effect<A, E, R>,
  ) {
    const gate = yield* gateFor(key);
    yield* gate.turnstile.withPermits(1)(Effect.void);
    return yield* gate.room.withPermits(1)(effect);
  });

  const updateKeys = Effect.fn("ProviderInstallationGate.updateKeys")(function* <A, E, R>(
    keys: ReadonlyArray<string>,
    effect: Effect.Effect<A, E, R>,
  ) {
    // A stable order keeps concurrent updates sharing roots or instances from deadlocking.
    const orderedGates = yield* Effect.forEach(Array.from(new Set(keys)).sort(), gateFor);
    const drained = orderedGates.reduceRight(
      (inner, gate) => gate.room.withPermits(ROOM_PERMITS)(inner),
      effect,
    );
    return yield* orderedGates.reduceRight(
      (inner, gate) => gate.turnstile.withPermits(1)(inner),
      drained,
    );
  });

  const execute = Effect.fn("ProviderInstallationGate.execute")(function* <A, E, R>(
    instanceId: ProviderInstanceId,
    effect: Effect.Effect<A, E, R>,
  ) {
    return yield* executeKey(instanceGateKey(instanceId), effect);
  });

  const executeSharedRoot = Effect.fn("ProviderInstallationGate.executeSharedRoot")(function* <
    A,
    E,
    R,
  >(rootKey: string, effect: Effect.Effect<A, E, R>) {
    return yield* executeKey(sharedRootGateKey(rootKey), effect);
  });

  const update = Effect.fn("ProviderInstallationGate.update")(function* <A, E, R>(
    instanceIds: ReadonlyArray<ProviderInstanceId>,
    effect: Effect.Effect<A, E, R>,
  ) {
    return yield* updateKeys(instanceIds.map(instanceGateKey), effect);
  });

  const updateSharedRoot = Effect.fn("ProviderInstallationGate.updateSharedRoot")(function* <
    A,
    E,
    R,
  >(
    input: {
      readonly rootKey: string;
      readonly instanceIds: ReadonlyArray<ProviderInstanceId>;
    },
    effect: Effect.Effect<A, E, R>,
  ) {
    return yield* updateKeys(
      [sharedRootGateKey(input.rootKey), ...input.instanceIds.map(instanceGateKey)],
      effect,
    );
  });

  return ProviderInstallationGate.of({
    execute,
    executeSharedRoot,
    update,
    updateSharedRoot,
  });
});
