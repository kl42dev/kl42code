import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import * as SkillOps from "@t3tools/contracts/skillOperations";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import * as Target from "./SkillMutationTarget.ts";
import type * as Worker from "./SkillMutationWorker.ts";
import * as WorkerMain from "./skillMutationWorkerMain.ts";
import type * as Executor from "./SkillOperationExecutor.ts";
import type * as Journal from "./SkillOperationJournal.ts";
import {
  decodeOperationEnvelope,
  isSqlError,
  SkillOperationExecutorError,
  type SkillJournalOperation,
  type SkillOperationObserver,
} from "./SkillOperationObservation.ts";
import type * as Reviews from "./SkillOperationReviews.ts";
import { buildSetupClaims, composeProjectLiveCheck } from "./skillOperationClaims.ts";
import {
  CLAUDE_TARGET_DIGEST,
  decodeSetupForwardPlan,
  interpretForwardReceiptPrefix,
  matchesSerializedIdentity,
  parseIdentity,
  PreconditionDigestSchema,
  SerializedIdentitySchema,
  SetupDestinationSchema,
  SetupUndoExpectedParentsSchema,
  SetupUndoStepSpecSchema,
  sha256Hex,
  SKILL_SETUP_CLAUDE_ALIAS_TARGET,
  STRICT_SCHEMA,
  touchesClaudeSetupSteps,
  toWorkerSetupProof,
  undoStepImages,
  type SerializedIdentity,
  type SetupAliasReceiptRef,
  type SetupDestination,
  type SetupUndoExpectedParents,
  type SetupUndoPlan,
  type SetupUndoStepKind,
  type SetupUndoStepSpec,
} from "./skillSetupRecovery.ts";

const SetupUndoReviewMetadataSchema = Schema.Struct({
  setupReviewVersion: Schema.Literal(1),
  mode: Schema.Literal("undo"),
  originalOpId: SkillOps.SkillOperationId,
  destination: SetupDestinationSchema,
  boundaryIdentity: SerializedIdentitySchema,
  workspaceRoot: Schema.NullOr(Schema.String),
  includeClaude: Schema.Boolean,
  expectedParents: SetupUndoExpectedParentsSchema,
  steps: Schema.Array(SetupUndoStepSpecSchema).check(Schema.isMinLength(1), Schema.isMaxLength(4)),
  preconditionDigest: PreconditionDigestSchema,
});
export type SetupUndoReviewMetadata = typeof SetupUndoReviewMetadataSchema.Type;

const decodeUndoReviewMetadataUnknown = Schema.decodeUnknownOption(SetupUndoReviewMetadataSchema);

function decodeUndoReviewMetadata(value: unknown) {
  return decodeUndoReviewMetadataUnknown(value, STRICT_SCHEMA);
}

export type SkillSetupUndoRefusalReason =
  | Target.SkillMutationTargetError["reason"]
  | "undo-unavailable"
  | "already-undone"
  | "ownership-removed"
  | "parent-changed"
  | "alias-tracked-in-git"
  | "directory-not-empty"
  | "unsupported-platform"
  | "session-capacity"
  | "total-capacity"
  | "invalid-evidence"
  | "expired"
  | "generation-ended"
  | "worker-lost"
  | "result-undeliverable"
  | "io"
  | "storage-error";

export type SkillSetupUndoPreviewInput = {
  readonly session: Target.SkillMutationSession;
  readonly environmentId: EnvironmentId;
  readonly opId: SkillOps.SkillOperationId;
};

export type SkillSetupUndoPreviewResult =
  | {
      readonly status: "ready";
      readonly reviewId: SkillOps.SkillOperationReviewId;
      readonly expiresAt: number;
      readonly originalOpId: SkillOps.SkillOperationId;
      readonly targetIdentity: SkillOps.SkillOperationTargetIdentity;
      readonly projectId: ProjectId | null;
      readonly steps: ReadonlyArray<SetupUndoStepKind>;
      readonly preconditionDigest: string;
    }
  | {
      readonly status: "refused";
      readonly reason: SkillSetupUndoRefusalReason;
    };

export type OwnedSetupComponents = {
  readonly destination: SetupDestination;
  readonly boundaryIdentity: SerializedIdentity;
  readonly includeClaude: boolean;
  readonly ownedAgents: SerializedIdentity | null;
  readonly ownedAgentsSkills: SerializedIdentity | null;
  readonly ownedClaude: SerializedIdentity | null;
  readonly ownedClaudeAlias: SetupAliasReceiptRef | null;
  readonly expectedParents: SetupUndoExpectedParents;
};

export type UndoEvaluation =
  | { readonly status: "refused"; readonly reason: SkillSetupUndoRefusalReason }
  | {
      readonly status: "ready";
      readonly original: SkillJournalOperation;
      readonly proved: Target.ProvedSetupTarget;
      readonly destination: SetupDestination;
      readonly boundaryIdentity: SerializedIdentity;
      readonly includeClaude: boolean;
      readonly expectedParents: SetupUndoExpectedParents;
      readonly steps: ReadonlyArray<SetupUndoStepSpec>;
      readonly preconditionDigest: string;
    };

export type UndoReadyEvaluation = Extract<UndoEvaluation, { readonly status: "ready" }>;

export type UndoSetupDependencies = {
  readonly sql: SqlClient.SqlClient;
  readonly platform: NodeJS.Platform;
  readonly architecture: NodeJS.Architecture;
  readonly journal: Journal.SkillOperationJournal["Service"];
  readonly target: Target.SkillMutationTarget["Service"];
  readonly worker: Worker.SkillMutationWorker["Service"];
  readonly observer: SkillOperationObserver;
};

function undoPreconditionDigest(input: {
  readonly originalOpId: SkillOps.SkillOperationId;
  readonly destination: SetupDestination;
  readonly targetIdentity: SkillOps.SkillOperationTargetIdentity;
  readonly boundaryIdentity: SerializedIdentity;
  readonly includeClaude: boolean;
  readonly expectedParents: SetupUndoExpectedParents;
  readonly steps: ReadonlyArray<SetupUndoStepSpec>;
}): string {
  return sha256Hex(JSON.stringify(["t3-skill-setup-undo-precondition:v1", input]));
}

export function extractOwnedComponents(
  operation: SkillJournalOperation,
): OwnedSetupComponents | null {
  if (operation.kind !== "setup" || operation.undoOfOpId !== null) {
    return null;
  }
  const envelopeOption = decodeOperationEnvelope(operation.planJson);
  if (Option.isNone(envelopeOption) || envelopeOption.value.direction !== "forward") {
    return null;
  }
  const planOption = decodeSetupForwardPlan(envelopeOption.value.plan);
  if (Option.isNone(planOption)) {
    return null;
  }
  const plan = planOption.value;
  const interpreted = interpretForwardReceiptPrefix(operation, plan);
  if (interpreted === null) {
    return null;
  }

  const { ownedAgents, ownedAgentsSkills, ownedClaude, ownedClaudeAlias } = interpreted;
  if (
    ownedAgents === null &&
    ownedAgentsSkills === null &&
    ownedClaude === null &&
    ownedClaudeAlias === null
  ) {
    return null;
  }

  const touchesNeutral = ownedAgents !== null || ownedAgentsSkills !== null;
  const touchesClaude = ownedClaude !== null || ownedClaudeAlias !== null;

  return {
    destination: plan.destination,
    boundaryIdentity: plan.boundaryIdentity,
    includeClaude: touchesClaude,
    ownedAgents,
    ownedAgentsSkills,
    ownedClaude,
    ownedClaudeAlias,
    expectedParents: {
      agents: touchesNeutral ? (ownedAgents ?? plan.initial.agents) : null,
      claude: touchesClaude ? (ownedClaude ?? plan.initial.claude) : null,
    },
  };
}

export function buildUndoReviewMetadata(
  originalOpId: SkillOps.SkillOperationId,
  evaluated: UndoReadyEvaluation,
): SetupUndoReviewMetadata {
  return {
    setupReviewVersion: 1,
    mode: "undo",
    originalOpId,
    destination: evaluated.destination,
    boundaryIdentity: evaluated.boundaryIdentity,
    workspaceRoot: evaluated.proved.workspaceRoot,
    includeClaude: evaluated.includeClaude,
    expectedParents: evaluated.expectedParents,
    steps: evaluated.steps,
    preconditionDigest: evaluated.preconditionDigest,
  };
}

export const evaluateUndoForOperation = Effect.fn("SkillSetup.evaluateUndo")(function* (
  deps: UndoSetupDependencies,
  session: Target.SkillMutationSession,
  originalOpId: SkillOps.SkillOperationId,
): Effect.fn.Return<UndoEvaluation, never> {
  const authResult = yield* Effect.result(Target.requireSkillMutationAuthority(session));
  if (Result.isFailure(authResult)) {
    return { status: "refused", reason: authResult.failure.reason };
  }
  if (!WorkerMain.isSupportedWorkerHost(deps.platform, deps.architecture)) {
    return { status: "refused", reason: "unsupported-platform" };
  }

  const undoRead = yield* Effect.result(deps.journal.readUndo(originalOpId, "filesystem"));
  if (Result.isFailure(undoRead)) {
    const error = undoRead.failure;
    return {
      status: "refused",
      reason: isSqlError(error) ? "storage-error" : "undo-unavailable",
    };
  }

  const original = undoRead.success.operation;
  if (original.kind !== "setup" || original.undoOfOpId !== null) {
    return { status: "refused", reason: "undo-unavailable" };
  }
  if (original.undoneByOpId !== null) {
    return { status: "refused", reason: "already-undone" };
  }

  const owned = extractOwnedComponents(original);
  if (owned === null) {
    return { status: "refused", reason: "undo-unavailable" };
  }

  const provedResult = yield* Effect.result(
    deps.target.proveSetup(session, owned.destination, { includeClaude: owned.includeClaude }),
  );
  if (Result.isFailure(provedResult)) {
    return { status: "refused", reason: provedResult.failure.reason };
  }
  const proved = provedResult.success;
  if (
    proved.targetIdentity !== original.targetIdentity ||
    proved.projectId !== original.projectId ||
    !matchesSerializedIdentity(proved.boundary.identity, owned.boundaryIdentity)
  ) {
    return { status: "refused", reason: "ownership-removed" };
  }

  if (owned.ownedClaudeAlias !== null) {
    if (proved.git.kind !== "owned" || proved.claude?.git.kind !== "checked") {
      return { status: "refused", reason: "ownership-removed" };
    }
    if (proved.claude.git.indexStatus !== "absent" || proved.claude.git.headPresent) {
      return { status: "refused", reason: "alias-tracked-in-git" };
    }
  }

  const observedResult = yield* Effect.result(
    deps.worker.observeSetup(toWorkerSetupProof(proved), { includeClaude: owned.includeClaude }),
  );
  if (Result.isFailure(observedResult)) {
    const reason = observedResult.failure.reason;
    if (reason === "unsupported") {
      return { status: "refused", reason: "unsupported-platform" };
    }
    if (reason === "worker-lost" || reason === "result-undeliverable" || reason === "io") {
      return { status: "refused", reason };
    }
    return { status: "refused", reason: "changed" };
  }

  const observation = observedResult.success;
  if (!matchesSerializedIdentity(observation.boundary, owned.boundaryIdentity)) {
    return { status: "refused", reason: "ownership-removed" };
  }

  // Check pre-existing non-owned parents first so a changed parent gives a distinct reason.
  if (owned.ownedAgentsSkills !== null && owned.ownedAgents === null) {
    if (
      owned.expectedParents.agents === null ||
      observation.agents.kind !== "directory" ||
      !matchesSerializedIdentity(observation.agents.identity, owned.expectedParents.agents)
    ) {
      return { status: "refused", reason: "parent-changed" };
    }
  }
  if (owned.ownedClaudeAlias !== null && owned.ownedClaude === null) {
    if (
      owned.expectedParents.claude === null ||
      observation.claude.kind !== "directory" ||
      !matchesSerializedIdentity(observation.claude.identity, owned.expectedParents.claude)
    ) {
      return { status: "refused", reason: "parent-changed" };
    }
  }

  // Check exact presence and identity of every owned component.
  if (owned.ownedClaudeAlias !== null) {
    if (
      owned.expectedParents.claude === null ||
      observation.claude.kind !== "directory" ||
      !matchesSerializedIdentity(observation.claude.identity, owned.expectedParents.claude) ||
      observation.claudeSkills.kind !== "link" ||
      observation.claudeSkills.target !== SKILL_SETUP_CLAUDE_ALIAS_TARGET ||
      !matchesSerializedIdentity(observation.claudeSkills.identity, owned.ownedClaudeAlias.identity)
    ) {
      return { status: "refused", reason: "ownership-removed" };
    }
  }
  if (owned.ownedClaude !== null) {
    if (
      observation.claude.kind !== "directory" ||
      !matchesSerializedIdentity(observation.claude.identity, owned.ownedClaude)
    ) {
      return { status: "refused", reason: "ownership-removed" };
    }
  }
  if (owned.ownedAgentsSkills !== null) {
    if (
      owned.expectedParents.agents === null ||
      observation.agents.kind !== "directory" ||
      !matchesSerializedIdentity(observation.agents.identity, owned.expectedParents.agents) ||
      observation.agentsSkills.kind !== "directory" ||
      !matchesSerializedIdentity(observation.agentsSkills.identity, owned.ownedAgentsSkills)
    ) {
      return { status: "refused", reason: "ownership-removed" };
    }
  }
  if (owned.ownedAgents !== null) {
    if (
      observation.agents.kind !== "directory" ||
      !matchesSerializedIdentity(observation.agents.identity, owned.ownedAgents)
    ) {
      return { status: "refused", reason: "ownership-removed" };
    }
  }

  // Refuse used directories before reservation when known.
  if (owned.ownedClaude !== null && observation.claude.kind === "directory") {
    const claudeUsed =
      owned.ownedClaudeAlias !== null
        ? observation.claude.hasOtherEntries
        : !observation.claude.empty;
    if (claudeUsed) {
      return { status: "refused", reason: "directory-not-empty" };
    }
  }
  if (owned.ownedAgentsSkills !== null && observation.agentsSkills.kind === "directory") {
    if (!observation.agentsSkills.empty) {
      return { status: "refused", reason: "directory-not-empty" };
    }
  }
  if (owned.ownedAgents !== null && observation.agents.kind === "directory") {
    const agentsUsed =
      owned.ownedAgentsSkills !== null
        ? observation.agents.hasOtherEntries
        : !observation.agents.empty;
    if (agentsUsed) {
      return { status: "refused", reason: "directory-not-empty" };
    }
  }

  // Pack reverse-order removal steps for owned components only.
  const steps: Array<SetupUndoStepSpec> = [];
  if (owned.ownedClaudeAlias !== null && owned.expectedParents.claude !== null) {
    steps.push({
      kind: "remove-claude-skills",
      claudeParent: owned.expectedParents.claude,
      identity: owned.ownedClaudeAlias.identity,
      targetDigest: CLAUDE_TARGET_DIGEST,
    });
  }
  if (owned.ownedClaude !== null) {
    steps.push({
      kind: "remove-claude",
      identity: owned.ownedClaude,
    });
  }
  if (owned.ownedAgentsSkills !== null && owned.expectedParents.agents !== null) {
    steps.push({
      kind: "remove-agents-skills",
      agentsParent: owned.expectedParents.agents,
      identity: owned.ownedAgentsSkills,
    });
  }
  if (owned.ownedAgents !== null) {
    steps.push({
      kind: "remove-agents",
      identity: owned.ownedAgents,
    });
  }

  const preconditionDigest = undoPreconditionDigest({
    originalOpId,
    destination: owned.destination,
    targetIdentity: proved.targetIdentity,
    boundaryIdentity: owned.boundaryIdentity,
    includeClaude: owned.includeClaude,
    expectedParents: owned.expectedParents,
    steps,
  });

  return {
    status: "ready",
    original,
    proved,
    destination: owned.destination,
    boundaryIdentity: owned.boundaryIdentity,
    includeClaude: owned.includeClaude,
    expectedParents: owned.expectedParents,
    steps,
    preconditionDigest,
  };
});

export const validateUndoAgainstReview = Effect.fn("SkillSetup.validateUndoReview")(function* (
  deps: UndoSetupDependencies,
  session: Target.SkillMutationSession,
  review: Reviews.SkillOperationReview,
) {
  if (review.action !== "undo-setup") {
    return yield* new SkillOperationExecutorError({ reason: "review-invalid" });
  }
  const metadataOption = decodeUndoReviewMetadata(review.evidence.metadata);
  if (Option.isNone(metadataOption)) {
    return yield* new SkillOperationExecutorError({ reason: "review-invalid" });
  }
  const metadata = metadataOption.value;
  if (metadata.preconditionDigest !== review.evidence.version) {
    return yield* new SkillOperationExecutorError({ reason: "review-invalid" });
  }

  const evaluated = yield* evaluateUndoForOperation(deps, session, metadata.originalOpId);
  if (
    evaluated.status !== "ready" ||
    evaluated.proved.targetIdentity !== review.evidence.targetIdentity ||
    evaluated.proved.workspaceRoot !== metadata.workspaceRoot ||
    evaluated.preconditionDigest !== metadata.preconditionDigest
  ) {
    return yield* new SkillOperationExecutorError({ reason: "changed" });
  }
  return { metadata, evaluated };
});

export const sealUndoSetupPlan = Effect.fn("SkillSetup.applyUndoSetup.seal")(function* (
  deps: UndoSetupDependencies,
  input: {
    readonly session: Target.SkillMutationSession;
    readonly claimedReview: Reviews.ClaimedSkillOperationReview;
    readonly callerCheckLive?: Effect.Effect<boolean, SqlError.SqlError>;
  },
) {
  const { metadata, evaluated } = yield* validateUndoAgainstReview(
    deps,
    input.session,
    input.claimedReview,
  );
  const {
    proved,
    destination,
    boundaryIdentity,
    includeClaude,
    expectedParents,
    steps,
    preconditionDigest,
  } = evaluated;

  const planSteps: Array<Executor.SkillOperationStep> = steps.map((spec) => {
    const { preimage, postimage } = undoStepImages(boundaryIdentity, spec);
    return {
      preimage,
      postimage,
      undo: null,
      run: Effect.fn("SkillSetup.applyUndoSetup.step")(function* () {
        const needsClaudeProof =
          spec.kind === "remove-claude-skills" || spec.kind === "remove-claude";
        const freshResult = yield* Effect.result(
          deps.target.proveSetup(input.session, destination, {
            includeClaude: needsClaudeProof,
          }),
        );
        if (Result.isFailure(freshResult)) {
          return {
            kind: "conflict",
            reason: freshResult.failure.reason,
          } satisfies Executor.SkillOperationStepResult;
        }
        const fresh = freshResult.success;
        if (
          fresh.targetIdentity !== proved.targetIdentity ||
          !matchesSerializedIdentity(fresh.boundary.identity, boundaryIdentity)
        ) {
          return {
            kind: "conflict",
            reason: "changed",
          } satisfies Executor.SkillOperationStepResult;
        }
        const workerProof = toWorkerSetupProof(fresh);

        if (spec.kind === "remove-claude-skills") {
          if (
            fresh.git.kind !== "owned" ||
            fresh.claude === null ||
            fresh.claude.git.kind !== "checked" ||
            fresh.claude.git.indexStatus !== "absent" ||
            fresh.claude.git.headPresent
          ) {
            return {
              kind: "conflict",
              reason: "alias-tracked-in-git",
            } satisfies Executor.SkillOperationStepResult;
          }
          if (
            fresh.claude.parent === null ||
            !matchesSerializedIdentity(fresh.claude.parent.identity, spec.claudeParent)
          ) {
            return {
              kind: "conflict",
              reason: "parent-changed",
            } satisfies Executor.SkillOperationStepResult;
          }
          yield* deps.worker.removeSetupClaudeAlias(workerProof, parseIdentity(spec.claudeParent), {
            kind: "link",
            target: SKILL_SETUP_CLAUDE_ALIAS_TARGET,
            identity: parseIdentity(spec.identity),
          });
          return {
            kind: "done",
            receipt: { version: 1, kind: "absent" },
          } satisfies Executor.SkillOperationStepResult;
        }

        if (spec.kind === "remove-claude") {
          if (
            fresh.claude?.parent === null ||
            fresh.claude?.parent === undefined ||
            !matchesSerializedIdentity(fresh.claude.parent.identity, spec.identity)
          ) {
            return {
              kind: "conflict",
              reason: "ownership-removed",
            } satisfies Executor.SkillOperationStepResult;
          }
          yield* deps.worker.removeSetupDirectory(
            workerProof,
            "claude",
            parseIdentity(spec.identity),
          );
          return {
            kind: "done",
            receipt: { version: 1, kind: "absent" },
          } satisfies Executor.SkillOperationStepResult;
        }

        if (spec.kind === "remove-agents-skills") {
          if (
            fresh.parents[0] === null ||
            !matchesSerializedIdentity(fresh.parents[0].identity, spec.agentsParent)
          ) {
            return {
              kind: "conflict",
              reason: "parent-changed",
            } satisfies Executor.SkillOperationStepResult;
          }
          if (
            fresh.parents[1] === null ||
            !matchesSerializedIdentity(fresh.parents[1].identity, spec.identity)
          ) {
            return {
              kind: "conflict",
              reason: "ownership-removed",
            } satisfies Executor.SkillOperationStepResult;
          }
          yield* deps.worker.removeSetupDirectory(
            workerProof,
            "agents-skills",
            parseIdentity(spec.identity),
          );
          return {
            kind: "done",
            receipt: { version: 1, kind: "absent" },
          } satisfies Executor.SkillOperationStepResult;
        }

        // remove-agents
        if (
          fresh.parents[0] === null ||
          !matchesSerializedIdentity(fresh.parents[0].identity, spec.identity)
        ) {
          return {
            kind: "conflict",
            reason: "ownership-removed",
          } satisfies Executor.SkillOperationStepResult;
        }
        yield* deps.worker.removeSetupDirectory(
          workerProof,
          "agents",
          parseIdentity(spec.identity),
        );
        return {
          kind: "done",
          receipt: { version: 1, kind: "absent" },
        } satisfies Executor.SkillOperationStepResult;
      }),
    };
  });

  const persistedPlan: SetupUndoPlan = {
    setupVersion: 1,
    mode: "undo",
    undoOfOpId: metadata.originalOpId,
    destination,
    boundaryIdentity,
    includeClaude,
    expectedParents,
    steps,
  };
  const checkLive = composeProjectLiveCheck(
    deps.sql,
    proved.projectId,
    proved.workspaceRoot,
    input.callerCheckLive,
  );
  return {
    kind: "setup",
    targetIdentity: proved.targetIdentity,
    preconditionDigest,
    operationClasses: proved.operationClasses,
    projectId: proved.projectId,
    claims: buildSetupClaims(proved, touchesClaudeSetupSteps(steps.map((step) => step.kind))),
    related: { opId: metadata.originalOpId, purpose: "undo" },
    plan: persistedPlan,
    steps: planSteps,
    ...(checkLive !== undefined ? { checkLive } : {}),
    observer: deps.observer,
  } satisfies Executor.SkillOperationSealedPlan;
});
