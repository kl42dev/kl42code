import * as Schema from "effect/Schema";
import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

// Portable records (package revisions, component references, selection entries) keep the same
// identity on every environment and may later travel over environment links or to a registry.
// Environment-local bindings (source paths, import times, project IDs, credentials) never enter
// a portable record.

export const LIBRARY_PACKAGE_MANIFEST_FILE = "t3-package.json";

const SLUG_PATTERN = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/;

const WINDOWS_RESERVED_SEGMENT = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\..*)?$/i;
const UNSAFE_SEGMENT_CHARACTER = /[\u0000-\u001f\u007f\\:*?"<>|]/;

/** UTF-8 length of a string, or -1 when it holds a lone surrogate no filesystem can store. */
function utf8ByteLength(value: string, maximum: number): number {
  let bytes = 0;
  for (const character of value) {
    const codePoint = character.codePointAt(0)!;
    if (codePoint >= 0xd800 && codePoint <= 0xdfff) return -1;
    bytes += codePoint < 0x80 ? 1 : codePoint < 0x800 ? 2 : codePoint < 0x10000 ? 3 : 4;
    if (bytes > maximum) return -1;
  }
  return bytes;
}

/**
 * A segment that every supported filesystem stores as written and no shell or path API
 * reinterprets. Linux caps a name at 255 bytes, so the bound is UTF-8 bytes, not code units.
 */
export function isPortablePathSegment(segment: string): boolean {
  const bytes = utf8ByteLength(segment, 255);
  return (
    bytes > 0 &&
    bytes <= 255 &&
    segment !== "." &&
    segment !== ".." &&
    segment === segment.normalize("NFC") &&
    !UNSAFE_SEGMENT_CHARACTER.test(segment) &&
    !segment.endsWith(" ") &&
    !segment.endsWith(".") &&
    !WINDOWS_RESERVED_SEGMENT.test(segment)
  );
}

/** A normalized, relative, forward-slash package path that stays inside the package root. */
export function isPortablePackagePath(value: string): boolean {
  const bytes = utf8ByteLength(value, 1024);
  return bytes > 0 && bytes <= 1024 && value.split("/").every(isPortablePathSegment);
}

// IDs name library storage directories and, after projection, native harness folders.
const portableIdentifier = Schema.makeFilter(isPortablePathSegment, {
  expected: "an identifier usable as a directory name on every supported filesystem",
});

export const LibraryPackageId = Schema.String.check(
  Schema.isMaxLength(128),
  Schema.isPattern(SLUG_PATTERN),
  portableIdentifier,
).pipe(Schema.brand("LibraryPackageId"));
export type LibraryPackageId = typeof LibraryPackageId.Type;

export const LibraryComponentId = Schema.String.check(
  Schema.isMaxLength(128),
  Schema.isPattern(SLUG_PATTERN),
  portableIdentifier,
).pipe(Schema.brand("LibraryComponentId"));
export type LibraryComponentId = typeof LibraryComponentId.Type;

const SHA256_PATTERN = /^sha256:[0-9a-f]{64}$/;

/** Digest of a package revision's full file tree; the revision's identity. */
export const LibraryRevisionId = Schema.String.check(Schema.isPattern(SHA256_PATTERN)).pipe(
  Schema.brand("LibraryRevisionId"),
);
export type LibraryRevisionId = typeof LibraryRevisionId.Type;

export const LibraryContentDigest = Schema.String.check(Schema.isPattern(SHA256_PATTERN));
export type LibraryContentDigest = typeof LibraryContentDigest.Type;

export const LibrarySecretName = Schema.String.check(
  Schema.isMaxLength(128),
  Schema.isPattern(/^[A-Z][A-Z0-9_]*$/),
);

export const LibraryPackagePath = Schema.String.check(
  Schema.makeFilter(isPortablePackagePath, {
    expected: "a relative package path without traversal or unsafe characters",
  }),
);
export type LibraryPackagePath = typeof LibraryPackagePath.Type;

export const LibraryComponentKind = Schema.Literals([
  "skill",
  "agent",
  "mcp-server",
  "hook",
  "support",
]);
export type LibraryComponentKind = typeof LibraryComponentKind.Type;

const ShortText = TrimmedNonEmptyString.check(Schema.isMaxLength(256));
const LongText = TrimmedNonEmptyString.check(Schema.isMaxLength(4096));

export const LibraryComponentRequirements = Schema.Struct({
  /** Portable credential names. Values are bound per environment and never stored in a package. */
  secrets: Schema.optionalKey(Schema.Array(LibrarySecretName).check(Schema.isMaxLength(64))),
});

export const LibraryManifestComponent = Schema.Struct({
  id: LibraryComponentId,
  kind: LibraryComponentKind,
  path: LibraryPackagePath,
  /** Name the component is exposed under; defaults to its id. */
  name: Schema.optionalKey(ShortText),
  description: Schema.optionalKey(LongText),
  dependsOn: Schema.optionalKey(Schema.Array(LibraryComponentId).check(Schema.isMaxLength(256))),
  requires: Schema.optionalKey(LibraryComponentRequirements),
});
export type LibraryManifestComponent = typeof LibraryManifestComponent.Type;

/** The `t3-package.json` file a package author ships at the package root. */
export const LibraryPackageManifest = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  packageId: LibraryPackageId,
  name: Schema.optionalKey(ShortText),
  /** Human label such as an upstream tag; never the revision identity. */
  version: Schema.optionalKey(ShortText),
  description: Schema.optionalKey(LongText),
  license: Schema.optionalKey(ShortText),
  components: Schema.Array(LibraryManifestComponent).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(1024),
  ),
});
export type LibraryPackageManifest = typeof LibraryPackageManifest.Type;

export const LibraryRevisionFile = Schema.Struct({
  path: LibraryPackagePath,
  size: NonNegativeInt,
  executable: Schema.Boolean,
  sha256: LibraryContentDigest,
});
export type LibraryRevisionFile = typeof LibraryRevisionFile.Type;

/** Directory nesting the local scan reads; a stored tree never goes deeper. */
export const LIBRARY_MAX_DIRECTORY_DEPTH = 32;

export type LibraryFileNamespaceProblem = {
  readonly reason: "duplicate-path" | "path-collision" | "too-deep";
  readonly path: string;
};

/**
 * The namespace a stored tree must fit on a case-insensitive volume: no path repeats or folds onto
 * another, each directory has one spelling and is never also a file, and nesting stays in bounds.
 */
export function checkLibraryFileNamespace(
  files: ReadonlyArray<Pick<LibraryRevisionFile, "path">>,
): LibraryFileNamespaceProblem | null {
  const entries = new Map<string, { readonly path: string; readonly directory: boolean }>();
  for (const file of files) {
    let depth = 0;
    for (
      let slash = file.path.indexOf("/");
      slash !== -1;
      slash = file.path.indexOf("/", slash + 1)
    ) {
      depth += 1;
      if (depth > LIBRARY_MAX_DIRECTORY_DEPTH) return { reason: "too-deep", path: file.path };
      const parent = file.path.slice(0, slash);
      const key = parent.toLowerCase();
      const previous = entries.get(key);
      if (previous && (!previous.directory || previous.path !== parent)) {
        return { reason: "path-collision", path: file.path };
      }
      if (!previous) entries.set(key, { path: parent, directory: true });
    }
    const key = file.path.toLowerCase();
    const previous = entries.get(key);
    if (previous) {
      return {
        reason:
          previous.directory || previous.path !== file.path ? "path-collision" : "duplicate-path",
        path: file.path,
      };
    }
    entries.set(key, { path: file.path, directory: false });
  }
  return null;
}

const SENSITIVE_FILE_NAME_PATTERNS = [
  /^\.env$/,
  /^\.env\.(?!example$|sample$|template$).+$/,
  /\.(?:pem|key|p12|pfx)$/,
  /^id_(?:rsa|dsa|ecdsa|ed25519)$/,
  /^\.(?:netrc|npmrc|pypirc)$/,
];

/** File names the local scan refuses to read. Case-insensitive volumes serve `.ENV` as `.env`. */
export function isLibrarySensitiveFileName(name: string): boolean {
  const folded = name.toLowerCase();
  return SENSITIVE_FILE_NAME_PATTERNS.some((pattern) => pattern.test(folded));
}

export type LibraryManifestComponentProblem = {
  readonly reason:
    | "duplicate-component"
    | "unknown-dependency"
    | "missing-path"
    | "skill-without-skill-file";
  readonly componentId: string;
  readonly componentPath: string;
};

/** Component rules a manifest must meet against its file paths before it becomes a revision. */
export function checkLibraryManifestComponents(
  manifest: LibraryPackageManifest,
  paths: ReadonlyArray<string>,
): LibraryManifestComponentProblem | null {
  const problem = (
    reason: LibraryManifestComponentProblem["reason"],
    component: LibraryManifestComponent,
  ) => ({ reason, componentId: component.id, componentPath: component.path });
  const ids = new Set<string>();
  for (const component of manifest.components) {
    if (ids.has(component.id)) return problem("duplicate-component", component);
    ids.add(component.id);
  }
  const present = new Set(paths);
  const directories = new Set<string>();
  for (const path of present) {
    let end = path.length;
    while (end > 0) {
      const slash = path.lastIndexOf("/", end - 1);
      if (slash < 0) break;
      const directory = path.slice(0, slash);
      if (directories.has(directory)) break;
      directories.add(directory);
      end = slash;
    }
  }
  for (const component of manifest.components) {
    if ((component.dependsOn ?? []).some((dependency) => !ids.has(dependency))) {
      return problem("unknown-dependency", component);
    }
    if (!present.has(component.path) && !directories.has(component.path)) {
      return problem("missing-path", component);
    }
    if (component.kind === "skill" && !present.has(`${component.path}/SKILL.md`)) {
      return problem("skill-without-skill-file", component);
    }
  }
  return null;
}

export const LibraryResolvedComponent = Schema.Struct({
  id: LibraryComponentId,
  kind: LibraryComponentKind,
  path: LibraryPackagePath,
  exposedName: ShortText,
  /** The component and its transitive dependencies, sorted. */
  closure: Schema.Array(LibraryComponentId),
  /**
   * Digest of each closure member's definition (kind, path, name, edges, secret names) and files.
   * Equal digests mean the component behaves identically whichever revision supplies it.
   */
  digest: LibraryContentDigest,
  requiredSecrets: Schema.Array(LibrarySecretName),
});
export type LibraryResolvedComponent = typeof LibraryResolvedComponent.Type;

/**
 * Immutable, portable description of one package revision. Its bytes are deterministic, and its
 * revisionId can be recomputed from `files` alone, so a receiver can verify it before storing.
 */
export const LibraryPackageRevision = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  packageId: LibraryPackageId,
  revisionId: LibraryRevisionId,
  manifest: LibraryPackageManifest,
  files: Schema.Array(LibraryRevisionFile),
  components: Schema.Array(LibraryResolvedComponent),
});
export type LibraryPackageRevision = typeof LibraryPackageRevision.Type;

const GITHUB_REF_SEGMENT = /^(?!\.)(?!.*\.lock$)(?!.*\.\.)[A-Za-z0-9._+@-]+$/;

/** A git ref name as a GitHub tree URL spells it; a subset of git's rules without escapes. */
export function isGithubRefName(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 255 &&
    value.split("/").every((segment) => GITHUB_REF_SEGMENT.test(segment))
  );
}

/**
 * An exact public GitHub subtree. `ref` is what the user named; `commit` is what it resolved to
 * when inspected. Carries no credentials and is safe to show.
 */
export const LibraryGithubSource = Schema.Struct({
  kind: Schema.Literal("github"),
  owner: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/)),
  repo: Schema.String.check(
    Schema.isPattern(/^(?!\.\.?$)[A-Za-z0-9._-]{1,100}$/),
    Schema.makeFilter((value: string) => !value.toLowerCase().endsWith(".git"), {
      expected: "a repository name without the .git suffix",
    }),
  ),
  ref: Schema.String.check(Schema.makeFilter(isGithubRefName, { expected: "a git ref name" })),
  commit: Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/)),
  /** Subtree inside the repository; empty for the repository root. */
  path: Schema.String.check(
    Schema.makeFilter((value: string) => value === "" || isPortablePackagePath(value), {
      expected: "an empty or relative repository path",
    }),
  ),
  /** `claude-distribution` marks an author's Claude Code build of a package, chosen explicitly. */
  layout: Schema.Literals(["package", "claude-distribution"]),
});
export type LibraryGithubSource = typeof LibraryGithubSource.Type;

/** Environment-local provenance of a revision. Not transferable. */
export const LibraryRevisionLocalState = Schema.Struct({
  revisionId: LibraryRevisionId,
  source: Schema.Union([
    Schema.Struct({
      kind: Schema.Literal("directory"),
      path: Schema.String,
    }),
    Schema.Struct({ kind: Schema.Literal("portable") }),
    LibraryGithubSource,
  ]),
  importedAt: IsoDateTime,
});
export type LibraryRevisionLocalState = typeof LibraryRevisionLocalState.Type;

export const LibraryRevisionSummary = Schema.Struct({
  packageId: LibraryPackageId,
  revisionId: LibraryRevisionId,
  version: Schema.NullOr(Schema.String),
  name: Schema.NullOr(Schema.String),
  componentCount: NonNegativeInt,
  fileCount: NonNegativeInt,
  totalBytes: NonNegativeInt,
  /** Null when the local provenance record is missing. */
  importedAt: Schema.NullOr(IsoDateTime),
});
export type LibraryRevisionSummary = typeof LibraryRevisionSummary.Type;

export const LibraryPackageSummary = Schema.Struct({
  packageId: LibraryPackageId,
  revisions: Schema.Array(LibraryRevisionSummary),
});
export type LibraryPackageSummary = typeof LibraryPackageSummary.Type;

export const LibrarySourceInspection = Schema.Struct({
  sourcePath: Schema.String,
  revision: LibraryPackageRevision,
  totalBytes: NonNegativeInt,
  /** Entries skipped by fixed rule (VCS metadata, OS litter), as package paths. */
  excluded: Schema.Array(Schema.String),
  alreadyImported: Schema.Boolean,
  /** Other stored revisions of the same package carrying the same version label. */
  sameVersionRevisions: Schema.Array(LibraryRevisionId),
});
export type LibrarySourceInspection = typeof LibrarySourceInspection.Type;

export const LibraryIngestResult = Schema.Struct({
  revision: LibraryRevisionSummary,
  created: Schema.Boolean,
  /** Files restored in an existing revision, or repaired shared blobs used by a new revision. */
  repairedPaths: Schema.Array(LibraryPackagePath),
  sameVersionRevisions: Schema.Array(LibraryRevisionId),
});
export type LibraryIngestResult = typeof LibraryIngestResult.Type;

/** Portable selection intent: an exact revision and either the whole package or named components. */
export const LibrarySelectionEntry = Schema.Struct({
  packageId: LibraryPackageId,
  revisionId: LibraryRevisionId,
  /** Omitted selects every component of the revision. */
  componentIds: Schema.optionalKey(
    Schema.Array(LibraryComponentId).check(Schema.isMinLength(1), Schema.isMaxLength(1024)),
  ),
});
export type LibrarySelectionEntry = typeof LibrarySelectionEntry.Type;

export const LibraryLockedComponent = Schema.Struct({
  packageId: LibraryPackageId,
  revisionId: LibraryRevisionId,
  componentId: LibraryComponentId,
  kind: LibraryComponentKind,
  exposedName: Schema.String,
  digest: LibraryContentDigest,
  via: Schema.Literals(["selected", "dependency"]),
});
export type LibraryLockedComponent = typeof LibraryLockedComponent.Type;

export const LibrarySelectionConflict = Schema.Union([
  Schema.TaggedStruct("ComponentVersionConflict", {
    packageId: LibraryPackageId,
    componentId: LibraryComponentId,
    revisionIds: Schema.Array(LibraryRevisionId),
  }),
  Schema.TaggedStruct("ExposedNameCollision", {
    kind: LibraryComponentKind,
    exposedName: Schema.String,
    components: Schema.Array(
      Schema.Struct({ packageId: LibraryPackageId, componentId: LibraryComponentId }),
    ),
  }),
]);
export type LibrarySelectionConflict = typeof LibrarySelectionConflict.Type;

/** A project's staged library selection and its resolved lock. Keyed by the local project ID. */
export const LibraryProjectSelection = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  projectId: ProjectId,
  /** Increments on every applied change; 0 means nothing has been selected yet. */
  generation: NonNegativeInt,
  entries: Schema.Array(LibrarySelectionEntry),
  locked: Schema.Array(LibraryLockedComponent),
  updatedAt: Schema.NullOr(IsoDateTime),
});
export type LibraryProjectSelection = typeof LibraryProjectSelection.Type;

export const LibraryLockChange = Schema.Struct({
  packageId: LibraryPackageId,
  componentId: LibraryComponentId,
  change: Schema.Literals(["added", "removed", "changed"]),
  fromRevisionId: Schema.NullOr(LibraryRevisionId),
  toRevisionId: Schema.NullOr(LibraryRevisionId),
});
export type LibraryLockChange = typeof LibraryLockChange.Type;

export const LibrarySelectionPreview = Schema.Struct({
  projectId: ProjectId,
  baseGeneration: NonNegativeInt,
  locked: Schema.Array(LibraryLockedComponent),
  changes: Schema.Array(LibraryLockChange),
  conflicts: Schema.Array(LibrarySelectionConflict),
});
export type LibrarySelectionPreview = typeof LibrarySelectionPreview.Type;

/** Tracked lock beside `t3.json`; it reproduces the file's `library.selection` from local revisions. */
export const LIBRARY_REPOSITORY_LOCK_FILE = "t3.library.lock.json";

/** The `library` key of a repository's `t3.json`: a source-controlled desired selection. */
export const LibraryRepositoryDeclaration = Schema.Struct({
  selection: Schema.Array(LibrarySelectionEntry)
    .annotate({
      description:
        "Exact package revisions (and optionally components) agents in this checkout use, in place of the project selection saved in T3 Code. Requires a current t3.library.lock.json and the revisions in the environment's library; nothing is downloaded. Remove the key to use the saved selection.",
    })
    .check(Schema.isMaxLength(1024)),
}).annotate({
  description: "Library packages this repository's checkouts use.",
});
export type LibraryRepositoryDeclaration = typeof LibraryRepositoryDeclaration.Type;

/**
 * Portable, tracked lock for a repository declaration: no project IDs, paths, times or secrets.
 * `digest` covers every other field; `selectionDigest` ties it to the declared entries.
 */
export const LibraryRepositoryLock = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  /** Increments each time the lock is written; a write names the generation it replaces. */
  generation: PositiveInt,
  selectionDigest: LibraryContentDigest,
  locked: Schema.Array(LibraryLockedComponent),
  digest: LibraryContentDigest,
});
export type LibraryRepositoryLock = typeof LibraryRepositoryLock.Type;
