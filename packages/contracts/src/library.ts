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

export const LibraryBlockedMcpReason = Schema.Literals([
  "broker-required",
  "definition-missing",
  "definition-too-large",
  "definition-invalid",
]);
export type LibraryBlockedMcpReason = typeof LibraryBlockedMcpReason.Type;

export const LibraryBlockedMcpComponent = Schema.Struct({
  packageId: LibraryPackageId,
  revisionId: LibraryRevisionId,
  componentId: LibraryComponentId,
  reason: Schema.optionalKey(LibraryBlockedMcpReason),
});
export type LibraryBlockedMcpComponent = typeof LibraryBlockedMcpComponent.Type;

export const LibraryMcpDefinitionKind = Schema.Literals([
  "legacy-stdio",
  "broker-http",
  "broker-stdio",
  "invalid",
]);
export type LibraryMcpDefinitionKind = typeof LibraryMcpDefinitionKind.Type;

export const LibraryMcpComponentMetadata = Schema.Struct({
  componentId: LibraryComponentId,
  kind: LibraryMcpDefinitionKind,
});
export type LibraryMcpComponentMetadata = typeof LibraryMcpComponentMetadata.Type;

export const LibrarySelectionPreview = Schema.Struct({
  projectId: ProjectId,
  baseGeneration: NonNegativeInt,
  locked: Schema.Array(LibraryLockedComponent),
  changes: Schema.Array(LibraryLockChange),
  conflicts: Schema.Array(LibrarySelectionConflict),
  blockedMcp: Schema.optionalKey(Schema.Array(LibraryBlockedMcpComponent)),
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

export const LIBRARY_MCP_DEFINITION_FILE = "t3-mcp.json";
export const LIBRARY_MCP_DEFINITION_MAX_BYTES = 64 * 1024;
export const LIBRARY_BROKER_MCP_URL_MAX_BYTES = 2048;
export const LIBRARY_BROKER_MCP_MAX_HEADERS = 8;
export const LIBRARY_BROKER_MCP_MAX_ARGS = 64;
export const LIBRARY_BROKER_MCP_ARG_MAX_BYTES = 1024;

const MCP_CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f-\u009f]/;
const MCP_URL_DISALLOWED_CHAR_PATTERN = /[\u0000-\u0020\u007f-\u009f\\?#]/;
const BROKER_STDIO_COMMAND_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const BROKER_MCP_HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9a-z]{1,64}$/;
const PERCENT_HEX_PATTERN = /^[0-9A-Fa-f]{2}$/;
const DNS_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const IPV4_CANONICAL_PATTERN =
  /^(?:(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])\.){3}(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])$/;
const RAW_PORT_PATTERN = /^[0-9]+$/;
const MAX_UNAMBIGUOUS_JSON_DEPTH = 32;

const compareLibraryCodeUnits = (left: string, right: string) =>
  left < right ? -1 : left > right ? 1 : 0;

const FORBIDDEN_BROKER_MCP_HEADERS: ReadonlySet<string> = new Set([
  "accept",
  "connection",
  "content-length",
  "content-type",
  "cookie",
  "host",
  "keep-alive",
  "origin",
  "proxy-authorization",
  "proxy-connection",
  "set-cookie",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);
const FORBIDDEN_BROKER_MCP_HEADER_PREFIXES = ["mcp-", "proxy-", "sec-"] as const;

export function isForbiddenBrokerMcpHeader(name: string): boolean {
  const folded = name.toLowerCase();
  return (
    FORBIDDEN_BROKER_MCP_HEADERS.has(folded) ||
    FORBIDDEN_BROKER_MCP_HEADER_PREFIXES.some((prefix) => folded.startsWith(prefix))
  );
}

export function isValidBrokerMcpHeaderName(name: string): boolean {
  return BROKER_MCP_HEADER_NAME_PATTERN.test(name) && !isForbiddenBrokerMcpHeader(name);
}

export type CanonicalBrokerMcpHttpUrl = {
  readonly href: string;
  readonly origin: string;
  readonly hostname: string;
  readonly port: number;
  readonly pathname: string;
};

export type BrokerMcpHttpUrlValidation =
  | { readonly ok: true; readonly url: CanonicalBrokerMcpHttpUrl }
  | {
      readonly ok: false;
      readonly reason:
        | "length"
        | "syntax"
        | "scheme"
        | "userinfo"
        | "query-or-fragment"
        | "control-or-delimiter"
        | "port"
        | "path"
        | "non-canonical";
    };

function hasUnsafePathSegments(pathname: string): boolean {
  if (!pathname.startsWith("/") || pathname.includes("//")) return true;
  for (let index = 0; index < pathname.length; index += 1) {
    if (pathname.charCodeAt(index) === 0x25) {
      if (!PERCENT_HEX_PATTERN.test(pathname.slice(index + 1, index + 3))) return true;
    }
  }
  const segments = pathname.split("/").slice(1);
  for (const segment of segments) {
    if (segment === "." || segment === "..") return true;
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return true;
    }
    if (
      decoded === "." ||
      decoded === ".." ||
      decoded.includes("/") ||
      decoded.includes("\\") ||
      MCP_CONTROL_CHAR_PATTERN.test(decoded)
    ) {
      return true;
    }
  }
  return false;
}

function hasValidRawAuthority(rawAuthority: string): boolean {
  if (rawAuthority.length === 0 || rawAuthority.includes("@")) return false;
  if (rawAuthority.startsWith("[")) {
    const closeIndex = rawAuthority.indexOf("]");
    if (closeIndex <= 1) return false;
    const rest = rawAuthority.slice(closeIndex + 1);
    if (rest.length === 0) return true;
    if (!rest.startsWith(":")) return false;
    const portText = rest.slice(1);
    if (!RAW_PORT_PATTERN.test(portText)) return false;
    const port = Number(portText);
    return port >= 1 && port <= 65535;
  }
  if (rawAuthority.includes("[") || rawAuthority.includes("]")) return false;
  const colonIndex = rawAuthority.indexOf(":");
  if (colonIndex === -1) return true;
  if (rawAuthority.indexOf(":", colonIndex + 1) !== -1) return false;
  const hostText = rawAuthority.slice(0, colonIndex);
  const portText = rawAuthority.slice(colonIndex + 1);
  if (hostText.length === 0 || !RAW_PORT_PATTERN.test(portText)) return false;
  const port = Number(portText);
  return port >= 1 && port <= 65535;
}

function isValidBrokerMcpHostname(hostname: string): boolean {
  if (hostname.startsWith("[") && hostname.endsWith("]")) {
    return hostname.length > 2;
  }
  if (IPV4_CANONICAL_PATTERN.test(hostname)) {
    return true;
  }
  const base = hostname.endsWith(".") ? hostname.slice(0, -1) : hostname;
  if (base.length === 0 || base.length > 253) return false;
  return base.split(".").every((label) => DNS_LABEL_PATTERN.test(label));
}

/**
 * Single authoring/admission URL rule for broker HTTP MCP definitions: HTTPS only, DNS name or IP
 * literal on any valid port (1..65535), explicit normalized path, exact WHATWG canonical bytes,
 * no userinfo, query, fragment, backslashes, control characters, or dot/encoded-slash segments.
 * Egress policy is enforced separately at broker connect time.
 */
export function validateBrokerMcpHttpUrl(input: string): BrokerMcpHttpUrlValidation {
  const bytes = utf8ByteLength(input, LIBRARY_BROKER_MCP_URL_MAX_BYTES);
  if (bytes <= 0 || bytes > LIBRARY_BROKER_MCP_URL_MAX_BYTES) {
    return { ok: false, reason: "length" };
  }
  if (input.includes("?") || input.includes("#")) {
    return { ok: false, reason: "query-or-fragment" };
  }
  if (MCP_URL_DISALLOWED_CHAR_PATTERN.test(input)) {
    return { ok: false, reason: "control-or-delimiter" };
  }
  const schemeEnd = input.indexOf("://");
  if (schemeEnd !== 5 || input.slice(0, 5) !== "https") {
    return { ok: false, reason: "scheme" };
  }
  const authorityEnd = input.indexOf("/", schemeEnd + 3);
  if (authorityEnd === -1) {
    return { ok: false, reason: "non-canonical" };
  }
  const rawAuthority = input.slice(schemeEnd + 3, authorityEnd);
  if (rawAuthority.includes("@")) {
    return { ok: false, reason: "userinfo" };
  }
  if (!hasValidRawAuthority(rawAuthority)) {
    return { ok: false, reason: "syntax" };
  }
  let parsed: URL;
  try {
    parsed = new URL(input);
  } catch {
    return { ok: false, reason: "syntax" };
  }
  if (parsed.protocol !== "https:") return { ok: false, reason: "scheme" };
  if (parsed.username !== "" || parsed.password !== "") return { ok: false, reason: "userinfo" };
  if (parsed.search !== "" || parsed.hash !== "") {
    return { ok: false, reason: "query-or-fragment" };
  }
  if (!isValidBrokerMcpHostname(parsed.hostname)) return { ok: false, reason: "syntax" };
  const port = parsed.port === "" ? 443 : Number(parsed.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { ok: false, reason: "port" };
  }
  if (hasUnsafePathSegments(parsed.pathname)) {
    return { ok: false, reason: "path" };
  }
  if (parsed.href !== input) {
    return { ok: false, reason: "non-canonical" };
  }
  return {
    ok: true,
    url: {
      href: parsed.href,
      origin: parsed.origin,
      hostname: parsed.hostname,
      port,
      pathname: parsed.pathname,
    },
  };
}

/**
 * UI-side normalizer: rejects control characters before trimming outer ASCII spaces, validates raw
 * authority structure before `new URL`, lowercases scheme/host, punycode-encodes IDN hosts,
 * compresses IPv6, strips default `:443`, and appends root `/`, without ever silently repairing
 * malformed authorities, queries, fragments, userinfo, backslashes, or dot segments.
 */
export function normalizeBrokerMcpHttpUrl(raw: string): string | null {
  if (MCP_CONTROL_CHAR_PATTERN.test(raw)) return null;
  const trimmed = raw.replace(/^ +| +$/g, "");
  const bytes = utf8ByteLength(trimmed, LIBRARY_BROKER_MCP_URL_MAX_BYTES);
  if (bytes <= 0 || bytes > LIBRARY_BROKER_MCP_URL_MAX_BYTES) return null;
  if (MCP_URL_DISALLOWED_CHAR_PATTERN.test(trimmed)) return null;
  const schemeEnd = trimmed.indexOf("://");
  if (schemeEnd !== 5 || trimmed.slice(0, 5).toLowerCase() !== "https") return null;
  const authorityStart = schemeEnd + 3;
  const pathStart = trimmed.indexOf("/", authorityStart);
  const rawAuthority =
    pathStart === -1 ? trimmed.slice(authorityStart) : trimmed.slice(authorityStart, pathStart);
  if (!hasValidRawAuthority(rawAuthority)) return null;
  if (pathStart !== -1 && hasUnsafePathSegments(trimmed.slice(pathStart))) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  const checked = validateBrokerMcpHttpUrl(parsed.href);
  return checked.ok ? checked.url.href : null;
}

function isValidBrokerMcpArg(value: string): boolean {
  const bytes = utf8ByteLength(value, LIBRARY_BROKER_MCP_ARG_MAX_BYTES);
  return (
    bytes >= 0 &&
    bytes <= LIBRARY_BROKER_MCP_ARG_MAX_BYTES &&
    !MCP_CONTROL_CHAR_PATTERN.test(value) &&
    !value.includes("${")
  );
}

export const LibraryMcpEnvName = Schema.String.check(Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]*$/));

/** Exact base legacy stdio MCP definition; kept unchanged for existing packages. */
export const LegacyLibraryMcpDefinition = Schema.Struct({
  type: Schema.optionalKey(Schema.Literal("stdio")),
  command: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)),
  args: Schema.optionalKey(Schema.Array(Schema.String).check(Schema.isMaxLength(256))),
  env: Schema.optionalKey(
    Schema.Record(
      LibraryMcpEnvName,
      Schema.Union([Schema.String, Schema.Struct({ secret: LibrarySecretName })]),
    ),
  ),
});
export type LegacyLibraryMcpDefinition = typeof LegacyLibraryMcpDefinition.Type;

export const BrokerMcpHttpUrl = Schema.String.check(
  Schema.makeFilter((value: string) => validateBrokerMcpHttpUrl(value).ok, {
    expected: "a canonical HTTPS URL with an explicit normalized path and no query or fragment",
  }),
);
export type BrokerMcpHttpUrl = typeof BrokerMcpHttpUrl.Type;

export const BrokerMcpHeaderName = Schema.String.check(
  Schema.makeFilter(isValidBrokerMcpHeaderName, {
    expected:
      "a lowercase ASCII HTTP header token name (1-64 bytes) outside reserved transport headers",
  }),
);
export type BrokerMcpHeaderName = typeof BrokerMcpHeaderName.Type;

export const BrokerMcpSecretSlot = Schema.Struct({
  secret: LibrarySecretName,
});
export type BrokerMcpSecretSlot = typeof BrokerMcpSecretSlot.Type;

export const BrokerMcpSecretHeaders = Schema.Record(BrokerMcpHeaderName, BrokerMcpSecretSlot).check(
  Schema.makeFilter(
    (headers: Readonly<Record<string, BrokerMcpSecretSlot>>) => {
      const keys = Object.keys(headers);
      if (keys.length < 1 || keys.length > LIBRARY_BROKER_MCP_MAX_HEADERS) return false;
      const folded = new Set<string>();
      for (const key of keys) {
        const lower = key.toLowerCase();
        if (folded.has(lower)) return false;
        folded.add(lower);
      }
      return true;
    },
    {
      expected: "1 to 8 distinct lowercase HTTP header slot bindings",
    },
  ),
);
export type BrokerMcpSecretHeaders = typeof BrokerMcpSecretHeaders.Type;

export const BrokerHttpNoAuthMcpDefinition = Schema.Struct({
  type: Schema.Literal("http"),
  url: BrokerMcpHttpUrl,
  auth: Schema.Literal("none"),
});
export const BrokerHttpSecretMcpDefinition = Schema.Struct({
  type: Schema.Literal("http"),
  url: BrokerMcpHttpUrl,
  auth: Schema.Literal("secret"),
  headers: BrokerMcpSecretHeaders,
});
export const BrokerHttpMcpDefinition = Schema.Union([
  BrokerHttpNoAuthMcpDefinition,
  BrokerHttpSecretMcpDefinition,
]);
export type BrokerHttpMcpDefinition = typeof BrokerHttpMcpDefinition.Type;

export const BrokerMcpArg = Schema.String.check(
  Schema.makeFilter(isValidBrokerMcpArg, {
    expected: "an argument of at most 1,024 UTF-8 bytes without control characters or templates",
  }),
);

export const BrokerStdioMcpDefinition = Schema.Struct({
  type: Schema.Literal("stdio"),
  activation: Schema.Literal("broker"),
  command: Schema.String.check(Schema.isPattern(BROKER_STDIO_COMMAND_PATTERN)),
  args: Schema.optionalKey(
    Schema.Array(BrokerMcpArg).check(Schema.isMaxLength(LIBRARY_BROKER_MCP_MAX_ARGS)),
  ),
});
export type BrokerStdioMcpDefinition = typeof BrokerStdioMcpDefinition.Type;

export const BrokerMcpDefinition = Schema.Union([
  BrokerHttpMcpDefinition,
  BrokerStdioMcpDefinition,
]);
export type BrokerMcpDefinition = typeof BrokerMcpDefinition.Type;

export type UnambiguousJsonResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly reason: "syntax" | "duplicate-key" | "depth" };

/**
 * RFC 8259 JSON parser that rejects duplicate object keys (including escaped spellings of the same
 * key) and excessive nesting, and defines own properties safely so `__proto__` stays a normal key.
 */
export function parseUnambiguousJson(text: string): UnambiguousJsonResult {
  let index = 0;
  const length = text.length;
  const skipWs = () => {
    while (index < length) {
      const code = text.charCodeAt(index);
      if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) index += 1;
      else break;
    }
  };
  const parseString = (): string | null => {
    if (text.charCodeAt(index) !== 0x22) return null;
    const start = index;
    index += 1;
    while (index < length) {
      const code = text.charCodeAt(index);
      if (code === 0x22) {
        index += 1;
        try {
          return JSON.parse(text.slice(start, index)) as string;
        } catch {
          return null;
        }
      }
      if (code === 0x5c) {
        index += 2;
        if (index > length) return null;
        continue;
      }
      if (code < 0x20) return null;
      index += 1;
    }
    return null;
  };
  const parseValue = (depth: number): UnambiguousJsonResult => {
    if (depth > MAX_UNAMBIGUOUS_JSON_DEPTH) return { ok: false, reason: "depth" };
    skipWs();
    if (index >= length) return { ok: false, reason: "syntax" };
    const code = text.charCodeAt(index);
    if (code === 0x22) {
      const parsed = parseString();
      return parsed === null ? { ok: false, reason: "syntax" } : { ok: true, value: parsed };
    }
    if (code === 0x7b) {
      index += 1;
      skipWs();
      const result: Record<string, unknown> = {};
      const seen = new Set<string>();
      if (index < length && text.charCodeAt(index) === 0x7d) {
        index += 1;
        return { ok: true, value: result };
      }
      while (index < length) {
        skipWs();
        const key = parseString();
        if (key === null) return { ok: false, reason: "syntax" };
        if (seen.has(key)) return { ok: false, reason: "duplicate-key" };
        seen.add(key);
        skipWs();
        if (index >= length || text.charCodeAt(index) !== 0x3a) {
          return { ok: false, reason: "syntax" };
        }
        index += 1;
        const entry = parseValue(depth + 1);
        if (!entry.ok) return entry;
        Object.defineProperty(result, key, {
          value: entry.value,
          enumerable: true,
          writable: true,
          configurable: true,
        });
        skipWs();
        if (index >= length) return { ok: false, reason: "syntax" };
        const next = text.charCodeAt(index);
        if (next === 0x7d) {
          index += 1;
          return { ok: true, value: result };
        }
        if (next !== 0x2c) return { ok: false, reason: "syntax" };
        index += 1;
      }
      return { ok: false, reason: "syntax" };
    }
    if (code === 0x5b) {
      index += 1;
      skipWs();
      const result: Array<unknown> = [];
      if (index < length && text.charCodeAt(index) === 0x5d) {
        index += 1;
        return { ok: true, value: result };
      }
      while (index < length) {
        const entry = parseValue(depth + 1);
        if (!entry.ok) return entry;
        result.push(entry.value);
        skipWs();
        if (index >= length) return { ok: false, reason: "syntax" };
        const next = text.charCodeAt(index);
        if (next === 0x5d) {
          index += 1;
          return { ok: true, value: result };
        }
        if (next !== 0x2c) return { ok: false, reason: "syntax" };
        index += 1;
      }
      return { ok: false, reason: "syntax" };
    }
    if (text.startsWith("true", index)) {
      index += 4;
      return { ok: true, value: true };
    }
    if (text.startsWith("false", index)) {
      index += 5;
      return { ok: true, value: false };
    }
    if (text.startsWith("null", index)) {
      index += 4;
      return { ok: true, value: null };
    }
    const numberMatch = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/.exec(
      text.slice(index),
    );
    if (numberMatch !== null) {
      const token = numberMatch[0];
      index += token.length;
      const parsed = JSON.parse(token) as number;
      if (!Number.isFinite(parsed)) return { ok: false, reason: "syntax" };
      return { ok: true, value: parsed };
    }
    return { ok: false, reason: "syntax" };
  };
  const root = parseValue(0);
  if (!root.ok) return root;
  skipWs();
  return index === length ? root : { ok: false, reason: "syntax" };
}

function serializeCanonicalJsonValue(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(serializeCanonicalJsonValue).join(",")}]`;
  }
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    // Emit keys directly in UTF-16 code-unit order so numeric keys (e.g. header names) never reorder.
    const keys = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort(compareLibraryCodeUnits);
    return `{${keys.map((key) => `${JSON.stringify(key)}:${serializeCanonicalJsonValue(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** Compact UTF-8 JSON with recursively code-unit-sorted object keys and a single trailing LF. */
export function serializeCanonicalLibraryJson(value: unknown): string {
  return `${serializeCanonicalJsonValue(value)}\n`;
}

export interface CanonicalAuthoredMcpPackageInput {
  readonly packageId: LibraryPackageId;
  readonly componentId: LibraryComponentId;
  readonly name: string;
  readonly version?: string | undefined;
  readonly definition: BrokerMcpDefinition;
}

export type CanonicalAuthoredMcpPackageFiles =
  | {
      readonly ok: true;
      readonly files: readonly [
        { readonly path: typeof LIBRARY_PACKAGE_MANIFEST_FILE; readonly contents: string },
        { readonly path: typeof LIBRARY_MCP_DEFINITION_FILE; readonly contents: string },
      ];
    }
  | { readonly ok: false; readonly reason: "definition-too-large" };

/** Builds the exact two canonical UTF-8 files (`t3-package.json`, `t3-mcp.json`) for an authored MCP package. */
export function buildAuthoredMcpPackageFiles(
  input: CanonicalAuthoredMcpPackageInput,
): CanonicalAuthoredMcpPackageFiles {
  const secrets =
    input.definition.type === "http" && input.definition.auth === "secret"
      ? [...new Set(Object.values(input.definition.headers).map((binding) => binding.secret))].sort(
          compareLibraryCodeUnits,
        )
      : [];
  const manifest: LibraryPackageManifest = {
    schemaVersion: 1,
    packageId: input.packageId,
    name: input.name,
    ...(input.version !== undefined ? { version: input.version } : {}),
    components: [
      {
        id: input.componentId,
        kind: "mcp-server",
        name: input.name,
        path: LIBRARY_MCP_DEFINITION_FILE,
        ...(secrets.length > 0 ? { requires: { secrets } } : {}),
      },
    ],
  };
  const definition: BrokerMcpDefinition =
    input.definition.type === "http"
      ? input.definition.auth === "secret"
        ? {
            type: "http",
            url: input.definition.url,
            auth: "secret",
            headers: input.definition.headers,
          }
        : {
            type: "http",
            url: input.definition.url,
            auth: "none",
          }
      : {
          type: "stdio",
          activation: "broker",
          command: input.definition.command,
          ...(input.definition.args !== undefined && input.definition.args.length > 0
            ? { args: input.definition.args }
            : {}),
        };
  const manifestContents = serializeCanonicalLibraryJson(manifest);
  const definitionContents = serializeCanonicalLibraryJson(definition);
  const definitionBytes = utf8ByteLength(definitionContents, LIBRARY_MCP_DEFINITION_MAX_BYTES);
  if (definitionBytes < 0 || definitionBytes > LIBRARY_MCP_DEFINITION_MAX_BYTES) {
    return { ok: false, reason: "definition-too-large" };
  }
  return {
    ok: true,
    files: [
      { path: LIBRARY_PACKAGE_MANIFEST_FILE, contents: manifestContents },
      { path: LIBRARY_MCP_DEFINITION_FILE, contents: definitionContents },
    ],
  };
}
