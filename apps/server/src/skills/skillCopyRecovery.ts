// @effect-diagnostics-next-line nodeBuiltinImport:off -- Domain-separated SHA-256 digests for Copy plans and step images.
import * as NodeCrypto from "node:crypto";

import { EnvironmentId } from "@t3tools/contracts";
import {
  LibraryComponentId,
  LibraryContentDigest,
  LibraryPackageId,
  LibraryRevisionId,
} from "@t3tools/contracts/library";
import { SkillOperationId } from "@t3tools/contracts/skillOperations";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as Excludes from "./GitSkillExcludes.ts";
import * as Target from "./SkillMutationTarget.ts";
import * as Worker from "./SkillMutationWorker.ts";
import type * as Journal from "./SkillOperationJournal.ts";
import type {
  SkillOperationLiveSlotKind,
  SkillOperationObserver,
  SkillOperationWorkerProof,
} from "./SkillOperationObservation.ts";
import { SkillPlacementId } from "./SkillPlacementStore.ts";
import {
  SKILL_WITNESS_STRICT_SCHEMA,
  SkillCheckoutWitnessSchema,
  SkillSerializedIdentitySchema,
  matchesSerializedSkillIdentity,
  type SkillSerializedIdentity,
} from "./skillCheckoutWitness.ts";
import type { ObserveSummaryWorkerResult } from "./skillMutationWorkerMain.ts";
import {
  SKILL_TREE_ARCHIVE_HEADER_BYTES,
  SKILL_TREE_ARCHIVE_MAX_BYTES,
} from "./skillTreeArchive.ts";

export const COPY_STRICT_SCHEMA = SKILL_WITNESS_STRICT_SCHEMA;
const SAFE_REASON_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u;
const RESERVED_SLOT_LEAF_PATTERN = /^\.t3-skill-(?:stage|quarantine|swap)-/u;

export const CopyInstallStepKindSchema = Schema.Literals(["ensure-git-exclude", "publish-copy"]);
export type CopyInstallStepKind = typeof CopyInstallStepKindSchema.Type;

export const CopyUpdateStepKindSchema = Schema.Literals([
  "ensure-git-exclude",
  "quarantine-copy",
  "publish-copy",
  "discard-quarantine",
]);
export type CopyUpdateStepKind = typeof CopyUpdateStepKindSchema.Type;

export const CopyRemoveStepKindSchema = Schema.Literals([
  "ensure-git-exclude",
  "quarantine-copy",
  "discard-quarantine",
]);
export type CopyRemoveStepKind = typeof CopyRemoveStepKindSchema.Type;

export const CopyUndoUpdateStepKindSchema = Schema.Literals([
  "ensure-git-exclude",
  "quarantine-copy",
  "publish-archive",
  "discard-quarantine",
]);
export type CopyUndoUpdateStepKind = typeof CopyUndoUpdateStepKindSchema.Type;

export const CopyUndoRemoveStepKindSchema = Schema.Literals([
  "ensure-git-exclude",
  "publish-archive",
]);
export type CopyUndoRemoveStepKind = typeof CopyUndoRemoveStepKindSchema.Type;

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

export const CopyBeforePlacementSchema = Schema.Struct({
  placementId: SkillPlacementId,
  packageId: LibraryPackageId,
  revisionId: LibraryRevisionId,
  componentId: LibraryComponentId,
  installedFingerprint: LibraryContentDigest,
  rowVersion: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  realizationCheckoutKey: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)),
  ownedRootId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)),
});
export type CopyBeforePlacement = typeof CopyBeforePlacementSchema.Type;

export const CopyObservedTreeSchema = Schema.Struct({
  identity: SkillSerializedIdentitySchema,
  digest: LibraryContentDigest,
  descriptorDigest: LibraryContentDigest,
  rawFingerprint: LibraryContentDigest,
  classification: Schema.Literals(["unchanged", "edited"]),
});
export type CopyObservedTree = typeof CopyObservedTreeSchema.Type;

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

export const CopyUpdatePersistedPlanSchema = Schema.Struct({
  copyVersion: Schema.Literal(1),
  mode: Schema.Literal("update-copy"),
  placementId: SkillPlacementId,
  witness: SkillCheckoutWitnessSchema,
  leaf: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255)),
  beforePlacement: CopyBeforePlacementSchema,
  beforeTree: CopyObservedTreeSchema,
  afterRowVersion: Schema.Int.check(Schema.isGreaterThanOrEqualTo(2)),
  packageId: LibraryPackageId,
  revisionId: LibraryRevisionId,
  componentId: LibraryComponentId,
  provenanceKind: Schema.Literals(["frontmatter", "db-only"]),
  portableDigest: Schema.NullOr(Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u))),
  descriptorDigest: LibraryContentDigest,
  fileCount: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 512 })),
  totalBytes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 32 * 1024 * 1024 })),
  git: CopyInstallGitPlanSchema,
  steps: Schema.Array(CopyUpdateStepKindSchema).check(Schema.isMinLength(3), Schema.isMaxLength(4)),
});
export type CopyUpdatePersistedPlan = typeof CopyUpdatePersistedPlanSchema.Type;

export const CopyRemovePersistedPlanSchema = Schema.Struct({
  copyVersion: Schema.Literal(1),
  mode: Schema.Literal("remove-copy"),
  placementId: SkillPlacementId,
  witness: SkillCheckoutWitnessSchema,
  leaf: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255)),
  beforePlacement: CopyBeforePlacementSchema,
  beforeTree: CopyObservedTreeSchema,
  git: CopyInstallGitPlanSchema,
  steps: Schema.Array(CopyRemoveStepKindSchema).check(Schema.isMinLength(2), Schema.isMaxLength(3)),
});
export type CopyRemovePersistedPlan = typeof CopyRemovePersistedPlanSchema.Type;

export const CopyUndoInstallPersistedPlanSchema = Schema.Struct({
  copyVersion: Schema.Literal(1),
  mode: Schema.Literal("undo-install-copy"),
  undoOfOpId: SkillOperationId,
  placementId: SkillPlacementId,
  witness: SkillCheckoutWitnessSchema,
  leaf: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255)),
  beforePlacement: CopyBeforePlacementSchema,
  beforeTree: CopyObservedTreeSchema,
  git: CopyInstallGitPlanSchema,
  steps: Schema.Array(CopyRemoveStepKindSchema).check(Schema.isMinLength(2), Schema.isMaxLength(3)),
});
export type CopyUndoInstallPersistedPlan = typeof CopyUndoInstallPersistedPlanSchema.Type;

export const CopyUndoUpdatePersistedPlanSchema = Schema.Struct({
  copyVersion: Schema.Literal(1),
  mode: Schema.Literal("undo-update-copy"),
  undoOfOpId: SkillOperationId,
  sourceArchiveStepOrdinal: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 })),
  sourceArchiveSha256: LibraryContentDigest,
  sourceArchiveByteLength: Schema.Int.check(
    Schema.isBetween({
      minimum: SKILL_TREE_ARCHIVE_HEADER_BYTES,
      maximum: SKILL_TREE_ARCHIVE_MAX_BYTES,
    }),
  ),
  expectedArchiveDescriptorDigest: LibraryContentDigest,
  placementId: SkillPlacementId,
  witness: SkillCheckoutWitnessSchema,
  leaf: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255)),
  beforePlacement: CopyBeforePlacementSchema,
  restorePlacement: CopyBeforePlacementSchema,
  afterRowVersion: Schema.Int.check(Schema.isGreaterThanOrEqualTo(2)),
  beforeTree: CopyObservedTreeSchema,
  git: CopyInstallGitPlanSchema,
  steps: Schema.Array(CopyUndoUpdateStepKindSchema).check(
    Schema.isMinLength(3),
    Schema.isMaxLength(4),
  ),
});
export type CopyUndoUpdatePersistedPlan = typeof CopyUndoUpdatePersistedPlanSchema.Type;

export const CopyUndoRemovePersistedPlanSchema = Schema.Struct({
  copyVersion: Schema.Literal(1),
  mode: Schema.Literal("undo-remove-copy"),
  undoOfOpId: SkillOperationId,
  sourceArchiveStepOrdinal: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 })),
  sourceArchiveSha256: LibraryContentDigest,
  sourceArchiveByteLength: Schema.Int.check(
    Schema.isBetween({
      minimum: SKILL_TREE_ARCHIVE_HEADER_BYTES,
      maximum: SKILL_TREE_ARCHIVE_MAX_BYTES,
    }),
  ),
  expectedArchiveDescriptorDigest: LibraryContentDigest,
  witness: SkillCheckoutWitnessSchema,
  leaf: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255)),
  restorePlacement: CopyBeforePlacementSchema,
  git: CopyInstallGitPlanSchema,
  steps: Schema.Array(CopyUndoRemoveStepKindSchema).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(2),
  ),
});
export type CopyUndoRemovePersistedPlan = typeof CopyUndoRemovePersistedPlanSchema.Type;

export const CopyPersistedPlanSchema = Schema.Union([
  CopyInstallPersistedPlanSchema,
  CopyUpdatePersistedPlanSchema,
  CopyRemovePersistedPlanSchema,
  CopyUndoInstallPersistedPlanSchema,
  CopyUndoUpdatePersistedPlanSchema,
  CopyUndoRemovePersistedPlanSchema,
]);
export type CopyPersistedPlan = typeof CopyPersistedPlanSchema.Type;

type CopyQuarantinePersistedPlan =
  | CopyUpdatePersistedPlan
  | CopyRemovePersistedPlan
  | CopyUndoInstallPersistedPlan
  | CopyUndoUpdatePersistedPlan;

const decodeCopyPersistedPlanUnknown = Schema.decodeUnknownOption(CopyPersistedPlanSchema);

export function decodeCopyPersistedPlan(value: unknown): Option.Option<CopyPersistedPlan> {
  return decodeCopyPersistedPlanUnknown(value, COPY_STRICT_SCHEMA);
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

function sameSequence(left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean {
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

function isValidStepSequence(plan: CopyPersistedPlan): boolean {
  const startsWithExclude = plan.steps[0] === "ensure-git-exclude";
  if (startsWithExclude && (plan.git.kind !== "owned" || plan.witness.git.kind !== "owned")) {
    return false;
  }
  const tail = startsWithExclude ? plan.steps.slice(1) : plan.steps;
  switch (plan.mode) {
    case "install-copy":
      return sameSequence(tail, ["publish-copy"]);
    case "update-copy":
      return sameSequence(tail, ["quarantine-copy", "publish-copy", "discard-quarantine"]);
    case "remove-copy":
    case "undo-install-copy":
      return sameSequence(tail, ["quarantine-copy", "discard-quarantine"]);
    case "undo-update-copy":
      return sameSequence(tail, ["quarantine-copy", "publish-archive", "discard-quarantine"]);
    case "undo-remove-copy":
      return sameSequence(tail, ["publish-archive"]);
  }
}

function copyInstallStepImage(phase: "preimage" | "postimage", payload: unknown): string {
  return copySha256Hex(`t3-skill-copy-install:v1\0${phase}\0${JSON.stringify(payload)}`);
}

function copyModeStepImage(
  mode: CopyPersistedPlan["mode"],
  phase: "preimage" | "postimage",
  payload: unknown,
): string {
  return copySha256Hex(`t3-skill-copy:${mode}:v1\0${phase}\0${JSON.stringify(payload)}`);
}

export interface CopyStepImagePair {
  readonly preimage: string;
  readonly postimage: string;
}

export function copyInstallStepImages(
  plan: CopyInstallPersistedPlan,
): ReadonlyArray<CopyStepImagePair> {
  return plan.steps.map((step) => {
    if (step === "ensure-git-exclude") {
      if (plan.git.kind !== "owned" || plan.witness.git.kind !== "owned") {
        throw new Error("ensure-git-exclude step requires owned Git plan.");
      }
      return {
        preimage: copyInstallStepImage("preimage", {
          step,
          boundary: plan.witness.boundaryIdentity,
          commonDir: plan.witness.git.commonDirIdentity,
          gitDir: plan.witness.git.gitDirIdentity,
          blockPresent: plan.git.initialBlockPresent,
          blockDigest: plan.git.initialBlockDigest,
        }),
        postimage: copyInstallStepImage("postimage", {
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
      preimage: copyInstallStepImage("preimage", {
        step,
        boundary: plan.witness.boundaryIdentity,
        parents: plan.witness.parentIdentities,
        leaf: plan.leaf,
        leafState: "absent",
        descriptorDigest: plan.descriptorDigest,
      }),
      postimage: copyInstallStepImage("postimage", {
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

function expectedPublishDescriptorDigest(plan: CopyPersistedPlan): LibraryContentDigest | null {
  switch (plan.mode) {
    case "install-copy":
    case "update-copy":
      return plan.descriptorDigest;
    case "undo-update-copy":
    case "undo-remove-copy":
      return plan.expectedArchiveDescriptorDigest;
    case "remove-copy":
    case "undo-install-copy":
      return null;
  }
}

export function copyPersistedStepImages(plan: CopyPersistedPlan): ReadonlyArray<CopyStepImagePair> {
  if (plan.mode === "install-copy") {
    return copyInstallStepImages(plan);
  }
  const publishDescriptorDigest = expectedPublishDescriptorDigest(plan);
  return plan.steps.map((step) => {
    if (step === "ensure-git-exclude") {
      if (plan.git.kind !== "owned" || plan.witness.git.kind !== "owned") {
        throw new Error("ensure-git-exclude step requires owned Git plan.");
      }
      return {
        preimage: copyModeStepImage(plan.mode, "preimage", {
          step,
          boundary: plan.witness.boundaryIdentity,
          commonDir: plan.witness.git.commonDirIdentity,
          gitDir: plan.witness.git.gitDirIdentity,
          blockPresent: plan.git.initialBlockPresent,
          blockDigest: plan.git.initialBlockDigest,
        }),
        postimage: copyModeStepImage(plan.mode, "postimage", {
          step,
          boundary: plan.witness.boundaryIdentity,
          commonDir: plan.witness.git.commonDirIdentity,
          gitDir: plan.witness.git.gitDirIdentity,
          blockPresent: true,
          blockDigest: plan.git.expectedBlockDigest,
        }),
      };
    }
    if (step === "quarantine-copy") {
      if (plan.mode === "undo-remove-copy") {
        throw new Error("quarantine-copy step is invalid for undo-remove-copy.");
      }
      return {
        preimage: copyModeStepImage(plan.mode, "preimage", {
          step,
          boundary: plan.witness.boundaryIdentity,
          parents: plan.witness.parentIdentities,
          leaf: plan.leaf,
          leafState: "present",
          beforeIdentity: plan.beforeTree.identity,
          beforeDigest: plan.beforeTree.digest,
        }),
        postimage: copyModeStepImage(plan.mode, "postimage", {
          step,
          boundary: plan.witness.boundaryIdentity,
          parents: plan.witness.parentIdentities,
          leaf: plan.leaf,
          leafState: "quarantined",
          beforeIdentity: plan.beforeTree.identity,
          beforeDigest: plan.beforeTree.digest,
        }),
      };
    }
    if (step === "publish-copy" || step === "publish-archive") {
      return {
        preimage: copyModeStepImage(plan.mode, "preimage", {
          step,
          boundary: plan.witness.boundaryIdentity,
          parents: plan.witness.parentIdentities,
          leaf: plan.leaf,
          leafState: "absent",
          descriptorDigest: publishDescriptorDigest,
        }),
        postimage: copyModeStepImage(plan.mode, "postimage", {
          step,
          boundary: plan.witness.boundaryIdentity,
          parents: plan.witness.parentIdentities,
          leaf: plan.leaf,
          leafState: "present",
          descriptorDigest: publishDescriptorDigest,
        }),
      };
    }
    if (plan.mode === "undo-remove-copy") {
      throw new Error("discard-quarantine step is invalid for undo-remove-copy.");
    }
    return {
      preimage: copyModeStepImage(plan.mode, "preimage", {
        step,
        boundary: plan.witness.boundaryIdentity,
        leaf: plan.leaf,
        quarantineState: "present",
        beforeIdentity: plan.beforeTree.identity,
        beforeDigest: plan.beforeTree.digest,
      }),
      postimage: copyModeStepImage(plan.mode, "postimage", {
        step,
        boundary: plan.witness.boundaryIdentity,
        leaf: plan.leaf,
        quarantineState: "absent",
        beforeIdentity: plan.beforeTree.identity,
        beforeDigest: plan.beforeTree.digest,
      }),
    };
  });
}

function isProvedTarget(proof: SkillOperationWorkerProof): proof is Target.ProvedTarget {
  return "rootKind" in proof;
}

function hasContiguousDonePrefix(
  steps: ReadonlyArray<{ readonly state: "pending" | "done" }>,
): boolean {
  let seenPending = false;
  for (const step of steps) {
    if (step.state === "done") {
      if (seenPending) {
        return false;
      }
    } else {
      seenPending = true;
    }
  }
  return true;
}

function matchesExpectedTreeReceipt(
  receipt: Journal.SkillStepReceipt | null,
  expected: {
    readonly identity: SkillSerializedIdentity;
    readonly digest: LibraryContentDigest;
    readonly descriptorDigest: LibraryContentDigest;
  },
): boolean {
  return (
    receipt !== null &&
    receipt.kind === "tree" &&
    receipt.identity.dev === expected.identity.dev &&
    receipt.identity.ino === expected.identity.ino &&
    receipt.contentModeDigest === expected.digest &&
    receipt.descriptorDigest === expected.descriptorDigest
  );
}

function matchesTreeSummary(
  observed: ObserveSummaryWorkerResult,
  expected: {
    readonly identity: SkillSerializedIdentity;
    readonly digest: LibraryContentDigest;
    readonly descriptorDigest: LibraryContentDigest;
    readonly rawFingerprint?: LibraryContentDigest;
  },
): boolean {
  return (
    observed.kind === "tree-summary" &&
    matchesSerializedSkillIdentity(observed.identity, expected.identity) &&
    observed.digest === expected.digest &&
    observed.descriptorDigest === expected.descriptorDigest &&
    (expected.rawFingerprint === undefined || observed.rawFingerprint === expected.rawFingerprint)
  );
}

export function makeCopyOperationObserver(deps: {
  readonly targets: Target.SkillMutationTarget["Service"];
  readonly excludes: Excludes.GitSkillExcludes["Service"];
  readonly worker: Worker.SkillMutationWorker["Service"];
  readonly isStartup?: boolean;
}): SkillOperationObserver {
  const proveTargets: SkillOperationObserver["proveTargets"] = Effect.fn(
    "skillCopy.observer.proveTargets",
  )(function* (operation, rawPlan) {
    const decoded = decodeCopyPersistedPlan(rawPlan);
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

  const expectedLiveSlots: NonNullable<SkillOperationObserver["expectedLiveSlots"]> = (
    operation,
    rawPlan,
  ): readonly SkillOperationLiveSlotKind[] => {
    const decoded = decodeCopyPersistedPlan(rawPlan);
    if (Option.isNone(decoded)) {
      return [];
    }
    const plan = decoded.value;
    if (!isValidStepSequence(plan) || operation.steps.length !== plan.steps.length) {
      return [];
    }
    const quarantineIndex = plan.steps.findIndex((step) => step === "quarantine-copy");
    const discardIndex = plan.steps.findIndex((step) => step === "discard-quarantine");
    if (
      quarantineIndex !== -1 &&
      discardIndex !== -1 &&
      operation.steps[quarantineIndex]?.state === "done" &&
      operation.steps[discardIndex]?.state === "pending"
    ) {
      return ["quarantine"];
    }
    return [];
  };

  const observeExcludeStep = Effect.fnUntraced(function* (
    plan: CopyPersistedPlan,
    target: Target.ProvedTarget,
    stepRecord: OperationStepsType[number],
    stepImage: CopyStepImagePair,
  ) {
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
      return stepImage.preimage;
    }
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
    return stepImage.postimage;
  });

  const observeLeafMatchesTree = Effect.fnUntraced(function* (
    target: Target.ProvedTarget,
    expectedLeaf: string,
    expected: {
      readonly identity: SkillSerializedIdentity;
      readonly digest: LibraryContentDigest;
      readonly descriptorDigest: LibraryContentDigest;
      readonly rawFingerprint?: LibraryContentDigest;
    },
  ) {
    // R-64: exact case-sensitive spelling must match what Preview proved, even on APFS.
    if (target.leaf !== expectedLeaf) {
      return false;
    }
    if (
      target.entry.kind !== "present" ||
      target.entry.type !== "Directory" ||
      !matchesSerializedSkillIdentity(target.entry.identity, expected.identity)
    ) {
      return false;
    }
    const observedTree = yield* Effect.result(deps.worker.observe(target));
    if (Result.isFailure(observedTree)) {
      return false;
    }
    return matchesTreeSummary(observedTree.success, expected);
  });

  const observeLeafAbsent = Effect.fnUntraced(function* (target: Target.ProvedTarget) {
    if (target.entry.kind !== "absent") {
      return false;
    }
    const observedEntry = yield* Effect.result(deps.worker.observe(target));
    return Result.isSuccess(observedEntry) && observedEntry.success.kind === "absent";
  });

  const observeQuarantinePlanSteps = Effect.fnUntraced(function* (
    operation: Parameters<SkillOperationObserver["observeSteps"]>[0],
    target: Target.ProvedTarget,
    plan: CopyQuarantinePersistedPlan,
    expectedImages: ReadonlyArray<CopyStepImagePair>,
    startOrdinal: number,
  ) {
    const quarantineOrdinal = startOrdinal;
    const hasPublishStep = plan.mode === "update-copy" || plan.mode === "undo-update-copy";
    const publishOrdinal = hasPublishStep ? startOrdinal + 1 : null;
    const discardOrdinal = hasPublishStep ? startOrdinal + 2 : startOrdinal + 1;

    const quarantineStep = operation.steps[quarantineOrdinal]!;
    const publishStep = publishOrdinal === null ? null : operation.steps[publishOrdinal]!;
    const discardStep = operation.steps[discardOrdinal]!;

    const quarantineImage = expectedImages[quarantineOrdinal]!;
    const publishImage = publishOrdinal === null ? null : expectedImages[publishOrdinal]!;
    const discardImage = expectedImages[discardOrdinal]!;

    const expectedPublishedDesc = expectedPublishDescriptorDigest(plan);
    let cachedQuarantineSlot: ObserveSummaryWorkerResult | undefined;
    const observeQuarantineSlot = Effect.fnUntraced(function* () {
      if (cachedQuarantineSlot !== undefined) {
        return cachedQuarantineSlot;
      }
      const result = yield* Effect.result(
        deps.worker.observe(target, { kind: "quarantine", operationId: operation.opId }),
      );
      if (Result.isFailure(result)) {
        return null;
      }
      cachedQuarantineSlot = result.success;
      return cachedQuarantineSlot;
    });

    const verifyPublishedLeaf = Effect.fnUntraced(function* (
      stepRecord: NonNullable<typeof publishStep>,
    ) {
      const receipt = stepRecord.receipt;
      if (
        expectedPublishedDesc === null ||
        receipt === null ||
        receipt.kind !== "tree" ||
        receipt.descriptorDigest !== expectedPublishedDesc
      ) {
        return false;
      }
      return yield* observeLeafMatchesTree(target, plan.leaf, {
        identity: receipt.identity,
        digest: receipt.contentModeDigest,
        descriptorDigest: expectedPublishedDesc,
      });
    });

    // State A: quarantine-copy still pending -> original tree must still be intact at the leaf.
    if (quarantineStep.state === "pending") {
      if (!(yield* observeLeafMatchesTree(target, plan.leaf, plan.beforeTree))) {
        return null;
      }
      return hasPublishStep
        ? [quarantineImage.preimage, publishImage!.preimage, discardImage.preimage]
        : [quarantineImage.preimage, discardImage.preimage];
    }

    if (!matchesExpectedTreeReceipt(quarantineStep.receipt, plan.beforeTree)) {
      return null;
    }

    // State B: quarantine-copy done, publish (if any) pending, discard pending.
    if (
      discardStep.state === "pending" &&
      (publishStep === null || publishStep.state === "pending")
    ) {
      if (!(yield* observeLeafAbsent(target))) {
        return null;
      }
      const slotState = yield* observeQuarantineSlot();
      if (slotState === null || !matchesTreeSummary(slotState, plan.beforeTree)) {
        return null;
      }
      return hasPublishStep
        ? [quarantineImage.postimage, publishImage!.preimage, discardImage.preimage]
        : [quarantineImage.postimage, discardImage.preimage];
    }

    // State C (update / undo-update only): quarantine done, publish done, discard pending.
    if (discardStep.state === "pending" && publishStep !== null && publishStep.state === "done") {
      const slotState = yield* observeQuarantineSlot();
      if (slotState === null || !matchesTreeSummary(slotState, plan.beforeTree)) {
        return null;
      }
      if (!(yield* verifyPublishedLeaf(publishStep))) {
        return null;
      }
      return [quarantineImage.postimage, publishImage!.postimage, discardImage.preimage];
    }

    // State D: all steps done including discard-quarantine (live final-step candidate only).
    if (discardStep.receipt === null || discardStep.receipt.kind !== "absent") {
      return null;
    }
    const slotState = yield* observeQuarantineSlot();
    if (slotState === null || slotState.kind !== "absent") {
      return null;
    }
    if (publishStep !== null) {
      if (!(yield* verifyPublishedLeaf(publishStep))) {
        return null;
      }
      return [quarantineImage.postimage, publishImage!.postimage, discardImage.postimage];
    }
    if (!(yield* observeLeafAbsent(target))) {
      return null;
    }
    return [quarantineImage.postimage, discardImage.postimage];
  });

  const observeSteps: SkillOperationObserver["observeSteps"] = Effect.fn(
    "skillCopy.observer.observeSteps",
  )(function* (operation, targets, rawPlan) {
    const decoded = decodeCopyPersistedPlan(rawPlan);
    if (Option.isNone(decoded)) {
      return null;
    }
    const plan = decoded.value;
    if (
      !isValidStepSequence(plan) ||
      operation.steps.length !== plan.steps.length ||
      !hasContiguousDonePrefix(operation.steps)
    ) {
      return null;
    }
    const target = targets[0];
    if (targets.length !== 1 || target === undefined || !isProvedTarget(target)) {
      return null;
    }

    const lastStep = operation.steps[operation.steps.length - 1];
    // Final step already marked done on a still-pending row is impossible on startup because
    // markStepDone, placement CAS, finish("applied"), and recordUndo commit in one SQLite transaction.
    if (deps.isStartup === true && lastStep?.state === "done") {
      return null;
    }

    const expectedImages = copyPersistedStepImages(plan);
    const observed: Array<string | null> = [];
    let startOrdinal = 0;

    if (plan.steps[0] === "ensure-git-exclude") {
      const excludeImage = yield* observeExcludeStep(
        plan,
        target,
        operation.steps[0]!,
        expectedImages[0]!,
      );
      if (excludeImage === null) {
        return null;
      }
      observed.push(excludeImage);
      startOrdinal = 1;
    }

    if (plan.mode === "install-copy" || plan.mode === "undo-remove-copy") {
      const publishStep = operation.steps[startOrdinal]!;
      const publishImage = expectedImages[startOrdinal]!;
      const expectedDesc = expectedPublishDescriptorDigest(plan);
      if (publishStep.state === "pending") {
        // Fast-reject complete unmarked publish or foreign entry before reading tree bytes.
        if (!(yield* observeLeafAbsent(target))) {
          return null;
        }
        observed.push(publishImage.preimage);
        return observed;
      }
      const receipt = publishStep.receipt;
      if (
        expectedDesc === null ||
        receipt === null ||
        receipt.kind !== "tree" ||
        receipt.descriptorDigest !== expectedDesc
      ) {
        return null;
      }
      const matches = yield* observeLeafMatchesTree(target, plan.leaf, {
        identity: receipt.identity,
        digest: receipt.contentModeDigest,
        descriptorDigest: expectedDesc,
      });
      if (!matches) {
        return null;
      }
      observed.push(publishImage.postimage);
      return observed;
    }

    const tailObserved = yield* observeQuarantinePlanSteps(
      operation,
      target,
      plan,
      expectedImages,
      startOrdinal,
    );
    if (tailObserved === null) {
      return null;
    }
    observed.push(...tailObserved);
    return observed;
  });

  const isSafePartialPrefix: NonNullable<SkillOperationObserver["isSafePartialPrefix"]> = (
    operation,
    completedSteps,
    rawPlan,
  ) => {
    const decoded = decodeCopyPersistedPlan(rawPlan);
    if (Option.isNone(decoded)) {
      return false;
    }
    const plan = decoded.value;
    if (plan.steps.length < 2 || plan.steps[0] !== "ensure-git-exclude" || completedSteps !== 1) {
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
    expectedLiveSlots,
    observeSteps,
    isSafePartialPrefix,
    buildFinishDetails,
  };
}

type OperationStepsType = Parameters<SkillOperationObserver["observeSteps"]>[0]["steps"];

export const makeCopyStartupObserver: Effect.Effect<
  SkillOperationObserver,
  never,
  Target.SkillMutationTarget | Excludes.GitSkillExcludes | Worker.SkillMutationWorker
> = Effect.gen(function* () {
  const targets = yield* Target.SkillMutationTarget;
  const excludes = yield* Excludes.GitSkillExcludes;
  const worker = yield* Worker.SkillMutationWorker;
  return makeCopyOperationObserver({
    targets,
    excludes,
    worker,
    isStartup: true,
  });
});
