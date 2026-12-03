import type { EnvironmentId } from "@t3tools/contracts";
import type { LibraryContentDigest } from "@t3tools/contracts/library";
import type * as SkillOps from "@t3tools/contracts/skillOperations";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import type * as Excludes from "./GitSkillExcludes.ts";
import type { SkillMutationTarget } from "./SkillMutationTarget.ts";
import type * as Worker from "./SkillMutationWorker.ts";
import type * as Executor from "./SkillOperationExecutor.ts";
import type * as Journal from "./SkillOperationJournal.ts";
import { SkillOperationExecutorError } from "./SkillOperationObservation.ts";
import {
  matchesSerializedSkillIdentity,
  parseSkillIdentity,
  serializeSkillIdentity,
  type SkillCheckoutWitness,
  type SkillSerializedIdentity,
} from "./skillCheckoutWitness.ts";
import type { CopyPlan } from "./skillCopyPacket.ts";
import {
  hasExactNeutralParentPath,
  type CopyInstallGitPlan,
  type CopyInstallStepKind,
  type CopyObservedTree,
  type CopyRemoveStepKind,
  type CopyStepImagePair,
  type CopyUndoRemoveStepKind,
  type CopyUndoUpdateStepKind,
  type CopyUpdateStepKind,
} from "./skillCopyRecovery.ts";
import type { SkillTreeImage, SkillTreeSummary } from "./skillTreeObservation.ts";

export interface CopyStepDependencies {
  readonly targets: SkillMutationTarget["Service"];
  readonly excludes: Excludes.GitSkillExcludes["Service"];
  readonly worker: Worker.SkillMutationWorker["Service"];
  readonly journal: Journal.SkillOperationJournal["Service"];
}

export interface BuildCopyInstallStepsInput {
  readonly environmentId: EnvironmentId;
  readonly witness: SkillCheckoutWitness;
  readonly targetIdentity: SkillOps.SkillOperationTargetIdentity;
  readonly leaf: string;
  readonly git: CopyInstallGitPlan;
  readonly steps: ReadonlyArray<CopyInstallStepKind>;
  readonly stepImages: ReadonlyArray<CopyStepImagePair>;
  readonly copyPlan: CopyPlan;
  readonly onPublished: (image: SkillTreeImage) => void;
}

export interface BuildCopyUpdateStepsInput {
  readonly environmentId: EnvironmentId;
  readonly witness: SkillCheckoutWitness;
  readonly targetIdentity: SkillOps.SkillOperationTargetIdentity;
  readonly leaf: string;
  readonly git: CopyInstallGitPlan;
  readonly beforeTree: CopyObservedTree;
  readonly stagedArchive: Journal.SkillOperationStagedArchive;
  readonly steps: ReadonlyArray<CopyUpdateStepKind>;
  readonly stepImages: ReadonlyArray<CopyStepImagePair>;
  readonly copyPlan: CopyPlan;
  readonly onPublished: (image: SkillTreeImage) => void;
}

export interface BuildCopyRemoveStepsInput {
  readonly environmentId: EnvironmentId;
  readonly witness: SkillCheckoutWitness;
  readonly targetIdentity: SkillOps.SkillOperationTargetIdentity;
  readonly leaf: string;
  readonly git: CopyInstallGitPlan;
  readonly beforeTree: CopyObservedTree;
  readonly stagedArchive: Journal.SkillOperationStagedArchive;
  readonly steps: ReadonlyArray<CopyRemoveStepKind>;
  readonly stepImages: ReadonlyArray<CopyStepImagePair>;
}

export interface BuildCopyUndoUpdateStepsInput {
  readonly environmentId: EnvironmentId;
  readonly witness: SkillCheckoutWitness;
  readonly targetIdentity: SkillOps.SkillOperationTargetIdentity;
  readonly leaf: string;
  readonly git: CopyInstallGitPlan;
  readonly beforeTree: CopyObservedTree;
  readonly stagedArchive: Journal.SkillOperationStagedArchive;
  readonly archiveLocator: Journal.SkillOperationUndoLocator;
  readonly expectedArchiveDescriptorDigest: LibraryContentDigest;
  readonly steps: ReadonlyArray<CopyUndoUpdateStepKind>;
  readonly stepImages: ReadonlyArray<CopyStepImagePair>;
  readonly onPublished: (summary: SkillTreeSummary) => void;
}

export interface BuildCopyUndoRemoveStepsInput {
  readonly environmentId: EnvironmentId;
  readonly witness: SkillCheckoutWitness;
  readonly targetIdentity: SkillOps.SkillOperationTargetIdentity;
  readonly leaf: string;
  readonly git: CopyInstallGitPlan;
  readonly archiveLocator: Journal.SkillOperationUndoLocator;
  readonly expectedArchiveDescriptorDigest: LibraryContentDigest;
  readonly steps: ReadonlyArray<CopyUndoRemoveStepKind>;
  readonly stepImages: ReadonlyArray<CopyStepImagePair>;
  readonly onPublished: (summary: SkillTreeSummary) => void;
}

type ExpectedExcludeLeaf =
  | { readonly kind: "absent" }
  | { readonly kind: "owned"; readonly identity: SkillSerializedIdentity };

function toExecutorError(
  reason: SkillOperationExecutorError["reason"],
  cause?: unknown,
): SkillOperationExecutorError {
  return new SkillOperationExecutorError(cause === undefined ? { reason } : { reason, cause });
}

function slotPathForOp(kind: "stage" | "quarantine", opId: SkillOps.SkillOperationId): string {
  return kind === "stage" ? `.t3-skill-stage-${opId}` : `.t3-skill-quarantine-${opId}`;
}

function makeEnsureGitExcludeStep(
  deps: Pick<CopyStepDependencies, "targets" | "excludes">,
  input: {
    readonly environmentId: EnvironmentId;
    readonly witness: SkillCheckoutWitness;
    readonly targetIdentity: SkillOps.SkillOperationTargetIdentity;
    readonly leaf: string;
    readonly ownedGit: Extract<CopyInstallGitPlan, { readonly kind: "owned" }>;
    readonly expectedLeaf: ExpectedExcludeLeaf;
    readonly slotKinds: ReadonlyArray<"stage" | "quarantine">;
    readonly image: CopyStepImagePair;
  },
): Executor.SkillOperationStep {
  return {
    preimage: input.image.preimage,
    postimage: input.image.postimage,
    undo: null,
    run: Effect.fn("skillCopySteps.ensureGitExclude")(function* (opId) {
      // R-78: re-resolve the requested destination against the sealed witness at the exclude
      // boundary before writing .git/info/exclude, matching every native step's fresh proof.
      const freshProofResult = yield* Effect.result(
        deps.targets.proveDestinationRecovery(input.witness, input.targetIdentity, input.leaf),
      );
      if (Result.isFailure(freshProofResult)) {
        return { kind: "conflict" as const, reason: freshProofResult.failure.reason };
      }
      const freshProof = freshProofResult.success;
      if (!hasExactNeutralParentPath(freshProof.boundary.path, freshProof.parent.path)) {
        return { kind: "conflict" as const, reason: "alternate-parent" };
      }
      if (input.expectedLeaf.kind === "absent") {
        if (freshProof.entry.kind !== "absent") {
          return { kind: "conflict" as const, reason: "target-occupied" };
        }
      } else if (
        freshProof.leaf !== input.leaf ||
        freshProof.entry.kind !== "present" ||
        freshProof.entry.type !== "Directory" ||
        !matchesSerializedSkillIdentity(freshProof.entry.identity, input.expectedLeaf.identity)
      ) {
        return { kind: "conflict" as const, reason: "changed" };
      }
      if (freshProof.git.kind !== "owned") {
        return { kind: "conflict" as const, reason: "wrong-checkout" };
      }

      const verifyPaths = input.slotKinds.map((kind) => slotPathForOp(kind, opId));
      const outcome = yield* deps.excludes
        .sync({
          target: freshProof,
          environmentId: input.environmentId,
          rules: {
            managedLinkLeaves: input.ownedGit.managedLinkLeaves,
            slotsInUse: true,
          },
          verifyPaths,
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

function makeQuarantineCopyStep(
  deps: CopyStepDependencies,
  input: {
    readonly environmentId: EnvironmentId;
    readonly witness: SkillCheckoutWitness;
    readonly targetIdentity: SkillOps.SkillOperationTargetIdentity;
    readonly leaf: string;
    readonly git: CopyInstallGitPlan;
    readonly beforeTree: CopyObservedTree;
    readonly stagedArchive: Journal.SkillOperationStagedArchive;
    readonly image: CopyStepImagePair;
  },
): Executor.SkillOperationStep {
  return {
    preimage: input.image.preimage,
    postimage: input.image.postimage,
    undo: input.stagedArchive,
    run: Effect.fn("skillCopySteps.quarantineCopy")(function* (opId) {
      const freshProofResult = yield* Effect.result(
        deps.targets.proveDestinationRecovery(input.witness, input.targetIdentity, input.leaf),
      );
      if (Result.isFailure(freshProofResult)) {
        return { kind: "conflict" as const, reason: freshProofResult.failure.reason };
      }
      const freshProof = freshProofResult.success;
      if (
        !hasExactNeutralParentPath(freshProof.boundary.path, freshProof.parent.path) ||
        freshProof.leaf !== input.leaf ||
        freshProof.entry.kind !== "present" ||
        freshProof.entry.type !== "Directory" ||
        !matchesSerializedSkillIdentity(freshProof.entry.identity, input.beforeTree.identity)
      ) {
        return { kind: "conflict" as const, reason: "changed" };
      }

      if (input.git.kind === "owned") {
        if (freshProof.git.kind !== "owned") {
          return { kind: "conflict" as const, reason: "wrong-checkout" };
        }
        const quarantineSlot = slotPathForOp("quarantine", opId);
        const inspected = yield* deps.excludes
          .inspect({
            target: freshProof,
            environmentId: input.environmentId,
            verifyPaths: [quarantineSlot],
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

      const quarantined = yield* deps.worker.quarantine(
        freshProof,
        {
          identity: parseSkillIdentity(input.beforeTree.identity),
          digest: input.beforeTree.digest,
        },
        opId,
      );
      if (
        !matchesSerializedSkillIdentity(quarantined.identity, input.beforeTree.identity) ||
        quarantined.digest !== input.beforeTree.digest ||
        quarantined.descriptorDigest !== input.beforeTree.descriptorDigest
      ) {
        return { kind: "repair-required" as const, reason: "quarantine-mismatch" };
      }
      return {
        kind: "done" as const,
        receipt: {
          version: 1 as const,
          kind: "tree" as const,
          identity: serializeSkillIdentity(quarantined.identity),
          contentModeDigest: quarantined.digest,
          descriptorDigest: quarantined.descriptorDigest,
        },
      };
    }),
  };
}

function makePublishCopyStep(
  deps: CopyStepDependencies,
  input: {
    readonly environmentId: EnvironmentId;
    readonly witness: SkillCheckoutWitness;
    readonly targetIdentity: SkillOps.SkillOperationTargetIdentity;
    readonly leaf: string;
    readonly git: CopyInstallGitPlan;
    readonly copyPlan: CopyPlan;
    readonly image: CopyStepImagePair;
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
      // dispatch; a concurrent exclude or .gitignore edit after this check is an accepted limit.
      if (input.git.kind === "owned") {
        const stageSlot = slotPathForOp("stage", opId);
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

function makePublishArchiveStep(
  deps: CopyStepDependencies,
  input: {
    readonly environmentId: EnvironmentId;
    readonly witness: SkillCheckoutWitness;
    readonly targetIdentity: SkillOps.SkillOperationTargetIdentity;
    readonly leaf: string;
    readonly git: CopyInstallGitPlan;
    readonly archiveLocator: Journal.SkillOperationUndoLocator;
    readonly expectedDescriptorDigest: LibraryContentDigest;
    readonly image: CopyStepImagePair;
    readonly onPublished: (summary: SkillTreeSummary) => void;
  },
): Executor.SkillOperationStep {
  return {
    preimage: input.image.preimage,
    postimage: input.image.postimage,
    undo: null,
    run: Effect.fn("skillCopySteps.publishArchive")(function* (opId) {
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

      if (input.git.kind === "owned") {
        const stageSlot = slotPathForOp("stage", opId);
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

      const published = yield* deps.worker.publishArchive(
        freshProof,
        { kind: "absent" },
        opId,
        input.archiveLocator,
      );
      if (published.descriptorDigest !== input.expectedDescriptorDigest) {
        return { kind: "repair-required" as const, reason: "archive-descriptor-mismatch" };
      }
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

function makeDiscardQuarantineStep(
  deps: CopyStepDependencies,
  input: {
    readonly environmentId: EnvironmentId;
    readonly witness: SkillCheckoutWitness;
    readonly targetIdentity: SkillOps.SkillOperationTargetIdentity;
    readonly leaf: string;
    readonly git: CopyInstallGitPlan;
    readonly beforeTree: CopyObservedTree;
    readonly quarantineOrdinal: number;
    readonly stagedArchive: Journal.SkillOperationStagedArchive;
    readonly image: CopyStepImagePair;
  },
): Executor.SkillOperationStep {
  return {
    preimage: input.image.preimage,
    postimage: input.image.postimage,
    undo: null,
    run: Effect.fn("skillCopySteps.discardQuarantine")(function* (opId) {
      const freshProofResult = yield* Effect.result(
        deps.targets.proveDestinationRecovery(input.witness, input.targetIdentity, input.leaf),
      );
      if (Result.isFailure(freshProofResult)) {
        return { kind: "conflict" as const, reason: freshProofResult.failure.reason };
      }
      const freshProof = freshProofResult.success;
      if (!hasExactNeutralParentPath(freshProof.boundary.path, freshProof.parent.path)) {
        return { kind: "conflict" as const, reason: "alternate-parent" };
      }

      // R-86 / R-69: verify the owned-Git exclude block for the concrete quarantine slot
      // at discard time rather than assuming an earlier ordinal's proof still holds.
      if (input.git.kind === "owned") {
        if (freshProof.git.kind !== "owned") {
          return { kind: "conflict" as const, reason: "wrong-checkout" };
        }
        const quarantineSlot = slotPathForOp("quarantine", opId);
        const inspected = yield* deps.excludes
          .inspect({
            target: freshProof,
            environmentId: input.environmentId,
            verifyPaths: [quarantineSlot],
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

      // R-85: resolve and verify the operation's own adopted archive off-loop immediately before
      // discard so missing, unreadable, or unverifiable saved bytes leave quarantine intact.
      const locatedResult = yield* Effect.result(
        deps.journal.locateUndo(opId, "filesystem", "continuation"),
      );
      if (Result.isFailure(locatedResult)) {
        return { kind: "repair-required" as const, reason: "undo-unavailable" };
      }
      const locator = locatedResult.success.locators[input.quarantineOrdinal];
      if (
        locator === null ||
        locator === undefined ||
        locator.byteLength !== input.stagedArchive.byteLength ||
        locator.sha256 !== input.stagedArchive.sha256
      ) {
        return { kind: "repair-required" as const, reason: "undo-unavailable" };
      }
      const verifiedResult = yield* Effect.result(deps.worker.verifyArchive(locator));
      if (
        Result.isFailure(verifiedResult) ||
        !verifiedResult.success.ok ||
        verifiedResult.success.byteLength !== locator.byteLength ||
        verifiedResult.success.sha256 !== locator.sha256
      ) {
        return { kind: "repair-required" as const, reason: "undo-unavailable" };
      }

      const discarded = yield* deps.worker.dispatch({
        op: "discard",
        proof: freshProof,
        expected: {
          identity: parseSkillIdentity(input.beforeTree.identity),
          digest: input.beforeTree.digest,
        },
        operationId: opId,
      });
      if (!("kind" in discarded) || discarded.kind !== "absent") {
        return { kind: "repair-required" as const, reason: "discard-mismatch" };
      }
      return {
        kind: "done" as const,
        receipt: {
          version: 1 as const,
          kind: "absent" as const,
        },
      };
    }),
  };
}

export function buildCopyInstallSteps(
  deps: CopyStepDependencies,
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
          expectedLeaf: { kind: "absent" },
          slotKinds: ["stage"],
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

export function buildCopyUpdateSteps(
  deps: CopyStepDependencies,
  input: BuildCopyUpdateStepsInput,
): Effect.Effect<ReadonlyArray<Executor.SkillOperationStep>, SkillOperationExecutorError> {
  const quarantineOrdinal = input.steps.indexOf("quarantine-copy");
  if (quarantineOrdinal < 0) {
    return Effect.fail(toExecutorError("invalid-plan"));
  }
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
          expectedLeaf: { kind: "owned", identity: input.beforeTree.identity },
          slotKinds: ["quarantine", "stage"],
          image,
        }),
      );
      continue;
    }
    if (stepKind === "quarantine-copy") {
      built.push(
        makeQuarantineCopyStep(deps, {
          environmentId: input.environmentId,
          witness: input.witness,
          targetIdentity: input.targetIdentity,
          leaf: input.leaf,
          git: input.git,
          beforeTree: input.beforeTree,
          stagedArchive: input.stagedArchive,
          image,
        }),
      );
      continue;
    }
    if (stepKind === "publish-copy") {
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
      continue;
    }
    built.push(
      makeDiscardQuarantineStep(deps, {
        environmentId: input.environmentId,
        witness: input.witness,
        targetIdentity: input.targetIdentity,
        leaf: input.leaf,
        git: input.git,
        beforeTree: input.beforeTree,
        quarantineOrdinal,
        stagedArchive: input.stagedArchive,
        image,
      }),
    );
  }
  return Effect.succeed(built);
}

export function buildCopyRemoveSteps(
  deps: CopyStepDependencies,
  input: BuildCopyRemoveStepsInput,
): Effect.Effect<ReadonlyArray<Executor.SkillOperationStep>, SkillOperationExecutorError> {
  const quarantineOrdinal = input.steps.indexOf("quarantine-copy");
  if (quarantineOrdinal < 0) {
    return Effect.fail(toExecutorError("invalid-plan"));
  }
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
          expectedLeaf: { kind: "owned", identity: input.beforeTree.identity },
          slotKinds: ["quarantine"],
          image,
        }),
      );
      continue;
    }
    if (stepKind === "quarantine-copy") {
      built.push(
        makeQuarantineCopyStep(deps, {
          environmentId: input.environmentId,
          witness: input.witness,
          targetIdentity: input.targetIdentity,
          leaf: input.leaf,
          git: input.git,
          beforeTree: input.beforeTree,
          stagedArchive: input.stagedArchive,
          image,
        }),
      );
      continue;
    }
    built.push(
      makeDiscardQuarantineStep(deps, {
        environmentId: input.environmentId,
        witness: input.witness,
        targetIdentity: input.targetIdentity,
        leaf: input.leaf,
        git: input.git,
        beforeTree: input.beforeTree,
        quarantineOrdinal,
        stagedArchive: input.stagedArchive,
        image,
      }),
    );
  }
  return Effect.succeed(built);
}

export function buildCopyUndoUpdateSteps(
  deps: CopyStepDependencies,
  input: BuildCopyUndoUpdateStepsInput,
): Effect.Effect<ReadonlyArray<Executor.SkillOperationStep>, SkillOperationExecutorError> {
  const quarantineOrdinal = input.steps.indexOf("quarantine-copy");
  if (quarantineOrdinal < 0) {
    return Effect.fail(toExecutorError("invalid-plan"));
  }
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
          expectedLeaf: { kind: "owned", identity: input.beforeTree.identity },
          slotKinds: ["quarantine", "stage"],
          image,
        }),
      );
      continue;
    }
    if (stepKind === "quarantine-copy") {
      built.push(
        makeQuarantineCopyStep(deps, {
          environmentId: input.environmentId,
          witness: input.witness,
          targetIdentity: input.targetIdentity,
          leaf: input.leaf,
          git: input.git,
          beforeTree: input.beforeTree,
          stagedArchive: input.stagedArchive,
          image,
        }),
      );
      continue;
    }
    if (stepKind === "publish-archive") {
      built.push(
        makePublishArchiveStep(deps, {
          environmentId: input.environmentId,
          witness: input.witness,
          targetIdentity: input.targetIdentity,
          leaf: input.leaf,
          git: input.git,
          archiveLocator: input.archiveLocator,
          expectedDescriptorDigest: input.expectedArchiveDescriptorDigest,
          image,
          onPublished: input.onPublished,
        }),
      );
      continue;
    }
    built.push(
      makeDiscardQuarantineStep(deps, {
        environmentId: input.environmentId,
        witness: input.witness,
        targetIdentity: input.targetIdentity,
        leaf: input.leaf,
        git: input.git,
        beforeTree: input.beforeTree,
        quarantineOrdinal,
        stagedArchive: input.stagedArchive,
        image,
      }),
    );
  }
  return Effect.succeed(built);
}

export function buildCopyUndoRemoveSteps(
  deps: CopyStepDependencies,
  input: BuildCopyUndoRemoveStepsInput,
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
          expectedLeaf: { kind: "absent" },
          slotKinds: ["stage"],
          image,
        }),
      );
      continue;
    }
    built.push(
      makePublishArchiveStep(deps, {
        environmentId: input.environmentId,
        witness: input.witness,
        targetIdentity: input.targetIdentity,
        leaf: input.leaf,
        git: input.git,
        archiveLocator: input.archiveLocator,
        expectedDescriptorDigest: input.expectedArchiveDescriptorDigest,
        image,
        onPublished: input.onPublished,
      }),
    );
  }
  return Effect.succeed(built);
}
