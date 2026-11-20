import { LibraryPortableRevision } from "./libraryPortable.ts";
import { EnvironmentId } from "./baseSchemas.ts";
import * as Schema from "effect/Schema";
import { NonNegativeInt, ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import {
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
      "import-unsupported",
      "source-invalid",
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
export const LibraryDestinationView = Schema.Struct({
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
