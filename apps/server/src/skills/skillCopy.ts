import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import {
  isPortablePathSegment,
  LibraryComponentId,
  LibraryContentDigest,
  LibraryPackageId,
  LibraryRevisionId,
} from "@t3tools/contracts/library";
import type * as SkillOps from "@t3tools/contracts/skillOperations";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import type { PackageLibrary } from "../library/PackageLibrary.ts";
import type { LibraryMaterializeRef } from "../library/librarySkillMaterializationPlan.ts";
import type * as Excludes from "./GitSkillExcludes.ts";
import type { SkillMutationSource, SkillMutationSourceRef } from "./SkillMutationSource.ts";
import {
  requireSkillMutationAuthority,
  type ProvedTarget,
  type SkillMutationDestination,
  type SkillMutationSession,
  type SkillMutationTarget,
  type SkillMutationTargetError,
} from "./SkillMutationTarget.ts";
import type * as Worker from "./SkillMutationWorker.ts";
import type * as Executor from "./SkillOperationExecutor.ts";
import type * as Journal from "./SkillOperationJournal.ts";
import {
  isSqlError,
  SkillOperationExecutorError,
  SkillOperationSettlementError,
} from "./SkillOperationObservation.ts";
import type * as Reviews from "./SkillOperationReviews.ts";
import {
  SkillPlacementId,
  type SkillPlacementStore,
  type SkillPlacementStoreError,
} from "./SkillPlacementStore.ts";
import {
  SkillCheckoutWitnessSchema,
  matchesSerializedSkillIdentity,
  parseSkillIdentity,
  sameSkillCheckoutWitness,
  serializeSkillIdentity,
  type SkillCheckoutWitness,
} from "./skillCheckoutWitness.ts";
import {
  COPY_REFUSAL_GUIDANCE,
  classifyCopyTree,
  copyObservationLimitRefusal,
  decideCopyMutationAccess,
  isCopySummaryOverArchiveCap,
  type CopyMutationAction,
  type CopyTreeClassification,
  type CopyTreeClassificationInput,
} from "./skillCopyDecisions.ts";
import {
  buildCopyPacket,
  prepareCopyPacketForReview,
  type CopyPacketFailureReason,
  type PreparedCopyPacket,
} from "./skillCopyPacket.ts";
import type { CopyProvenanceKind } from "./skillCopyProvenance.ts";
import {
  COPY_STRICT_SCHEMA,
  CopyBeforePlacementSchema,
  CopyInstallGitPlanSchema,
  CopyInstallStepKindSchema,
  CopyObservedTreeSchema,
  CopyRemoveStepKindSchema,
  CopyUpdateStepKindSchema,
  copyInstallStepImages,
  copyPersistedStepImages,
  copySha256Hex,
  hasExactNeutralParentPath,
  isReservedSkillLeafName,
  makeCopyOperationObserver,
  type CopyBeforePlacement,
  type CopyInstallGitPlan,
  type CopyInstallPersistedPlan,
  type CopyInstallStepKind,
  type CopyObservedTree,
  type CopyRemovePersistedPlan,
  type CopyRemoveStepKind,
  type CopyUndoInstallPersistedPlan,
  type CopyUndoUpdatePersistedPlan,
  type CopyUpdatePersistedPlan,
  type CopyUpdateStepKind,
} from "./skillCopyRecovery.ts";
import {
  buildCopyPublishOnlySteps,
  buildCopyQuarantineSteps,
  type CopyStepPublishSource,
} from "./skillCopySteps.ts";
import { planSkillExcludeEdit } from "./skillGitPaths.ts";
import { isSupportedWorkerHost } from "./skillMutationWorkerMain.ts";
import {
  buildSkillRootClaims,
  composeProjectLiveCheck,
  skillLeafKey,
  skillPhysicalRootKey,
} from "./skillOperationClaims.ts";
import { WORKTREE_PARENT_MISSING_GUIDANCE } from "./skillSetupForward.ts";
import {
  isSkillTreeObservationError,
  sameIdentity,
  type SkillTreeImage,
  type SkillTreeSummary,
} from "./skillTreeObservation.ts";

export const PREVIEW_SAMPLE_STAGE_SLOT = `.t3-skill-stage-${"0".repeat(32)}`;
export const PREVIEW_SAMPLE_QUARANTINE_SLOT = `.t3-skill-quarantine-${"0".repeat(32)}`;

const CopyInstallReviewMetadataSchema = Schema.Struct({
  copyReviewVersion: Schema.Literal(1),
  mode: Schema.Literal("install-copy"),
  witness: SkillCheckoutWitnessSchema,
  leaf: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255)),
  packageId: LibraryPackageId,
  revisionId: LibraryRevisionId,
  componentId: LibraryComponentId,
  spaceHint: Schema.optionalKey(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
  ),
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
  preconditionDigest: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
});
type CopyInstallReviewMetadata = typeof CopyInstallReviewMetadataSchema.Type;

const CopyUpdateReviewMetadataSchema = Schema.Struct({
  copyReviewVersion: Schema.Literal(1),
  mode: Schema.Literal("update-copy"),
  placementId: SkillPlacementId,
  witness: SkillCheckoutWitnessSchema,
  leaf: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255)),
  beforePlacement: CopyBeforePlacementSchema,
  beforeTree: CopyObservedTreeSchema,
  overwriteEdited: Schema.Boolean,
  packageId: LibraryPackageId,
  revisionId: LibraryRevisionId,
  componentId: LibraryComponentId,
  spaceHint: Schema.optionalKey(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
  ),
  provenanceKind: Schema.Literals(["frontmatter", "db-only"]),
  portableDigest: Schema.NullOr(Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u))),
  descriptorDigest: LibraryContentDigest,
  fileCount: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 512 })),
  totalBytes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 32 * 1024 * 1024 })),
  git: CopyInstallGitPlanSchema,
  steps: Schema.Array(CopyUpdateStepKindSchema).check(Schema.isMinLength(3), Schema.isMaxLength(4)),
  preconditionDigest: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
});
type CopyUpdateReviewMetadata = typeof CopyUpdateReviewMetadataSchema.Type;

const CopyRemoveReviewMetadataSchema = Schema.Struct({
  copyReviewVersion: Schema.Literal(1),
  mode: Schema.Literal("remove-copy"),
  placementId: SkillPlacementId,
  witness: SkillCheckoutWitnessSchema,
  leaf: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255)),
  beforePlacement: CopyBeforePlacementSchema,
  beforeTree: CopyObservedTreeSchema,
  overwriteEdited: Schema.Boolean,
  git: CopyInstallGitPlanSchema,
  steps: Schema.Array(CopyRemoveStepKindSchema).check(Schema.isMinLength(2), Schema.isMaxLength(3)),
  preconditionDigest: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
});
type CopyRemoveReviewMetadata = typeof CopyRemoveReviewMetadataSchema.Type;

const decodeInstallReviewMetadataUnknown = Schema.decodeUnknownOption(
  CopyInstallReviewMetadataSchema,
);
const decodeUpdateReviewMetadataUnknown = Schema.decodeUnknownOption(
  CopyUpdateReviewMetadataSchema,
);
const decodeRemoveReviewMetadataUnknown = Schema.decodeUnknownOption(
  CopyRemoveReviewMetadataSchema,
);

function decodeCopyInstallReviewMetadata(value: unknown): Option.Option<CopyInstallReviewMetadata> {
  return decodeInstallReviewMetadataUnknown(value, COPY_STRICT_SCHEMA);
}

function decodeCopyUpdateReviewMetadata(value: unknown): Option.Option<CopyUpdateReviewMetadata> {
  return decodeUpdateReviewMetadataUnknown(value, COPY_STRICT_SCHEMA);
}

function decodeCopyRemoveReviewMetadata(value: unknown): Option.Option<CopyRemoveReviewMetadata> {
  return decodeRemoveReviewMetadataUnknown(value, COPY_STRICT_SCHEMA);
}

export type CopyInstallRefusalReason =
  | SkillMutationTargetError["reason"]
  | CopyPacketFailureReason
  | "unsupported-platform"
  | "target-occupied"
  | "target-conflict"
  | "physical-conflict"
  | "git-exclude-unavailable"
  | "git-exclude-ineffective"
  | "session-capacity"
  | "total-capacity"
  | "invalid-evidence"
  | "expired"
  | "generation-ended"
  | "storage-error";

export type CopyUpdateRefusalReason =
  | CopyInstallRefusalReason
  | "changed-copy"
  | "placement-unavailable"
  | "preimage-too-large"
  | "not-reproducible"
  | "undo-capacity"
  | "undo-unavailable";

export interface CopyInstallPreviewInput {
  readonly session: SkillMutationSession;
  readonly environmentId: EnvironmentId;
  readonly destination: SkillMutationDestination;
  readonly leaf: string;
  readonly ref: LibraryMaterializeRef;
  readonly spaceHint?: string | undefined;
}

export type CopyInstallPreviewResult =
  | {
      readonly status: "ready";
      readonly reviewId: SkillOps.SkillOperationReviewId;
      readonly expiresAt: number;
      readonly targetIdentity: SkillOps.SkillOperationTargetIdentity;
      readonly projectId: ProjectId | null;
      readonly checkoutKey: string | null;
      readonly leaf: string;
      readonly mode: "copy";
      readonly ref: LibraryMaterializeRef;
      readonly provenance: {
        readonly kind: CopyProvenanceKind;
        readonly portableDigest: string | null;
        readonly descriptorDigest: LibraryContentDigest;
      };
      readonly files: {
        readonly fileCount: number;
        readonly totalBytes: number;
        readonly executableCount: number;
      };
      readonly gitEffect:
        | {
            readonly kind: "none";
            readonly reason: "environment" | "no-repository" | "task-folder";
          }
        | {
            readonly kind: "write-exclude-block" | "exclude-block-present";
            readonly expectedBlockDigest: LibraryContentDigest;
          };
      readonly steps: ReadonlyArray<CopyInstallStepKind>;
      readonly preconditionDigest: string;
    }
  | {
      readonly status: "refused";
      readonly reason: CopyInstallRefusalReason;
      readonly guidance?: string;
    };

export interface CopyInstallApplyInput {
  readonly session: SkillMutationSession;
  readonly environmentId: EnvironmentId;
  readonly reviewId: SkillOps.SkillOperationReviewId;
  readonly requestId: SkillOps.SkillOperationRequestId;
  readonly checkLive?: Effect.Effect<boolean, SqlError.SqlError>;
}

export interface CopyUpdatePreviewInput {
  readonly session: SkillMutationSession;
  readonly environmentId: EnvironmentId;
  readonly placementId: SkillPlacementId;
  readonly ref: LibraryMaterializeRef;
  readonly spaceHint?: string | undefined;
  readonly overwriteEdited?: boolean | undefined;
  readonly sourceWitness?: SkillMutationSourceRef | undefined;
}

export type CopyUpdatePreviewResult =
  | {
      readonly status: "ready";
      readonly reviewId: SkillOps.SkillOperationReviewId;
      readonly expiresAt: number;
      readonly placementId: SkillPlacementId;
      readonly targetIdentity: SkillOps.SkillOperationTargetIdentity;
      readonly projectId: ProjectId | null;
      readonly checkoutKey: string | null;
      readonly leaf: string;
      readonly mode: "copy";
      readonly classification: "unchanged" | "edited";
      readonly overwriteEdited: boolean;
      readonly currentRef: LibraryMaterializeRef;
      readonly nextRef: LibraryMaterializeRef;
      readonly beforeTree: CopyObservedTree;
      readonly provenance: {
        readonly kind: CopyProvenanceKind;
        readonly portableDigest: string | null;
        readonly descriptorDigest: LibraryContentDigest;
      };
      readonly files: {
        readonly fileCount: number;
        readonly totalBytes: number;
        readonly executableCount: number;
      };
      readonly gitEffect:
        | {
            readonly kind: "none";
            readonly reason: "environment" | "no-repository" | "task-folder";
          }
        | {
            readonly kind: "write-exclude-block" | "exclude-block-present";
            readonly expectedBlockDigest: LibraryContentDigest;
          };
      readonly steps: ReadonlyArray<CopyUpdateStepKind>;
      readonly preconditionDigest: string;
    }
  | {
      readonly status: "unchanged";
      readonly placementId: SkillPlacementId;
      readonly targetIdentity: SkillOps.SkillOperationTargetIdentity;
      readonly leaf: string;
      readonly classification: "unchanged";
      readonly reason: "already-current";
      readonly guidance: string;
    }
  | {
      readonly status: "refused";
      readonly reason: CopyUpdateRefusalReason;
      readonly classification?: CopyTreeClassification;
      readonly guidance?: string;
    };

export type CopyUpdateApplyInput = CopyInstallApplyInput;

export interface CopyRemovePreviewInput {
  readonly session: SkillMutationSession;
  readonly environmentId: EnvironmentId;
  readonly placementId: SkillPlacementId;
  readonly overwriteEdited?: boolean | undefined;
  readonly sourceWitness?: SkillMutationSourceRef | undefined;
}

export type CopyRemovePreviewResult =
  | {
      readonly status: "ready";
      readonly reviewId: SkillOps.SkillOperationReviewId;
      readonly expiresAt: number;
      readonly placementId: SkillPlacementId;
      readonly targetIdentity: SkillOps.SkillOperationTargetIdentity;
      readonly projectId: ProjectId | null;
      readonly checkoutKey: string | null;
      readonly leaf: string;
      readonly mode: "copy";
      readonly classification: "unchanged" | "edited";
      readonly overwriteEdited: boolean;
      readonly currentRef: LibraryMaterializeRef;
      readonly beforeTree: CopyObservedTree;
      readonly gitEffect:
        | {
            readonly kind: "none";
            readonly reason: "environment" | "no-repository" | "task-folder";
          }
        | {
            readonly kind: "write-exclude-block" | "exclude-block-present";
            readonly expectedBlockDigest: LibraryContentDigest;
          };
      readonly steps: ReadonlyArray<CopyRemoveStepKind>;
      readonly preconditionDigest: string;
    }
  | {
      readonly status: "refused";
      readonly reason: CopyUpdateRefusalReason;
      readonly classification?: CopyTreeClassification;
      readonly guidance?: string;
    };

export type CopyRemoveApplyInput = CopyInstallApplyInput;

export interface CopyDependencies {
  readonly platform: NodeJS.Platform;
  readonly architecture: NodeJS.Architecture;
  readonly sql: SqlClient.SqlClient;
  readonly library: PackageLibrary["Service"];
  readonly targets: SkillMutationTarget["Service"];
  readonly worker: Worker.SkillMutationWorker["Service"];
  readonly excludes: Excludes.GitSkillExcludes["Service"];
  readonly reviews: Reviews.SkillOperationReviews["Service"];
  readonly journal: Journal.SkillOperationJournal["Service"];
  readonly executor: Executor.SkillOperationExecutor["Service"];
  readonly placementStore: SkillPlacementStore["Service"];
  readonly source?: SkillMutationSource["Service"] | undefined;
}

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

function copyInstallPreconditionDigest(input: {
  readonly witness: SkillCheckoutWitness;
  readonly targetIdentity: SkillOps.SkillOperationTargetIdentity;
  readonly leaf: string;
  readonly ref: LibraryMaterializeRef;
  readonly provenanceKind: CopyProvenanceKind;
  readonly portableDigest: string | null;
  readonly descriptorDigest: LibraryContentDigest;
  readonly git: CopyInstallGitPlan;
  readonly steps: ReadonlyArray<CopyInstallStepKind>;
}): string {
  return copySha256Hex(JSON.stringify(["t3-skill-copy-install-precondition:v1", input]));
}

function copyUpdatePreconditionDigest(input: {
  readonly placementId: SkillPlacementId;
  readonly witness: SkillCheckoutWitness;
  readonly targetIdentity: SkillOps.SkillOperationTargetIdentity;
  readonly leaf: string;
  readonly beforePlacement: CopyBeforePlacement;
  readonly beforeTree: CopyObservedTree;
  readonly overwriteEdited: boolean;
  readonly ref: LibraryMaterializeRef;
  readonly provenanceKind: CopyProvenanceKind;
  readonly portableDigest: string | null;
  readonly descriptorDigest: LibraryContentDigest;
  readonly git: CopyInstallGitPlan;
  readonly steps: ReadonlyArray<CopyUpdateStepKind>;
}): string {
  return copySha256Hex(JSON.stringify(["t3-skill-copy-update-precondition:v1", input]));
}

function copyRemovePreconditionDigest(input: {
  readonly placementId: SkillPlacementId;
  readonly witness: SkillCheckoutWitness;
  readonly targetIdentity: SkillOps.SkillOperationTargetIdentity;
  readonly leaf: string;
  readonly beforePlacement: CopyBeforePlacement;
  readonly beforeTree: CopyObservedTree;
  readonly overwriteEdited: boolean;
  readonly git: CopyInstallGitPlan;
  readonly steps: ReadonlyArray<CopyRemoveStepKind>;
}): string {
  return copySha256Hex(JSON.stringify(["t3-skill-copy-remove-precondition:v1", input]));
}

export function toCopyExecutorError(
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

const toExecutorError = toCopyExecutorError;

export function mapPlacementStoreFailure(
  error: SkillPlacementStoreError,
): SkillOperationExecutorError {
  if (
    error.reason === "target-conflict" ||
    error.reason === "physical-conflict" ||
    error.reason === "version-conflict"
  ) {
    return toExecutorError("target-conflict", error);
  }
  if (error.reason === "limit" || error.reason === "invalid-input") {
    return toExecutorError("invalid-plan", error);
  }
  return toExecutorError("storage-error", error);
}

export function mapPlacementSettlementFailure(
  error: SkillPlacementStoreError,
): SkillOperationSettlementError {
  if (
    error.reason === "target-conflict" ||
    error.reason === "physical-conflict" ||
    error.reason === "version-conflict"
  ) {
    return new SkillOperationSettlementError({ reason: "placement-conflict", cause: error });
  }
  return new SkillOperationSettlementError({ reason: "invalid-settlement", cause: error });
}

export function mapJournalFailure(error: unknown): SkillOperationExecutorError {
  if (isSqlError(error)) {
    return toExecutorError("storage-error", error);
  }
  if (
    typeof error === "object" &&
    error !== null &&
    "_tag" in error &&
    error._tag === "SkillOperationJournalRefused" &&
    "reason" in error
  ) {
    const reason = error.reason as SkillOps.SkillOperationRefusalReason;
    if (reason === "undo-capacity") {
      return toExecutorError("undo-capacity", error, COPY_REFUSAL_GUIDANCE["undo-capacity"]);
    }
    if (reason === "undo-unavailable") {
      return toExecutorError("undo-unavailable", error, COPY_REFUSAL_GUIDANCE["undo-unavailable"]);
    }
    return toExecutorError(reason, error);
  }
  return toExecutorError("storage-error", error);
}

export const planOwnedGitExcludesForPreview = Effect.fn("skillCopy.planOwnedGitExcludesForPreview")(
  function* (
    deps: Pick<CopyDependencies, "excludes">,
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
  deps: Pick<CopyDependencies, "excludes">,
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

interface ProvedOwnedCopySnapshot {
  readonly placementId: SkillPlacementId;
  readonly witness: SkillCheckoutWitness;
  readonly proved: ProvedTarget;
  readonly leaf: string;
  readonly beforePlacement: CopyBeforePlacement;
  readonly beforeTree: CopyObservedTree;
  readonly summary: SkillTreeSummary;
  readonly sourceGeneration: Reviews.SkillReviewGenerationBinding | null;
}

type OwnedCopyProofOutcome =
  | { readonly ok: true; readonly snapshot: ProvedOwnedCopySnapshot }
  | {
      readonly ok: false;
      readonly reason: CopyUpdateRefusalReason;
      readonly classification?: CopyTreeClassification;
      readonly guidance?: string;
    };

const verifyOptionalSourceWitness = Effect.fn("skillCopy.verifyOptionalSourceWitness")(function* (
  deps: Pick<CopyDependencies, "source">,
  input: {
    readonly session: SkillMutationSession;
    readonly sourceWitness: SkillMutationSourceRef | undefined;
    readonly witness: SkillCheckoutWitness;
    readonly proved: ProvedTarget;
    readonly leaf: string;
    readonly entryIdentity: { readonly dev: bigint; readonly ino: bigint };
  },
): Effect.fn.Return<
  | { readonly ok: true; readonly generation: Reviews.SkillReviewGenerationBinding | null }
  | {
      readonly ok: false;
      readonly reason: CopyUpdateRefusalReason;
      readonly guidance?: string;
    },
  never
> {
  if (input.sourceWitness === undefined) {
    return { ok: true, generation: null };
  }
  if (deps.source === undefined) {
    return {
      ok: false,
      reason: "placement-unavailable",
      guidance: COPY_REFUSAL_GUIDANCE["placement-unavailable"],
    };
  }
  const sourceResult = yield* Effect.result(
    deps.source.proveSourceWithGeneration(
      input.session,
      input.sourceWitness,
      input.witness.requested,
    ),
  );
  if (Result.isFailure(sourceResult)) {
    const failure = sourceResult.failure;
    if (failure._tag === "SkillMutationTargetError") {
      return {
        ok: false,
        reason: failure.reason,
        ...(failure.reason === "protected" ? { guidance: COPY_REFUSAL_GUIDANCE.protected } : {}),
      };
    }
    if (failure.reason === "scope-required") {
      return { ok: false, reason: "scope-required" };
    }
    if (failure.reason === "checkout-fallback") {
      return { ok: false, reason: "checkout-fallback" };
    }
    if (failure.reason === "snapshot-expired") {
      return { ok: false, reason: "expired" };
    }
    return { ok: false, reason: "invalid-evidence" };
  }
  const { proved: sourceProved, generation } = sourceResult.success;
  const matchesOwnedPlacement =
    sourceProved.targetIdentity === input.proved.targetIdentity &&
    sourceProved.rootKind === input.proved.rootKind &&
    sourceProved.projectId === input.proved.projectId &&
    sourceProved.checkoutKey === input.proved.checkoutKey &&
    sameIdentity(sourceProved.boundary.identity, input.proved.boundary.identity) &&
    sameIdentity(sourceProved.parent.identity, input.proved.parent.identity) &&
    sourceProved.leaf === input.leaf &&
    sourceProved.entry.kind === "present" &&
    sourceProved.entry.type === "Directory" &&
    sameIdentity(sourceProved.entry.identity, input.entryIdentity);
  if (!matchesOwnedPlacement) {
    return {
      ok: false,
      reason: "target-conflict",
      guidance: COPY_REFUSAL_GUIDANCE["target-conflict"],
    };
  }
  return { ok: true, generation };
});

const proveAndClassifyOwnedCopyForPreview = Effect.fn(
  "skillCopy.proveAndClassifyOwnedCopyForPreview",
)(function* (
  deps: Pick<CopyDependencies, "placementStore" | "targets" | "worker" | "source">,
  input: {
    readonly action: CopyMutationAction;
    readonly overwriteEdited: boolean;
    readonly session: SkillMutationSession;
    readonly placementId: SkillPlacementId;
    readonly sourceWitness?: SkillMutationSourceRef | undefined;
  },
): Effect.fn.Return<OwnedCopyProofOutcome, never> {
  const decideFor = (classificationInput: CopyTreeClassificationInput) =>
    decideCopyMutationAccess({
      action: input.action,
      classification: classifyCopyTree(classificationInput),
      overwriteEdited: input.overwriteEdited,
      alreadyCurrentTarget: false,
    });
  const refuseByClassification = (
    classificationInput: CopyTreeClassificationInput,
  ): Extract<OwnedCopyProofOutcome, { readonly ok: false }> => {
    const decision = decideFor(classificationInput);
    if (decision.kind === "refuse") {
      return {
        ok: false,
        reason: decision.reason,
        classification: decision.classification,
        guidance: decision.guidance,
      };
    }
    return {
      ok: false,
      reason: "placement-unavailable",
      guidance: COPY_REFUSAL_GUIDANCE["placement-unavailable"],
    };
  };

  const foundResult = yield* Effect.result(
    deps.placementStore.findPlacementById(input.placementId),
  );
  if (Result.isFailure(foundResult)) {
    const failure = foundResult.failure;
    if (failure._tag === "SkillPlacementStoreError" && failure.reason === "invalid-input") {
      return refuseByClassification({ ownership: "not-ours" });
    }
    return { ok: false, reason: "storage-error" };
  }
  if (Option.isNone(foundResult.success)) {
    return refuseByClassification({ ownership: "not-ours" });
  }

  const { placement, realizations } = foundResult.success.value;
  const realization = realizations.length === 1 ? realizations[0] : undefined;
  if (
    placement.mode !== "copy" ||
    placement.intent !== "active" ||
    placement.installedFingerprint === null ||
    realization === undefined ||
    realization.aliasKind !== "neutral" ||
    realization.entryIdentity === null ||
    realization.treeFingerprint === null ||
    realization.leaf !== placement.leaf ||
    realization.leafKey !== placement.leafKey
  ) {
    return refuseByClassification({ ownership: "not-ours" });
  }

  const witness = realization.checkoutLocator;
  const provedResult = yield* Effect.result(
    deps.targets.proveOwnedDestination(
      input.session,
      witness,
      placement.leaf,
      realization.entryIdentity,
    ),
  );
  if (Result.isFailure(provedResult)) {
    const reason = provedResult.failure.reason;
    if (reason === "protected") {
      return { ok: false, reason, guidance: COPY_REFUSAL_GUIDANCE.protected };
    }
    if (reason === "parent-missing" && witness.requested.kind === "checkout") {
      return { ok: false, reason, guidance: WORKTREE_PARENT_MISSING_GUIDANCE };
    }
    return { ok: false, reason };
  }
  const proved = provedResult.success;
  if (
    proved.checkoutWitness === undefined ||
    !hasExactNeutralParentPath(proved.boundary.path, proved.parent.path)
  ) {
    return { ok: false, reason: "alternate-parent" };
  }
  if (!sameSkillCheckoutWitness(proved.checkoutWitness, witness)) {
    return { ok: false, reason: "wrong-checkout" };
  }
  const ownedRootId = skillPhysicalRootKey({
    boundaryIdentity: proved.boundary.identity,
    rootFamily: "neutral",
  });
  if (ownedRootId !== realization.ownedRootId) {
    return { ok: false, reason: "wrong-checkout" };
  }

  if (proved.entry.kind === "absent") {
    return refuseByClassification({ ownership: "owned", disk: { kind: "absent" } });
  }
  if (proved.entry.type !== "Directory") {
    return refuseByClassification({ ownership: "owned", disk: { kind: "non-directory" } });
  }
  if (proved.leaf !== placement.leaf) {
    return refuseByClassification({ ownership: "owned", disk: { kind: "wrong-case" } });
  }
  if (!sameIdentity(proved.entry.identity, realization.entryIdentity)) {
    return refuseByClassification({ ownership: "owned", disk: { kind: "different-identity" } });
  }
  if (!proved.operationClasses.includes("filesystem")) {
    return refuseByClassification({ ownership: "owned", disk: { kind: "different-identity" } });
  }

  const witnessCheck = yield* verifyOptionalSourceWitness(deps, {
    session: input.session,
    sourceWitness: input.sourceWitness,
    witness,
    proved,
    leaf: placement.leaf,
    entryIdentity: realization.entryIdentity,
  });
  if (!witnessCheck.ok) {
    return witnessCheck;
  }

  const observedResult = yield* Effect.result(deps.worker.observe(proved));
  if (Result.isFailure(observedResult)) {
    const failure = observedResult.failure;
    if (failure.reason === "unsupported") {
      return { ok: false, reason: "unsupported-platform" };
    }
    if (isSkillTreeObservationError(failure.cause) && failure.cause.reason === "limit") {
      const limitRefusal = copyObservationLimitRefusal(failure.cause.limitKind);
      return { ok: false, reason: limitRefusal.reason, guidance: limitRefusal.guidance };
    }
    return { ok: false, reason: "placement-unavailable" };
  }
  const observed = observedResult.success;
  if (observed.kind === "absent") {
    return refuseByClassification({ ownership: "owned", disk: { kind: "absent" } });
  }
  if (
    observed.kind !== "tree-summary" ||
    !sameIdentity(observed.identity, realization.entryIdentity)
  ) {
    return refuseByClassification({ ownership: "owned", disk: { kind: "different-identity" } });
  }

  const accessDecision = decideFor({
    ownership: "owned",
    disk: {
      kind: "owned-directory",
      rawFingerprintMatchesInstalled: observed.rawFingerprint === placement.installedFingerprint,
    },
  });
  if (accessDecision.kind === "refuse") {
    return {
      ok: false,
      reason: accessDecision.reason,
      classification: accessDecision.classification,
      guidance: accessDecision.guidance,
    };
  }
  const classification = accessDecision.classification;

  const beforePlacement: CopyBeforePlacement = {
    placementId: placement.placementId,
    packageId: placement.packageId,
    revisionId: placement.revisionId,
    componentId: placement.componentId,
    installedFingerprint: placement.installedFingerprint,
    rowVersion: placement.rowVersion,
    realizationCheckoutKey: realization.checkoutKey,
    ownedRootId: realization.ownedRootId,
  };
  const beforeTree: CopyObservedTree = {
    identity: serializeSkillIdentity(observed.identity),
    digest: observed.digest,
    descriptorDigest: observed.descriptorDigest,
    rawFingerprint: observed.rawFingerprint,
    classification,
  };

  return {
    ok: true,
    snapshot: {
      placementId: placement.placementId,
      witness,
      proved,
      leaf: placement.leaf,
      beforePlacement,
      beforeTree,
      summary: observed,
      sourceGeneration: witnessCheck.generation,
    },
  };
});

const proveOwnedCopyForSeal = Effect.fn("skillCopy.proveOwnedCopyForSeal")(function* (
  deps: Pick<CopyDependencies, "placementStore" | "targets" | "worker" | "excludes">,
  input: {
    readonly session: SkillMutationSession;
    readonly environmentId: EnvironmentId;
    readonly targetIdentity: SkillOps.SkillOperationTargetIdentity;
    readonly witness: SkillCheckoutWitness;
    readonly leaf: string;
    readonly beforePlacement: CopyBeforePlacement;
    readonly beforeTree: CopyObservedTree;
    readonly git: CopyInstallGitPlan;
  },
): Effect.fn.Return<ProvedTarget, SkillOperationExecutorError> {
  const found = yield* deps.placementStore
    .findPlacementById(input.beforePlacement.placementId)
    .pipe(
      Effect.mapError((error) =>
        error._tag === "SkillPlacementStoreError"
          ? mapPlacementStoreFailure(error)
          : toExecutorError("storage-error", error),
      ),
    );
  if (Option.isNone(found)) {
    return yield* toExecutorError("changed", undefined, COPY_REFUSAL_GUIDANCE.changed);
  }
  const { placement, realizations } = found.value;
  const realization = realizations.length === 1 ? realizations[0] : undefined;
  const expectedIdentity = parseSkillIdentity(input.beforeTree.identity);
  if (
    placement.mode !== "copy" ||
    placement.intent !== "active" ||
    placement.rowVersion !== input.beforePlacement.rowVersion ||
    placement.packageId !== input.beforePlacement.packageId ||
    placement.revisionId !== input.beforePlacement.revisionId ||
    placement.componentId !== input.beforePlacement.componentId ||
    placement.installedFingerprint !== input.beforePlacement.installedFingerprint ||
    placement.leaf !== input.leaf ||
    realization === undefined ||
    realization.aliasKind !== "neutral" ||
    realization.checkoutKey !== input.beforePlacement.realizationCheckoutKey ||
    realization.ownedRootId !== input.beforePlacement.ownedRootId ||
    realization.entryIdentity === null ||
    !sameIdentity(realization.entryIdentity, expectedIdentity) ||
    !sameSkillCheckoutWitness(realization.checkoutLocator, input.witness)
  ) {
    return yield* toExecutorError("changed", undefined, COPY_REFUSAL_GUIDANCE.changed);
  }

  const proved = yield* deps.targets
    .proveOwnedDestination(input.session, input.witness, input.leaf, expectedIdentity)
    .pipe(
      Effect.mapError((error) =>
        toExecutorError(
          "changed",
          error,
          error.reason === "protected"
            ? COPY_REFUSAL_GUIDANCE.protected
            : COPY_REFUSAL_GUIDANCE.changed,
        ),
      ),
    );
  if (
    proved.targetIdentity !== input.targetIdentity ||
    !hasExactNeutralParentPath(proved.boundary.path, proved.parent.path) ||
    proved.checkoutWitness === undefined ||
    !sameSkillCheckoutWitness(proved.checkoutWitness, input.witness) ||
    proved.leaf !== input.leaf ||
    proved.entry.kind !== "present" ||
    proved.entry.type !== "Directory" ||
    !sameIdentity(proved.entry.identity, expectedIdentity) ||
    !proved.operationClasses.includes("filesystem")
  ) {
    return yield* toExecutorError("changed", undefined, COPY_REFUSAL_GUIDANCE.changed);
  }

  yield* verifyGitStateForSeal(deps, {
    proved,
    environmentId: input.environmentId,
    git: input.git,
  });

  const observed = yield* deps.worker.observe(proved).pipe(
    Effect.mapError((error) => {
      if (isSkillTreeObservationError(error.cause) && error.cause.reason === "limit") {
        const limitRefusal = copyObservationLimitRefusal(error.cause.limitKind);
        return toExecutorError(limitRefusal.reason, error, limitRefusal.guidance);
      }
      return error.reason === "conflict"
        ? toExecutorError("changed", error, COPY_REFUSAL_GUIDANCE.changed)
        : toExecutorError("placement-unavailable", error);
    }),
  );
  if (
    observed.kind !== "tree-summary" ||
    !matchesSerializedSkillIdentity(observed.identity, input.beforeTree.identity) ||
    observed.digest !== input.beforeTree.digest ||
    observed.descriptorDigest !== input.beforeTree.descriptorDigest ||
    observed.rawFingerprint !== input.beforeTree.rawFingerprint
  ) {
    return yield* toExecutorError("changed", undefined, COPY_REFUSAL_GUIDANCE.changed);
  }
  return proved;
});

const captureOwnedCopyPreimageInSeal = Effect.fn("skillCopy.captureOwnedCopyPreimageInSeal")(
  function* (
    deps: Pick<CopyDependencies, "journal" | "worker">,
    input: {
      readonly proved: ProvedTarget;
      readonly beforeTree: CopyObservedTree;
      readonly overCapReason?: "preimage-too-large" | "undo-unavailable";
      readonly related?: { readonly opId: SkillOps.SkillOperationId; readonly purpose: "undo" };
    },
  ): Effect.fn.Return<
    Journal.SkillOperationStagedArchive,
    SkillOperationExecutorError,
    Scope.Scope
  > {
    const slot = yield* deps.journal
      .allocateCaptureSlot(input.related === undefined ? undefined : { related: input.related })
      .pipe(Effect.mapError(mapJournalFailure));
    const expectedIdentity = parseSkillIdentity(input.beforeTree.identity);

    const capturedResult = yield* Effect.result(
      deps.worker.captureTree(input.proved, slot.locator, {
        expected: {
          identity: expectedIdentity,
          digest: input.beforeTree.digest,
        },
        maxArchiveBytes: slot.maxBytes,
      }),
    );

    if (Result.isFailure(capturedResult)) {
      yield* Effect.ignore(slot.abort());
      const workerError = capturedResult.failure;
      if (isSkillTreeObservationError(workerError.cause) && workerError.cause.reason === "limit") {
        const limitRefusal = copyObservationLimitRefusal(workerError.cause.limitKind);
        return yield* toExecutorError(limitRefusal.reason, workerError, limitRefusal.guidance);
      }
      if (workerError.reason === "conflict") {
        return yield* toExecutorError("changed", workerError, COPY_REFUSAL_GUIDANCE.changed);
      }
      return yield* toExecutorError("placement-unavailable", workerError);
    }

    const captured = capturedResult.success;
    if (captured.kind === "too-large") {
      yield* Effect.ignore(slot.abort());
      const reason = input.overCapReason ?? "preimage-too-large";
      return yield* toExecutorError(reason, undefined, COPY_REFUSAL_GUIDANCE[reason]);
    }
    if (captured.kind === "not-reproducible") {
      yield* Effect.ignore(slot.abort());
      return yield* toExecutorError(
        "not-reproducible",
        undefined,
        COPY_REFUSAL_GUIDANCE["not-reproducible"],
      );
    }

    if (
      !sameIdentity(captured.image.identity, expectedIdentity) ||
      captured.image.digest !== input.beforeTree.digest ||
      captured.image.descriptorDigest !== input.beforeTree.descriptorDigest ||
      captured.image.rawFingerprint !== input.beforeTree.rawFingerprint
    ) {
      yield* Effect.ignore(slot.abort());
      return yield* toExecutorError("changed", undefined, COPY_REFUSAL_GUIDANCE.changed);
    }

    const recorded = yield* Effect.result(slot.recordCaptured(captured.archive.fileIdentity));
    if (Result.isFailure(recorded)) {
      yield* Effect.ignore(slot.abort());
      return yield* mapJournalFailure(recorded.failure);
    }

    return {
      kind: "staged-archive",
      slot,
      sha256: captured.archive.sha256,
      byteLength: captured.archive.byteLength,
      fileIdentity: captured.archive.fileIdentity,
    };
  },
);

export const sealOwnedCopyQuarantinePlan = Effect.fn("skillCopy.sealOwnedCopyQuarantinePlan")(
  function* (
    deps: CopyDependencies,
    input: {
      readonly session: SkillMutationSession;
      readonly environmentId: EnvironmentId;
      readonly targetIdentity: SkillOps.SkillOperationTargetIdentity;
      readonly checkLive?: Effect.Effect<boolean, SqlError.SqlError> | undefined;
      readonly observer: ReturnType<typeof makeCopyOperationObserver>;
      readonly kind: "update" | "remove-copy";
      readonly preconditionDigest: string;
      readonly witness: SkillCheckoutWitness;
      readonly leaf: string;
      readonly beforePlacement: CopyBeforePlacement;
      readonly beforeTree: CopyObservedTree;
      readonly git: CopyInstallGitPlan;
      readonly persistedPlan:
        | CopyUpdatePersistedPlan
        | CopyRemovePersistedPlan
        | CopyUndoInstallPersistedPlan
        | CopyUndoUpdatePersistedPlan;
      readonly overCapReason?: "preimage-too-large" | "undo-unavailable";
      readonly related?: { readonly opId: SkillOps.SkillOperationId; readonly purpose: "undo" };
      readonly publish: CopyStepPublishSource | null;
      readonly placementWrite:
        | { readonly kind: "delete" }
        | {
            readonly kind: "update";
            readonly packageId: LibraryPackageId;
            readonly revisionId: LibraryRevisionId;
            readonly componentId: LibraryComponentId;
            readonly nextReceipt: () => {
              readonly installedFingerprint: LibraryContentDigest;
              readonly treeFingerprint: LibraryContentDigest;
              readonly entryIdentity: SkillTreeSummary["identity"];
            } | null;
          };
    },
  ): Effect.fn.Return<Executor.SkillOperationSealedPlan, SkillOperationExecutorError, Scope.Scope> {
    const proved = yield* proveOwnedCopyForSeal(deps, {
      session: input.session,
      environmentId: input.environmentId,
      targetIdentity: input.targetIdentity,
      witness: input.witness,
      leaf: input.leaf,
      beforePlacement: input.beforePlacement,
      beforeTree: input.beforeTree,
      git: input.git,
    });

    if (input.related !== undefined) {
      const currentPlacement = yield* deps.placementStore
        .findPlacementById(input.beforePlacement.placementId)
        .pipe(
          Effect.mapError((error) =>
            error._tag === "SkillPlacementStoreError"
              ? mapPlacementStoreFailure(error)
              : toExecutorError("storage-error", error),
          ),
        );
      if (
        Option.isNone(currentPlacement) ||
        currentPlacement.value.placement.lastOperationId !== input.related.opId
      ) {
        return yield* toExecutorError("changed", undefined, COPY_REFUSAL_GUIDANCE.changed);
      }
    }

    const expectedEntryIdentity = parseSkillIdentity(input.beforeTree.identity);
    let commitApplied: NonNullable<Executor.SkillOperationSealedPlan["commitApplied"]>;
    if (input.placementWrite.kind === "delete") {
      const validatedDeleteDraft = yield* deps.placementStore
        .validateCopyPlacementDeleteDraft({
          placementId: input.beforePlacement.placementId,
          expectedRowVersion: input.beforePlacement.rowVersion,
          realizationCheckoutKey: input.beforePlacement.realizationCheckoutKey,
          expectedOwnedRootId: input.beforePlacement.ownedRootId,
          expectedEntryIdentity,
        })
        .pipe(Effect.mapError(mapPlacementStoreFailure));
      commitApplied = Effect.fn("skillCopy.quarantine.commitDelete")(function* () {
        yield* deps.placementStore.deleteCopyPlacementCas(validatedDeleteDraft).pipe(
          Effect.catchTags({
            SkillPlacementStoreError: (error) => Effect.fail(mapPlacementSettlementFailure(error)),
          }),
        );
      });
    } else {
      const updateWrite = input.placementWrite;
      const validatedUpdateDraft = yield* deps.placementStore
        .validateCopyPlacementUpdateDraft({
          placementId: input.beforePlacement.placementId,
          expectedRowVersion: input.beforePlacement.rowVersion,
          realizationCheckoutKey: input.beforePlacement.realizationCheckoutKey,
          expectedOwnedRootId: input.beforePlacement.ownedRootId,
          expectedEntryIdentity,
          packageId: updateWrite.packageId,
          revisionId: updateWrite.revisionId,
          componentId: updateWrite.componentId,
        })
        .pipe(Effect.mapError(mapPlacementStoreFailure));
      commitApplied = Effect.fn("skillCopy.quarantine.commitUpdate")(function* (opId) {
        const receipt = updateWrite.nextReceipt();
        if (receipt === null) {
          return yield* new SkillOperationSettlementError({ reason: "invalid-settlement" });
        }
        yield* deps.placementStore
          .updateCopyPlacementCas(validatedUpdateDraft, {
            installedFingerprint: receipt.installedFingerprint,
            treeFingerprint: receipt.treeFingerprint,
            entryIdentity: receipt.entryIdentity,
            lastOperationId: opId,
          })
          .pipe(
            Effect.catchTags({
              SkillPlacementStoreError: (error) =>
                Effect.fail(mapPlacementSettlementFailure(error)),
            }),
          );
      });
    }

    const stagedArchive = yield* captureOwnedCopyPreimageInSeal(deps, {
      proved,
      beforeTree: input.beforeTree,
      ...(input.overCapReason === undefined ? {} : { overCapReason: input.overCapReason }),
      ...(input.related === undefined ? {} : { related: input.related }),
    });

    const stepImages = copyPersistedStepImages(input.persistedPlan);
    const steps = yield* buildCopyQuarantineSteps(deps, {
      environmentId: input.environmentId,
      witness: input.witness,
      targetIdentity: proved.targetIdentity,
      leaf: input.leaf,
      git: input.git,
      beforeTree: input.beforeTree,
      stagedArchive,
      steps: input.persistedPlan.steps,
      stepImages,
      publish: input.publish,
    });

    const claims = buildSkillRootClaims({
      scope: input.witness.scope,
      projectId: input.witness.projectId,
      checkoutKey: input.witness.checkoutKey,
      boundaryIdentity: proved.boundary.identity,
      rootFamilies: ["neutral"],
      leafKey: skillLeafKey(input.leaf),
    });
    const checkLive = composeProjectLiveCheck(
      deps.sql,
      input.witness.projectId,
      input.witness.workspaceRoot,
      input.checkLive,
    );

    return {
      kind: input.kind,
      targetIdentity: proved.targetIdentity,
      preconditionDigest: input.preconditionDigest,
      operationClasses: ["filesystem"],
      projectId: input.witness.projectId,
      claims,
      ...(input.related === undefined ? {} : { related: input.related }),
      plan: input.persistedPlan,
      steps,
      ...(checkLive === undefined ? {} : { checkLive }),
      observer: input.observer,
      commitApplied,
    } satisfies Executor.SkillOperationSealedPlan;
  },
);

export const previewCopyInstall = Effect.fn("skillCopy.previewCopyInstall")(function* (
  deps: CopyDependencies,
  input: CopyInstallPreviewInput,
): Effect.fn.Return<CopyInstallPreviewResult, never> {
  const authResult = yield* Effect.result(requireSkillMutationAuthority(input.session));
  if (Result.isFailure(authResult)) {
    return { status: "refused", reason: authResult.failure.reason };
  }

  const normalizedLeaf = input.leaf.normalize("NFC");
  if (
    normalizedLeaf !== input.leaf ||
    !isPortablePathSegment(normalizedLeaf) ||
    isReservedSkillLeafName(normalizedLeaf)
  ) {
    return { status: "refused", reason: "invalid-leaf" };
  }

  if (!isSupportedWorkerHost(deps.platform, deps.architecture)) {
    return { status: "refused", reason: "unsupported-platform" };
  }

  const provedResult = yield* Effect.result(
    deps.targets.proveDestination(input.session, input.destination, normalizedLeaf, {
      observeLink: true,
    }),
  );
  if (Result.isFailure(provedResult)) {
    const reason = provedResult.failure.reason;
    if (reason === "parent-missing" && input.destination.kind === "checkout") {
      return { status: "refused", reason, guidance: WORKTREE_PARENT_MISSING_GUIDANCE };
    }
    return { status: "refused", reason };
  }
  const proved = provedResult.success;
  const witness = proved.checkoutWitness;
  if (
    witness === undefined ||
    !hasExactNeutralParentPath(proved.boundary.path, proved.parent.path)
  ) {
    return { status: "refused", reason: "alternate-parent" };
  }
  if (proved.entry.kind !== "absent") {
    return { status: "refused", reason: "target-occupied" };
  }
  if (!proved.operationClasses.includes("filesystem")) {
    return { status: "refused", reason: "wrong-checkout" };
  }

  const scopeKind = witness.scope === "environment" ? "environment" : "project";
  const ownedRootId = skillPhysicalRootKey({
    boundaryIdentity: proved.boundary.identity,
    rootFamily: "neutral",
  });
  const vacancyResult = yield* Effect.result(
    deps.placementStore.checkFreshCopySlotVacant({
      scopeKind,
      projectId: witness.projectId,
      checkoutKey: witness.checkoutKey,
      rootKind: ".agents/skills",
      ownedRootId,
      leafKey: skillLeafKey(normalizedLeaf),
    }),
  );
  if (Result.isFailure(vacancyResult)) {
    const failure = vacancyResult.failure;
    return {
      status: "refused",
      reason:
        failure._tag === "SkillPlacementStoreError" &&
        failure.reason !== "corrupt-row" &&
        failure.reason !== "version-conflict"
          ? failure.reason
          : "storage-error",
    };
  }
  if (vacancyResult.success.kind !== "vacant") {
    return { status: "refused", reason: vacancyResult.success.kind };
  }

  const realizationCheckoutKey =
    witness.scope === "environment" ? "environment" : (witness.checkoutKey ?? "registered");
  const draftValidation = yield* Effect.result(
    deps.placementStore.validateCopyPlacementDraft({
      scopeKind,
      projectId: witness.projectId,
      placementCheckoutKey: witness.scope === "environment" ? null : witness.checkoutKey,
      realizationCheckoutKey,
      rootKind: ".agents/skills",
      leaf: normalizedLeaf,
      packageId: input.ref.packageId,
      revisionId: input.ref.revisionId,
      componentId: input.ref.componentId,
      ownedRootId,
      checkoutLocator: witness,
    }),
  );
  if (Result.isFailure(draftValidation)) {
    return {
      status: "refused",
      reason: draftValidation.failure.reason === "limit" ? "limit" : "invalid-input",
    };
  }

  const gitPreflight = yield* planOwnedGitExcludesForPreview(deps, {
    proved,
    environmentId: input.environmentId,
    verifyPaths: [PREVIEW_SAMPLE_STAGE_SLOT],
  });
  if (!gitPreflight.ok) {
    return { status: "refused", reason: gitPreflight.reason };
  }
  const { gitPlan, needsExcludeWrite } = gitPreflight;

  const packetResult = yield* Effect.result(buildCopyPacket(deps, input.ref, input.spaceHint));
  if (Result.isFailure(packetResult)) {
    return { status: "refused", reason: packetResult.failure };
  }
  const packet = packetResult.success;

  const steps: ReadonlyArray<CopyInstallStepKind> = needsExcludeWrite
    ? ["ensure-git-exclude", "publish-copy"]
    : ["publish-copy"];
  const preconditionDigest = copyInstallPreconditionDigest({
    witness,
    targetIdentity: proved.targetIdentity,
    leaf: normalizedLeaf,
    ref: input.ref,
    provenanceKind: packet.provenanceKind,
    portableDigest: packet.portableDigest,
    descriptorDigest: packet.descriptorDigest,
    git: gitPlan,
    steps,
  });

  const metadata: CopyInstallReviewMetadata = {
    copyReviewVersion: 1,
    mode: "install-copy",
    witness,
    leaf: normalizedLeaf,
    packageId: input.ref.packageId,
    revisionId: input.ref.revisionId,
    componentId: input.ref.componentId,
    ...(input.spaceHint === undefined ? {} : { spaceHint: input.spaceHint }),
    provenanceKind: packet.provenanceKind,
    portableDigest: packet.portableDigest,
    descriptorDigest: packet.descriptorDigest,
    fileCount: packet.fileCount,
    totalBytes: packet.totalBytes,
    git: gitPlan,
    steps,
    preconditionDigest,
  };

  const issuedResult = yield* Effect.result(
    deps.reviews.issue({
      environmentId: input.environmentId,
      sessionId: input.session.sessionId,
      authority: input.session.authority,
      scopes: input.session.scopes,
      operationClass: "filesystem",
      action: "install-copy",
      evidence: {
        targetIdentity: proved.targetIdentity,
        version: preconditionDigest,
        metadata,
      },
    }),
  );
  if (Result.isFailure(issuedResult)) {
    return { status: "refused", reason: issuedResult.failure.reason };
  }

  return {
    status: "ready",
    reviewId: issuedResult.success.reviewId,
    expiresAt: issuedResult.success.expiresAt,
    targetIdentity: proved.targetIdentity,
    projectId: proved.projectId,
    checkoutKey: proved.checkoutKey,
    leaf: normalizedLeaf,
    mode: "copy",
    ref: input.ref,
    provenance: {
      kind: packet.provenanceKind,
      portableDigest: packet.portableDigest,
      descriptorDigest: packet.descriptorDigest,
    },
    files: {
      fileCount: packet.fileCount,
      totalBytes: packet.totalBytes,
      executableCount: packet.executableCount,
    },
    gitEffect:
      gitPlan.kind === "none"
        ? { kind: "none", reason: gitPlan.reason }
        : {
            kind: needsExcludeWrite ? "write-exclude-block" : "exclude-block-present",
            expectedBlockDigest: gitPlan.expectedBlockDigest,
          },
    steps,
    preconditionDigest,
  };
});

const sealCopyInstall = Effect.fn("skillCopy.sealCopyInstall")(function* (
  deps: CopyDependencies,
  input: CopyInstallApplyInput,
  claimedReview: Parameters<Executor.SkillOperationExecuteRequest["seal"]>[0],
  packet: PreparedCopyPacket,
  observer: ReturnType<typeof makeCopyOperationObserver>,
): Effect.fn.Return<Executor.SkillOperationSealedPlan, SkillOperationExecutorError> {
  if (claimedReview.action !== "install-copy") {
    return yield* toExecutorError("review-invalid");
  }
  const decoded = decodeCopyInstallReviewMetadata(claimedReview.evidence.metadata);
  if (Option.isNone(decoded)) {
    return yield* toExecutorError("review-invalid");
  }
  const meta = decoded.value;

  const proved = yield* deps.targets
    .proveDestination(input.session, meta.witness.requested, meta.leaf, { observeLink: true })
    .pipe(Effect.mapError((error) => toExecutorError("changed", error)));
  if (
    proved.targetIdentity !== claimedReview.evidence.targetIdentity ||
    proved.entry.kind !== "absent" ||
    !hasExactNeutralParentPath(proved.boundary.path, proved.parent.path) ||
    proved.checkoutWitness === undefined ||
    !sameSkillCheckoutWitness(proved.checkoutWitness, meta.witness) ||
    !proved.operationClasses.includes("filesystem")
  ) {
    return yield* toExecutorError("changed");
  }
  yield* verifyGitStateForSeal(deps, {
    proved,
    environmentId: input.environmentId,
    git: meta.git,
  });

  const scopeKind = meta.witness.scope === "environment" ? "environment" : "project";
  const ownedRootId = skillPhysicalRootKey({
    boundaryIdentity: proved.boundary.identity,
    rootFamily: "neutral",
  });
  const leafKey = skillLeafKey(meta.leaf);
  const vacancy = yield* deps.placementStore
    .checkFreshCopySlotVacant({
      scopeKind,
      projectId: meta.witness.projectId,
      checkoutKey: meta.witness.checkoutKey,
      rootKind: ".agents/skills",
      ownedRootId,
      leafKey,
    })
    .pipe(
      Effect.mapError((error) =>
        error._tag === "SkillPlacementStoreError"
          ? mapPlacementStoreFailure(error)
          : toExecutorError("storage-error", error),
      ),
    );
  if (vacancy.kind !== "vacant") {
    return yield* toExecutorError("target-conflict");
  }

  const persistedPlan: CopyInstallPersistedPlan = {
    copyVersion: 1,
    mode: "install-copy",
    witness: meta.witness,
    leaf: meta.leaf,
    packageId: meta.packageId,
    revisionId: meta.revisionId,
    componentId: meta.componentId,
    provenanceKind: meta.provenanceKind,
    portableDigest: meta.portableDigest,
    descriptorDigest: meta.descriptorDigest,
    fileCount: meta.fileCount,
    totalBytes: meta.totalBytes,
    git: meta.git,
    steps: meta.steps,
  };
  const stepImages = copyInstallStepImages(persistedPlan);
  let publishedImage: SkillTreeImage | null = null;
  const steps = yield* buildCopyPublishOnlySteps(deps, {
    environmentId: input.environmentId,
    witness: meta.witness,
    targetIdentity: proved.targetIdentity,
    leaf: meta.leaf,
    git: meta.git,
    steps: persistedPlan.steps,
    stepImages,
    publish: {
      kind: "copy",
      copyPlan: packet.copyPlan,
      onPublished: (image) => {
        publishedImage = image;
      },
    },
  });

  const realizationCheckoutKey =
    meta.witness.scope === "environment"
      ? "environment"
      : (meta.witness.checkoutKey ?? "registered");
  const validatedDraft = yield* deps.placementStore
    .validateCopyPlacementDraft({
      scopeKind,
      projectId: meta.witness.projectId,
      placementCheckoutKey: meta.witness.scope === "environment" ? null : meta.witness.checkoutKey,
      realizationCheckoutKey,
      rootKind: ".agents/skills",
      leaf: meta.leaf,
      packageId: meta.packageId,
      revisionId: meta.revisionId,
      componentId: meta.componentId,
      ownedRootId,
      checkoutLocator: meta.witness,
    })
    .pipe(Effect.mapError(mapPlacementStoreFailure));

  const claims = buildSkillRootClaims({
    scope: meta.witness.scope,
    projectId: meta.witness.projectId,
    checkoutKey: meta.witness.checkoutKey,
    boundaryIdentity: proved.boundary.identity,
    rootFamilies: ["neutral"],
    leafKey,
  });
  const checkLive = composeProjectLiveCheck(
    deps.sql,
    meta.witness.projectId,
    meta.witness.workspaceRoot,
    input.checkLive,
  );

  return {
    kind: "install-copy",
    targetIdentity: proved.targetIdentity,
    preconditionDigest: meta.preconditionDigest,
    operationClasses: ["filesystem"],
    projectId: meta.witness.projectId,
    claims,
    plan: persistedPlan,
    steps,
    ...(checkLive === undefined ? {} : { checkLive }),
    observer,
    commitApplied: Effect.fn("skillCopy.commitApplied")(function* (opId) {
      if (publishedImage === null) {
        return yield* new SkillOperationSettlementError({ reason: "invalid-settlement" });
      }
      yield* deps.placementStore
        .insertCopyPlacement(validatedDraft, {
          installedFingerprint: publishedImage.rawFingerprint,
          treeFingerprint: publishedImage.digest,
          entryIdentity: publishedImage.identity,
          lastOperationId: opId,
        })
        .pipe(
          Effect.catchTags({
            SkillPlacementStoreError: (error) => Effect.fail(mapPlacementSettlementFailure(error)),
          }),
        );
    }),
  } satisfies Executor.SkillOperationSealedPlan;
});

export const applyCopyInstall = Effect.fn("skillCopy.applyCopyInstall")(function* (
  deps: CopyDependencies,
  input: CopyInstallApplyInput,
): Effect.fn.Return<Executor.SkillOperationExecuteResult, SkillOperationExecutorError> {
  let preparedPacket: PreparedCopyPacket | null = null;
  const observer = makeCopyOperationObserver({
    targets: deps.targets,
    excludes: deps.excludes,
    worker: deps.worker,
  });

  return yield* deps.executor.execute({
    session: input.session,
    environmentId: input.environmentId,
    reviewId: input.reviewId,
    requestId: input.requestId,
    operationClass: "filesystem",
    direction: "forward",
    prepare: Effect.fn("skillCopy.apply.prepare")(function* (review) {
      if (review.action !== "install-copy") {
        return yield* toExecutorError("review-invalid");
      }
      const decoded = decodeCopyInstallReviewMetadata(review.evidence.metadata);
      if (Option.isNone(decoded)) {
        return yield* toExecutorError("review-invalid");
      }
      const meta = decoded.value;
      preparedPacket = yield* prepareCopyPacketForReview(deps, {
        ref: {
          packageId: meta.packageId,
          revisionId: meta.revisionId,
          componentId: meta.componentId,
        },
        ...(meta.spaceHint === undefined ? {} : { spaceHint: meta.spaceHint }),
        provenanceKind: meta.provenanceKind,
        portableDigest: meta.portableDigest,
        descriptorDigest: meta.descriptorDigest,
        fileCount: meta.fileCount,
        totalBytes: meta.totalBytes,
      });
    }),
    seal: Effect.fn("skillCopy.apply.seal")(function* (claimedReview) {
      if (preparedPacket === null) {
        return yield* toExecutorError("review-invalid");
      }
      return yield* sealCopyInstall(deps, input, claimedReview, preparedPacket, observer);
    }),
  });
});

export const previewCopyUpdate = Effect.fn("skillCopy.previewCopyUpdate")(function* (
  deps: CopyDependencies,
  input: CopyUpdatePreviewInput,
): Effect.fn.Return<CopyUpdatePreviewResult, never> {
  const authResult = yield* Effect.result(requireSkillMutationAuthority(input.session));
  if (Result.isFailure(authResult)) {
    return { status: "refused", reason: authResult.failure.reason };
  }
  if (!isSupportedWorkerHost(deps.platform, deps.architecture)) {
    return { status: "refused", reason: "unsupported-platform" };
  }

  const overwriteEdited = input.overwriteEdited === true;
  const owned = yield* proveAndClassifyOwnedCopyForPreview(deps, {
    action: "update-copy",
    overwriteEdited,
    session: input.session,
    placementId: input.placementId,
    sourceWitness: input.sourceWitness,
  });
  if (!owned.ok) {
    return {
      status: "refused",
      reason: owned.reason,
      ...(owned.classification === undefined ? {} : { classification: owned.classification }),
      ...(owned.guidance === undefined ? {} : { guidance: owned.guidance }),
    };
  }
  const { snapshot } = owned;

  const packetResult = yield* Effect.result(buildCopyPacket(deps, input.ref, input.spaceHint));
  if (Result.isFailure(packetResult)) {
    return { status: "refused", reason: packetResult.failure };
  }
  const packet = packetResult.success;

  const alreadyCurrentTarget =
    snapshot.beforePlacement.packageId === input.ref.packageId &&
    snapshot.beforePlacement.revisionId === input.ref.revisionId &&
    snapshot.beforePlacement.componentId === input.ref.componentId &&
    snapshot.beforeTree.descriptorDigest === packet.descriptorDigest;

  const accessDecision = decideCopyMutationAccess({
    action: "update-copy",
    classification: snapshot.beforeTree.classification,
    overwriteEdited,
    alreadyCurrentTarget,
  });
  if (accessDecision.kind === "refuse") {
    return {
      status: "refused",
      reason: accessDecision.reason,
      classification: accessDecision.classification,
      guidance: accessDecision.guidance,
    };
  }
  if (accessDecision.kind === "unchanged") {
    return {
      status: "unchanged",
      placementId: snapshot.placementId,
      targetIdentity: snapshot.proved.targetIdentity,
      leaf: snapshot.leaf,
      classification: "unchanged",
      reason: accessDecision.reason,
      guidance: accessDecision.guidance,
    };
  }

  if (isCopySummaryOverArchiveCap(snapshot.summary)) {
    return {
      status: "refused",
      reason: "preimage-too-large",
      classification: snapshot.beforeTree.classification,
      guidance: COPY_REFUSAL_GUIDANCE["preimage-too-large"],
    };
  }

  const draftCheck = yield* Effect.result(
    deps.placementStore.validateCopyPlacementUpdateDraft({
      placementId: snapshot.placementId,
      expectedRowVersion: snapshot.beforePlacement.rowVersion,
      realizationCheckoutKey: snapshot.beforePlacement.realizationCheckoutKey,
      expectedOwnedRootId: snapshot.beforePlacement.ownedRootId,
      expectedEntryIdentity: parseSkillIdentity(snapshot.beforeTree.identity),
      packageId: input.ref.packageId,
      revisionId: input.ref.revisionId,
      componentId: input.ref.componentId,
    }),
  );
  if (Result.isFailure(draftCheck)) {
    return {
      status: "refused",
      reason: draftCheck.failure.reason === "limit" ? "limit" : "invalid-input",
    };
  }

  const gitPreflight = yield* planOwnedGitExcludesForPreview(deps, {
    proved: snapshot.proved,
    environmentId: input.environmentId,
    verifyPaths: [PREVIEW_SAMPLE_QUARANTINE_SLOT, PREVIEW_SAMPLE_STAGE_SLOT],
  });
  if (!gitPreflight.ok) {
    return { status: "refused", reason: gitPreflight.reason };
  }
  const { gitPlan, needsExcludeWrite } = gitPreflight;

  const steps: ReadonlyArray<CopyUpdateStepKind> = needsExcludeWrite
    ? ["ensure-git-exclude", "quarantine-copy", "publish-copy", "discard-quarantine"]
    : ["quarantine-copy", "publish-copy", "discard-quarantine"];

  const preconditionDigest = copyUpdatePreconditionDigest({
    placementId: snapshot.placementId,
    witness: snapshot.witness,
    targetIdentity: snapshot.proved.targetIdentity,
    leaf: snapshot.leaf,
    beforePlacement: snapshot.beforePlacement,
    beforeTree: snapshot.beforeTree,
    overwriteEdited,
    ref: input.ref,
    provenanceKind: packet.provenanceKind,
    portableDigest: packet.portableDigest,
    descriptorDigest: packet.descriptorDigest,
    git: gitPlan,
    steps,
  });

  const metadata: CopyUpdateReviewMetadata = {
    copyReviewVersion: 1,
    mode: "update-copy",
    placementId: snapshot.placementId,
    witness: snapshot.witness,
    leaf: snapshot.leaf,
    beforePlacement: snapshot.beforePlacement,
    beforeTree: snapshot.beforeTree,
    overwriteEdited,
    packageId: input.ref.packageId,
    revisionId: input.ref.revisionId,
    componentId: input.ref.componentId,
    ...(input.spaceHint === undefined ? {} : { spaceHint: input.spaceHint }),
    provenanceKind: packet.provenanceKind,
    portableDigest: packet.portableDigest,
    descriptorDigest: packet.descriptorDigest,
    fileCount: packet.fileCount,
    totalBytes: packet.totalBytes,
    git: gitPlan,
    steps,
    preconditionDigest,
  };

  const issuedResult = yield* Effect.result(
    deps.reviews.issue({
      environmentId: input.environmentId,
      sessionId: input.session.sessionId,
      authority: input.session.authority,
      scopes: input.session.scopes,
      operationClass: "filesystem",
      action: "update-copy",
      sourceGeneration: snapshot.sourceGeneration,
      evidence: {
        targetIdentity: snapshot.proved.targetIdentity,
        version: preconditionDigest,
        metadata,
      },
    }),
  );
  if (Result.isFailure(issuedResult)) {
    return { status: "refused", reason: issuedResult.failure.reason };
  }

  return {
    status: "ready",
    reviewId: issuedResult.success.reviewId,
    expiresAt: issuedResult.success.expiresAt,
    placementId: snapshot.placementId,
    targetIdentity: snapshot.proved.targetIdentity,
    projectId: snapshot.proved.projectId,
    checkoutKey: snapshot.proved.checkoutKey,
    leaf: snapshot.leaf,
    mode: "copy",
    classification: snapshot.beforeTree.classification,
    overwriteEdited,
    currentRef: {
      packageId: snapshot.beforePlacement.packageId,
      revisionId: snapshot.beforePlacement.revisionId,
      componentId: snapshot.beforePlacement.componentId,
    },
    nextRef: input.ref,
    beforeTree: snapshot.beforeTree,
    provenance: {
      kind: packet.provenanceKind,
      portableDigest: packet.portableDigest,
      descriptorDigest: packet.descriptorDigest,
    },
    files: {
      fileCount: packet.fileCount,
      totalBytes: packet.totalBytes,
      executableCount: packet.executableCount,
    },
    gitEffect:
      gitPlan.kind === "none"
        ? { kind: "none", reason: gitPlan.reason }
        : {
            kind: needsExcludeWrite ? "write-exclude-block" : "exclude-block-present",
            expectedBlockDigest: gitPlan.expectedBlockDigest,
          },
    steps,
    preconditionDigest,
  };
});

const sealCopyUpdate = Effect.fn("skillCopy.sealCopyUpdate")(function* (
  deps: CopyDependencies,
  input: CopyUpdateApplyInput,
  claimedReview: Parameters<Executor.SkillOperationExecuteRequest["seal"]>[0],
  packet: PreparedCopyPacket,
  observer: ReturnType<typeof makeCopyOperationObserver>,
): Effect.fn.Return<Executor.SkillOperationSealedPlan, SkillOperationExecutorError, Scope.Scope> {
  if (claimedReview.action !== "update-copy") {
    return yield* toExecutorError("review-invalid");
  }
  const decoded = decodeCopyUpdateReviewMetadata(claimedReview.evidence.metadata);
  if (Option.isNone(decoded)) {
    return yield* toExecutorError("review-invalid");
  }
  const meta = decoded.value;
  const persistedPlan: CopyUpdatePersistedPlan = {
    copyVersion: 1,
    mode: "update-copy",
    placementId: meta.placementId,
    witness: meta.witness,
    leaf: meta.leaf,
    beforePlacement: meta.beforePlacement,
    beforeTree: meta.beforeTree,
    afterRowVersion: meta.beforePlacement.rowVersion + 1,
    packageId: meta.packageId,
    revisionId: meta.revisionId,
    componentId: meta.componentId,
    provenanceKind: meta.provenanceKind,
    portableDigest: meta.portableDigest,
    descriptorDigest: meta.descriptorDigest,
    fileCount: meta.fileCount,
    totalBytes: meta.totalBytes,
    git: meta.git,
    steps: meta.steps,
  };
  let publishedImage: SkillTreeImage | null = null;
  return yield* sealOwnedCopyQuarantinePlan(deps, {
    session: input.session,
    environmentId: input.environmentId,
    targetIdentity: claimedReview.evidence.targetIdentity,
    checkLive: input.checkLive,
    observer,
    kind: "update",
    preconditionDigest: meta.preconditionDigest,
    witness: meta.witness,
    leaf: meta.leaf,
    beforePlacement: meta.beforePlacement,
    beforeTree: meta.beforeTree,
    git: meta.git,
    persistedPlan,
    publish: {
      kind: "copy",
      copyPlan: packet.copyPlan,
      onPublished: (image) => {
        publishedImage = image;
      },
    },
    placementWrite: {
      kind: "update",
      packageId: meta.packageId,
      revisionId: meta.revisionId,
      componentId: meta.componentId,
      nextReceipt: () =>
        publishedImage === null
          ? null
          : {
              installedFingerprint: publishedImage.rawFingerprint,
              treeFingerprint: publishedImage.digest,
              entryIdentity: publishedImage.identity,
            },
    },
  });
});

export const applyCopyUpdate = Effect.fn("skillCopy.applyCopyUpdate")(function* (
  deps: CopyDependencies,
  input: CopyUpdateApplyInput,
): Effect.fn.Return<Executor.SkillOperationExecuteResult, SkillOperationExecutorError> {
  let preparedPacket: PreparedCopyPacket | null = null;
  const observer = makeCopyOperationObserver({
    targets: deps.targets,
    excludes: deps.excludes,
    worker: deps.worker,
  });

  return yield* deps.executor.execute({
    session: input.session,
    environmentId: input.environmentId,
    reviewId: input.reviewId,
    requestId: input.requestId,
    operationClass: "filesystem",
    direction: "forward",
    prepare: Effect.fn("skillCopy.update.prepare")(function* (review) {
      if (review.action !== "update-copy") {
        return yield* toExecutorError("review-invalid");
      }
      const decoded = decodeCopyUpdateReviewMetadata(review.evidence.metadata);
      if (Option.isNone(decoded)) {
        return yield* toExecutorError("review-invalid");
      }
      const meta = decoded.value;
      preparedPacket = yield* prepareCopyPacketForReview(deps, {
        ref: {
          packageId: meta.packageId,
          revisionId: meta.revisionId,
          componentId: meta.componentId,
        },
        ...(meta.spaceHint === undefined ? {} : { spaceHint: meta.spaceHint }),
        provenanceKind: meta.provenanceKind,
        portableDigest: meta.portableDigest,
        descriptorDigest: meta.descriptorDigest,
        fileCount: meta.fileCount,
        totalBytes: meta.totalBytes,
      });
    }),
    seal: Effect.fn("skillCopy.update.seal")(function* (claimedReview) {
      if (preparedPacket === null) {
        return yield* toExecutorError("review-invalid");
      }
      return yield* sealCopyUpdate(deps, input, claimedReview, preparedPacket, observer);
    }),
  });
});

export const previewCopyRemove = Effect.fn("skillCopy.previewCopyRemove")(function* (
  deps: CopyDependencies,
  input: CopyRemovePreviewInput,
): Effect.fn.Return<CopyRemovePreviewResult, never> {
  const authResult = yield* Effect.result(requireSkillMutationAuthority(input.session));
  if (Result.isFailure(authResult)) {
    return { status: "refused", reason: authResult.failure.reason };
  }
  if (!isSupportedWorkerHost(deps.platform, deps.architecture)) {
    return { status: "refused", reason: "unsupported-platform" };
  }

  const overwriteEdited = input.overwriteEdited === true;
  const owned = yield* proveAndClassifyOwnedCopyForPreview(deps, {
    action: "remove-copy",
    overwriteEdited,
    session: input.session,
    placementId: input.placementId,
    sourceWitness: input.sourceWitness,
  });
  if (!owned.ok) {
    return {
      status: "refused",
      reason: owned.reason,
      ...(owned.classification === undefined ? {} : { classification: owned.classification }),
      ...(owned.guidance === undefined ? {} : { guidance: owned.guidance }),
    };
  }
  const { snapshot } = owned;

  if (isCopySummaryOverArchiveCap(snapshot.summary)) {
    return {
      status: "refused",
      reason: "preimage-too-large",
      classification: snapshot.beforeTree.classification,
      guidance: COPY_REFUSAL_GUIDANCE["preimage-too-large"],
    };
  }

  const draftCheck = yield* Effect.result(
    deps.placementStore.validateCopyPlacementDeleteDraft({
      placementId: snapshot.placementId,
      expectedRowVersion: snapshot.beforePlacement.rowVersion,
      realizationCheckoutKey: snapshot.beforePlacement.realizationCheckoutKey,
      expectedOwnedRootId: snapshot.beforePlacement.ownedRootId,
      expectedEntryIdentity: parseSkillIdentity(snapshot.beforeTree.identity),
    }),
  );
  if (Result.isFailure(draftCheck)) {
    return {
      status: "refused",
      reason: draftCheck.failure.reason === "limit" ? "limit" : "invalid-input",
    };
  }

  const gitPreflight = yield* planOwnedGitExcludesForPreview(deps, {
    proved: snapshot.proved,
    environmentId: input.environmentId,
    verifyPaths: [PREVIEW_SAMPLE_QUARANTINE_SLOT],
  });
  if (!gitPreflight.ok) {
    return { status: "refused", reason: gitPreflight.reason };
  }
  const { gitPlan, needsExcludeWrite } = gitPreflight;

  const steps: ReadonlyArray<CopyRemoveStepKind> = needsExcludeWrite
    ? ["ensure-git-exclude", "quarantine-copy", "discard-quarantine"]
    : ["quarantine-copy", "discard-quarantine"];

  const preconditionDigest = copyRemovePreconditionDigest({
    placementId: snapshot.placementId,
    witness: snapshot.witness,
    targetIdentity: snapshot.proved.targetIdentity,
    leaf: snapshot.leaf,
    beforePlacement: snapshot.beforePlacement,
    beforeTree: snapshot.beforeTree,
    overwriteEdited,
    git: gitPlan,
    steps,
  });

  const metadata: CopyRemoveReviewMetadata = {
    copyReviewVersion: 1,
    mode: "remove-copy",
    placementId: snapshot.placementId,
    witness: snapshot.witness,
    leaf: snapshot.leaf,
    beforePlacement: snapshot.beforePlacement,
    beforeTree: snapshot.beforeTree,
    overwriteEdited,
    git: gitPlan,
    steps,
    preconditionDigest,
  };

  const issuedResult = yield* Effect.result(
    deps.reviews.issue({
      environmentId: input.environmentId,
      sessionId: input.session.sessionId,
      authority: input.session.authority,
      scopes: input.session.scopes,
      operationClass: "filesystem",
      action: "remove-copy",
      sourceGeneration: snapshot.sourceGeneration,
      evidence: {
        targetIdentity: snapshot.proved.targetIdentity,
        version: preconditionDigest,
        metadata,
      },
    }),
  );
  if (Result.isFailure(issuedResult)) {
    return { status: "refused", reason: issuedResult.failure.reason };
  }

  return {
    status: "ready",
    reviewId: issuedResult.success.reviewId,
    expiresAt: issuedResult.success.expiresAt,
    placementId: snapshot.placementId,
    targetIdentity: snapshot.proved.targetIdentity,
    projectId: snapshot.proved.projectId,
    checkoutKey: snapshot.proved.checkoutKey,
    leaf: snapshot.leaf,
    mode: "copy",
    classification: snapshot.beforeTree.classification,
    overwriteEdited,
    currentRef: {
      packageId: snapshot.beforePlacement.packageId,
      revisionId: snapshot.beforePlacement.revisionId,
      componentId: snapshot.beforePlacement.componentId,
    },
    beforeTree: snapshot.beforeTree,
    gitEffect:
      gitPlan.kind === "none"
        ? { kind: "none", reason: gitPlan.reason }
        : {
            kind: needsExcludeWrite ? "write-exclude-block" : "exclude-block-present",
            expectedBlockDigest: gitPlan.expectedBlockDigest,
          },
    steps,
    preconditionDigest,
  };
});

const sealCopyRemove = Effect.fn("skillCopy.sealCopyRemove")(function* (
  deps: CopyDependencies,
  input: CopyRemoveApplyInput,
  claimedReview: Parameters<Executor.SkillOperationExecuteRequest["seal"]>[0],
  observer: ReturnType<typeof makeCopyOperationObserver>,
): Effect.fn.Return<Executor.SkillOperationSealedPlan, SkillOperationExecutorError, Scope.Scope> {
  if (claimedReview.action !== "remove-copy") {
    return yield* toExecutorError("review-invalid");
  }
  const decoded = decodeCopyRemoveReviewMetadata(claimedReview.evidence.metadata);
  if (Option.isNone(decoded)) {
    return yield* toExecutorError("review-invalid");
  }
  const meta = decoded.value;
  const persistedPlan: CopyRemovePersistedPlan = {
    copyVersion: 1,
    mode: "remove-copy",
    placementId: meta.placementId,
    witness: meta.witness,
    leaf: meta.leaf,
    beforePlacement: meta.beforePlacement,
    beforeTree: meta.beforeTree,
    git: meta.git,
    steps: meta.steps,
  };
  return yield* sealOwnedCopyQuarantinePlan(deps, {
    session: input.session,
    environmentId: input.environmentId,
    targetIdentity: claimedReview.evidence.targetIdentity,
    checkLive: input.checkLive,
    observer,
    kind: "remove-copy",
    preconditionDigest: meta.preconditionDigest,
    witness: meta.witness,
    leaf: meta.leaf,
    beforePlacement: meta.beforePlacement,
    beforeTree: meta.beforeTree,
    git: meta.git,
    persistedPlan,
    publish: null,
    placementWrite: { kind: "delete" },
  });
});

export const applyCopyRemove = Effect.fn("skillCopy.applyCopyRemove")(function* (
  deps: CopyDependencies,
  input: CopyRemoveApplyInput,
): Effect.fn.Return<Executor.SkillOperationExecuteResult, SkillOperationExecutorError> {
  const observer = makeCopyOperationObserver({
    targets: deps.targets,
    excludes: deps.excludes,
    worker: deps.worker,
  });

  return yield* deps.executor.execute({
    session: input.session,
    environmentId: input.environmentId,
    reviewId: input.reviewId,
    requestId: input.requestId,
    operationClass: "filesystem",
    direction: "forward",
    seal: Effect.fn("skillCopy.remove.seal")(function* (claimedReview) {
      return yield* sealCopyRemove(deps, input, claimedReview, observer);
    }),
  });
});
