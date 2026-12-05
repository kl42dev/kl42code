import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";

import { NonNegativeInt, PositiveInt, ProjectId, ThreadId } from "./baseSchemas.ts";
import {
  isPortablePathSegment,
  LibraryComponentId,
  LibraryContentDigest,
  LibraryPackageId,
  LibraryRevisionId,
} from "./library.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";
import { RuntimeMode } from "./providerPolicy.ts";
import { SkillCursor, SkillRowId, SkillSnapshotId } from "./skillInventoryIds.ts";

const OpaqueId = Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/u));
export const SkillOperationId = OpaqueId.pipe(Schema.brand("SkillOperationId"));
export type SkillOperationId = typeof SkillOperationId.Type;

export const SkillPlacementId = OpaqueId.pipe(Schema.brand("SkillPlacementId"));
export type SkillPlacementId = typeof SkillPlacementId.Type;

/** @public */
export const SkillOperationReviewId = OpaqueId.pipe(Schema.brand("SkillOperationReviewId"));
export type SkillOperationReviewId = typeof SkillOperationReviewId.Type;

export const SkillOperationRequestId = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9._:-]{1,128}$/u),
).pipe(Schema.brand("SkillOperationRequestId"));
export type SkillOperationRequestId = typeof SkillOperationRequestId.Type;

export const SkillOperationTargetIdentity = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(1024),
  Schema.isPattern(/^[^\0]+$/u),
).pipe(Schema.brand("SkillOperationTargetIdentity"));
export type SkillOperationTargetIdentity = typeof SkillOperationTargetIdentity.Type;

export const SkillOperationKind = Schema.Literals([
  "install-link",
  "install-copy",
  "update",
  "unlink",
  "relink",
  "forget",
  "remove-copy",
  "setup",
  "add-to-library",
  "move",
  "move-into-library",
  "remove-local-revision",
  "apply-migration",
]);
export type SkillOperationKind = typeof SkillOperationKind.Type;

/** @public */
export const SkillOperationClass = Schema.Literals([
  "filesystem",
  "library",
  "filesystem-and-library",
]);
export type SkillOperationClass = typeof SkillOperationClass.Type;

/** @public */
export function skillOperationClass(kind: SkillOperationKind): SkillOperationClass {
  switch (kind) {
    case "add-to-library":
    case "remove-local-revision":
      return "library";
    case "move-into-library":
      return "filesystem-and-library";
    default:
      return "filesystem";
  }
}

export const SkillOperationFinishedStatus = Schema.Literals([
  "applied",
  "conflict",
  "partial",
  "repair-required",
]);
export type SkillOperationFinishedStatus = typeof SkillOperationFinishedStatus.Type;

/** @public */
export const SkillOperationStatus = Schema.Literals([
  "pending",
  ...SkillOperationFinishedStatus.literals,
  "retired",
]);
export type SkillOperationStatus = typeof SkillOperationStatus.Type;

/** @public */
export const SkillOperationStepState = Schema.Literals(["pending", "done"]);
export type SkillOperationStepState = typeof SkillOperationStepState.Type;

export const SkillOperationRefusalReason = Schema.Literals([
  "invalid-plan",
  "target-conflict",
  "undo-capacity",
  "undo-unavailable",
  "invalid-transition",
  "request-conflict",
]);
export type SkillOperationRefusalReason = typeof SkillOperationRefusalReason.Type;

const { Union, Literal, Literals, optionalKey, NullOr } = Schema;

const extraFields = Schema.Record(Schema.String, Schema.Unknown);
type ExactStruct<F extends Schema.Struct.Fields> = Schema.Codec<
  Schema.Struct<F>["Type"],
  Schema.Struct<F>["Encoded"],
  Schema.Struct<F>["DecodingServices"],
  Schema.Struct<F>["EncodingServices"]
>;

// Keep unknown keys just long enough to reject them under the RPC codec's default parse options.
const exactStruct = <const F extends Schema.Struct.Fields>(fields: F) =>
  Schema.StructWithRest(Schema.Struct(fields), [extraFields]).check(
    Schema.makeFilter((value) => Object.keys(value).every((key) => Object.hasOwn(fields, key)), {
      expected: "an object containing only declared fields",
    }),
  ) as unknown as ExactStruct<F>;

const EnvironmentDestination = exactStruct({ kind: Literal("environment") });
const RegisteredDestination = exactStruct({ kind: Literal("registered"), projectId: ProjectId });
const CheckoutDestination = exactStruct({
  kind: Literal("checkout"),
  projectId: ProjectId,
  threadId: ThreadId,
});
const LinkDestination = Union([EnvironmentDestination, RegisteredDestination]);

/** @public */
export const SkillPlacementDestination = Union([
  EnvironmentDestination,
  RegisteredDestination,
  CheckoutDestination,
]);
export type SkillPlacementDestination = typeof SkillPlacementDestination.Type;

/** @public */
export const SkillPlacementLibraryRef = exactStruct({
  packageId: LibraryPackageId,
  revisionId: LibraryRevisionId,
  componentId: LibraryComponentId,
});
export type SkillPlacementLibraryRef = typeof SkillPlacementLibraryRef.Type;

/** @public */
export const SkillPlacementSourceWitness = exactStruct({
  snapshotId: SkillSnapshotId,
  copyId: SkillRowId,
  aliasId: SkillRowId,
  checkoutIntent: SkillPlacementDestination,
});
export type SkillPlacementSourceWitness = typeof SkillPlacementSourceWitness.Type;

export function isReservedSkillLeafName(leaf: string): boolean {
  const folded = leaf.toLowerCase();
  return folded === ".git" || /^\.t3-skill-(?:stage|quarantine|swap)-/u.test(folded);
}

/** @public */
export const SkillPlacementLeaf = Schema.String.check(
  Schema.makeFilter(
    (leaf) => !leaf.includes("/") && isPortablePathSegment(leaf) && !isReservedSkillLeafName(leaf),
    { expected: "a portable, unreserved skill directory name" },
  ),
);
export type SkillPlacementLeaf = typeof SkillPlacementLeaf.Type;

const copyOptions = {
  sourceWitness: optionalKey(SkillPlacementSourceWitness),
  overwriteEdited: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
};
const updateFields = {
  kind: Literal("update"),
  placementId: SkillPlacementId,
  source: SkillPlacementLibraryRef,
};
const installFields = { source: SkillPlacementLibraryRef, leaf: SkillPlacementLeaf };

/** @public */
export const SkillPlacementAction = Union([
  exactStruct({
    kind: Literal("install-copy"),
    ...installFields,
    destination: SkillPlacementDestination,
  }),
  exactStruct({ kind: Literal("install-link"), ...installFields, destination: LinkDestination }),
  exactStruct({ ...updateFields, mode: Literal("copy"), ...copyOptions }),
  exactStruct({ ...updateFields, mode: Literal("link") }),
  exactStruct({ kind: Literal("remove-copy"), placementId: SkillPlacementId, ...copyOptions }),
  exactStruct({ kind: Literal("unlink"), placementId: SkillPlacementId }),
  exactStruct({
    kind: Literal("relink"),
    placementId: SkillPlacementId,
    checkout: optionalKey(CheckoutDestination),
  }),
  exactStruct({ kind: Literal("forget"), placementId: SkillPlacementId }),
  exactStruct({
    kind: Literal("setup"),
    destination: RegisteredDestination,
    claudeAlias: Schema.Boolean,
  }),
  exactStruct({
    kind: Literal("setup"),
    destination: EnvironmentDestination,
    claudeAlias: optionalKey(Literal(false)),
  }),
]);
export type SkillPlacementAction = typeof SkillPlacementAction.Type;

/** @public */
export const SkillPlacementActionKind = Literals([
  "install-copy",
  "install-link",
  "update",
  "remove-copy",
  "unlink",
  "relink",
  "forget",
  "setup",
] satisfies ReadonlyArray<SkillPlacementAction["kind"]>);
export type SkillPlacementActionKind = typeof SkillPlacementActionKind.Type;

const PlacementMode = Literals(["copy", "link"]);
const ActionSummary = Union([
  exactStruct({
    kind: Literals(SkillPlacementActionKind.literals.filter((kind) => kind !== "update")),
  }),
  exactStruct({ kind: Literal("update"), mode: PlacementMode }),
]);
const OperationDirection = Literals(["forward", "undo", "repair"]);
const RepairDisposition = Literals(["restore", "restore-saved", "acknowledge"]);
const operationRef = { opId: SkillOperationId, operationClass: SkillOperationClass };

/** @public */
export const SkillPreviewOperationInput = exactStruct({ action: SkillPlacementAction });
export type SkillPreviewOperationInput = typeof SkillPreviewOperationInput.Type;

/** @public */
export const SkillApplyOperationInput = exactStruct({
  reviewId: SkillOperationReviewId,
  requestId: SkillOperationRequestId,
  operationClass: SkillOperationClass,
});
export type SkillApplyOperationInput = typeof SkillApplyOperationInput.Type;

/** @public */
export const SkillPreviewUndoInput = Union([
  exactStruct({ ...operationRef, purpose: Literal("undo") }),
  exactStruct({ ...operationRef, purpose: Literal("repair"), disposition: RepairDisposition }),
]);
export type SkillPreviewUndoInput = typeof SkillPreviewUndoInput.Type;

/** @public */
export const SkillApplyUndoInput = SkillApplyOperationInput;
export type SkillApplyUndoInput = typeof SkillApplyUndoInput.Type;

/** @public */
export const SkillOperationReason = Literals([
  ...SkillOperationRefusalReason.literals,
  "storage-error",
  "team-host",
  "route-forbidden",
  "scope-required",
  "target-unavailable",
  "scratch",
  "wrong-checkout",
  "checkout-fallback",
  "read-only-task",
  "unowned-repository",
  "registered-git-file",
  "subdirectory-worktree",
  "link-requires-owned-git",
  "alternate-parent",
  "parent-missing",
  "invalid-leaf",
  "symlink",
  "wrong-type",
  "protected",
  "changed",
  "unreadable",
  "snapshot-expired",
  "snapshot-mismatch",
  "lexical-evidence",
  "missing-evidence",
  "truncated-evidence",
  "unknown-tag",
  "ambiguous-copy",
  "revision-not-found",
  "revision-corrupt",
  "revision-unavailable",
  "component-not-found",
  "not-skill",
  "invalid-input",
  "invalid-frontmatter",
  "unsupported-layout",
  "unsafe-path",
  "limit",
  "library-storage-error",
  "cache-conflict",
  "io",
  "worker-unavailable",
  "worker-lost",
  "result-undeliverable",
  "target-occupied",
  "physical-conflict",
  "session-capacity",
  "total-capacity",
  "invalid-evidence",
  "expired",
  "generation-ended",
  "preimage-too-large",
  "not-reproducible",
  "already-undone",
  "ownership-removed",
  "parent-changed",
  "alias-tracked-in-git",
  "directory-not-empty",
  "worktree-setup-unsupported",
  "claude-alias-unsupported",
  "claude-alias-requires-owned-git",
  "core-symlinks-disabled",
  "claude-directory-conflict",
  "claude-entry-conflict",
  "claude-foreign-alias",
  "claude-staged-conflict",
  "review-invalid",
  "review-expired",
  "review-used",
  "preview-too-large",
  "already-configured",
  "already-current",
  "stale-grant",
  "placement-unavailable",
  "unsupported-platform",
  "claude-alias-missing",
  "claude-symlinks-disabled",
  "git-exclude-unavailable",
  "git-exclude-busy",
  "git-exclude-ineffective",
  "git-slot-busy",
  "git-index-conflict",
  "tracked-managed-link",
  "changed-copy",
  "repair-required",
  "repair-manual-clear",
  "checkout-gone",
  "checkout-unregistered",
  "restored",
  "resolved",
  "link-unavailable",
  "cursor-invalid",
  "busy",
]);
export type SkillOperationReason = typeof SkillOperationReason.Type;

const encoder = new TextEncoder();
const boundedText = (maxBytes: number) =>
  Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(maxBytes),
    Schema.makeFilter(
      (value) => !value.includes("\0") && encoder.encode(value).byteLength <= maxBytes,
      { expected: `UTF-8 text up to ${maxBytes} bytes` },
    ),
  );
const PathText = boundedText(4096);
const RelativePath = PathText.check(
  Schema.makeFilter((path) => path.split("/").every(isPortablePathSegment)),
);
const boundedTargets = <S extends Schema.Top>(schema: S) =>
  Schema.Array(schema).check(Schema.isMaxLength(64));

export const SKILL_OPERATION_RESULT_MAX_BYTES = 256 * 1024;
const fitsResultBudget = (value: object) =>
  encoder.encode(JSON.stringify(value)).byteLength <= SKILL_OPERATION_RESULT_MAX_BYTES;
const withinResultBudget = Schema.makeFilter(fitsResultBudget, {
  expected: "a serialized result up to 256 KiB",
});

export const SkillOperationWireTargetIdentity = SkillOperationTargetIdentity.check(
  Schema.isPattern(
    /^skill:(?:v1:[a-f0-9]{64}|repair:v1:(?:fs:[a-f0-9]{32}|ack:[a-f0-9]{32}:(?:[a-f0-9]{32}|none)))$/u,
  ),
);
const ImageSummary = exactStruct({
  entryKind: Literals(["absent", "directory", "file", "link", "other"]),
  treeFingerprint: NullOr(LibraryContentDigest),
  revisionId: optionalKey(LibraryRevisionId),
  files: optionalKey(
    Schema.Array(
      exactStruct({
        relativePath: RelativePath,
        bytes: NonNegativeInt,
        executable: Schema.Boolean,
      }),
    ).check(Schema.isMaxLength(512)),
  ),
});
const Inverse = Union([
  exactStruct({ available: Literal(true) }),
  exactStruct({ available: Literal(false), reason: SkillOperationReason }),
]);

/** @public */
export const SkillOperationTargetPreview = exactStruct({
  targetIdentity: SkillOperationWireTargetIdentity,
  label: PathText,
  path: PathText,
  before: ImageSummary,
  after: ImageSummary,
  gitEffect: Literals([
    "none",
    "stageable-copy",
    "stageable-alias",
    "protected-link",
    "leaf-rule-removal",
  ]),
  inverse: Inverse,
  reason: optionalKey(SkillOperationReason),
});
export type SkillOperationTargetPreview = typeof SkillOperationTargetPreview.Type;

/** @public */
export const SkillLinkReadiness = exactStruct({
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
  mode: RuntimeMode,
  status: Literals([
    "native-qualified",
    "alias-missing",
    "external-link-unqualified",
    "unsupported",
  ]),
  offerCopy: Schema.Boolean,
});
export type SkillLinkReadiness = typeof SkillLinkReadiness.Type;

const RepairDisclosures = exactStruct({
  checkoutGone: Schema.Boolean,
  checkoutUnregistered: Schema.Boolean,
  releasesOwnership: Schema.Boolean,
  dropsSavedUndo: Schema.Boolean,
  unpinsSourceUndo: Schema.Boolean,
  preservesNewerOwnedEdits: Schema.Boolean,
  unadoptedLeafPreserved: Schema.Boolean,
  reconciledLeafState: Literals([
    "absent",
    "before-tree",
    "edited-before-tree",
    "published-tree",
    "unadopted-occupant",
    "checkout-gone",
    "checkout-unregistered",
  ]),
  reviewSummary: optionalKey(PathText),
});

const previewFields = {
  action: ActionSummary,
  direction: OperationDirection,
  targets: boundedTargets(SkillOperationTargetPreview),
  offeredDispositions: optionalKey(Schema.Array(RepairDisposition).check(Schema.isMaxLength(3))),
};

const PreviewResult = Union([
  exactStruct({
    kind: Literal("ready"),
    ...previewFields,
    reviewId: SkillOperationReviewId,
    expiresAt: PositiveInt,
    operationClass: SkillOperationClass,
    undo: Inverse,
    readiness: boundedTargets(SkillLinkReadiness),
    disclosures: optionalKey(RepairDisclosures),
    setupAcknowledgement: optionalKey(Literal("release-claim-keep-directories-and-claude-alias")),
    manualClearNotice: optionalKey(
      exactStruct({ reason: Literal("repair-manual-clear"), guidance: PathText }),
    ),
  }),
  exactStruct({
    kind: Literals(["unchanged", "refused"]),
    ...previewFields,
    reason: SkillOperationReason,
    correctiveAction: optionalKey(PathText),
  }),
]).check(withinResultBudget);

/** @public */
export const SkillOperationPreviewResult = PreviewResult.pipe(
  Schema.encode<typeof PreviewResult>({
    decode: SchemaGetter.checkEffect((value) => Effect.succeed(fitsResultBudget(value))),
    encode: SchemaGetter.passthrough(),
  }),
);
export type SkillOperationPreviewResult = typeof SkillOperationPreviewResult.Type;

const outcomeFields = {
  status: Literals([...SkillOperationFinishedStatus.literals, "not-attempted"]),
  reason: optionalKey(SkillOperationReason),
};

export const SkillOperationTargetOutcome = Schema.Struct({
  targetIdentity: SkillOperationTargetIdentity,
  ...outcomeFields,
});
export type SkillOperationTargetOutcome = typeof SkillOperationTargetOutcome.Type;

const WireTargetOutcomes = boundedTargets(
  exactStruct({ targetIdentity: SkillOperationWireTargetIdentity, ...outcomeFields }),
);

const applyResult = { opId: SkillOperationId, targets: WireTargetOutcomes };

/** @public */
export const SkillOperationApplyResult = Union([
  exactStruct({
    ...applyResult,
    receipt: Literal("reserved"),
    status: Literals([...SkillOperationFinishedStatus.literals, "retired"]),
  }),
  exactStruct({ ...applyResult, receipt: Literal("existing"), status: SkillOperationStatus }),
]);
export type SkillOperationApplyResult = typeof SkillOperationApplyResult.Type;

const SKILL_OPERATION_HISTORY_MAX_LIMIT = 100;
export const SkillOperationHistoryLimit = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: SKILL_OPERATION_HISTORY_MAX_LIMIT }),
);

/** @public */
export const SkillListOperationsInput = Union([
  exactStruct({ opId: SkillOperationId }),
  exactStruct({
    limit: SkillOperationHistoryLimit.pipe(Schema.withDecodingDefaultKey(Effect.succeed(50))),
    cursor: optionalKey(SkillCursor),
  }),
]);
export type SkillListOperationsInput = typeof SkillListOperationsInput.Type;

const HistoryItem = exactStruct({
  ...operationRef,
  action: ActionSummary,
  direction: OperationDirection,
  status: SkillOperationStatus,
  createdAt: NonNegativeInt,
  finishedAt: NullOr(NonNegativeInt),
  targetIdentity: NullOr(SkillOperationWireTargetIdentity),
  targets: WireTargetOutcomes,
});

/** @public */
export const SkillListOperationsResult = exactStruct({
  operations: Schema.Array(HistoryItem).check(
    Schema.isMaxLength(SKILL_OPERATION_HISTORY_MAX_LIMIT),
  ),
  nextCursor: NullOr(SkillCursor),
}).check(withinResultBudget);
export type SkillListOperationsResult = typeof SkillListOperationsResult.Type;

/** @public */
export class SkillOperationError extends Schema.TaggedError<
  SkillOperationError,
  { readonly brand: unique symbol }
>()("SkillOperationError", {
  reason: SkillOperationReason,
  opId: optionalKey(SkillOperationId),
  targetIdentity: optionalKey(SkillOperationWireTargetIdentity),
  correctiveAction: optionalKey(PathText),
}) {
  override get message(): string {
    return "The skill operation was refused.";
  }
}
