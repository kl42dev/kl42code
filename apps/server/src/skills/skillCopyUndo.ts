import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { LibraryContentDigest } from "@t3tools/contracts/library";
import * as SkillOps from "@t3tools/contracts/skillOperations";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as SqlError from "effect/sql/SqlError";

import {
  requireSkillMutationAuthority,
  type SkillMutationSession,
  type SkillMutationTargetError,
} from "./SkillMutationTarget.ts";
import type * as Executor from "./SkillOperationExecutor.ts";
import type * as Journal from "./SkillOperationJournal.ts";
import {
  decodeOperationEnvelope,
  isSqlError,
  SkillOperationExecutorError,
  SkillOperationSettlementError,
  type SkillJournalOperation,
} from "./SkillOperationObservation.ts";
import { SkillPlacementId } from "./SkillPlacementStore.ts";
import {
  SkillCheckoutWitnessSchema,
  parseSkillIdentity,
  sameSkillCheckoutWitness,
  serializeSkillIdentity,
  type SkillCheckoutWitness,
} from "./skillCheckoutWitness.ts";
import {
  PREVIEW_SAMPLE_QUARANTINE_SLOT,
  PREVIEW_SAMPLE_STAGE_SLOT,
  captureOwnedCopyPreimageInSeal,
  mapJournalFailure,
  mapPlacementSettlementFailure,
  mapPlacementStoreFailure,
  planOwnedGitExcludesForPreview,
  proveOwnedCopyForSeal,
  toCopyExecutorError,
  verifyGitStateForSeal,
  type CopyDependencies,
} from "./skillCopy.ts";
import {
  COPY_REFUSAL_GUIDANCE,
  decideCopyUndoPlan,
  isCopySummaryOverArchiveCap,
  type CopyUndoMode,
  type CopyUndoRefusalDetail,
  type CopyUndoSourceStepSnapshot,
} from "./skillCopyDecisions.ts";
import {
  COPY_STRICT_SCHEMA,
  CopyBeforePlacementSchema,
  CopyInstallGitPlanSchema,
  CopyObservedTreeSchema,
  CopyRemoveStepKindSchema,
  CopyUndoRemoveStepKindSchema,
  CopyUndoUpdateStepKindSchema,
  copyPersistedStepImages,
  copySha256Hex,
  decodeCopyPersistedPlan,
  hasExactNeutralParentPath,
  makeCopyOperationObserver,
  type CopyBeforePlacement,
  type CopyObservedTree,
  type CopyPersistedPlan,
  type CopyRemoveStepKind,
  type CopyUndoInstallPersistedPlan,
  type CopyUndoRemovePersistedPlan,
  type CopyUndoRemoveStepKind,
  type CopyUndoUpdatePersistedPlan,
  type CopyUndoUpdateStepKind,
} from "./skillCopyRecovery.ts";
import {
  buildCopyRemoveSteps,
  buildCopyUndoRemoveSteps,
  buildCopyUndoUpdateSteps,
} from "./skillCopySteps.ts";
import { isSupportedWorkerHost } from "./skillMutationWorkerMain.ts";
import {
  buildSkillRootClaims,
  composeProjectLiveCheck,
  skillLeafKey,
  skillPhysicalRootKey,
} from "./skillOperationClaims.ts";
import { WORKTREE_PARENT_MISSING_GUIDANCE } from "./skillSetupForward.ts";
import {
  SKILL_TREE_ARCHIVE_HEADER_BYTES,
  SKILL_TREE_ARCHIVE_MAX_BYTES,
} from "./skillTreeArchive.ts";
import { sameIdentity, type SkillTreeSummary } from "./skillTreeObservation.ts";

const CopyUndoInstallReviewMetadataSchema = Schema.Struct({
  copyReviewVersion: Schema.Literal(1),
  mode: Schema.Literal("undo-install-copy"),
  undoOfOpId: SkillOps.SkillOperationId,
  placementId: SkillPlacementId,
  witness: SkillCheckoutWitnessSchema,
  leaf: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255)),
  beforePlacement: CopyBeforePlacementSchema,
  beforeTree: CopyObservedTreeSchema,
  git: CopyInstallGitPlanSchema,
  steps: Schema.Array(CopyRemoveStepKindSchema).check(Schema.isMinLength(2), Schema.isMaxLength(3)),
  preconditionDigest: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
});

const CopyUndoUpdateReviewMetadataSchema = Schema.Struct({
  copyReviewVersion: Schema.Literal(1),
  mode: Schema.Literal("undo-update-copy"),
  undoOfOpId: SkillOps.SkillOperationId,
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
  beforeTree: CopyObservedTreeSchema,
  git: CopyInstallGitPlanSchema,
  steps: Schema.Array(CopyUndoUpdateStepKindSchema).check(
    Schema.isMinLength(3),
    Schema.isMaxLength(4),
  ),
  preconditionDigest: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
});

const CopyUndoRemoveReviewMetadataSchema = Schema.Struct({
  copyReviewVersion: Schema.Literal(1),
  mode: Schema.Literal("undo-remove-copy"),
  undoOfOpId: SkillOps.SkillOperationId,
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
  preconditionDigest: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
});

const CopyUndoReviewMetadataSchema = Schema.Union([
  CopyUndoInstallReviewMetadataSchema,
  CopyUndoUpdateReviewMetadataSchema,
  CopyUndoRemoveReviewMetadataSchema,
]);
type CopyUndoReviewMetadata = typeof CopyUndoReviewMetadataSchema.Type;

const decodeUndoReviewMetadataUnknown = Schema.decodeUnknownOption(CopyUndoReviewMetadataSchema);

function decodeCopyUndoReviewMetadata(value: unknown): Option.Option<CopyUndoReviewMetadata> {
  return decodeUndoReviewMetadataUnknown(value, COPY_STRICT_SCHEMA);
}

export type CopyUndoRefusalReason =
  | SkillMutationTargetError["reason"]
  | "unsupported-platform"
  | "already-undone"
  | "undo-unavailable"
  | "target-occupied"
  | "target-conflict"
  | "physical-conflict"
  | "placement-unavailable"
  | "git-exclude-unavailable"
  | "git-exclude-ineffective"
  | "limit"
  | "invalid-input"
  | "session-capacity"
  | "total-capacity"
  | "invalid-evidence"
  | "expired"
  | "generation-ended"
  | "storage-error";

export interface CopyUndoPreviewInput {
  readonly session: SkillMutationSession;
  readonly environmentId: EnvironmentId;
  readonly opId: SkillOps.SkillOperationId;
}

export type CopyUndoPreviewResult =
  | {
      readonly status: "ready";
      readonly reviewId: SkillOps.SkillOperationReviewId;
      readonly expiresAt: number;
      readonly undoOfOpId: SkillOps.SkillOperationId;
      readonly undoMode: CopyUndoMode;
      readonly targetIdentity: SkillOps.SkillOperationTargetIdentity;
      readonly projectId: ProjectId | null;
      readonly checkoutKey: string | null;
      readonly leaf: string;
      readonly capturesOwnPreimage: boolean;
      readonly gitEffect:
        | {
            readonly kind: "none";
            readonly reason: "environment" | "no-repository" | "task-folder";
          }
        | {
            readonly kind: "write-exclude-block" | "exclude-block-present";
            readonly expectedBlockDigest: LibraryContentDigest;
          };
      readonly steps:
        | ReadonlyArray<CopyRemoveStepKind>
        | ReadonlyArray<CopyUndoUpdateStepKind>
        | ReadonlyArray<CopyUndoRemoveStepKind>;
      readonly preconditionDigest: string;
    }
  | {
      readonly status: "refused";
      readonly reason: CopyUndoRefusalReason;
      readonly detail?: CopyUndoRefusalDetail;
      readonly guidance?: string;
    };

export interface CopyUndoApplyInput {
  readonly session: SkillMutationSession;
  readonly environmentId: EnvironmentId;
  readonly reviewId: SkillOps.SkillOperationReviewId;
  readonly requestId: SkillOps.SkillOperationRequestId;
  readonly checkLive?: Effect.Effect<boolean, SqlError.SqlError>;
}

function copyUndoPreconditionDigest(payload: unknown): string {
  return copySha256Hex(JSON.stringify(["t3-skill-copy-undo-precondition:v1", payload]));
}

function toReceiptKind(
  receipt: Journal.SkillStepReceipt | null,
): CopyUndoSourceStepSnapshot["receiptKind"] {
  if (receipt === null) {
    return null;
  }
  if (receipt.kind === "git-exclude" || receipt.kind === "tree" || receipt.kind === "absent") {
    return receipt.kind;
  }
  return "other";
}

interface VerifiedCopyUndoSource {
  readonly sourceOp: SkillJournalOperation;
  readonly sourcePlan: CopyPersistedPlan;
  readonly undoMode: CopyUndoMode;
  readonly sourceArchiveStepOrdinal: number | null;
  readonly sourceArchiveLocator: Journal.SkillOperationUndoLocator | null;
  readonly expectedArchiveDescriptorDigest: LibraryContentDigest | null;
}

type LoadUndoSourceOutcome =
  | { readonly ok: true; readonly source: VerifiedCopyUndoSource }
  | {
      readonly ok: false;
      readonly reason: CopyUndoRefusalReason;
      readonly detail?: CopyUndoRefusalDetail;
      readonly guidance?: string;
    };

const loadAndDecideCopyUndoSource = Effect.fn("skillCopyUndo.loadAndDecideCopyUndoSource")(
  function* (
    deps: Pick<CopyDependencies, "journal" | "worker">,
    opId: SkillOps.SkillOperationId,
  ): Effect.fn.Return<LoadUndoSourceOutcome, never> {
    const foundResult = yield* Effect.result(deps.journal.findById(opId, { includePaths: true }));
    if (Result.isFailure(foundResult)) {
      return {
        ok: false,
        reason: isSqlError(foundResult.failure) ? "storage-error" : "undo-unavailable",
        guidance: COPY_REFUSAL_GUIDANCE["undo-unavailable"],
      };
    }
    const found = foundResult.success;
    const details = found?.details ?? null;
    if (found === undefined || details === null) {
      return {
        ok: false,
        reason: "undo-unavailable",
        guidance: COPY_REFUSAL_GUIDANCE["undo-unavailable"],
      };
    }
    if (SkillOps.skillOperationClass(details.kind) !== "filesystem") {
      return {
        ok: false,
        reason: "undo-unavailable",
        guidance: COPY_REFUSAL_GUIDANCE["undo-unavailable"],
      };
    }

    const envelope = decodeOperationEnvelope(details.planJson);
    if (Option.isNone(envelope)) {
      return {
        ok: false,
        reason: "undo-unavailable",
        guidance: COPY_REFUSAL_GUIDANCE["undo-unavailable"],
      };
    }
    const decodedPlan = decodeCopyPersistedPlan(envelope.value.plan);
    if (Option.isNone(decodedPlan)) {
      return {
        ok: false,
        reason: "undo-unavailable",
        guidance: COPY_REFUSAL_GUIDANCE["undo-unavailable"],
      };
    }
    const sourcePlan = decodedPlan.value;
    if (sourcePlan.steps.length !== details.steps.length) {
      return {
        ok: false,
        reason: "undo-unavailable",
        guidance: COPY_REFUSAL_GUIDANCE["undo-unavailable"],
      };
    }

    const historyResult = yield* Effect.result(deps.journal.listHistory({ includePaths: false }));
    if (Result.isFailure(historyResult)) {
      return {
        ok: false,
        reason: isSqlError(historyResult.failure) ? "storage-error" : "undo-unavailable",
        guidance: COPY_REFUSAL_GUIDANCE["undo-unavailable"],
      };
    }
    let activeInverseChildStatus: "none" | "applied" | "pending" | "repair-required" = "none";
    for (const entry of historyResult.success) {
      if (entry.undoOfOpId !== opId) {
        continue;
      }
      if (entry.status === "applied") {
        activeInverseChildStatus = "applied";
        break;
      }
      if (entry.status === "repair-required") {
        activeInverseChildStatus = "repair-required";
      } else if (entry.status === "pending" && activeInverseChildStatus === "none") {
        activeInverseChildStatus = "pending";
      }
    }

    const stepSnapshots: ReadonlyArray<CopyUndoSourceStepSnapshot> = details.steps.map(
      (step, index) => ({
        ordinal: step.ordinal,
        kind: sourcePlan.steps[index]!,
        state: step.state,
        receiptKind: toReceiptKind(step.receipt),
        hasTreeArchiveUndo: step.undo?.format === "tree-archive-v1",
      }),
    );

    const decision = decideCopyUndoPlan({
      sourceMode: sourcePlan.mode,
      status: details.status,
      undoneByOpId: details.undoneByOpId,
      activeInverseChildStatus,
      steps: stepSnapshots,
    });
    if (decision.kind === "refuse") {
      return {
        ok: false,
        reason: decision.reason,
        detail: decision.detail,
        guidance: decision.guidance,
      };
    }

    const locatedResult = yield* Effect.result(deps.journal.locateUndo(opId, "filesystem", "undo"));
    if (Result.isFailure(locatedResult)) {
      return {
        ok: false,
        reason: isSqlError(locatedResult.failure) ? "storage-error" : "undo-unavailable",
        guidance: COPY_REFUSAL_GUIDANCE["undo-unavailable"],
      };
    }
    const located = locatedResult.success;
    if (
      located.operation.opId !== opId ||
      located.operation.status !== details.status ||
      located.operation.undoneByOpId !== null
    ) {
      return {
        ok: false,
        reason: "undo-unavailable",
        guidance: COPY_REFUSAL_GUIDANCE["undo-unavailable"],
      };
    }

    let sourceArchiveLocator: Journal.SkillOperationUndoLocator | null = null;
    let expectedArchiveDescriptorDigest: LibraryContentDigest | null = null;
    if (decision.requiresSourceArchive) {
      const ordinal = decision.sourceArchiveStepOrdinal;
      if (ordinal === null) {
        return {
          ok: false,
          reason: "undo-unavailable",
          guidance: COPY_REFUSAL_GUIDANCE["undo-unavailable"],
        };
      }
      const locator = located.locators[ordinal] ?? null;
      if (locator === null) {
        return {
          ok: false,
          reason: "undo-unavailable",
          guidance: COPY_REFUSAL_GUIDANCE["undo-unavailable"],
        };
      }
      const verifiedResult = yield* Effect.result(deps.worker.verifyArchive(locator));
      if (
        Result.isFailure(verifiedResult) ||
        !verifiedResult.success.ok ||
        verifiedResult.success.sha256 !== locator.sha256 ||
        verifiedResult.success.byteLength !== locator.byteLength
      ) {
        return {
          ok: false,
          reason: "undo-unavailable",
          guidance: COPY_REFUSAL_GUIDANCE["undo-unavailable"],
        };
      }
      if (sourcePlan.mode === "install-copy" || sourcePlan.mode === "undo-remove-copy") {
        return {
          ok: false,
          reason: "undo-unavailable",
          guidance: COPY_REFUSAL_GUIDANCE["undo-unavailable"],
        };
      }
      const quarantineReceipt = details.steps[ordinal]?.receipt ?? null;
      if (
        quarantineReceipt === null ||
        quarantineReceipt.kind !== "tree" ||
        quarantineReceipt.descriptorDigest !== sourcePlan.beforeTree.descriptorDigest
      ) {
        return {
          ok: false,
          reason: "undo-unavailable",
          guidance: COPY_REFUSAL_GUIDANCE["undo-unavailable"],
        };
      }
      sourceArchiveLocator = locator;
      expectedArchiveDescriptorDigest = sourcePlan.beforeTree.descriptorDigest;
    }

    return {
      ok: true,
      source: {
        sourceOp: located.operation,
        sourcePlan,
        undoMode: decision.undoMode,
        sourceArchiveStepOrdinal: decision.sourceArchiveStepOrdinal,
        sourceArchiveLocator,
        expectedArchiveDescriptorDigest,
      },
    };
  },
);

function findPublishedTreeReceipt(
  sourceOp: SkillJournalOperation,
  sourcePlan: CopyPersistedPlan,
): Extract<Journal.SkillStepReceipt, { readonly kind: "tree" }> | null {
  const publishIndex = sourcePlan.steps.findIndex(
    (step) => step === "publish-copy" || step === "publish-archive",
  );
  if (publishIndex === -1) {
    return null;
  }
  const receipt = sourceOp.steps[publishIndex]?.receipt ?? null;
  return receipt !== null && receipt.kind === "tree" ? receipt : null;
}

const proveAppliedAfterImageForPresentUndo = Effect.fn(
  "skillCopyUndo.proveAppliedAfterImageForPresentUndo",
)(function* (
  deps: Pick<CopyDependencies, "placementStore" | "targets" | "worker">,
  input: {
    readonly session: SkillMutationSession;
    readonly sourceOp: SkillJournalOperation;
    readonly sourcePlan:
      | Extract<CopyPersistedPlan, { readonly mode: "install-copy" }>
      | Extract<CopyPersistedPlan, { readonly mode: "update-copy" }>
      | Extract<CopyPersistedPlan, { readonly mode: "undo-update-copy" }>
      | Extract<CopyPersistedPlan, { readonly mode: "undo-remove-copy" }>;
  },
): Effect.fn.Return<
  | {
      readonly ok: true;
      readonly placementId: SkillPlacementId;
      readonly witness: SkillCheckoutWitness;
      readonly proved: Effect.Success<
        ReturnType<CopyDependencies["targets"]["proveOwnedDestination"]>
      >;
      readonly beforePlacement: CopyBeforePlacement;
      readonly beforeTree: CopyObservedTree;
      readonly summary: SkillTreeSummary;
    }
  | {
      readonly ok: false;
      readonly reason: CopyUndoRefusalReason;
      readonly guidance?: string;
    },
  never
> {
  const publishReceipt = findPublishedTreeReceipt(input.sourceOp, input.sourcePlan);
  if (publishReceipt === null || publishReceipt.descriptorDigest === undefined) {
    return {
      ok: false,
      reason: "undo-unavailable",
      guidance: COPY_REFUSAL_GUIDANCE["invalid-receipts"],
    };
  }
  const expectedIdentity = parseSkillIdentity(publishReceipt.identity);

  const placementLookup =
    input.sourcePlan.mode === "update-copy" || input.sourcePlan.mode === "undo-update-copy"
      ? yield* Effect.result(deps.placementStore.findPlacementById(input.sourcePlan.placementId))
      : yield* Effect.result(
          deps.placementStore.findPlacementByLastOperationId(input.sourceOp.opId),
        );
  if (Result.isFailure(placementLookup)) {
    return { ok: false, reason: "storage-error" };
  }
  if (Option.isNone(placementLookup.success)) {
    return { ok: false, reason: "changed", guidance: COPY_REFUSAL_GUIDANCE.changed };
  }
  const { placement, realizations } = placementLookup.success.value;
  const realization = realizations.length === 1 ? realizations[0] : undefined;

  const expectedRowVersion =
    input.sourcePlan.mode === "install-copy"
      ? 1
      : input.sourcePlan.mode === "undo-remove-copy"
        ? input.sourcePlan.restorePlacement.rowVersion + 1
        : input.sourcePlan.afterRowVersion;

  if (
    placement.mode !== "copy" ||
    placement.intent !== "active" ||
    placement.lastOperationId !== input.sourceOp.opId ||
    placement.rowVersion !== expectedRowVersion ||
    placement.installedFingerprint === null ||
    placement.leaf !== input.sourcePlan.leaf ||
    realization === undefined ||
    realization.aliasKind !== "neutral" ||
    realization.entryIdentity === null ||
    realization.treeFingerprint === null ||
    !sameIdentity(realization.entryIdentity, expectedIdentity) ||
    !sameSkillCheckoutWitness(realization.checkoutLocator, input.sourcePlan.witness)
  ) {
    return { ok: false, reason: "changed", guidance: COPY_REFUSAL_GUIDANCE.changed };
  }

  const witness = input.sourcePlan.witness;
  const provedResult = yield* Effect.result(
    deps.targets.proveOwnedDestination(
      input.session,
      witness,
      input.sourcePlan.leaf,
      expectedIdentity,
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
    proved.targetIdentity !== input.sourceOp.targetIdentity ||
    proved.checkoutWitness === undefined ||
    !sameSkillCheckoutWitness(proved.checkoutWitness, witness) ||
    !hasExactNeutralParentPath(proved.boundary.path, proved.parent.path) ||
    proved.leaf !== input.sourcePlan.leaf ||
    proved.entry.kind !== "present" ||
    proved.entry.type !== "Directory" ||
    !sameIdentity(proved.entry.identity, expectedIdentity) ||
    !proved.operationClasses.includes("filesystem")
  ) {
    return { ok: false, reason: "changed", guidance: COPY_REFUSAL_GUIDANCE.changed };
  }

  const observedResult = yield* Effect.result(deps.worker.observe(proved));
  if (Result.isFailure(observedResult)) {
    return {
      ok: false,
      reason:
        observedResult.failure.reason === "unsupported"
          ? "unsupported-platform"
          : "placement-unavailable",
    };
  }
  const observed = observedResult.success;
  const requireRawMatchesInstalled =
    input.sourcePlan.mode === "install-copy" || input.sourcePlan.mode === "update-copy";
  if (
    observed.kind !== "tree-summary" ||
    !sameIdentity(observed.identity, expectedIdentity) ||
    observed.digest !== publishReceipt.contentModeDigest ||
    observed.descriptorDigest !== publishReceipt.descriptorDigest ||
    (requireRawMatchesInstalled && observed.rawFingerprint !== placement.installedFingerprint)
  ) {
    return { ok: false, reason: "changed", guidance: COPY_REFUSAL_GUIDANCE.changed };
  }

  if (isCopySummaryOverArchiveCap(observed)) {
    return {
      ok: false,
      reason: "undo-unavailable",
      guidance: COPY_REFUSAL_GUIDANCE["undo-unavailable"],
    };
  }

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
    classification:
      observed.rawFingerprint === placement.installedFingerprint ? "unchanged" : "edited",
  };

  return {
    ok: true,
    placementId: placement.placementId,
    witness,
    proved,
    beforePlacement,
    beforeTree,
    summary: observed,
  };
});

export const previewCopyUndo = Effect.fn("skillCopyUndo.previewCopyUndo")(function* (
  deps: CopyDependencies,
  input: CopyUndoPreviewInput,
): Effect.fn.Return<CopyUndoPreviewResult, never> {
  const authResult = yield* Effect.result(requireSkillMutationAuthority(input.session));
  if (Result.isFailure(authResult)) {
    return { status: "refused", reason: authResult.failure.reason };
  }
  if (!isSupportedWorkerHost(deps.platform, deps.architecture)) {
    return { status: "refused", reason: "unsupported-platform" };
  }

  const loaded = yield* loadAndDecideCopyUndoSource(deps, input.opId);
  if (!loaded.ok) {
    return {
      status: "refused",
      reason: loaded.reason,
      ...(loaded.detail === undefined ? {} : { detail: loaded.detail }),
      ...(loaded.guidance === undefined ? {} : { guidance: loaded.guidance }),
    };
  }
  const {
    sourceOp,
    sourcePlan,
    undoMode,
    sourceArchiveStepOrdinal,
    sourceArchiveLocator,
    expectedArchiveDescriptorDigest,
  } = loaded.source;

  if (undoMode === "undo-install-copy") {
    if (sourcePlan.mode !== "install-copy" && sourcePlan.mode !== "undo-remove-copy") {
      return {
        status: "refused",
        reason: "undo-unavailable",
        guidance: COPY_REFUSAL_GUIDANCE["undo-unavailable"],
      };
    }
    const afterImage = yield* proveAppliedAfterImageForPresentUndo(deps, {
      session: input.session,
      sourceOp,
      sourcePlan,
    });
    if (!afterImage.ok) {
      return {
        status: "refused",
        reason: afterImage.reason,
        ...(afterImage.guidance === undefined ? {} : { guidance: afterImage.guidance }),
      };
    }

    const deleteDraftCheck = yield* Effect.result(
      deps.placementStore.validateCopyPlacementDeleteDraft({
        placementId: afterImage.placementId,
        expectedRowVersion: afterImage.beforePlacement.rowVersion,
        realizationCheckoutKey: afterImage.beforePlacement.realizationCheckoutKey,
        expectedOwnedRootId: afterImage.beforePlacement.ownedRootId,
        expectedEntryIdentity: parseSkillIdentity(afterImage.beforeTree.identity),
      }),
    );
    if (Result.isFailure(deleteDraftCheck)) {
      return {
        status: "refused",
        reason: deleteDraftCheck.failure.reason === "limit" ? "limit" : "invalid-input",
      };
    }

    const gitPreflight = yield* planOwnedGitExcludesForPreview(deps, {
      proved: afterImage.proved,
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

    const preconditionDigest = copyUndoPreconditionDigest({
      mode: "undo-install-copy",
      undoOfOpId: sourceOp.opId,
      placementId: afterImage.placementId,
      witness: afterImage.witness,
      targetIdentity: afterImage.proved.targetIdentity,
      leaf: sourcePlan.leaf,
      beforePlacement: afterImage.beforePlacement,
      beforeTree: afterImage.beforeTree,
      git: gitPlan,
      steps,
    });

    const metadata: CopyUndoReviewMetadata = {
      copyReviewVersion: 1,
      mode: "undo-install-copy",
      undoOfOpId: sourceOp.opId,
      placementId: afterImage.placementId,
      witness: afterImage.witness,
      leaf: sourcePlan.leaf,
      beforePlacement: afterImage.beforePlacement,
      beforeTree: afterImage.beforeTree,
      git: gitPlan,
      steps,
      preconditionDigest,
    };

    const issued = yield* Effect.result(
      deps.reviews.issue({
        environmentId: input.environmentId,
        sessionId: input.session.sessionId,
        authority: input.session.authority,
        scopes: input.session.scopes,
        operationClass: "filesystem",
        action: "undo-install-copy",
        evidence: {
          targetIdentity: afterImage.proved.targetIdentity,
          version: preconditionDigest,
          metadata,
        },
      }),
    );
    if (Result.isFailure(issued)) {
      return { status: "refused", reason: issued.failure.reason };
    }

    return {
      status: "ready",
      reviewId: issued.success.reviewId,
      expiresAt: issued.success.expiresAt,
      undoOfOpId: sourceOp.opId,
      undoMode: "undo-install-copy",
      targetIdentity: afterImage.proved.targetIdentity,
      projectId: afterImage.proved.projectId,
      checkoutKey: afterImage.proved.checkoutKey,
      leaf: sourcePlan.leaf,
      capturesOwnPreimage: true,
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
  }

  if (undoMode === "undo-update-copy") {
    if (
      (sourcePlan.mode !== "update-copy" && sourcePlan.mode !== "undo-update-copy") ||
      sourceArchiveStepOrdinal === null ||
      sourceArchiveLocator === null ||
      expectedArchiveDescriptorDigest === null
    ) {
      return {
        status: "refused",
        reason: "undo-unavailable",
        guidance: COPY_REFUSAL_GUIDANCE["undo-unavailable"],
      };
    }

    const afterImage = yield* proveAppliedAfterImageForPresentUndo(deps, {
      session: input.session,
      sourceOp,
      sourcePlan,
    });
    if (!afterImage.ok) {
      return {
        status: "refused",
        reason: afterImage.reason,
        ...(afterImage.guidance === undefined ? {} : { guidance: afterImage.guidance }),
      };
    }

    const restorePlacement = sourcePlan.beforePlacement;
    const updateDraftCheck = yield* Effect.result(
      deps.placementStore.validateCopyPlacementUpdateDraft({
        placementId: afterImage.placementId,
        expectedRowVersion: afterImage.beforePlacement.rowVersion,
        realizationCheckoutKey: afterImage.beforePlacement.realizationCheckoutKey,
        expectedOwnedRootId: afterImage.beforePlacement.ownedRootId,
        expectedEntryIdentity: parseSkillIdentity(afterImage.beforeTree.identity),
        packageId: restorePlacement.packageId,
        revisionId: restorePlacement.revisionId,
        componentId: restorePlacement.componentId,
      }),
    );
    if (Result.isFailure(updateDraftCheck)) {
      return {
        status: "refused",
        reason: updateDraftCheck.failure.reason === "limit" ? "limit" : "invalid-input",
      };
    }

    const gitPreflight = yield* planOwnedGitExcludesForPreview(deps, {
      proved: afterImage.proved,
      environmentId: input.environmentId,
      verifyPaths: [PREVIEW_SAMPLE_QUARANTINE_SLOT, PREVIEW_SAMPLE_STAGE_SLOT],
    });
    if (!gitPreflight.ok) {
      return { status: "refused", reason: gitPreflight.reason };
    }
    const { gitPlan, needsExcludeWrite } = gitPreflight;
    const steps: ReadonlyArray<CopyUndoUpdateStepKind> = needsExcludeWrite
      ? ["ensure-git-exclude", "quarantine-copy", "publish-archive", "discard-quarantine"]
      : ["quarantine-copy", "publish-archive", "discard-quarantine"];

    const preconditionDigest = copyUndoPreconditionDigest({
      mode: "undo-update-copy",
      undoOfOpId: sourceOp.opId,
      sourceArchiveStepOrdinal,
      sourceArchiveSha256: sourceArchiveLocator.sha256,
      sourceArchiveByteLength: sourceArchiveLocator.byteLength,
      expectedArchiveDescriptorDigest,
      placementId: afterImage.placementId,
      witness: afterImage.witness,
      targetIdentity: afterImage.proved.targetIdentity,
      leaf: sourcePlan.leaf,
      beforePlacement: afterImage.beforePlacement,
      restorePlacement,
      beforeTree: afterImage.beforeTree,
      git: gitPlan,
      steps,
    });

    const metadata: CopyUndoReviewMetadata = {
      copyReviewVersion: 1,
      mode: "undo-update-copy",
      undoOfOpId: sourceOp.opId,
      sourceArchiveStepOrdinal,
      sourceArchiveSha256: sourceArchiveLocator.sha256,
      sourceArchiveByteLength: sourceArchiveLocator.byteLength,
      expectedArchiveDescriptorDigest,
      placementId: afterImage.placementId,
      witness: afterImage.witness,
      leaf: sourcePlan.leaf,
      beforePlacement: afterImage.beforePlacement,
      restorePlacement,
      beforeTree: afterImage.beforeTree,
      git: gitPlan,
      steps,
      preconditionDigest,
    };

    const issued = yield* Effect.result(
      deps.reviews.issue({
        environmentId: input.environmentId,
        sessionId: input.session.sessionId,
        authority: input.session.authority,
        scopes: input.session.scopes,
        operationClass: "filesystem",
        action: "undo-update-copy",
        evidence: {
          targetIdentity: afterImage.proved.targetIdentity,
          version: preconditionDigest,
          metadata,
        },
      }),
    );
    if (Result.isFailure(issued)) {
      return { status: "refused", reason: issued.failure.reason };
    }

    return {
      status: "ready",
      reviewId: issued.success.reviewId,
      expiresAt: issued.success.expiresAt,
      undoOfOpId: sourceOp.opId,
      undoMode: "undo-update-copy",
      targetIdentity: afterImage.proved.targetIdentity,
      projectId: afterImage.proved.projectId,
      checkoutKey: afterImage.proved.checkoutKey,
      leaf: sourcePlan.leaf,
      capturesOwnPreimage: true,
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
  }

  // undoMode === "undo-remove-copy" (reverses remove-copy or undo-install-copy)
  if (
    (sourcePlan.mode !== "remove-copy" && sourcePlan.mode !== "undo-install-copy") ||
    sourceArchiveStepOrdinal === null ||
    sourceArchiveLocator === null ||
    expectedArchiveDescriptorDigest === null
  ) {
    return {
      status: "refused",
      reason: "undo-unavailable",
      guidance: COPY_REFUSAL_GUIDANCE["undo-unavailable"],
    };
  }

  const witness = sourcePlan.witness;
  const restorePlacement = sourcePlan.beforePlacement;
  const provedResult = yield* Effect.result(
    deps.targets.proveDestination(input.session, witness.requested, sourcePlan.leaf, {
      observeLink: true,
    }),
  );
  if (Result.isFailure(provedResult)) {
    const reason = provedResult.failure.reason;
    if (reason === "protected") {
      return { status: "refused", reason, guidance: COPY_REFUSAL_GUIDANCE.protected };
    }
    if (reason === "parent-missing" && witness.requested.kind === "checkout") {
      return { status: "refused", reason, guidance: WORKTREE_PARENT_MISSING_GUIDANCE };
    }
    return { status: "refused", reason };
  }
  const proved = provedResult.success;
  if (
    proved.checkoutWitness === undefined ||
    !hasExactNeutralParentPath(proved.boundary.path, proved.parent.path)
  ) {
    return { status: "refused", reason: "alternate-parent" };
  }
  if (
    proved.targetIdentity !== sourceOp.targetIdentity ||
    !sameSkillCheckoutWitness(proved.checkoutWitness, witness)
  ) {
    return { status: "refused", reason: "wrong-checkout" };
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
  if (ownedRootId !== restorePlacement.ownedRootId) {
    return { status: "refused", reason: "wrong-checkout" };
  }

  const vacancyResult = yield* Effect.result(
    deps.placementStore.checkFreshCopySlotVacant({
      scopeKind,
      projectId: witness.projectId,
      checkoutKey: witness.checkoutKey,
      rootKind: ".agents/skills",
      ownedRootId,
      leafKey: skillLeafKey(sourcePlan.leaf),
      placementId: restorePlacement.placementId,
    }),
  );
  if (Result.isFailure(vacancyResult)) {
    return { status: "refused", reason: "storage-error" };
  }
  if (vacancyResult.success.kind !== "vacant") {
    return { status: "refused", reason: vacancyResult.success.kind };
  }

  const draftCheck = yield* Effect.result(
    deps.placementStore.validateCopyPlacementDraft({
      placementId: restorePlacement.placementId,
      initialRowVersion: restorePlacement.rowVersion + 1,
      scopeKind,
      projectId: witness.projectId,
      placementCheckoutKey: witness.scope === "environment" ? null : witness.checkoutKey,
      realizationCheckoutKey: restorePlacement.realizationCheckoutKey,
      rootKind: ".agents/skills",
      leaf: sourcePlan.leaf,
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
      reason: draftCheck.failure.reason === "limit" ? "limit" : "invalid-input",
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
  const steps: ReadonlyArray<CopyUndoRemoveStepKind> = needsExcludeWrite
    ? ["ensure-git-exclude", "publish-archive"]
    : ["publish-archive"];

  const preconditionDigest = copyUndoPreconditionDigest({
    mode: "undo-remove-copy",
    undoOfOpId: sourceOp.opId,
    sourceArchiveStepOrdinal,
    sourceArchiveSha256: sourceArchiveLocator.sha256,
    sourceArchiveByteLength: sourceArchiveLocator.byteLength,
    expectedArchiveDescriptorDigest,
    witness,
    targetIdentity: proved.targetIdentity,
    leaf: sourcePlan.leaf,
    restorePlacement,
    git: gitPlan,
    steps,
  });

  const metadata: CopyUndoReviewMetadata = {
    copyReviewVersion: 1,
    mode: "undo-remove-copy",
    undoOfOpId: sourceOp.opId,
    sourceArchiveStepOrdinal,
    sourceArchiveSha256: sourceArchiveLocator.sha256,
    sourceArchiveByteLength: sourceArchiveLocator.byteLength,
    expectedArchiveDescriptorDigest,
    witness,
    leaf: sourcePlan.leaf,
    restorePlacement,
    git: gitPlan,
    steps,
    preconditionDigest,
  };

  const issued = yield* Effect.result(
    deps.reviews.issue({
      environmentId: input.environmentId,
      sessionId: input.session.sessionId,
      authority: input.session.authority,
      scopes: input.session.scopes,
      operationClass: "filesystem",
      action: "undo-remove-copy",
      evidence: {
        targetIdentity: proved.targetIdentity,
        version: preconditionDigest,
        metadata,
      },
    }),
  );
  if (Result.isFailure(issued)) {
    return { status: "refused", reason: issued.failure.reason };
  }

  return {
    status: "ready",
    reviewId: issued.success.reviewId,
    expiresAt: issued.success.expiresAt,
    undoOfOpId: sourceOp.opId,
    undoMode: "undo-remove-copy",
    targetIdentity: proved.targetIdentity,
    projectId: proved.projectId,
    checkoutKey: proved.checkoutKey,
    leaf: sourcePlan.leaf,
    capturesOwnPreimage: false,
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

function mapUndoSourceFailureToExecutorError(
  outcome: Extract<LoadUndoSourceOutcome, { readonly ok: false }>,
): SkillOperationExecutorError {
  if (outcome.reason === "storage-error") {
    return toCopyExecutorError("storage-error", undefined, outcome.guidance);
  }
  if (outcome.reason === "target-conflict") {
    return toCopyExecutorError("target-conflict", undefined, outcome.guidance);
  }
  if (outcome.reason === "already-undone") {
    return toCopyExecutorError("invalid-transition", undefined, outcome.guidance);
  }
  return toCopyExecutorError("undo-unavailable", undefined, outcome.guidance);
}

const sealCopyUndo = Effect.fn("skillCopyUndo.sealCopyUndo")(function* (
  deps: CopyDependencies,
  input: CopyUndoApplyInput,
  claimedReview: Parameters<Executor.SkillOperationExecuteRequest["seal"]>[0],
  observer: ReturnType<typeof makeCopyOperationObserver>,
): Effect.fn.Return<Executor.SkillOperationSealedPlan, SkillOperationExecutorError, Scope.Scope> {
  const decoded = decodeCopyUndoReviewMetadata(claimedReview.evidence.metadata);
  if (Option.isNone(decoded)) {
    return yield* toCopyExecutorError("review-invalid");
  }
  const meta = decoded.value;
  if (claimedReview.action !== meta.mode) {
    return yield* toCopyExecutorError("review-invalid");
  }

  const loaded = yield* loadAndDecideCopyUndoSource(deps, meta.undoOfOpId);
  if (!loaded.ok) {
    return yield* mapUndoSourceFailureToExecutorError(loaded);
  }
  const {
    sourceOp,
    undoMode,
    sourceArchiveStepOrdinal,
    sourceArchiveLocator,
    expectedArchiveDescriptorDigest,
  } = loaded.source;
  if (undoMode !== meta.mode || sourceOp.targetIdentity !== claimedReview.evidence.targetIdentity) {
    return yield* toCopyExecutorError("changed", undefined, COPY_REFUSAL_GUIDANCE.changed);
  }

  if (meta.mode === "undo-install-copy") {
    const proved = yield* proveOwnedCopyForSeal(deps, {
      session: input.session,
      environmentId: input.environmentId,
      targetIdentity: claimedReview.evidence.targetIdentity,
      witness: meta.witness,
      leaf: meta.leaf,
      beforePlacement: meta.beforePlacement,
      beforeTree: meta.beforeTree,
      git: meta.git,
    });
    const currentPlacement = yield* deps.placementStore
      .findPlacementById(meta.placementId)
      .pipe(
        Effect.mapError((error) =>
          error._tag === "SkillPlacementStoreError"
            ? mapPlacementStoreFailure(error)
            : toCopyExecutorError("storage-error", error),
        ),
      );
    if (
      Option.isNone(currentPlacement) ||
      currentPlacement.value.placement.lastOperationId !== meta.undoOfOpId
    ) {
      return yield* toCopyExecutorError("changed", undefined, COPY_REFUSAL_GUIDANCE.changed);
    }

    const validatedDeleteDraft = yield* deps.placementStore
      .validateCopyPlacementDeleteDraft({
        placementId: meta.placementId,
        expectedRowVersion: meta.beforePlacement.rowVersion,
        realizationCheckoutKey: meta.beforePlacement.realizationCheckoutKey,
        expectedOwnedRootId: meta.beforePlacement.ownedRootId,
        expectedEntryIdentity: parseSkillIdentity(meta.beforeTree.identity),
      })
      .pipe(Effect.mapError(mapPlacementStoreFailure));

    const stagedArchive = yield* captureOwnedCopyPreimageInSeal(deps, {
      proved,
      beforeTree: meta.beforeTree,
      overCapReason: "undo-unavailable",
    });

    const persistedPlan: CopyUndoInstallPersistedPlan = {
      copyVersion: 1,
      mode: "undo-install-copy",
      undoOfOpId: meta.undoOfOpId,
      placementId: meta.placementId,
      witness: meta.witness,
      leaf: meta.leaf,
      beforePlacement: meta.beforePlacement,
      beforeTree: meta.beforeTree,
      git: meta.git,
      steps: meta.steps,
    };
    const stepImages = copyPersistedStepImages(persistedPlan);
    const steps = yield* buildCopyRemoveSteps(deps, {
      environmentId: input.environmentId,
      witness: meta.witness,
      targetIdentity: proved.targetIdentity,
      leaf: meta.leaf,
      git: meta.git,
      beforeTree: meta.beforeTree,
      stagedArchive,
      steps: persistedPlan.steps,
      stepImages,
    });

    const claims = buildSkillRootClaims({
      scope: meta.witness.scope,
      projectId: meta.witness.projectId,
      checkoutKey: meta.witness.checkoutKey,
      boundaryIdentity: proved.boundary.identity,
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
      kind: "remove-copy",
      targetIdentity: proved.targetIdentity,
      preconditionDigest: meta.preconditionDigest,
      operationClasses: ["filesystem"],
      projectId: meta.witness.projectId,
      claims,
      related: { opId: meta.undoOfOpId, purpose: "undo" },
      plan: persistedPlan,
      steps,
      ...(checkLive === undefined ? {} : { checkLive }),
      observer,
      commitApplied: Effect.fn("skillCopyUndo.install.commitApplied")(function* () {
        yield* deps.placementStore.deleteCopyPlacementCas(validatedDeleteDraft).pipe(
          Effect.catchTags({
            SkillPlacementStoreError: (error) => Effect.fail(mapPlacementSettlementFailure(error)),
          }),
        );
      }),
    } satisfies Executor.SkillOperationSealedPlan;
  }

  if (meta.mode === "undo-update-copy") {
    if (
      sourceArchiveLocator === null ||
      sourceArchiveStepOrdinal !== meta.sourceArchiveStepOrdinal ||
      sourceArchiveLocator.sha256 !== meta.sourceArchiveSha256 ||
      sourceArchiveLocator.byteLength !== meta.sourceArchiveByteLength ||
      expectedArchiveDescriptorDigest !== meta.expectedArchiveDescriptorDigest
    ) {
      return yield* toCopyExecutorError(
        "undo-unavailable",
        undefined,
        COPY_REFUSAL_GUIDANCE["undo-unavailable"],
      );
    }

    const proved = yield* proveOwnedCopyForSeal(deps, {
      session: input.session,
      environmentId: input.environmentId,
      targetIdentity: claimedReview.evidence.targetIdentity,
      witness: meta.witness,
      leaf: meta.leaf,
      beforePlacement: meta.beforePlacement,
      beforeTree: meta.beforeTree,
      git: meta.git,
    });
    const currentPlacement = yield* deps.placementStore
      .findPlacementById(meta.placementId)
      .pipe(
        Effect.mapError((error) =>
          error._tag === "SkillPlacementStoreError"
            ? mapPlacementStoreFailure(error)
            : toCopyExecutorError("storage-error", error),
        ),
      );
    if (
      Option.isNone(currentPlacement) ||
      currentPlacement.value.placement.lastOperationId !== meta.undoOfOpId
    ) {
      return yield* toCopyExecutorError("changed", undefined, COPY_REFUSAL_GUIDANCE.changed);
    }

    const validatedUpdateDraft = yield* deps.placementStore
      .validateCopyPlacementUpdateDraft({
        placementId: meta.placementId,
        expectedRowVersion: meta.beforePlacement.rowVersion,
        realizationCheckoutKey: meta.beforePlacement.realizationCheckoutKey,
        expectedOwnedRootId: meta.beforePlacement.ownedRootId,
        expectedEntryIdentity: parseSkillIdentity(meta.beforeTree.identity),
        packageId: meta.restorePlacement.packageId,
        revisionId: meta.restorePlacement.revisionId,
        componentId: meta.restorePlacement.componentId,
      })
      .pipe(Effect.mapError(mapPlacementStoreFailure));

    const stagedArchive = yield* captureOwnedCopyPreimageInSeal(deps, {
      proved,
      beforeTree: meta.beforeTree,
      overCapReason: "undo-unavailable",
    });

    const persistedPlan: CopyUndoUpdatePersistedPlan = {
      copyVersion: 1,
      mode: "undo-update-copy",
      undoOfOpId: meta.undoOfOpId,
      sourceArchiveStepOrdinal: meta.sourceArchiveStepOrdinal,
      sourceArchiveSha256: meta.sourceArchiveSha256,
      sourceArchiveByteLength: meta.sourceArchiveByteLength,
      expectedArchiveDescriptorDigest: meta.expectedArchiveDescriptorDigest,
      placementId: meta.placementId,
      witness: meta.witness,
      leaf: meta.leaf,
      beforePlacement: meta.beforePlacement,
      restorePlacement: meta.restorePlacement,
      afterRowVersion: meta.beforePlacement.rowVersion + 1,
      beforeTree: meta.beforeTree,
      git: meta.git,
      steps: meta.steps,
    };
    const stepImages = copyPersistedStepImages(persistedPlan);
    let publishedSummary: SkillTreeSummary | null = null;
    const steps = yield* buildCopyUndoUpdateSteps(deps, {
      environmentId: input.environmentId,
      witness: meta.witness,
      targetIdentity: proved.targetIdentity,
      leaf: meta.leaf,
      git: meta.git,
      beforeTree: meta.beforeTree,
      stagedArchive,
      archiveLocator: sourceArchiveLocator,
      expectedArchiveDescriptorDigest: meta.expectedArchiveDescriptorDigest,
      steps: persistedPlan.steps,
      stepImages,
      onPublished: (summary) => {
        publishedSummary = summary;
      },
    });

    const claims = buildSkillRootClaims({
      scope: meta.witness.scope,
      projectId: meta.witness.projectId,
      checkoutKey: meta.witness.checkoutKey,
      boundaryIdentity: proved.boundary.identity,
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
      kind: "update",
      targetIdentity: proved.targetIdentity,
      preconditionDigest: meta.preconditionDigest,
      operationClasses: ["filesystem"],
      projectId: meta.witness.projectId,
      claims,
      related: { opId: meta.undoOfOpId, purpose: "undo" },
      plan: persistedPlan,
      steps,
      ...(checkLive === undefined ? {} : { checkLive }),
      observer,
      commitApplied: Effect.fn("skillCopyUndo.update.commitApplied")(function* (opId) {
        if (publishedSummary === null) {
          return yield* new SkillOperationSettlementError({ reason: "invalid-settlement" });
        }
        yield* deps.placementStore
          .updateCopyPlacementCas(validatedUpdateDraft, {
            installedFingerprint: meta.restorePlacement.installedFingerprint,
            treeFingerprint: publishedSummary.digest,
            entryIdentity: publishedSummary.identity,
            lastOperationId: opId,
          })
          .pipe(
            Effect.catchTags({
              SkillPlacementStoreError: (error) =>
                Effect.fail(mapPlacementSettlementFailure(error)),
            }),
          );
      }),
    } satisfies Executor.SkillOperationSealedPlan;
  }

  // meta.mode === "undo-remove-copy" (no own preimage capture!)
  if (
    sourceArchiveLocator === null ||
    sourceArchiveStepOrdinal !== meta.sourceArchiveStepOrdinal ||
    sourceArchiveLocator.sha256 !== meta.sourceArchiveSha256 ||
    sourceArchiveLocator.byteLength !== meta.sourceArchiveByteLength ||
    expectedArchiveDescriptorDigest !== meta.expectedArchiveDescriptorDigest
  ) {
    return yield* toCopyExecutorError(
      "undo-unavailable",
      undefined,
      COPY_REFUSAL_GUIDANCE["undo-unavailable"],
    );
  }

  const proved = yield* deps.targets
    .proveDestination(input.session, meta.witness.requested, meta.leaf, { observeLink: true })
    .pipe(
      Effect.mapError((error) =>
        toCopyExecutorError(
          "changed",
          error,
          error.reason === "protected"
            ? COPY_REFUSAL_GUIDANCE.protected
            : COPY_REFUSAL_GUIDANCE.changed,
        ),
      ),
    );
  if (
    proved.targetIdentity !== claimedReview.evidence.targetIdentity ||
    proved.entry.kind !== "absent" ||
    !hasExactNeutralParentPath(proved.boundary.path, proved.parent.path) ||
    proved.checkoutWitness === undefined ||
    !sameSkillCheckoutWitness(proved.checkoutWitness, meta.witness) ||
    !proved.operationClasses.includes("filesystem")
  ) {
    return yield* toCopyExecutorError("changed", undefined, COPY_REFUSAL_GUIDANCE.changed);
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
  if (ownedRootId !== meta.restorePlacement.ownedRootId) {
    return yield* toCopyExecutorError("changed", undefined, COPY_REFUSAL_GUIDANCE.changed);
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
    .pipe(
      Effect.mapError((error) =>
        error._tag === "SkillPlacementStoreError"
          ? mapPlacementStoreFailure(error)
          : mapJournalFailure(error),
      ),
    );
  if (vacancy.kind !== "vacant") {
    return yield* toCopyExecutorError("target-conflict");
  }

  const validatedInsertDraft = yield* deps.placementStore
    .validateCopyPlacementDraft({
      placementId: meta.restorePlacement.placementId,
      initialRowVersion: meta.restorePlacement.rowVersion + 1,
      scopeKind,
      projectId: meta.witness.projectId,
      placementCheckoutKey: meta.witness.scope === "environment" ? null : meta.witness.checkoutKey,
      realizationCheckoutKey: meta.restorePlacement.realizationCheckoutKey,
      rootKind: ".agents/skills",
      leaf: meta.leaf,
      packageId: meta.restorePlacement.packageId,
      revisionId: meta.restorePlacement.revisionId,
      componentId: meta.restorePlacement.componentId,
      ownedRootId,
      checkoutLocator: meta.witness,
    })
    .pipe(Effect.mapError(mapPlacementStoreFailure));

  const persistedPlan: CopyUndoRemovePersistedPlan = {
    copyVersion: 1,
    mode: "undo-remove-copy",
    undoOfOpId: meta.undoOfOpId,
    sourceArchiveStepOrdinal: meta.sourceArchiveStepOrdinal,
    sourceArchiveSha256: meta.sourceArchiveSha256,
    sourceArchiveByteLength: meta.sourceArchiveByteLength,
    expectedArchiveDescriptorDigest: meta.expectedArchiveDescriptorDigest,
    witness: meta.witness,
    leaf: meta.leaf,
    restorePlacement: meta.restorePlacement,
    git: meta.git,
    steps: meta.steps,
  };
  const stepImages = copyPersistedStepImages(persistedPlan);
  let publishedSummary: SkillTreeSummary | null = null;
  const steps = yield* buildCopyUndoRemoveSteps(deps, {
    environmentId: input.environmentId,
    witness: meta.witness,
    targetIdentity: proved.targetIdentity,
    leaf: meta.leaf,
    git: meta.git,
    archiveLocator: sourceArchiveLocator,
    expectedArchiveDescriptorDigest: meta.expectedArchiveDescriptorDigest,
    steps: persistedPlan.steps,
    stepImages,
    onPublished: (summary) => {
      publishedSummary = summary;
    },
  });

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
    related: { opId: meta.undoOfOpId, purpose: "undo" },
    plan: persistedPlan,
    steps,
    ...(checkLive === undefined ? {} : { checkLive }),
    observer,
    commitApplied: Effect.fn("skillCopyUndo.remove.commitApplied")(function* (opId) {
      if (publishedSummary === null) {
        return yield* new SkillOperationSettlementError({ reason: "invalid-settlement" });
      }
      yield* deps.placementStore
        .insertCopyPlacement(validatedInsertDraft, {
          installedFingerprint: meta.restorePlacement.installedFingerprint,
          treeFingerprint: publishedSummary.digest,
          entryIdentity: publishedSummary.identity,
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

export const applyCopyUndo = Effect.fn("skillCopyUndo.applyCopyUndo")(function* (
  deps: CopyDependencies,
  input: CopyUndoApplyInput,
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
    direction: "undo",
    seal: Effect.fn("skillCopyUndo.apply.seal")(function* (claimedReview) {
      return yield* sealCopyUndo(deps, input, claimedReview, observer);
    }),
  });
});
