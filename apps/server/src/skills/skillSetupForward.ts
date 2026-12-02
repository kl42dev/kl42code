import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import type * as SkillOps from "@t3tools/contracts/skillOperations";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import type * as Target from "./SkillMutationTarget.ts";
import type * as Worker from "./SkillMutationWorker.ts";
import type * as Executor from "./SkillOperationExecutor.ts";
import {
  SkillOperationExecutorError,
  type SkillOperationObserver,
} from "./SkillOperationObservation.ts";
import type * as Reviews from "./SkillOperationReviews.ts";
import { buildSetupClaims, composeProjectLiveCheck } from "./skillOperationClaims.ts";
import {
  CLAUDE_TARGET_DIGEST,
  forwardStepImages,
  matchesSerializedIdentity,
  parseIdentity,
  PreconditionDigestSchema,
  SerializedIdentitySchema,
  serializeIdentity,
  SetupDestinationSchema,
  SetupForwardInitialSchema,
  SetupForwardStepKindSchema,
  sha256Hex,
  SKILL_SETUP_CLAUDE_ALIAS_TARGET,
  STRICT_SCHEMA,
  touchesClaudeSetupSteps,
  toWorkerSetupProof,
  type SerializedIdentity,
  type SetupDestination,
  type SetupAliasReceiptRef,
  type SetupForwardInitial,
  type SetupForwardPlan,
  type SetupForwardStepKind,
} from "./skillSetupRecovery.ts";
import type { SkillTreeIdentity } from "./skillTreeObservation.ts";

/** @public User-facing guidance when a worktree lacks `.agents/skills`. */
export const WORKTREE_PARENT_MISSING_GUIDANCE =
  "Worktree Setup is not supported. Commit a neutral skill under .agents/skills or create .agents/skills manually in this worktree.";

/** @public User-facing guidance when Setup is requested on a worktree checkout. */
export const WORKTREE_SETUP_UNSUPPORTED_GUIDANCE =
  "Setup is only available for the registered project checkout or the environment root.";

const SetupForwardReviewMetadataSchema = Schema.Struct({
  setupReviewVersion: Schema.Literal(1),
  mode: Schema.Literal("forward"),
  destination: SetupDestinationSchema,
  boundaryIdentity: SerializedIdentitySchema,
  workspaceRoot: Schema.NullOr(Schema.String),
  includeClaudeAlias: Schema.Boolean,
  initial: SetupForwardInitialSchema,
  steps: Schema.Array(SetupForwardStepKindSchema).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(4),
  ),
  preconditionDigest: PreconditionDigestSchema,
});
export type SetupForwardReviewMetadata = typeof SetupForwardReviewMetadataSchema.Type;

const decodeForwardReviewMetadataUnknown = Schema.decodeUnknownOption(
  SetupForwardReviewMetadataSchema,
);

function decodeForwardReviewMetadata(value: unknown) {
  return decodeForwardReviewMetadataUnknown(value, STRICT_SCHEMA);
}

export type SetupRefusalReason =
  | Target.SkillMutationTargetError["reason"]
  | "worktree-setup-unsupported"
  | "unsupported-platform"
  | "claude-alias-unsupported"
  | "claude-alias-requires-owned-git"
  | "core-symlinks-disabled"
  | "claude-directory-conflict"
  | "claude-entry-conflict"
  | "claude-foreign-alias"
  | "claude-staged-conflict"
  | "session-capacity"
  | "total-capacity"
  | "invalid-evidence"
  | "expired"
  | "generation-ended";

export type SkillSetupPreviewInput = {
  readonly session: Target.SkillMutationSession;
  readonly environmentId: EnvironmentId;
  readonly destination: Target.SkillMutationDestination;
  readonly includeClaudeAlias: boolean;
};

export type SkillSetupPreviewResult =
  | {
      readonly status: "ready";
      readonly reviewId: SkillOps.SkillOperationReviewId;
      readonly expiresAt: number;
      readonly targetIdentity: SkillOps.SkillOperationTargetIdentity;
      readonly projectId: ProjectId | null;
      readonly includeClaudeAlias: boolean;
      readonly claudeAliasSatisfiedByTracked: boolean;
      readonly steps: ReadonlyArray<SetupForwardStepKind>;
      readonly preconditionDigest: string;
    }
  | {
      readonly status: "already-satisfied";
      readonly targetIdentity: SkillOps.SkillOperationTargetIdentity;
      readonly projectId: ProjectId | null;
      readonly includeClaudeAlias: boolean;
      readonly claudeAliasSatisfiedByTracked: boolean;
    }
  | {
      readonly status: "refused";
      readonly reason: SetupRefusalReason;
      readonly guidance?: string;
    };

export type ForwardEvaluation =
  | {
      readonly status: "refused";
      readonly reason: SetupRefusalReason;
      readonly guidance?: string;
    }
  | {
      readonly status: "already-satisfied";
      readonly proved: Target.ProvedSetupTarget;
      readonly claudeAliasSatisfiedByTracked: boolean;
    }
  | {
      readonly status: "ready";
      readonly proved: Target.ProvedSetupTarget;
      readonly destination: SetupDestination;
      readonly boundaryIdentity: SerializedIdentity;
      readonly initial: SetupForwardInitial;
      readonly steps: ReadonlyArray<SetupForwardStepKind>;
      readonly claudeAliasSatisfiedByTracked: boolean;
      readonly preconditionDigest: string;
    };

export type ForwardReadyEvaluation = Extract<ForwardEvaluation, { readonly status: "ready" }>;

function forwardPreconditionDigest(input: {
  readonly destination: SetupDestination;
  readonly targetIdentity: SkillOps.SkillOperationTargetIdentity;
  readonly boundaryIdentity: SerializedIdentity;
  readonly includeClaudeAlias: boolean;
  readonly initial: SetupForwardInitial;
  readonly steps: ReadonlyArray<SetupForwardStepKind>;
}): string {
  return sha256Hex(JSON.stringify(["t3-skill-setup-precondition:v1", input]));
}

export function evaluateForwardTarget(
  destination: Target.SkillMutationDestination,
  includeClaudeAlias: boolean,
  proved: Target.ProvedSetupTarget,
): ForwardEvaluation {
  if (destination.kind === "checkout" || proved.scope === "worktree") {
    if (proved.parents[1] === null) {
      return {
        status: "refused",
        reason: "parent-missing",
        guidance: WORKTREE_PARENT_MISSING_GUIDANCE,
      };
    }
    return {
      status: "refused",
      reason: "worktree-setup-unsupported",
      guidance: WORKTREE_SETUP_UNSUPPORTED_GUIDANCE,
    };
  }
  if (!proved.operationClasses.includes("filesystem")) {
    return { status: "refused", reason: "wrong-checkout" };
  }

  let needsClaudeParent = false;
  let needsClaudeAlias = false;
  let claudeAliasSatisfiedByTracked = false;

  if (includeClaudeAlias) {
    if (destination.kind === "environment") {
      return { status: "refused", reason: "claude-alias-unsupported" };
    }
    if (proved.git.kind !== "owned") {
      return { status: "refused", reason: "claude-alias-requires-owned-git" };
    }
    if (proved.claude === null || proved.claude.git.kind !== "checked") {
      return { status: "refused", reason: "unreadable" };
    }
    if (!proved.claude.git.coreSymlinks) {
      return { status: "refused", reason: "core-symlinks-disabled" };
    }

    const { alias, git, parent } = proved.claude;
    switch (alias.kind) {
      case "conflict-directory":
        return { status: "refused", reason: "claude-directory-conflict" };
      case "wrong-type":
        return { status: "refused", reason: "claude-entry-conflict" };
      case "case-conflict":
        return {
          status: "refused",
          reason:
            git.indexStatus === "incompatible" || (git.indexStatus === "absent" && git.headPresent)
              ? "claude-staged-conflict"
              : "claude-entry-conflict",
        };
      case "foreign-link":
        return { status: "refused", reason: "claude-foreign-alias" };
      case "untracked-match":
        return {
          status: "refused",
          reason:
            git.indexStatus === "incompatible" ? "claude-staged-conflict" : "claude-foreign-alias",
        };
      case "tracked-match":
        claudeAliasSatisfiedByTracked = true;
        break;
      case "absent":
        if (git.indexStatus !== "absent" || git.headPresent) {
          return { status: "refused", reason: "claude-staged-conflict" };
        }
        needsClaudeParent = parent === null;
        needsClaudeAlias = true;
        break;
    }
  }

  const steps: Array<SetupForwardStepKind> = [];
  if (proved.parents[0] === null) {
    steps.push("create-agents");
  }
  if (proved.parents[1] === null) {
    steps.push("create-agents-skills");
  }
  if (needsClaudeParent) {
    steps.push("create-claude");
  }
  if (needsClaudeAlias) {
    steps.push("create-claude-skills");
  }

  if (steps.length === 0) {
    return {
      status: "already-satisfied",
      proved,
      claudeAliasSatisfiedByTracked,
    };
  }

  const boundaryIdentity = serializeIdentity(proved.boundary.identity);
  const trackedAliasRef: SetupAliasReceiptRef | null =
    includeClaudeAlias && proved.claude?.alias.kind === "tracked-match"
      ? {
          identity: serializeIdentity(proved.claude.alias.identity),
          targetDigest: CLAUDE_TARGET_DIGEST,
        }
      : null;
  const initial: SetupForwardInitial = {
    agents: proved.parents[0] ? serializeIdentity(proved.parents[0].identity) : null,
    agentsSkills: proved.parents[1] ? serializeIdentity(proved.parents[1].identity) : null,
    claude:
      includeClaudeAlias && proved.claude?.parent
        ? serializeIdentity(proved.claude.parent.identity)
        : null,
    claudeSkills: trackedAliasRef,
  };
  const setupDestination: SetupDestination =
    destination.kind === "environment"
      ? { kind: "environment" }
      : { kind: "registered", projectId: destination.projectId };
  const preconditionDigest = forwardPreconditionDigest({
    destination: setupDestination,
    targetIdentity: proved.targetIdentity,
    boundaryIdentity,
    includeClaudeAlias,
    initial,
    steps,
  });

  return {
    status: "ready",
    proved,
    destination: setupDestination,
    boundaryIdentity,
    initial,
    steps,
    claudeAliasSatisfiedByTracked,
    preconditionDigest,
  };
}

export function buildForwardReviewMetadata(
  evaluated: ForwardReadyEvaluation,
  includeClaudeAlias: boolean,
): SetupForwardReviewMetadata {
  return {
    setupReviewVersion: 1,
    mode: "forward",
    destination: evaluated.destination,
    boundaryIdentity: evaluated.boundaryIdentity,
    workspaceRoot: evaluated.proved.workspaceRoot,
    includeClaudeAlias,
    initial: evaluated.initial,
    steps: evaluated.steps,
    preconditionDigest: evaluated.preconditionDigest,
  };
}

export type ForwardSetupDependencies = {
  readonly sql: SqlClient.SqlClient;
  readonly target: Target.SkillMutationTarget["Service"];
  readonly worker: Worker.SkillMutationWorker["Service"];
  readonly observer: SkillOperationObserver;
};

export const validateForwardAgainstReview = Effect.fn("SkillSetup.validateForwardReview")(
  function* (
    target: Target.SkillMutationTarget["Service"],
    session: Target.SkillMutationSession,
    review: Reviews.SkillOperationReview,
  ) {
    if (review.action !== "setup") {
      return yield* new SkillOperationExecutorError({ reason: "review-invalid" });
    }
    const metadataOption = decodeForwardReviewMetadata(review.evidence.metadata);
    if (Option.isNone(metadataOption)) {
      return yield* new SkillOperationExecutorError({ reason: "review-invalid" });
    }
    const metadata = metadataOption.value;
    if (metadata.preconditionDigest !== review.evidence.version) {
      return yield* new SkillOperationExecutorError({ reason: "review-invalid" });
    }

    const provedResult = yield* Effect.result(
      target.proveSetup(session, metadata.destination, {
        includeClaude: metadata.includeClaudeAlias,
      }),
    );
    if (Result.isFailure(provedResult)) {
      return yield* new SkillOperationExecutorError({ reason: "changed" });
    }

    const evaluated = evaluateForwardTarget(
      metadata.destination,
      metadata.includeClaudeAlias,
      provedResult.success,
    );
    if (
      evaluated.status !== "ready" ||
      evaluated.proved.targetIdentity !== review.evidence.targetIdentity ||
      evaluated.proved.workspaceRoot !== metadata.workspaceRoot ||
      evaluated.preconditionDigest !== metadata.preconditionDigest
    ) {
      return yield* new SkillOperationExecutorError({ reason: "changed" });
    }
    return { metadata, evaluated };
  },
);

function matchesReviewedClaudePrecondition(input: {
  readonly fresh: Target.ProvedSetupTarget;
  readonly includeClaudeAlias: boolean;
  readonly initial: SetupForwardInitial;
  readonly createdClaude: SkillTreeIdentity | null;
}): boolean {
  if (!input.includeClaudeAlias) {
    return true;
  }
  const { fresh, initial, createdClaude } = input;
  if (
    fresh.git.kind !== "owned" ||
    fresh.claude === null ||
    fresh.claude.git.kind !== "checked" ||
    !fresh.claude.git.coreSymlinks
  ) {
    return false;
  }

  if (initial.claudeSkills !== null) {
    return (
      initial.claude !== null &&
      fresh.claude.git.indexStatus === "matching-alias" &&
      fresh.claude.parent !== null &&
      matchesSerializedIdentity(fresh.claude.parent.identity, initial.claude) &&
      fresh.claude.alias.kind === "tracked-match" &&
      fresh.claude.alias.target === SKILL_SETUP_CLAUDE_ALIAS_TARGET &&
      matchesSerializedIdentity(fresh.claude.alias.identity, initial.claudeSkills.identity)
    );
  }

  if (
    fresh.claude.git.indexStatus !== "absent" ||
    fresh.claude.git.headPresent ||
    fresh.claude.alias.kind !== "absent"
  ) {
    return false;
  }
  if (createdClaude === null) {
    return fresh.claude.parent === null;
  }
  return (
    fresh.claude.parent !== null &&
    fresh.claude.parent.identity.dev === createdClaude.dev &&
    fresh.claude.parent.identity.ino === createdClaude.ino
  );
}

export const sealForwardSetupPlan = Effect.fn("SkillSetup.applySetup.seal")(function* (
  deps: ForwardSetupDependencies,
  input: {
    readonly session: Target.SkillMutationSession;
    readonly claimedReview: Reviews.ClaimedSkillOperationReview;
    readonly callerCheckLive?: Effect.Effect<boolean, SqlError.SqlError>;
  },
) {
  const { metadata, evaluated } = yield* validateForwardAgainstReview(
    deps.target,
    input.session,
    input.claimedReview,
  );
  const { proved, destination, boundaryIdentity, initial, steps, preconditionDigest } = evaluated;
  const createdState: {
    agents: SkillTreeIdentity | null;
    agentsSkills: SkillTreeIdentity | null;
    claude: SkillTreeIdentity | null;
  } = {
    agents: initial.agents ? parseIdentity(initial.agents) : null,
    agentsSkills: initial.agentsSkills ? parseIdentity(initial.agentsSkills) : null,
    claude: initial.claude ? parseIdentity(initial.claude) : null,
  };

  const planSteps: Array<Executor.SkillOperationStep> = steps.map((stepKind) => {
    const { preimage, postimage } = forwardStepImages(boundaryIdentity, initial, stepKind);
    return {
      preimage,
      postimage,
      undo: null,
      run: Effect.fn("SkillSetup.applySetup.step")(function* () {
        const freshResult = yield* Effect.result(
          deps.target.proveSetup(input.session, destination, {
            includeClaude: metadata.includeClaudeAlias,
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
          !matchesSerializedIdentity(fresh.boundary.identity, boundaryIdentity) ||
          !matchesReviewedClaudePrecondition({
            fresh,
            includeClaudeAlias: metadata.includeClaudeAlias,
            initial,
            createdClaude: createdState.claude,
          })
        ) {
          return {
            kind: "conflict",
            reason: "changed",
          } satisfies Executor.SkillOperationStepResult;
        }

        const workerProof = toWorkerSetupProof(fresh);
        if (stepKind === "create-agents") {
          if (fresh.parents[0] !== null || fresh.parents[1] !== null) {
            return {
              kind: "conflict",
              reason: "changed",
            } satisfies Executor.SkillOperationStepResult;
          }
          const image = yield* deps.worker.createSetupParent(workerProof, [null, null]);
          if (image[0] === null || image[1] !== null) {
            return {
              kind: "repair-required",
              reason: "unexpected-setup-image",
            } satisfies Executor.SkillOperationStepResult;
          }
          createdState.agents = image[0];
          return {
            kind: "done",
            receipt: {
              version: 1,
              kind: "setup",
              parents: [serializeIdentity(image[0]), null],
              alias: null,
            },
          } satisfies Executor.SkillOperationStepResult;
        }

        if (stepKind === "create-agents-skills") {
          if (
            createdState.agents === null ||
            fresh.parents[0] === null ||
            fresh.parents[1] !== null ||
            fresh.parents[0].identity.dev !== createdState.agents.dev ||
            fresh.parents[0].identity.ino !== createdState.agents.ino
          ) {
            return {
              kind: "conflict",
              reason: "changed",
            } satisfies Executor.SkillOperationStepResult;
          }
          const image = yield* deps.worker.createSetupParent(workerProof, [
            createdState.agents,
            null,
          ]);
          if (image[0] === null || image[1] === null) {
            return {
              kind: "repair-required",
              reason: "unexpected-setup-image",
            } satisfies Executor.SkillOperationStepResult;
          }
          createdState.agentsSkills = image[1];
          return {
            kind: "done",
            receipt: {
              version: 1,
              kind: "setup",
              parents: [serializeIdentity(image[0]), serializeIdentity(image[1])],
              alias: null,
            },
          } satisfies Executor.SkillOperationStepResult;
        }

        if (stepKind === "create-claude") {
          if (
            createdState.agents === null ||
            createdState.agentsSkills === null ||
            fresh.parents[0] === null ||
            fresh.parents[1] === null ||
            fresh.parents[0].identity.dev !== createdState.agents.dev ||
            fresh.parents[0].identity.ino !== createdState.agents.ino ||
            fresh.parents[1].identity.dev !== createdState.agentsSkills.dev ||
            fresh.parents[1].identity.ino !== createdState.agentsSkills.ino
          ) {
            return {
              kind: "conflict",
              reason: "changed",
            } satisfies Executor.SkillOperationStepResult;
          }
          const claudeIdentity = yield* deps.worker.createSetupClaudeParent(workerProof, [
            createdState.agents,
            createdState.agentsSkills,
          ]);
          createdState.claude = claudeIdentity;
          return {
            kind: "done",
            receipt: {
              version: 1,
              kind: "setup",
              parents: [
                serializeIdentity(createdState.agents),
                serializeIdentity(createdState.agentsSkills),
                serializeIdentity(claudeIdentity),
              ],
              alias: null,
            },
          } satisfies Executor.SkillOperationStepResult;
        }

        // create-claude-skills
        if (
          createdState.agents === null ||
          createdState.agentsSkills === null ||
          createdState.claude === null ||
          fresh.parents[0] === null ||
          fresh.parents[1] === null ||
          fresh.parents[0].identity.dev !== createdState.agents.dev ||
          fresh.parents[0].identity.ino !== createdState.agents.ino ||
          fresh.parents[1].identity.dev !== createdState.agentsSkills.dev ||
          fresh.parents[1].identity.ino !== createdState.agentsSkills.ino
        ) {
          return {
            kind: "conflict",
            reason: "changed",
          } satisfies Executor.SkillOperationStepResult;
        }
        const aliasLink = yield* deps.worker.createSetupClaudeAlias(
          workerProof,
          [createdState.agents, createdState.agentsSkills],
          createdState.claude,
        );
        if (aliasLink.target !== SKILL_SETUP_CLAUDE_ALIAS_TARGET) {
          return {
            kind: "repair-required",
            reason: "unexpected-setup-alias",
          } satisfies Executor.SkillOperationStepResult;
        }
        return {
          kind: "done",
          receipt: {
            version: 1,
            kind: "setup",
            parents: [
              serializeIdentity(createdState.agents),
              serializeIdentity(createdState.agentsSkills),
              serializeIdentity(createdState.claude),
            ],
            alias: {
              identity: serializeIdentity(aliasLink.identity),
              targetDigest: CLAUDE_TARGET_DIGEST,
            },
          },
        } satisfies Executor.SkillOperationStepResult;
      }),
    };
  });

  const persistedPlan: SetupForwardPlan = {
    setupVersion: 1,
    mode: "forward",
    destination,
    boundaryIdentity,
    includeClaudeAlias: metadata.includeClaudeAlias,
    initial,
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
    claims: buildSetupClaims(proved, touchesClaudeSetupSteps(steps)),
    plan: persistedPlan,
    steps: planSteps,
    ...(checkLive !== undefined ? { checkLive } : {}),
    observer: deps.observer,
  } satisfies Executor.SkillOperationSealedPlan;
});
