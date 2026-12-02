// @effect-diagnostics-next-line nodeBuiltinImport:off -- Domain-separated SHA-256 digest of review identifiers.
import * as NodeCrypto from "node:crypto";

import { AuthFilesystemWriteScope, type EnvironmentId, type ProjectId } from "@t3tools/contracts";
import * as SkillOps from "@t3tools/contracts/skillOperations";
import * as NodeSqlite from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import type * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import * as Target from "./SkillMutationTarget.ts";
import * as Worker from "./SkillMutationWorker.ts";
import * as Journal from "./SkillOperationJournal.ts";
import {
  classifyObservedLivePrefix,
  decodeOperationEnvelope,
  isSqlError,
  logSettlementWarning,
  observeOperation,
  prepareFinishDetails,
  proveOperationUnchanged,
  SkillOperationExecutorError,
  SkillOperationSettlementError,
  type SkillJournalOperation,
  type SkillOperationDirection,
  type SkillOperationJournalFailure,
  type SkillOperationObserver,
  type SkillOperationWorkerProof,
} from "./SkillOperationObservation.ts";
import * as Reviews from "./SkillOperationReviews.ts";
import {
  SkillOperationExecutorConfig,
  SkillOperationReadiness,
  SkillOperationStartup,
  type SkillOperationReadinessState,
  type SkillOperationStartReport,
} from "./SkillOperationStartup.ts";

export {
  SkillOperationExecutorConfig,
  SkillOperationExecutorError,
  SkillOperationReadiness,
  SkillOperationSettlementError,
  type SkillJournalOperation,
  type SkillOperationDirection,
  type SkillOperationObserver,
  type SkillOperationReadinessState,
  type SkillOperationStartReport,
  type SkillOperationWorkerProof,
};

type JournalReserveMethod = Journal.SkillOperationJournal["Service"]["reserve"];

export type SkillOperationStepResult =
  | { readonly kind: "done"; readonly receipt?: Journal.SkillStepReceipt }
  | { readonly kind: "conflict" | "repair-required"; readonly reason?: string };

export type SkillOperationStep = {
  readonly preimage: string;
  readonly postimage: string;
  readonly undo: Uint8Array | null;
  readonly run: (
    opId: SkillOps.SkillOperationId,
    ordinal: number,
  ) => Effect.Effect<
    SkillOperationStepResult,
    Worker.SkillMutationWorkerError | SkillOperationExecutorError
  >;
};

export type SkillOperationSealedPlan = {
  readonly kind: SkillOps.SkillOperationKind;
  readonly targetIdentity: SkillOps.SkillOperationTargetIdentity;
  readonly preconditionDigest: string;
  readonly operationClasses: readonly SkillOps.SkillOperationClass[];
  readonly projectId: ProjectId | null;
  readonly claims: readonly Journal.SkillOperationClaim[];
  readonly related?: NonNullable<Parameters<JournalReserveMethod>[1]>["related"];
  readonly plan: Schema.Json;
  readonly steps: readonly SkillOperationStep[];
  readonly checkLive?: Effect.Effect<boolean, SqlError.SqlError>;
  readonly observer?: SkillOperationObserver;
  /** Runs inside the final settlement durable transaction after markStepDone and before finish("applied"). */
  readonly commitApplied?: (
    opId: SkillOps.SkillOperationId,
    operation: SkillJournalOperation,
  ) => Effect.Effect<void, SqlError.SqlError | SkillOperationSettlementError>;
};

export type SkillOperationExecuteRequest = {
  readonly session: Target.SkillMutationSession;
  readonly environmentId: EnvironmentId;
  readonly reviewId: SkillOps.SkillOperationReviewId;
  readonly requestId: SkillOps.SkillOperationRequestId;
  readonly operationClass: SkillOps.SkillOperationClass;
  readonly direction: SkillOperationDirection;
  readonly prepare?: (
    review: Reviews.SkillOperationReview,
  ) => Effect.Effect<void, SkillOperationExecutorError>;
  readonly seal: (
    claimedReview: Reviews.ClaimedSkillOperationReview,
  ) => Effect.Effect<SkillOperationSealedPlan, SkillOperationExecutorError>;
};

export type SkillOperationExecuteResult = {
  readonly receipt: "reserved" | "existing";
  readonly operation: SkillJournalOperation;
};

type ReplayIdentity = {
  readonly reviewIdDigest: string;
  readonly direction: SkillOperationDirection;
  readonly operationClass: SkillOps.SkillOperationClass;
};

type ExecutionRequestContext = {
  readonly request: SkillOperationExecuteRequest;
  readonly requestKey: string;
  readonly identity: ReplayIdentity;
  readonly reviewContext: {
    readonly environmentId: EnvironmentId;
    readonly sessionId: Target.SkillMutationSession["sessionId"];
    readonly authority: Target.SkillMutationSession["authority"];
    readonly scopes: Target.SkillMutationSession["scopes"];
    readonly operationClass: SkillOps.SkillOperationClass;
  };
};

type OwnerSettlement =
  | { readonly kind: "result"; readonly value: SkillOperationExecuteResult }
  | {
      readonly kind: "commit-cut-recovered";
      readonly recoveredOperation: SkillJournalOperation;
      readonly initiatorCause: Cause.Cause<SkillOperationExecutorError>;
    };

type ActiveOperationOwner = {
  readonly requestKey: string;
  readonly identity: ReplayIdentity;
  phase: "preparing" | "reserving" | "executing" | "settling" | "done";
  fiber: Fiber.Fiber<OwnerSettlement, SkillOperationExecutorError> | null;
  readonly settled: Deferred.Deferred<OwnerSettlement, SkillOperationExecutorError>;
  publishedSettlement: Exit.Exit<OwnerSettlement, SkillOperationExecutorError> | null;
};

type ActiveOwnerMatch =
  | { readonly kind: "empty" }
  | { readonly kind: "occupied" }
  | { readonly kind: "exact"; readonly owner: ActiveOperationOwner };

type AdmissionDecision =
  | { readonly kind: "busy" }
  | { readonly kind: "joined"; readonly owner: ActiveOperationOwner }
  | { readonly kind: "started"; readonly owner: ActiveOperationOwner };

// The child can return these after a job was dispatched; only the worker's `unsent` mark proves it was not.
const REFUSAL_WORKER_REASONS = new Set(["message-too-large", "invalid-job", "unsupported"]);

const REVIEW_ERROR_REASON: Record<
  Reviews.SkillOperationReviewError["reason"],
  SkillOperationExecutorError["reason"]
> = {
  expired: "review-expired",
  consumed: "review-used",
  "generation-ended": "generation-ended",
  unknown: "review-invalid",
  mismatch: "review-invalid",
};

function executorError(
  reason: SkillOperationExecutorError["reason"],
  cause?: unknown,
  opId?: SkillOps.SkillOperationId,
): SkillOperationExecutorError {
  return new SkillOperationExecutorError({
    reason,
    ...(opId === undefined ? {} : { opId }),
    ...(cause === undefined ? {} : { cause }),
  });
}

function toJournalRefusal(
  error: SkillOperationJournalFailure,
  liveGuardFailure?: SkillOperationExecutorError | null,
  opId?: SkillOps.SkillOperationId,
): SkillOperationExecutorError {
  if (isSqlError(error)) {
    return executorError("storage-error", error, opId);
  }
  if (error.reason === "invalid-transition" && liveGuardFailure) {
    return liveGuardFailure;
  }
  return executorError(error.reason, error, opId);
}

function toReviewRefusal(error: Reviews.SkillOperationReviewError): SkillOperationExecutorError {
  return executorError(REVIEW_ERROR_REASON[error.reason], error);
}

function isSameReplayIdentity(left: ReplayIdentity, right: ReplayIdentity): boolean {
  return (
    left.reviewIdDigest === right.reviewIdDigest &&
    left.direction === right.direction &&
    left.operationClass === right.operationClass
  );
}

function matchesReplayIdentity(
  operation: SkillJournalOperation,
  identity: ReplayIdentity,
): boolean {
  const envelope = decodeOperationEnvelope(operation.planJson);
  return (
    Option.isSome(envelope) &&
    isSameReplayIdentity(envelope.value, identity) &&
    SkillOps.skillOperationClass(operation.kind) === identity.operationClass
  );
}

function asExistingResult(operation: SkillJournalOperation): SkillOperationExecuteResult {
  return { receipt: "existing", operation };
}

function replayExistingOperation(
  operation: SkillJournalOperation,
  identity: ReplayIdentity,
): Effect.Effect<SkillOperationExecuteResult, SkillOperationExecutorError> {
  if (matchesReplayIdentity(operation, identity)) {
    return Effect.succeed(asExistingResult(operation));
  }
  return Effect.fail(executorError("request-conflict"));
}

function createExecutionContext(request: SkillOperationExecuteRequest): ExecutionRequestContext {
  const { sessionId, authority, scopes } = request.session;
  const { environmentId, operationClass, direction, requestId, reviewId } = request;
  const reviewIdDigestHex = NodeCrypto.createHash("sha256")
    .update(`t3-skill-review-id:v1\0${reviewId}`)
    .digest("hex");
  const identity: ReplayIdentity = {
    reviewIdDigest: `sha256:${reviewIdDigestHex}`,
    direction,
    operationClass,
  };
  const reviewContext = {
    environmentId,
    sessionId,
    authority,
    scopes,
    operationClass,
  };
  return {
    request,
    requestKey: `${sessionId}\0${requestId}`,
    identity,
    reviewContext,
  };
}

function matchesReservedOperation(
  operation: SkillJournalOperation,
  context: ExecutionRequestContext,
  sealedPlan: SkillOperationSealedPlan,
): boolean {
  const expectedUndoOfOpId =
    sealedPlan.related?.purpose === "undo" ? sealedPlan.related.opId : null;
  return (
    operation.status === "pending" &&
    operation.issuerSessionId === context.request.session.sessionId &&
    operation.requestId === context.request.requestId &&
    operation.kind === sealedPlan.kind &&
    operation.targetIdentity === sealedPlan.targetIdentity &&
    operation.projectId === sealedPlan.projectId &&
    operation.preconditionDigest === sealedPlan.preconditionDigest &&
    operation.undoOfOpId === expectedUndoOfOpId &&
    matchesReplayIdentity(operation, context.identity)
  );
}

function toAuthorizationError(error: Target.SkillMutationTargetError): SkillOperationExecutorError {
  if (error.reason === "team-host" || error.reason === "route-forbidden") {
    return executorError(error.reason, error);
  }
  return executorError("scope-required", error);
}

function requireMutationAuthority(
  session: Target.SkillMutationSession,
): Effect.Effect<void, SkillOperationExecutorError> {
  const authorityCheck = Target.requireSkillMutationAuthority(session) as Effect.Effect<
    void,
    Target.SkillMutationTargetError
  >;
  return authorityCheck.pipe(
    Effect.mapError(toAuthorizationError),
    Effect.andThen(
      session.scopes.includes(AuthFilesystemWriteScope)
        ? Effect.void
        : executorError("scope-required"),
    ),
  );
}

function canInterruptOnStop(owner: ActiveOperationOwner): boolean {
  return owner.phase === "preparing" || owner.phase === "reserving";
}

function withStepDone(
  operation: SkillJournalOperation,
  ordinal: number,
  receipt: Journal.SkillStepReceipt | null,
): SkillJournalOperation {
  return {
    ...operation,
    steps: operation.steps.map((step) =>
      step.ordinal === ordinal ? { ...step, state: "done" as const, receipt } : step,
    ),
  };
}

function isPlanValidForReview(
  direction: SkillOperationDirection,
  claimedReview: Reviews.ClaimedSkillOperationReview,
  sealedPlan: SkillOperationSealedPlan,
): boolean {
  const matchesDirection =
    direction === "forward"
      ? sealedPlan.related === undefined
      : sealedPlan.related?.purpose === direction;
  return (
    sealedPlan.operationClasses.includes("filesystem") &&
    SkillOps.skillOperationClass(sealedPlan.kind) === "filesystem" &&
    sealedPlan.targetIdentity === claimedReview.evidence.targetIdentity &&
    sealedPlan.steps.length > 0 &&
    matchesDirection
  );
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const journal = yield* Journal.SkillOperationJournal;
  const reviews = yield* Reviews.SkillOperationReviews;
  const worker = yield* Worker.SkillMutationWorker;
  const startup = yield* SkillOperationStartup;
  const config = yield* SkillOperationExecutorConfig;
  const serviceScope = yield* Effect.scope;
  const drainScope = yield* Scope.make();
  const durable = NodeSqlite.withDurableTransaction(sql);

  let stopping = false;
  let activeOwner: ActiveOperationOwner | null = null;

  const isOpen = (): boolean => !stopping && startup.currentSync() === "ready";

  const ensureOpen = (): Effect.Effect<void, SkillOperationExecutorError> =>
    Effect.suspend(() =>
      isOpen() ? Effect.void : Effect.fail(executorError("placement-unavailable")),
    );

  const matchActiveOwner = (context: ExecutionRequestContext): ActiveOwnerMatch => {
    const owner = activeOwner;
    if (owner === null) {
      return { kind: "empty" };
    }
    if (
      owner.requestKey === context.requestKey &&
      isSameReplayIdentity(owner.identity, context.identity)
    ) {
      return { kind: "exact", owner };
    }
    return { kind: "occupied" };
  };

  const failUnavailableWhenStopping = <A>(effect: Effect.Effect<A, SkillOperationExecutorError>) =>
    Effect.catchCauseIf(
      effect,
      () => stopping,
      () => executorError("placement-unavailable"),
    );

  const findOperationByRequest = (
    request: SkillOperationExecuteRequest,
  ): Effect.Effect<SkillJournalOperation | undefined, SkillOperationExecutorError> =>
    Effect.mapError(journal.findByRequest(request.session.sessionId, request.requestId), (error) =>
      toJournalRefusal(error),
    );

  const claimReview = (
    context: ExecutionRequestContext,
  ): Effect.Effect<Reviews.ClaimedSkillOperationReview, SkillOperationExecutorError> =>
    Effect.mapError(
      reviews.claim(context.request.reviewId, context.request.requestId, context.reviewContext),
      toReviewRefusal,
    );

  const observerForPlan = (
    sealedPlan: SkillOperationSealedPlan,
  ): SkillOperationObserver | undefined =>
    sealedPlan.observer ?? config.startupInspectors?.[sealedPlan.kind];

  // SkillOperationJournal.SkillOperationAdmission.checkLive returns boolean and maps false to
  // invalid-transition; capture the specific executor refusal here so toJournalRefusal restores it.
  const createLiveAdmissionGuard = (
    context: ExecutionRequestContext,
    sealedPlan: SkillOperationSealedPlan,
  ) => {
    let refusal: SkillOperationExecutorError | null = null;
    const checkLive: Effect.Effect<boolean, SqlError.SqlError> = Effect.gen(function* () {
      refusal = null;
      if (sealedPlan.checkLive) {
        const isGrantLive = yield* sealedPlan.checkLive;
        if (!isGrantLive) {
          refusal = executorError("stale-grant");
          return false;
        }
      }
      const reviewClaim = yield* Effect.result(claimReview(context));
      if (Result.isFailure(reviewClaim)) {
        refusal = reviewClaim.failure;
        return false;
      }
      return true;
    });
    return {
      checkLive,
      refusal: () => refusal,
    };
  };

  const executeSteps = Effect.fnUntraced(function* (
    reservedOperation: SkillJournalOperation,
    sealedPlan: SkillOperationSealedPlan,
    owner: ActiveOperationOwner,
    context: ExecutionRequestContext,
  ) {
    const { opId } = reservedOperation;
    const observer = observerForPlan(sealedPlan);
    const buildFinishDetails = observer?.buildFinishDetails;
    let currentOperation = reservedOperation;
    let completedSteps = 0;

    const settlePrefixFailure = (
      allowZeroConflictWithoutObserve: boolean,
    ): Effect.Effect<SkillOps.SkillOperationFinishedStatus, never> =>
      completedSteps === 0 && allowZeroConflictWithoutObserve
        ? Effect.succeed("conflict")
        : classifyObservedLivePrefix(worker, currentOperation, observer);

    const handleTransactionFailure = (
      error: SkillOperationJournalFailure | SkillOperationExecutorError,
    ) =>
      Effect.andThen(
        isSqlError(error)
          ? logSettlementWarning("Settlement SQL failed", error, opId)
          : Effect.void,
        Effect.fail(
          error._tag === "SkillOperationExecutorError"
            ? error
            : toJournalRefusal(error, undefined, opId),
        ),
      );

    const asReservedResult = (persisted?: SkillJournalOperation): SkillOperationExecuteResult => ({
      receipt: "reserved",
      operation: persisted ?? currentOperation,
    });

    const finishOperation = (
      status: SkillOps.SkillOperationFinishedStatus,
      reason?: string,
    ): Effect.Effect<SkillOperationExecuteResult, SkillOperationExecutorError> =>
      prepareFinishDetails(
        journal,
        buildFinishDetails?.(currentOperation, status, completedSteps, reason),
      ).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            owner.phase = "settling";
          }),
        ),
        Effect.flatMap((preparedDetails) =>
          Effect.catch(journal.finish(opId, status, preparedDetails), handleTransactionFailure),
        ),
        Effect.andThen(Effect.map(findOperationByRequest(context.request), asReservedResult)),
      );

    for (let ordinal = 0; ordinal < sealedPlan.steps.length; ordinal += 1) {
      if (stopping) {
        return yield* finishOperation(yield* settlePrefixFailure(false), "stopped");
      }

      const stepResult = yield* Effect.result(sealedPlan.steps[ordinal]!.run(opId, ordinal));
      if (Result.isFailure(stepResult)) {
        const error = stepResult.failure;
        let failureStatus: SkillOps.SkillOperationFinishedStatus = "repair-required";
        if (error._tag === "SkillMutationWorkerError") {
          const isDeliveryLost =
            error.reason === "worker-lost" || error.reason === "result-undeliverable";
          if (REFUSAL_WORKER_REASONS.has(error.reason)) {
            failureStatus = yield* settlePrefixFailure(error.unsent === true);
          } else if (error.reason === "conflict" || (isDeliveryLost && observer !== undefined)) {
            failureStatus = yield* settlePrefixFailure(false);
          }
        }
        return yield* finishOperation(failureStatus, error.reason);
      }

      const stepOutcome = stepResult.success;
      if (stepOutcome.kind !== "done") {
        const failureStatus: SkillOps.SkillOperationFinishedStatus =
          stepOutcome.kind === "conflict" ? yield* settlePrefixFailure(false) : "repair-required";
        return yield* finishOperation(failureStatus, stepOutcome.reason);
      }

      const preparedReceipt = stepOutcome.receipt
        ? yield* Effect.option(journal.prepareStepReceipt(stepOutcome.receipt))
        : null;
      if (preparedReceipt !== null && Option.isNone(preparedReceipt)) {
        return yield* finishOperation("repair-required", "invalid-receipt");
      }

      const nextCompletedSteps = ordinal + 1;
      const isLastStep = ordinal === sealedPlan.steps.length - 1;
      const candidateOperation = withStepDone(
        currentOperation,
        ordinal,
        stepOutcome.receipt ?? null,
      );
      let innerPlan: Schema.Json | undefined;
      if (observer !== undefined) {
        const decodedPlans = new Map<SkillOps.SkillOperationId, Schema.Json>();
        const verified = yield* observeOperation(
          worker,
          candidateOperation,
          observer,
          decodedPlans,
        );
        if (verified === null) {
          return yield* finishOperation("repair-required", "postimage-mismatch");
        }
        innerPlan = decodedPlans.get(opId);
      }

      let terminalStatus: SkillOps.SkillOperationFinishedStatus | null = null;
      if (isLastStep) {
        terminalStatus = "applied";
      } else if (stopping) {
        terminalStatus =
          innerPlan !== undefined &&
          observer?.isSafePartialPrefix?.(candidateOperation, nextCompletedSteps, innerPlan) ===
            true
            ? "partial"
            : "repair-required";
      }

      const finishReason = !isLastStep && stopping ? "stopped" : undefined;
      const rawFinishDetails =
        terminalStatus !== null
          ? buildFinishDetails?.(
              candidateOperation,
              terminalStatus,
              nextCompletedSteps,
              finishReason,
            )
          : undefined;
      const preparedDetails = rawFinishDetails
        ? yield* Effect.option(journal.prepareFinishDetails(rawFinishDetails))
        : null;

      if (preparedDetails !== null && Option.isNone(preparedDetails)) {
        return yield* finishOperation("repair-required", "invalid-finish-details");
      }
      if (terminalStatus !== null) {
        owner.phase = "settling";
      }

      const settlementTransaction = Effect.gen(function* () {
        yield* journal.markStepDone(
          opId,
          ordinal,
          preparedReceipt !== null ? preparedReceipt.value : undefined,
        );
        if (terminalStatus === null) {
          return;
        }
        if (terminalStatus === "applied" && sealedPlan.commitApplied !== undefined) {
          yield* sealedPlan.commitApplied(opId, candidateOperation);
        }
        yield* journal.finish(
          opId,
          terminalStatus,
          preparedDetails !== null ? preparedDetails.value : undefined,
        );
        if (terminalStatus === "applied" && sealedPlan.related?.purpose === "undo") {
          yield* journal.recordUndo(sealedPlan.related.opId, opId);
        }
      });
      const txResult = yield* Effect.result(durable(settlementTransaction));
      if (Result.isFailure(txResult)) {
        const txError = txResult.failure;
        if (terminalStatus === null) {
          return yield* txError._tag === "SkillOperationSettlementError"
            ? Effect.fail(executorError("storage-error", txError, opId))
            : handleTransactionFailure(txError);
        }
        if (isSqlError(txError)) {
          yield* logSettlementWarning("Settlement SQL failed", txError, opId);
        }
        const persisted = yield* Effect.orElseSucceed(
          findOperationByRequest(context.request),
          () => undefined,
        );
        if (persisted !== undefined && persisted.status !== "pending") {
          return asReservedResult(persisted);
        }
        const observedBase = persisted ?? currentOperation;
        const observedStatus = yield* classifyObservedLivePrefix(worker, observedBase, observer);
        const failureReason =
          txError._tag === "SkillOperationSettlementError" ? txError.reason : "settlement-failed";
        const settledDetails = yield* prepareFinishDetails(
          journal,
          buildFinishDetails?.(observedBase, observedStatus, completedSteps, failureReason),
        );
        const finishResult = yield* Effect.result(
          journal.finish(opId, observedStatus, settledDetails),
        );
        if (Result.isFailure(finishResult)) {
          if (isSqlError(finishResult.failure)) {
            yield* logSettlementWarning(
              "Failed-settlement recovery SQL failed",
              finishResult.failure,
              opId,
            );
          }
          return yield* executorError("storage-error", finishResult.failure, opId);
        }
        return asReservedResult(yield* findOperationByRequest(context.request));
      }
      currentOperation = candidateOperation;
      completedSteps = nextCompletedSteps;
      if (terminalStatus !== null) {
        return asReservedResult(yield* findOperationByRequest(context.request));
      }
    }

    return yield* finishOperation("repair-required");
  });

  const settleCommitCut = Effect.fnUntraced(function* (
    context: ExecutionRequestContext,
    sealedPlan: SkillOperationSealedPlan,
  ) {
    const found = yield* Effect.orElseSucceed(
      findOperationByRequest(context.request),
      () => undefined,
    );
    if (!found || !matchesReservedOperation(found, context, sealedPlan)) {
      return undefined;
    }

    const observer = observerForPlan(sealedPlan);
    const unchanged = yield* proveOperationUnchanged(worker, found, observer);
    const status: SkillOps.SkillOperationFinishedStatus = unchanged
      ? "conflict"
      : "repair-required";
    const reasonTag = unchanged ? "reserve-cut-unchanged" : "reserve-cut-ambiguous";
    const preparedDetails = yield* prepareFinishDetails(
      journal,
      observer?.buildFinishDetails?.(found, status, 0, reasonTag),
    );
    const settled = yield* journal.finish(found.opId, status, preparedDetails).pipe(
      Effect.andThen(findOperationByRequest(context.request)),
      Effect.catch((error) =>
        Effect.as(logSettlementWarning("COMMIT-cut settlement failed", error, found.opId), found),
      ),
    );
    return settled ?? found;
  });

  const awaitOwner = (
    owner: ActiveOperationOwner,
    isInitiator: boolean,
  ): Effect.Effect<SkillOperationExecuteResult, SkillOperationExecutorError> =>
    Deferred.await(owner.settled).pipe(
      Effect.flatMap(
        (settlement): Effect.Effect<SkillOperationExecuteResult, SkillOperationExecutorError> => {
          if (settlement.kind === "commit-cut-recovered") {
            if (isInitiator) {
              return Effect.failCause(settlement.initiatorCause);
            }
            return Effect.succeed(asExistingResult(settlement.recoveredOperation));
          }
          if (isInitiator) {
            return Effect.succeed(settlement.value);
          }
          return Effect.succeed(asExistingResult(settlement.value.operation));
        },
      ),
    );

  const resolveExisting = Effect.fnUntraced(function* (context: ExecutionRequestContext) {
    const activeMatch = matchActiveOwner(context);
    if (activeMatch.kind === "exact") {
      return yield* awaitOwner(activeMatch.owner, false);
    }

    const existing = yield* findOperationByRequest(context.request);
    if (existing === undefined) {
      return null;
    }
    if (!matchesReplayIdentity(existing, context.identity)) {
      return yield* executorError("request-conflict");
    }
    if (existing.status === "pending") {
      const liveMatch = matchActiveOwner(context);
      if (liveMatch.kind === "exact") {
        return yield* awaitOwner(liveMatch.owner, false);
      }
      // A receipt this call has read is its answer; only a fresher row of the same operation replaces it (R-59).
      const refreshed = yield* findOperationByRequest(context.request);
      if (refreshed !== undefined && refreshed.opId === existing.opId) {
        return asExistingResult(refreshed);
      }
    }
    return asExistingResult(existing);
  });

  const runOwner = (
    context: ExecutionRequestContext,
    owner: ActiveOperationOwner,
  ): Effect.Effect<OwnerSettlement, SkillOperationExecutorError> =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        if (stopping) {
          return yield* executorError("placement-unavailable");
        }
        const persisted = yield* failUnavailableWhenStopping(
          restore(findOperationByRequest(context.request)),
        );
        if (persisted !== undefined) {
          const replay = yield* replayExistingOperation(persisted, context.identity);
          return { kind: "result", value: replay } satisfies OwnerSettlement;
        }
        if (stopping) {
          return yield* executorError("placement-unavailable");
        }
        yield* Effect.mapError(
          reviews.peek(context.request.reviewId, context.reviewContext),
          toReviewRefusal,
        );
        const claimedReview = yield* claimReview(context);

        const sealedPlan = yield* failUnavailableWhenStopping(
          restore(context.request.seal(claimedReview)),
        );
        if (!isPlanValidForReview(context.request.direction, claimedReview, sealedPlan)) {
          return yield* executorError("invalid-plan");
        }
        if (stopping) {
          return yield* executorError("placement-unavailable");
        }
        yield* claimReview(context);

        const liveAdmissionGuard = createLiveAdmissionGuard(context, sealedPlan);
        const { targetIdentity, kind, preconditionDigest, projectId, claims, related, plan } =
          sealedPlan;
        const reservationInput = {
          issuerSessionId: context.request.session.sessionId,
          requestId: context.request.requestId,
          targetIdentity,
          kind,
          preconditionDigest,
          plan: {
            executorVersion: 1,
            ...context.identity,
            action: claimedReview.action,
            plan,
          },
          steps: sealedPlan.steps.map(({ preimage, postimage, undo }) => ({
            preimage,
            postimage,
            undo,
          })),
        };
        const admission = {
          projectId,
          claims,
          ...(related ? { related } : {}),
          checkLive: liveAdmissionGuard.checkLive,
        };

        owner.phase = "reserving";
        const reserveExit = yield* Effect.exit(
          restore(journal.reserve(reservationInput, admission)),
        );
        if (Exit.isFailure(reserveExit)) {
          const recoveredOperation = yield* settleCommitCut(context, sealedPlan);
          const errorOption = Cause.findErrorOption(reserveExit.cause);
          let initiatorCause: Cause.Cause<SkillOperationExecutorError>;
          if (Option.isSome(errorOption)) {
            initiatorCause = Cause.fail(
              toJournalRefusal(errorOption.value, liveAdmissionGuard.refusal()),
            );
          } else if (stopping) {
            initiatorCause = Cause.fail(executorError("placement-unavailable"));
          } else {
            initiatorCause = reserveExit.cause as Cause.Cause<never>;
          }

          if (recoveredOperation !== undefined) {
            return {
              kind: "commit-cut-recovered",
              recoveredOperation,
              initiatorCause,
            } satisfies OwnerSettlement;
          }
          return yield* Effect.failCause(initiatorCause);
        }

        const reserveResult = reserveExit.value;
        if (reserveResult.kind === "existing") {
          const replay = yield* replayExistingOperation(reserveResult.operation, context.identity);
          return { kind: "result", value: replay } satisfies OwnerSettlement;
        }
        owner.phase = "executing";
        const executed = yield* executeSteps(reserveResult.operation, sealedPlan, owner, context);
        return { kind: "result", value: executed } satisfies OwnerSettlement;
      }).pipe(
        // Store the typed settlement under the mask before exiting so a pending stop interrupt at
        // mask exit does not replace a recovered COMMIT-cut receipt or result (R-49).
        Effect.onExit((exit) =>
          Effect.sync(() => {
            if (owner.publishedSettlement === null) {
              owner.publishedSettlement = exit;
            }
          }),
        ),
      ),
    );

  // Admission runs in one synchronous Effect.withFiber callback with no suspension point (R-52):
  // slot read, synchronous stop/readiness check, owner publication, drain-scope fork, and observer
  // registration complete in one JS turn; callers only await settlement after it (R-48).
  const admitSynchronously = (
    context: ExecutionRequestContext,
  ): Effect.Effect<AdmissionDecision, SkillOperationExecutorError> =>
    Effect.withFiber((parent): Effect.Effect<AdmissionDecision, SkillOperationExecutorError> => {
      const existingMatch = matchActiveOwner(context);
      if (existingMatch.kind === "occupied") {
        return Effect.succeed({ kind: "busy" } as const);
      }
      if (existingMatch.kind === "exact") {
        return Effect.succeed({ kind: "joined", owner: existingMatch.owner } as const);
      }
      if (!isOpen()) {
        return Effect.fail(executorError("placement-unavailable"));
      }

      const nextOwner: ActiveOperationOwner = {
        requestKey: context.requestKey,
        identity: context.identity,
        phase: "preparing",
        fiber: null,
        settled: Deferred.makeUnsafe(),
        publishedSettlement: null,
      };

      let ownerSettled = false;
      let ownerRegistered = false;
      const onOwnerExit = (exit: Exit.Exit<OwnerSettlement, SkillOperationExecutorError>) => {
        if (ownerSettled) {
          return;
        }
        ownerSettled = true;
        nextOwner.phase = "done";
        nextOwner.fiber = null;
        if (activeOwner === nextOwner) {
          activeOwner = null;
        }
        let settlement = nextOwner.publishedSettlement ?? exit;
        if (
          nextOwner.publishedSettlement === null &&
          Exit.isFailure(exit) &&
          Cause.hasInterruptsOnly(exit.cause) &&
          stopping
        ) {
          settlement = Exit.fail(executorError("placement-unavailable"));
        }
        Deferred.doneUnsafe(nextOwner.settled, settlement);
      };
      const registerOwnerFiber = (
        fiber: Fiber.Fiber<OwnerSettlement, SkillOperationExecutorError>,
      ) => {
        if (ownerRegistered || ownerSettled) {
          return;
        }
        ownerRegistered = true;
        nextOwner.fiber = fiber;
        fiber.addObserver(onOwnerExit);
        Fiber.runIn(fiber, drainScope);
      };

      const runForkedOwner = Effect.withFiber((self) => {
        registerOwnerFiber(self as Fiber.Fiber<OwnerSettlement, SkillOperationExecutorError>);
        if (stopping) {
          return Effect.fail(executorError("placement-unavailable"));
        }
        return runOwner(context, nextOwner);
      });

      activeOwner = nextOwner;
      const fiber = Effect.runForkWith(parent.context)(runForkedOwner);
      registerOwnerFiber(fiber);
      return Effect.succeed({ kind: "started", owner: nextOwner } as const);
    });

  const admit = Effect.fnUntraced(function* (context: ExecutionRequestContext) {
    const decision = yield* admitSynchronously(context);
    if (decision.kind === "busy") {
      return null;
    }
    return yield* awaitOwner(decision.owner, decision.kind === "started");
  });

  const resolveOccupiedSlot = Effect.fnUntraced(function* (context: ExecutionRequestContext) {
    const recovered = yield* resolveExisting(context);
    if (recovered !== null) {
      return recovered;
    }
    return yield* executorError("busy");
  });

  const execute = Effect.fn("SkillOperationExecutor.execute")(function* (
    request: SkillOperationExecuteRequest,
  ) {
    yield* requireMutationAuthority(request.session);
    yield* ensureOpen();

    const context = createExecutionContext(request);
    const existing = yield* resolveExisting(context);
    if (existing !== null) {
      return existing;
    }
    if (request.operationClass !== "filesystem") {
      return yield* executorError("review-invalid");
    }

    const peekResult = yield* Effect.result(
      Effect.mapError(reviews.peek(request.reviewId, context.reviewContext), toReviewRefusal),
    );
    if (Result.isFailure(peekResult)) {
      const recovered = yield* resolveExisting(context);
      if (recovered !== null) {
        return recovered;
      }
      return yield* peekResult.failure;
    }

    const matchAfterPeek = matchActiveOwner(context);
    if (matchAfterPeek.kind === "exact") {
      return yield* awaitOwner(matchAfterPeek.owner, false);
    }
    if (matchAfterPeek.kind === "occupied") {
      return yield* resolveOccupiedSlot(context);
    }

    if (request.prepare) {
      yield* request.prepare(peekResult.success);
      const afterPrepare = yield* resolveExisting(context);
      if (afterPrepare !== null) {
        return afterPrepare;
      }
    }

    const admitted = yield* admit(context);
    if (admitted !== null) {
      return admitted;
    }
    return yield* resolveOccupiedSlot(context);
  });

  const stop = Effect.fn("SkillOperationExecutor.stop")(function* () {
    // Close both admission gates in one synchronous transition before either service waits (R-50).
    stopping = true;
    startup.beginStop();
    const owner = activeOwner;
    if (owner?.fiber) {
      if (canInterruptOnStop(owner)) {
        yield* Fiber.interrupt(owner.fiber);
      } else {
        yield* Fiber.await(owner.fiber);
      }
    }
    yield* startup.stop();
  });

  yield* Scope.addFinalizer(
    serviceScope,
    Effect.ensuring(stop(), Scope.close(drainScope, Exit.void)),
  );

  return {
    execute,
    classifyOnStart: startup.classifyOnStart,
    readiness: startup.current,
    awaitReady: startup.awaitReady,
    stop,
  };
});

/** @public Server-owned executor for accepted Skills mutations. */
export class SkillOperationExecutor extends Context.Service<SkillOperationExecutor>()(
  "t3/skills/SkillOperationExecutor",
  { make },
) {}

/** @public Provided in `layerLowerSkills`. */
export const layer = Layer.effect(SkillOperationExecutor, SkillOperationExecutor.make);
