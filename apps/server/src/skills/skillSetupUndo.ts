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
import type { ReadyPlacementPreview } from "./skillPlacementPreview.ts";
import {
  CLAUDE_TARGET_DIGEST,
  decodeSetupForwardPlan,
  decodeSetupUndoPlan,
  interpretForwardReceiptPrefix,
  interpretUndoReceiptPrefix,
  matchesSerializedIdentity,
  parseIdentity,
  PreconditionDigestSchema,
  sameSerializedIdentity,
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
  | "placement-unavailable"
  | "preview-too-large"
  | "worker-lost"
  | "result-undeliverable"
  | "io"
  | "storage-error";

export type SkillSetupUndoPreviewInput = {
  readonly canIssue?: (() => boolean) | undefined;
  readonly session: Target.SkillMutationSession;
  readonly environmentId: EnvironmentId;
  readonly opId: SkillOps.SkillOperationId;
};

export type SkillSetupUndoPreviewResult =
  | {
      readonly status: "ready";
      readonly wirePreview: ReadyPlacementPreview;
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
  readonly priorPartialUndoOpIds: ReadonlyArray<SkillOps.SkillOperationId>;
  readonly steps: ReadonlyArray<SetupUndoStepSpec>;
}): string {
  return sha256Hex(JSON.stringify(["t3-skill-setup-undo-precondition:v1", input]));
}

function sameSetupDestination(left: SetupDestination, right: SetupDestination): boolean {
  if (left.kind !== right.kind) {
    return false;
  }
  return (
    left.kind === "environment" ||
    (right.kind === "registered" && left.projectId === right.projectId)
  );
}

type SubtractedUndoComponents = {
  readonly claudeAlias: boolean;
  readonly claude: boolean;
  readonly agentsSkills: boolean;
  readonly agents: boolean;
};

type RemainingOwnedResolution =
  | { readonly ok: false; readonly reason: SkillSetupUndoRefusalReason }
  | {
      readonly ok: true;
      readonly owned: OwnedSetupComponents;
      readonly subtracted: SubtractedUndoComponents;
      readonly observeClaude: boolean;
      readonly priorPartialUndoOpIds: ReadonlyArray<SkillOps.SkillOperationId>;
    };

const subtractProvedPartialInverses = Effect.fn("SkillSetup.subtractProvedPartialInverses")(
  function* (
    journal: Journal.SkillOperationJournal["Service"],
    original: SkillJournalOperation,
    initialOwned: OwnedSetupComponents,
  ): Effect.fn.Return<RemainingOwnedResolution, never> {
    const historyResult = yield* Effect.result(journal.listHistory({ includePaths: false }));
    if (Result.isFailure(historyResult)) {
      return {
        ok: false,
        reason: isSqlError(historyResult.failure) ? "storage-error" : "undo-unavailable",
      };
    }

    const priorInverses = historyResult.success
      .filter((entry) => entry.undoOfOpId === original.opId)
      .toSorted((left, right) => left.opId.localeCompare(right.opId));

    let ownedAgents = initialOwned.ownedAgents;
    let ownedAgentsSkills = initialOwned.ownedAgentsSkills;
    let ownedClaude = initialOwned.ownedClaude;
    let ownedClaudeAlias = initialOwned.ownedClaudeAlias;
    const expectedAgentsParent = initialOwned.expectedParents.agents;
    const expectedClaudeParent = initialOwned.expectedParents.claude;
    let subtractedClaudeAlias = false;
    let subtractedClaude = false;
    let subtractedAgentsSkills = false;
    let subtractedAgents = false;
    let removedClaudeAlias: Extract<
      SetupUndoStepSpec,
      { readonly kind: "remove-claude-skills" }
    > | null = null;
    let removedClaude: Extract<SetupUndoStepSpec, { readonly kind: "remove-claude" }> | null = null;
    let removedAgentsSkills: Extract<
      SetupUndoStepSpec,
      { readonly kind: "remove-agents-skills" }
    > | null = null;
    let removedAgents: Extract<SetupUndoStepSpec, { readonly kind: "remove-agents" }> | null = null;
    const priorPartialUndoOpIds: Array<SkillOps.SkillOperationId> = [];

    for (const prior of priorInverses) {
      if (prior.status === "applied") {
        return { ok: false, reason: "already-undone" };
      }
      if (
        prior.status === "pending" ||
        prior.status === "repair-required" ||
        prior.status === "retired"
      ) {
        return { ok: false, reason: "undo-unavailable" };
      }

      const detailResult = yield* Effect.result(
        journal.findById(prior.opId, { includePaths: true }),
      );
      if (Result.isFailure(detailResult)) {
        return {
          ok: false,
          reason: isSqlError(detailResult.failure) ? "storage-error" : "undo-unavailable",
        };
      }
      const priorDetails = detailResult.success?.details ?? null;
      if (
        priorDetails === null ||
        priorDetails.kind !== "setup" ||
        priorDetails.undoOfOpId !== original.opId ||
        priorDetails.targetIdentity !== original.targetIdentity ||
        priorDetails.projectId !== original.projectId
      ) {
        return { ok: false, reason: "undo-unavailable" };
      }

      if (prior.status === "conflict") {
        if (priorDetails.steps.some((step) => step.state !== "pending")) {
          return { ok: false, reason: "undo-unavailable" };
        }
        continue;
      }

      // status === "partial": independently verify plan and durable absence receipt prefix.
      const envelopeOption = decodeOperationEnvelope(priorDetails.planJson);
      if (Option.isNone(envelopeOption) || envelopeOption.value.direction !== "undo") {
        return { ok: false, reason: "undo-unavailable" };
      }
      const planOption = decodeSetupUndoPlan(envelopeOption.value.plan);
      if (Option.isNone(planOption)) {
        return { ok: false, reason: "undo-unavailable" };
      }
      const priorPlan = planOption.value;
      if (
        priorPlan.undoOfOpId !== original.opId ||
        !sameSetupDestination(priorPlan.destination, initialOwned.destination) ||
        !sameSerializedIdentity(priorPlan.boundaryIdentity, initialOwned.boundaryIdentity)
      ) {
        return { ok: false, reason: "undo-unavailable" };
      }

      const interpreted = interpretUndoReceiptPrefix(priorDetails, priorPlan);
      if (
        interpreted === null ||
        interpreted.doneCount <= 0 ||
        interpreted.doneCount >= priorPlan.steps.length
      ) {
        return { ok: false, reason: "undo-unavailable" };
      }

      for (const removedStep of interpreted.removedSteps) {
        if (removedStep.kind === "remove-claude-skills") {
          if (removedClaudeAlias !== null) {
            return { ok: false, reason: "undo-unavailable" };
          }
          removedClaudeAlias = removedStep;
        } else if (removedStep.kind === "remove-claude") {
          if (removedClaude !== null) {
            return { ok: false, reason: "undo-unavailable" };
          }
          removedClaude = removedStep;
        } else if (removedStep.kind === "remove-agents-skills") {
          if (removedAgentsSkills !== null) {
            return { ok: false, reason: "undo-unavailable" };
          }
          removedAgentsSkills = removedStep;
        } else if (removedStep.kind === "remove-agents") {
          if (removedAgents !== null) {
            return { ok: false, reason: "undo-unavailable" };
          }
          removedAgents = removedStep;
        }
      }

      priorPartialUndoOpIds.push(prior.opId);
    }

    // Subtract unique identity-matched removals in Setup's fixed reverse dependency order without relying on wall-clock timestamps.
    if (removedClaudeAlias !== null) {
      if (
        ownedClaudeAlias === null ||
        expectedClaudeParent === null ||
        removedClaudeAlias.targetDigest !== CLAUDE_TARGET_DIGEST ||
        !sameSerializedIdentity(removedClaudeAlias.claudeParent, expectedClaudeParent) ||
        !sameSerializedIdentity(removedClaudeAlias.identity, ownedClaudeAlias.identity)
      ) {
        return { ok: false, reason: "undo-unavailable" };
      }
      ownedClaudeAlias = null;
      subtractedClaudeAlias = true;
    }
    if (removedClaude !== null) {
      if (
        ownedClaudeAlias !== null ||
        ownedClaude === null ||
        !sameSerializedIdentity(removedClaude.identity, ownedClaude)
      ) {
        return { ok: false, reason: "undo-unavailable" };
      }
      ownedClaude = null;
      subtractedClaude = true;
    }
    if (removedAgentsSkills !== null) {
      if (
        ownedAgentsSkills === null ||
        expectedAgentsParent === null ||
        !sameSerializedIdentity(removedAgentsSkills.agentsParent, expectedAgentsParent) ||
        !sameSerializedIdentity(removedAgentsSkills.identity, ownedAgentsSkills)
      ) {
        return { ok: false, reason: "undo-unavailable" };
      }
      ownedAgentsSkills = null;
      subtractedAgentsSkills = true;
    }
    if (removedAgents !== null) {
      if (
        ownedAgentsSkills !== null ||
        ownedAgents === null ||
        !sameSerializedIdentity(removedAgents.identity, ownedAgents)
      ) {
        return { ok: false, reason: "undo-unavailable" };
      }
      ownedAgents = null;
      subtractedAgents = true;
    }

    if (
      ownedAgents === null &&
      ownedAgentsSkills === null &&
      ownedClaude === null &&
      ownedClaudeAlias === null
    ) {
      return { ok: false, reason: "undo-unavailable" };
    }

    const remainingTouchesNeutral = ownedAgents !== null || ownedAgentsSkills !== null;
    const remainingTouchesClaude = ownedClaude !== null || ownedClaudeAlias !== null;
    const observeClaude = remainingTouchesClaude || subtractedClaudeAlias || subtractedClaude;

    return {
      ok: true,
      owned: {
        destination: initialOwned.destination,
        boundaryIdentity: initialOwned.boundaryIdentity,
        includeClaude: remainingTouchesClaude,
        ownedAgents,
        ownedAgentsSkills,
        ownedClaude,
        ownedClaudeAlias,
        expectedParents: {
          agents: remainingTouchesNeutral ? expectedAgentsParent : null,
          claude: remainingTouchesClaude ? expectedClaudeParent : null,
        },
      },
      subtracted: {
        claudeAlias: subtractedClaudeAlias,
        claude: subtractedClaude,
        agentsSkills: subtractedAgentsSkills,
        agents: subtractedAgents,
      },
      observeClaude,
      priorPartialUndoOpIds,
    };
  },
);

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

  const initialOwned = extractOwnedComponents(original);
  if (initialOwned === null) {
    return { status: "refused", reason: "undo-unavailable" };
  }

  const remainingResolution = yield* subtractProvedPartialInverses(
    deps.journal,
    original,
    initialOwned,
  );
  if (!remainingResolution.ok) {
    return { status: "refused", reason: remainingResolution.reason };
  }
  const { owned, subtracted, observeClaude, priorPartialUndoOpIds } = remainingResolution;
  const missingOwnedReason: SkillSetupUndoRefusalReason =
    priorPartialUndoOpIds.length > 0 ? "changed" : "ownership-removed";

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
    return { status: "refused", reason: missingOwnedReason };
  }

  if (owned.ownedClaudeAlias !== null) {
    if (proved.git.kind !== "owned" || proved.claude?.git.kind !== "checked") {
      return { status: "refused", reason: missingOwnedReason };
    }
    if (proved.claude.git.indexStatus !== "absent" || proved.claude.git.headPresent) {
      return { status: "refused", reason: "alias-tracked-in-git" };
    }
  }

  const observedResult = yield* Effect.result(
    deps.worker.observeSetup(toWorkerSetupProof(proved), { includeClaude: observeClaude }),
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
    return { status: "refused", reason: missingOwnedReason };
  }

  // Independently prove every subtracted component from prior partial inverses is still absent on disk.
  if (
    (subtracted.claudeAlias && observation.claudeSkills.kind !== "absent") ||
    (subtracted.claude && observation.claude.kind !== "absent") ||
    (subtracted.agentsSkills && observation.agentsSkills.kind !== "absent") ||
    (subtracted.agents && observation.agents.kind !== "absent")
  ) {
    return { status: "refused", reason: "changed" };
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
      (proved.claude?.alias.kind === "case-conflict" && proved.claude.alias.scope === "parent") ||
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
      proved.claude === null ||
      proved.claude.alias.kind !== "untracked-match" ||
      !matchesSerializedIdentity(proved.claude.alias.identity, owned.ownedClaudeAlias.identity) ||
      observation.claude.kind !== "directory" ||
      !matchesSerializedIdentity(observation.claude.identity, owned.expectedParents.claude) ||
      observation.claudeSkills.kind !== "link" ||
      observation.claudeSkills.target !== SKILL_SETUP_CLAUDE_ALIAS_TARGET ||
      !matchesSerializedIdentity(observation.claudeSkills.identity, owned.ownedClaudeAlias.identity)
    ) {
      return { status: "refused", reason: missingOwnedReason };
    }
  }
  if (owned.ownedClaude !== null) {
    if (
      (proved.claude?.alias.kind === "case-conflict" && proved.claude.alias.scope === "parent") ||
      observation.claude.kind !== "directory" ||
      !matchesSerializedIdentity(observation.claude.identity, owned.ownedClaude)
    ) {
      return { status: "refused", reason: missingOwnedReason };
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
      return { status: "refused", reason: missingOwnedReason };
    }
  }
  if (owned.ownedAgents !== null) {
    if (
      observation.agents.kind !== "directory" ||
      !matchesSerializedIdentity(observation.agents.identity, owned.ownedAgents)
    ) {
      return { status: "refused", reason: missingOwnedReason };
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
    priorPartialUndoOpIds,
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
          if (
            fresh.claude.alias.kind !== "untracked-match" ||
            !matchesSerializedIdentity(fresh.claude.alias.identity, spec.identity)
          ) {
            return {
              kind: "conflict",
              reason: "ownership-removed",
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
            (fresh.claude.alias.kind === "case-conflict" &&
              fresh.claude.alias.scope === "parent") ||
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
