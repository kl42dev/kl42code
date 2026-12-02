import * as SkillOps from "@t3tools/contracts/skillOperations";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as SqlError from "effect/sql/SqlError";

import type * as Target from "./SkillMutationTarget.ts";
import type * as Worker from "./SkillMutationWorker.ts";
import type * as Journal from "./SkillOperationJournal.ts";

/** @public Consumed by S2-C action planners (Setup, Copies, Links) and routes. */
export class SkillOperationExecutorError extends Schema.TaggedError<
  SkillOperationExecutorError,
  { readonly brand: unique symbol }
>()("SkillOperationExecutorError", {
  reason: Schema.Literals([
    ...SkillOps.SkillOperationRefusalReason.literals,
    "team-host",
    "route-forbidden",
    "scope-required",
    "busy",
    "placement-unavailable",
    "review-invalid",
    "review-expired",
    "review-used",
    "generation-ended",
    "stale-grant",
    "changed",
    "storage-error",
  ]),
  opId: Schema.optionalKey(SkillOps.SkillOperationId),
  cause: Schema.optionalKey(Schema.Defect()),
}) {
  override get message() {
    return `Skill operation executor refused: ${this.reason}.`;
  }
}

/** @public Settlement-specific refusals for commitApplied hooks (cannot carry admission reasons). */
export class SkillOperationSettlementError extends Schema.TaggedError<
  SkillOperationSettlementError,
  { readonly brand: unique symbol }
>()("SkillOperationSettlementError", {
  reason: Schema.Literals(["placement-conflict", "invalid-settlement"]),
  cause: Schema.optionalKey(Schema.Defect()),
}) {
  override get message() {
    return `Skill operation settlement refused: ${this.reason}.`;
  }
}

export type SkillOperationDirection = "forward" | "undo" | "repair";
export type SkillOperationWorkerProof = Target.ProvedTarget | Target.ProvedSetupParents;
export type SkillOperationJournalFailure = Effect.Error<
  ReturnType<Journal.SkillOperationJournal["Service"]["reserve"]>
>;
export type SkillJournalOperation = Effect.Success<
  ReturnType<Journal.SkillOperationJournal["Service"]["reserve"]>
>["operation"];

export type SkillOperationObserver = {
  readonly proveTargets: (
    operation: SkillJournalOperation,
    plan: Schema.Json,
  ) => Effect.Effect<
    readonly SkillOperationWorkerProof[] | null,
    Target.SkillMutationTargetError | Worker.SkillMutationWorkerError | SkillOperationExecutorError
  >;
  readonly observeSteps: (
    operation: SkillJournalOperation,
    targets: readonly SkillOperationWorkerProof[],
    plan: Schema.Json,
  ) => Effect.Effect<
    readonly (string | null)[] | null,
    Target.SkillMutationTargetError | Worker.SkillMutationWorkerError | SkillOperationExecutorError
  >;
  readonly isSafePartialPrefix?: (
    operation: SkillJournalOperation,
    completedSteps: number,
    plan: Schema.Json,
  ) => boolean;
  readonly buildFinishDetails?: (
    operation: SkillJournalOperation,
    status: SkillOps.SkillOperationFinishedStatus,
    completedSteps: number,
    reason?: string,
  ) => Journal.SkillFinishDetails | undefined;
};

export const decodeOperationEnvelope = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      executorVersion: Schema.Literal(1),
      reviewIdDigest: Schema.String.check(Schema.isPattern(/^sha256:[a-f0-9]{64}$/u)),
      direction: Schema.Literals(["forward", "undo", "repair"]),
      operationClass: SkillOps.SkillOperationClass,
      action: Schema.String,
      plan: Schema.Json,
    }),
  ),
);

export function isSqlError(error: unknown): error is SqlError.SqlError {
  return (
    typeof error === "object" && error !== null && "_tag" in error && error._tag === "SqlError"
  );
}

export function prepareFinishDetails(
  journal: Journal.SkillOperationJournal["Service"],
  rawFinishDetails?: Journal.SkillFinishDetails,
): Effect.Effect<Journal.PreparedFinishDetails | undefined, never> {
  if (!rawFinishDetails) {
    return Effect.undefined;
  }
  return Effect.orElseSucceed(journal.prepareFinishDetails(rawFinishDetails), () => undefined);
}

export function logSettlementWarning(
  message: string,
  error: SkillOperationJournalFailure | SkillOperationExecutorError,
  opId?: SkillOps.SkillOperationId,
): Effect.Effect<void, never> {
  const reason = isSqlError(error) ? "storage-error" : error.reason;
  return Effect.logWarning(message, { opId, reason });
}

function verifyObservedSteps(
  operation: SkillJournalOperation,
  observedImages: readonly (string | null)[] | null,
): readonly (string | null)[] | null {
  if (!observedImages || observedImages.length !== operation.steps.length) {
    return null;
  }
  let inDonePrefix = true;
  for (const step of operation.steps) {
    const observedImage = observedImages[step.ordinal];
    if (step.state === "done") {
      if (!inDonePrefix || observedImage !== step.postimage) {
        return null;
      }
    } else {
      inDonePrefix = false;
      // Pending ordinals must strictly match their own preimage, never an unmarked postimage.
      if (observedImage !== step.preimage) {
        return null;
      }
    }
  }
  return observedImages;
}

// Untraced helpers below share the enclosing classifyOnStart, execute, or COMMIT-cut span.
export const observeOperation = Effect.fnUntraced(function* (
  worker: Worker.SkillMutationWorker["Service"],
  operation: SkillJournalOperation,
  observer?: SkillOperationObserver,
  decodedPlans?: Map<SkillOps.SkillOperationId, Schema.Json>,
) {
  if (!observer) {
    return null;
  }
  const envelope = decodeOperationEnvelope(operation.planJson);
  if (Option.isNone(envelope)) {
    return null;
  }
  const innerPlan = envelope.value.plan;
  decodedPlans?.set(operation.opId, innerPlan);

  const targets = yield* Effect.orElseSucceed(
    observer.proveTargets(operation, innerPlan),
    () => null,
  );
  if (targets === null || targets.length === 0) {
    return null;
  }
  for (const proof of targets) {
    const listed = yield* Effect.result(worker.dispatch({ op: "listLeftovers", proof }));
    if (Result.isFailure(listed) || !Array.isArray(listed.success)) {
      return null;
    }
    if (listed.success.some((slot) => slot.operationId === operation.opId)) {
      return null;
    }
  }
  const observedImages = yield* Effect.orElseSucceed(
    observer.observeSteps(operation, targets, innerPlan),
    () => null,
  );
  return verifyObservedSteps(operation, observedImages);
});

export function proveOperationUnchanged(
  worker: Worker.SkillMutationWorker["Service"],
  operation: SkillJournalOperation,
  observer?: SkillOperationObserver,
): Effect.Effect<boolean, never> {
  return Effect.map(
    observeOperation(worker, operation, observer),
    (observed) => observed !== null && operation.steps.every((step) => step.state === "pending"),
  );
}

export const classifyObservedLivePrefix = Effect.fnUntraced(function* (
  worker: Worker.SkillMutationWorker["Service"],
  operation: SkillJournalOperation,
  observer?: SkillOperationObserver,
): Effect.fn.Return<SkillOps.SkillOperationFinishedStatus, never> {
  const decodedPlans = new Map<SkillOps.SkillOperationId, Schema.Json>();
  const observed = yield* observeOperation(worker, operation, observer, decodedPlans);
  if (observed === null) {
    return "repair-required";
  }
  const completedSteps = operation.steps.filter((step) => step.state === "done").length;
  if (completedSteps === 0) {
    return "conflict";
  }
  const innerPlan = decodedPlans.get(operation.opId);
  if (
    innerPlan !== undefined &&
    observer?.isSafePartialPrefix?.(operation, completedSteps, innerPlan) === true
  ) {
    return "partial";
  }
  return "repair-required";
});
