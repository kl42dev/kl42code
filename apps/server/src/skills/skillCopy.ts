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
import type * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import type { PackageLibrary } from "../library/PackageLibrary.ts";
import type { LibraryMaterializeRef } from "../library/librarySkillMaterializationPlan.ts";
import type * as Excludes from "./GitSkillExcludes.ts";
import {
  requireSkillMutationAuthority,
  type SkillMutationDestination,
  type SkillMutationSession,
  type SkillMutationTarget,
  type SkillMutationTargetError,
} from "./SkillMutationTarget.ts";
import type * as Worker from "./SkillMutationWorker.ts";
import type * as Executor from "./SkillOperationExecutor.ts";
import {
  SkillOperationExecutorError,
  SkillOperationSettlementError,
} from "./SkillOperationObservation.ts";
import type * as Reviews from "./SkillOperationReviews.ts";
import type { SkillPlacementStore, SkillPlacementStoreError } from "./SkillPlacementStore.ts";
import {
  SkillCheckoutWitnessSchema,
  sameSkillCheckoutWitness,
  type SkillCheckoutWitness,
} from "./skillCheckoutWitness.ts";
import {
  buildCopyPacket,
  prepareCopyPacketForReview,
  type CopyPacketFailureReason,
  type PreparedCopyPacket,
} from "./skillCopyPacket.ts";
import type { CopyProvenanceKind } from "./skillCopyProvenance.ts";
import {
  COPY_STRICT_SCHEMA,
  CopyInstallGitPlanSchema,
  CopyInstallStepKindSchema,
  copyInstallStepImages,
  copySha256Hex,
  hasExactNeutralParentPath,
  isReservedSkillLeafName,
  makeCopyInstallObserver,
  type CopyInstallGitPlan,
  type CopyInstallPersistedPlan,
  type CopyInstallStepKind,
} from "./skillCopyRecovery.ts";
import { buildCopyInstallSteps } from "./skillCopySteps.ts";
import { planSkillExcludeEdit } from "./skillGitPaths.ts";
import { isSupportedWorkerHost } from "./skillMutationWorkerMain.ts";
import {
  buildSkillRootClaims,
  composeProjectLiveCheck,
  skillLeafKey,
  skillPhysicalRootKey,
} from "./skillOperationClaims.ts";
import { WORKTREE_PARENT_MISSING_GUIDANCE } from "./skillSetupForward.ts";
import type { SkillTreeImage } from "./skillTreeObservation.ts";

const PREVIEW_SAMPLE_STAGE_SLOT = `.t3-skill-stage-${"0".repeat(32)}`;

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

const decodeReviewMetadataUnknown = Schema.decodeUnknownOption(CopyInstallReviewMetadataSchema);

function decodeCopyInstallReviewMetadata(value: unknown): Option.Option<CopyInstallReviewMetadata> {
  return decodeReviewMetadataUnknown(value, COPY_STRICT_SCHEMA);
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

export interface CopyInstallDependencies {
  readonly platform: NodeJS.Platform;
  readonly architecture: NodeJS.Architecture;
  readonly sql: SqlClient.SqlClient;
  readonly library: PackageLibrary["Service"];
  readonly targets: SkillMutationTarget["Service"];
  readonly worker: Worker.SkillMutationWorker["Service"];
  readonly excludes: Excludes.GitSkillExcludes["Service"];
  readonly reviews: Reviews.SkillOperationReviews["Service"];
  readonly executor: Executor.SkillOperationExecutor["Service"];
  readonly placementStore: SkillPlacementStore["Service"];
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

function toExecutorError(
  reason: SkillOperationExecutorError["reason"],
  cause?: unknown,
): SkillOperationExecutorError {
  return new SkillOperationExecutorError(cause === undefined ? { reason } : { reason, cause });
}

function mapPlacementStoreFailure(error: SkillPlacementStoreError): SkillOperationExecutorError {
  if (error.reason === "target-conflict" || error.reason === "physical-conflict") {
    return toExecutorError("target-conflict", error);
  }
  if (error.reason === "limit" || error.reason === "invalid-input") {
    return toExecutorError("invalid-plan", error);
  }
  return toExecutorError("storage-error", error);
}

function mapPlacementSettlementFailure(
  error: SkillPlacementStoreError,
): SkillOperationSettlementError {
  if (error.reason === "target-conflict" || error.reason === "physical-conflict") {
    return new SkillOperationSettlementError({ reason: "placement-conflict", cause: error });
  }
  return new SkillOperationSettlementError({ reason: "invalid-settlement", cause: error });
}

export const previewCopyInstall = Effect.fn("skillCopy.previewCopyInstall")(function* (
  deps: CopyInstallDependencies,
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
        failure._tag === "SkillPlacementStoreError" && failure.reason !== "corrupt-row"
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

  let gitPlan: CopyInstallGitPlan;
  let needsExcludeWrite = false;
  if (proved.git.kind === "none") {
    gitPlan = { kind: "none", reason: proved.git.reason };
  } else {
    const inspectedResult = yield* Effect.result(
      deps.excludes.inspect({
        target: proved,
        environmentId: input.environmentId,
        verifyPaths: [PREVIEW_SAMPLE_STAGE_SLOT],
      }),
    );
    if (Result.isFailure(inspectedResult) || inspectedResult.success.status !== "ok") {
      return { status: "refused", reason: "git-exclude-unavailable" };
    }
    const inspected = inspectedResult.success;
    const expectedEdit = planSkillExcludeEdit({
      existing: null,
      environmentId: input.environmentId,
      rules: { managedLinkLeaves: inspected.managedLeaves, slotsInUse: true },
    });
    if (!expectedEdit.ok || expectedEdit.blockDigest === null) {
      return { status: "refused", reason: "git-exclude-unavailable" };
    }
    const expectedBlockDigest = expectedEdit.blockDigest as LibraryContentDigest;
    needsExcludeWrite =
      !inspected.blockPresent ||
      !inspected.hasReservedSlotRules ||
      inspected.blockDigest !== expectedBlockDigest;

    if (inspected.verification?.status === "ineffective") {
      const obstruction = inspected.verification.obstruction;
      if (!needsExcludeWrite || obstruction === "tracked" || obstruction === "negated") {
        return { status: "refused", reason: "git-exclude-ineffective" };
      }
    }
    gitPlan = {
      kind: "owned",
      environmentId: input.environmentId,
      initialBlockPresent: inspected.blockPresent,
      initialBlockDigest: inspected.blockDigest as LibraryContentDigest | null,
      expectedBlockDigest,
      managedLinkLeaves: [...inspected.managedLeaves],
    };
  }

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
  deps: CopyInstallDependencies,
  input: CopyInstallApplyInput,
  claimedReview: Parameters<Executor.SkillOperationExecuteRequest["seal"]>[0],
  packet: PreparedCopyPacket,
  observer: ReturnType<typeof makeCopyInstallObserver>,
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
  if (proved.git.kind !== meta.git.kind) {
    return yield* toExecutorError("changed");
  }
  if (proved.git.kind === "owned" && meta.git.kind === "owned") {
    const inspected = yield* deps.excludes
      .inspect({
        target: proved,
        environmentId: input.environmentId,
      })
      .pipe(Effect.mapError((error) => toExecutorError("changed", error)));
    if (
      inspected.status !== "ok" ||
      inspected.blockPresent !== meta.git.initialBlockPresent ||
      inspected.blockDigest !== meta.git.initialBlockDigest ||
      !sameStringArray(inspected.managedLeaves, meta.git.managedLinkLeaves)
    ) {
      return yield* toExecutorError("changed");
    }
  } else if (
    proved.git.kind === "none" &&
    meta.git.kind === "none" &&
    proved.git.reason !== meta.git.reason
  ) {
    return yield* toExecutorError("changed");
  }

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
  const steps = yield* buildCopyInstallSteps(deps, {
    environmentId: input.environmentId,
    proved,
    witness: meta.witness,
    targetIdentity: proved.targetIdentity,
    leaf: meta.leaf,
    git: meta.git,
    steps: persistedPlan.steps,
    stepImages,
    copyPlan: packet.copyPlan,
    onPublished: (image) => {
      publishedImage = image;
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
  deps: CopyInstallDependencies,
  input: CopyInstallApplyInput,
): Effect.fn.Return<Executor.SkillOperationExecuteResult, SkillOperationExecutorError> {
  let preparedPacket: PreparedCopyPacket | null = null;
  const observer = makeCopyInstallObserver({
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
