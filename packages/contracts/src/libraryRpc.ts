import { ActivePromptSkillNames } from "./activePrompts.ts";
import { LibraryPortableRevision } from "./libraryPortable.ts";
import * as Schema from "effect/Schema";
import {
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import {
  BrokerMcpDefinition,
  LibraryBlockedMcpComponent,
  LibraryComponentId,
  LibraryMcpComponentMetadata,
  LibraryPackageId,
  LibraryRevisionId,
  LibraryPackageSummary,
  LibraryRevisionSummary,
  LibraryResolvedComponent,
  LibraryRevisionFile,
  LibrarySelectionEntry,
  LibraryProjectSelection,
  LibrarySelectionPreview,
  LibrarySelectionConflict,
  LibraryContentDigest,
  LibraryLockedComponent,
} from "./library.ts";

export class LibraryOperationError extends Schema.TaggedError<LibraryOperationError>()(
  "LibraryOperationError",
  {
    reason: Schema.Literals([
      "source-changed",
      "portable-invalid",
      "transfer-unavailable",
      "transfer-denied",
      "transfer-unsupported",
      "selection-stale",
      "conflict",
      "project-unavailable",
      "revision-unavailable",
      "checkout-unavailable",
      "cursor-invalid",
      "cursor-expired",
      "import-unsupported",
      "source-invalid",
      /** The checkout's declaration or lock changed, or is being written elsewhere; inspect again. */
      "lock-changed",
      /** No usable declaration, or a lock that must be repaired by hand first. */
      "lock-unwritable",
      "unavailable",
      // Remote sources (library.inspectSource / library.importSource) only.
      "url-invalid",
      "ref-not-found",
      "ref-ambiguous",
      "path-not-found",
      "layout-mismatch",
      "source-limit",
      "source-unreachable",
      "rate-limited",
    ]),
    actualGeneration: Schema.optionalKey(NonNegativeInt),
    conflicts: Schema.optionalKey(Schema.Array(LibrarySelectionConflict)),
    blockedMcp: Schema.optionalKey(Schema.Array(LibraryBlockedMcpComponent)),
  },
) {
  override get message(): string {
    return "Library operation failed. Refresh and review before retrying.";
  }
}

export const LibraryDirectoryInput = Schema.Struct({
  sourcePath: TrimmedNonEmptyString.check(Schema.isMaxLength(4096)),
});
export const LibraryImportInput = Schema.Struct({
  ...LibraryDirectoryInput.fields,
  expectedRevisionId: LibraryRevisionId,
});
export const LibraryRevisionInput = Schema.Struct({
  packageId: LibraryPackageId,
  revisionId: LibraryRevisionId,
});
export const LibraryProjectInput = Schema.Struct({ projectId: ProjectId });
const LibrarySkillsCursor = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,512}$/u));
const SummaryText = TrimmedNonEmptyString.check(Schema.isMaxLength(256));
const SummaryRevisionFields = {
  packageId: LibraryPackageId,
  revisionId: LibraryRevisionId,
  packageName: Schema.NullOr(SummaryText),
  version: Schema.NullOr(SummaryText),
  importedAt: Schema.NullOr(IsoDateTime.check(Schema.isMaxLength(64))),
} as const;
export const LibraryListSkillSummariesInput = Schema.Struct({
  packageId: Schema.optionalKey(LibraryPackageId),
  cursor: Schema.optionalKey(LibrarySkillsCursor),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 250 }))),
});
export type LibraryListSkillSummariesInput = typeof LibraryListSkillSummariesInput.Type;
export const LibrarySkillSummaryRecord = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("skill"),
    ...SummaryRevisionFields,
    componentId: LibraryComponentId,
    skillName: SummaryText,
    description: Schema.optionalKey(SummaryText),
  }),
  Schema.Struct({
    kind: Schema.Literal("revision-status"),
    ...SummaryRevisionFields,
    status: Schema.Literals(["empty", "manifest-missing", "manifest-invalid", "too-large"]),
  }),
]);
export type LibrarySkillSummaryRecord = typeof LibrarySkillSummaryRecord.Type;
export const LibrarySkillSummaryPage = Schema.Struct({
  status: Schema.Literals(["ready", "indexing", "index-too-large"]),
  items: Schema.Array(LibrarySkillSummaryRecord).check(Schema.isMaxLength(250)),
  nextCursor: Schema.NullOr(LibrarySkillsCursor),
});
export type LibrarySkillSummaryPage = typeof LibrarySkillSummaryPage.Type;
export const LibraryInspectCheckoutInput = Schema.Struct({
  ...LibraryProjectInput.fields,
  threadId: Schema.optionalKey(ThreadId),
});
export type LibraryInspectCheckoutInput = typeof LibraryInspectCheckoutInput.Type;
export const LibraryPreviewInput = Schema.Struct({
  ...LibraryProjectInput.fields,
  entries: Schema.Array(LibrarySelectionEntry).check(Schema.isMaxLength(1024)),
});
export const LibraryCommitInput = Schema.Struct({
  ...LibraryPreviewInput.fields,
  expectedGeneration: NonNegativeInt,
});
export const LibraryRevisionView = Schema.Struct({
  summary: LibraryRevisionSummary,
  components: Schema.Array(LibraryResolvedComponent),
  mcpDefinitions: Schema.optionalKey(Schema.Array(LibraryMcpComponentMetadata)),
});
export const LibraryImportView = Schema.Struct({
  ...LibraryRevisionView.fields,
  repairedFileCount: NonNegativeInt,
});
export const LibraryInspectionView = Schema.Struct({
  ...LibraryRevisionView.fields,
  files: Schema.Array(LibraryRevisionFile),
  excluded: Schema.Array(Schema.String),
  alreadyImported: Schema.Boolean,
  sameVersionRevisions: Schema.Array(LibraryRevisionId),
});
export type LibraryInspectionView = typeof LibraryInspectionView.Type;
export type LibraryImportView = typeof LibraryImportView.Type;
export type LibraryRevisionView = typeof LibraryRevisionView.Type;
export { LibraryPackageSummary, LibraryProjectSelection, LibrarySelectionPreview };

export const LibraryExportInput = Schema.Struct({
  ...LibraryRevisionInput.fields,
  confirmed: Schema.Literal(true),
});
export const LibraryPortableImportInput = Schema.Struct({
  ...LibraryExportInput.fields,
  revision: LibraryPortableRevision,
});
export const LibraryTransferInput = Schema.Struct({
  ...LibraryRevisionInput.fields,
  destinationEnvironmentId: EnvironmentId,
});
export const LibraryTransferConfirmInput = Schema.Struct({
  ...LibraryTransferInput.fields,
  confirmed: Schema.Literal(true),
});
export const LibrarySyncProjectInput = Schema.Struct({
  ...LibraryProjectInput.fields,
  destinationEnvironmentId: EnvironmentId,
  dryRun: Schema.optionalKey(Schema.Boolean),
});
export const LibrarySyncProjectResult = Schema.Struct({
  dryRun: Schema.Boolean,
  missing: Schema.Array(LibraryRevisionInput),
  transferred: Schema.Array(LibraryRevisionInput),
});
export const LibraryDestinationView = Schema.Struct({
  verified: Schema.optionalKey(Schema.Boolean),
  ...LibraryTransferInput.fields,
  alreadyImported: Schema.Boolean,
  revisions: Schema.Array(LibraryRevisionId),
});
export const LibraryTransferPreview = Schema.Struct({
  source: LibraryInspectionView,
  destination: LibraryDestinationView,
});
export type LibraryTransferPreview = typeof LibraryTransferPreview.Type;
export type LibraryDestinationView = typeof LibraryDestinationView.Type;

/** Addresses the project's registered checkout; the server resolves its path, never the client. */
export const LibraryCheckoutLockInput = Schema.Struct({
  ...LibraryProjectInput.fields,
  /** The lock generation being replaced; 0 when no lock exists. */
  expectedGeneration: NonNegativeInt,
  /** The inspected `selectionDigest`: the lock is written only for that declaration. */
  expectedSelectionDigest: LibraryContentDigest,
});
export const LibraryCheckoutLockStatus = Schema.Literals([
  /** t3.json declares no `library`; the environment selection applies. */
  "absent",
  "valid",
  "missing",
  /** The declaration changed, or local revisions resolve differently, since the lock was written. */
  "stale",
  /** The lock is malformed or was edited by hand. */
  "invalid",
  /** A declared revision or component is not in this environment's Library. */
  "unavailable",
  "conflict",
  "declaration-invalid",
]);
export type LibraryCheckoutLockStatus = typeof LibraryCheckoutLockStatus.Type;
/** Which selection sessions in a checkout start with. A declared lock never falls back. */
export const LibraryCheckoutPin = Schema.Struct({
  unavailablePromptNames: Schema.optionalKey(Schema.Array(Schema.String)),
  activePrompts: Schema.optionalKey(ActivePromptSkillNames),
  applies: Schema.Literals(["repository", "environment", "none"]),
  status: LibraryCheckoutLockStatus,
  /** The declared `library.selection`, exactly as t3.json states it. */
  selection: Schema.Array(LibrarySelectionEntry),
  /** Canonical digest of the declared `selection`; null when nothing usable is declared. */
  selectionDigest: Schema.NullOr(LibraryContentDigest),
  /** The lock file's generation: 0 when absent, null when unreadable. */
  lockGeneration: Schema.NullOr(NonNegativeInt),
  lockDigest: Schema.NullOr(LibraryContentDigest),
  /** The components sessions receive: the verified lock, or the environment selection. */
  locked: Schema.Array(LibraryLockedComponent),
  environmentGeneration: NonNegativeInt,
  checkoutState: Schema.optionalKey(Schema.Literals(["ready", "worktree-missing"])),
  blockedMcp: Schema.optionalKey(Schema.Array(LibraryBlockedMcpComponent)),
});
export type LibraryCheckoutPin = typeof LibraryCheckoutPin.Type;

export const LibraryAuthorMcpPackageInput = Schema.Struct({
  packageId: LibraryPackageId,
  componentId: LibraryComponentId,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
  version: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
  definition: BrokerMcpDefinition,
});
export type LibraryAuthorMcpPackageInput = typeof LibraryAuthorMcpPackageInput.Type;

/**
 * Passthrough wire codec for `library.authorMcpPackage`. Keeps the typed client API while delivering
 * the complete received JSON value to the authorized handler so strict validation runs before any
 * excess keys are dropped and every rejection returns sanitized `LibraryOperationError`.
 */
export const LibraryAuthorMcpPackageWireInput = Schema.declare<LibraryAuthorMcpPackageInput>(
  (_input): _input is LibraryAuthorMcpPackageInput => true,
  { typeConstructor: { _tag: "LibraryAuthorMcpPackageWireInput" } },
);
