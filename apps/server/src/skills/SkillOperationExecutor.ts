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
  observeOperationOutcome,
  prepareFinishDetails,
  runSelfSettle,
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
import { SkillPlacementChanges, type SkillPlacementChange } from "./SkillPlacementChanges.ts";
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
type LiveGuard = Effect.Effect<boolean, SqlError.SqlError>;

export const layerPlacementChanges = Layer.sync(SkillPlacementChanges, () => {
  const listeners = new Set<(change: SkillPlacementChange) => void>();
  const subscribe = Effect.fn("SkillPlacementChanges.subscribe")(function* (
    listener: (change: SkillPlacementChange) => void,
  ) {
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        listeners.add(listener);
      }),
      () =>
        Effect.sync(() => {
          listeners.delete(listener);
        }),
    );
  });
  const notify = Effect.fn("SkillPlacementChanges.notify")(function* (
    change: SkillPlacementChange,
  ) {
    for (const listener of listeners)
      yield* Effect.sync(() => listener(change)).pipe(Effect.ignoreCause);
  });
  return SkillPlacementChanges.of({ subscribe, notify });
});

export type SkillOperationStepResult =
  | { readonly kind: "done"; readonly receipt?: Journal.SkillStepReceipt }
  | { readonly kind: "conflict" | "repair-required"; readonly reason?: string };

export type SkillOperationStep = {
  readonly preimage: string;
  readonly postimage: string;
  readonly undo: Journal.SkillOperationStepUndo;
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
  readonly repairFinishDisposition?: Journal.SkillRepairFinishDisposition;
  readonly plan: Schema.Json;
  readonly steps: readonly SkillOperationStep[];
  readonly checkLive?: Effect.Effect<boolean | SkillOperationExecutorError, SqlError.SqlError>;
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
  readonly proveLive?: Effect.Effect<LiveGuard, SkillOperationExecutorError> | undefined;
  readonly placementReplay?: true;
  readonly prepare?: (
    review: Reviews.SkillOperationReview,
  ) => Effect.Effect<void, SkillOperationExecutorError>;
  readonly seal: (
    claimedReview: Reviews.ClaimedSkillOperationReview,
  ) => Effect.Effect<SkillOperationSealedPlan, SkillOperationExecutorError, Scope.Scope>;
};

export type SkillOperationExecuteResult = {
  readonly receipt: "reserved" | "existing";
  readonly operation: SkillJournalOperation;
};

export type SkillMaintenancePermitResult<A> =
  | { readonly kind: "acquired"; readonly value: A }
  | { readonly kind: "busy" }
  | { readonly kind: "unavailable" };

type ReplayIdentity = {
  readonly reviewIdDigest: string;
  readonly direction: SkillOperationDirection | "inverse";
  readonly operationClass: SkillOps.SkillOperationClass;
};

type ReplayRequest<Direction extends ReplayIdentity["direction"] = ReplayIdentity["direction"]> =
  Pick<
    SkillOperationExecuteRequest,
    "session" | "environmentId" | "requestId" | "reviewId" | "operationClass" | "placementReplay"
  > & { readonly direction: Direction };
type ReplayContext = ExecutionRequestContext<ReplayRequest>;
type ExecutionRequestContext<Request extends ReplayRequest = SkillOperationExecuteRequest> = {
  readonly request: Request;
  readonly reviewHold?: ReturnType<Reviews.SkillOperationReviews["Service"]["hold"]>;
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
  readonly action: string;
  phase: "preparing" | "reserving" | "executing" | "done";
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

const placementKinds = new Map<string, SkillOps.SkillOperationKind>([
  ["setup", "setup"],
  ["install-copy", "install-copy"],
  ["update-copy", "update"],
  ["remove-copy", "remove-copy"],
  ["undo-setup", "setup"],
  ["undo-install-copy", "remove-copy"],
  ["undo-update-copy", "update"],
  ["undo-remove-copy", "install-copy"],
  ["install-link", "install-link"],
  ["update-link", "update"],
  ["unlink", "unlink"],
  ["relink", "relink"],
  ["forget", "forget"],
  ["undo-install-link", "unlink"],
  ["undo-update-link", "update"],
  ["undo-unlink", "relink"],
  ["undo-relink", "unlink"],
  ["undo-forget", "forget"],
]);
export function matchesPlacement(
  direction: ReplayIdentity["direction"],
  action: string,
  kind?: SkillOps.SkillOperationKind,
) {
  if (action === "repair-copy")
    return (
      (direction === "repair" || direction === "inverse") &&
      (kind === undefined || kind === "install-copy" || kind === "update" || kind === "remove-copy")
    );
  const expected = placementKinds.get(action);
  return (
    expected !== undefined &&
    (action.startsWith("undo-")
      ? direction === "undo" || direction === "inverse"
      : direction === "forward") &&
    (kind === undefined || kind === expected)
  );
}

function isSameReplayIdentity(left: ReplayIdentity, right: ReplayIdentity): boolean {
  return (
    left.reviewIdDigest === right.reviewIdDigest &&
    (right.direction === "inverse"
      ? left.direction !== "forward"
      : left.direction === right.direction) &&
    left.operationClass === right.operationClass
  );
}

function matchesReplayIdentity(
  operation: SkillJournalOperation,
  { identity, request }: ReplayContext,
): boolean {
  const envelope = decodeOperationEnvelope(operation.planJson);
  return (
    Option.isSome(envelope) &&
    isSameReplayIdentity(envelope.value, identity) &&
    SkillOps.skillOperationClass(operation.kind) === identity.operationClass &&
    (!request.placementReplay ||
      (operation.issuerSessionId === request.session.sessionId &&
        operation.requestId === request.requestId &&
        matchesPlacement(envelope.value.direction, envelope.value.action, operation.kind)))
  );
}

function asExistingResult(operation: SkillJournalOperation): SkillOperationExecuteResult {
  return { receipt: "existing", operation };
}

function replayExistingOperation(
  operation: SkillJournalOperation,
  context: ReplayContext,
): Effect.Effect<SkillOperationExecuteResult, SkillOperationExecutorError> {
  if (matchesReplayIdentity(operation, context)) {
    return Effect.succeed(asExistingResult(operation));
  }
  return Effect.fail(executorError("request-conflict"));
}

function createExecutionContext<Request extends ReplayRequest>(
  request: Request,
): ExecutionRequestContext<Request> {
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
  const expectedRepairsOpId =
    sealedPlan.related?.purpose === "repair" ? sealedPlan.related.opId : null;
  return (
    operation.status === "pending" &&
    operation.issuerSessionId === context.request.session.sessionId &&
    operation.requestId === context.request.requestId &&
    operation.kind === sealedPlan.kind &&
    operation.targetIdentity === sealedPlan.targetIdentity &&
    operation.projectId === sealedPlan.projectId &&
    operation.preconditionDigest === sealedPlan.preconditionDigest &&
    operation.undoOfOpId === expectedUndoOfOpId &&
    operation.repairsOpId === expectedRepairsOpId &&
    matchesReplayIdentity(operation, context)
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

type ForwardDiagnosis = { readonly reason?: string | undefined; readonly unsent: boolean };

type ForwardExit = Exit.Exit<
  ForwardDiagnosis,
  | Worker.SkillMutationWorkerError
  | SkillOperationExecutorError
  | SkillOperationJournalFailure
  | SkillOperationSettlementError
>;

function exitFailureCause(cause: Cause.Cause<unknown>): unknown {
  return Option.getOrUndefined(Cause.findErrorOption(cause)) ?? Cause.squash(cause);
}

function diagnoseForwardExit(exit: ForwardExit): ForwardDiagnosis {
  if (Exit.isSuccess(exit)) {
    return exit.value;
  }
  const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
  if (error === undefined) {
    return {
      reason: Cause.hasInterruptsOnly(exit.cause) ? "interrupted" : "defect",
      unsent: false,
    };
  }
  if (error._tag === "SkillMutationWorkerError") {
    return {
      reason: error.reason,
      unsent: REFUSAL_WORKER_REASONS.has(error.reason) && error.unsent === true,
    };
  }
  return { reason: isSqlError(error) ? "settlement-failed" : error.reason, unsent: false };
}

function isPlanValidForReview(
  { direction, placementReplay }: SkillOperationExecuteRequest,
  claimedReview: Reviews.ClaimedSkillOperationReview,
  sealedPlan: SkillOperationSealedPlan,
): boolean {
  const matchesDirection =
    direction === "forward"
      ? sealedPlan.related === undefined
      : sealedPlan.related?.purpose === direction;
  const matchesRepairDisposition =
    direction === "repair"
      ? sealedPlan.repairFinishDisposition !== undefined
      : sealedPlan.repairFinishDisposition === undefined;
  return (
    sealedPlan.operationClasses.includes("filesystem") &&
    SkillOps.skillOperationClass(sealedPlan.kind) === "filesystem" &&
    sealedPlan.targetIdentity === claimedReview.evidence.targetIdentity &&
    sealedPlan.steps.length > 0 &&
    matchesDirection &&
    matchesRepairDisposition &&
    (!placementReplay || matchesPlacement(direction, claimedReview.action, sealedPlan.kind))
  );
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const journal = yield* Journal.SkillOperationJournal;
  const placementChanges = Option.getOrUndefined(
    yield* Effect.serviceOption(SkillPlacementChanges),
  );
  const reviews = yield* Reviews.SkillOperationReviews;
  const worker = yield* Worker.SkillMutationWorker;
  const startup = yield* SkillOperationStartup;
  const config = yield* SkillOperationExecutorConfig;
  const serviceScope = yield* Effect.scope;
  const drainScope = yield* Scope.make();
  const durable = NodeSqlite.withDurableTransaction(sql);

  let stopping = false;
  let activeOwner: ActiveOperationOwner | null = null;
  let activeMaintenance: object | null = null;

  const isOpen = (): boolean => !stopping && startup.currentSync() === "ready";

  const ensureOpen = (): Effect.Effect<void, SkillOperationExecutorError> =>
    Effect.suspend(() =>
      isOpen() ? Effect.void : Effect.fail(executorError("placement-unavailable")),
    );

  const matchActiveOwner = (context: ReplayContext): ActiveOwnerMatch => {
    if (activeMaintenance !== null) {
      return { kind: "occupied" };
    }
    const owner = activeOwner;
    if (owner === null) {
      return { kind: "empty" };
    }
    if (
      owner.requestKey === context.requestKey &&
      isSameReplayIdentity(owner.identity, context.identity) &&
      (!context.request.placementReplay || matchesPlacement(owner.identity.direction, owner.action))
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

  const lookupReceipt = (request: ReplayRequest) =>
    Effect.suspend(() => journal.findByRequest(request.session.sessionId, request.requestId));

  const findOperationByRequest = (
    request: ReplayRequest,
  ): Effect.Effect<SkillJournalOperation | undefined, SkillOperationExecutorError> =>
    Effect.mapError(lookupReceipt(request), (error) => toJournalRefusal(error));

  // One bound, full-exit receipt lookup for post-reserve settlement, reserve COMMIT-cut recovery,
  // and R-59 pending-receipt refresh (R-77 / R-79).
  const readBoundReceipt = Effect.fnUntraced(function* (
    context: ReplayContext,
    opId: SkillOps.SkillOperationId,
  ): Effect.fn.Return<SkillJournalOperation, SkillOperationExecutorError> {
    const exit = yield* Effect.exit(lookupReceipt(context.request));
    if (Exit.isFailure(exit)) {
      return yield* executorError("storage-error", exitFailureCause(exit.cause), opId);
    }
    if (
      exit.value === undefined ||
      exit.value.opId !== opId ||
      (context.request.placementReplay && !matchesReplayIdentity(exit.value, context))
    ) {
      return yield* executorError("storage-error", undefined, opId);
    }
    return exit.value;
  });

  const warnExit = (
    exit: Exit.Exit<unknown, unknown>,
    opId: SkillOps.SkillOperationId,
    warningMessage: string,
    sqlOnlyWarning: boolean,
  ): Effect.Effect<void, never> =>
    Exit.isSuccess(exit)
      ? Effect.void
      : Effect.exit(
          Effect.suspend(() => {
            const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
            return error !== undefined && (!sqlOnlyWarning || isSqlError(error))
              ? logSettlementWarning(
                  warningMessage,
                  error as SkillOperationJournalFailure | SkillOperationExecutorError,
                  opId,
                )
              : Effect.void;
          }),
        ).pipe(Effect.asVoid);

  const attemptFinish = Effect.fnUntraced(function* (
    opId: SkillOps.SkillOperationId,
    status: SkillOps.SkillOperationFinishedStatus,
    preparedDetails: Journal.PreparedFinishDetails | undefined,
    warningMessage: string,
    sqlOnlyWarning: boolean,
    notify?: Effect.Effect<void>,
  ) {
    const finish = Effect.suspend(() => journal.finish(opId, status, preparedDetails));
    const exit = yield* Effect.exit(
      notify === undefined ? finish : durable(finish.pipe(Effect.andThen(sql.afterCommit(notify)))),
    );
    yield* warnExit(exit, opId, warningMessage, sqlOnlyWarning);
    return exit;
  });

  const claimReview = ({ request, reviewContext, reviewHold }: ExecutionRequestContext) =>
    Effect.mapError(
      reviews.claim(request.reviewId, request.requestId, reviewContext, reviewHold),
      toReviewRefusal,
    );

  const safeObserverForPlan = (
    sealedPlan: SkillOperationSealedPlan,
  ): SkillOperationObserver | undefined => {
    try {
      return sealedPlan.observer ?? config.startupInspectors?.[sealedPlan.kind];
    } catch {
      return undefined;
    }
  };

  // SkillOperationJournal.SkillOperationAdmission.checkLive returns boolean and maps false to
  // invalid-transition; capture the specific executor refusal here so toJournalRefusal restores it.
  const createLiveAdmissionGuard = (
    context: ExecutionRequestContext,
    sealedPlan: SkillOperationSealedPlan,
    checkGrant: LiveGuard | undefined,
  ) => {
    let refusal: SkillOperationExecutorError | null = null;
    const checkLive: Effect.Effect<boolean, SqlError.SqlError> = Effect.gen(function* () {
      refusal = null;
      for (const check of [checkGrant, sealedPlan.checkLive]) {
        if (check === undefined) continue;
        const live = yield* check;
        if (live !== true) {
          refusal = live === false ? executorError("stale-grant") : live;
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
    return { checkLive, refusal: () => refusal };
  };

  // After the reservation, execution is strictly two phases: forward (run, prove, mark/apply)
  // followed by one unconditional settle pass that owns every non-applied finish and every answer (R-79).
  const executeSteps = Effect.fnUntraced(function* (
    reservedOperation: SkillJournalOperation,
    sealedPlan: SkillOperationSealedPlan,
    context: ExecutionRequestContext,
  ) {
    const { opId } = reservedOperation;
    const notify =
      placementChanges === undefined || sealedPlan.claims.length === 0
        ? undefined
        : placementChanges.notify({
            kind: "operation",
            environmentId: context.request.environmentId,
            projectId: sealedPlan.projectId,
            logicalRootKeys: [...new Set(sealedPlan.claims.map((claim) => claim.logicalRootKey))],
          });

    const runForward = Effect.fnUntraced(function* () {
      const observer = sealedPlan.observer ?? config.startupInspectors?.[sealedPlan.kind];
      let currentOperation = reservedOperation;
      for (let ordinal = 0; ordinal < sealedPlan.steps.length; ordinal += 1) {
        if (stopping) {
          return { reason: "stopped", unsent: false } satisfies ForwardDiagnosis;
        }
        const stepOutcome = yield* Effect.suspend(() =>
          sealedPlan.steps[ordinal]!.run(opId, ordinal),
        );
        if (stepOutcome.kind !== "done") {
          return { reason: stepOutcome.reason, unsent: false } satisfies ForwardDiagnosis;
        }
        const preparedReceipt = stepOutcome.receipt
          ? yield* Effect.option(journal.prepareStepReceipt(stepOutcome.receipt))
          : null;
        if (preparedReceipt !== null && Option.isNone(preparedReceipt)) {
          return { reason: "invalid-receipt", unsent: false } satisfies ForwardDiagnosis;
        }
        const isLastStep = ordinal === sealedPlan.steps.length - 1;
        const candidateOperation = withStepDone(
          currentOperation,
          ordinal,
          stepOutcome.receipt ?? null,
        );
        if (
          observer !== undefined &&
          (yield* observeOperationOutcome(worker, candidateOperation, observer, undefined, {
            allowExpectedLiveSlots: !isLastStep,
          })).kind === "inconclusive"
        ) {
          return { reason: "postimage-mismatch", unsent: false } satisfies ForwardDiagnosis;
        }
        const preparedDetails = isLastStep
          ? yield* prepareFinishDetails(
              journal,
              observer,
              candidateOperation,
              "applied",
              ordinal + 1,
            )
          : undefined;
        yield* durable(
          Effect.gen(function* () {
            yield* journal.markStepDone(
              opId,
              ordinal,
              preparedReceipt !== null ? preparedReceipt.value : undefined,
            );
            if (!isLastStep) {
              return;
            }
            if (sealedPlan.commitApplied !== undefined) {
              yield* sealedPlan.commitApplied(opId, candidateOperation);
            }
            if (sealedPlan.related?.purpose === "repair") {
              yield* journal.finishRepair(
                opId,
                sealedPlan.related.opId,
                sealedPlan.repairFinishDisposition!,
                sealedPlan.related.priorRepairId,
                preparedDetails,
              );
            } else {
              yield* journal.finish(opId, "applied", preparedDetails);
              if (sealedPlan.related?.purpose === "undo") {
                yield* journal.recordUndo(sealedPlan.related.opId, opId);
              }
            }
            if (notify !== undefined) yield* sql.afterCommit(notify);
          }),
        );
        currentOperation = candidateOperation;
      }
      return { unsent: false } satisfies ForwardDiagnosis;
    });

    const settleAfterForward = Effect.fnUntraced(function* (
      forwardExit: ForwardExit,
    ): Effect.fn.Return<SkillOperationExecuteResult, SkillOperationExecutorError> {
      yield* warnExit(forwardExit, opId, "Settlement SQL failed", true);
      const diagnosis = diagnoseForwardExit(forwardExit);
      // 1. Read the receipt by request key, bound to the reserved opId.
      const persisted = yield* readBoundReceipt(context, opId);
      // 2. A terminal row is the answer.
      if (persisted.status !== "pending") {
        return { receipt: "reserved", operation: persisted };
      }
      // 3. Classify the persisted pending row (with R-63's zero-marker unsent shortcut) and try one finish.
      const observer = safeObserverForPlan(sealedPlan);
      const doneSteps = persisted.steps.filter((step) => step.state === "done").length;
      if (doneSteps === 0 && !diagnosis.unsent && observer?.selfSettle !== undefined) {
        const observed = yield* observeOperationOutcome(worker, persisted, observer);
        if (observed.kind === "proved" && observed.images[0] === persisted.steps[0]?.postimage) {
          const selfSettle = observer.selfSettle(persisted, observed.innerPlan);
          if (selfSettle) {
            const args = { sql, journal, operation: persisted, selfSettle, notify };
            yield* Effect.mapError(runSelfSettle(args), toJournalRefusal);
            return { receipt: "reserved", operation: yield* readBoundReceipt(context, opId) };
          }
        }
      }
      const observedStatus: SkillOps.SkillOperationFinishedStatus =
        doneSteps === 0 && diagnosis.unsent
          ? "conflict"
          : yield* classifyObservedLivePrefix(worker, journal, persisted, observer);
      const preparedDetails = yield* prepareFinishDetails(
        journal,
        observer,
        persisted,
        observedStatus,
        doneSteps,
        diagnosis.reason,
      );
      const finishExit = yield* attemptFinish(
        opId,
        observedStatus,
        preparedDetails,
        "Settlement SQL failed",
        true,
        observedStatus === "conflict" ? undefined : notify,
      );
      // 4. Read the receipt again, bound, whether or not the finish reported success.
      const settled = yield* readBoundReceipt(context, opId);
      if (settled.status !== "pending") {
        return { receipt: "reserved", operation: settled };
      }
      return yield* executorError(
        "storage-error",
        Exit.isFailure(finishExit) ? exitFailureCause(finishExit.cause) : undefined,
        opId,
      );
    });

    const forwardExit = yield* Effect.exit(runForward());
    return yield* settleAfterForward(forwardExit);
  });

  const settleCommitCut = Effect.fnUntraced(function* (
    context: ExecutionRequestContext,
    sealedPlan: SkillOperationSealedPlan,
  ) {
    const foundExit = yield* Effect.exit(lookupReceipt(context.request));
    const found = Exit.isSuccess(foundExit) ? foundExit.value : undefined;
    if (!found || !matchesReservedOperation(found, context, sealedPlan)) {
      return undefined;
    }
    const observer = safeObserverForPlan(sealedPlan);
    const unchanged = yield* proveOperationUnchanged(worker, found, observer);
    const status: SkillOps.SkillOperationFinishedStatus = unchanged
      ? "conflict"
      : "repair-required";
    const preparedDetails = yield* prepareFinishDetails(
      journal,
      observer,
      found,
      status,
      0,
      unchanged ? "reserve-cut-unchanged" : "reserve-cut-ambiguous",
    );
    yield* attemptFinish(
      found.opId,
      status,
      preparedDetails,
      "COMMIT-cut settlement failed",
      false,
    );
    const rereadExit = yield* Effect.exit(readBoundReceipt(context, found.opId));
    return Exit.isSuccess(rereadExit) ? rereadExit.value : found;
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

  const resolveExisting = Effect.fnUntraced(function* (context: ReplayContext) {
    const activeMatch = matchActiveOwner(context);
    if (activeMatch.kind === "exact") {
      return yield* awaitOwner(activeMatch.owner, false);
    }

    const existing = yield* findOperationByRequest(context.request);
    if (existing === undefined) {
      if (context.request.placementReplay && context.identity.operationClass === "filesystem") {
        if (activeMatch.kind === "occupied") return yield* executorError("busy");
        const now = matchActiveOwner(context);
        if (now.kind === "exact") return yield* awaitOwner(now.owner, false);
        if (now.kind === "occupied") return yield* executorError("busy");
      }
      return null;
    }
    if (!matchesReplayIdentity(existing, context)) {
      return yield* executorError("request-conflict");
    }
    if (existing.status === "pending") {
      const liveMatch = matchActiveOwner(context);
      if (liveMatch.kind === "exact") {
        return yield* awaitOwner(liveMatch.owner, false);
      }
      // A receipt this call has read is its answer; only a fresher row of the same operation replaces it (R-59).
      const refreshedExit = yield* Effect.exit(readBoundReceipt(context, existing.opId));
      if (Exit.isSuccess(refreshedExit)) {
        return asExistingResult(refreshedExit.value);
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
          const replay = yield* replayExistingOperation(persisted, context);
          return { kind: "result", value: replay } satisfies OwnerSettlement;
        }
        if (stopping) {
          return yield* executorError("placement-unavailable");
        }
        yield* Effect.mapError(
          context.reviewHold
            ? Effect.void
            : reviews.peek(context.request.reviewId, context.reviewContext),
          toReviewRefusal,
        );
        const claimedReview = yield* claimReview(context);

        const reserveScope = yield* Scope.make();
        const reservedPhase = yield* Effect.gen(function* () {
          const proveLive = context.request.proveLive;
          const checkGrant = proveLive && (yield* failUnavailableWhenStopping(restore(proveLive)));
          if (stopping) return yield* executorError("placement-unavailable");
          const sealedPlan = yield* failUnavailableWhenStopping(
            restore(Scope.provide(context.request.seal(claimedReview), reserveScope)),
          );
          if (!isPlanValidForReview(context.request, claimedReview, sealedPlan)) {
            return yield* executorError("invalid-plan");
          }
          if (stopping) {
            return yield* executorError("placement-unavailable");
          }
          yield* claimReview(context);

          const liveAdmissionGuard = createLiveAdmissionGuard(context, sealedPlan, checkGrant);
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
          context.reviewHold?.();
          if (Exit.isFailure(reserveExit)) {
            const recoveredOperation = yield* settleCommitCut(context, sealedPlan);
            const { cause } = reserveExit;
            const [reason] = cause.reasons;
            let initiatorCause: Cause.Cause<SkillOperationExecutorError>;
            if (cause.reasons.length === 1 && reason && Cause.isFailReason(reason)) {
              initiatorCause = Cause.fail(
                toJournalRefusal(reason.error, liveAdmissionGuard.refusal()),
              );
            } else if (stopping && Cause.hasInterruptsOnly(cause)) {
              initiatorCause = Cause.fail(executorError("placement-unavailable"));
            } else {
              initiatorCause = Cause.hasFails(cause)
                ? Cause.die(cause)
                : (cause as Cause.Cause<never>);
            }

            if (recoveredOperation !== undefined) {
              return {
                kind: "settled" as const,
                settlement: {
                  kind: "commit-cut-recovered",
                  recoveredOperation,
                  initiatorCause,
                } satisfies OwnerSettlement,
              };
            }
            return yield* Effect.failCause(initiatorCause);
          }

          const reserveResult = reserveExit.value;
          if (reserveResult.kind === "existing") {
            const replay = yield* replayExistingOperation(reserveResult.operation, context);
            return {
              kind: "settled" as const,
              settlement: { kind: "result", value: replay } satisfies OwnerSettlement,
            };
          }
          return {
            kind: "execute" as const,
            operation: reserveResult.operation,
            sealedPlan,
          };
        }).pipe(Effect.ensuring(Scope.close(reserveScope, Exit.void)));

        if (reservedPhase.kind === "settled") {
          return reservedPhase.settlement;
        }
        owner.phase = "executing";
        const executed = yield* executeSteps(
          reservedPhase.operation,
          reservedPhase.sealedPlan,
          context,
        );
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
    review: Reviews.SkillOperationReview,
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
        action: review.action,
        phase: "preparing",
        fiber: null,
        settled: Deferred.makeUnsafe(),
        publishedSettlement: null,
      };

      let ownerSettled = false;
      let ownerRegistered = false;
      const reviewHold = reviews.hold(review);
      const onOwnerExit = (exit: Exit.Exit<OwnerSettlement, SkillOperationExecutorError>) => {
        if (ownerSettled) {
          return;
        }
        ownerSettled = true;
        reviewHold?.();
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
        return runOwner({ ...context, reviewHold }, nextOwner);
      });

      activeOwner = nextOwner;
      const fiber = Effect.runForkWith(parent.context)(runForkedOwner);
      registerOwnerFiber(fiber);
      return Effect.succeed({ kind: "started", owner: nextOwner } as const);
    });

  const admit = Effect.fnUntraced(function* (
    context: ExecutionRequestContext,
    review: Reviews.SkillOperationReview,
  ) {
    const decision = yield* admitSynchronously(context, review);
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

  const probeApply = Effect.fn("SkillOperationExecutor.probeApply")(function* (
    request: ReplayRequest<"forward" | "inverse">,
  ) {
    yield* requireMutationAuthority(request.session);
    yield* ensureOpen();
    const context = createExecutionContext({ ...request, placementReplay: true });
    const existing = yield* resolveExisting(context);
    if (existing !== null) return existing;
    if (request.operationClass !== "filesystem") return yield* executorError("review-invalid");
    const peekResult = yield* Effect.result(
      Effect.mapError(reviews.peek(request.reviewId, context.reviewContext), toReviewRefusal),
    );
    if (
      Result.isSuccess(peekResult) &&
      matchesPlacement(request.direction, peekResult.success.action)
    )
      return peekResult.success;
    const recovered = yield* resolveExisting(context);
    if (recovered !== null) return recovered;
    return yield* Result.isFailure(peekResult)
      ? peekResult.failure
      : executorError("review-invalid");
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
    if (request.placementReplay && !matchesPlacement(request.direction, peekResult.success.action))
      return yield* executorError("review-invalid");

    if (request.prepare) {
      const prepared = yield* Effect.result(request.prepare(peekResult.success));
      const afterPrepare = yield* resolveExisting(context).pipe(
        Effect.catchIf(
          (error) => Result.isFailure(prepared) && error.reason === "busy",
          () => Effect.succeed(null),
        ),
      );
      if (afterPrepare !== null) {
        return afterPrepare;
      }
      if (Result.isFailure(prepared)) return yield* prepared.failure;
    }

    const admitted = yield* admit(context, peekResult.success);
    if (admitted !== null) {
      return admitted;
    }
    return yield* resolveOccupiedSlot(context);
  });

  // Nonwaiting maintenance permit sharing the executor's single mutation slot without consuming a
  // review or waiting behind live operations; released unconditionally when the callback returns.
  const withMaintenancePermit = <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<SkillMaintenancePermitResult<A>, E, R> =>
    Effect.uninterruptibleMask((restore) =>
      Effect.suspend((): Effect.Effect<SkillMaintenancePermitResult<A>, E, R> => {
        if (stopping) {
          return Effect.succeed({ kind: "unavailable" } as const);
        }
        if (activeOwner !== null || activeMaintenance !== null) {
          return Effect.succeed({ kind: "busy" } as const);
        }
        if (startup.currentSync() !== "ready") {
          return Effect.succeed({ kind: "unavailable" } as const);
        }
        const token = {};
        activeMaintenance = token;
        return restore(effect).pipe(
          Effect.map((value) => ({ kind: "acquired", value }) as const),
          Effect.ensuring(
            Effect.sync(() => {
              if (activeMaintenance === token) {
                activeMaintenance = null;
              }
            }),
          ),
        );
      }),
    );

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
    probeApply,
    isAdmissionOpen: isOpen,
    withMaintenancePermit,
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
