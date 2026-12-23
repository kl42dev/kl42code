import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import {
  LibraryComponentId,
  LibraryPackageId,
  LibraryRevisionId,
  LibrarySelectionEntry,
} from "./library.ts";
import {
  LIBRARY_PORTABLE_MAX_DECODED_BYTES,
  LIBRARY_PORTABLE_MAX_FILES,
  LIBRARY_PORTABLE_SCHEMA_VERSION,
  LibraryPortableRevision,
} from "./libraryPortable.ts";
import {
  WsConnectAccountIdentity,
  WsConnectLibraryDisposition,
  WsConnectTeamId,
  WsConnectTeamName,
  WsConnectUserId,
} from "./wsConnectAuth.ts";

// The optional Connect WS registry: account-scoped package revisions and logical projects. The
// Relay API registers these endpoints in `relay.ts`; an old or disabled relay answers 404.

export const CONNECT_REGISTRY_SCHEMA_VERSION = 1;

export const CONNECT_REGISTRY_SPACE_HEADER = "x-ws-connect-registry-scope";
export const ConnectRegistrySpace = Schema.Literals(["private", "team"]);
export type ConnectRegistrySpace = typeof ConnectRegistrySpace.Type;
const isTeamId = Schema.is(WsConnectTeamId);
export const ConnectRegistryScope = Schema.Union([
  ConnectRegistrySpace,
  Schema.TemplateLiteral(["team:", Schema.String]).check(
    Schema.makeFilter((scope) => isTeamId(scope.slice("team:".length)), {
      expected: "team:<uuid>",
    }),
  ),
]);
export type ConnectRegistryScope = typeof ConnectRegistryScope.Type;

export const CONNECT_REGISTRY_LIMITS = {
  revisionDecodedBytes: LIBRARY_PORTABLE_MAX_DECODED_BYTES,
  revisionFiles: LIBRARY_PORTABLE_MAX_FILES,
  /** Raw JSON request body; base64 adds a third to the decoded bytes. */
  requestBodyBytes: 12 * 1024 * 1024,
  accountStoredBytes: 256 * 1024 * 1024,
  accountRevisions: 512,
  accountProjects: 256,
  projectPlacements: 64,
  selectionEntries: 256,
  pageSize: 100,
} as const;

export const ConnectRegistryLimits = Schema.Struct({
  revisionDecodedBytes: PositiveInt,
  revisionFiles: PositiveInt,
  requestBodyBytes: PositiveInt,
  accountStoredBytes: PositiveInt,
  accountRevisions: PositiveInt,
  accountProjects: PositiveInt,
  projectPlacements: PositiveInt,
  selectionEntries: PositiveInt,
  pageSize: PositiveInt,
});
export type ConnectRegistryLimits = typeof ConnectRegistryLimits.Type;

export const ConnectRegistryCapabilities = Schema.Struct({
  schemaVersion: Schema.Literal(CONNECT_REGISTRY_SCHEMA_VERSION),
  portableSchemaVersion: Schema.Literal(LIBRARY_PORTABLE_SCHEMA_VERSION),
  limits: ConnectRegistryLimits,
  teamLibrary: Schema.optionalKey(Schema.Literal(true)),
  teamScopes: Schema.optionalKey(Schema.Literal(true)),
  publisherAttribution: Schema.optionalKey(Schema.Literal(true)),
  skillSummaries: Schema.optionalKey(Schema.Boolean),
});
export type ConnectRegistryCapabilities = typeof ConnectRegistryCapabilities.Type;

const SummaryText = TrimmedNonEmptyString.check(Schema.isMaxLength(256));
const StoredEnvironmentId = EnvironmentId.check(Schema.isMaxLength(191));
const StoredLocalProjectId = ProjectId.check(Schema.isMaxLength(255));

export const ConnectRegistryCursor = TrimmedNonEmptyString.check(Schema.isMaxLength(512));

export const ConnectRegistryPageQuery = Schema.Struct({
  cursor: Schema.optionalKey(ConnectRegistryCursor),
  limit: Schema.optionalKey(
    Schema.NumberFromString.check(
      Schema.isInt(),
      Schema.isBetween({ minimum: 1, maximum: CONNECT_REGISTRY_LIMITS.pageSize }),
    ),
  ),
});

export const ConnectRegistrySkillSummary = Schema.Struct({
  componentId: LibraryComponentId,
  name: SummaryText,
  description: Schema.optionalKey(SummaryText),
});
export type ConnectRegistrySkillSummary = typeof ConnectRegistrySkillSummary.Type;
export const ConnectRegistrySkillSummaryStatus = Schema.Literals([
  "ok",
  "manifest-missing",
  "manifest-invalid",
  "too-large",
]);
export type ConnectRegistrySkillSummaryStatus = typeof ConnectRegistrySkillSummaryStatus.Type;
const RichSkillFields = {
  summaryStatus: ConnectRegistrySkillSummaryStatus,
  skills: Schema.Array(ConnectRegistrySkillSummary).check(Schema.isMaxLength(1024)),
  skillsComplete: Schema.Boolean,
} as const;

export const ConnectRegistryListPackagesQuery = Schema.Struct({
  ...ConnectRegistryPageQuery.fields,
  includeSkills: Schema.optionalKey(Schema.Literal("true")),
});
export type ConnectRegistryListPackagesQuery = typeof ConnectRegistryListPackagesQuery.Type;
export const ConnectRegistryListRevisionsQuery = Schema.Struct({
  ...ConnectRegistryPageQuery.fields,
  includeSkills: Schema.optionalKey(Schema.Literal("true")),
  revisionId: Schema.optionalKey(LibraryRevisionId),
});
export type ConnectRegistryListRevisionsQuery = typeof ConnectRegistryListRevisionsQuery.Type;
export const ConnectRegistryPackageHead = Schema.Struct({
  revisionId: LibraryRevisionId,
  publishedAt: IsoDateTime.check(Schema.isMaxLength(64)),
  publisher: Schema.NullOr(WsConnectAccountIdentity),
  name: Schema.NullOr(SummaryText),
  version: Schema.NullOr(SummaryText),
  ...RichSkillFields,
  skillsNextCursor: Schema.NullOr(ConnectRegistryCursor),
});
export type ConnectRegistryPackageHead = typeof ConnectRegistryPackageHead.Type;
export class ConnectRegistrySkillQueryError extends Schema.TaggedError<ConnectRegistrySkillQueryError>()(
  "ConnectRegistrySkillQueryError",
  {
    code: Schema.Literal("registry_invalid_skill_query"),
    reason: Schema.Literals(["cursor-invalid", "revision-filter-requires-skills"]),
  },
  { httpApiStatus: 400 },
) {
  override get message(): string {
    return "The registry skills query is invalid.";
  }
}

export const ConnectRegistryRevisionSummary = Schema.Struct({
  packageId: LibraryPackageId,
  revisionId: LibraryRevisionId,
  /** The manifest's human label; several revisions may share it. */
  version: Schema.NullOr(Schema.String),
  name: Schema.NullOr(Schema.String),
  fileCount: NonNegativeInt,
  totalBytes: NonNegativeInt,
  /** Nonsecret provenance the publisher asserted; never verified by the registry. */
  sourceEnvironmentId: Schema.NullOr(StoredEnvironmentId),
  publishedAt: IsoDateTime,
  /** The self-hosted publisher's ID and username are recorded at publication time. */
  publisher: Schema.optionalKey(WsConnectAccountIdentity),
  summaryStatus: Schema.optionalKey(RichSkillFields.summaryStatus),
  skills: Schema.optionalKey(RichSkillFields.skills),
  skillsComplete: Schema.optionalKey(RichSkillFields.skillsComplete),
});
export type ConnectRegistryRevisionSummary = typeof ConnectRegistryRevisionSummary.Type;

export const ConnectRegistryPackageSummary = Schema.Struct({
  packageId: LibraryPackageId,
  revisionCount: PositiveInt,
  latestPublishedAt: IsoDateTime,
  head: Schema.optionalKey(ConnectRegistryPackageHead),
});
export type ConnectRegistryPackageSummary = typeof ConnectRegistryPackageSummary.Type;

export const ConnectRegistryListPackagesResponse = Schema.Struct({
  packages: Schema.Array(ConnectRegistryPackageSummary),
  nextCursor: Schema.NullOr(ConnectRegistryCursor),
});
export type ConnectRegistryListPackagesResponse = typeof ConnectRegistryListPackagesResponse.Type;

export const ConnectRegistryListRevisionsResponse = Schema.Struct({
  revisions: Schema.Array(ConnectRegistryRevisionSummary),
  nextCursor: Schema.NullOr(ConnectRegistryCursor),
});
export type ConnectRegistryListRevisionsResponse = typeof ConnectRegistryListRevisionsResponse.Type;

export const ConnectRegistryPackageParams = Schema.Struct({ packageId: LibraryPackageId });

export const ConnectRegistryRevisionParams = Schema.Struct({
  packageId: LibraryPackageId,
  revisionId: LibraryRevisionId,
});

export const ConnectRegistryPublishRequest = Schema.Struct({
  revision: LibraryPortableRevision,
  sourceEnvironmentId: Schema.optionalKey(StoredEnvironmentId),
});
export type ConnectRegistryPublishRequest = typeof ConnectRegistryPublishRequest.Type;

export const ConnectRegistryPublishResponse = Schema.Struct({
  revision: ConnectRegistryRevisionSummary,
  /** False when this account already held the revision; the stored bytes are unchanged. */
  created: Schema.Boolean,
});
export type ConnectRegistryPublishResponse = typeof ConnectRegistryPublishResponse.Type;

export const ConnectRegistryPullResponse = Schema.Struct({
  summary: ConnectRegistryRevisionSummary,
  revision: LibraryPortableRevision,
});
export type ConnectRegistryPullResponse = typeof ConnectRegistryPullResponse.Type;

export const ConnectRegistryRemoveResponse = Schema.Struct({
  /** False when nothing was stored under that key. */
  removed: Schema.Boolean,
});
export type ConnectRegistryRemoveResponse = typeof ConnectRegistryRemoveResponse.Type;

const GIT_REF = /^(?!.*\.\.)(?!.*\/\/)(?!\/)(?!.*\/$)[^\u0000- \u007f~^:?*[\\]{1,255}$/;
const GIT_COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
// user@host:path without a password, the form `git clone` accepts for SSH.
const SCP_LIKE_REMOTE = /^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:(?!\/\/)[^\s]+$/;

/**
 * A remote another environment can clone without this one's credentials: HTTPS without any user
 * info, SSH with at most a user name, or the scp-like SSH form. No query, fragment, local path or
 * file URL, since those are where tokens and machine-local roots end up.
 */
function isNonSecretGitRemote(value: string): boolean {
  if (value.length > 2048 || /[\s?#]/.test(value)) return false;
  if (SCP_LIKE_REMOTE.test(value)) return !value.slice(0, value.indexOf("@")).includes(":");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.hostname === "" || url.pathname === "" || url.pathname === "/") return false;
  if (url.protocol === "https:") return url.username === "" && url.password === "";
  if (url.protocol === "ssh:") return url.password === "";
  return false;
}

export const ConnectRegistryGitRemote = Schema.String.check(
  Schema.makeFilter(isNonSecretGitRemote, {
    expected: "an https, ssh or scp-like Git remote without credentials, query or fragment",
  }),
);

export const ConnectRegistryGitReference = Schema.Struct({
  remote: ConnectRegistryGitRemote,
  ref: Schema.optionalKey(Schema.String.check(Schema.isPattern(GIT_REF))),
  commit: Schema.optionalKey(Schema.String.check(Schema.isPattern(GIT_COMMIT))),
});
export type ConnectRegistryGitReference = typeof ConnectRegistryGitReference.Type;

/** Client-chosen so a retried registration lands on the same record. Not a local project ID. */
export const ConnectRegistryProjectId = Schema.String.check(
  Schema.isMaxLength(128),
  Schema.isPattern(/^[a-z0-9][a-z0-9._-]*$/),
).pipe(Schema.brand("ConnectRegistryProjectId"));
export type ConnectRegistryProjectId = typeof ConnectRegistryProjectId.Type;

export const ConnectRegistryDesiredSelection = Schema.Array(LibrarySelectionEntry).check(
  Schema.isMaxLength(CONNECT_REGISTRY_LIMITS.selectionEntries),
);

export const ConnectRegistryPlacementKind = Schema.Literals(["checkout", "worktree"]);
export type ConnectRegistryPlacementKind = typeof ConnectRegistryPlacementKind.Type;

export const ConnectRegistryPlacementStatus = Schema.Literals([
  "applied",
  "pending",
  "failed",
  "unknown",
]);
export type ConnectRegistryPlacementStatus = typeof ConnectRegistryPlacementStatus.Type;

/** What the placement's own environment last reported. Dated; never refreshed by the registry. */
export const ConnectRegistryPlacementObservation = Schema.Struct({
  status: ConnectRegistryPlacementStatus,
  appliedSelection: Schema.NullOr(ConnectRegistryDesiredSelection),
  /** The project revision whose desired selection was applied, when known. */
  appliedProjectRevision: Schema.NullOr(PositiveInt),
  observedAt: IsoDateTime,
});
export type ConnectRegistryPlacementObservation = typeof ConnectRegistryPlacementObservation.Type;

export const ConnectRegistryPlacement = Schema.Struct({
  environmentId: StoredEnvironmentId,
  localProjectId: StoredLocalProjectId,
  kind: ConnectRegistryPlacementKind,
  observation: Schema.NullOr(ConnectRegistryPlacementObservation),
  /** Opaque compare-and-set token, independent of the project's and never issued twice. */
  revision: PositiveInt,
  linkedAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type ConnectRegistryPlacement = typeof ConnectRegistryPlacement.Type;

export const ConnectRegistryProject = Schema.Struct({
  projectId: ConnectRegistryProjectId,
  name: SummaryText,
  gitReference: Schema.NullOr(ConnectRegistryGitReference),
  desiredSelection: ConnectRegistryDesiredSelection,
  /** Opaque compare-and-set token; it only grows and is never issued twice in an account. */
  revision: PositiveInt,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  placements: Schema.Array(ConnectRegistryPlacement),
});
export type ConnectRegistryProject = typeof ConnectRegistryProject.Type;

export const ConnectRegistryProjectParams = Schema.Struct({ projectId: ConnectRegistryProjectId });

export const ConnectRegistryPlacementParams = Schema.Struct({
  projectId: ConnectRegistryProjectId,
  environmentId: StoredEnvironmentId,
  localProjectId: StoredLocalProjectId,
});

export const ConnectRegistryRegisterProjectRequest = Schema.Struct({
  projectId: ConnectRegistryProjectId,
  name: SummaryText,
  gitReference: Schema.NullOr(ConnectRegistryGitReference),
  desiredSelection: ConnectRegistryDesiredSelection,
});
export type ConnectRegistryRegisterProjectRequest =
  typeof ConnectRegistryRegisterProjectRequest.Type;

export const ConnectRegistryRegisterProjectResponse = Schema.Struct({
  project: ConnectRegistryProject,
  /** False when an identical registration already existed. */
  created: Schema.Boolean,
});
export type ConnectRegistryRegisterProjectResponse =
  typeof ConnectRegistryRegisterProjectResponse.Type;

/** Omitted fields keep their value; `gitReference: null` clears it. */
export const ConnectRegistryUpdateProjectRequest = Schema.Struct({
  expectedRevision: PositiveInt,
  name: Schema.optionalKey(SummaryText),
  gitReference: Schema.optionalKey(Schema.NullOr(ConnectRegistryGitReference)),
  desiredSelection: Schema.optionalKey(ConnectRegistryDesiredSelection),
});
export type ConnectRegistryUpdateProjectRequest = typeof ConnectRegistryUpdateProjectRequest.Type;

export const ConnectRegistryProjectResponse = Schema.Struct({ project: ConnectRegistryProject });
export type ConnectRegistryProjectResponse = typeof ConnectRegistryProjectResponse.Type;

const ExpectedRevisionParam = Schema.NumberFromString.check(
  Schema.isInt(),
  Schema.isGreaterThanOrEqualTo(1),
);

export const ConnectRegistryRemoveProjectQuery = Schema.Struct({
  expectedRevision: ExpectedRevisionParam,
});

/** Without `expectedRevision` the unlink is unconditional; send it to unlink only what you saw. */
export const ConnectRegistryRemovePlacementQuery = Schema.Struct({
  expectedRevision: Schema.optionalKey(ExpectedRevisionParam),
});

export const ConnectRegistryListProjectsResponse = Schema.Struct({
  projects: Schema.Array(ConnectRegistryProject),
  nextCursor: Schema.NullOr(ConnectRegistryCursor),
});
export type ConnectRegistryListProjectsResponse = typeof ConnectRegistryListProjectsResponse.Type;

/** `expectedRevision: 0` creates the placement; otherwise it must equal the stored revision. */
export const ConnectRegistryPutPlacementRequest = Schema.Struct({
  expectedRevision: NonNegativeInt,
  kind: ConnectRegistryPlacementKind,
  observation: Schema.NullOr(ConnectRegistryPlacementObservation),
});
export type ConnectRegistryPutPlacementRequest = typeof ConnectRegistryPutPlacementRequest.Type;

export const ConnectRegistryPutPlacementResponse = Schema.Struct({
  placement: ConnectRegistryPlacement,
  created: Schema.Boolean,
});
export type ConnectRegistryPutPlacementResponse = typeof ConnectRegistryPutPlacementResponse.Type;

export class ConnectRegistryDisabledError extends Schema.TaggedError<ConnectRegistryDisabledError>()(
  "ConnectRegistryDisabledError",
  { code: Schema.Literal("registry_disabled") },
  { httpApiStatus: 404 },
) {
  override get message(): string {
    return "The Connect registry is not enabled on this relay";
  }
}

export class ConnectRegistryInvalidSpaceError extends Schema.TaggedError<ConnectRegistryInvalidSpaceError>()(
  "ConnectRegistryInvalidSpaceError",
  { code: Schema.Literal("registry_invalid_space") },
  { httpApiStatus: 400 },
) {
  override get message(): string {
    return "The Connect registry scope must be private, team or team:<uuid>";
  }
}

export class ConnectRegistrySpaceForbiddenError extends Schema.TaggedError<ConnectRegistrySpaceForbiddenError>()(
  "ConnectRegistrySpaceForbiddenError",
  { code: Schema.Literal("registry_space_forbidden") },
  { httpApiStatus: 403 },
) {
  override get message(): string {
    return "This Connect registry operation is forbidden in the requested space";
  }
}

export const ConnectRegistryResource = Schema.Literals(["revision", "project", "placement"]);

export class ConnectRegistryNotFoundError extends Schema.TaggedError<ConnectRegistryNotFoundError>()(
  "ConnectRegistryNotFoundError",
  { code: Schema.Literal("registry_not_found"), resource: ConnectRegistryResource },
  { httpApiStatus: 404 },
) {
  override get message(): string {
    return `Connect registry ${this.resource} not found`;
  }
}

export const ConnectRegistryConflictReason = Schema.Literals([
  "revision_mismatch",
  "project_exists",
  "placement_exists",
  "revision_referenced",
]);
export type ConnectRegistryConflictReason = typeof ConnectRegistryConflictReason.Type;

export class ConnectRegistryConflictError extends Schema.TaggedError<ConnectRegistryConflictError>()(
  "ConnectRegistryConflictError",
  {
    code: Schema.Literal("registry_conflict"),
    reason: ConnectRegistryConflictReason,
    /** The stored record's revision, for compare-and-set retries. */
    currentRevision: Schema.optionalKey(PositiveInt),
    /** Projects whose desired selection still names the revision. */
    referencedBy: Schema.optionalKey(Schema.Array(ConnectRegistryProjectId)),
  },
  { httpApiStatus: 409 },
) {
  override get message(): string {
    return `Connect registry conflict: ${this.reason}`;
  }
}

export const ConnectRegistryInvalidRevisionReason = Schema.Literals([
  "identity_mismatch",
  "duplicate_path",
  "path_collision",
  "path_too_deep",
  "credential_name",
  "invalid_base64",
  "size_mismatch",
  "digest_mismatch",
  "revision_id_mismatch",
  "manifest_missing",
  "manifest_invalid",
  "manifest_package_mismatch",
  "manifest_component_missing",
  "manifest_duplicate_component",
  "manifest_unknown_dependency",
  "manifest_skill_file_missing",
]);
export type ConnectRegistryInvalidRevisionReason = typeof ConnectRegistryInvalidRevisionReason.Type;

export class ConnectRegistryInvalidRevisionError extends Schema.TaggedError<ConnectRegistryInvalidRevisionError>()(
  "ConnectRegistryInvalidRevisionError",
  {
    code: Schema.Literal("registry_invalid_revision"),
    reason: ConnectRegistryInvalidRevisionReason,
    path: Schema.optionalKey(Schema.String),
  },
  { httpApiStatus: 422 },
) {
  override get message(): string {
    return `Connect registry rejected the revision: ${this.reason}`;
  }
}

export const ConnectRegistryLimit = Schema.Literals([
  "revision_bytes",
  "account_bytes",
  "account_revisions",
  "account_projects",
  "project_placements",
]);
export type ConnectRegistryLimit = typeof ConnectRegistryLimit.Type;

export class ConnectRegistryLimitExceededError extends Schema.TaggedError<ConnectRegistryLimitExceededError>()(
  "ConnectRegistryLimitExceededError",
  {
    code: Schema.Literal("registry_limit_exceeded"),
    limit: ConnectRegistryLimit,
    max: PositiveInt,
  },
  { httpApiStatus: 413 },
) {
  override get message(): string {
    return `Connect registry limit reached: ${this.limit} (max ${this.max})`;
  }
}

const closedLibrariesPath = "/v1/ws-connect/admin/closed-libraries";
const closedLibraryPath = `${closedLibrariesPath}/:userId`;
const closedTransferPath = `${closedLibraryPath}/transfer/:teamId`;
const closedPackagesPath = `${closedLibraryPath}/packages`;
const closedRevisionsPath = `${closedPackagesPath}/:packageId/revisions`;
export const WS_CONNECT_CLOSED_LIBRARY_PATHS = {
  libraries: closedLibrariesPath,
  library: closedLibraryPath,
  packages: closedPackagesPath,
  revisions: closedRevisionsPath,
  revision: `${closedRevisionsPath}/:revisionId`,
  projects: `${closedLibraryPath}/projects`,
  transferPreview: `${closedTransferPath}/preview`,
  transfer: closedTransferPath,
  deletePreview: `${closedLibraryPath}/delete-preview`,
} as const;

export const WsConnectClosedLibrary = Schema.Struct({
  ...WsConnectAccountIdentity.fields,
  closedAt: IsoDateTime,
  disposition: WsConnectLibraryDisposition,
});
export type WsConnectClosedLibrary = typeof WsConnectClosedLibrary.Type;

export const WsConnectClosedLibraryResponse = Schema.Struct({ library: WsConnectClosedLibrary });
export const WsConnectClosedLibraryListQuery = Schema.Struct({
  cursor: Schema.optionalKey(WsConnectUserId),
  limit: ConnectRegistryPageQuery.fields.limit,
});
export type WsConnectClosedLibraryListQuery = typeof WsConnectClosedLibraryListQuery.Type;
export const WsConnectClosedLibraryListResponse = Schema.Struct({
  libraries: Schema.Array(WsConnectClosedLibrary),
  nextCursor: Schema.NullOr(WsConnectUserId),
});
export type WsConnectClosedLibraryListResponse = typeof WsConnectClosedLibraryListResponse.Type;

const ClosedLibraryPlacement = Schema.Struct({
  projectId: ConnectRegistryProjectId,
  environmentId: StoredEnvironmentId,
  localProjectId: StoredLocalProjectId,
  kind: ConnectRegistryPlacementKind,
});
const ClosedLibraryConfirmation = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{43}$/u));

export const WsConnectClosedLibraryConfirmRequest = Schema.Struct({
  confirmation: ClosedLibraryConfirmation,
});
export const WsConnectClosedLibraryTransferPreview = Schema.Struct({
  library: WsConnectClosedLibrary,
  visibility: Schema.Struct({
    teamId: WsConnectTeamId,
    name: WsConnectTeamName,
    audience: Schema.Literal("active_team_members"),
    memberCount: NonNegativeInt,
  }),
  revisions: Schema.Array(
    Schema.Struct({
      packageId: LibraryPackageId,
      revisionId: LibraryRevisionId,
      version: Schema.NullOr(Schema.String),
      name: Schema.NullOr(Schema.String),
      action: Schema.Literals(["move", "deduplicate"]),
    }),
  ),
  projects: Schema.Array(Schema.Struct({ projectId: ConnectRegistryProjectId, name: SummaryText })),
  /** Registry links removed by the disposition. Environment-local copies stay in place. */
  placementsToUnlink: Schema.Array(ClosedLibraryPlacement),
  confirmation: ClosedLibraryConfirmation,
});
export type WsConnectClosedLibraryTransferPreview =
  typeof WsConnectClosedLibraryTransferPreview.Type;

export const WsConnectClosedLibraryDeletePreview = Schema.Struct({
  library: WsConnectClosedLibrary,
  revisions: NonNegativeInt,
  projects: NonNegativeInt,
  placementsToUnlink: NonNegativeInt,
  confirmation: ClosedLibraryConfirmation,
});
export type WsConnectClosedLibraryDeletePreview = typeof WsConnectClosedLibraryDeletePreview.Type;

export class WsConnectClosedLibraryError extends Schema.TaggedError<
  WsConnectClosedLibraryError,
  { readonly brand: unique symbol }
>()("WsConnectClosedLibraryError", {
  code: Schema.Literals([
    "closed_libraries_unavailable",
    "closed_library_not_found",
    "closed_library_disposed",
    "closed_library_preview_stale",
    "closed_library_project_collision",
    "closed_library_revision_collision",
    "closed_library_unpublished_selection",
  ]),
}) {
  override get message(): string {
    return "WS Connect closed Library request rejected";
  }
}
