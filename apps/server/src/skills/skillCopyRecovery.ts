// @effect-diagnostics-next-line nodeBuiltinImport:off -- Domain-separated SHA-256 digests for Copy plans and step images.
import * as NodeCrypto from "node:crypto";

import { EnvironmentId } from "@t3tools/contracts";
import {
  LibraryComponentId,
  LibraryContentDigest,
  LibraryPackageId,
  LibraryRevisionId,
} from "@t3tools/contracts/library";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as Excludes from "./GitSkillExcludes.ts";
import * as Target from "./SkillMutationTarget.ts";
import * as Worker from "./SkillMutationWorker.ts";
import type * as Journal from "./SkillOperationJournal.ts";
import type {
  SkillOperationObserver,
  SkillOperationWorkerProof,
} from "./SkillOperationObservation.ts";
import { SkillPlacementStore } from "./SkillPlacementStore.ts";
import {
  SKILL_WITNESS_STRICT_SCHEMA,
  SkillCheckoutWitnessSchema,
  matchesSerializedSkillIdentity,
} from "./skillCheckoutWitness.ts";

export const COPY_STRICT_SCHEMA = SKILL_WITNESS_STRICT_SCHEMA;
const SAFE_REASON_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u;
const RESERVED_SLOT_LEAF_PATTERN = /^\.t3-skill-(?:stage|quarantine|swap)-/u;

export const CopyInstallStepKindSchema = Schema.Literals(["ensure-git-exclude", "publish-copy"]);
export type CopyInstallStepKind = typeof CopyInstallStepKindSchema.Type;

export const CopyInstallGitPlanSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("none"),
    reason: Schema.Literals(["environment", "no-repository", "task-folder"]),
  }),
  Schema.Struct({
    kind: Schema.Literal("owned"),
    environmentId: EnvironmentId,
    initialBlockPresent: Schema.Boolean,
    initialBlockDigest: Schema.NullOr(LibraryContentDigest),
    expectedBlockDigest: LibraryContentDigest,
    managedLinkLeaves: Schema.Array(Schema.String).check(Schema.isMaxLength(512)),
  }),
]);
export type CopyInstallGitPlan = typeof CopyInstallGitPlanSchema.Type;

export const CopyInstallPersistedPlanSchema = Schema.Struct({
  copyVersion: Schema.Literal(1),
  mode: Schema.Literal("install-copy"),
  witness: SkillCheckoutWitnessSchema,
  leaf: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255)),
  packageId: LibraryPackageId,
  revisionId: LibraryRevisionId,
  componentId: LibraryComponentId,
  provenanceKind: Schema.Literals(["frontmatter", "db-only"]),
  portableDigest: Schema.NullOr(Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u))),
  descriptorDigest: LibraryContentDigest,
  fileCount: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 512 })),
  totalBytes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 32 * 1024 * 1024 })),
  git: CopyInstallGitPlanSchema,
  steps: Schema.Array(CopyInstallStepKindSchema).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(2),
  ),
});
export type CopyInstallPersistedPlan = typeof CopyInstallPersistedPlanSchema.Type;

const decodeCopyInstallPlanUnknown = Schema.decodeUnknownOption(CopyInstallPersistedPlanSchema);

function decodeCopyInstallPlan(value: unknown): Option.Option<CopyInstallPersistedPlan> {
  return decodeCopyInstallPlanUnknown(value, COPY_STRICT_SCHEMA);
}

export function copySha256Hex(input: string): string {
  return NodeCrypto.createHash("sha256").update(input, "utf8").digest("hex");
}

export function isReservedSkillLeafName(leaf: string): boolean {
  const folded = leaf.toLowerCase();
  return folded === ".git" || RESERVED_SLOT_LEAF_PATTERN.test(folded);
}

export function hasExactNeutralParentPath(boundaryPath: string, parentPath: string): boolean {
  return parentPath === `${boundaryPath}/.agents/skills`;
}

function sanitizeFinishReason(reason?: string): string | undefined {
  if (reason === undefined) {
    return undefined;
  }
  return SAFE_REASON_PATTERN.test(reason) ? reason : undefined;
}

function isValidStepSequence(plan: CopyInstallPersistedPlan): boolean {
  if (plan.steps.length === 1) {
    return plan.steps[0] === "publish-copy";
  }
  return (
    plan.steps.length === 2 &&
    plan.steps[0] === "ensure-git-exclude" &&
    plan.steps[1] === "publish-copy" &&
    plan.git.kind === "owned" &&
    plan.witness.git.kind === "owned"
  );
}

function copyStepImage(phase: "preimage" | "postimage", payload: unknown): string {
  return copySha256Hex(`t3-skill-copy-install:v1\0${phase}\0${JSON.stringify(payload)}`);
}

export function copyInstallStepImages(
  plan: CopyInstallPersistedPlan,
): ReadonlyArray<{ readonly preimage: string; readonly postimage: string }> {
  return plan.steps.map((step) => {
    if (step === "ensure-git-exclude") {
      if (plan.git.kind !== "owned" || plan.witness.git.kind !== "owned") {
        throw new Error("ensure-git-exclude step requires owned Git plan.");
      }
      return {
        preimage: copyStepImage("preimage", {
          step,
          boundary: plan.witness.boundaryIdentity,
          commonDir: plan.witness.git.commonDirIdentity,
          gitDir: plan.witness.git.gitDirIdentity,
          blockPresent: plan.git.initialBlockPresent,
          blockDigest: plan.git.initialBlockDigest,
        }),
        postimage: copyStepImage("postimage", {
          step,
          boundary: plan.witness.boundaryIdentity,
          commonDir: plan.witness.git.commonDirIdentity,
          gitDir: plan.witness.git.gitDirIdentity,
          blockPresent: true,
          blockDigest: plan.git.expectedBlockDigest,
        }),
      };
    }
    return {
      preimage: copyStepImage("preimage", {
        step,
        boundary: plan.witness.boundaryIdentity,
        parents: plan.witness.parentIdentities,
        leaf: plan.leaf,
        leafState: "absent",
        descriptorDigest: plan.descriptorDigest,
      }),
      postimage: copyStepImage("postimage", {
        step,
        boundary: plan.witness.boundaryIdentity,
        parents: plan.witness.parentIdentities,
        leaf: plan.leaf,
        leafState: "present",
        descriptorDigest: plan.descriptorDigest,
      }),
    };
  });
}

function isProvedTarget(proof: SkillOperationWorkerProof): proof is Target.ProvedTarget {
  return "rootKind" in proof;
}

export function makeCopyInstallObserver(deps: {
  readonly targets: Target.SkillMutationTarget["Service"];
  readonly excludes: Excludes.GitSkillExcludes["Service"];
  readonly worker: Worker.SkillMutationWorker["Service"];
  readonly placementStore?: SkillPlacementStore["Service"];
  /** Startup mode rejects a pending op whose final step is marked done without a persisted placement row. */
  readonly requirePersistedPlacementOnComplete?: boolean;
}): SkillOperationObserver {
  const proveTargets: SkillOperationObserver["proveTargets"] = Effect.fn(
    "skillCopy.observer.proveTargets",
  )(function* (operation, rawPlan) {
    const decoded = decodeCopyInstallPlan(rawPlan);
    if (Option.isNone(decoded)) {
      return null;
    }
    const plan = decoded.value;
    if (!isValidStepSequence(plan) || operation.steps.length !== plan.steps.length) {
      return null;
    }
    const proved = yield* deps.targets.proveDestinationRecovery(
      plan.witness,
      operation.targetIdentity,
      plan.leaf,
    );
    if (!hasExactNeutralParentPath(proved.boundary.path, proved.parent.path)) {
      return null;
    }
    return [proved];
  });

  const observeSteps: SkillOperationObserver["observeSteps"] = Effect.fn(
    "skillCopy.observer.observeSteps",
  )(function* (operation, targets, rawPlan) {
    const decoded = decodeCopyInstallPlan(rawPlan);
    if (Option.isNone(decoded)) {
      return null;
    }
    const plan = decoded.value;
    if (!isValidStepSequence(plan) || operation.steps.length !== plan.steps.length) {
      return null;
    }
    const target = targets[0];
    if (targets.length !== 1 || target === undefined || !isProvedTarget(target)) {
      return null;
    }

    const expectedImages = copyInstallStepImages(plan);
    const observed: Array<string | null> = [];

    for (let ordinal = 0; ordinal < plan.steps.length; ordinal += 1) {
      const stepKind = plan.steps[ordinal]!;
      const stepRecord = operation.steps[ordinal]!;
      const stepImage = expectedImages[ordinal]!;

      if (stepKind === "ensure-git-exclude") {
        if (plan.git.kind !== "owned") {
          return null;
        }
        const inspected = yield* deps.excludes
          .inspect({
            target,
            environmentId: plan.git.environmentId,
          })
          .pipe(Effect.result);
        if (Result.isFailure(inspected) || inspected.success.status !== "ok") {
          return null;
        }
        const state = inspected.success;
        if (stepRecord.state === "pending") {
          if (
            state.blockPresent !== plan.git.initialBlockPresent ||
            state.blockDigest !== plan.git.initialBlockDigest
          ) {
            return null;
          }
          observed.push(stepImage.preimage);
        } else {
          const receipt = stepRecord.receipt;
          if (
            receipt === null ||
            receipt.kind !== "git-exclude" ||
            !receipt.blockPresent ||
            receipt.ruleDigest !== plan.git.expectedBlockDigest ||
            !state.blockPresent ||
            !state.hasReservedSlotRules ||
            state.blockDigest !== receipt.ruleDigest
          ) {
            return null;
          }
          observed.push(stepImage.postimage);
        }
        continue;
      }

      // Final step: publish-copy.
      if (stepRecord.state === "pending") {
        // Fast-reject complete unmarked publish or foreign entry before invoking the worker (0 tree bytes read).
        if (target.entry.kind !== "absent") {
          return null;
        }
        const observedEntry = yield* Effect.result(deps.worker.observe(target));
        if (Result.isFailure(observedEntry) || observedEntry.success.kind !== "absent") {
          return null;
        }
        observed.push(stepImage.preimage);
        continue;
      }

      const receipt = stepRecord.receipt;
      if (
        receipt === null ||
        receipt.kind !== "tree" ||
        receipt.descriptorDigest !== plan.descriptorDigest
      ) {
        return null;
      }
      // R-64: exact case-sensitive spelling must match what Preview proved, even on APFS.
      if (target.leaf !== plan.leaf) {
        return null;
      }
      if (
        target.entry.kind !== "present" ||
        target.entry.type !== "Directory" ||
        !matchesSerializedSkillIdentity(target.entry.identity, receipt.identity)
      ) {
        return null;
      }
      if (deps.requirePersistedPlacementOnComplete && deps.placementStore !== undefined) {
        const persisted = yield* deps.placementStore
          .findPlacementByLastOperationId(operation.opId)
          .pipe(Effect.result);
        if (Result.isFailure(persisted) || Option.isNone(persisted.success)) {
          return null;
        }
        const realized = persisted.success.value.realizations[0];
        if (
          realized === undefined ||
          realized.observedState !== "present" ||
          realized.leaf !== plan.leaf ||
          realized.treeFingerprint !== receipt.contentModeDigest ||
          realized.entryIdentity === null ||
          !matchesSerializedSkillIdentity(realized.entryIdentity, receipt.identity)
        ) {
          return null;
        }
      }

      const observedTree = yield* Effect.result(deps.worker.observe(target));
      if (
        Result.isFailure(observedTree) ||
        observedTree.success.kind !== "tree" ||
        !matchesSerializedSkillIdentity(observedTree.success.identity, receipt.identity) ||
        observedTree.success.digest !== receipt.contentModeDigest ||
        observedTree.success.descriptorDigest !== plan.descriptorDigest
      ) {
        return null;
      }
      observed.push(stepImage.postimage);
    }

    return observed;
  });

  const isSafePartialPrefix: NonNullable<SkillOperationObserver["isSafePartialPrefix"]> = (
    operation,
    completedSteps,
    rawPlan,
  ) => {
    const decoded = decodeCopyInstallPlan(rawPlan);
    if (Option.isNone(decoded)) {
      return false;
    }
    const plan = decoded.value;
    if (plan.steps.length !== 2 || plan.steps[0] !== "ensure-git-exclude" || completedSteps !== 1) {
      return false;
    }
    const step0 = operation.steps[0];
    return step0 !== undefined && step0.state === "done" && step0.receipt?.kind === "git-exclude";
  };

  const buildFinishDetails: NonNullable<SkillOperationObserver["buildFinishDetails"]> = (
    _operation,
    status,
    _completedSteps,
    reason,
  ): Journal.SkillFinishDetails => {
    const safeReason = sanitizeFinishReason(reason);
    return {
      version: 1,
      ...(safeReason === undefined ? {} : { reason: safeReason }),
      targets: [
        {
          ordinal: 0,
          status,
          ...(safeReason === undefined ? {} : { reason: safeReason }),
        },
      ],
    };
  };

  return {
    proveTargets,
    observeSteps,
    isSafePartialPrefix,
    buildFinishDetails,
  };
}

export const makeCopyStartupObserver: Effect.Effect<
  SkillOperationObserver,
  never,
  | Target.SkillMutationTarget
  | Excludes.GitSkillExcludes
  | Worker.SkillMutationWorker
  | SkillPlacementStore
> = Effect.gen(function* () {
  const targets = yield* Target.SkillMutationTarget;
  const excludes = yield* Excludes.GitSkillExcludes;
  const worker = yield* Worker.SkillMutationWorker;
  const placementStore = yield* SkillPlacementStore;
  return makeCopyInstallObserver({
    targets,
    excludes,
    worker,
    placementStore,
    requirePersistedPlacementOnComplete: true,
  });
});
