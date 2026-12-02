import type { EnvironmentId } from "@t3tools/contracts";
import type { LibraryContentDigest } from "@t3tools/contracts/library";
import type * as SkillOps from "@t3tools/contracts/skillOperations";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import type * as Excludes from "./GitSkillExcludes.ts";
import type { SkillMutationTarget } from "./SkillMutationTarget.ts";
import type * as Worker from "./SkillMutationWorker.ts";
import type * as Executor from "./SkillOperationExecutor.ts";
import { SkillOperationExecutorError } from "./SkillOperationObservation.ts";
import { serializeSkillIdentity, type SkillCheckoutWitness } from "./skillCheckoutWitness.ts";
import type { CopyPlan } from "./skillCopyPacket.ts";
import {
  type copyInstallStepImages,
  hasExactNeutralParentPath,
  type CopyInstallGitPlan,
  type CopyInstallStepKind,
} from "./skillCopyRecovery.ts";
import type { SkillTreeImage } from "./skillTreeObservation.ts";

type CopyInstallStepImage = ReturnType<typeof copyInstallStepImages>[number];

export interface CopyInstallStepDependencies {
  readonly targets: SkillMutationTarget["Service"];
  readonly excludes: Excludes.GitSkillExcludes["Service"];
  readonly worker: Worker.SkillMutationWorker["Service"];
}

export interface BuildCopyInstallStepsInput {
  readonly environmentId: EnvironmentId;
  readonly witness: SkillCheckoutWitness;
  readonly targetIdentity: SkillOps.SkillOperationTargetIdentity;
  readonly leaf: string;
  readonly git: CopyInstallGitPlan;
  readonly steps: ReadonlyArray<CopyInstallStepKind>;
  readonly stepImages: ReadonlyArray<CopyInstallStepImage>;
  readonly copyPlan: CopyPlan;
  readonly onPublished: (image: SkillTreeImage) => void;
}

function toExecutorError(
  reason: SkillOperationExecutorError["reason"],
  cause?: unknown,
): SkillOperationExecutorError {
  return new SkillOperationExecutorError(cause === undefined ? { reason } : { reason, cause });
}

function makeEnsureGitExcludeStep(
  deps: Pick<CopyInstallStepDependencies, "targets" | "excludes">,
  input: {
    readonly environmentId: EnvironmentId;
    readonly witness: SkillCheckoutWitness;
    readonly targetIdentity: SkillOps.SkillOperationTargetIdentity;
    readonly leaf: string;
    readonly ownedGit: Extract<CopyInstallGitPlan, { readonly kind: "owned" }>;
    readonly image: CopyInstallStepImage;
  },
): Executor.SkillOperationStep {
  return {
    preimage: input.image.preimage,
    postimage: input.image.postimage,
    undo: null,
    run: Effect.fn("skillCopySteps.ensureGitExclude")(function* (opId) {
      // R-78: re-resolve the requested destination against the sealed witness at the exclude
      // boundary before writing .git/info/exclude, matching the publish step's fresh proof.
      const freshProofResult = yield* Effect.result(
        deps.targets.proveDestinationRecovery(input.witness, input.targetIdentity, input.leaf),
      );
      if (Result.isFailure(freshProofResult)) {
        return { kind: "conflict" as const, reason: freshProofResult.failure.reason };
      }
      const freshProof = freshProofResult.success;
      if (
        freshProof.entry.kind !== "absent" ||
        !hasExactNeutralParentPath(freshProof.boundary.path, freshProof.parent.path)
      ) {
        return { kind: "conflict" as const, reason: "target-occupied" };
      }
      if (freshProof.git.kind !== "owned") {
        return { kind: "conflict" as const, reason: "wrong-checkout" };
      }

      const stageSlot = `.t3-skill-stage-${opId}`;
      const outcome = yield* deps.excludes
        .sync({
          target: freshProof,
          environmentId: input.environmentId,
          rules: {
            managedLinkLeaves: input.ownedGit.managedLinkLeaves,
            slotsInUse: true,
          },
          verifyPaths: [stageSlot],
          expectedPreimage: {
            blockPresent: input.ownedGit.initialBlockPresent,
            blockDigest: input.ownedGit.initialBlockDigest,
          },
        })
        .pipe(Effect.mapError((error) => toExecutorError("invalid-plan", error)));

      if (outcome.status === "effective") {
        if (!outcome.blockPresent || outcome.blockDigest !== input.ownedGit.expectedBlockDigest) {
          return outcome.changed
            ? { kind: "repair-required" as const, reason: "git-exclude-drift" }
            : { kind: "conflict" as const, reason: "git-exclude-changed" };
        }
        return {
          kind: "done" as const,
          receipt: {
            version: 1 as const,
            kind: "git-exclude" as const,
            blockPresent: true,
            ruleDigest: outcome.blockDigest as LibraryContentDigest,
          },
        };
      }
      if (outcome.status === "conflict") {
        return { kind: "conflict" as const, reason: "git-exclude-changed" };
      }
      if (outcome.status === "busy") {
        return { kind: "conflict" as const, reason: "git-exclude-busy" };
      }
      if (outcome.status === "ineffective") {
        return outcome.changed
          ? { kind: "repair-required" as const, reason: "git-exclude-ineffective" }
          : { kind: "conflict" as const, reason: "git-exclude-ineffective" };
      }
      if (outcome.status === "unavailable") {
        return outcome.changed
          ? { kind: "repair-required" as const, reason: "git-exclude-unavailable" }
          : { kind: "conflict" as const, reason: "git-exclude-unavailable" };
      }
      return { kind: "conflict" as const, reason: "git-exclude-unavailable" };
    }),
  };
}

function makePublishCopyStep(
  deps: CopyInstallStepDependencies,
  input: {
    readonly environmentId: EnvironmentId;
    readonly witness: SkillCheckoutWitness;
    readonly targetIdentity: SkillOps.SkillOperationTargetIdentity;
    readonly leaf: string;
    readonly git: CopyInstallGitPlan;
    readonly copyPlan: CopyPlan;
    readonly image: CopyInstallStepImage;
    readonly onPublished: (image: SkillTreeImage) => void;
  },
): Executor.SkillOperationStep {
  return {
    preimage: input.image.preimage,
    postimage: input.image.postimage,
    undo: null,
    run: Effect.fn("skillCopySteps.publishCopy")(function* (opId) {
      const freshProofResult = yield* Effect.result(
        deps.targets.proveDestinationRecovery(input.witness, input.targetIdentity, input.leaf),
      );
      if (Result.isFailure(freshProofResult)) {
        return { kind: "conflict" as const, reason: freshProofResult.failure.reason };
      }
      const freshProof = freshProofResult.success;
      if (
        freshProof.entry.kind !== "absent" ||
        !hasExactNeutralParentPath(freshProof.boundary.path, freshProof.parent.path)
      ) {
        return { kind: "conflict" as const, reason: "target-occupied" };
      }

      // R-69 / R-78: unified parent-side gate after fresh destination proof and before worker
      // dispatch on both 1-step and 2-step Copy plans; a concurrent exclude or .gitignore edit
      // after this check — through the worker queue and the stage's lifetime — is an accepted limit.
      if (input.git.kind === "owned") {
        const stageSlot = `.t3-skill-stage-${opId}`;
        const inspected = yield* deps.excludes
          .inspect({
            target: freshProof,
            environmentId: input.environmentId,
            verifyPaths: [stageSlot],
          })
          .pipe(Effect.mapError((error) => toExecutorError("invalid-plan", error)));
        if (
          inspected.status !== "ok" ||
          !inspected.blockPresent ||
          !inspected.hasReservedSlotRules ||
          inspected.blockDigest !== input.git.expectedBlockDigest ||
          inspected.verification?.status !== "effective"
        ) {
          return { kind: "conflict" as const, reason: "git-exclude-changed" };
        }
      }

      const published = yield* deps.worker.publishCopy(
        freshProof,
        { kind: "absent" },
        opId,
        input.copyPlan,
      );
      input.onPublished(published);
      return {
        kind: "done" as const,
        receipt: {
          version: 1 as const,
          kind: "tree" as const,
          identity: serializeSkillIdentity(published.identity),
          contentModeDigest: published.digest,
          descriptorDigest: published.descriptorDigest,
        },
      };
    }),
  };
}

export function buildCopyInstallSteps(
  deps: CopyInstallStepDependencies,
  input: BuildCopyInstallStepsInput,
): Effect.Effect<ReadonlyArray<Executor.SkillOperationStep>, SkillOperationExecutorError> {
  const built: Array<Executor.SkillOperationStep> = [];
  for (let index = 0; index < input.steps.length; index += 1) {
    const stepKind = input.steps[index]!;
    const image = input.stepImages[index]!;
    if (stepKind === "ensure-git-exclude") {
      if (input.git.kind !== "owned") {
        return Effect.fail(toExecutorError("invalid-plan"));
      }
      built.push(
        makeEnsureGitExcludeStep(deps, {
          environmentId: input.environmentId,
          witness: input.witness,
          targetIdentity: input.targetIdentity,
          leaf: input.leaf,
          ownedGit: input.git,
          image,
        }),
      );
      continue;
    }

    built.push(
      makePublishCopyStep(deps, {
        environmentId: input.environmentId,
        witness: input.witness,
        targetIdentity: input.targetIdentity,
        leaf: input.leaf,
        git: input.git,
        copyPlan: input.copyPlan,
        image,
        onPublished: input.onPublished,
      }),
    );
  }
  return Effect.succeed(built);
}
