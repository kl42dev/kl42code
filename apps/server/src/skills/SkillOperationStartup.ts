import type * as SkillOps from "@t3tools/contracts/skillOperations";
import * as NodeSqlite from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import type * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";

import * as Worker from "./SkillMutationWorker.ts";
import * as Journal from "./SkillOperationJournal.ts";
import {
  isSqlError,
  logSettlementWarning,
  observeOperation,
  prepareFinishDetails,
  type SkillJournalOperation,
  type SkillOperationJournalFailure,
  type SkillOperationObserver,
} from "./SkillOperationObservation.ts";

export type SkillOperationReadinessState = "pending" | "ready" | "unavailable";
export type SkillOperationSettledReadiness = "ready" | "unavailable";

export type SkillOperationStartupOutcome = {
  readonly opId: SkillOps.SkillOperationId;
  readonly status: SkillOps.SkillOperationFinishedStatus;
};

export type SkillOperationStartReport = {
  readonly readiness: SkillOperationSettledReadiness;
  readonly outcomes: ReadonlyArray<SkillOperationStartupOutcome>;
};

export type SkillOperationStartupInspectors = Partial<
  Record<SkillOps.SkillOperationKind, SkillOperationObserver>
>;

/** @public Consumed by S2-C action slices and tests to register startup inspectors. */
export const SkillOperationExecutorConfig = Context.Reference<{
  readonly startupInspectors?: SkillOperationStartupInspectors;
}>("t3/skills/SkillOperationExecutorConfig", { defaultValue: () => ({}) });

/** @public Readiness latch exposed to lower-layer consumers (worktree hook, WS config). */
export class SkillOperationReadiness extends Context.Service<
  SkillOperationReadiness,
  {
    readonly current: Effect.Effect<SkillOperationReadinessState, never>;
    readonly awaitReady: Effect.Effect<SkillOperationSettledReadiness, never>;
  }
>()("t3/skills/SkillOperationStartup/SkillOperationReadiness") {}

const UNAVAILABLE_START_REPORT: SkillOperationStartReport = {
  readiness: "unavailable",
  outcomes: [],
};

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const journal = yield* Journal.SkillOperationJournal;
  const worker = yield* Worker.SkillMutationWorker;
  const config = yield* SkillOperationExecutorConfig;
  const serviceScope = yield* Effect.scope;
  const drainScope = yield* Scope.make();
  const durable = NodeSqlite.withDurableTransaction(sql);

  let stopping = false;
  let readinessState: SkillOperationReadinessState = "pending";
  const readyDeferred = Deferred.makeUnsafe<SkillOperationSettledReadiness>();
  let startupDeferred: Deferred.Deferred<SkillOperationStartReport> | null = null;
  let startupFiber: Fiber.Fiber<SkillOperationStartReport, never> | null = null;

  const settleReady = (nextState: SkillOperationSettledReadiness) => {
    if (readinessState === "pending") {
      readinessState = nextState;
    }
    const settledState: SkillOperationSettledReadiness =
      readinessState === "ready" ? "ready" : "unavailable";
    Deferred.doneUnsafe(readyDeferred, Exit.succeed(settledState));
  };

  const settleStartupOperation = Effect.fnUntraced(function* (
    operation: SkillJournalOperation,
    visibleSteps: number,
    innerPlan?: Schema.Json,
    inspector?: SkillOperationObserver,
  ) {
    const isSafePartial =
      innerPlan !== undefined &&
      inspector?.isSafePartialPrefix?.(operation, visibleSteps, innerPlan) === true;

    let status: SkillOps.SkillOperationFinishedStatus;
    if (visibleSteps === operation.steps.length) {
      status = "applied";
    } else if (isSafePartial) {
      status = "partial";
    } else {
      status = "repair-required";
    }

    const preparedDetails = yield* prepareFinishDetails(
      journal,
      inspector?.buildFinishDetails?.(operation, status, visibleSteps),
    );
    if (status !== "applied" || operation.undoOfOpId === null) {
      return yield* Effect.as(journal.finish(operation.opId, status, preparedDetails), status);
    }

    const undoSettlementTransaction = Effect.andThen(
      journal.finish(operation.opId, "applied", preparedDetails),
      journal.recordUndo(operation.undoOfOpId, operation.opId),
    );
    return yield* durable(undoSettlementTransaction).pipe(
      Effect.as("applied" as const),
      Effect.catchIf(
        (error) => !isSqlError(error),
        () =>
          Effect.as(journal.finish(operation.opId, "repair-required"), "repair-required" as const),
      ),
    );
  });

  const classifyPendingOperations = Effect.fnUntraced(function* (
    startupInspectors: SkillOperationStartupInspectors,
  ) {
    const decodedPlans = new Map<SkillOps.SkillOperationId, Schema.Json>();
    const outcomes: Array<SkillOperationStartupOutcome> = [];
    const classifications = yield* journal.classifyOnStart((operation) =>
      observeOperation(worker, operation, startupInspectors[operation.kind], decodedPlans),
    );

    for (const classification of classifications) {
      if (classification.kind === "continuable") {
        const opId = classification.operation.opId;
        const status = yield* settleStartupOperation(
          classification.operation,
          classification.visibleSteps,
          decodedPlans.get(opId),
          startupInspectors[classification.operation.kind],
        );
        outcomes.push({ opId, status });
      } else if (classification.kind === "closed") {
        outcomes.push({ opId: classification.opId, status: "conflict" });
      } else {
        outcomes.push({ opId: classification.opId, status: "repair-required" });
      }
    }

    return { readiness: "ready", outcomes } satisfies SkillOperationStartReport;
  });

  // Load-bearing masked handoff (R-38 / R-44): publish startupDeferred before forking so a second
  // caller joins it, and record startupFiber plus its exit observer as the child's first step so
  // stop() always sees the running classification even if the starter yields right after forkIn.
  const classifyOnStart = Effect.fn("SkillOperationStartup.classifyOnStart")(() =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        if (startupDeferred !== null) {
          return yield* restore(Deferred.await(startupDeferred));
        }
        if (stopping) {
          settleReady("unavailable");
          return UNAVAILABLE_START_REPORT;
        }

        const startupDone = Deferred.makeUnsafe<SkillOperationStartReport>();
        startupDeferred = startupDone;
        const startupInspectors = config.startupInspectors ?? {};

        let startupSettled = false;
        let startupRegistered = false;
        const onStartupExit = (exit: Exit.Exit<SkillOperationStartReport, never>) => {
          if (startupSettled) {
            return;
          }
          startupSettled = true;
          startupFiber = null;
          const report = Exit.isSuccess(exit) ? exit.value : UNAVAILABLE_START_REPORT;
          settleReady(report.readiness);
          Deferred.doneUnsafe(startupDone, Exit.succeed(report));
        };
        const registerStartupFiber = (fiber: Fiber.Fiber<SkillOperationStartReport, never>) => {
          if (startupRegistered || startupSettled) {
            return;
          }
          startupRegistered = true;
          startupFiber = fiber;
          fiber.addObserver(onStartupExit);
        };

        const handleStartupError = (error: SkillOperationJournalFailure) =>
          Effect.as(logSettlementWarning("Skill startup failed", error), UNAVAILABLE_START_REPORT);

        const runStartup = Effect.withFiber((self) => {
          registerStartupFiber(self as Fiber.Fiber<SkillOperationStartReport, never>);
          if (stopping) {
            return Effect.succeed(UNAVAILABLE_START_REPORT);
          }
          return Effect.catch(classifyPendingOperations(startupInspectors), handleStartupError);
        });

        const fiber = yield* Effect.forkIn(runStartup, drainScope);
        registerStartupFiber(fiber);
        return yield* restore(Deferred.await(startupDone));
      }),
    ),
  );

  const stop = Effect.fn("SkillOperationStartup.stop")(function* () {
    stopping = true;
    if (startupFiber) {
      yield* Fiber.interrupt(startupFiber);
    }
    settleReady("unavailable");
  });

  yield* Scope.addFinalizer(
    serviceScope,
    Effect.ensuring(stop(), Scope.close(drainScope, Exit.void)),
  );

  return {
    classifyOnStart,
    current: Effect.sync(() => readinessState),
    awaitReady: Deferred.await(readyDeferred),
    stop,
  };
});

/** @public Once-only startup classification and readiness coordinator for Skills mutations. */
export class SkillOperationStartup extends Context.Service<SkillOperationStartup>()(
  "t3/skills/SkillOperationStartup",
  { make },
) {}

/** @public Provided in `layerLowerSkills`. */
export const layer = Layer.effect(SkillOperationStartup, SkillOperationStartup.make);

/** @public Starts once-only startup classification and exposes settled readiness in the lower Skills layer. */
export const layerReadiness = Layer.effect(
  SkillOperationReadiness,
  Effect.flatMap(SkillOperationStartup, (startup) =>
    Effect.forkScoped(startup.classifyOnStart()).pipe(
      Effect.as(
        SkillOperationReadiness.of({
          current: startup.current,
          awaitReady: startup.awaitReady,
        }),
      ),
    ),
  ),
);
