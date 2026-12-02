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
  decodeOperationEnvelope,
  isSqlError,
  logSettlementWarning,
  prepareFinishDetails,
  proveOperationUnchanged,
  SkillOperationExecutorError,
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
  forked: boolean;
  fiber: Fiber.Fiber<OwnerSettlement, SkillOperationExecutorError> | null;
  readonly fiberReady: Deferred.Deferred<void>;
  readonly settled: Deferred.Deferred<OwnerSettlement, SkillOperationExecutorError>;
  publishedSettlement: Exit.Exit<OwnerSettlement, SkillOperationExecutorError> | null;
};

type ActiveSlot =
  | {
      readonly kind: "admitting";
      readonly requestKey: string;
      readonly identity: ReplayIdentity;
      readonly released: Deferred.Deferred<void>;
    }
  | {
      readonly kind: "owner";
      readonly requestKey: string;
      readonly identity: ReplayIdentity;
      readonly owner: ActiveOperationOwner;
    };

const PRE_DISPATCH_WORKER_REASONS = new Set([
  "message-too-large",
  "invalid-job",
  "unsupported",
  "conflict",
]);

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
): SkillOperationExecutorError {
  if (cause === undefined) {
    return new SkillOperationExecutorError({ reason });
  }
  return new SkillOperationExecutorError({ reason, cause });
}

function toJournalRefusal(
  error: SkillOperationJournalFailure,
  liveGuardFailure?: SkillOperationExecutorError | null,
): SkillOperationExecutorError {
  if (isSqlError(error)) {
    return executorError("storage-error", error);
  }
  if (error.reason === "invalid-transition" && liveGuardFailure) {
    return liveGuardFailure;
  }
  return executorError(error.reason, error);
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
  let activeSlot: ActiveSlot | null = null;

  const ensureOpen = Effect.fnUntraced(function* () {
    if (stopping) {
      return yield* executorError("placement-unavailable");
    }
    const readiness = yield* startup.current;
    if (readiness !== "ready") {
      return yield* executorError("placement-unavailable");
    }
  });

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
    const isSafePartialPrefix = observer?.isSafePartialPrefix;
    const buildFinishDetails = observer?.buildFinishDetails;
    let completedSteps = 0;

    const prefixFailureStatus = (completedCount: number): SkillOps.SkillOperationFinishedStatus => {
      if (completedCount === 0) {
        return "conflict";
      }
      if (isSafePartialPrefix?.(reservedOperation, completedCount, sealedPlan.plan)) {
        return "partial";
      }
      return "repair-required";
    };

    const handleTransactionFailure = (error: SkillOperationJournalFailure) =>
      Effect.andThen(
        isSqlError(error)
          ? logSettlementWarning("Settlement SQL failed", error, opId)
          : Effect.void,
        Effect.fail(toJournalRefusal(error)),
      );

    const asReservedResult = (persisted?: SkillJournalOperation): SkillOperationExecuteResult => ({
      receipt: "reserved",
      operation: persisted ?? reservedOperation,
    });

    const finishOperation = (
      status: SkillOps.SkillOperationFinishedStatus,
      reason?: string,
    ): Effect.Effect<SkillOperationExecuteResult, SkillOperationExecutorError> =>
      prepareFinishDetails(
        journal,
        buildFinishDetails?.(reservedOperation, status, completedSteps, reason),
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
        return yield* finishOperation(prefixFailureStatus(completedSteps), "stopped");
      }

      const stepResult = yield* Effect.result(sealedPlan.steps[ordinal]!.run(opId, ordinal));
      if (Result.isFailure(stepResult)) {
        const error = stepResult.failure;
        let failureStatus: SkillOps.SkillOperationFinishedStatus = "repair-required";
        if (error._tag === "SkillMutationWorkerError") {
          const isDeliveryLost =
            error.reason === "worker-lost" || error.reason === "result-undeliverable";
          if (PRE_DISPATCH_WORKER_REASONS.has(error.reason)) {
            failureStatus = prefixFailureStatus(completedSteps);
          } else if (
            isDeliveryLost &&
            (yield* proveOperationUnchanged(worker, reservedOperation, observer)) &&
            completedSteps === 0
          ) {
            failureStatus = "conflict";
          }
        }
        return yield* finishOperation(failureStatus, error.reason);
      }

      const stepOutcome = stepResult.success;
      if (stepOutcome.kind !== "done") {
        const failureStatus: SkillOps.SkillOperationFinishedStatus =
          stepOutcome.kind === "conflict" ? prefixFailureStatus(completedSteps) : "repair-required";
        return yield* finishOperation(failureStatus, stepOutcome.reason);
      }

      const nextCompletedSteps = ordinal + 1;
      const isLastStep = ordinal === sealedPlan.steps.length - 1;
      let terminalStatus: SkillOps.SkillOperationFinishedStatus | null = null;
      if (isLastStep) {
        terminalStatus = "applied";
      } else if (stopping) {
        terminalStatus = prefixFailureStatus(nextCompletedSteps);
      }

      const preparedReceipt = stepOutcome.receipt
        ? yield* Effect.option(journal.prepareStepReceipt(stepOutcome.receipt))
        : null;
      const finishReason = !isLastStep && stopping ? "stopped" : undefined;
      const rawFinishDetails =
        terminalStatus !== null
          ? buildFinishDetails?.(
              reservedOperation,
              terminalStatus,
              nextCompletedSteps,
              finishReason,
            )
          : undefined;
      const preparedDetails = rawFinishDetails
        ? yield* Effect.option(journal.prepareFinishDetails(rawFinishDetails))
        : null;

      if (preparedReceipt !== null && Option.isNone(preparedReceipt)) {
        return yield* finishOperation("repair-required", "invalid-receipt");
      }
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
        yield* journal.finish(
          opId,
          terminalStatus,
          preparedDetails !== null ? preparedDetails.value : undefined,
        );
        if (terminalStatus === "applied" && sealedPlan.related?.purpose === "undo") {
          yield* journal.recordUndo(sealedPlan.related.opId, opId);
        }
      });
      yield* Effect.catch(durable(settlementTransaction), handleTransactionFailure);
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
    while (true) {
      const slot = activeSlot;
      if (slot !== null && slot.requestKey === context.requestKey) {
        if (!isSameReplayIdentity(slot.identity, context.identity)) {
          return yield* executorError("request-conflict");
        }
        if (slot.kind === "owner") {
          return yield* awaitOwner(slot.owner, false);
        }
        yield* Deferred.await(slot.released);
        continue;
      }
      const existing = yield* findOperationByRequest(context.request);
      if (existing === undefined) {
        return null;
      }
      return yield* replayExistingOperation(existing, context.identity);
    }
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

  // Before the hand-over, permit acquisition and receipt lookup run in the caller's own
  // interruptible fiber. The hand-over itself is one uninterruptible step (R-48): final stop
  // check, owner publication, and server-scoped fork. After it, only stop() or a failure ends
  // the operation early; callers only await settlement.
  const admit = Effect.fnUntraced(function* (context: ExecutionRequestContext) {
    while (true) {
      yield* ensureOpen();
      const existingSlot = activeSlot;
      if (existingSlot !== null) {
        if (existingSlot.requestKey !== context.requestKey) {
          return null;
        }
        if (!isSameReplayIdentity(existingSlot.identity, context.identity)) {
          return yield* executorError("request-conflict");
        }
        if (existingSlot.kind === "owner") {
          return yield* awaitOwner(existingSlot.owner, false);
        }
        yield* Deferred.await(existingSlot.released);
        continue;
      }

      const admittingSlot: ActiveSlot = {
        kind: "admitting",
        requestKey: context.requestKey,
        identity: context.identity,
        released: Deferred.makeUnsafe<void>(),
      };
      activeSlot = admittingSlot;

      const releaseAdmittingSlot = Effect.sync(() => {
        if (activeSlot === admittingSlot) {
          activeSlot = null;
        }
        Deferred.doneUnsafe(admittingSlot.released, Exit.void);
      });

      const handOverOutcome = yield* Effect.ensuring(
        Effect.gen(function* () {
          const persisted = yield* failUnavailableWhenStopping(
            findOperationByRequest(context.request),
          );
          if (persisted !== undefined) {
            const replay = yield* replayExistingOperation(persisted, context.identity);
            return { kind: "replayed", result: replay } as const;
          }

          const owner = yield* Effect.uninterruptible(
            Effect.gen(function* () {
              yield* ensureOpen();
              const nextOwner: ActiveOperationOwner = {
                requestKey: context.requestKey,
                identity: context.identity,
                phase: "preparing",
                forked: false,
                fiber: null,
                fiberReady: Deferred.makeUnsafe<void>(),
                settled: Deferred.makeUnsafe(),
                publishedSettlement: null,
              };

              let ownerSettled = false;
              let ownerRegistered = false;
              const onOwnerExit = (
                exit: Exit.Exit<OwnerSettlement, SkillOperationExecutorError>,
              ) => {
                if (ownerSettled) {
                  return;
                }
                ownerSettled = true;
                nextOwner.phase = "done";
                nextOwner.fiber = null;
                Deferred.doneUnsafe(nextOwner.fiberReady, Exit.void);
                if (activeSlot?.kind === "owner" && activeSlot.owner === nextOwner) {
                  activeSlot = null;
                }
                Deferred.doneUnsafe(nextOwner.settled, nextOwner.publishedSettlement ?? exit);
              };
              const registerOwnerFiber = (
                fiber: Fiber.Fiber<OwnerSettlement, SkillOperationExecutorError>,
              ) => {
                if (ownerRegistered || ownerSettled) {
                  return;
                }
                ownerRegistered = true;
                nextOwner.fiber = fiber;
                Deferred.doneUnsafe(nextOwner.fiberReady, Exit.void);
                fiber.addObserver(onOwnerExit);
              };

              const runForkedOwner = Effect.withFiber((self) => {
                registerOwnerFiber(
                  self as Fiber.Fiber<OwnerSettlement, SkillOperationExecutorError>,
                );
                if (stopping) {
                  return Effect.fail(executorError("placement-unavailable"));
                }
                return runOwner(context, nextOwner);
              });

              activeSlot = {
                kind: "owner",
                requestKey: nextOwner.requestKey,
                identity: nextOwner.identity,
                owner: nextOwner,
              };
              Deferred.doneUnsafe(admittingSlot.released, Exit.void);
              const fiber = yield* Effect.suspend(() => {
                if (stopping || nextOwner.phase === "done") {
                  return Effect.succeed(null);
                }
                nextOwner.forked = true;
                return Effect.forkIn(runForkedOwner, drainScope);
              });
              if (fiber !== null) {
                registerOwnerFiber(fiber);
              }
              return nextOwner;
            }),
          );

          return { kind: "handed-over", owner } as const;
        }),
        releaseAdmittingSlot,
      );

      if (handOverOutcome.kind === "replayed") {
        return handOverOutcome.result;
      }
      return yield* awaitOwner(handOverOutcome.owner, true);
    }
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

    if (activeSlot !== null) {
      const recovered = yield* resolveExisting(context);
      if (recovered !== null) {
        return recovered;
      }
      if (activeSlot !== null) {
        return yield* executorError("busy");
      }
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
    const recovered = yield* resolveExisting(context);
    if (recovered !== null) {
      return recovered;
    }
    return yield* executorError("busy");
  });

  const stop = Effect.fn("SkillOperationExecutor.stop")(function* () {
    // Close both admission gates in one synchronous transition before either service waits (R-50).
    stopping = true;
    startup.beginStop();
    const slot = activeSlot;
    if (slot?.kind === "owner") {
      const owner = slot.owner;
      if (!owner.forked && owner.phase !== "done") {
        owner.phase = "done";
        Deferred.doneUnsafe(owner.fiberReady, Exit.void);
        if (activeSlot === slot) {
          activeSlot = null;
        }
        Deferred.doneUnsafe(owner.settled, Exit.fail(executorError("placement-unavailable")));
      } else {
        if (owner.fiber === null && owner.phase !== "done") {
          yield* Deferred.await(owner.fiberReady);
        }
        if (owner.fiber !== null) {
          if (canInterruptOnStop(owner)) {
            yield* Fiber.interrupt(owner.fiber);
          } else {
            yield* Fiber.await(owner.fiber);
          }
        }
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
