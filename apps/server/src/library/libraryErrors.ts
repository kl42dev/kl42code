import {
  LibraryBlockedMcpComponent,
  LibraryComponentId,
  LibraryPackageId,
  LibraryRevisionId,
  LibrarySelectionConflict,
} from "@t3tools/contracts/library";
import { NonNegativeInt, ProjectId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export class LibrarySourceInvalidError extends Schema.TaggedError<LibrarySourceInvalidError>()(
  "LibrarySourceInvalidError",
  {
    sourcePath: Schema.String,
    reason: Schema.Literals(["not-absolute", "not-found", "not-directory", "unsupported-platform"]),
  },
) {
  override get message(): string {
    return `Library source '${this.sourcePath}' is not usable: ${this.reason}.`;
  }
}

export class LibraryUnsafeEntryError extends Schema.TaggedError<LibraryUnsafeEntryError>()(
  "LibraryUnsafeEntryError",
  {
    sourcePath: Schema.String,
    entryPath: Schema.String,
    reason: Schema.Literals([
      "symlink",
      "special-file",
      "unsafe-name",
      "case-collision",
      "changed-during-read",
    ]),
  },
) {
  override get message(): string {
    return `Library source entry '${this.entryPath}' was rejected: ${this.reason}.`;
  }
}

export class LibrarySourceLimitError extends Schema.TaggedError<LibrarySourceLimitError>()(
  "LibrarySourceLimitError",
  {
    sourcePath: Schema.String,
    limit: Schema.Literals(["files", "file-size", "total-size", "depth"]),
  },
) {
  override get message(): string {
    return `Library source '${this.sourcePath}' exceeds the ${this.limit} limit.`;
  }
}

export class LibrarySensitiveFileError extends Schema.TaggedError<LibrarySensitiveFileError>()(
  "LibrarySensitiveFileError",
  {
    sourcePath: Schema.String,
    entryPaths: Schema.Array(Schema.String),
  },
) {
  override get message(): string {
    return `Library source contains files that look like credentials: ${this.entryPaths.join(", ")}.`;
  }
}

export class LibraryManifestInvalidError extends Schema.TaggedError<LibraryManifestInvalidError>()(
  "LibraryManifestInvalidError",
  {
    sourcePath: Schema.String,
    reason: Schema.Literals([
      "missing",
      "invalid-json",
      "invalid-schema",
      "duplicate-component",
      "unknown-dependency",
      "missing-path",
      "skill-without-skill-file",
    ]),
    componentId: Schema.optionalKey(Schema.String),
  },
) {
  override get message(): string {
    return this.componentId === undefined
      ? `Package manifest is invalid: ${this.reason}.`
      : `Package manifest component '${this.componentId}' is invalid: ${this.reason}.`;
  }
}

export class LibrarySourceChangedError extends Schema.TaggedError<LibrarySourceChangedError>()(
  "LibrarySourceChangedError",
  {
    sourcePath: Schema.String,
    expectedRevisionId: LibraryRevisionId,
    actualRevisionId: LibraryRevisionId,
  },
) {
  override get message(): string {
    return "The library source changed since it was inspected.";
  }
}

export class LibrarySourceReadError extends Schema.TaggedError<LibrarySourceReadError>()(
  "LibrarySourceReadError",
  {
    sourcePath: Schema.String,
    entryPath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to read library source entry '${this.entryPath}'.`;
  }
}

export class LibraryRevisionNotFoundError extends Schema.TaggedError<LibraryRevisionNotFoundError>()(
  "LibraryRevisionNotFoundError",
  {
    packageId: LibraryPackageId,
    revisionId: LibraryRevisionId,
  },
) {
  override get message(): string {
    return `Library package '${this.packageId}' has no revision ${this.revisionId}.`;
  }
}

export class LibraryComponentNotFoundError extends Schema.TaggedError<LibraryComponentNotFoundError>()(
  "LibraryComponentNotFoundError",
  {
    packageId: LibraryPackageId,
    revisionId: LibraryRevisionId,
    componentId: LibraryComponentId,
  },
) {
  override get message(): string {
    return `Library package '${this.packageId}' revision ${this.revisionId} has no component '${this.componentId}'.`;
  }
}

/** The path is not, byte for byte, a file in the revision's verified file table. */
export class LibraryRevisionFileNotFoundError extends Schema.TaggedError<LibraryRevisionFileNotFoundError>()(
  "LibraryRevisionFileNotFoundError",
  {
    packageId: LibraryPackageId,
    revisionId: LibraryRevisionId,
    path: Schema.String,
  },
) {
  override get message(): string {
    return `Library revision ${this.revisionId} of '${this.packageId}' has no file '${this.path}'.`;
  }
}

export class LibraryRevisionCorruptError extends Schema.TaggedError<LibraryRevisionCorruptError>()(
  "LibraryRevisionCorruptError",
  {
    packageId: LibraryPackageId,
    revisionId: LibraryRevisionId,
    reason: Schema.Literals(["record", "digest", "blob"]),
    entryPath: Schema.optionalKey(Schema.String),
  },
) {
  override get message(): string {
    return `Library revision ${this.revisionId} of '${this.packageId}' failed verification: ${this.reason}.`;
  }
}

export class LibrarySelectionStaleError extends Schema.TaggedError<LibrarySelectionStaleError>()(
  "LibrarySelectionStaleError",
  {
    projectId: ProjectId,
    expectedGeneration: NonNegativeInt,
    actualGeneration: NonNegativeInt,
  },
) {
  override get message(): string {
    return "The project's library selection changed since it was previewed.";
  }
}

export class LibrarySelectionConflictError extends Schema.TaggedError<LibrarySelectionConflictError>()(
  "LibrarySelectionConflictError",
  {
    projectId: ProjectId,
    conflicts: Schema.Array(LibrarySelectionConflict),
    blockedMcp: Schema.optionalKey(Schema.Array(LibraryBlockedMcpComponent)),
    selectionSource: Schema.optionalKey(Schema.Literals(["repository", "environment"])),
  },
) {
  override get message(): string {
    const blocked = this.blockedMcp?.length ?? 0;
    if (blocked > 0 && this.conflicts.length === 0) {
      return `The library selection has ${blocked} blocked MCP server component(s).`;
    }
    if (blocked > 0) {
      return `The library selection has ${this.conflicts.length} unresolved conflict(s) and ${blocked} blocked MCP server component(s).`;
    }
    return `The library selection has ${this.conflicts.length} unresolved conflict(s).`;
  }
}

/** A checkout's `t3.json` library declaration or its tracked lock cannot be used as written. */
export class LibraryRepositoryLockError extends Schema.TaggedError<LibraryRepositoryLockError>()(
  "LibraryRepositoryLockError",
  {
    reason: Schema.Literals([
      "declaration-invalid",
      "not-declared",
      "lock-missing",
      "lock-invalid",
      /** The lock's digest does not cover its contents: it was edited by hand or damaged. */
      "lock-tampered",
      /** The declaration changed after the lock was written. */
      "lock-stale",
      /** Local revisions resolve the declaration to a different lock. */
      "lock-mismatch",
      "lock-unsafe-path",
      "generation-stale",
      /** t3.json declares a selection other than the one the writer was asked to lock. */
      "declaration-changed",
      "write-in-progress",
    ]),
    actualGeneration: Schema.optional(NonNegativeInt),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `The repository library lock cannot be used: ${this.reason}.`;
  }
}

export class LibraryStorageError extends Schema.TaggedError<LibraryStorageError>()(
  "LibraryStorageError",
  {
    operation: Schema.Literals(["read", "write", "list", "create-directory"]),
    path: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Library storage ${this.operation} failed for '${this.path}'.`;
  }
}

export type LibraryScanError =
  | LibrarySourceInvalidError
  | LibraryUnsafeEntryError
  | LibrarySourceLimitError
  | LibrarySensitiveFileError
  | LibraryManifestInvalidError
  | LibrarySourceReadError;
