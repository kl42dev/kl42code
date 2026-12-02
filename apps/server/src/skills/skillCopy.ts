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
import {
  planSkillMaterialization,
  type LibraryMaterializeRef,
} from "../library/librarySkillMaterializationPlan.ts";
import type * as Excludes from "./GitSkillExcludes.ts";
import {
  requireSkillMutationAuthority,
  type SkillMutationDestination,
  type SkillMutationSession,
  type SkillMutationTarget,
  type SkillMutationTargetError,
} from "./SkillMutationTarget.ts";
import type { SkillMutationTree } from "./SkillMutationTree.ts";
import type * as Worker from "./SkillMutationWorker.ts";
import type * as Executor from "./SkillOperationExecutor.ts";
import { SkillOperationExecutorError } from "./SkillOperationObservation.ts";
import type * as Reviews from "./SkillOperationReviews.ts";
import type {
  SkillCheckoutLocator,
  SkillPlacementStore,
  SkillPlacementStoreError,
} from "./SkillPlacementStore.ts";
import {
  computeRawCopyFingerprint,
  estimateCopyUndoArchiveBytes,
  type CopyProvenanceFileInput,
  type CopyProvenanceKind,
} from "./skillCopyProvenance.ts";
import {
  COPY_STRICT_SCHEMA,
  CopyInstallDestinationSchema,
  CopyInstallGitPlanSchema,
  CopyInstallStepKindSchema,
  CopySerializedIdentitySchema,
  buildCopyRecoveryLocator,
  copyInstallStepImages,
  copySha256Hex,
  hasExactNeutralParentPath,
  isReservedSkillLeafName,
  makeCopyInstallObserver,
  matchesCopySerializedIdentity,
  serializeCopyIdentity,
  type CopyInstallGitPlan,
  type CopyInstallPersistedPlan,
  type CopyInstallStepKind,
} from "./skillCopyRecovery.ts";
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
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });
type CopyPlan = Parameters<SkillMutationTree["Service"]["publishCopy"]>[3];

function decodeUtf8Strict(bytes: Uint8Array): string | null {
  try {
    return utf8Decoder.decode(bytes);
  } catch {
    return null;
  }
}

const CopyInstallReviewMetadataSchema = Schema.Struct({
  copyReviewVersion: Schema.Literal(1),
  mode: Schema.Literal("install-copy"),
  destination: CopyInstallDestinationSchema,
  scope: Schema.Literals(["environment", "registered", "worktree"]),
  checkoutKey: Schema.NullOr(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024))),
  workspaceRoot: Schema.NullOr(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
  ),
  rootKind: Schema.Literal(".agents/skills"),
  leaf: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255)),
  boundaryIdentity: CopySerializedIdentitySchema,
  parentIdentities: Schema.Array(CopySerializedIdentitySchema).check(
    Schema.isMinLength(2),
    Schema.isMaxLength(2),
  ),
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
  undoAvailable: Schema.Boolean,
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
  | "unsupported-platform"
  | "target-occupied"
  | "target-conflict"
  | "physical-conflict"
  | "revision-not-found"
  | "revision-corrupt"
  | "library-storage-error"
  | "component-not-found"
  | "not-skill"
  | "unsupported-layout"
  | "unsafe-path"
  | "limit"
  | "invalid-frontmatter"
  | "invalid-input"
  | "worker-unavailable"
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
      readonly undo:
        | {
            readonly available: true;
            readonly estimatedBytes: number;
            readonly limitBytes: number;
          }
        | {
            readonly available: false;
            readonly reason: "undo-unavailable";
            readonly estimatedBytes: number;
            readonly limitBytes: number;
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

interface PreparedCopyPacket {
  readonly copyPlan: CopyPlan;
  readonly provenanceKind: CopyProvenanceKind;
  readonly portableDigest: string | null;
  readonly descriptorDigest: LibraryContentDigest;
  readonly fileCount: number;
  readonly totalBytes: number;
  readonly executableCount: number;
  readonly undoEstimatedBytes: number;
  readonly undoLimitBytes: number;
  readonly undoAvailable: boolean;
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
  readonly destination: SkillMutationDestination;
  readonly targetIdentity: SkillOps.SkillOperationTargetIdentity;
  readonly leaf: string;
  readonly boundaryIdentity: { readonly dev: string; readonly ino: string };
  readonly parentIdentities: ReadonlyArray<{ readonly dev: string; readonly ino: string }>;
  readonly ref: LibraryMaterializeRef;
  readonly provenanceKind: CopyProvenanceKind;
  readonly portableDigest: string | null;
  readonly descriptorDigest: LibraryContentDigest;
  readonly git: CopyInstallGitPlan;
  readonly steps: ReadonlyArray<CopyInstallStepKind>;
}): string {
  return copySha256Hex(JSON.stringify(["t3-skill-copy-install-precondition:v1", input]));
}

function mapLibraryReadError(error: { readonly _tag: string }): CopyInstallRefusalReason {
  switch (error._tag) {
    case "LibraryRevisionNotFoundError":
      return "revision-not-found";
    case "LibraryRevisionCorruptError":
      return "revision-corrupt";
    case "LibraryRevisionFileNotFoundError":
      return "unsupported-layout";
    default:
      return "library-storage-error";
  }
}

const buildCopyPacket = Effect.fn("skillCopy.buildCopyPacket")(function* (
  deps: Pick<CopyInstallDependencies, "library" | "worker">,
  ref: LibraryMaterializeRef,
  spaceHint: string | undefined,
): Effect.fn.Return<PreparedCopyPacket, CopyInstallRefusalReason> {
  const opened = yield* deps.library
    .openRevision({
      packageId: ref.packageId,
      revisionId: ref.revisionId,
    })
    .pipe(Effect.mapError(mapLibraryReadError));

  const component = opened.revision.components.find((entry) => entry.id === ref.componentId);
  if (component === undefined) {
    return yield* Effect.fail("component-not-found" as const);
  }
  if (component.kind !== "skill") {
    return yield* Effect.fail("not-skill" as const);
  }
  const skillMdPackagePath = `${component.path}/SKILL.md`;
  if (!opened.revision.files.some((file) => file.path === skillMdPackagePath)) {
    return yield* Effect.fail("unsupported-layout" as const);
  }

  const rawSkillMdBytes = yield* opened
    .readFile(skillMdPackagePath)
    .pipe(Effect.mapError(mapLibraryReadError));
  const skillMdText = decodeUtf8Strict(rawSkillMdBytes);
  if (skillMdText === null) {
    return yield* Effect.fail("invalid-frontmatter" as const);
  }

  const planned = planSkillMaterialization({
    revision: opened.revision,
    componentId: ref.componentId,
    skillMdText,
  });
  if (!planned.ok) {
    return yield* Effect.fail(planned.reason);
  }

  const inputFiles: Array<CopyProvenanceFileInput> = [];
  for (const plannedFile of planned.plan.files) {
    const bytes =
      plannedFile.relativePath === "SKILL.md"
        ? rawSkillMdBytes
        : yield* opened
            .readFile(plannedFile.descriptor.path)
            .pipe(Effect.mapError(mapLibraryReadError));
    inputFiles.push({
      path: plannedFile.relativePath,
      bytes,
      executable: plannedFile.descriptor.executable,
    });
  }

  // Provenance transformation and whole-tree digest assembly run off the main loop in the worker.
  const prepared = yield* deps.worker
    .prepareCopy({
      packageId: ref.packageId,
      revisionId: ref.revisionId,
      componentId: ref.componentId,
      ...(spaceHint === undefined ? {} : { spaceHint }),
      files: inputFiles,
    })
    .pipe(Effect.mapError(() => "worker-unavailable" as const));

  if (!prepared.ok) {
    return yield* Effect.fail(prepared.reason);
  }

  const finalFiles = inputFiles.map((file) =>
    file.path === "SKILL.md" ? { ...file, bytes: prepared.skillMdBytes } : file,
  );
  const executableCount = finalFiles.filter((file) => file.executable).length;
  const undoEstimate = estimateCopyUndoArchiveBytes(
    finalFiles.map((file) => ({ path: file.path, size: file.bytes.byteLength })),
  );

  return {
    copyPlan: {
      descriptorDigest: prepared.descriptorDigest,
      files: finalFiles,
    },
    provenanceKind: prepared.provenanceKind,
    portableDigest: prepared.portableDigest,
    descriptorDigest: prepared.descriptorDigest,
    fileCount: prepared.fileCount,
    totalBytes: prepared.totalBytes,
    executableCount,
    undoEstimatedBytes: undoEstimate.estimatedBytes,
    undoLimitBytes: undoEstimate.limitBytes,
    undoAvailable: undoEstimate.undoAvailable,
  };
});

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
  return toExecutorError("storage-error", error);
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
  if (!hasExactNeutralParentPath(proved.boundary.path, proved.parent.path)) {
    return { status: "refused", reason: "alternate-parent" };
  }
  if (proved.entry.kind !== "absent") {
    return { status: "refused", reason: "target-occupied" };
  }
  if (!proved.operationClasses.includes("filesystem")) {
    return { status: "refused", reason: "wrong-checkout" };
  }

  const scope =
    proved.scope ??
    (input.destination.kind === "environment"
      ? "environment"
      : input.destination.kind === "registered"
        ? "registered"
        : "worktree");
  const scopeKind = scope === "environment" ? "environment" : "project";
  const ownedRootId = skillPhysicalRootKey({
    boundaryIdentity: proved.boundary.identity,
    rootFamily: "neutral",
  });
  const vacancyResult = yield* Effect.result(
    deps.placementStore.checkFreshCopySlotVacant({
      scopeKind,
      projectId: proved.projectId,
      checkoutKey: proved.checkoutKey,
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
      commonDirIdentity: serializeCopyIdentity(proved.git.commonDir.identity),
      gitDirIdentity: serializeCopyIdentity(proved.git.gitDir.identity),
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
  const boundaryIdentity = serializeCopyIdentity(proved.boundary.identity);
  const parentIdentities = proved.parents.map((parent) => serializeCopyIdentity(parent.identity));
  const preconditionDigest = copyInstallPreconditionDigest({
    destination: input.destination,
    targetIdentity: proved.targetIdentity,
    leaf: normalizedLeaf,
    boundaryIdentity,
    parentIdentities,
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
    destination: input.destination,
    scope,
    checkoutKey: proved.checkoutKey,
    workspaceRoot: proved.workspaceRoot ?? null,
    rootKind: ".agents/skills",
    leaf: normalizedLeaf,
    boundaryIdentity,
    parentIdentities,
    packageId: input.ref.packageId,
    revisionId: input.ref.revisionId,
    componentId: input.ref.componentId,
    ...(input.spaceHint === undefined ? {} : { spaceHint: input.spaceHint }),
    provenanceKind: packet.provenanceKind,
    portableDigest: packet.portableDigest,
    descriptorDigest: packet.descriptorDigest,
    fileCount: packet.fileCount,
    totalBytes: packet.totalBytes,
    undoAvailable: packet.undoAvailable,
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
    undo: packet.undoAvailable
      ? {
          available: true,
          estimatedBytes: packet.undoEstimatedBytes,
          limitBytes: packet.undoLimitBytes,
        }
      : {
          available: false,
          reason: "undo-unavailable",
          estimatedBytes: packet.undoEstimatedBytes,
          limitBytes: packet.undoLimitBytes,
        },
    steps,
    preconditionDigest,
  };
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

  const preparePacketForMetadata = Effect.fn("skillCopy.preparePacketForMetadata")(function* (
    meta: CopyInstallReviewMetadata,
  ): Effect.fn.Return<PreparedCopyPacket, SkillOperationExecutorError> {
    const packetResult = yield* Effect.result(
      buildCopyPacket(
        deps,
        {
          packageId: meta.packageId,
          revisionId: meta.revisionId,
          componentId: meta.componentId,
        },
        meta.spaceHint,
      ),
    );
    if (Result.isFailure(packetResult)) {
      return yield* toExecutorError(
        packetResult.failure === "worker-unavailable" ? "placement-unavailable" : "changed",
      );
    }
    const packet = packetResult.success;
    if (
      packet.descriptorDigest !== meta.descriptorDigest ||
      packet.provenanceKind !== meta.provenanceKind ||
      packet.portableDigest !== meta.portableDigest ||
      packet.fileCount !== meta.fileCount ||
      packet.totalBytes !== meta.totalBytes
    ) {
      return yield* toExecutorError("changed");
    }
    return packet;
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
      preparedPacket = yield* preparePacketForMetadata(decoded.value);
    }),
    seal: Effect.fn("skillCopy.apply.seal")(function* (claimedReview) {
      if (claimedReview.action !== "install-copy") {
        return yield* toExecutorError("review-invalid");
      }
      const decoded = decodeCopyInstallReviewMetadata(claimedReview.evidence.metadata);
      if (Option.isNone(decoded)) {
        return yield* toExecutorError("review-invalid");
      }
      const meta = decoded.value;
      const packet = preparedPacket ?? (yield* preparePacketForMetadata(meta));

      const proved = yield* deps.targets
        .proveDestination(input.session, meta.destination, meta.leaf, { observeLink: true })
        .pipe(Effect.mapError((error) => toExecutorError("changed", error)));
      if (
        proved.targetIdentity !== claimedReview.evidence.targetIdentity ||
        proved.entry.kind !== "absent" ||
        !hasExactNeutralParentPath(proved.boundary.path, proved.parent.path) ||
        !matchesCopySerializedIdentity(proved.boundary.identity, meta.boundaryIdentity) ||
        proved.parents.length !== meta.parentIdentities.length ||
        !proved.parents.every((parent, index) =>
          matchesCopySerializedIdentity(parent.identity, meta.parentIdentities[index]!),
        ) ||
        (proved.workspaceRoot ?? null) !== meta.workspaceRoot ||
        proved.checkoutKey !== meta.checkoutKey ||
        !proved.operationClasses.includes("filesystem")
      ) {
        return yield* toExecutorError("changed");
      }
      if (proved.git.kind !== meta.git.kind) {
        return yield* toExecutorError("changed");
      }
      if (proved.git.kind === "owned" && meta.git.kind === "owned") {
        if (
          !matchesCopySerializedIdentity(
            proved.git.commonDir.identity,
            meta.git.commonDirIdentity,
          ) ||
          !matchesCopySerializedIdentity(proved.git.gitDir.identity, meta.git.gitDirIdentity)
        ) {
          return yield* toExecutorError("changed");
        }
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

      const scopeKind = meta.scope === "environment" ? "environment" : "project";
      const ownedRootId = skillPhysicalRootKey({
        boundaryIdentity: proved.boundary.identity,
        rootFamily: "neutral",
      });
      const leafKey = skillLeafKey(meta.leaf);
      const vacancy = yield* deps.placementStore
        .checkFreshCopySlotVacant({
          scopeKind,
          projectId: proved.projectId,
          checkoutKey: proved.checkoutKey,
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
        destination: meta.destination,
        scope: meta.scope,
        checkoutKey: meta.checkoutKey,
        workspaceRoot: meta.workspaceRoot,
        rootKind: ".agents/skills",
        leaf: meta.leaf,
        boundaryIdentity: meta.boundaryIdentity,
        parentIdentities: meta.parentIdentities,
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
      const recoveryLocator = buildCopyRecoveryLocator(persistedPlan, proved.targetIdentity);
      let publishedImage: SkillTreeImage | null = null;
      const steps: Array<Executor.SkillOperationStep> = [];

      for (let index = 0; index < persistedPlan.steps.length; index += 1) {
        const stepKind = persistedPlan.steps[index]!;
        const image = stepImages[index]!;

        if (stepKind === "ensure-git-exclude") {
          const ownedGitMeta = meta.git;
          if (ownedGitMeta.kind !== "owned") {
            return yield* toExecutorError("invalid-plan");
          }
          steps.push({
            preimage: image.preimage,
            postimage: image.postimage,
            undo: null,
            run: Effect.fn("skillCopy.step.ensureGitExclude")(function* (opId) {
              const stageSlot = `.t3-skill-stage-${opId}`;
              const outcome = yield* deps.excludes
                .sync({
                  target: proved,
                  environmentId: input.environmentId,
                  rules: {
                    managedLinkLeaves: ownedGitMeta.managedLinkLeaves,
                    slotsInUse: true,
                  },
                  verifyPaths: [stageSlot],
                })
                .pipe(Effect.mapError((error) => toExecutorError("invalid-plan", error)));

              if (outcome.status === "effective") {
                if (
                  !outcome.blockPresent ||
                  outcome.blockDigest !== ownedGitMeta.expectedBlockDigest
                ) {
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
          });
          continue;
        }

        const needsPrePublishExcludeRevalidation =
          meta.git.kind === "owned" && persistedPlan.steps.length === 1;
        steps.push({
          preimage: image.preimage,
          postimage: image.postimage,
          undo: null,
          run: Effect.fn("skillCopy.step.publishCopy")(function* (opId) {
            if (needsPrePublishExcludeRevalidation && meta.git.kind === "owned") {
              const stageSlot = `.t3-skill-stage-${opId}`;
              const inspected = yield* deps.excludes
                .inspect({
                  target: proved,
                  environmentId: input.environmentId,
                  verifyPaths: [stageSlot],
                })
                .pipe(Effect.mapError((error) => toExecutorError("invalid-plan", error)));
              if (
                inspected.status !== "ok" ||
                !inspected.blockPresent ||
                !inspected.hasReservedSlotRules ||
                inspected.blockDigest !== meta.git.expectedBlockDigest ||
                inspected.verification?.status !== "effective"
              ) {
                return { kind: "conflict" as const, reason: "git-exclude-changed" };
              }
            }

            const freshProofResult = yield* Effect.result(
              deps.targets.proveDestinationRecovery(recoveryLocator, meta.leaf),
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

            const published = yield* deps.worker.publishCopy(
              freshProof,
              { kind: "absent" },
              opId,
              packet.copyPlan,
            );
            publishedImage = published;
            return {
              kind: "done" as const,
              receipt: {
                version: 1 as const,
                kind: "tree" as const,
                identity: serializeCopyIdentity(published.identity),
                contentModeDigest: published.digest,
                descriptorDigest: published.descriptorDigest,
              },
            };
          }),
        });
      }

      const realizationCheckoutKey =
        meta.scope === "environment" ? "environment" : (meta.checkoutKey ?? "registered");
      const checkoutLocator: SkillCheckoutLocator = {
        version: 1,
        scope: meta.scope,
        projectId: proved.projectId,
        threadId: meta.destination.kind === "checkout" ? meta.destination.threadId : null,
        checkoutKey: realizationCheckoutKey,
        workspaceRoot: meta.workspaceRoot,
        rootKind: ".agents/skills",
        boundary: {
          path: proved.boundary.path,
          identity: serializeCopyIdentity(proved.boundary.identity),
        },
        parents: proved.parents.map((parent) => ({
          path: parent.path,
          identity: serializeCopyIdentity(parent.identity),
        })),
        parent: {
          path: proved.parent.path,
          identity: serializeCopyIdentity(proved.parent.identity),
        },
        git:
          proved.git.kind === "owned"
            ? {
                kind: "owned",
                commonDir: {
                  path: proved.git.commonDir.path,
                  identity: serializeCopyIdentity(proved.git.commonDir.identity),
                },
                gitDir: {
                  path: proved.git.gitDir.path,
                  identity: serializeCopyIdentity(proved.git.gitDir.identity),
                },
              }
            : {
                kind: "none",
                reason: proved.git.reason,
              },
      };

      const claims = buildSkillRootClaims({
        scope: meta.scope,
        projectId: proved.projectId,
        checkoutKey: proved.checkoutKey,
        boundaryIdentity: proved.boundary.identity,
        rootFamilies: ["neutral"],
        leafKey,
      });
      const checkLive = composeProjectLiveCheck(
        deps.sql,
        proved.projectId,
        meta.workspaceRoot,
        input.checkLive,
      );

      return {
        kind: "install-copy",
        targetIdentity: proved.targetIdentity,
        preconditionDigest: meta.preconditionDigest,
        operationClasses: ["filesystem"],
        projectId: proved.projectId,
        claims,
        plan: persistedPlan,
        steps,
        ...(checkLive === undefined ? {} : { checkLive }),
        observer,
        commitApplied: Effect.fn("skillCopy.commitApplied")(function* (opId) {
          if (publishedImage === null) {
            return yield* toExecutorError("storage-error");
          }
          const installedFingerprint = computeRawCopyFingerprint(publishedImage);
          yield* deps.placementStore
            .insertCopyPlacement({
              scopeKind,
              projectId: proved.projectId,
              placementCheckoutKey: meta.scope === "environment" ? null : meta.checkoutKey,
              realizationCheckoutKey,
              rootKind: ".agents/skills",
              leaf: meta.leaf,
              packageId: meta.packageId,
              revisionId: meta.revisionId,
              componentId: meta.componentId,
              installedFingerprint,
              treeFingerprint: publishedImage.digest,
              entryIdentity: publishedImage.identity,
              ownedRootId,
              checkoutLocator,
              lastOperationId: opId,
            })
            .pipe(
              Effect.catchTags({
                SkillPlacementStoreError: (error) => Effect.fail(mapPlacementStoreFailure(error)),
              }),
            );
        }),
      } satisfies Executor.SkillOperationSealedPlan;
    }),
  });
});
