import type { EnvironmentId } from "@t3tools/contracts";
import type * as SkillOps from "@t3tools/contracts/skillOperations";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import * as Target from "./SkillMutationTarget.ts";
import * as Worker from "./SkillMutationWorker.ts";
import * as WorkerMain from "./skillMutationWorkerMain.ts";
import * as Executor from "./SkillOperationExecutor.ts";
import * as Journal from "./SkillOperationJournal.ts";
import * as Reviews from "./SkillOperationReviews.ts";
import { setupPreview } from "./skillPlacementPreview.ts";
import {
  buildForwardReviewMetadata,
  evaluateForwardTarget,
  sealForwardSetupPlan,
  validateForwardAgainstReview,
  type SkillSetupPreviewInput,
  type SkillSetupPreviewResult,
} from "./skillSetupForward.ts";
import { createSetupObserver } from "./skillSetupRecovery.ts";
import {
  buildUndoReviewMetadata,
  evaluateUndoForOperation,
  sealUndoSetupPlan,
  validateUndoAgainstReview,
  type SkillSetupUndoPreviewInput,
  type SkillSetupUndoPreviewResult,
} from "./skillSetupUndo.ts";

export type SkillSetupApplyInput = {
  readonly session: Target.SkillMutationSession;
  readonly environmentId: EnvironmentId;
  readonly reviewId: SkillOps.SkillOperationReviewId;
  readonly requestId: SkillOps.SkillOperationRequestId;
  readonly checkLive?: Effect.Effect<boolean, SqlError.SqlError>;
  readonly proveLive?: Executor.SkillOperationExecuteRequest["proveLive"];
};

export type SkillSetupUndoApplyInput = SkillSetupApplyInput;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;
  const target = yield* Target.SkillMutationTarget;
  const reviews = yield* Reviews.SkillOperationReviews;
  const journal = yield* Journal.SkillOperationJournal;
  const worker = yield* Worker.SkillMutationWorker;
  const executor = yield* Executor.SkillOperationExecutor;
  const observer = createSetupObserver(target, worker);

  const forwardDeps = {
    sql,
    target,
    worker,
    observer,
  };

  const undoDeps = {
    sql,
    platform,
    architecture,
    journal,
    target,
    worker,
    observer,
  };

  const previewSetup = Effect.fn("SkillSetup.previewSetup")(function* (
    input: SkillSetupPreviewInput,
  ): Effect.fn.Return<SkillSetupPreviewResult, never> {
    const authResult = yield* Effect.result(Target.requireSkillMutationAuthority(input.session));
    if (Result.isFailure(authResult)) {
      return { status: "refused", reason: authResult.failure.reason };
    }
    if (!WorkerMain.isSupportedWorkerHost(platform, architecture)) {
      return { status: "refused", reason: "unsupported-platform" };
    }

    const provedResult = yield* Effect.result(
      target.proveSetup(input.session, input.destination, {
        includeClaude: input.includeClaudeAlias && input.destination.kind === "registered",
      }),
    );
    if (Result.isFailure(provedResult)) {
      return { status: "refused", reason: provedResult.failure.reason };
    }

    const evaluated = evaluateForwardTarget(
      input.destination,
      input.includeClaudeAlias,
      provedResult.success,
    );
    if (evaluated.status === "refused") {
      return evaluated;
    }
    if (evaluated.status === "already-satisfied") {
      return {
        status: "already-satisfied",
        targetIdentity: evaluated.proved.targetIdentity,
        projectId: evaluated.proved.projectId,
        includeClaudeAlias: input.includeClaudeAlias,
        claudeAliasSatisfiedByTracked: evaluated.claudeAliasSatisfiedByTracked,
      };
    }

    const reviewMetadata = buildForwardReviewMetadata(evaluated, input.includeClaudeAlias);
    const preview = setupPreview(evaluated.proved, evaluated.steps, "forward");
    const issuedResult = yield* Effect.result(
      reviews.issue({
        canIssue: input.canIssue,
        preview,
        environmentId: input.environmentId,
        sessionId: input.session.sessionId,
        authority: input.session.authority,
        scopes: input.session.scopes,
        operationClass: "filesystem",
        action: "setup",
        evidence: {
          targetIdentity: evaluated.proved.targetIdentity,
          version: evaluated.preconditionDigest,
          metadata: reviewMetadata,
        },
        sourceGeneration: null,
      }),
    );
    if (Result.isFailure(issuedResult)) {
      return { status: "refused", reason: issuedResult.failure.reason };
    }

    return {
      status: "ready",
      wirePreview: preview(issuedResult.success),
      reviewId: issuedResult.success.reviewId,
      expiresAt: issuedResult.success.expiresAt,
      targetIdentity: evaluated.proved.targetIdentity,
      projectId: evaluated.proved.projectId,
      includeClaudeAlias: input.includeClaudeAlias,
      claudeAliasSatisfiedByTracked: evaluated.claudeAliasSatisfiedByTracked,
      steps: evaluated.steps,
      preconditionDigest: evaluated.preconditionDigest,
    };
  });

  const applySetup = Effect.fn("SkillSetup.applySetup")(function* (input: SkillSetupApplyInput) {
    return yield* executor.execute({
      session: input.session,
      environmentId: input.environmentId,
      reviewId: input.reviewId,
      requestId: input.requestId,
      proveLive: input.proveLive,
      placementReplay: true,
      operationClass: "filesystem",
      direction: "forward",
      prepare: (review) =>
        Effect.asVoid(validateForwardAgainstReview(target, input.session, review)),
      seal: (claimedReview) =>
        sealForwardSetupPlan(forwardDeps, {
          session: input.session,
          claimedReview,
          ...(input.checkLive !== undefined ? { callerCheckLive: input.checkLive } : {}),
        }),
    });
  });

  const previewUndoSetup = Effect.fn("SkillSetup.previewUndoSetup")(function* (
    input: SkillSetupUndoPreviewInput,
  ): Effect.fn.Return<SkillSetupUndoPreviewResult, never> {
    const evaluated = yield* evaluateUndoForOperation(undoDeps, input.session, input.opId);
    if (evaluated.status === "refused") {
      return evaluated;
    }

    const reviewMetadata = buildUndoReviewMetadata(input.opId, evaluated);
    const steps = evaluated.steps.map((step) => step.kind);
    const preview = setupPreview(evaluated.proved, steps, "undo");
    const issuedResult = yield* Effect.result(
      reviews.issue({
        canIssue: input.canIssue,
        preview,
        environmentId: input.environmentId,
        sessionId: input.session.sessionId,
        authority: input.session.authority,
        scopes: input.session.scopes,
        operationClass: "filesystem",
        action: "undo-setup",
        evidence: {
          targetIdentity: evaluated.proved.targetIdentity,
          version: evaluated.preconditionDigest,
          metadata: reviewMetadata,
        },
        sourceGeneration: null,
      }),
    );
    if (Result.isFailure(issuedResult)) {
      return { status: "refused", reason: issuedResult.failure.reason };
    }

    return {
      status: "ready",
      wirePreview: preview(issuedResult.success),
      reviewId: issuedResult.success.reviewId,
      expiresAt: issuedResult.success.expiresAt,
      originalOpId: input.opId,
      targetIdentity: evaluated.proved.targetIdentity,
      projectId: evaluated.proved.projectId,
      steps,
      preconditionDigest: evaluated.preconditionDigest,
    };
  });

  const applyUndoSetup = Effect.fn("SkillSetup.applyUndoSetup")(function* (
    input: SkillSetupUndoApplyInput,
  ) {
    return yield* executor.execute({
      session: input.session,
      environmentId: input.environmentId,
      reviewId: input.reviewId,
      requestId: input.requestId,
      proveLive: input.proveLive,
      placementReplay: true,
      operationClass: "filesystem",
      direction: "undo",
      prepare: (review) =>
        Effect.asVoid(validateUndoAgainstReview(undoDeps, input.session, review)),
      seal: (claimedReview) =>
        sealUndoSetupPlan(undoDeps, {
          session: input.session,
          claimedReview,
          ...(input.checkLive !== undefined ? { callerCheckLive: input.checkLive } : {}),
        }),
    });
  });

  return SkillSetup.of({
    previewSetup,
    applySetup,
    previewUndoSetup,
    applyUndoSetup,
  });
});

/** @public Consumed by S2-C placement facade and lower runtime. */
export class SkillSetup extends Context.Service<
  SkillSetup,
  {
    readonly previewSetup: (
      input: SkillSetupPreviewInput,
    ) => Effect.Effect<SkillSetupPreviewResult, never>;
    readonly applySetup: (
      input: SkillSetupApplyInput,
    ) => Effect.Effect<Executor.SkillOperationExecuteResult, Executor.SkillOperationExecutorError>;
    readonly previewUndoSetup: (
      input: SkillSetupUndoPreviewInput,
    ) => Effect.Effect<SkillSetupUndoPreviewResult, never>;
    readonly applyUndoSetup: (
      input: SkillSetupUndoApplyInput,
    ) => Effect.Effect<Executor.SkillOperationExecuteResult, Executor.SkillOperationExecutorError>;
  }
>()("t3/skills/skillSetup") {}

/** @public Provided in `layerLowerSkills`. */
export const layer = Layer.effect(SkillSetup, make);
