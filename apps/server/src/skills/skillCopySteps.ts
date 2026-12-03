import type { EnvironmentId } from "@t3tools/contracts";
import type { LibraryContentDigest } from "@t3tools/contracts/library";
import type * as SkillOps from "@t3tools/contracts/skillOperations";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import type * as Excludes from "./GitSkillExcludes.ts";
import type { ProvedTarget, SkillMutationTarget } from "./SkillMutationTarget.ts";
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
import { COPY_REFUSAL_GUIDANCE } from "./skillCopyDecisions.ts";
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
import { planSkillExcludeEdit } from "./skillGitPaths.ts";
import type { SkillTreeImage, SkillTreeSummary } from "./skillTreeObservation.ts";

export interface CopyStepDependencies {
  readonly targets: SkillMutationTarget["Service"];
  readonly excludes: Excludes.GitSkillExcludes["Service"];
  readonly worker: Worker.SkillMutationWorker["Service"];
  readonly journal: Journal.SkillOperationJournal["Service"];
}

export type CopyStepPublishSource =
  | {
      readonly kind: "copy";
      readonly copyPlan: CopyPlan;
      readonly onPublished: (image: SkillTreeImage) => void;
    }
  | {
      readonly kind: "archive";
      readonly archiveLocator: Journal.SkillOperationUndoLocator;
      readonly expectedDescriptorDigest: LibraryContentDigest;
      readonly onPublished: (summary: SkillTreeSummary) => void;
    };

export interface BuildCopyPublishOnlyStepsInput {
  readonly environmentId: EnvironmentId;
  readonly witness: SkillCheckoutWitness;
  readonly targetIdentity: SkillOps.SkillOperationTargetIdentity;
  readonly leaf: string;
  readonly git: CopyInstallGitPlan;
  readonly steps: ReadonlyArray<CopyInstallStepKind | CopyUndoRemoveStepKind>;
  readonly stepImages: ReadonlyArray<CopyStepImagePair>;
  readonly publish: CopyStepPublishSource;
}

export interface BuildCopyQuarantineStepsInput {
  readonly environmentId: EnvironmentId;
  readonly witness: SkillCheckoutWitness;
  readonly targetIdentity: SkillOps.SkillOperationTargetIdentity;
  readonly leaf: string;
  readonly git: CopyInstallGitPlan;
  readonly beforeTree: CopyObservedTree;
  readonly stagedArchive: Journal.SkillOperationStagedArchive;
  readonly steps: ReadonlyArray<CopyUpdateStepKind | CopyRemoveStepKind | CopyUndoUpdateStepKind>;
  readonly stepImages: ReadonlyArray<CopyStepImagePair>;
  readonly publish: CopyStepPublishSource | null;
}

type ExpectedExcludeLeaf =
  | { readonly kind: "absent" }
  | { readonly kind: "owned"; readonly identity: SkillSerializedIdentity };

type ProvedRecoveryTarget = Effect.Success<
  ReturnType<SkillMutationTarget["Service"]["proveDestinationRecovery"]>
>;

function sameStringArray(left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean {
  if (left.length !== right.length) {
    return false;
  }
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) {
      return false;
    }
  }
  return true;
}

function toExecutorError(
  reason: SkillOperationExecutorError["reason"],
  cause?: unknown,
  guidance?: string,
): SkillOperationExecutorError {
  return new SkillOperationExecutorError({
    reason,
    ...(guidance === undefined ? {} : { guidance }),
    ...(cause === undefined ? {} : { cause }),
  });
}

export function copySlotPathForOp(
  kind: "stage" | "quarantine",
  opId: SkillOps.SkillOperationId,
): string {
  return kind === "stage" ? `.t3-skill-stage-${opId}` : `.t3-skill-quarantine-${opId}`;
}

export const planOwnedGitExcludesForPreview = Effect.fn("skillCopy.planOwnedGitExcludesForPreview")(
  function* (
    deps: Pick<CopyStepDependencies, "excludes">,
    input: {
      readonly proved: ProvedTarget;
      readonly environmentId: EnvironmentId;
      readonly verifyPaths: ReadonlyArray<string>;
    },
  ): Effect.fn.Return<
    | {
        readonly ok: true;
        readonly gitPlan: CopyInstallGitPlan;
        readonly needsExcludeWrite: boolean;
      }
    | {
        readonly ok: false;
        readonly reason: "git-exclude-unavailable" | "git-exclude-ineffective";
      },
    never
  > {
    if (input.proved.git.kind === "none") {
      return {
        ok: true,
        gitPlan: { kind: "none", reason: input.proved.git.reason },
        needsExcludeWrite: false,
      };
    }
    const inspectedResult = yield* Effect.result(
      deps.excludes.inspect({
        target: input.proved,
        environmentId: input.environmentId,
        verifyPaths: input.verifyPaths,
      }),
    );
    if (Result.isFailure(inspectedResult) || inspectedResult.success.status !== "ok") {
      return { ok: false, reason: "git-exclude-unavailable" };
    }
    const inspected = inspectedResult.success;
    const expectedEdit = planSkillExcludeEdit({
      existing: null,
      environmentId: input.environmentId,
      rules: { managedLinkLeaves: inspected.managedLeaves, slotsInUse: true },
    });
    if (!expectedEdit.ok || expectedEdit.blockDigest === null) {
      return { ok: false, reason: "git-exclude-unavailable" };
    }
    const expectedBlockDigest = expectedEdit.blockDigest as LibraryContentDigest;
    const needsExcludeWrite =
      !inspected.blockPresent ||
      !inspected.hasReservedSlotRules ||
      inspected.blockDigest !== expectedBlockDigest;

    if (inspected.verification?.status === "ineffective") {
      const obstruction = inspected.verification.obstruction;
      if (!needsExcludeWrite || obstruction === "tracked" || obstruction === "negated") {
        return { ok: false, reason: "git-exclude-ineffective" };
      }
    }
    return {
      ok: true,
      gitPlan: {
        kind: "owned",
        environmentId: input.environmentId,
        initialBlockPresent: inspected.blockPresent,
        initialBlockDigest: inspected.blockDigest as LibraryContentDigest | null,
        expectedBlockDigest,
        managedLinkLeaves: [...inspected.managedLeaves],
      },
      needsExcludeWrite,
    };
  },
);

export const verifyGitStateForSeal = Effect.fn("skillCopy.verifyGitStateForSeal")(function* (
  deps: Pick<CopyStepDependencies, "excludes">,
  input: {
    readonly proved: ProvedTarget;
    readonly environmentId: EnvironmentId;
    readonly git: CopyInstallGitPlan;
  },
): Effect.fn.Return<void, SkillOperationExecutorError> {
  if (input.proved.git.kind !== input.git.kind) {
    return yield* toExecutorError("changed", undefined, COPY_REFUSAL_GUIDANCE.changed);
  }
  if (input.proved.git.kind === "owned" && input.git.kind === "owned") {
    const inspected = yield* deps.excludes
      .inspect({
        target: input.proved,
        environmentId: input.environmentId,
      })
      .pipe(
        Effect.mapError((error) =>
          toExecutorError("changed", error, COPY_REFUSAL_GUIDANCE.changed),
        ),
      );
    if (
      inspected.status !== "ok" ||
      inspected.blockPresent !== input.git.initialBlockPresent ||
      inspected.blockDigest !== input.git.initialBlockDigest ||
      !sameStringArray(inspected.managedLeaves, input.git.managedLinkLeaves)
    ) {
      return yield* toExecutorError("changed", undefined, COPY_REFUSAL_GUIDANCE.changed);
    }
    return;
  }
  if (
    input.proved.git.kind === "none" &&
    input.git.kind === "none" &&
    input.proved.git.reason !== input.git.reason
  ) {
    return yield* toExecutorError("changed", undefined, COPY_REFUSAL_GUIDANCE.changed);
  }
});

// R-69 / R-78 / R-86: one shared point-of-use owned-Git exclude verification gate for every
// native slot step (quarantine, publication, discard, and repair).
export const verifyOwnedGitExcludeSlot = Effect.fn("skillCopySteps.verifyOwnedGitExcludeSlot")(
  function* (
    deps: Pick<CopyStepDependencies, "excludes">,
    input: {
      readonly environmentId: EnvironmentId;
      readonly git: CopyInstallGitPlan;
      readonly freshProof: ProvedRecoveryTarget;
      readonly slotKind: "stage" | "quarantine";
      readonly opId: SkillOps.SkillOperationId;
    },
  ) {
    if (input.git.kind !== "owned") {
      return null;
    }
    if (input.freshProof.git.kind !== "owned") {
      return { kind: "conflict" as const, reason: "wrong-checkout" };
    }
    const inspected = yield* deps.excludes
      .inspect({
        target: input.freshProof,
        environmentId: input.environmentId,
        verifyPaths: [copySlotPathForOp(input.slotKind, input.opId)],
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
    return null;
  },
);

export function makeEnsureGitExcludeStep(
  deps: Pick<CopyStepDependencies, "targets" | "excludes">,
  input: {
    readonly environmentId: EnvironmentId;
    readonly witness: SkillCheckoutWitness;
    readonly targetIdentity: SkillOps.SkillOperationTargetIdentity;
    readonly leaf: string;
    readonly ownedGit: Extract<CopyInstallGitPlan, { readonly kind: "owned" }>;
    readonly expectedLeaf: ExpectedExcludeLeaf;
    readonly slotKinds: ReadonlyArray<"stage" | "quarantine">;
    readonly verifyPathsForOp?: (opId: SkillOps.SkillOperationId) => ReadonlyArray<string>;
    readonly forRepair?: boolean;
    readonly image: CopyStepImagePair;
  },
): Executor.SkillOperationStep {
  return {
    preimage: input.image.preimage,
    postimage: input.image.postimage,
    undo: null,
    run: Effect.fn("skillCopySteps.ensureGitExclude")(function* (opId) {
      // R-78: re-resolve the destination against the sealed witness at the exclude boundary
      // before writing .git/info/exclude. Forward operations keep strict requested-destination
      // binding; repair steps use proveDestinationRecoveryOrGone (project registers its root).
      let freshProof: ProvedTarget;
      if (input.forRepair === true) {
        const repairProofResult = yield* Effect.result(
          deps.targets.proveDestinationRecoveryOrGone(
            input.witness,
            input.targetIdentity,
            input.leaf,
          ),
        );
        if (Result.isFailure(repairProofResult)) {
          return { kind: "conflict" as const, reason: repairProofResult.failure.reason };
        }
        if (repairProofResult.success.kind !== "present") {
          return {
            kind: "conflict" as const,
            reason:
              repairProofResult.success.kind === "verified-gone"
                ? "checkout-gone"
                : "checkout-unregistered",
          };
        }
        freshProof = repairProofResult.success.target;
      } else {
        const freshProofResult = yield* Effect.result(
          deps.targets.proveDestinationRecovery(input.witness, input.targetIdentity, input.leaf),
        );
        if (Result.isFailure(freshProofResult)) {
          return { kind: "conflict" as const, reason: freshProofResult.failure.reason };
        }
        freshProof = freshProofResult.success;
      }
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

      const verifyPaths = input.verifyPathsForOp
        ? input.verifyPathsForOp(opId)
        : input.slotKinds.map((kind) => copySlotPathForOp(kind, opId));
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

      const excludeFailure = yield* verifyOwnedGitExcludeSlot(deps, {
        environmentId: input.environmentId,
        git: input.git,
        freshProof,
        slotKind: "quarantine",
        opId,
      });
      if (excludeFailure !== null) {
        return excludeFailure;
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

function makePublishStep(
  deps: CopyStepDependencies,
  input: {
    readonly environmentId: EnvironmentId;
    readonly witness: SkillCheckoutWitness;
    readonly targetIdentity: SkillOps.SkillOperationTargetIdentity;
    readonly leaf: string;
    readonly git: CopyInstallGitPlan;
    readonly publish: CopyStepPublishSource;
    readonly image: CopyStepImagePair;
  },
): Executor.SkillOperationStep {
  return {
    preimage: input.image.preimage,
    postimage: input.image.postimage,
    undo: null,
    run: Effect.fn("skillCopySteps.publish")(function* (opId) {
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

      const excludeFailure = yield* verifyOwnedGitExcludeSlot(deps, {
        environmentId: input.environmentId,
        git: input.git,
        freshProof,
        slotKind: "stage",
        opId,
      });
      if (excludeFailure !== null) {
        return excludeFailure;
      }

      if (input.publish.kind === "copy") {
        const published = yield* deps.worker.publishCopy(
          freshProof,
          { kind: "absent" },
          opId,
          input.publish.copyPlan,
        );
        input.publish.onPublished(published);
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
      }

      const published = yield* deps.worker.publishArchive(
        freshProof,
        { kind: "absent" },
        opId,
        input.publish.archiveLocator,
      );
      if (published.descriptorDigest !== input.publish.expectedDescriptorDigest) {
        return { kind: "repair-required" as const, reason: "archive-descriptor-mismatch" };
      }
      input.publish.onPublished(published);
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
      // R-85 sharpened: resolve the operation's own adopted archive locator FIRST, then prove the
      // checkout and run the fresh owned-Git exclude gate as the parent's last act immediately
      // before dispatching discard (which verifies the archive off-loop before native deletion).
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

      const excludeFailure = yield* verifyOwnedGitExcludeSlot(deps, {
        environmentId: input.environmentId,
        git: input.git,
        freshProof,
        slotKind: "quarantine",
        opId,
      });
      if (excludeFailure !== null) {
        return excludeFailure;
      }

      const discarded = yield* deps.worker.dispatch({
        op: "discard",
        proof: freshProof,
        expected: {
          identity: parseSkillIdentity(input.beforeTree.identity),
          digest: input.beforeTree.digest,
        },
        operationId: opId,
        archive: locator,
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

export function buildCopyPublishOnlySteps(
  deps: CopyStepDependencies,
  input: BuildCopyPublishOnlyStepsInput,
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
    const expectedPublishKind = stepKind === "publish-copy" ? "copy" : "archive";
    if (input.publish.kind !== expectedPublishKind) {
      return Effect.fail(toExecutorError("invalid-plan"));
    }
    built.push(
      makePublishStep(deps, {
        environmentId: input.environmentId,
        witness: input.witness,
        targetIdentity: input.targetIdentity,
        leaf: input.leaf,
        git: input.git,
        publish: input.publish,
        image,
      }),
    );
  }
  return Effect.succeed(built);
}

export function buildCopyQuarantineSteps(
  deps: CopyStepDependencies,
  input: BuildCopyQuarantineStepsInput,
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
          slotKinds: input.publish === null ? ["quarantine"] : ["quarantine", "stage"],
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
    if (stepKind === "publish-copy" || stepKind === "publish-archive") {
      const expectedPublishKind = stepKind === "publish-copy" ? "copy" : "archive";
      if (input.publish === null || input.publish.kind !== expectedPublishKind) {
        return Effect.fail(toExecutorError("invalid-plan"));
      }
      built.push(
        makePublishStep(deps, {
          environmentId: input.environmentId,
          witness: input.witness,
          targetIdentity: input.targetIdentity,
          leaf: input.leaf,
          git: input.git,
          publish: input.publish,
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
