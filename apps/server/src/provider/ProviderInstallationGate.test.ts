import { ProviderInstanceId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import * as ProviderInstallationGate from "./ProviderInstallationGate.ts";

const INSTANCE_ID = ProviderInstanceId.make("codex");

it.effect("queues work that starts while an update waits for in-flight work", () =>
  Effect.gen(function* () {
    const gate = yield* ProviderInstallationGate.ProviderInstallationGate;
    const inFlightStarted = yield* Deferred.make<void>();
    const releaseInFlight = yield* Deferred.make<void>();
    const log: Array<string> = [];

    const inFlight = yield* gate
      .execute(
        INSTANCE_ID,
        Deferred.succeed(inFlightStarted, undefined).pipe(
          Effect.andThen(Deferred.await(releaseInFlight)),
          Effect.andThen(Effect.sync(() => log.push("in-flight work finished"))),
        ),
      )
      .pipe(Effect.forkScoped);
    yield* Deferred.await(inFlightStarted);
    // Starting immediately runs each fiber until it blocks: the update while draining in-flight
    // work, by which point it holds the turnstile, and later work at the gate.
    const update = yield* gate
      .update(
        [INSTANCE_ID],
        Effect.sync(() => log.push("update ran")),
      )
      .pipe(Effect.forkScoped({ startImmediately: true }));
    const later = yield* gate
      .execute(
        INSTANCE_ID,
        Effect.sync(() => log.push("later work ran")),
      )
      .pipe(Effect.forkScoped({ startImmediately: true }));
    yield* Deferred.succeed(releaseInFlight, undefined);
    yield* Fiber.join(inFlight);
    yield* Fiber.join(update);
    yield* Fiber.join(later);

    assert.deepStrictEqual(log, ["in-flight work finished", "update ran", "later work ran"]);
  }).pipe(Effect.provide(ProviderInstallationGate.layer)),
);

it.effect(
  "gates shared-root maintenance with zero instances and jointly with sharing instances",
  () =>
    Effect.gen(function* () {
      const gate = yield* ProviderInstallationGate.ProviderInstallationGate;
      const rootKey = "ws-omp:/tmp/ws-omp";
      const rootStarted = yield* Deferred.make<void>();
      const releaseRoot = yield* Deferred.make<void>();
      const log: Array<string> = [];

      // Zero ordinary instances: shared-root work still drains before updateSharedRoot runs.
      const inFlightRoot = yield* gate
        .executeSharedRoot(
          rootKey,
          Deferred.succeed(rootStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseRoot)),
            Effect.andThen(Effect.sync(() => log.push("root work finished"))),
          ),
        )
        .pipe(Effect.forkScoped);
      yield* Deferred.await(rootStarted);
      const rootMaintenance = yield* gate
        .updateSharedRoot(
          { rootKey, instanceIds: [] },
          Effect.sync(() => log.push("root maintenance ran")),
        )
        .pipe(Effect.forkScoped({ startImmediately: true }));
      const queuedRoot = yield* gate
        .executeSharedRoot(
          rootKey,
          Effect.sync(() => log.push("later root work ran")),
        )
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.succeed(releaseRoot, undefined);
      yield* Fiber.join(inFlightRoot);
      yield* Fiber.join(rootMaintenance);
      yield* Fiber.join(queuedRoot);
      assert.deepStrictEqual(log, [
        "root work finished",
        "root maintenance ran",
        "later root work ran",
      ]);

      // Jointly drains an ordinary OMP instance sharing the same root.
      const jointLog: Array<string> = [];
      const instanceStarted = yield* Deferred.make<void>();
      const releaseInstance = yield* Deferred.make<void>();
      const ompInstance = ProviderInstanceId.make("omp");
      const runningOmp = yield* gate
        .execute(
          ompInstance,
          Deferred.succeed(instanceStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseInstance)),
            Effect.andThen(Effect.sync(() => jointLog.push("omp finished"))),
          ),
        )
        .pipe(Effect.forkScoped);
      yield* Deferred.await(instanceStarted);
      const jointMaintenance = yield* gate
        .updateSharedRoot(
          { rootKey, instanceIds: [ompInstance] },
          Effect.sync(() => jointLog.push("joint maintenance ran")),
        )
        .pipe(Effect.forkScoped({ startImmediately: true }));
      const queuedOmp = yield* gate
        .execute(
          ompInstance,
          Effect.sync(() => jointLog.push("later omp ran")),
        )
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.succeed(releaseInstance, undefined);
      yield* Fiber.join(runningOmp);
      yield* Fiber.join(jointMaintenance);
      yield* Fiber.join(queuedOmp);
      assert.deepStrictEqual(jointLog, ["omp finished", "joint maintenance ran", "later omp ran"]);
    }).pipe(Effect.provide(ProviderInstallationGate.layer)),
);
