import * as SkillOps from "@t3tools/contracts/skillOperations";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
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

export type SkillOperationObservationResult =
  | {
      readonly kind: "proved";
      readonly images: readonly (string | null)[];
      readonly innerPlan: Schema.Json;
    }
  | { readonly kind: "inconclusive" };

export function prepareFinishDetails(
  journal: Journal.SkillOperationJournal["Service"],
  buildDetails?: Journal.SkillFinishDetails | (() => Journal.SkillFinishDetails | undefined),
): Effect.Effect<Journal.PreparedFinishDetails | undefined, never> {
  if (!buildDetails) {
    return Effect.undefined;
  }
  return Effect.exit(
    Effect.suspend(() => {
      const raw = typeof buildDetails === "function" ? buildDetails() : buildDetails;
      return raw === undefined ? Effect.undefined : journal.prepareFinishDetails(raw);
    }),
  ).pipe(Effect.map((exit) => (Exit.isSuccess(exit) ? exit.value : undefined)));
}

export function logSettlementWarning(
  message: string,
  error: SkillOperationJournalFailure | SkillOperationExecutorError,
  opId?: SkillOps.SkillOperationId,
): Effect.Effect<void, never> {
  return Effect.exit(
    Effect.suspend(() => {
      const reason = isSqlError(error) ? "storage-error" : error.reason;
      return Effect.logWarning(message, { opId, reason });
    }),
  ).pipe(Effect.asVoid);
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

export function evaluateSafePartialPrefix(
  observer: SkillOperationObserver | undefined,
  operation: SkillJournalOperation,
  completedSteps: number,
  innerPlan: Schema.Json | undefined,
): "safe" | "unsafe" | "inconclusive" {
  if (innerPlan === undefined || observer?.isSafePartialPrefix === undefined) {
    return "unsafe";
  }
  try {
    return observer.isSafePartialPrefix(operation, completedSteps, innerPlan) ? "safe" : "unsafe";
  } catch {
    return "inconclusive";
  }
}

// Untraced helpers below share the enclosing classifyOnStart, execute, or COMMIT-cut span.
// Every observer and worker exit (typed error, throw, defect, internal interrupt) maps to
// explicit "inconclusive" so both live settlement and start-up fail closed to repair-required (R-79).
export const observeOperationOutcome = Effect.fnUntraced(function* (
  worker: Worker.SkillMutationWorker["Service"],
  operation: SkillJournalOperation,
  observer?: SkillOperationObserver,
  decodedPlans?: Map<SkillOps.SkillOperationId, Schema.Json>,
): Effect.fn.Return<SkillOperationObservationResult, never> {
  if (!observer) {
    return { kind: "inconclusive" };
  }
  const envelope = decodeOperationEnvelope(operation.planJson);
  if (Option.isNone(envelope)) {
    return { kind: "inconclusive" };
  }
  const innerPlan = envelope.value.plan;
  decodedPlans?.set(operation.opId, innerPlan);

  const targetsExit = yield* Effect.exit(
    Effect.suspend(() => observer.proveTargets(operation, innerPlan)),
  );
  if (Exit.isFailure(targetsExit) || targetsExit.value === null || targetsExit.value.length === 0) {
    return { kind: "inconclusive" };
  }
  const targets = targetsExit.value;

  for (const proof of targets) {
    const listedExit = yield* Effect.exit(
      Effect.suspend(() => worker.dispatch({ op: "listLeftovers", proof })),
    );
    if (
      Exit.isFailure(listedExit) ||
      !Array.isArray(listedExit.value) ||
      listedExit.value.some((slot) => slot.operationId === operation.opId)
    ) {
      return { kind: "inconclusive" };
    }
  }

  const observedExit = yield* Effect.exit(
    Effect.suspend(() => observer.observeSteps(operation, targets, innerPlan)),
  );
  if (Exit.isFailure(observedExit)) {
    return { kind: "inconclusive" };
  }
  const verified = verifyObservedSteps(operation, observedExit.value);
  if (verified === null) {
    return { kind: "inconclusive" };
  }
  return { kind: "proved", images: verified, innerPlan };
});

export const observeOperation = Effect.fnUntraced(function* (
  worker: Worker.SkillMutationWorker["Service"],
  operation: SkillJournalOperation,
  observer?: SkillOperationObserver,
  decodedPlans?: Map<SkillOps.SkillOperationId, Schema.Json>,
) {
  const result = yield* observeOperationOutcome(worker, operation, observer, decodedPlans);
  return result.kind === "proved" ? result.images : null;
});

export function proveOperationUnchanged(
  worker: Worker.SkillMutationWorker["Service"],
  operation: SkillJournalOperation,
  observer?: SkillOperationObserver,
): Effect.Effect<boolean, never> {
  return Effect.map(
    observeOperationOutcome(worker, operation, observer),
    (observation) =>
      observation.kind === "proved" && operation.steps.every((step) => step.state === "pending"),
  );
}

export const classifyObservedLivePrefix = Effect.fnUntraced(function* (
  worker: Worker.SkillMutationWorker["Service"],
  operation: SkillJournalOperation,
  observer?: SkillOperationObserver,
): Effect.fn.Return<SkillOps.SkillOperationFinishedStatus, never> {
  const observation = yield* observeOperationOutcome(worker, operation, observer);
  if (observation.kind === "inconclusive") {
    return "repair-required";
  }
  const completedSteps = operation.steps.filter((step) => step.state === "done").length;
  if (completedSteps === 0) {
    return "conflict";
  }
  return evaluateSafePartialPrefix(observer, operation, completedSteps, observation.innerPlan) ===
    "safe"
    ? "partial"
    : "repair-required";
});
