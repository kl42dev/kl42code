import { EnvironmentId, type ProjectId } from "@t3tools/contracts";
import {
  LibraryComponentId,
  LibraryContentDigest,
  LibraryPackageId,
  LibraryRevisionId,
} from "@t3tools/contracts/library";
import * as SkillOps from "@t3tools/contracts/skillOperations";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import * as Excludes from "./GitSkillExcludes.ts";
import * as Target from "./SkillMutationTarget.ts";
import * as Worker from "./SkillMutationWorker.ts";
import type * as Executor from "./SkillOperationExecutor.ts";
import type * as Journal from "./SkillOperationJournal.ts";
import {
  decodeOperationEnvelope,
  isSqlError,
  observeBoundarySlots,
  SkillOperationExecutorError,
  SkillOperationSettlementError,
  type ObservedBoundaryDirectory,
  type SkillJournalOperation,
  type SkillOperationObserver,
  type SkillOperationWorkerProof,
} from "./SkillOperationObservation.ts";
import type * as Reviews from "./SkillOperationReviews.ts";
import {
  SkillPlacementId,
  type SkillPlacementStore,
  type SkillPlacementStoreError,
  type SkillPlacementWithRealizations,
} from "./SkillPlacementStore.ts";
import {
  SkillCheckoutWitnessSchema,
  SkillSerializedIdentitySchema,
  matchesSerializedSkillIdentity,
  parseSkillIdentity,
  sameSkillCheckoutWitness,
  serializeSkillIdentity,
  type SkillCheckoutWitness,
  type SkillSerializedIdentity,
} from "./skillCheckoutWitness.ts";
import {
  COPY_STRICT_SCHEMA,
  CopyBeforePlacementSchema,
  CopyInstallGitPlanSchema,
  CopyObservedTreeSchema,
  copySha256Hex,
  decodeCopyPersistedPlan,
  hasExactNeutralParentPath,
  makeCopyStartupObserver,
  treeFromMatchingReceipt,
  type CopyBeforePlacement,
  type CopyInstallGitPlan,
  type CopyObservedTree,
  type CopyPersistedPlan,
  type CopyStepImagePair,
} from "./skillCopyRecovery.ts";
import {
  copySlotPathForOp,
  makeEnsureGitExcludeStep,
  planOwnedGitExcludesForPreview,
  verifyGitStateForSeal,
  verifyOwnedGitExcludeSlot,
} from "./skillCopySteps.ts";
import { preferKnownIdentity, sameIdentity } from "./skillIdentity.ts";
import * as Preview from "./skillPlacementPreview.ts";
import {
  isSupportedWorkerHost,
  type ObserveSummaryWorkerResult,
} from "./skillMutationWorkerMain.ts";
import {
  buildSkillRootClaims,
  composeProjectLiveCheck,
  skillLeafKey,
  skillPhysicalRootKey,
} from "./skillOperationClaims.ts";
import {
  COPY_REPAIR_REFUSAL_GUIDANCE,
  decideCopyRepair,
  sameCopyRepairDecisionSnapshot,
  type CopyRepairActiveChildState,
  type CopyRepairCheckoutState,
  type CopyRepairDecision,
  type CopyRepairDecisionInput,
  type CopyRepairDecisionSnapshot,
  type CopyRepairDisclosures,
  type CopyRepairDispositionKind,
  type CopyRepairDispositionPlan,
  type CopyRepairEffectKind,
  type CopyRepairObservedLeaf,
  type CopyRepairObservedSlots,
  type CopyRepairPlacementState,
  type CopyRepairRefusalDetail,
  type CopyRepairRefusalReason,
  type CopyRepairSavedArchiveState,
  type CopyRepairSourceStepSnapshot,
} from "./skillOperationRepairDecisions.ts";
import {
  SKILL_TREE_ARCHIVE_HEADER_BYTES,
  SKILL_TREE_ARCHIVE_MAX_BYTES,
} from "./skillTreeArchive.ts";
import type { SkillTreeSummary } from "./skillTreeObservation.ts";

const SAFE_REASON_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u;

const CopyRepairRestoreStepKindSchema = Schema.Literals([
  "ensure-git-exclude",
  "restore-quarantine",
]);
export type CopyRepairRestoreStepKind = typeof CopyRepairRestoreStepKindSchema.Type;

const CopyRepairRestoreSavedStepKindSchema = Schema.Literals([
  "ensure-git-exclude",
  "publish-saved-archive",
]);
export type CopyRepairRestoreSavedStepKind = typeof CopyRepairRestoreSavedStepKindSchema.Type;

const CopyRepairAcknowledgeStepKindSchema = Schema.Literals(["record-repair-ack"]);
type CopyRepairAcknowledgeStepKind = typeof CopyRepairAcknowledgeStepKindSchema.Type;

const CopyRepairObservedLeafSummarySchema = Schema.Struct({
  identity: SkillSerializedIdentitySchema,
  digest: LibraryContentDigest,
  descriptorDigest: LibraryContentDigest,
  rawFingerprint: LibraryContentDigest,
});
type CopyRepairObservedLeafSummary = typeof CopyRepairObservedLeafSummarySchema.Type;

const CopyRepairAcknowledgePublishedTargetSchema = Schema.Struct({
  packageId: LibraryPackageId,
  revisionId: LibraryRevisionId,
  componentId: LibraryComponentId,
  installedFingerprint: LibraryContentDigest,
});
type CopyRepairAcknowledgePublishedTarget = typeof CopyRepairAcknowledgePublishedTargetSchema.Type;

const CopyRepairAcknowledgeObservedLeafKindSchema = Schema.Literals([
  "checkout-gone",
  "checkout-unregistered",
  "absent",
  "reviewed-before-tree",
  "edited-owned-before-tree",
  "published-marked-tree",
  "other-tree",
  "non-directory",
  "wrong-case",
]);
type CopyRepairAcknowledgeObservedLeafKind =
  typeof CopyRepairAcknowledgeObservedLeafKindSchema.Type;

const CopyRepairRestorePersistedPlanSchema = Schema.Struct({
  repairVersion: Schema.Literal(1),
  mode: Schema.Literal("repair-restore"),
  originalOpId: SkillOps.SkillOperationId,
  originalTargetIdentity: SkillOps.SkillOperationTargetIdentity,
  witness: SkillCheckoutWitnessSchema,
  leaf: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255)),
  beforePlacement: CopyBeforePlacementSchema,
  beforeTree: CopyObservedTreeSchema,
  git: CopyInstallGitPlanSchema,
  steps: Schema.Array(CopyRepairRestoreStepKindSchema).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(2),
  ),
});
type CopyRepairRestorePersistedPlan = typeof CopyRepairRestorePersistedPlanSchema.Type;

const CopyRepairRestoreSavedPersistedPlanSchema = Schema.Struct({
  repairVersion: Schema.Literal(1),
  mode: Schema.Literal("repair-restore-saved"),
  originalOpId: SkillOps.SkillOperationId,
  originalTargetIdentity: SkillOps.SkillOperationTargetIdentity,
  archiveOwnerOpId: SkillOps.SkillOperationId,
  archiveStepOrdinal: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 })),
  archiveSha256: LibraryContentDigest,
  archiveByteLength: Schema.Int.check(
    Schema.isBetween({
      minimum: SKILL_TREE_ARCHIVE_HEADER_BYTES,
      maximum: SKILL_TREE_ARCHIVE_MAX_BYTES,
    }),
  ),
  expectedDescriptorDigest: LibraryContentDigest,
  witness: SkillCheckoutWitnessSchema,
  leaf: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255)),
  placementEffect: Schema.Literals(["reconcile-before-placement", "insert-restore-placement"]),
  beforePlacement: Schema.NullOr(CopyBeforePlacementSchema),
  restorePlacement: Schema.NullOr(CopyBeforePlacementSchema),
  beforeTree: Schema.NullOr(CopyObservedTreeSchema),
  preservesPartialQuarantineSlot: Schema.Boolean,
  git: CopyInstallGitPlanSchema,
  steps: Schema.Array(CopyRepairRestoreSavedStepKindSchema).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(2),
  ),
});
type CopyRepairRestoreSavedPersistedPlan = typeof CopyRepairRestoreSavedPersistedPlanSchema.Type;

const CopyRepairAcknowledgePersistedPlanSchema = Schema.Struct({
  repairVersion: Schema.Literal(1),
  mode: Schema.Literal("repair-acknowledge"),
  originalOpId: SkillOps.SkillOperationId,
  priorRepairId: Schema.NullOr(SkillOps.SkillOperationId),
  originalTargetIdentity: SkillOps.SkillOperationTargetIdentity,
  finishDisposition: Schema.Literals(["resolved", "checkout-gone", "checkout-unregistered"]),
  placementEffect: Schema.Literals([
    "delete-before-placement",
    "reconcile-before-placement",
    "reconcile-published-placement",
    "none",
  ]),
  placementId: Schema.NullOr(SkillPlacementId),
  witness: SkillCheckoutWitnessSchema,
  leaf: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255)),
  observedLeafKind: CopyRepairAcknowledgeObservedLeafKindSchema,
  observedLeafSummary: Schema.NullOr(CopyRepairObservedLeafSummarySchema),
  beforePlacement: Schema.NullOr(CopyBeforePlacementSchema),
  beforeTree: Schema.NullOr(CopyObservedTreeSchema),
  publishedTarget: Schema.NullOr(CopyRepairAcknowledgePublishedTargetSchema),
  steps: Schema.Array(CopyRepairAcknowledgeStepKindSchema).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(1),
  ),
});
type CopyRepairAcknowledgePersistedPlan = typeof CopyRepairAcknowledgePersistedPlanSchema.Type;

const CopyRepairPersistedPlanSchema = Schema.Union([
  CopyRepairRestorePersistedPlanSchema,
  CopyRepairRestoreSavedPersistedPlanSchema,
  CopyRepairAcknowledgePersistedPlanSchema,
]);
type CopyRepairPersistedPlan = typeof CopyRepairPersistedPlanSchema.Type;

const CopyRepairDispositionKindSchema = Schema.Literals([
  "restore",
  "restore-saved",
  "acknowledge",
]);

const CopyRepairEffectKindSchema = Schema.Literals([
  "ensure-git-exclude",
  "restore-quarantine",
  "publish-saved-archive",
  "record-repair-ack",
]);

const CopyRepairPlacementEffectSchema = Schema.Literals([
  "reconcile-before-placement",
  "reconcile-published-placement",
  "insert-restore-placement",
  "delete-before-placement",
  "none",
]);

const CopyRepairObservedLeafSchema = Schema.Literals([
  "absent",
  "reviewed-before-tree",
  "edited-owned-before-tree",
  "published-marked-tree",
  "other-tree",
  "non-directory",
  "wrong-case",
]);

const CopyRepairCheckoutUnavailableReasonSchema = Schema.Literals([
  "target-unavailable",
  "wrong-checkout",
  "checkout-fallback",
  "protected",
  "unreadable",
  "symlink",
  "wrong-type",
  "parent-missing",
  "changed",
  "alternate-parent",
  "unowned-repository",
  "read-only-task",
  "scratch",
  "registered-git-file",
  "subdirectory-worktree",
]);

const CopyRepairDecisionInputSchema = Schema.Struct({
  originalMode: Schema.Literals([
    "install-copy",
    "update-copy",
    "remove-copy",
    "undo-install-copy",
    "undo-update-copy",
    "undo-remove-copy",
  ]),
  originalStatus: SkillOps.SkillOperationStatus,
  originalRepairsOpId: Schema.NullOr(Schema.String),
  steps: Schema.Array(
    Schema.Struct({
      ordinal: Schema.Int,
      kind: Schema.Literals([
        "ensure-git-exclude",
        "quarantine-copy",
        "publish-copy",
        "publish-archive",
        "discard-quarantine",
      ]),
      state: Schema.Literals(["pending", "done"]),
      receiptKind: Schema.NullOr(Schema.Literals(["git-exclude", "tree", "absent", "other"])),
    }),
  ),
  activeRepairChild: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("none") }),
    Schema.Struct({ kind: Schema.Literal("pending"), opId: Schema.String }),
    Schema.Struct({ kind: Schema.Literal("repair-required"), opId: Schema.String }),
  ]),
  needsOwnedGitExclude: Schema.Boolean,
  placement: Schema.Literals(["matches-before", "absent", "drifted", "vacant", "occupied-row"]),
  checkout: Schema.Union([
    Schema.Struct({
      kind: Schema.Literal("present"),
      leaf: CopyRepairObservedLeafSchema,
      slots: Schema.Struct({
        quarantine: Schema.Literals(["absent", "intact", "partial", "foreign"]),
        stage: Schema.Literals(["absent", "present"]),
        swap: Schema.Literals(["absent", "present"]),
        priorRepairSlotsPresent: Schema.Boolean,
      }),
    }),
    Schema.Struct({ kind: Schema.Literal("verified-gone") }),
    Schema.Struct({
      kind: Schema.Literal("present-unregistered"),
      remainingSlotPaths: Schema.optionalKey(Schema.Array(Schema.String)),
    }),
    Schema.Struct({
      kind: Schema.Literal("unavailable"),
      reason: CopyRepairCheckoutUnavailableReasonSchema,
    }),
  ]),
  savedArchive: Schema.Literals(["not-applicable", "verified", "missing", "unverifiable"]),
});

const CopyRepairDecisionSnapshotSchema = Schema.Struct({
  input: CopyRepairDecisionInputSchema,
  verifiedArchive: Schema.NullOr(
    Schema.Struct({
      ownerOpId: Schema.String,
      stepOrdinal: Schema.Int,
      sha256: Schema.String,
      byteLength: Schema.Int,
      expectedDescriptorDigest: Schema.String,
    }),
  ),
  offeredDispositions: Schema.Array(CopyRepairDispositionKindSchema),
  selected: Schema.Struct({
    disposition: CopyRepairDispositionKindSchema,
    finishDisposition: Schema.Literals([
      "restored",
      "resolved",
      "checkout-gone",
      "checkout-unregistered",
    ]),
    effects: Schema.Array(CopyRepairEffectKindSchema),
    placementEffect: CopyRepairPlacementEffectSchema,
    priorRepairId: Schema.NullOr(Schema.String),
    requiresSavedArchive: Schema.Boolean,
    preservesPartialQuarantineSlot: Schema.Boolean,
    manualClearNotice: Schema.optionalKey(
      Schema.Struct({
        reason: Schema.Literal("repair-manual-clear"),
        guidance: Schema.String,
      }),
    ),
    disclosures: Schema.Struct({
      checkoutGone: Schema.Boolean,
      checkoutUnregistered: Schema.Boolean,
      releasesOwnership: Schema.Boolean,
      dropsSavedUndo: Schema.Boolean,
      unpinsSourceUndo: Schema.Boolean,
      preservesNewerOwnedEdits: Schema.Boolean,
      unadoptedLeafPreserved: Schema.Boolean,
      reconciledLeafState: Schema.Literals([
        "absent",
        "before-tree",
        "edited-before-tree",
        "published-tree",
        "unadopted-occupant",
        "checkout-gone",
        "checkout-unregistered",
      ]),
      reviewSummary: Schema.optionalKey(Schema.String),
    }),
  }),
});

const CopyRepairRestoreReviewMetadataSchema = Schema.Struct({
  repairReviewVersion: Schema.Literal(1),
  mode: Schema.Literal("repair-restore"),
  originalOpId: SkillOps.SkillOperationId,
  originalTargetIdentity: SkillOps.SkillOperationTargetIdentity,
  witness: SkillCheckoutWitnessSchema,
  leaf: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255)),
  beforePlacement: CopyBeforePlacementSchema,
  beforeTree: CopyObservedTreeSchema,
  git: CopyInstallGitPlanSchema,
  steps: Schema.Array(CopyRepairRestoreStepKindSchema).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(2),
  ),
  decisionSnapshot: CopyRepairDecisionSnapshotSchema,
  preconditionDigest: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
});

const CopyRepairRestoreSavedReviewMetadataSchema = Schema.Struct({
  repairReviewVersion: Schema.Literal(1),
  mode: Schema.Literal("repair-restore-saved"),
  originalOpId: SkillOps.SkillOperationId,
  originalTargetIdentity: SkillOps.SkillOperationTargetIdentity,
  archiveOwnerOpId: SkillOps.SkillOperationId,
  archiveStepOrdinal: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 })),
  archiveSha256: LibraryContentDigest,
  archiveByteLength: Schema.Int.check(
    Schema.isBetween({
      minimum: SKILL_TREE_ARCHIVE_HEADER_BYTES,
      maximum: SKILL_TREE_ARCHIVE_MAX_BYTES,
    }),
  ),
  expectedDescriptorDigest: LibraryContentDigest,
  witness: SkillCheckoutWitnessSchema,
  leaf: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255)),
  placementEffect: Schema.Literals(["reconcile-before-placement", "insert-restore-placement"]),
  beforePlacement: Schema.NullOr(CopyBeforePlacementSchema),
  restorePlacement: Schema.NullOr(CopyBeforePlacementSchema),
  beforeTree: Schema.NullOr(CopyObservedTreeSchema),
  preservesPartialQuarantineSlot: Schema.Boolean,
  git: CopyInstallGitPlanSchema,
  steps: Schema.Array(CopyRepairRestoreSavedStepKindSchema).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(2),
  ),
  decisionSnapshot: CopyRepairDecisionSnapshotSchema,
  preconditionDigest: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
});

const CopyRepairAcknowledgeReviewMetadataSchema = Schema.Struct({
  repairReviewVersion: Schema.Literal(1),
  mode: Schema.Literal("repair-acknowledge"),
  originalOpId: SkillOps.SkillOperationId,
  priorRepairId: Schema.NullOr(SkillOps.SkillOperationId),
  originalTargetIdentity: SkillOps.SkillOperationTargetIdentity,
  finishDisposition: Schema.Literals(["resolved", "checkout-gone", "checkout-unregistered"]),
  placementEffect: Schema.Literals([
    "delete-before-placement",
    "reconcile-before-placement",
    "reconcile-published-placement",
    "none",
  ]),
  placementId: Schema.NullOr(SkillPlacementId),
  witness: SkillCheckoutWitnessSchema,
  leaf: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255)),
  observedLeafKind: CopyRepairAcknowledgeObservedLeafKindSchema,
  observedLeafSummary: Schema.NullOr(CopyRepairObservedLeafSummarySchema),
  beforePlacement: Schema.NullOr(CopyBeforePlacementSchema),
  beforeTree: Schema.NullOr(CopyObservedTreeSchema),
  publishedTarget: Schema.NullOr(CopyRepairAcknowledgePublishedTargetSchema),
  steps: Schema.Array(CopyRepairAcknowledgeStepKindSchema).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(1),
  ),
  decisionSnapshot: CopyRepairDecisionSnapshotSchema,
  preconditionDigest: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
});

const CopyRepairReviewMetadataSchema = Schema.Union([
  CopyRepairRestoreReviewMetadataSchema,
  CopyRepairRestoreSavedReviewMetadataSchema,
  CopyRepairAcknowledgeReviewMetadataSchema,
]);
type CopyRepairReviewMetadata = typeof CopyRepairReviewMetadataSchema.Type;

const decodeCopyRepairPersistedPlanUnknown = Schema.decodeUnknownOption(
  CopyRepairPersistedPlanSchema,
);
const decodeCopyRepairReviewMetadataUnknown = Schema.decodeUnknownOption(
  CopyRepairReviewMetadataSchema,
);

function decodeCopyRepairPersistedPlan(value: unknown): Option.Option<CopyRepairPersistedPlan> {
  return decodeCopyRepairPersistedPlanUnknown(value, COPY_STRICT_SCHEMA);
}

function decodeCopyRepairReviewMetadata(value: unknown): Option.Option<CopyRepairReviewMetadata> {
  return decodeCopyRepairReviewMetadataUnknown(value, COPY_STRICT_SCHEMA);
}

export interface CopyRepairDependencies {
  readonly platform: NodeJS.Platform;
  readonly architecture: NodeJS.Architecture;
  readonly fs: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly sql: SqlClient.SqlClient;
  readonly targets: Target.SkillMutationTarget["Service"];
  readonly worker: Worker.SkillMutationWorker["Service"];
  readonly excludes: Excludes.GitSkillExcludes["Service"];
  readonly reviews: Reviews.SkillOperationReviews["Service"];
  readonly journal: Journal.SkillOperationJournal["Service"];
  readonly executor: Executor.SkillOperationExecutor["Service"];
  readonly placementStore: SkillPlacementStore["Service"];
}

export type CopyRepairPreviewRefusalReason =
  | CopyRepairRefusalReason
  | Target.SkillMutationTargetError["reason"]
  | "busy"
  | "unsupported-platform"
  | "git-exclude-unavailable"
  | "git-exclude-ineffective"
  | "session-capacity"
  | "total-capacity"
  | "invalid-evidence"
  | "expired"
  | "generation-ended"
  | "preview-too-large"
  | "storage-error";

export interface CopyRepairPreviewInput {
  readonly session: Target.SkillMutationSession;
  readonly environmentId: EnvironmentId;
  readonly opId: SkillOps.SkillOperationId;
  readonly disposition: CopyRepairDispositionKind;
}

export type CopyRepairPreviewResult =
  | {
      readonly status: "ready";
      readonly wirePreview: Preview.ReadyPlacementPreview;
      readonly reviewId: SkillOps.SkillOperationReviewId;
      readonly expiresAt: number;
      readonly originalOpId: SkillOps.SkillOperationId;
      readonly priorRepairId: SkillOps.SkillOperationId | null;
      readonly disposition: CopyRepairDispositionKind;
      readonly finishDisposition: Journal.SkillRepairFinishDisposition;
      readonly targetIdentity: SkillOps.SkillOperationTargetIdentity;
      readonly projectId: ProjectId | null;
      readonly checkoutKey: string | null;
      readonly leaf: string;
      readonly steps: ReadonlyArray<CopyRepairEffectKind>;
      readonly gitEffect:
        | {
            readonly kind: "none";
            readonly reason: "environment" | "no-repository" | "task-folder" | "not-applicable";
          }
        | {
            readonly kind: "write-exclude-block" | "exclude-block-present";
            readonly expectedBlockDigest: LibraryContentDigest;
          };
      readonly manualClearNotice?: {
        readonly reason: "repair-manual-clear";
        readonly guidance: string;
      };
      readonly disclosures: CopyRepairDisclosures;
      readonly offeredDispositions: ReadonlyArray<CopyRepairDispositionKind>;
      readonly preconditionDigest: string;
    }
  | {
      readonly status: "refused";
      readonly wirePreview?: ReturnType<typeof Preview.refusedRepairSlots>;
      readonly reason: CopyRepairPreviewRefusalReason;
      readonly detail?: CopyRepairRefusalDetail;
      readonly guidance: string;
      readonly offeredDispositions: ReadonlyArray<CopyRepairDispositionKind>;
    };

export interface CopyRepairApplyInput {
  readonly session: Target.SkillMutationSession;
  readonly environmentId: EnvironmentId;
  readonly reviewId: SkillOps.SkillOperationReviewId;
  readonly requestId: SkillOps.SkillOperationRequestId;
  readonly checkLive?: Effect.Effect<boolean, SqlError.SqlError>;
}

function toRepairExecutorError(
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

function mapPlacementSettlementFailure(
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

function sanitizeFinishReason(reason?: string): string | undefined {
  if (reason === undefined) {
    return undefined;
  }
  return SAFE_REASON_PATTERN.test(reason) ? reason : undefined;
}

function repairTargetIdentityForFilesystem(
  originalOpId: SkillOps.SkillOperationId,
): SkillOps.SkillOperationTargetIdentity {
  return SkillOps.SkillOperationTargetIdentity.make(`skill:repair:v1:fs:${originalOpId}`);
}

function repairTargetIdentityForAcknowledge(
  originalOpId: SkillOps.SkillOperationId,
  priorRepairId: SkillOps.SkillOperationId | null,
): SkillOps.SkillOperationTargetIdentity {
  return SkillOps.SkillOperationTargetIdentity.make(
    `skill:repair:v1:ack:${originalOpId}:${priorRepairId ?? "none"}`,
  );
}

// Verified-gone acknowledge allows a deleted project row while still refusing a repointed active project.
function composeCheckoutGoneLiveCheck(
  sql: SqlClient.SqlClient,
  projectId: ProjectId | null,
  expectedWorkspaceRoot: string | null,
  callerCheckLive?: Effect.Effect<boolean, SqlError.SqlError>,
): Effect.Effect<boolean, SqlError.SqlError> | undefined {
  if (projectId === null && callerCheckLive === undefined) {
    return undefined;
  }
  return Effect.gen(function* () {
    if (callerCheckLive !== undefined) {
      const callerLive = yield* callerCheckLive;
      if (!callerLive) {
        return false;
      }
    }
    if (projectId !== null) {
      const [row] = yield* sql<{ readonly workspaceRoot: string }>`
        SELECT workspace_root AS workspaceRoot
        FROM projection_projects
        WHERE project_id = ${projectId} AND deleted_at IS NULL
      `;
      if (row !== undefined && row.workspaceRoot !== expectedWorkspaceRoot) {
        return false;
      }
    }
    return true;
  });
}

// A.29: SQL-only check inside a durable transaction verifying that a present-unregistered checkout's
// registration (project for registered root; project + thread for worktree) still does not resolve.
const isCheckoutStillUnregisteredSql = Effect.fn(
  "skillOperationRepair.isCheckoutStillUnregisteredSql",
)(function* (
  sql: SqlClient.SqlClient,
  witness: SkillCheckoutWitness,
  observedRepointedWorktreePath: string | null,
): Effect.fn.Return<boolean, SqlError.SqlError> {
  if (
    witness.scope === "environment" ||
    witness.projectId === null ||
    witness.workspaceRoot === null
  ) {
    return false;
  }
  const [projectRow] = yield* sql<{ readonly workspaceRoot: string }>`
    SELECT workspace_root AS workspaceRoot
    FROM projection_projects
    WHERE project_id = ${witness.projectId} AND deleted_at IS NULL
  `;
  if (projectRow === undefined || projectRow.workspaceRoot !== witness.workspaceRoot) {
    return true;
  }
  // For registered-root checkouts, the project IS the registration (R-90 / A.29): active project
  // at the recorded workspaceRoot means the registration came back.
  if (witness.scope === "registered") {
    return false;
  }
  if (witness.requested.kind !== "checkout") {
    return false;
  }
  const [threadRow] = yield* sql<{
    readonly projectId: string;
    readonly worktreePath: string | null;
  }>`
    SELECT
      project_id AS projectId,
      json_extract(payload_json, '$.worktreePath') AS worktreePath
    FROM orchestration_v2_projection_threads
    WHERE thread_id = ${witness.requested.threadId} AND deleted_at IS NULL
  `;
  if (
    threadRow === undefined ||
    threadRow.projectId !== witness.projectId ||
    typeof threadRow.worktreePath !== "string"
  ) {
    return true;
  }
  if (threadRow.worktreePath === witness.boundaryPath) {
    return false;
  }
  // Thread is still active on a worktree path: allow only if it stayed on the exact repointed
  // path already proved outside SQLite not to resolve to boundaryPath.
  return (
    observedRepointedWorktreePath !== null &&
    threadRow.worktreePath === observedRepointedWorktreePath
  );
});

const composeCheckoutUnregisteredLiveCheck = Effect.fn(
  "skillOperationRepair.composeCheckoutUnregisteredLiveCheck",
)(function* (
  sql: SqlClient.SqlClient,
  witness: SkillCheckoutWitness,
  observedRepointedWorktreePath: string | null,
  callerCheckLive: Effect.Effect<boolean, SqlError.SqlError> | undefined,
  onRegistrationReturned: () => void,
): Effect.fn.Return<boolean, SqlError.SqlError> {
  if (callerCheckLive !== undefined) {
    const callerLive = yield* callerCheckLive;
    if (!callerLive) {
      return false;
    }
  }
  const stillUnregistered = yield* isCheckoutStillUnregisteredSql(
    sql,
    witness,
    observedRepointedWorktreePath,
  );
  if (!stillUnregistered) {
    onRegistrationReturned();
    return false;
  }
  return true;
});

function serializeObservedLeafSummary(
  summary: SkillTreeSummary | null,
): CopyRepairObservedLeafSummary | null {
  if (summary === null) {
    return null;
  }
  return {
    identity: serializeSkillIdentity(summary.identity),
    digest: summary.digest,
    descriptorDigest: summary.descriptorDigest,
    rawFingerprint: summary.rawFingerprint,
  };
}

function sameObservedLeafSummary(
  left: CopyRepairObservedLeafSummary | null,
  right: CopyRepairObservedLeafSummary | null,
): boolean {
  if (left === null || right === null) {
    return left === right;
  }
  return (
    sameIdentity(left.identity, right.identity) &&
    left.digest === right.digest &&
    left.descriptorDigest === right.descriptorDigest &&
    left.rawFingerprint === right.rawFingerprint
  );
}

function copyRepairPreconditionDigest(payload: unknown): string {
  return copySha256Hex(JSON.stringify(["t3-skill-copy-repair-precondition:v1", payload]));
}

function copyRepairStepImage(
  mode: CopyRepairPersistedPlan["mode"],
  phase: "preimage" | "postimage",
  payload: unknown,
): string {
  return copySha256Hex(`t3-skill-copy-repair:${mode}:v1\0${phase}\0${JSON.stringify(payload)}`);
}

function copyRepairStepImages(plan: CopyRepairPersistedPlan): ReadonlyArray<CopyStepImagePair> {
  if (plan.mode === "repair-acknowledge") {
    const payload = {
      step: "record-repair-ack",
      originalOpId: plan.originalOpId,
      priorRepairId: plan.priorRepairId,
      finishDisposition: plan.finishDisposition,
      placementEffect: plan.placementEffect,
      placementId: plan.placementId,
      boundary: plan.witness.boundaryIdentity,
      leaf: plan.leaf,
      observedLeafKind: plan.observedLeafKind,
      observedLeafSummary: plan.observedLeafSummary,
    };
    return [
      {
        preimage: copyRepairStepImage(plan.mode, "preimage", payload),
        postimage: copyRepairStepImage(plan.mode, "postimage", payload),
      },
    ];
  }
  return plan.steps.map((step) => {
    if (step === "ensure-git-exclude") {
      if (plan.git.kind !== "owned" || plan.witness.git.kind !== "owned") {
        throw new Error("ensure-git-exclude repair step requires owned Git plan.");
      }
      return {
        preimage: copyRepairStepImage(plan.mode, "preimage", {
          step,
          originalOpId: plan.originalOpId,
          boundary: plan.witness.boundaryIdentity,
          commonDir: plan.witness.git.commonDirIdentity,
          gitDir: plan.witness.git.gitDirIdentity,
          blockPresent: plan.git.initialBlockPresent,
          blockDigest: plan.git.initialBlockDigest,
        }),
        postimage: copyRepairStepImage(plan.mode, "postimage", {
          step,
          originalOpId: plan.originalOpId,
          boundary: plan.witness.boundaryIdentity,
          commonDir: plan.witness.git.commonDirIdentity,
          gitDir: plan.witness.git.gitDirIdentity,
          blockPresent: true,
          blockDigest: plan.git.expectedBlockDigest,
        }),
      };
    }
    if (plan.mode === "repair-restore") {
      return {
        preimage: copyRepairStepImage(plan.mode, "preimage", {
          step,
          originalOpId: plan.originalOpId,
          boundary: plan.witness.boundaryIdentity,
          parents: plan.witness.parentIdentities,
          leaf: plan.leaf,
          leafState: "absent",
          quarantineState: "intact",
          beforeIdentity: plan.beforeTree.identity,
          beforeDigest: plan.beforeTree.digest,
        }),
        postimage: copyRepairStepImage(plan.mode, "postimage", {
          step,
          originalOpId: plan.originalOpId,
          boundary: plan.witness.boundaryIdentity,
          parents: plan.witness.parentIdentities,
          leaf: plan.leaf,
          leafState: "present",
          quarantineState: "absent",
          beforeIdentity: plan.beforeTree.identity,
          beforeDigest: plan.beforeTree.digest,
        }),
      };
    }
    return {
      preimage: copyRepairStepImage(plan.mode, "preimage", {
        step,
        originalOpId: plan.originalOpId,
        boundary: plan.witness.boundaryIdentity,
        parents: plan.witness.parentIdentities,
        leaf: plan.leaf,
        leafState: "absent",
        archiveSha256: plan.archiveSha256,
        expectedDescriptorDigest: plan.expectedDescriptorDigest,
      }),
      postimage: copyRepairStepImage(plan.mode, "postimage", {
        step,
        originalOpId: plan.originalOpId,
        boundary: plan.witness.boundaryIdentity,
        parents: plan.witness.parentIdentities,
        leaf: plan.leaf,
        leafState: "present",
        archiveSha256: plan.archiveSha256,
        expectedDescriptorDigest: plan.expectedDescriptorDigest,
      }),
    };
  });
}

function isValidRepairStepSequence(plan: CopyRepairPersistedPlan): boolean {
  if (plan.mode === "repair-acknowledge") {
    return plan.steps.length === 1 && plan.steps[0] === "record-repair-ack";
  }
  const startsWithExclude = plan.steps[0] === "ensure-git-exclude";
  if (startsWithExclude && (plan.git.kind !== "owned" || plan.witness.git.kind !== "owned")) {
    return false;
  }
  const tail = startsWithExclude ? plan.steps.slice(1) : plan.steps;
  if (plan.mode === "repair-restore") {
    return tail.length === 1 && tail[0] === "restore-quarantine";
  }
  return tail.length === 1 && tail[0] === "publish-saved-archive";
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

function isProvedTarget(proof: SkillOperationWorkerProof): proof is Target.ProvedTarget {
  return "rootKind" in proof;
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

const verifyPresentAcknowledgeCheckoutState = Effect.fn(
  "skillOperationRepair.verifyPresentAcknowledgeCheckoutState",
)(function* (
  deps: { readonly worker: Worker.SkillMutationWorker["Service"] },
  target: Target.ProvedTarget,
  plan: CopyRepairAcknowledgePersistedPlan,
): Effect.fn.Return<
  { readonly ok: true } | { readonly ok: false; readonly reason: string },
  never
> {
  const leftoversResult = yield* Effect.result(
    deps.worker.dispatch({ op: "listLeftovers", proof: target }),
  );
  if (Result.isFailure(leftoversResult) || !Array.isArray(leftoversResult.success)) {
    return { ok: false, reason: "unreadable" };
  }
  const hasRemainingSlots = leftoversResult.success.some(
    (slot) =>
      slot.operationId === plan.originalOpId ||
      (plan.priorRepairId !== null && slot.operationId === plan.priorRepairId),
  );
  if (hasRemainingSlots) {
    return { ok: false, reason: "repair-manual-clear" };
  }

  if (plan.observedLeafKind === "absent") {
    if (target.entry.kind !== "absent") {
      return { ok: false, reason: "changed" };
    }
    const leafResult = yield* Effect.result(deps.worker.observe(target));
    if (Result.isFailure(leafResult) || leafResult.success.kind !== "absent") {
      return { ok: false, reason: "changed" };
    }
    return { ok: true };
  }

  if (plan.observedLeafKind === "wrong-case") {
    return target.entry.kind === "present" && target.leaf !== plan.leaf
      ? { ok: true }
      : { ok: false, reason: "changed" };
  }

  if (plan.observedLeafKind === "non-directory") {
    return target.entry.kind === "present" &&
      target.leaf === plan.leaf &&
      target.entry.type !== "Directory"
      ? { ok: true }
      : { ok: false, reason: "changed" };
  }

  if (
    target.entry.kind !== "present" ||
    target.leaf !== plan.leaf ||
    target.entry.type !== "Directory"
  ) {
    return { ok: false, reason: "changed" };
  }
  if (plan.observedLeafSummary === null) {
    return plan.observedLeafKind === "other-tree" ? { ok: true } : { ok: false, reason: "changed" };
  }
  const leafResult = yield* Effect.result(deps.worker.observe(target));
  if (
    Result.isFailure(leafResult) ||
    !matchesTreeSummary(leafResult.success, plan.observedLeafSummary)
  ) {
    return { ok: false, reason: "changed" };
  }
  return { ok: true };
});

function makeCopyRepairOperationObserver(deps: {
  readonly targets: Target.SkillMutationTarget["Service"];
  readonly excludes: Excludes.GitSkillExcludes["Service"];
  readonly worker: Worker.SkillMutationWorker["Service"];
  readonly isStartup?: boolean;
}): SkillOperationObserver {
  const allowZeroTargets: NonNullable<SkillOperationObserver["allowZeroTargets"]> = (
    _operation,
    rawPlan,
  ) => {
    const decoded = decodeCopyRepairPersistedPlan(rawPlan);
    return (
      Option.isSome(decoded) &&
      decoded.value.mode === "repair-acknowledge" &&
      (decoded.value.finishDisposition === "checkout-gone" ||
        decoded.value.finishDisposition === "checkout-unregistered")
    );
  };

  const proveTargets: SkillOperationObserver["proveTargets"] = Effect.fn(
    "skillOperationRepair.observer.proveTargets",
  )(function* (operation, rawPlan) {
    const decoded = decodeCopyRepairPersistedPlan(rawPlan);
    if (Option.isNone(decoded)) {
      return null;
    }
    const plan = decoded.value;
    if (
      operation.repairsOpId !== plan.originalOpId ||
      !isValidRepairStepSequence(plan) ||
      operation.steps.length !== plan.steps.length
    ) {
      return null;
    }
    if (
      plan.mode === "repair-acknowledge" &&
      (plan.finishDisposition === "checkout-gone" ||
        plan.finishDisposition === "checkout-unregistered")
    ) {
      const expectedProofKind =
        plan.finishDisposition === "checkout-gone" ? "verified-gone" : "present-unregistered";
      const proofResult = yield* Effect.result(
        deps.targets.proveDestinationRecoveryOrGone(
          plan.witness,
          plan.originalTargetIdentity,
          plan.leaf,
        ),
      );
      if (
        Result.isFailure(proofResult) ||
        (proofResult.success.kind !== expectedProofKind &&
          !(
            plan.finishDisposition === "checkout-unregistered" &&
            operation.steps[0]?.state === "pending" &&
            proofResult.success.kind === "present"
          ))
      ) {
        return null;
      }
      return [];
    }
    const proved = yield* deps.targets.proveDestinationRecoveryOrGone(
      plan.witness,
      plan.originalTargetIdentity,
      plan.leaf,
    );
    if (
      proved.kind !== "present" ||
      !hasExactNeutralParentPath(proved.target.boundary.path, proved.target.parent.path)
    ) {
      return null;
    }
    return [proved.target];
  });

  const observeSteps: SkillOperationObserver["observeSteps"] = Effect.fn(
    "skillOperationRepair.observer.observeSteps",
  )(function* (operation, targets, rawPlan) {
    const decoded = decodeCopyRepairPersistedPlan(rawPlan);
    if (Option.isNone(decoded)) {
      return null;
    }
    const plan = decoded.value;
    if (
      operation.repairsOpId !== plan.originalOpId ||
      !isValidRepairStepSequence(plan) ||
      operation.steps.length !== plan.steps.length ||
      !hasContiguousDonePrefix(operation.steps)
    ) {
      return null;
    }
    const lastStep = operation.steps[operation.steps.length - 1];
    if (deps.isStartup === true && lastStep?.state === "done") {
      return null;
    }

    const expectedImages = copyRepairStepImages(plan);

    if (plan.mode === "repair-acknowledge") {
      const ackStep = operation.steps[0]!;
      const ackImage = expectedImages[0]!;
      if (
        plan.finishDisposition === "checkout-gone" ||
        plan.finishDisposition === "checkout-unregistered"
      ) {
        if (targets.length !== 0) {
          return null;
        }
        if (ackStep.state === "pending") {
          return [ackImage.preimage];
        }
        const receipt = ackStep.receipt;
        if (
          receipt === null ||
          receipt.kind !== "repair-ack" ||
          receipt.disposition !== plan.finishDisposition ||
          receipt.placementId !== plan.placementId
        ) {
          return null;
        }
        return [ackImage.postimage];
      }

      const target = targets[0];
      if (targets.length !== 1 || target === undefined || !isProvedTarget(target)) {
        return null;
      }
      const checked = yield* verifyPresentAcknowledgeCheckoutState(deps, target, plan);
      if (!checked.ok) {
        return null;
      }
      if (ackStep.state === "pending") {
        return [ackImage.preimage];
      }
      const receipt = ackStep.receipt;
      if (
        receipt === null ||
        receipt.kind !== "repair-ack" ||
        receipt.disposition !== "resolved" ||
        receipt.placementId !== plan.placementId
      ) {
        return null;
      }
      return [ackImage.postimage];
    }

    const target = targets[0];
    if (targets.length !== 1 || target === undefined || !isProvedTarget(target)) {
      return null;
    }

    const observed: Array<string | null> = [];
    let startOrdinal = 0;

    if (plan.steps[0] === "ensure-git-exclude") {
      if (plan.git.kind !== "owned") {
        return null;
      }
      const inspected = yield* deps.excludes
        .inspect({ target, environmentId: plan.git.environmentId })
        .pipe(Effect.result);
      if (Result.isFailure(inspected) || inspected.success.status !== "ok") {
        return null;
      }
      const state = inspected.success;
      const stepRecord = operation.steps[0]!;
      const stepImage = expectedImages[0]!;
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
      startOrdinal = 1;
    }

    if (plan.mode === "repair-restore") {
      const restoreStep = operation.steps[startOrdinal]!;
      const restoreImage = expectedImages[startOrdinal]!;
      const slotResult = yield* Effect.result(
        deps.worker.observe(target, { kind: "quarantine", operationId: plan.originalOpId }),
      );
      if (Result.isFailure(slotResult)) {
        return null;
      }
      if (restoreStep.state === "pending") {
        if (target.entry.kind !== "absent") {
          return null;
        }
        const leafResult = yield* Effect.result(deps.worker.observe(target));
        if (Result.isFailure(leafResult) || leafResult.success.kind !== "absent") {
          return null;
        }
        if (!matchesTreeSummary(slotResult.success, plan.beforeTree)) {
          return null;
        }
        observed.push(restoreImage.preimage);
        return observed;
      }

      const restoredTree = treeFromMatchingReceipt(plan.beforeTree, restoreStep.receipt);
      if (
        restoredTree === null ||
        slotResult.success.kind !== "absent" ||
        target.leaf !== plan.leaf ||
        target.entry.kind !== "present" ||
        target.entry.type !== "Directory" ||
        !matchesSerializedSkillIdentity(target.entry.identity, plan.beforeTree.identity)
      ) {
        return null;
      }
      const leafResult = yield* Effect.result(deps.worker.observe(target));
      if (Result.isFailure(leafResult) || !matchesTreeSummary(leafResult.success, restoredTree)) {
        return null;
      }
      observed.push(restoreImage.postimage);
      return observed;
    }

    // plan.mode === "repair-restore-saved": publish verified saved archive into absent leaf.
    const publishStep = operation.steps[startOrdinal]!;
    const publishImage = expectedImages[startOrdinal]!;
    if (publishStep.state === "pending") {
      if (target.entry.kind !== "absent") {
        return null;
      }
      const leafResult = yield* Effect.result(deps.worker.observe(target));
      if (Result.isFailure(leafResult) || leafResult.success.kind !== "absent") {
        return null;
      }
      observed.push(publishImage.preimage);
      return observed;
    }
    const receipt = publishStep.receipt;
    if (
      receipt === null ||
      receipt.kind !== "tree" ||
      receipt.descriptorDigest !== plan.expectedDescriptorDigest ||
      target.leaf !== plan.leaf ||
      target.entry.kind !== "present" ||
      target.entry.type !== "Directory" ||
      !matchesSerializedSkillIdentity(target.entry.identity, receipt.identity)
    ) {
      return null;
    }
    const leafResult = yield* Effect.result(deps.worker.observe(target));
    if (
      Result.isFailure(leafResult) ||
      !matchesTreeSummary(leafResult.success, {
        identity: receipt.identity,
        digest: receipt.contentModeDigest,
        descriptorDigest: plan.expectedDescriptorDigest,
      })
    ) {
      return null;
    }
    observed.push(publishImage.postimage);
    return observed;
  });

  const isSafePartialPrefix: NonNullable<SkillOperationObserver["isSafePartialPrefix"]> = (
    operation,
    completedSteps,
    rawPlan,
  ) => {
    const decoded = decodeCopyRepairPersistedPlan(rawPlan);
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
    operation,
    status,
    _completedSteps,
    reason,
  ): Journal.SkillFinishDetails => {
    let appliedReason: Journal.SkillRepairFinishDisposition = "restored";
    if (status === "applied") {
      const envelope = decodeOperationEnvelope(operation.planJson);
      if (Option.isSome(envelope)) {
        const decoded = decodeCopyRepairPersistedPlan(envelope.value.plan);
        if (Option.isSome(decoded) && decoded.value.mode === "repair-acknowledge") {
          appliedReason = decoded.value.finishDisposition;
        }
      }
    }
    const safeReason = status === "applied" ? appliedReason : sanitizeFinishReason(reason);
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
    allowZeroTargets,
    proveTargets,
    observeSteps,
    isSafePartialPrefix,
    buildFinishDetails,
  };
}

const makeCopyRepairStartupObserver: Effect.Effect<
  SkillOperationObserver,
  never,
  Target.SkillMutationTarget | Excludes.GitSkillExcludes | Worker.SkillMutationWorker
> = Effect.gen(function* () {
  const targets = yield* Target.SkillMutationTarget;
  const excludes = yield* Excludes.GitSkillExcludes;
  const worker = yield* Worker.SkillMutationWorker;
  return makeCopyRepairOperationObserver({
    targets,
    excludes,
    worker,
    isStartup: true,
  });
});

export const makeCombinedCopyStartupObserver: Effect.Effect<
  SkillOperationObserver,
  never,
  Target.SkillMutationTarget | Excludes.GitSkillExcludes | Worker.SkillMutationWorker
> = Effect.gen(function* () {
  const copyObserver = yield* makeCopyStartupObserver;
  const repairObserver = yield* makeCopyRepairStartupObserver;
  const select = (operation: SkillJournalOperation) =>
    operation.repairsOpId !== null ? repairObserver : copyObserver;
  return {
    allowZeroTargets: (operation, plan) =>
      select(operation).allowZeroTargets?.(operation, plan) ?? false,
    proveTargets: (operation, plan) => select(operation).proveTargets(operation, plan),
    expectedLiveSlots: (operation, plan) =>
      select(operation).expectedLiveSlots?.(operation, plan) ?? [],
    observeSteps: (operation, targets, plan) =>
      select(operation).observeSteps(operation, targets, plan),
    isSafePartialPrefix: (operation, completedSteps, plan) =>
      select(operation).isSafePartialPrefix?.(operation, completedSteps, plan) ?? false,
    buildFinishDetails: (operation, status, completedSteps, reason) =>
      select(operation).buildFinishDetails?.(operation, status, completedSteps, reason),
  } satisfies SkillOperationObserver;
});

function toRepairStepReceiptKind(
  receipt: Journal.SkillStepReceipt | null,
): CopyRepairSourceStepSnapshot["receiptKind"] {
  if (receipt === null) {
    return null;
  }
  if (receipt.kind === "git-exclude" || receipt.kind === "tree" || receipt.kind === "absent") {
    return receipt.kind;
  }
  return "other";
}

function getBeforePlacementFromPlan(plan: CopyPersistedPlan): CopyBeforePlacement | null {
  switch (plan.mode) {
    case "update-copy":
    case "remove-copy":
    case "undo-install-copy":
    case "undo-update-copy":
      return plan.beforePlacement;
    case "install-copy":
    case "undo-remove-copy":
      return null;
  }
}

function getBeforeTreeFromPlan(plan: CopyPersistedPlan): CopyObservedTree | null {
  switch (plan.mode) {
    case "update-copy":
    case "remove-copy":
    case "undo-install-copy":
    case "undo-update-copy":
      return plan.beforeTree;
    case "install-copy":
    case "undo-remove-copy":
      return null;
  }
}

function treeMatchingBeforePlacement(
  record: SkillPlacementWithRealizations,
  expected: CopyBeforePlacement,
  beforeTree: CopyObservedTree,
  leaf: string,
): CopyObservedTree | null {
  const { placement, realizations } = record;
  if (
    placement.placementId !== expected.placementId ||
    placement.mode !== "copy" ||
    placement.intent !== "active" ||
    placement.rowVersion !== expected.rowVersion ||
    placement.packageId !== expected.packageId ||
    placement.revisionId !== expected.revisionId ||
    placement.componentId !== expected.componentId ||
    placement.installedFingerprint !== expected.installedFingerprint ||
    placement.leaf !== leaf
  ) {
    return null;
  }
  const realization = realizations.find(
    (entry) =>
      entry.checkoutKey === expected.realizationCheckoutKey && entry.aliasKind === "neutral",
  );
  if (
    realization !== undefined &&
    realization.observedState === "present" &&
    realization.ownedRootId === expected.ownedRootId &&
    realization.leaf === leaf &&
    realization.entryIdentity !== null &&
    matchesSerializedSkillIdentity(realization.entryIdentity, beforeTree.identity)
  ) {
    return {
      ...beforeTree,
      identity: preferKnownIdentity(
        beforeTree.identity,
        serializeSkillIdentity(realization.entryIdentity),
      ),
    };
  }
  return null;
}

interface VerifiedSavedArchiveInfo {
  readonly ownerOpId: SkillOps.SkillOperationId;
  readonly stepOrdinal: number;
  readonly locator: Journal.SkillOperationUndoLocator;
  readonly expectedDescriptorDigest: LibraryContentDigest;
}

interface InspectedCopyRepairState {
  readonly originalOp: SkillJournalOperation;
  readonly originalPlan: CopyPersistedPlan;
  readonly beforeTree: CopyObservedTree | null;
  readonly activeRepairChild: CopyRepairActiveChildState;
  readonly placementState: CopyRepairPlacementState;
  readonly checkoutState: CopyRepairCheckoutState;
  readonly destinationProof: Target.RepairDestinationProof | null;
  readonly observedLeafKind: ObserveSummaryWorkerResult["kind"] | undefined;
  readonly observedLeafSummary: SkillTreeSummary | null;
  readonly publishedReceiptIdentity: SkillSerializedIdentity | null;
  readonly savedArchiveState: CopyRepairSavedArchiveState;
  readonly verifiedArchive: VerifiedSavedArchiveInfo | null;
  readonly gitPlan: CopyInstallGitPlan | null;
  readonly needsOwnedGitExclude: boolean;
  readonly gitPlanError: "git-exclude-unavailable" | "git-exclude-ineffective" | null;
  readonly decisionInput: CopyRepairDecisionInput;
  readonly decision: CopyRepairDecision;
}

type InspectCopyRepairFailure = {
  readonly reason: CopyRepairPreviewRefusalReason;
  readonly detail?: CopyRepairRefusalDetail;
  readonly guidance: string;
};

// R-89: worker/transport failures refuse Preview instead of collapsing into table states.
function mapWorkerInspectionFailure(
  error: Worker.SkillMutationWorkerError,
): InspectCopyRepairFailure {
  if (error.reason === "unsupported") {
    return {
      reason: "unsupported-platform",
      guidance: "Skill Copy repair is not supported on this platform.",
    };
  }
  return {
    reason: "busy",
    guidance:
      "The skill mutation worker could not complete inspection. Retry Preview once the worker is available.",
  };
}

// R-87: single shared fresh inspection feeding both Preview and Apply through decideCopyRepair.
const observeUnregisteredOperationSlots = Effect.fnUntraced(function* (
  deps: Pick<CopyRepairDependencies, "fs" | "path" | "platform" | "architecture" | "worker">,
  boundary: ObservedBoundaryDirectory,
  originalOpId: SkillOps.SkillOperationId,
  priorRepairId: string | null,
) {
  const observation = yield* observeBoundarySlots({
    boundary,
    fs: deps.fs,
    path: deps.path,
    hostPlatform: deps.platform,
    hostArchitecture: deps.architecture,
    worker: deps.worker,
  });
  if (observation.kind === "unobservable") return null;
  const ownedIds = new Set<string>(
    priorRepairId === null ? [originalOpId] : [originalOpId, priorRepairId],
  );
  return observation.slots
    .filter((slot) => ownedIds.has(slot.operationId))
    .map((slot) => slot.path);
});

const inspectCopyRepairState = Effect.fn("skillOperationRepair.inspectCopyRepairState")(function* (
  deps: CopyRepairDependencies,
  session: Target.SkillMutationSession,
  environmentId: EnvironmentId,
  originalOpId: SkillOps.SkillOperationId,
): Effect.fn.Return<
  | { readonly ok: true; readonly inspected: InspectedCopyRepairState }
  | { readonly ok: false; readonly failure: InspectCopyRepairFailure },
  never
> {
  const authResult = yield* Effect.result(Target.requireSkillMutationAuthority(session));
  if (Result.isFailure(authResult)) {
    const reason = authResult.failure.reason;
    return {
      ok: false,
      failure: {
        reason,
        guidance: "Session is not authorized for skill repair.",
      },
    };
  }
  if (!isSupportedWorkerHost(deps.platform, deps.architecture)) {
    return {
      ok: false,
      failure: {
        reason: "unsupported-platform",
        guidance: "Skill Copy repair is not supported on this platform.",
      },
    };
  }

  const foundResult = yield* Effect.result(
    deps.journal.findById(originalOpId, { includePaths: true }),
  );
  if (Result.isFailure(foundResult)) {
    if (isSqlError(foundResult.failure) || foundResult.failure.reason === "storage-error") {
      return {
        ok: false,
        failure: {
          reason: "storage-error",
          guidance:
            "Could not read the operation record from storage. Retry Preview once storage is available.",
        },
      };
    }
    return {
      ok: false,
      failure: {
        reason: "invalid-transition",
        guidance: COPY_REPAIR_REFUSAL_GUIDANCE["invalid-transition"],
      },
    };
  }
  const found = foundResult.success;
  if (found === undefined || found.details === null) {
    return {
      ok: false,
      failure: {
        reason: "invalid-transition",
        detail: "status-not-repair-required",
        guidance: COPY_REPAIR_REFUSAL_GUIDANCE["invalid-transition"],
      },
    };
  }
  const originalOp = found.details;
  const envelope = decodeOperationEnvelope(originalOp.planJson);
  if (Option.isNone(envelope)) {
    return {
      ok: false,
      failure: {
        reason: "invalid-transition",
        guidance: COPY_REPAIR_REFUSAL_GUIDANCE["invalid-transition"],
      },
    };
  }
  const decodedPlan = decodeCopyPersistedPlan(envelope.value.plan);
  if (Option.isNone(decodedPlan)) {
    return {
      ok: false,
      failure: {
        reason: "invalid-transition",
        guidance: COPY_REPAIR_REFUSAL_GUIDANCE["invalid-transition"],
      },
    };
  }
  const originalPlan = decodedPlan.value;
  if (originalPlan.steps.length !== originalOp.steps.length) {
    return {
      ok: false,
      failure: {
        reason: "invalid-transition",
        detail: "invalid-step-prefix",
        guidance: COPY_REPAIR_REFUSAL_GUIDANCE["invalid-transition"],
      },
    };
  }

  const activeChildrenResult = yield* Effect.result(
    deps.sql<{ opId: SkillOps.SkillOperationId; status: SkillOps.SkillOperationStatus }>`
      SELECT op_id AS opId, status FROM skill_operations
      WHERE repairs_op_id = ${originalOpId} AND status IN ('pending', 'repair-required')
      ORDER BY created_at ASC, op_id ASC
    `,
  );
  if (Result.isFailure(activeChildrenResult)) {
    return {
      ok: false,
      failure: {
        reason: "storage-error",
        guidance: "Could not read active repair children from the journal.",
      },
    };
  }
  const activeChildren = activeChildrenResult.success;
  let activeRepairChild: CopyRepairActiveChildState = { kind: "none" };
  const pendingChild = activeChildren.find((child) => child.status === "pending");
  if (pendingChild !== undefined) {
    activeRepairChild = { kind: "pending", opId: pendingChild.opId };
  } else if (activeChildren.length > 1) {
    return {
      ok: false,
      failure: {
        reason: "target-conflict",
        guidance: COPY_REPAIR_REFUSAL_GUIDANCE["target-conflict"],
      },
    };
  } else if (activeChildren.length === 1) {
    activeRepairChild = { kind: "repair-required", opId: activeChildren[0]!.opId };
  }

  const beforePlacement = getBeforePlacementFromPlan(originalPlan);
  let beforeTree = getBeforeTreeFromPlan(originalPlan);
  const quarantineReceipt =
    originalOp.steps[originalPlan.steps.findIndex((kind) => kind === "quarantine-copy")]?.receipt;
  if (
    beforeTree !== null &&
    quarantineReceipt?.kind === "tree" &&
    quarantineReceipt.identity.birthtimeNs !== undefined
  ) {
    beforeTree = treeFromMatchingReceipt(beforeTree, quarantineReceipt);
    if (beforeTree === null)
      return {
        ok: false,
        failure: { reason: "changed", guidance: COPY_REPAIR_REFUSAL_GUIDANCE.changed },
      };
  }

  let placementState: CopyRepairPlacementState;
  if (beforePlacement !== null && beforeTree !== null) {
    const existingResult = yield* Effect.result(
      deps.placementStore.findPlacementById(beforePlacement.placementId),
    );
    if (Result.isFailure(existingResult)) {
      return {
        ok: false,
        failure: {
          reason: "storage-error",
          guidance: "Could not read placement state for repair.",
        },
      };
    }
    const existing = existingResult.success;
    if (Option.isNone(existing)) {
      placementState = "absent";
    } else {
      const matched = treeMatchingBeforePlacement(
        existing.value,
        beforePlacement,
        beforeTree,
        originalPlan.leaf,
      );
      placementState = matched === null ? "drifted" : "matches-before";
      beforeTree = matched ?? beforeTree;
    }
  } else {
    const ownedRootId = skillPhysicalRootKey({
      boundaryIdentity: parseSkillIdentity(originalPlan.witness.boundaryIdentity),
      rootFamily: "neutral",
    });
    const vacancyResult = yield* Effect.result(
      deps.placementStore.checkFreshCopySlotVacant({
        scopeKind: originalPlan.witness.scope === "environment" ? "environment" : "project",
        projectId: originalPlan.witness.projectId,
        checkoutKey: originalPlan.witness.checkoutKey,
        rootKind: ".agents/skills",
        ownedRootId,
        leafKey: skillLeafKey(originalPlan.leaf),
        ...(originalPlan.mode === "undo-remove-copy"
          ? { placementId: originalPlan.restorePlacement.placementId }
          : {}),
      }),
    );
    if (Result.isFailure(vacancyResult)) {
      return {
        ok: false,
        failure: {
          reason: "storage-error",
          guidance: "Could not check placement slot vacancy for repair.",
        },
      };
    }
    placementState = vacancyResult.success.kind === "vacant" ? "vacant" : "occupied-row";
  }

  // Prove destination present or positively verified gone FIRST so verified-gone makes zero worker calls.
  const destResult = yield* Effect.result(
    deps.targets.proveRepairDestination(
      session,
      originalPlan.witness,
      originalOp.targetIdentity,
      originalPlan.leaf,
    ),
  );
  let checkoutState: CopyRepairCheckoutState;
  let destinationProof: Target.RepairDestinationProof | null = null;
  let observedLeafKind: ObserveSummaryWorkerResult["kind"] | undefined;
  let observedLeafSummary: SkillTreeSummary | null = null;
  let publishedReceiptIdentity: SkillSerializedIdentity | null = null;
  let gitPlan: CopyInstallGitPlan | null = null;
  let needsOwnedGitExclude = false;
  let gitPlanError: "git-exclude-unavailable" | "git-exclude-ineffective" | null = null;

  if (Result.isFailure(destResult)) {
    const reason = destResult.failure.reason;
    if (
      reason === "team-host" ||
      reason === "route-forbidden" ||
      reason === "scope-required" ||
      reason === "invalid-leaf" ||
      reason === "link-requires-owned-git"
    ) {
      return {
        ok: false,
        failure: {
          reason,
          guidance: COPY_REPAIR_REFUSAL_GUIDANCE["target-unavailable"],
        },
      };
    }
    checkoutState = { kind: "unavailable", reason };
  } else if (destResult.success.kind === "verified-gone") {
    destinationProof = destResult.success;
    checkoutState = { kind: "verified-gone" };
  } else if (destResult.success.kind === "present-unregistered") {
    destinationProof = destResult.success;
    const remainingSlotPaths = yield* observeUnregisteredOperationSlots(
      deps,
      destResult.success.boundary,
      originalOpId,
      activeRepairChild.kind === "repair-required" ? activeRepairChild.opId : null,
    );
    checkoutState =
      remainingSlotPaths === null
        ? { kind: "unavailable", reason: "unreadable" }
        : remainingSlotPaths.length > 0
          ? { kind: "present-unregistered", remainingSlotPaths }
          : { kind: "present-unregistered" };
  } else {
    const target = destResult.success.target;
    if (!hasExactNeutralParentPath(target.boundary.path, target.parent.path)) {
      checkoutState = { kind: "unavailable", reason: "alternate-parent" };
    } else {
      destinationProof = destResult.success;
      const leftoversResult = yield* Effect.result(
        deps.worker.dispatch({ op: "listLeftovers", proof: target }),
      );
      if (Result.isFailure(leftoversResult)) {
        return { ok: false, failure: mapWorkerInspectionFailure(leftoversResult.failure) };
      }
      if (!Array.isArray(leftoversResult.success)) {
        return {
          ok: false,
          failure: {
            reason: "busy",
            guidance:
              "The skill mutation worker returned an unexpected inspection response. Retry Preview once the worker is available.",
          },
        };
      }
      const leftovers = leftoversResult.success;
      const priorRepairId =
        activeRepairChild.kind === "repair-required" ? activeRepairChild.opId : null;
      const hasStage = leftovers.some(
        (slot) => slot.operationId === originalOpId && slot.kind === "stage",
      );
      const hasSwap = leftovers.some(
        (slot) => slot.operationId === originalOpId && slot.kind === "swap",
      );
      const hasQuarantine = leftovers.some(
        (slot) => slot.operationId === originalOpId && slot.kind === "quarantine",
      );
      const priorRepairSlotsPresent =
        priorRepairId !== null && leftovers.some((slot) => slot.operationId === priorRepairId);

      let quarantineState: CopyRepairObservedSlots["quarantine"] = "absent";
      if (hasQuarantine) {
        const observedQResult = yield* Effect.result(
          deps.worker.observe(target, { kind: "quarantine", operationId: originalOpId }),
        );
        if (Result.isFailure(observedQResult)) {
          return { ok: false, failure: mapWorkerInspectionFailure(observedQResult.failure) };
        }
        const observedQ = observedQResult.success;
        if (observedQ.kind === "absent") {
          quarantineState = "absent";
        } else if (beforeTree === null || observedQ.kind !== "tree-summary") {
          quarantineState = "foreign";
        } else if (matchesTreeSummary(observedQ, beforeTree)) {
          quarantineState = "intact";
          if (
            beforeTree.identity.birthtimeNs === undefined &&
            observedQ.identity.birthtimeNs !== undefined
          ) {
            beforeTree = { ...beforeTree, identity: serializeSkillIdentity(observedQ.identity) };
          }
        } else if (matchesSerializedSkillIdentity(observedQ.identity, beforeTree.identity)) {
          quarantineState = "partial";
        } else {
          quarantineState = "foreign";
        }
      }

      // Observe the leaf directly via worker.
      let leafState: CopyRepairObservedLeaf;
      if (target.entry.kind === "absent") {
        const workerLeaf = yield* Effect.result(deps.worker.observe(target));
        if (Result.isFailure(workerLeaf)) {
          return { ok: false, failure: mapWorkerInspectionFailure(workerLeaf.failure) };
        }
        observedLeafKind = workerLeaf.success.kind;
        if (workerLeaf.success.kind === "absent") {
          leafState = "absent";
        } else if (
          workerLeaf.success.kind === "file" ||
          workerLeaf.success.kind === "link" ||
          workerLeaf.success.kind === "special"
        ) {
          leafState = "non-directory";
        } else {
          leafState = "other-tree";
        }
      } else if (target.leaf !== originalPlan.leaf) {
        leafState = "wrong-case";
      } else if (target.entry.type !== "Directory") {
        leafState = "non-directory";
      } else {
        const workerLeaf = yield* Effect.result(deps.worker.observe(target));
        if (Result.isFailure(workerLeaf)) {
          return { ok: false, failure: mapWorkerInspectionFailure(workerLeaf.failure) };
        }
        observedLeafKind = workerLeaf.success.kind;
        if (workerLeaf.success.kind === "absent") {
          leafState = "absent";
        } else if (
          workerLeaf.success.kind === "file" ||
          workerLeaf.success.kind === "link" ||
          workerLeaf.success.kind === "special"
        ) {
          leafState = "non-directory";
        } else if (workerLeaf.success.kind !== "tree-summary") {
          leafState = "other-tree";
        } else {
          const summary = workerLeaf.success;
          observedLeafSummary = summary;
          if (beforeTree !== null && matchesTreeSummary(summary, beforeTree)) {
            leafState = "reviewed-before-tree";
          } else if (
            beforeTree !== null &&
            matchesSerializedSkillIdentity(summary.identity, beforeTree.identity)
          ) {
            leafState = "edited-owned-before-tree";
          } else {
            const publishStepIndex = originalPlan.steps.findIndex(
              (step) => step === "publish-copy" || step === "publish-archive",
            );
            const publishStep =
              publishStepIndex >= 0 ? originalOp.steps[publishStepIndex] : undefined;
            const expectedPublishedDesc =
              originalPlan.mode === "update-copy"
                ? originalPlan.descriptorDigest
                : originalPlan.mode === "undo-update-copy"
                  ? originalPlan.expectedArchiveDescriptorDigest
                  : null;
            if (
              publishStep !== undefined &&
              publishStep.state === "done" &&
              publishStep.receipt?.kind === "tree" &&
              expectedPublishedDesc !== null &&
              publishStep.receipt.descriptorDigest === expectedPublishedDesc &&
              matchesSerializedSkillIdentity(summary.identity, publishStep.receipt.identity) &&
              summary.digest === publishStep.receipt.contentModeDigest &&
              summary.descriptorDigest === expectedPublishedDesc
            ) {
              leafState = "published-marked-tree";
              publishedReceiptIdentity = publishStep.receipt.identity;
            } else {
              leafState = "other-tree";
            }
          }
        }
      }

      // Plan owned Git exclude state if checkout is present.
      const verifyPaths =
        quarantineState === "intact"
          ? [copySlotPathForOp("quarantine", originalOpId)]
          : [copySlotPathForOp("stage", originalOpId)];
      const plannedGit = yield* planOwnedGitExcludesForPreview(deps, {
        proved: target,
        environmentId,
        verifyPaths,
      });
      if (plannedGit.ok) {
        gitPlan = plannedGit.gitPlan;
        needsOwnedGitExclude = plannedGit.needsExcludeWrite;
      } else {
        gitPlanError = plannedGit.reason;
      }

      checkoutState = {
        kind: "present",
        leaf: leafState,
        slots: {
          quarantine: quarantineState,
          stage: hasStage ? "present" : "absent",
          swap: hasSwap ? "present" : "absent",
          priorRepairSlotsPresent,
        },
      };
    }
  }

  // Locate and independently verify saved archive only when checkout is present;
  // verified-gone and present-unregistered make zero worker calls.
  let savedArchiveState: CopyRepairSavedArchiveState = "not-applicable";
  let verifiedArchive: VerifiedSavedArchiveInfo | null = null;
  if (checkoutState.kind === "verified-gone" || checkoutState.kind === "present-unregistered") {
    if (
      originalPlan.mode !== "install-copy" &&
      originalPlan.mode !== "undo-remove-copy" &&
      originalOp.reservedBytes > 0
    ) {
      savedArchiveState = "unverifiable";
    }
  } else if (checkoutState.kind === "present" && originalPlan.mode !== "install-copy") {
    const archiveSpec =
      originalPlan.mode === "undo-remove-copy"
        ? {
            ownerOpId: originalPlan.undoOfOpId,
            stepOrdinal: originalPlan.sourceArchiveStepOrdinal,
            expectedSha256: originalPlan.sourceArchiveSha256,
            expectedByteLength: originalPlan.sourceArchiveByteLength,
            expectedDescriptorDigest: originalPlan.expectedArchiveDescriptorDigest,
          }
        : {
            ownerOpId: originalOpId,
            stepOrdinal: originalPlan.steps.indexOf("quarantine-copy"),
            expectedSha256: null as LibraryContentDigest | null,
            expectedByteLength: null as number | null,
            expectedDescriptorDigest: originalPlan.beforeTree.descriptorDigest,
          };

    const locatedResult = yield* Effect.result(
      deps.journal.locateUndo(archiveSpec.ownerOpId, "filesystem", "repair", {
        forRepairOfOpId: originalOpId,
      }),
    );
    if (Result.isFailure(locatedResult)) {
      if (
        isSqlError(locatedResult.failure) ||
        locatedResult.failure.reason !== "undo-unavailable"
      ) {
        return {
          ok: false,
          failure: {
            reason: "storage-error",
            guidance:
              "Could not read the saved preimage record from storage. Retry Preview once storage is available.",
          },
        };
      }
      savedArchiveState = "missing";
    } else {
      const locator = locatedResult.success.locators[archiveSpec.stepOrdinal] ?? null;
      if (
        locator === null ||
        (archiveSpec.expectedSha256 !== null && locator.sha256 !== archiveSpec.expectedSha256) ||
        (archiveSpec.expectedByteLength !== null &&
          locator.byteLength !== archiveSpec.expectedByteLength)
      ) {
        savedArchiveState = "missing";
      } else {
        const verifiedResult = yield* Effect.result(deps.worker.verifyArchive(locator));
        if (Result.isFailure(verifiedResult)) {
          return { ok: false, failure: mapWorkerInspectionFailure(verifiedResult.failure) };
        }
        if (
          verifiedResult.success.ok &&
          verifiedResult.success.sha256 === locator.sha256 &&
          verifiedResult.success.byteLength === locator.byteLength
        ) {
          savedArchiveState = "verified";
          verifiedArchive = {
            ownerOpId: archiveSpec.ownerOpId,
            stepOrdinal: archiveSpec.stepOrdinal,
            locator,
            expectedDescriptorDigest: archiveSpec.expectedDescriptorDigest,
          };
        } else {
          savedArchiveState = "unverifiable";
        }
      }
    }
  }

  const stepSnapshots: ReadonlyArray<CopyRepairSourceStepSnapshot> = originalOp.steps.map(
    (step, index) => ({
      ordinal: step.ordinal,
      kind: originalPlan.steps[index]!,
      state: step.state,
      receiptKind: toRepairStepReceiptKind(step.receipt),
    }),
  );

  const decisionInput: CopyRepairDecisionInput = {
    originalMode: originalPlan.mode,
    originalStatus: originalOp.status,
    originalRepairsOpId: originalOp.repairsOpId,
    steps: stepSnapshots,
    activeRepairChild,
    needsOwnedGitExclude,
    placement: placementState,
    checkout: checkoutState,
    savedArchive: savedArchiveState,
  };
  const decision = decideCopyRepair(decisionInput);

  return {
    ok: true,
    inspected: {
      originalOp,
      originalPlan,
      beforeTree,
      activeRepairChild,
      placementState,
      checkoutState,
      destinationProof,
      observedLeafKind,
      observedLeafSummary,
      publishedReceiptIdentity,
      savedArchiveState,
      verifiedArchive,
      gitPlan,
      needsOwnedGitExclude,
      gitPlanError,
      decisionInput,
      decision,
    },
  };
});

function buildCopyRepairDecisionSnapshot(
  inspected: InspectedCopyRepairState,
  selected: CopyRepairDispositionPlan,
  offeredDispositions: ReadonlyArray<CopyRepairDispositionKind>,
): CopyRepairDecisionSnapshot {
  return {
    input: inspected.decisionInput,
    verifiedArchive:
      inspected.verifiedArchive === null
        ? null
        : {
            ownerOpId: inspected.verifiedArchive.ownerOpId,
            stepOrdinal: inspected.verifiedArchive.stepOrdinal,
            sha256: inspected.verifiedArchive.locator.sha256,
            byteLength: inspected.verifiedArchive.locator.byteLength,
            expectedDescriptorDigest: inspected.verifiedArchive.expectedDescriptorDigest,
          },
    offeredDispositions: [...offeredDispositions],
    selected,
  };
}

// R-88: single comparison of the whole reviewed decision against the fresh Apply decision,
// used by all three seals (restore, restore-saved, acknowledge).
function verifyReviewedRepairDecision(
  reviewed: CopyRepairDecisionSnapshot,
  inspected: InspectedCopyRepairState,
  disposition: CopyRepairDispositionKind,
):
  | {
      readonly ok: true;
      readonly plan: CopyRepairDispositionPlan;
      readonly offered: ReadonlyArray<CopyRepairDispositionKind>;
    }
  | { readonly ok: false } {
  const selected = selectDispositionFromDecision(inspected.decision, disposition);
  if (!selected.ok) {
    return { ok: false };
  }
  const current = buildCopyRepairDecisionSnapshot(inspected, selected.plan, selected.offered);
  if (!sameCopyRepairDecisionSnapshot(reviewed, current)) {
    return { ok: false };
  }
  return selected;
}

function selectDispositionFromDecision(
  decision: CopyRepairDecision,
  requested: CopyRepairDispositionKind,
):
  | {
      readonly ok: true;
      readonly plan: CopyRepairDispositionPlan;
      readonly offered: ReadonlyArray<CopyRepairDispositionKind>;
    }
  | {
      readonly ok: false;
      readonly reason: CopyRepairRefusalReason;
      readonly detail?: CopyRepairRefusalDetail;
      readonly guidance: string;
      readonly offered: ReadonlyArray<CopyRepairDispositionKind>;
    } {
  if (decision.kind === "refuse") {
    const specific = decision.unavailable[requested];
    return {
      ok: false,
      reason: specific?.reason ?? decision.reason,
      detail: specific?.detail ?? decision.detail,
      guidance: specific?.guidance ?? decision.guidance,
      offered: [],
    };
  }
  const offered = decision.offered.map((item) => item.disposition);
  const matched = decision.offered.find((item) => item.disposition === requested);
  if (matched !== undefined) {
    return { ok: true, plan: matched, offered };
  }
  const specific = decision.unavailable[requested];
  return {
    ok: false,
    reason: specific?.reason ?? "invalid-transition",
    detail: specific?.detail ?? "invalid-state-combination",
    guidance: specific?.guidance ?? COPY_REPAIR_REFUSAL_GUIDANCE["invalid-transition"],
    offered,
  };
}

export const previewCopyRepair = Effect.fn("skillOperationRepair.previewCopyRepair")(function* (
  deps: CopyRepairDependencies,
  input: CopyRepairPreviewInput,
): Effect.fn.Return<CopyRepairPreviewResult, never> {
  const inspectedResult = yield* inspectCopyRepairState(
    deps,
    input.session,
    input.environmentId,
    input.opId,
  );
  if (!inspectedResult.ok) {
    return {
      status: "refused",
      reason: inspectedResult.failure.reason,
      ...(inspectedResult.failure.detail === undefined
        ? {}
        : { detail: inspectedResult.failure.detail }),
      guidance: inspectedResult.failure.guidance,
      offeredDispositions: [],
    };
  }
  const { inspected } = inspectedResult;
  const { checkoutState: checkout, destinationProof: proof } = inspected;
  const slots = checkout.kind === "present-unregistered" ? checkout.remainingSlotPaths : undefined;
  const action = Preview.copyAction(inspected.originalPlan.mode);
  const selected = selectDispositionFromDecision(inspected.decision, input.disposition);
  if (!selected.ok) {
    const wirePreview =
      selected.reason === "repair-manual-clear" && slots
        ? Preview.refusedRepairSlots(action, inspected.originalOp.targetIdentity, slots)
        : undefined;
    return {
      status: "refused",
      reason: selected.reason,
      ...(selected.detail === undefined ? {} : { detail: selected.detail }),
      guidance: selected.guidance,
      offeredDispositions: selected.offered,
      ...(wirePreview === undefined ? {} : { wirePreview }),
    };
  }
  const chosen = selected.plan;
  const repairPreview = (fingerprint?: LibraryContentDigest) => {
    const targets: SkillOps.SkillOperationTargetPreview[] = [];
    if (proof?.kind === "present" && checkout.kind === "present") {
      const before = Preview.repairLeafImage(
        proof.target.entry,
        checkout.leaf,
        inspected.observedLeafKind,
        checkout.leaf === "reviewed-before-tree" &&
          inspected.beforeTree?.classification === "unchanged"
          ? inspected.observedLeafSummary?.descriptorDigest
          : inspected.observedLeafSummary?.rawFingerprint,
      );
      const after = fingerprint === undefined ? before : Preview.image("directory", fingerprint);
      targets.push(Preview.copyTarget(proof.target, before, after, chosen.disposition));
    }
    return Preview.placementPreview({
      action,
      direction: "repair",
      targets,
      offeredDispositions: selected.offered,
      disclosures: chosen.disclosures,
      ...(chosen.manualClearNotice && { manualClearNotice: chosen.manualClearNotice }),
    });
  };

  if (chosen.disposition === "restore") {
    const beforePlacement = getBeforePlacementFromPlan(inspected.originalPlan);
    const beforeTree = inspected.beforeTree;
    if (
      beforePlacement === null ||
      beforeTree === null ||
      inspected.destinationProof === null ||
      inspected.destinationProof.kind !== "present"
    ) {
      return {
        status: "refused",
        reason: "invalid-transition",
        guidance: COPY_REPAIR_REFUSAL_GUIDANCE["invalid-transition"],
        offeredDispositions: selected.offered,
      };
    }
    if (inspected.gitPlan === null) {
      return {
        status: "refused",
        reason: inspected.gitPlanError ?? "git-exclude-unavailable",
        guidance:
          "The repository's Git info/exclude file is unavailable or does not ignore temporary skill slots. Restore writable .git/info/exclude rules (or move remaining slots aside to acknowledge) and re-run Preview to reach the restore, restore-saved, or acknowledge row.",
        offeredDispositions: selected.offered,
      };
    }

    const steps = chosen.effects as ReadonlyArray<CopyRepairRestoreStepKind>;
    const targetIdentity = repairTargetIdentityForFilesystem(input.opId);
    const decisionSnapshot = buildCopyRepairDecisionSnapshot(inspected, chosen, selected.offered);
    const preconditionDigest = copyRepairPreconditionDigest({
      mode: "repair-restore",
      originalOpId: input.opId,
      originalTargetIdentity: inspected.originalOp.targetIdentity,
      witness: inspected.originalPlan.witness,
      leaf: inspected.originalPlan.leaf,
      beforePlacement,
      beforeTree,
      git: inspected.gitPlan,
      steps,
      decisionSnapshot,
    });

    const metadata: CopyRepairReviewMetadata = {
      repairReviewVersion: 1,
      mode: "repair-restore",
      originalOpId: input.opId,
      originalTargetIdentity: inspected.originalOp.targetIdentity,
      witness: inspected.originalPlan.witness,
      leaf: inspected.originalPlan.leaf,
      beforePlacement,
      beforeTree,
      git: inspected.gitPlan,
      steps,
      decisionSnapshot,
      preconditionDigest,
    };

    const preview = repairPreview(beforeTree.rawFingerprint);
    const issuedResult = yield* Effect.result(
      deps.reviews.issue({
        preview,
        environmentId: input.environmentId,
        sessionId: input.session.sessionId,
        authority: input.session.authority,
        scopes: input.session.scopes,
        operationClass: "filesystem",
        action: "repair-copy",
        evidence: {
          targetIdentity,
          version: preconditionDigest,
          metadata,
        },
      }),
    );
    if (Result.isFailure(issuedResult)) {
      return {
        status: "refused",
        reason: issuedResult.failure.reason,
        guidance: "Could not issue a review token for Copy repair.",
        offeredDispositions: selected.offered,
      };
    }

    const gitEffect =
      inspected.gitPlan.kind === "none"
        ? ({ kind: "none", reason: inspected.gitPlan.reason } as const)
        : ({
            kind:
              steps[0] === "ensure-git-exclude" ? "write-exclude-block" : "exclude-block-present",
            expectedBlockDigest: inspected.gitPlan.expectedBlockDigest,
          } as const);

    return {
      status: "ready",
      wirePreview: preview(issuedResult.success),
      reviewId: issuedResult.success.reviewId,
      expiresAt: issuedResult.success.expiresAt,
      originalOpId: input.opId,
      priorRepairId: null,
      disposition: "restore",
      finishDisposition: chosen.finishDisposition,
      targetIdentity,
      projectId: inspected.originalPlan.witness.projectId,
      checkoutKey: inspected.originalPlan.witness.checkoutKey,
      leaf: inspected.originalPlan.leaf,
      steps,
      gitEffect,
      disclosures: chosen.disclosures,
      offeredDispositions: selected.offered,
      preconditionDigest,
    };
  }

  if (chosen.disposition === "restore-saved") {
    if (
      inspected.verifiedArchive === null ||
      inspected.destinationProof === null ||
      inspected.destinationProof.kind !== "present"
    ) {
      return {
        status: "refused",
        reason: "undo-unavailable",
        guidance: COPY_REPAIR_REFUSAL_GUIDANCE["undo-unavailable"],
        offeredDispositions: selected.offered,
      };
    }
    if (inspected.gitPlan === null) {
      return {
        status: "refused",
        reason: inspected.gitPlanError ?? "git-exclude-unavailable",
        guidance:
          "The repository's Git info/exclude file is unavailable or does not ignore temporary skill slots. Restore writable .git/info/exclude rules (or move remaining slots aside to acknowledge) and re-run Preview to reach the restore, restore-saved, or acknowledge row.",
        offeredDispositions: selected.offered,
      };
    }
    if (
      chosen.placementEffect !== "reconcile-before-placement" &&
      chosen.placementEffect !== "insert-restore-placement"
    ) {
      return {
        status: "refused",
        reason: "invalid-transition",
        guidance: COPY_REPAIR_REFUSAL_GUIDANCE["invalid-transition"],
        offeredDispositions: selected.offered,
      };
    }

    const witness = inspected.originalPlan.witness;
    const leaf = inspected.originalPlan.leaf;
    const beforePlacement = getBeforePlacementFromPlan(inspected.originalPlan);
    const beforeTree = inspected.beforeTree;
    const restorePlacement =
      inspected.originalPlan.mode === "undo-remove-copy"
        ? inspected.originalPlan.restorePlacement
        : null;

    if (chosen.placementEffect === "reconcile-before-placement") {
      if (beforePlacement === null || beforeTree === null) {
        return {
          status: "refused",
          reason: "invalid-transition",
          guidance: COPY_REPAIR_REFUSAL_GUIDANCE["invalid-transition"],
          offeredDispositions: selected.offered,
        };
      }
      const draftCheck = yield* Effect.result(
        deps.placementStore.validateCopyPlacementUpdateDraft({
          placementId: beforePlacement.placementId,
          expectedRowVersion: beforePlacement.rowVersion,
          realizationCheckoutKey: beforePlacement.realizationCheckoutKey,
          expectedOwnedRootId: beforePlacement.ownedRootId,
          expectedEntryIdentity: parseSkillIdentity(beforeTree.identity),
          packageId: beforePlacement.packageId,
          revisionId: beforePlacement.revisionId,
          componentId: beforePlacement.componentId,
        }),
      );
      if (Result.isFailure(draftCheck)) {
        return {
          status: "refused",
          reason: "invalid-transition",
          guidance: COPY_REPAIR_REFUSAL_GUIDANCE["invalid-transition"],
          offeredDispositions: selected.offered,
        };
      }
    } else {
      if (restorePlacement === null) {
        return {
          status: "refused",
          reason: "invalid-transition",
          guidance: COPY_REPAIR_REFUSAL_GUIDANCE["invalid-transition"],
          offeredDispositions: selected.offered,
        };
      }
      const ownedRootId = skillPhysicalRootKey({
        boundaryIdentity: inspected.destinationProof.target.boundary.identity,
        rootFamily: "neutral",
      });
      if (ownedRootId !== restorePlacement.ownedRootId) {
        return {
          status: "refused",
          reason: "wrong-checkout",
          guidance: COPY_REPAIR_REFUSAL_GUIDANCE["wrong-checkout"],
          offeredDispositions: selected.offered,
        };
      }
      const draftCheck = yield* Effect.result(
        deps.placementStore.validateCopyPlacementDraft({
          placementId: restorePlacement.placementId,
          initialRowVersion: restorePlacement.rowVersion + 1,
          scopeKind: witness.scope === "environment" ? "environment" : "project",
          projectId: witness.projectId,
          placementCheckoutKey: witness.scope === "environment" ? null : witness.checkoutKey,
          realizationCheckoutKey: restorePlacement.realizationCheckoutKey,
          rootKind: ".agents/skills",
          leaf,
          packageId: restorePlacement.packageId,
          revisionId: restorePlacement.revisionId,
          componentId: restorePlacement.componentId,
          ownedRootId,
          checkoutLocator: witness,
        }),
      );
      if (Result.isFailure(draftCheck)) {
        return {
          status: "refused",
          reason: "invalid-transition",
          guidance: COPY_REPAIR_REFUSAL_GUIDANCE["invalid-transition"],
          offeredDispositions: selected.offered,
        };
      }
    }

    const steps = chosen.effects as ReadonlyArray<CopyRepairRestoreSavedStepKind>;
    const targetIdentity = repairTargetIdentityForFilesystem(input.opId);
    const verifiedArchive = inspected.verifiedArchive;
    const decisionSnapshot = buildCopyRepairDecisionSnapshot(inspected, chosen, selected.offered);
    const preconditionDigest = copyRepairPreconditionDigest({
      mode: "repair-restore-saved",
      originalOpId: input.opId,
      originalTargetIdentity: inspected.originalOp.targetIdentity,
      archiveOwnerOpId: verifiedArchive.ownerOpId,
      archiveStepOrdinal: verifiedArchive.stepOrdinal,
      archiveSha256: verifiedArchive.locator.sha256,
      archiveByteLength: verifiedArchive.locator.byteLength,
      expectedDescriptorDigest: verifiedArchive.expectedDescriptorDigest,
      witness,
      leaf,
      placementEffect: chosen.placementEffect,
      beforePlacement,
      restorePlacement,
      beforeTree,
      preservesPartialQuarantineSlot: chosen.preservesPartialQuarantineSlot,
      git: inspected.gitPlan,
      steps,
      decisionSnapshot,
    });

    const metadata: CopyRepairReviewMetadata = {
      repairReviewVersion: 1,
      mode: "repair-restore-saved",
      originalOpId: input.opId,
      originalTargetIdentity: inspected.originalOp.targetIdentity,
      archiveOwnerOpId: verifiedArchive.ownerOpId,
      archiveStepOrdinal: verifiedArchive.stepOrdinal,
      archiveSha256: verifiedArchive.locator.sha256,
      archiveByteLength: verifiedArchive.locator.byteLength,
      expectedDescriptorDigest: verifiedArchive.expectedDescriptorDigest,
      witness,
      leaf,
      placementEffect: chosen.placementEffect,
      beforePlacement,
      restorePlacement,
      beforeTree,
      preservesPartialQuarantineSlot: chosen.preservesPartialQuarantineSlot,
      git: inspected.gitPlan,
      steps,
      decisionSnapshot,
      preconditionDigest,
    };

    const preview = repairPreview(verifiedArchive.expectedDescriptorDigest);
    const issuedResult = yield* Effect.result(
      deps.reviews.issue({
        preview,
        environmentId: input.environmentId,
        sessionId: input.session.sessionId,
        authority: input.session.authority,
        scopes: input.session.scopes,
        operationClass: "filesystem",
        action: "repair-copy",
        evidence: {
          targetIdentity,
          version: preconditionDigest,
          metadata,
        },
      }),
    );
    if (Result.isFailure(issuedResult)) {
      return {
        status: "refused",
        reason: issuedResult.failure.reason,
        guidance: "Could not issue a review token for Copy repair.",
        offeredDispositions: selected.offered,
      };
    }

    const gitEffect =
      inspected.gitPlan.kind === "none"
        ? ({ kind: "none", reason: inspected.gitPlan.reason } as const)
        : ({
            kind:
              steps[0] === "ensure-git-exclude" ? "write-exclude-block" : "exclude-block-present",
            expectedBlockDigest: inspected.gitPlan.expectedBlockDigest,
          } as const);

    return {
      status: "ready",
      wirePreview: preview(issuedResult.success),
      reviewId: issuedResult.success.reviewId,
      expiresAt: issuedResult.success.expiresAt,
      originalOpId: input.opId,
      priorRepairId: null,
      disposition: "restore-saved",
      finishDisposition: chosen.finishDisposition,
      targetIdentity,
      projectId: witness.projectId,
      checkoutKey: witness.checkoutKey,
      leaf,
      steps,
      gitEffect,
      ...(chosen.manualClearNotice === undefined
        ? {}
        : { manualClearNotice: chosen.manualClearNotice }),
      disclosures: chosen.disclosures,
      offeredDispositions: selected.offered,
      preconditionDigest,
    };
  }

  // chosen.disposition === "acknowledge"
  if (
    (chosen.finishDisposition !== "resolved" &&
      chosen.finishDisposition !== "checkout-gone" &&
      chosen.finishDisposition !== "checkout-unregistered") ||
    chosen.placementEffect === "insert-restore-placement"
  ) {
    return {
      status: "refused",
      reason: "invalid-transition",
      guidance: COPY_REPAIR_REFUSAL_GUIDANCE["invalid-transition"],
      offeredDispositions: selected.offered,
    };
  }

  const witness = inspected.originalPlan.witness;
  const leaf = inspected.originalPlan.leaf;
  const beforePlacement = getBeforePlacementFromPlan(inspected.originalPlan);
  const beforeTree = inspected.beforeTree;
  const priorRepairId = chosen.priorRepairId as SkillOps.SkillOperationId | null;
  const observedLeafKind: CopyRepairAcknowledgeObservedLeafKind =
    inspected.checkoutState.kind === "verified-gone"
      ? "checkout-gone"
      : inspected.checkoutState.kind === "present-unregistered"
        ? "checkout-unregistered"
        : inspected.checkoutState.kind === "present"
          ? inspected.checkoutState.leaf
          : "absent";
  const observedLeafSummary =
    inspected.checkoutState.kind === "present"
      ? serializeObservedLeafSummary(inspected.observedLeafSummary)
      : null;

  let publishedTarget: CopyRepairAcknowledgePublishedTarget | null = null;
  if (chosen.placementEffect === "delete-before-placement") {
    if (beforePlacement === null || beforeTree === null) {
      return {
        status: "refused",
        reason: "invalid-transition",
        guidance: COPY_REPAIR_REFUSAL_GUIDANCE["invalid-transition"],
        offeredDispositions: selected.offered,
      };
    }
    const draftCheck = yield* Effect.result(
      deps.placementStore.validateCopyPlacementDeleteDraft({
        placementId: beforePlacement.placementId,
        expectedRowVersion: beforePlacement.rowVersion,
        realizationCheckoutKey: beforePlacement.realizationCheckoutKey,
        expectedOwnedRootId: beforePlacement.ownedRootId,
        expectedEntryIdentity: parseSkillIdentity(beforeTree.identity),
      }),
    );
    if (Result.isFailure(draftCheck)) {
      return {
        status: "refused",
        reason: "invalid-transition",
        guidance: COPY_REPAIR_REFUSAL_GUIDANCE["invalid-transition"],
        offeredDispositions: selected.offered,
      };
    }
  } else if (chosen.placementEffect === "reconcile-before-placement") {
    if (beforePlacement === null || beforeTree === null || observedLeafSummary === null) {
      return {
        status: "refused",
        reason: "invalid-transition",
        guidance: COPY_REPAIR_REFUSAL_GUIDANCE["invalid-transition"],
        offeredDispositions: selected.offered,
      };
    }
    const draftCheck = yield* Effect.result(
      deps.placementStore.validateCopyPlacementUpdateDraft({
        placementId: beforePlacement.placementId,
        expectedRowVersion: beforePlacement.rowVersion,
        realizationCheckoutKey: beforePlacement.realizationCheckoutKey,
        expectedOwnedRootId: beforePlacement.ownedRootId,
        expectedEntryIdentity: parseSkillIdentity(beforeTree.identity),
        packageId: beforePlacement.packageId,
        revisionId: beforePlacement.revisionId,
        componentId: beforePlacement.componentId,
      }),
    );
    if (Result.isFailure(draftCheck)) {
      return {
        status: "refused",
        reason: "invalid-transition",
        guidance: COPY_REPAIR_REFUSAL_GUIDANCE["invalid-transition"],
        offeredDispositions: selected.offered,
      };
    }
  } else if (chosen.placementEffect === "reconcile-published-placement") {
    if (beforePlacement === null || beforeTree === null || observedLeafSummary === null) {
      return {
        status: "refused",
        reason: "invalid-transition",
        guidance: COPY_REPAIR_REFUSAL_GUIDANCE["invalid-transition"],
        offeredDispositions: selected.offered,
      };
    }
    if (inspected.originalPlan.mode === "update-copy") {
      publishedTarget = {
        packageId: inspected.originalPlan.packageId,
        revisionId: inspected.originalPlan.revisionId,
        componentId: inspected.originalPlan.componentId,
        installedFingerprint: observedLeafSummary.rawFingerprint,
      };
    } else if (inspected.originalPlan.mode === "undo-update-copy") {
      publishedTarget = {
        packageId: inspected.originalPlan.restorePlacement.packageId,
        revisionId: inspected.originalPlan.restorePlacement.revisionId,
        componentId: inspected.originalPlan.restorePlacement.componentId,
        installedFingerprint: inspected.originalPlan.restorePlacement.installedFingerprint,
      };
    } else {
      return {
        status: "refused",
        reason: "invalid-transition",
        guidance: COPY_REPAIR_REFUSAL_GUIDANCE["invalid-transition"],
        offeredDispositions: selected.offered,
      };
    }
    const draftCheck = yield* Effect.result(
      deps.placementStore.validateCopyPlacementUpdateDraft({
        placementId: beforePlacement.placementId,
        expectedRowVersion: beforePlacement.rowVersion,
        realizationCheckoutKey: beforePlacement.realizationCheckoutKey,
        expectedOwnedRootId: beforePlacement.ownedRootId,
        expectedEntryIdentity: parseSkillIdentity(beforeTree.identity),
        packageId: publishedTarget.packageId,
        revisionId: publishedTarget.revisionId,
        componentId: publishedTarget.componentId,
      }),
    );
    if (Result.isFailure(draftCheck)) {
      return {
        status: "refused",
        reason: "invalid-transition",
        guidance: COPY_REPAIR_REFUSAL_GUIDANCE["invalid-transition"],
        offeredDispositions: selected.offered,
      };
    }
  }

  const placementId = beforePlacement?.placementId ?? null;
  const steps: ReadonlyArray<CopyRepairAcknowledgeStepKind> = ["record-repair-ack"];
  const targetIdentity = repairTargetIdentityForAcknowledge(input.opId, priorRepairId);
  const decisionSnapshot = buildCopyRepairDecisionSnapshot(inspected, chosen, selected.offered);
  const preconditionDigest = copyRepairPreconditionDigest({
    mode: "repair-acknowledge",
    originalOpId: input.opId,
    priorRepairId,
    originalTargetIdentity: inspected.originalOp.targetIdentity,
    finishDisposition: chosen.finishDisposition,
    placementEffect: chosen.placementEffect,
    placementId,
    witness,
    leaf,
    observedLeafKind,
    observedLeafSummary,
    beforePlacement,
    beforeTree,
    publishedTarget,
    steps,
    decisionSnapshot,
  });

  const metadata: CopyRepairReviewMetadata = {
    repairReviewVersion: 1,
    mode: "repair-acknowledge",
    originalOpId: input.opId,
    priorRepairId,
    originalTargetIdentity: inspected.originalOp.targetIdentity,
    finishDisposition: chosen.finishDisposition,
    placementEffect: chosen.placementEffect,
    placementId,
    witness,
    leaf,
    observedLeafKind,
    observedLeafSummary,
    beforePlacement,
    beforeTree,
    publishedTarget,
    steps,
    decisionSnapshot,
    preconditionDigest,
  };

  const preview = repairPreview();
  const issuedResult = yield* Effect.result(
    deps.reviews.issue({
      preview,
      environmentId: input.environmentId,
      sessionId: input.session.sessionId,
      authority: input.session.authority,
      scopes: input.session.scopes,
      operationClass: "filesystem",
      action: "repair-copy",
      evidence: {
        targetIdentity,
        version: preconditionDigest,
        metadata,
      },
    }),
  );
  if (Result.isFailure(issuedResult)) {
    return {
      status: "refused",
      reason: issuedResult.failure.reason,
      guidance: "Could not issue a review token for Copy repair.",
      offeredDispositions: selected.offered,
    };
  }

  return {
    status: "ready",
    wirePreview: preview(issuedResult.success),
    reviewId: issuedResult.success.reviewId,
    expiresAt: issuedResult.success.expiresAt,
    originalOpId: input.opId,
    priorRepairId,
    disposition: "acknowledge",
    finishDisposition: chosen.finishDisposition,
    targetIdentity,
    projectId: witness.projectId,
    checkoutKey: witness.checkoutKey,
    leaf,
    steps,
    gitEffect: { kind: "none", reason: "not-applicable" },
    disclosures: chosen.disclosures,
    offeredDispositions: selected.offered,
    preconditionDigest,
  };
});

export const applyCopyRepair = Effect.fn("skillOperationRepair.applyCopyRepair")(function* (
  deps: CopyRepairDependencies,
  input: CopyRepairApplyInput,
): Effect.fn.Return<Executor.SkillOperationExecuteResult, SkillOperationExecutorError> {
  let unregisteredRegistrationReturned = false;
  const executed = deps.executor.execute({
    session: input.session,
    environmentId: input.environmentId,
    reviewId: input.reviewId,
    requestId: input.requestId,
    operationClass: "filesystem",
    direction: "repair",
    seal: Effect.fn("skillOperationRepair.applyCopyRepair.seal")(function* (claimedReview) {
      unregisteredRegistrationReturned = false;
      if (claimedReview.action !== "repair-copy") {
        return yield* toRepairExecutorError("review-invalid");
      }
      const decodedMeta = decodeCopyRepairReviewMetadata(claimedReview.evidence.metadata);
      if (Option.isNone(decodedMeta)) {
        return yield* toRepairExecutorError("review-invalid");
      }
      const meta = decodedMeta.value;
      const expectedTargetIdentity =
        meta.mode === "repair-acknowledge"
          ? repairTargetIdentityForAcknowledge(meta.originalOpId, meta.priorRepairId)
          : repairTargetIdentityForFilesystem(meta.originalOpId);
      if (
        claimedReview.evidence.targetIdentity !== expectedTargetIdentity ||
        claimedReview.evidence.version !== meta.preconditionDigest
      ) {
        return yield* toRepairExecutorError("review-invalid");
      }

      // R-87: re-inspect through the exact same inspection + pure decision before sealing.
      const inspectedResult = yield* inspectCopyRepairState(
        deps,
        input.session,
        input.environmentId,
        meta.originalOpId,
      );
      if (!inspectedResult.ok) {
        const failureReason = inspectedResult.failure.reason;
        const executorReason: SkillOperationExecutorError["reason"] =
          failureReason === "busy" ||
          failureReason === "storage-error" ||
          failureReason === "team-host" ||
          failureReason === "route-forbidden" ||
          failureReason === "scope-required" ||
          failureReason === "target-conflict"
            ? failureReason
            : "changed";
        return yield* toRepairExecutorError(
          executorReason,
          undefined,
          inspectedResult.failure.guidance,
        );
      }
      const { inspected } = inspectedResult;

      if (meta.mode === "repair-acknowledge") {
        const selected = verifyReviewedRepairDecision(
          meta.decisionSnapshot,
          inspected,
          "acknowledge",
        );
        if (
          !selected.ok ||
          selected.plan.finishDisposition !== meta.finishDisposition ||
          (selected.plan.priorRepairId ?? null) !== meta.priorRepairId ||
          selected.plan.placementEffect !== meta.placementEffect ||
          !sameSkillCheckoutWitness(inspected.originalPlan.witness, meta.witness) ||
          inspected.originalPlan.leaf !== meta.leaf ||
          inspected.originalOp.targetIdentity !== meta.originalTargetIdentity
        ) {
          const refusedAck =
            inspected.decision.kind === "refuse"
              ? inspected.decision.unavailable.acknowledge
              : undefined;
          const isUnregSlotBlocked =
            meta.finishDisposition === "checkout-unregistered" &&
            refusedAck?.reason === "repair-manual-clear";
          return yield* toRepairExecutorError(
            isUnregSlotBlocked ? "repair-manual-clear" : "changed",
            undefined,
            isUnregSlotBlocked
              ? refusedAck.guidance
              : meta.finishDisposition === "checkout-unregistered" &&
                  refusedAck?.reason === "unreadable"
                ? refusedAck.guidance
                : COPY_REPAIR_REFUSAL_GUIDANCE.changed,
          );
        }

        if (meta.finishDisposition === "checkout-gone") {
          if (
            inspected.checkoutState.kind !== "verified-gone" ||
            inspected.destinationProof?.kind !== "verified-gone"
          ) {
            return yield* toRepairExecutorError(
              "changed",
              undefined,
              COPY_REPAIR_REFUSAL_GUIDANCE.changed,
            );
          }
        } else if (meta.finishDisposition === "checkout-unregistered") {
          if (
            inspected.checkoutState.kind !== "present-unregistered" ||
            inspected.destinationProof?.kind !== "present-unregistered"
          ) {
            return yield* toRepairExecutorError(
              "changed",
              undefined,
              COPY_REPAIR_REFUSAL_GUIDANCE.changed,
            );
          }
        } else {
          if (
            inspected.checkoutState.kind !== "present" ||
            inspected.destinationProof?.kind !== "present" ||
            inspected.checkoutState.leaf !== meta.observedLeafKind ||
            !sameObservedLeafSummary(
              serializeObservedLeafSummary(inspected.observedLeafSummary),
              meta.observedLeafSummary,
            )
          ) {
            return yield* toRepairExecutorError(
              "changed",
              undefined,
              COPY_REPAIR_REFUSAL_GUIDANCE.changed,
            );
          }
        }

        const scopeKind = meta.witness.scope === "environment" ? "environment" : "project";
        const ownedRootId = skillPhysicalRootKey({
          boundaryIdentity: parseSkillIdentity(meta.witness.boundaryIdentity),
          rootFamily: "neutral",
        });
        const leafKey = skillLeafKey(meta.leaf);

        let validatedDeleteDraft: Effect.Success<
          ReturnType<SkillPlacementStore["Service"]["validateCopyPlacementDeleteDraft"]>
        > | null = null;
        let validatedUpdateDraft: Effect.Success<
          ReturnType<SkillPlacementStore["Service"]["validateCopyPlacementUpdateDraft"]>
        > | null = null;

        if (meta.placementEffect === "delete-before-placement") {
          if (meta.beforePlacement === null || meta.beforeTree === null) {
            return yield* toRepairExecutorError("invalid-plan");
          }
          validatedDeleteDraft = yield* deps.placementStore
            .validateCopyPlacementDeleteDraft({
              placementId: meta.beforePlacement.placementId,
              expectedRowVersion: meta.beforePlacement.rowVersion,
              realizationCheckoutKey: meta.beforePlacement.realizationCheckoutKey,
              expectedOwnedRootId: meta.beforePlacement.ownedRootId,
              expectedEntryIdentity: parseSkillIdentity(meta.beforeTree.identity),
            })
            .pipe(Effect.mapError((error) => toRepairExecutorError("invalid-plan", error)));
        } else if (meta.placementEffect === "reconcile-before-placement") {
          if (
            meta.beforePlacement === null ||
            meta.beforeTree === null ||
            meta.observedLeafSummary === null
          ) {
            return yield* toRepairExecutorError("invalid-plan");
          }
          validatedUpdateDraft = yield* deps.placementStore
            .validateCopyPlacementUpdateDraft({
              placementId: meta.beforePlacement.placementId,
              expectedRowVersion: meta.beforePlacement.rowVersion,
              realizationCheckoutKey: meta.beforePlacement.realizationCheckoutKey,
              expectedOwnedRootId: meta.beforePlacement.ownedRootId,
              expectedEntryIdentity: parseSkillIdentity(meta.beforeTree.identity),
              packageId: meta.beforePlacement.packageId,
              revisionId: meta.beforePlacement.revisionId,
              componentId: meta.beforePlacement.componentId,
            })
            .pipe(Effect.mapError((error) => toRepairExecutorError("invalid-plan", error)));
        } else if (meta.placementEffect === "reconcile-published-placement") {
          if (
            meta.beforePlacement === null ||
            meta.beforeTree === null ||
            meta.publishedTarget === null ||
            meta.observedLeafSummary === null
          ) {
            return yield* toRepairExecutorError("invalid-plan");
          }
          validatedUpdateDraft = yield* deps.placementStore
            .validateCopyPlacementUpdateDraft({
              placementId: meta.beforePlacement.placementId,
              expectedRowVersion: meta.beforePlacement.rowVersion,
              realizationCheckoutKey: meta.beforePlacement.realizationCheckoutKey,
              expectedOwnedRootId: meta.beforePlacement.ownedRootId,
              expectedEntryIdentity: parseSkillIdentity(meta.beforeTree.identity),
              packageId: meta.publishedTarget.packageId,
              revisionId: meta.publishedTarget.revisionId,
              componentId: meta.publishedTarget.componentId,
            })
            .pipe(Effect.mapError((error) => toRepairExecutorError("invalid-plan", error)));
        } else {
          const vacancy = yield* deps.placementStore
            .checkFreshCopySlotVacant({
              scopeKind,
              projectId: meta.witness.projectId,
              checkoutKey: meta.witness.checkoutKey,
              rootKind: ".agents/skills",
              ownedRootId,
              leafKey,
              ...(inspected.originalPlan.mode === "undo-remove-copy"
                ? { placementId: inspected.originalPlan.restorePlacement.placementId }
                : {}),
            })
            .pipe(Effect.mapError((error) => toRepairExecutorError("storage-error", error)));
          if (vacancy.kind !== "vacant") {
            return yield* toRepairExecutorError("target-conflict");
          }
        }

        const persistedPlan: CopyRepairAcknowledgePersistedPlan = {
          repairVersion: 1,
          mode: "repair-acknowledge",
          originalOpId: meta.originalOpId,
          priorRepairId: meta.priorRepairId,
          originalTargetIdentity: meta.originalTargetIdentity,
          finishDisposition: meta.finishDisposition,
          placementEffect: meta.placementEffect,
          placementId: meta.placementId,
          witness: meta.witness,
          leaf: meta.leaf,
          observedLeafKind: meta.observedLeafKind,
          observedLeafSummary: meta.observedLeafSummary,
          beforePlacement: meta.beforePlacement,
          beforeTree: meta.beforeTree,
          publishedTarget: meta.publishedTarget,
          steps: meta.steps,
        };
        const stepImages = copyRepairStepImages(persistedPlan);
        const ackImage = stepImages[0]!;
        const steps: ReadonlyArray<Executor.SkillOperationStep> = [
          {
            preimage: ackImage.preimage,
            postimage: ackImage.postimage,
            undo: null,
            run: Effect.fn("skillOperationRepair.recordRepairAck")(function* () {
              if (
                meta.finishDisposition === "checkout-gone" ||
                meta.finishDisposition === "checkout-unregistered"
              ) {
                const expectedProofKind =
                  meta.finishDisposition === "checkout-gone"
                    ? "verified-gone"
                    : "present-unregistered";
                const proofResult = yield* Effect.result(
                  deps.targets.proveDestinationRecoveryOrGone(
                    meta.witness,
                    meta.originalTargetIdentity,
                    meta.leaf,
                  ),
                );
                if (
                  Result.isFailure(proofResult) ||
                  proofResult.success.kind !== expectedProofKind
                ) {
                  return { kind: "conflict" as const, reason: "changed" };
                }
                if (
                  meta.finishDisposition === "checkout-unregistered" &&
                  proofResult.success.kind === "present-unregistered"
                ) {
                  const remaining = yield* observeUnregisteredOperationSlots(
                    deps,
                    proofResult.success.boundary,
                    meta.originalOpId,
                    meta.priorRepairId,
                  );
                  if (remaining === null)
                    return { kind: "conflict" as const, reason: "unreadable" };
                  if (remaining.length > 0) {
                    return { kind: "conflict" as const, reason: "repair-manual-clear" };
                  }
                }
                return {
                  kind: "done" as const,
                  receipt: {
                    version: 1 as const,
                    kind: "repair-ack" as const,
                    disposition: meta.finishDisposition,
                    placementId: meta.placementId,
                  },
                };
              }

              const freshProofResult = yield* Effect.result(
                deps.targets.proveDestinationRecoveryOrGone(
                  meta.witness,
                  meta.originalTargetIdentity,
                  meta.leaf,
                ),
              );
              if (Result.isFailure(freshProofResult)) {
                return { kind: "conflict" as const, reason: freshProofResult.failure.reason };
              }
              if (freshProofResult.success.kind !== "present") {
                return {
                  kind: "conflict" as const,
                  reason:
                    freshProofResult.success.kind === "verified-gone"
                      ? "checkout-gone"
                      : "checkout-unregistered",
                };
              }
              const freshProof = freshProofResult.success.target;
              if (!hasExactNeutralParentPath(freshProof.boundary.path, freshProof.parent.path)) {
                return { kind: "conflict" as const, reason: "alternate-parent" };
              }
              const checked = yield* verifyPresentAcknowledgeCheckoutState(
                deps,
                freshProof,
                persistedPlan,
              );
              if (!checked.ok) {
                return { kind: "conflict" as const, reason: checked.reason };
              }
              return {
                kind: "done" as const,
                receipt: {
                  version: 1 as const,
                  kind: "repair-ack" as const,
                  disposition: "resolved" as const,
                  placementId: meta.placementId,
                },
              };
            }),
          },
        ];

        const claims = buildSkillRootClaims({
          scope: meta.witness.scope,
          projectId: meta.witness.projectId,
          checkoutKey: meta.witness.checkoutKey,
          boundaryIdentity: parseSkillIdentity(meta.witness.boundaryIdentity),
          rootFamilies: ["neutral"],
          leafKey,
        });

        // A.29: checkout-unregistered re-checks in its live check (both reserve and final commit)
        // that the registration still does not resolve; if it came back, refuse changed / roll back.
        const observedRepointedWorktreePath =
          inspected.destinationProof?.kind === "present-unregistered"
            ? (inspected.destinationProof.repointedWorktreePath ?? null)
            : null;
        const checkLive =
          meta.finishDisposition === "checkout-unregistered"
            ? composeCheckoutUnregisteredLiveCheck(
                deps.sql,
                meta.witness,
                observedRepointedWorktreePath,
                input.checkLive,
                () => {
                  unregisteredRegistrationReturned = true;
                },
              )
            : meta.finishDisposition === "checkout-gone"
              ? composeCheckoutGoneLiveCheck(
                  deps.sql,
                  meta.witness.projectId,
                  meta.witness.workspaceRoot,
                  input.checkLive,
                )
              : composeProjectLiveCheck(
                  deps.sql,
                  meta.witness.projectId,
                  meta.witness.workspaceRoot,
                  input.checkLive,
                );

        return {
          kind: inspected.originalOp.kind,
          targetIdentity: expectedTargetIdentity,
          preconditionDigest: meta.preconditionDigest,
          operationClasses: ["filesystem"],
          projectId: meta.witness.projectId,
          claims,
          related: {
            opId: meta.originalOpId,
            purpose: "repair",
            mode: "acknowledge",
            ...(meta.priorRepairId === null ? {} : { priorRepairId: meta.priorRepairId }),
          },
          repairFinishDisposition: meta.finishDisposition,
          plan: persistedPlan,
          steps,
          ...(checkLive === undefined ? {} : { checkLive }),
          observer: makeCopyRepairOperationObserver(deps),
          commitApplied: Effect.fn("skillOperationRepair.applyCopyRepair.commitAcknowledge")(
            function* (opId) {
              if (meta.finishDisposition === "checkout-unregistered") {
                const stillUnregistered = yield* isCheckoutStillUnregisteredSql(
                  deps.sql,
                  meta.witness,
                  observedRepointedWorktreePath,
                );
                if (!stillUnregistered) {
                  return yield* new SkillOperationSettlementError({
                    reason: "placement-conflict",
                  });
                }
              }
              if (meta.placementEffect === "delete-before-placement") {
                if (validatedDeleteDraft === null) {
                  return yield* new SkillOperationSettlementError({
                    reason: "invalid-settlement",
                  });
                }
                return yield* deps.placementStore.deleteCopyPlacementCas(validatedDeleteDraft).pipe(
                  Effect.asVoid,
                  Effect.catchTags({
                    SkillPlacementStoreError: (error) =>
                      Effect.fail(mapPlacementSettlementFailure(error)),
                  }),
                );
              }
              if (meta.placementEffect === "reconcile-before-placement") {
                if (
                  validatedUpdateDraft === null ||
                  meta.beforePlacement === null ||
                  meta.observedLeafSummary === null
                ) {
                  return yield* new SkillOperationSettlementError({
                    reason: "invalid-settlement",
                  });
                }
                return yield* deps.placementStore
                  .updateCopyPlacementCas(validatedUpdateDraft, {
                    installedFingerprint: meta.beforePlacement.installedFingerprint,
                    treeFingerprint: meta.observedLeafSummary.digest,
                    entryIdentity: preferKnownIdentity(
                      parseSkillIdentity(meta.observedLeafSummary.identity),
                      validatedUpdateDraft.expectedEntryIdentity,
                    ),
                    lastOperationId: opId,
                  })
                  .pipe(
                    Effect.asVoid,
                    Effect.catchTags({
                      SkillPlacementStoreError: (error) =>
                        Effect.fail(mapPlacementSettlementFailure(error)),
                    }),
                  );
              }
              if (meta.placementEffect === "reconcile-published-placement") {
                if (
                  validatedUpdateDraft === null ||
                  meta.publishedTarget === null ||
                  meta.observedLeafSummary === null ||
                  inspected.publishedReceiptIdentity === null
                ) {
                  return yield* new SkillOperationSettlementError({
                    reason: "invalid-settlement",
                  });
                }
                return yield* deps.placementStore
                  .updateCopyPlacementCas(validatedUpdateDraft, {
                    installedFingerprint: meta.publishedTarget.installedFingerprint,
                    treeFingerprint: meta.observedLeafSummary.digest,
                    entryIdentity: parseSkillIdentity(
                      preferKnownIdentity(
                        meta.observedLeafSummary.identity,
                        inspected.publishedReceiptIdentity,
                      ),
                    ),
                    lastOperationId: opId,
                  })
                  .pipe(
                    Effect.asVoid,
                    Effect.catchTags({
                      SkillPlacementStoreError: (error) =>
                        Effect.fail(mapPlacementSettlementFailure(error)),
                    }),
                  );
              }
              // placementEffect === "none": ensure no concurrent placement row appeared in the slot.
              return yield* deps.placementStore
                .checkFreshCopySlotVacant({
                  scopeKind,
                  projectId: meta.witness.projectId,
                  checkoutKey: meta.witness.checkoutKey,
                  rootKind: ".agents/skills",
                  ownedRootId,
                  leafKey,
                  ...(inspected.originalPlan.mode === "undo-remove-copy"
                    ? { placementId: inspected.originalPlan.restorePlacement.placementId }
                    : {}),
                })
                .pipe(
                  Effect.flatMap((vacancy) =>
                    vacancy.kind === "vacant"
                      ? Effect.void
                      : Effect.fail(
                          new SkillOperationSettlementError({ reason: "placement-conflict" }),
                        ),
                  ),
                  Effect.catchTags({
                    SkillPlacementStoreError: (error) =>
                      Effect.fail(mapPlacementSettlementFailure(error)),
                  }),
                );
            },
          ),
        } satisfies Executor.SkillOperationSealedPlan;
      }

      if (meta.mode === "repair-restore") {
        const selected = verifyReviewedRepairDecision(meta.decisionSnapshot, inspected, "restore");
        if (
          !selected.ok ||
          inspected.destinationProof === null ||
          inspected.destinationProof.kind !== "present" ||
          !sameSkillCheckoutWitness(inspected.originalPlan.witness, meta.witness) ||
          inspected.originalPlan.leaf !== meta.leaf ||
          inspected.originalOp.targetIdentity !== meta.originalTargetIdentity
        ) {
          return yield* toRepairExecutorError(
            "changed",
            undefined,
            COPY_REPAIR_REFUSAL_GUIDANCE.changed,
          );
        }

        const proved = inspected.destinationProof.target;
        yield* verifyGitStateForSeal(deps, {
          proved,
          environmentId: input.environmentId,
          git: meta.git,
        });

        const currentSteps = selected.plan.effects as ReadonlyArray<CopyRepairRestoreStepKind>;
        if (
          currentSteps.length !== meta.steps.length ||
          currentSteps.some((step, idx) => step !== meta.steps[idx])
        ) {
          return yield* toRepairExecutorError(
            "changed",
            undefined,
            COPY_REPAIR_REFUSAL_GUIDANCE.changed,
          );
        }

        const validatedUpdateDraft = yield* deps.placementStore
          .validateCopyPlacementUpdateDraft({
            placementId: meta.beforePlacement.placementId,
            expectedRowVersion: meta.beforePlacement.rowVersion,
            realizationCheckoutKey: meta.beforePlacement.realizationCheckoutKey,
            expectedOwnedRootId: meta.beforePlacement.ownedRootId,
            expectedEntryIdentity: parseSkillIdentity(meta.beforeTree.identity),
            packageId: meta.beforePlacement.packageId,
            revisionId: meta.beforePlacement.revisionId,
            componentId: meta.beforePlacement.componentId,
          })
          .pipe(Effect.mapError((error) => toRepairExecutorError("invalid-plan", error)));

        const persistedPlan: CopyRepairRestorePersistedPlan = {
          repairVersion: 1,
          mode: "repair-restore",
          originalOpId: meta.originalOpId,
          originalTargetIdentity: meta.originalTargetIdentity,
          witness: meta.witness,
          leaf: meta.leaf,
          beforePlacement: meta.beforePlacement,
          beforeTree: meta.beforeTree,
          git: meta.git,
          steps: meta.steps,
        };
        const stepImages = copyRepairStepImages(persistedPlan);
        let restoredSummary: SkillTreeSummary | null = null;
        const steps: Array<Executor.SkillOperationStep> = [];

        for (let index = 0; index < meta.steps.length; index += 1) {
          const stepKind = meta.steps[index]!;
          const image = stepImages[index]!;
          if (stepKind === "ensure-git-exclude") {
            if (meta.git.kind !== "owned") {
              return yield* toRepairExecutorError("invalid-plan");
            }
            steps.push(
              makeEnsureGitExcludeStep(deps, {
                environmentId: input.environmentId,
                witness: meta.witness,
                targetIdentity: meta.originalTargetIdentity,
                leaf: meta.leaf,
                ownedGit: meta.git,
                expectedLeaf: { kind: "absent" },
                slotKinds: ["quarantine"],
                verifyPathsForOp: () => [copySlotPathForOp("quarantine", meta.originalOpId)],
                forRepair: true,
                image,
              }),
            );
            continue;
          }

          steps.push({
            preimage: image.preimage,
            postimage: image.postimage,
            undo: null,
            run: Effect.fn("skillOperationRepair.restoreQuarantine")(function* () {
              const freshProofResult = yield* Effect.result(
                deps.targets.proveDestinationRecoveryOrGone(
                  meta.witness,
                  meta.originalTargetIdentity,
                  meta.leaf,
                ),
              );
              if (Result.isFailure(freshProofResult)) {
                return { kind: "conflict" as const, reason: freshProofResult.failure.reason };
              }
              if (freshProofResult.success.kind !== "present") {
                return {
                  kind: "conflict" as const,
                  reason:
                    freshProofResult.success.kind === "verified-gone"
                      ? "checkout-gone"
                      : "checkout-unregistered",
                };
              }
              const freshProof = freshProofResult.success.target;
              if (
                !hasExactNeutralParentPath(freshProof.boundary.path, freshProof.parent.path) ||
                freshProof.entry.kind !== "absent"
              ) {
                return { kind: "conflict" as const, reason: "target-occupied" };
              }
              const quarantineObs = yield* Effect.result(
                deps.worker.observe(freshProof, {
                  kind: "quarantine",
                  operationId: meta.originalOpId,
                }),
              );
              if (
                Result.isFailure(quarantineObs) ||
                quarantineObs.success.kind !== "tree-summary" ||
                !matchesTreeSummary(quarantineObs.success, meta.beforeTree)
              ) {
                return { kind: "conflict" as const, reason: "changed" };
              }

              // R-86: fresh owned-Git exclude gate as the parent's very last act before worker dispatch.
              const excludeFailure = yield* verifyOwnedGitExcludeSlot(deps, {
                environmentId: input.environmentId,
                git: meta.git,
                freshProof,
                slotKind: "quarantine",
                opId: meta.originalOpId,
              });
              if (excludeFailure !== null) {
                return excludeFailure;
              }

              const restored = yield* deps.worker.restore(
                freshProof,
                { kind: "absent" },
                meta.originalOpId,
                {
                  identity: preferKnownIdentity(
                    quarantineObs.success.identity,
                    parseSkillIdentity(meta.beforeTree.identity),
                  ),
                  digest: meta.beforeTree.digest,
                },
              );
              if (!matchesTreeSummary(restored, meta.beforeTree)) {
                return { kind: "repair-required" as const, reason: "restore-mismatch" };
              }
              restoredSummary = restored;
              return {
                kind: "done" as const,
                receipt: {
                  version: 1 as const,
                  kind: "tree" as const,
                  identity: serializeSkillIdentity(restored.identity),
                  contentModeDigest: restored.digest,
                  descriptorDigest: restored.descriptorDigest,
                },
              };
            }),
          });
        }

        const claims = buildSkillRootClaims({
          scope: meta.witness.scope,
          projectId: meta.witness.projectId,
          checkoutKey: meta.witness.checkoutKey,
          boundaryIdentity: parseSkillIdentity(meta.witness.boundaryIdentity),
          rootFamilies: ["neutral"],
          leafKey: skillLeafKey(meta.leaf),
        });

        const checkLive = composeProjectLiveCheck(
          deps.sql,
          meta.witness.projectId,
          meta.witness.workspaceRoot,
          input.checkLive,
        );

        return {
          kind: inspected.originalOp.kind,
          targetIdentity: expectedTargetIdentity,
          preconditionDigest: meta.preconditionDigest,
          operationClasses: ["filesystem"],
          projectId: meta.witness.projectId,
          claims,
          related: {
            opId: meta.originalOpId,
            purpose: "repair",
            mode: "filesystem",
          },
          repairFinishDisposition: "restored",
          plan: persistedPlan,
          steps,
          ...(checkLive === undefined ? {} : { checkLive }),
          observer: makeCopyRepairOperationObserver(deps),
          commitApplied: (opId) => {
            if (restoredSummary === null) {
              return Effect.fail(
                new SkillOperationSettlementError({ reason: "invalid-settlement" }),
              );
            }
            const summary = restoredSummary;
            return deps.placementStore
              .updateCopyPlacementCas(validatedUpdateDraft, {
                installedFingerprint: meta.beforePlacement.installedFingerprint,
                treeFingerprint: summary.digest,
                entryIdentity: preferKnownIdentity(
                  summary.identity,
                  validatedUpdateDraft.expectedEntryIdentity,
                ),
                lastOperationId: opId,
              })
              .pipe(
                Effect.asVoid,
                Effect.catchTags({
                  SkillPlacementStoreError: (error) =>
                    Effect.fail(mapPlacementSettlementFailure(error)),
                }),
              );
          },
        } satisfies Executor.SkillOperationSealedPlan;
      }

      // meta.mode === "repair-restore-saved"
      const selected = verifyReviewedRepairDecision(
        meta.decisionSnapshot,
        inspected,
        "restore-saved",
      );
      if (
        !selected.ok ||
        inspected.destinationProof === null ||
        inspected.destinationProof.kind !== "present" ||
        inspected.verifiedArchive === null ||
        inspected.verifiedArchive.ownerOpId !== meta.archiveOwnerOpId ||
        inspected.verifiedArchive.stepOrdinal !== meta.archiveStepOrdinal ||
        inspected.verifiedArchive.locator.sha256 !== meta.archiveSha256 ||
        inspected.verifiedArchive.locator.byteLength !== meta.archiveByteLength ||
        inspected.verifiedArchive.expectedDescriptorDigest !== meta.expectedDescriptorDigest ||
        !sameSkillCheckoutWitness(inspected.originalPlan.witness, meta.witness) ||
        inspected.originalPlan.leaf !== meta.leaf ||
        inspected.originalOp.targetIdentity !== meta.originalTargetIdentity ||
        selected.plan.placementEffect !== meta.placementEffect ||
        selected.plan.preservesPartialQuarantineSlot !== meta.preservesPartialQuarantineSlot
      ) {
        return yield* toRepairExecutorError(
          "changed",
          undefined,
          COPY_REPAIR_REFUSAL_GUIDANCE.changed,
        );
      }

      const proved = inspected.destinationProof.target;
      yield* verifyGitStateForSeal(deps, {
        proved,
        environmentId: input.environmentId,
        git: meta.git,
      });

      const currentSteps = selected.plan.effects as ReadonlyArray<CopyRepairRestoreSavedStepKind>;
      if (
        currentSteps.length !== meta.steps.length ||
        currentSteps.some((step, idx) => step !== meta.steps[idx])
      ) {
        return yield* toRepairExecutorError(
          "changed",
          undefined,
          COPY_REPAIR_REFUSAL_GUIDANCE.changed,
        );
      }

      const scopeKind = meta.witness.scope === "environment" ? "environment" : "project";
      const ownedRootId = skillPhysicalRootKey({
        boundaryIdentity: proved.boundary.identity,
        rootFamily: "neutral",
      });
      const leafKey = skillLeafKey(meta.leaf);

      let validatedUpdateDraft: Effect.Success<
        ReturnType<SkillPlacementStore["Service"]["validateCopyPlacementUpdateDraft"]>
      > | null = null;
      let validatedInsertDraft: Effect.Success<
        ReturnType<SkillPlacementStore["Service"]["validateCopyPlacementDraft"]>
      > | null = null;

      if (meta.placementEffect === "reconcile-before-placement") {
        if (meta.beforePlacement === null || meta.beforeTree === null) {
          return yield* toRepairExecutorError("invalid-plan");
        }
        validatedUpdateDraft = yield* deps.placementStore
          .validateCopyPlacementUpdateDraft({
            placementId: meta.beforePlacement.placementId,
            expectedRowVersion: meta.beforePlacement.rowVersion,
            realizationCheckoutKey: meta.beforePlacement.realizationCheckoutKey,
            expectedOwnedRootId: meta.beforePlacement.ownedRootId,
            expectedEntryIdentity: parseSkillIdentity(meta.beforeTree.identity),
            packageId: meta.beforePlacement.packageId,
            revisionId: meta.beforePlacement.revisionId,
            componentId: meta.beforePlacement.componentId,
          })
          .pipe(Effect.mapError((error) => toRepairExecutorError("invalid-plan", error)));
      } else {
        if (meta.restorePlacement === null || ownedRootId !== meta.restorePlacement.ownedRootId) {
          return yield* toRepairExecutorError(
            "changed",
            undefined,
            COPY_REPAIR_REFUSAL_GUIDANCE.changed,
          );
        }
        const vacancy = yield* deps.placementStore
          .checkFreshCopySlotVacant({
            scopeKind,
            projectId: meta.witness.projectId,
            checkoutKey: meta.witness.checkoutKey,
            rootKind: ".agents/skills",
            ownedRootId,
            leafKey,
            placementId: meta.restorePlacement.placementId,
          })
          .pipe(Effect.mapError((error) => toRepairExecutorError("storage-error", error)));
        if (vacancy.kind !== "vacant") {
          return yield* toRepairExecutorError("target-conflict");
        }
        validatedInsertDraft = yield* deps.placementStore
          .validateCopyPlacementDraft({
            placementId: meta.restorePlacement.placementId,
            initialRowVersion: meta.restorePlacement.rowVersion + 1,
            scopeKind,
            projectId: meta.witness.projectId,
            placementCheckoutKey:
              meta.witness.scope === "environment" ? null : meta.witness.checkoutKey,
            realizationCheckoutKey: meta.restorePlacement.realizationCheckoutKey,
            rootKind: ".agents/skills",
            leaf: meta.leaf,
            packageId: meta.restorePlacement.packageId,
            revisionId: meta.restorePlacement.revisionId,
            componentId: meta.restorePlacement.componentId,
            ownedRootId,
            checkoutLocator: meta.witness,
          })
          .pipe(Effect.mapError((error) => toRepairExecutorError("invalid-plan", error)));
      }

      const persistedPlan: CopyRepairRestoreSavedPersistedPlan = {
        repairVersion: 1,
        mode: "repair-restore-saved",
        originalOpId: meta.originalOpId,
        originalTargetIdentity: meta.originalTargetIdentity,
        archiveOwnerOpId: meta.archiveOwnerOpId,
        archiveStepOrdinal: meta.archiveStepOrdinal,
        archiveSha256: meta.archiveSha256,
        archiveByteLength: meta.archiveByteLength,
        expectedDescriptorDigest: meta.expectedDescriptorDigest,
        witness: meta.witness,
        leaf: meta.leaf,
        placementEffect: meta.placementEffect,
        beforePlacement: meta.beforePlacement,
        restorePlacement: meta.restorePlacement,
        beforeTree: meta.beforeTree,
        preservesPartialQuarantineSlot: meta.preservesPartialQuarantineSlot,
        git: meta.git,
        steps: meta.steps,
      };
      const stepImages = copyRepairStepImages(persistedPlan);
      let publishedSummary: SkillTreeSummary | null = null;
      const steps: Array<Executor.SkillOperationStep> = [];

      for (let index = 0; index < meta.steps.length; index += 1) {
        const stepKind = meta.steps[index]!;
        const image = stepImages[index]!;
        if (stepKind === "ensure-git-exclude") {
          if (meta.git.kind !== "owned") {
            return yield* toRepairExecutorError("invalid-plan");
          }
          steps.push(
            makeEnsureGitExcludeStep(deps, {
              environmentId: input.environmentId,
              witness: meta.witness,
              targetIdentity: meta.originalTargetIdentity,
              leaf: meta.leaf,
              ownedGit: meta.git,
              expectedLeaf: { kind: "absent" },
              slotKinds: ["stage"],
              verifyPathsForOp: (opId) => [copySlotPathForOp("stage", opId)],
              forRepair: true,
              image,
            }),
          );
          continue;
        }

        steps.push({
          preimage: image.preimage,
          postimage: image.postimage,
          undo: null,
          run: Effect.fn("skillOperationRepair.publishSavedArchive")(function* (opId) {
            const locatedResult = yield* Effect.result(
              deps.journal.locateUndo(meta.archiveOwnerOpId, "filesystem", "repair", {
                forRepairOfOpId: opId,
              }),
            );
            if (Result.isFailure(locatedResult)) {
              return {
                kind: "conflict" as const,
                reason:
                  isSqlError(locatedResult.failure) ||
                  locatedResult.failure.reason === "storage-error"
                    ? "storage-error"
                    : "undo-unavailable",
              };
            }
            const locator = locatedResult.success.locators[meta.archiveStepOrdinal] ?? null;
            if (
              locator === null ||
              locator.sha256 !== meta.archiveSha256 ||
              locator.byteLength !== meta.archiveByteLength
            ) {
              return { kind: "conflict" as const, reason: "undo-unavailable" };
            }

            const freshProofResult = yield* Effect.result(
              deps.targets.proveDestinationRecoveryOrGone(
                meta.witness,
                meta.originalTargetIdentity,
                meta.leaf,
              ),
            );
            if (Result.isFailure(freshProofResult)) {
              return { kind: "conflict" as const, reason: freshProofResult.failure.reason };
            }
            if (freshProofResult.success.kind !== "present") {
              return {
                kind: "conflict" as const,
                reason:
                  freshProofResult.success.kind === "verified-gone"
                    ? "checkout-gone"
                    : "checkout-unregistered",
              };
            }
            const freshProof = freshProofResult.success.target;
            if (
              !hasExactNeutralParentPath(freshProof.boundary.path, freshProof.parent.path) ||
              freshProof.entry.kind !== "absent"
            ) {
              return { kind: "conflict" as const, reason: "target-occupied" };
            }

            // R-86: fresh owned-Git exclude gate as the parent's very last act before worker dispatch.
            const excludeFailure = yield* verifyOwnedGitExcludeSlot(deps, {
              environmentId: input.environmentId,
              git: meta.git,
              freshProof,
              slotKind: "stage",
              opId,
            });
            if (excludeFailure !== null) {
              return excludeFailure;
            }

            const published = yield* deps.worker.publishArchive(
              freshProof,
              { kind: "absent" },
              opId,
              locator,
            );
            if (published.descriptorDigest !== meta.expectedDescriptorDigest) {
              return { kind: "repair-required" as const, reason: "archive-descriptor-mismatch" };
            }
            publishedSummary = published;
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
        });
      }

      const claims = buildSkillRootClaims({
        scope: meta.witness.scope,
        projectId: meta.witness.projectId,
        checkoutKey: meta.witness.checkoutKey,
        boundaryIdentity: parseSkillIdentity(meta.witness.boundaryIdentity),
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
        kind: inspected.originalOp.kind,
        targetIdentity: expectedTargetIdentity,
        preconditionDigest: meta.preconditionDigest,
        operationClasses: ["filesystem"],
        projectId: meta.witness.projectId,
        claims,
        related: {
          opId: meta.originalOpId,
          purpose: "repair",
          mode: "filesystem",
        },
        repairFinishDisposition: "restored",
        plan: persistedPlan,
        steps,
        ...(checkLive === undefined ? {} : { checkLive }),
        observer: makeCopyRepairOperationObserver(deps),
        commitApplied: (opId) => {
          if (publishedSummary === null) {
            return Effect.fail(new SkillOperationSettlementError({ reason: "invalid-settlement" }));
          }
          const summary = publishedSummary;
          if (meta.placementEffect === "reconcile-before-placement") {
            if (validatedUpdateDraft === null || meta.beforePlacement === null) {
              return Effect.fail(
                new SkillOperationSettlementError({ reason: "invalid-settlement" }),
              );
            }
            return deps.placementStore
              .updateCopyPlacementCas(validatedUpdateDraft, {
                installedFingerprint: meta.beforePlacement.installedFingerprint,
                treeFingerprint: summary.digest,
                entryIdentity: summary.identity,
                lastOperationId: opId,
              })
              .pipe(
                Effect.asVoid,
                Effect.catchTags({
                  SkillPlacementStoreError: (error) =>
                    Effect.fail(mapPlacementSettlementFailure(error)),
                }),
              );
          }
          if (validatedInsertDraft === null || meta.restorePlacement === null) {
            return Effect.fail(new SkillOperationSettlementError({ reason: "invalid-settlement" }));
          }
          return deps.placementStore
            .insertCopyPlacement(validatedInsertDraft, {
              installedFingerprint: meta.restorePlacement.installedFingerprint,
              treeFingerprint: summary.digest,
              entryIdentity: summary.identity,
              lastOperationId: opId,
            })
            .pipe(
              Effect.asVoid,
              Effect.catchTags({
                SkillPlacementStoreError: (error) =>
                  Effect.fail(mapPlacementSettlementFailure(error)),
              }),
            );
        },
      } satisfies Executor.SkillOperationSealedPlan;
    }),
  });
  return yield* executed.pipe(
    Effect.mapError((error) =>
      unregisteredRegistrationReturned && error.reason === "stale-grant"
        ? toRepairExecutorError("changed", error.cause, COPY_REPAIR_REFUSAL_GUIDANCE.changed)
        : error,
    ),
  );
});
