import { and, asc, count, desc, eq, gt, inArray, lt, or, sql, sum } from "drizzle-orm";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import {
  CONNECT_REGISTRY_LIMITS,
  ConnectRegistryConflictError,
  ConnectRegistryInvalidRevisionError,
  ConnectRegistryLimitExceededError,
  ConnectRegistryNotFoundError,
  ConnectRegistryPlacement,
  ConnectRegistryProject,
  ConnectRegistryRevisionSummary,
  ConnectRegistrySkillQueryError,
  type ConnectRegistryListPackagesQuery,
  type ConnectRegistryListPackagesResponse,
  type ConnectRegistryListProjectsResponse,
  type ConnectRegistryListRevisionsResponse,
  type ConnectRegistryListRevisionsQuery,
  type ConnectRegistryProjectId,
  type ConnectRegistryPublishRequest,
  type ConnectRegistryPublishResponse,
  type ConnectRegistryPullResponse,
  type ConnectRegistryPutPlacementRequest,
  type ConnectRegistryPutPlacementResponse,
  type ConnectRegistryRegisterProjectRequest,
  type ConnectRegistryRegisterProjectResponse,
  type ConnectRegistryRemoveResponse,
  type ConnectRegistryUpdateProjectRequest,
} from "@t3tools/contracts/connectRegistry";
import {
  LibraryPackageId,
  LibraryRevisionFile,
  type LibraryRevisionId,
  type LibrarySelectionEntry,
} from "@t3tools/contracts/library";
import { LIBRARY_PORTABLE_SCHEMA_VERSION } from "@t3tools/contracts/libraryPortable";

import * as RelayDb from "../db.ts";
import {
  relayRegistryPlacements,
  relayRegistryProjects,
  relayRegistryRevisionFiles,
  relayRegistryRevisions,
} from "../persistence/schema.ts";
import { wsConnectUsers } from "../persistence/wsConnectAuthSchema.ts";
import { type AuditEvent, appendAuditEvent } from "../selfHosted/AuditRecord.ts";
import { verifyPortableRevision } from "./portableRevision.ts";
import { lockRegistryNamespaces, reserveRegistryRevisions } from "./RegistryStorage.ts";
import { makeRegistrySkillReads } from "./registrySkillReads.ts";

export class ConnectRegistryPersistenceError extends Schema.TaggedError<ConnectRegistryPersistenceError>()(
  "ConnectRegistryPersistenceError",
  { operation: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Connect registry '${this.operation}' failed`;
  }
}

type DomainError =
  | ConnectRegistryConflictError
  | ConnectRegistryInvalidRevisionError
  | ConnectRegistryLimitExceededError
  | ConnectRegistryNotFoundError
  | ConnectRegistrySkillQueryError;

const isDomainError = Schema.is(
  Schema.Union([
    ConnectRegistryConflictError,
    ConnectRegistryInvalidRevisionError,
    ConnectRegistryLimitExceededError,
    ConnectRegistryNotFoundError,
    ConnectRegistrySkillQueryError,
  ]),
);

// Rows are typed as plain strings; decoding restores the contract brands and rejects corrupt rows.
const decodeSummary = Schema.decodeUnknownEffect(ConnectRegistryRevisionSummary);
const decodeStoredSummary = ({
  publisherUserId,
  publisherUsername,
  publisherDisplayName,
  ...summary
}: Omit<typeof relayRegistryRevisions.$inferSelect, "userId"> & {
  readonly publisherDisplayName: string | null;
}) =>
  decodeSummary({
    ...summary,
    ...(publisherUserId === null || publisherUsername === null
      ? {}
      : {
          publisher: {
            userId: publisherUserId,
            username: publisherUsername,
            ...(publisherDisplayName === null ? {} : { displayName: publisherDisplayName }),
          },
        }),
  });
const decodeProject = Schema.decodeUnknownEffect(ConnectRegistryProject);
const decodePlacement = Schema.decodeUnknownEffect(ConnectRegistryPlacement);
const decodeFile = Schema.decodeUnknownEffect(LibraryRevisionFile);
const decodePackageId = Schema.decodeUnknownEffect(LibraryPackageId);

/** jsonb containment probe for one exact selection entry. */
const selectionProbe = (packageId: string, revisionId: string) =>
  canonicalJson([{ packageId, revisionId }]);

type Errors<E extends DomainError = never> = E | ConnectRegistryPersistenceError;

interface Page {
  readonly cursor?: string | undefined;
  readonly limit?: number | undefined;
}
interface Account {
  readonly userId: string;
}

interface ProjectWrite extends Account {
  readonly requirePublishedSelection?: boolean;
}

export const RegistryTeamAuditScope = Context.Reference<
  { readonly teamId: string; readonly actor: NonNullable<AuditEvent["actor"]> } | undefined
>("t3code-relay/registry/ConnectRegistry/TeamAuditScope", { defaultValue: () => undefined });

export class ConnectRegistry extends Context.Service<
  ConnectRegistry,
  {
    readonly listBasePackages: (
      input: Account & Page,
    ) => Effect.Effect<ConnectRegistryListPackagesResponse, Errors>;
    readonly listBaseRevisions: (
      input: Account & Page & { readonly packageId: LibraryPackageId },
    ) => Effect.Effect<ConnectRegistryListRevisionsResponse, Errors>;
    readonly listPackages: (
      input: Account & ConnectRegistryListPackagesQuery,
    ) => Effect.Effect<ConnectRegistryListPackagesResponse, Errors<ConnectRegistrySkillQueryError>>;
    readonly listRevisions: (
      input: Account & ConnectRegistryListRevisionsQuery & { readonly packageId: LibraryPackageId },
    ) => Effect.Effect<
      ConnectRegistryListRevisionsResponse,
      Errors<ConnectRegistrySkillQueryError | ConnectRegistryNotFoundError>
    >;
    readonly publish: (
      input: Account & {
        readonly packageId: LibraryPackageId;
        readonly request: ConnectRegistryPublishRequest;
        readonly publisher?: ConnectRegistryRevisionSummary["publisher"];
      },
    ) => Effect.Effect<
      ConnectRegistryPublishResponse,
      Errors<ConnectRegistryInvalidRevisionError | ConnectRegistryLimitExceededError>
    >;
    readonly pull: (
      input: Account & {
        readonly packageId: LibraryPackageId;
        readonly revisionId: LibraryRevisionId;
      },
    ) => Effect.Effect<ConnectRegistryPullResponse, Errors<ConnectRegistryNotFoundError>>;
    readonly removeRevision: (
      input: Account & {
        readonly packageId: LibraryPackageId;
        readonly revisionId: LibraryRevisionId;
      },
    ) => Effect.Effect<ConnectRegistryRemoveResponse, Errors<ConnectRegistryConflictError>>;
    readonly listProjects: (
      input: Account & Page,
    ) => Effect.Effect<ConnectRegistryListProjectsResponse, Errors>;
    readonly registerProject: (
      input: ProjectWrite & { readonly request: ConnectRegistryRegisterProjectRequest },
    ) => Effect.Effect<
      ConnectRegistryRegisterProjectResponse,
      Errors<
        | ConnectRegistryConflictError
        | ConnectRegistryLimitExceededError
        | ConnectRegistryNotFoundError
      >
    >;
    readonly getProject: (
      input: Account & { readonly projectId: ConnectRegistryProjectId },
    ) => Effect.Effect<ConnectRegistryProject, Errors<ConnectRegistryNotFoundError>>;
    readonly updateProject: (
      input: ProjectWrite & {
        readonly projectId: ConnectRegistryProjectId;
        readonly request: ConnectRegistryUpdateProjectRequest;
      },
    ) => Effect.Effect<
      ConnectRegistryProject,
      Errors<ConnectRegistryNotFoundError | ConnectRegistryConflictError>
    >;
    readonly removeProject: (
      input: Account & {
        readonly projectId: ConnectRegistryProjectId;
        readonly expectedRevision: number;
      },
    ) => Effect.Effect<ConnectRegistryRemoveResponse, Errors<ConnectRegistryConflictError>>;
    readonly putPlacement: (
      input: ProjectWrite & {
        readonly projectId: ConnectRegistryProjectId;
        readonly environmentId: string;
        readonly localProjectId: string;
        readonly request: ConnectRegistryPutPlacementRequest;
      },
    ) => Effect.Effect<
      ConnectRegistryPutPlacementResponse,
      Errors<
        | ConnectRegistryNotFoundError
        | ConnectRegistryConflictError
        | ConnectRegistryLimitExceededError
      >
    >;
    readonly removePlacement: (
      input: Account & {
        readonly projectId: ConnectRegistryProjectId;
        readonly environmentId: string;
        readonly localProjectId: string;
        /** When present, unlink only while the placement still has this revision. */
        readonly expectedRevision?: number | undefined;
      },
    ) => Effect.Effect<ConnectRegistryRemoveResponse, Errors<ConnectRegistryConflictError>>;
  }
>()("t3code-relay/registry/ConnectRegistry") {}

const DEFAULT_PAGE_SIZE = 50;
const pageSize = (page: Page) => page.limit ?? DEFAULT_PAGE_SIZE;

/** Key-sorted JSON, so values read back from jsonb compare equal to request values. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value)
      .filter(([, entry]) => entry !== undefined)
      .toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

const sameJson = (left: unknown, right: unknown) => canonicalJson(left) === canonicalJson(right);

// Revisions page newest first; the cursor is "<publishedAt>|<revisionId>" of the last row.
const REVISION_CURSOR_SEPARATOR = "|";

const conflict = (
  reason: ConnectRegistryConflictError["reason"],
  extra: { readonly currentRevision?: number; readonly referencedBy?: ReadonlyArray<string> } = {},
) =>
  new ConnectRegistryConflictError({
    code: "registry_conflict",
    reason,
    ...(extra.currentRevision === undefined ? {} : { currentRevision: extra.currentRevision }),
    ...(extra.referencedBy === undefined
      ? {}
      : { referencedBy: extra.referencedBy as ReadonlyArray<ConnectRegistryProjectId> }),
  });

const notFound = (resource: ConnectRegistryNotFoundError["resource"]) =>
  new ConnectRegistryNotFoundError({ code: "registry_not_found", resource });

export const limitExceeded = (limit: ConnectRegistryLimitExceededError["limit"], max: number) =>
  new ConnectRegistryLimitExceededError({ code: "registry_limit_exceeded", limit, max });

const make = Effect.gen(function* () {
  const db = yield* RelayDb.RelayDb;
  const skillReads = makeRegistrySkillReads(db);
  const { withTransaction } = yield* RelayDb.RelayTransactions;

  const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));

  const auditTeamChange = Effect.fn("relay.registry.audit_team_change")(function* (
    event: Omit<AuditEvent, "actor" | "teamId">,
  ) {
    const scope = yield* RegistryTeamAuditScope;
    if (scope) yield* appendAuditEvent(db, { ...event, ...scope });
  });

  /** Domain errors pass through; anything else from the database becomes a persistence error. */
  const persisted =
    (operation: string) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.mapError((error) =>
          isDomainError(error)
            ? (error as Extract<E, DomainError>)
            : new ConnectRegistryPersistenceError({ operation, cause: error }),
        ),
      );

  /** One writer per account at a time, so quota checks and compare-and-set reads stay current. */
  const inAccountTransaction = <A, E, R>(userId: string, effect: Effect.Effect<A, E, R>) =>
    withTransaction(lockRegistryNamespaces(db, [userId]).pipe(Effect.andThen(effect)));

  /** Issues the account's next project or placement revision. Call inside the account lock. */
  const nextRevision = (userId: string) => reserveRegistryRevisions(db, userId);

  const revisionColumns = {
    packageId: relayRegistryRevisions.packageId,
    revisionId: relayRegistryRevisions.revisionId,
    version: relayRegistryRevisions.version,
    name: relayRegistryRevisions.name,
    fileCount: relayRegistryRevisions.fileCount,
    totalBytes: relayRegistryRevisions.totalBytes,
    sourceEnvironmentId: relayRegistryRevisions.sourceEnvironmentId,
    publishedAt: relayRegistryRevisions.publishedAt,
    publisherUserId: relayRegistryRevisions.publisherUserId,
    publisherUsername: relayRegistryRevisions.publisherUsername,
    publisherDisplayName: wsConnectUsers.displayName,
  };
  const publisherMatch = eq(relayRegistryRevisions.publisherUserId, wsConnectUsers.userId);

  const findRevision = (userId: string, packageId: string, revisionId: string) =>
    db
      .select(revisionColumns)
      .from(relayRegistryRevisions)
      .leftJoin(wsConnectUsers, publisherMatch)
      .where(
        and(
          eq(relayRegistryRevisions.userId, userId),
          eq(relayRegistryRevisions.packageId, packageId),
          eq(relayRegistryRevisions.revisionId, revisionId),
        ),
      )
      .limit(1)
      .pipe(
        Effect.flatMap((rows) => (rows[0] ? decodeStoredSummary(rows[0]) : Effect.succeed(null))),
      );

  // Check under the same namespace lock that protects revision deletion.
  const checkPublishedSelection = Effect.fn("relay.registry.check_published_selection")(function* (
    userId: string,
    selection: ReadonlyArray<LibrarySelectionEntry>,
  ) {
    if (selection.length === 0) return;
    const published = yield* db
      .select({
        packageId: relayRegistryRevisions.packageId,
        revisionId: relayRegistryRevisions.revisionId,
      })
      .from(relayRegistryRevisions)
      .where(
        and(
          eq(relayRegistryRevisions.userId, userId),
          inArray(
            relayRegistryRevisions.revisionId,
            selection.map((entry) => entry.revisionId),
          ),
        ),
      );
    const keys = new Set(
      published.map(({ packageId, revisionId }) => `${packageId}/${revisionId}`),
    );
    if (selection.some(({ packageId, revisionId }) => !keys.has(`${packageId}/${revisionId}`))) {
      return yield* notFound("revision");
    }
  });

  const listBasePackages: ConnectRegistry["Service"]["listBasePackages"] = Effect.fn(
    "relay.registry.list_packages",
  )(function* (input) {
    const limit = pageSize(input);
    const rows = yield* db
      .select({
        packageId: relayRegistryRevisions.packageId,
        revisionCount: count(),
        latestPublishedAt: sql<string>`max(${relayRegistryRevisions.publishedAt})`,
      })
      .from(relayRegistryRevisions)
      .where(
        and(
          eq(relayRegistryRevisions.userId, input.userId),
          input.cursor === undefined
            ? undefined
            : gt(relayRegistryRevisions.packageId, input.cursor),
        ),
      )
      .groupBy(relayRegistryRevisions.packageId)
      .orderBy(asc(relayRegistryRevisions.packageId))
      .limit(limit + 1)
      .pipe(persisted("list-packages"));
    const page = rows.slice(0, limit);
    const packages = yield* Effect.forEach(page, (row) =>
      decodePackageId(row.packageId).pipe(
        Effect.map((packageId) => ({
          packageId,
          revisionCount: Number(row.revisionCount),
          latestPublishedAt: row.latestPublishedAt,
        })),
      ),
    ).pipe(persisted("list-packages-decode"));
    return { packages, nextCursor: rows.length > limit ? page.at(-1)!.packageId : null };
  });

  const listBaseRevisions: ConnectRegistry["Service"]["listBaseRevisions"] = Effect.fn(
    "relay.registry.list_revisions",
  )(function* (input) {
    const limit = pageSize(input);
    let after: ReturnType<typeof or> | undefined;
    if (input.cursor !== undefined) {
      const split = input.cursor.lastIndexOf(REVISION_CURSOR_SEPARATOR);
      const publishedAt = split === -1 ? input.cursor : input.cursor.slice(0, split);
      const revisionId = split === -1 ? "" : input.cursor.slice(split + 1);
      after = or(
        lt(relayRegistryRevisions.publishedAt, publishedAt),
        and(
          eq(relayRegistryRevisions.publishedAt, publishedAt),
          gt(relayRegistryRevisions.revisionId, revisionId),
        ),
      );
    }
    const rows = yield* db
      .select(revisionColumns)
      .from(relayRegistryRevisions)
      .leftJoin(wsConnectUsers, publisherMatch)
      .where(
        and(
          eq(relayRegistryRevisions.userId, input.userId),
          eq(relayRegistryRevisions.packageId, input.packageId),
          after,
        ),
      )
      .orderBy(desc(relayRegistryRevisions.publishedAt), asc(relayRegistryRevisions.revisionId))
      .limit(limit + 1)
      .pipe(persisted("list-revisions"));
    const page = yield* Effect.forEach(rows.slice(0, limit), decodeStoredSummary).pipe(
      persisted("list-revisions-decode"),
    );
    const last = page.at(-1);
    return {
      revisions: page,
      nextCursor:
        rows.length > limit && last
          ? `${last.publishedAt}${REVISION_CURSOR_SEPARATOR}${last.revisionId}`
          : null,
    };
  });

  const publish: ConnectRegistry["Service"]["publish"] = Effect.fn("relay.registry.publish")(
    function* (input) {
      const verified = verifyPortableRevision(input.packageId, input.request.revision);
      if (Result.isFailure(verified)) return yield* verified.failure;
      const revision = verified.success;
      yield* Effect.annotateCurrentSpan({
        "relay.registry.file_count": revision.files.length,
        "relay.registry.total_bytes": revision.totalBytes,
      });
      const publishedAt = yield* now;
      return yield* inAccountTransaction(
        input.userId,
        Effect.gen(function* () {
          const existing = yield* findRevision(input.userId, input.packageId, revision.revisionId);
          if (existing) return { revision: existing, created: false };

          const [usage] = yield* db
            .select({ revisions: count(), bytes: sum(relayRegistryRevisions.totalBytes) })
            .from(relayRegistryRevisions)
            .where(eq(relayRegistryRevisions.userId, input.userId));
          if (Number(usage?.revisions ?? 0) >= CONNECT_REGISTRY_LIMITS.accountRevisions) {
            return yield* limitExceeded(
              "account_revisions",
              CONNECT_REGISTRY_LIMITS.accountRevisions,
            );
          }
          if (
            Number(usage?.bytes ?? 0) + revision.totalBytes >
            CONNECT_REGISTRY_LIMITS.accountStoredBytes
          ) {
            return yield* limitExceeded(
              "account_bytes",
              CONNECT_REGISTRY_LIMITS.accountStoredBytes,
            );
          }

          const row = {
            userId: input.userId,
            packageId: input.packageId,
            revisionId: revision.revisionId,
            version: revision.version,
            name: revision.name,
            fileCount: revision.files.length,
            totalBytes: revision.totalBytes,
            sourceEnvironmentId: input.request.sourceEnvironmentId ?? null,
            publishedAt,
            publisherUserId: input.publisher?.userId ?? null,
            publisherUsername: input.publisher?.username ?? null,
          };
          yield* db.insert(relayRegistryRevisions).values(row);
          yield* db.insert(relayRegistryRevisionFiles).values(
            revision.files.map(({ file, content }) => ({
              userId: input.userId,
              packageId: input.packageId,
              revisionId: revision.revisionId,
              path: file.path,
              size: file.size,
              executable: file.executable,
              sha256: file.sha256,
              content,
            })),
          );
          const { userId: _userId, ...summary } = row;
          return {
            revision: yield* decodeStoredSummary({
              ...summary,
              publisherDisplayName: input.publisher?.displayName ?? null,
            }),
            created: true,
          };
        }),
      ).pipe(persisted("publish"));
    },
  );

  const pull: ConnectRegistry["Service"]["pull"] = Effect.fn("relay.registry.pull")(
    function* (input) {
      // One statement reads one snapshot, so a removal committing mid-pull cannot split the
      // summary from its files.
      const rows = yield* db
        .select({
          ...revisionColumns,
          path: relayRegistryRevisionFiles.path,
          size: relayRegistryRevisionFiles.size,
          executable: relayRegistryRevisionFiles.executable,
          sha256: relayRegistryRevisionFiles.sha256,
          content: relayRegistryRevisionFiles.content,
        })
        .from(relayRegistryRevisions)
        .leftJoin(wsConnectUsers, publisherMatch)
        .leftJoin(
          relayRegistryRevisionFiles,
          and(
            eq(relayRegistryRevisionFiles.userId, relayRegistryRevisions.userId),
            eq(relayRegistryRevisionFiles.packageId, relayRegistryRevisions.packageId),
            eq(relayRegistryRevisionFiles.revisionId, relayRegistryRevisions.revisionId),
          ),
        )
        .where(
          and(
            eq(relayRegistryRevisions.userId, input.userId),
            eq(relayRegistryRevisions.packageId, input.packageId),
            eq(relayRegistryRevisions.revisionId, input.revisionId),
          ),
        )
        .orderBy(asc(relayRegistryRevisionFiles.path))
        .pipe(persisted("pull"));
      const first = rows[0];
      if (!first) return yield* notFound("revision");
      const {
        path: _path,
        size: _size,
        executable: _executable,
        sha256: _sha,
        content: _content,
        ...storedSummary
      } = first;
      const summary = yield* decodeStoredSummary(storedSummary).pipe(persisted("pull-decode"));
      // A revision without file rows decodes a null path and fails here as corrupt storage.
      const portableFiles = yield* Effect.forEach(
        rows,
        ({ path, size, executable, sha256, content }) =>
          decodeFile({ path, size, executable, sha256 }).pipe(
            Effect.map((file) => ({
              file,
              contentBase64: Base64.encode(content ?? new Uint8Array()),
            })),
          ),
      ).pipe(persisted("pull-decode"));
      if (portableFiles.length !== summary.fileCount) {
        return yield* new ConnectRegistryPersistenceError({
          operation: "pull-decode",
          cause: "stored file count differs from the summary",
        });
      }
      return {
        summary,
        revision: {
          schemaVersion: LIBRARY_PORTABLE_SCHEMA_VERSION,
          packageId: input.packageId,
          revisionId: input.revisionId,
          files: portableFiles,
        },
      };
    },
  );

  const removeRevision: ConnectRegistry["Service"]["removeRevision"] = Effect.fn(
    "relay.registry.remove_revision",
  )(function* (input) {
    return yield* inAccountTransaction(
      input.userId,
      Effect.gen(function* () {
        const referencing = yield* db
          .select({ projectId: relayRegistryProjects.projectId })
          .from(relayRegistryProjects)
          .where(
            and(
              eq(relayRegistryProjects.userId, input.userId),
              sql`${relayRegistryProjects.desiredSelection} @> ${selectionProbe(
                input.packageId,
                input.revisionId,
              )}::jsonb`,
            ),
          )
          .orderBy(asc(relayRegistryProjects.projectId));
        if (referencing.length > 0) {
          return yield* conflict("revision_referenced", {
            referencedBy: referencing.map((row) => row.projectId),
          });
        }
        yield* db
          .delete(relayRegistryRevisionFiles)
          .where(
            and(
              eq(relayRegistryRevisionFiles.userId, input.userId),
              eq(relayRegistryRevisionFiles.packageId, input.packageId),
              eq(relayRegistryRevisionFiles.revisionId, input.revisionId),
            ),
          );
        const [removed] = yield* db
          .delete(relayRegistryRevisions)
          .where(
            and(
              eq(relayRegistryRevisions.userId, input.userId),
              eq(relayRegistryRevisions.packageId, input.packageId),
              eq(relayRegistryRevisions.revisionId, input.revisionId),
            ),
          )
          .returning({ name: relayRegistryRevisions.name });
        if (removed) {
          yield* auditTeamChange({
            action: "library.revision_remove",
            targetType: "library_revision",
            targetId: input.revisionId,
            details: { packageId: input.packageId, before: { name: removed.name }, after: null },
          });
        }
        return { removed: removed !== undefined };
      }),
    ).pipe(persisted("remove-revision"));
  });

  type ProjectRow = typeof relayRegistryProjects.$inferSelect;
  type PlacementRow = typeof relayRegistryPlacements.$inferSelect;

  const toPlacement = ({ userId: _u, projectId: _p, ...row }: PlacementRow) => decodePlacement(row);

  const toProject = Effect.fnUntraced(function* (
    { userId: _u, ...row }: ProjectRow,
    placements: ReadonlyArray<PlacementRow>,
  ) {
    return yield* decodeProject({
      ...row,
      placements: placements
        .filter((placement) => placement.projectId === row.projectId)
        .map(({ userId: _pu, projectId: _pp, ...placement }) => placement),
    });
  });

  const placementsFor = (userId: string, projectIds: ReadonlyArray<string>) =>
    projectIds.length === 0
      ? Effect.succeed([] as Array<PlacementRow>)
      : db
          .select()
          .from(relayRegistryPlacements)
          .where(
            and(
              eq(relayRegistryPlacements.userId, userId),
              inArray(relayRegistryPlacements.projectId, [...projectIds]),
            ),
          )
          .orderBy(
            asc(relayRegistryPlacements.projectId),
            asc(relayRegistryPlacements.environmentId),
            asc(relayRegistryPlacements.localProjectId),
          );

  const findProject = (userId: string, projectId: string) =>
    db
      .select()
      .from(relayRegistryProjects)
      .where(
        and(
          eq(relayRegistryProjects.userId, userId),
          eq(relayRegistryProjects.projectId, projectId),
        ),
      )
      .limit(1)
      .pipe(Effect.map((rows) => rows[0] ?? null));

  const loadProject = (userId: string, row: ProjectRow) =>
    placementsFor(userId, [row.projectId]).pipe(Effect.flatMap((rows) => toProject(row, rows)));

  const listProjects: ConnectRegistry["Service"]["listProjects"] = Effect.fn(
    "relay.registry.list_projects",
  )(function* (input) {
    const limit = pageSize(input);
    const rows = yield* db
      .select()
      .from(relayRegistryProjects)
      .where(
        and(
          eq(relayRegistryProjects.userId, input.userId),
          input.cursor === undefined
            ? undefined
            : gt(relayRegistryProjects.projectId, input.cursor),
        ),
      )
      .orderBy(asc(relayRegistryProjects.projectId))
      .limit(limit + 1)
      .pipe(persisted("list-projects"));
    const page = rows.slice(0, limit);
    const placements = yield* placementsFor(
      input.userId,
      page.map((row) => row.projectId),
    ).pipe(persisted("list-placements"));
    const projects = yield* Effect.forEach(page, (row) => toProject(row, placements)).pipe(
      persisted("list-projects-decode"),
    );
    return { projects, nextCursor: rows.length > limit ? page.at(-1)!.projectId : null };
  });

  const registerProject: ConnectRegistry["Service"]["registerProject"] = Effect.fn(
    "relay.registry.register_project",
  )(function* (input) {
    const { request } = input;
    const at = yield* now;
    return yield* inAccountTransaction(
      input.userId,
      Effect.gen(function* () {
        const existing = yield* findProject(input.userId, request.projectId);
        if (existing) {
          const identical =
            existing.name === request.name &&
            sameJson(existing.gitReference, request.gitReference) &&
            sameJson(existing.desiredSelection, request.desiredSelection);
          if (!identical) {
            return yield* conflict("project_exists", { currentRevision: existing.revision });
          }
          return { project: yield* loadProject(input.userId, existing), created: false };
        }
        if (input.requirePublishedSelection) {
          yield* checkPublishedSelection(input.userId, request.desiredSelection);
        }
        const [usage] = yield* db
          .select({ projects: count() })
          .from(relayRegistryProjects)
          .where(eq(relayRegistryProjects.userId, input.userId));
        if (Number(usage?.projects ?? 0) >= CONNECT_REGISTRY_LIMITS.accountProjects) {
          return yield* limitExceeded("account_projects", CONNECT_REGISTRY_LIMITS.accountProjects);
        }
        const [row] = yield* db
          .insert(relayRegistryProjects)
          .values({
            userId: input.userId,
            projectId: request.projectId,
            name: request.name,
            gitReference: request.gitReference,
            desiredSelection: request.desiredSelection,
            revision: yield* nextRevision(input.userId),
            createdAt: at,
            updatedAt: at,
          })
          .returning();
        if (!row) return yield* Effect.die("PostgreSQL did not return the new Library project");
        yield* auditTeamChange({
          action: "library.project_create",
          targetType: "library_project",
          targetId: row.projectId,
          details: { before: null, after: { name: row.name, revision: row.revision } },
        });
        return { project: yield* toProject(row, []), created: true };
      }),
    ).pipe(persisted("register-project"));
  });

  const getProject: ConnectRegistry["Service"]["getProject"] = Effect.fn(
    "relay.registry.get_project",
  )(function* (input) {
    const row = yield* findProject(input.userId, input.projectId).pipe(persisted("get-project"));
    if (!row) return yield* notFound("project");
    return yield* loadProject(input.userId, row).pipe(persisted("get-project-placements"));
  });

  const updateProject: ConnectRegistry["Service"]["updateProject"] = Effect.fn(
    "relay.registry.update_project",
  )(function* (input) {
    const { request } = input;
    const at = yield* now;
    return yield* inAccountTransaction(
      input.userId,
      Effect.gen(function* () {
        const existing = yield* findProject(input.userId, input.projectId);
        if (!existing) return yield* notFound("project");
        if (existing.revision !== request.expectedRevision) {
          return yield* conflict("revision_mismatch", { currentRevision: existing.revision });
        }
        if (input.requirePublishedSelection && request.desiredSelection !== undefined) {
          yield* checkPublishedSelection(input.userId, request.desiredSelection);
        }
        const [row] = yield* db
          .update(relayRegistryProjects)
          .set({
            ...(request.name === undefined ? {} : { name: request.name }),
            ...(request.gitReference === undefined ? {} : { gitReference: request.gitReference }),
            ...(request.desiredSelection === undefined
              ? {}
              : { desiredSelection: request.desiredSelection }),
            revision: yield* nextRevision(input.userId),
            updatedAt: at,
          })
          .where(
            and(
              eq(relayRegistryProjects.userId, input.userId),
              eq(relayRegistryProjects.projectId, input.projectId),
              eq(relayRegistryProjects.revision, existing.revision),
            ),
          )
          .returning();
        if (!row) return yield* conflict("revision_mismatch");
        yield* auditTeamChange({
          action: "library.project_update",
          targetType: "library_project",
          targetId: row.projectId,
          details: {
            before: { name: existing.name, revision: existing.revision },
            after: { name: row.name, revision: row.revision },
          },
        });
        return yield* loadProject(input.userId, row);
      }),
    ).pipe(persisted("update-project"));
  });

  const removeProject: ConnectRegistry["Service"]["removeProject"] = Effect.fn(
    "relay.registry.remove_project",
  )(function* (input) {
    return yield* inAccountTransaction(
      input.userId,
      Effect.gen(function* () {
        const existing = yield* findProject(input.userId, input.projectId);
        if (!existing) return { removed: false };
        if (existing.revision !== input.expectedRevision) {
          return yield* conflict("revision_mismatch", { currentRevision: existing.revision });
        }
        yield* db
          .delete(relayRegistryPlacements)
          .where(
            and(
              eq(relayRegistryPlacements.userId, input.userId),
              eq(relayRegistryPlacements.projectId, input.projectId),
            ),
          );
        yield* db
          .delete(relayRegistryProjects)
          .where(
            and(
              eq(relayRegistryProjects.userId, input.userId),
              eq(relayRegistryProjects.projectId, input.projectId),
            ),
          );
        yield* auditTeamChange({
          action: "library.project_remove",
          targetType: "library_project",
          targetId: existing.projectId,
          details: { before: { name: existing.name, revision: existing.revision }, after: null },
        });
        return { removed: true };
      }),
    ).pipe(persisted("remove-project"));
  });

  const placementKey = (input: {
    readonly userId: string;
    readonly projectId: string;
    readonly environmentId: string;
    readonly localProjectId: string;
  }) =>
    and(
      eq(relayRegistryPlacements.userId, input.userId),
      eq(relayRegistryPlacements.projectId, input.projectId),
      eq(relayRegistryPlacements.environmentId, input.environmentId),
      eq(relayRegistryPlacements.localProjectId, input.localProjectId),
    );

  const auditPlacement = Effect.fn("relay.registry.audit_placement")(function* (
    input: {
      readonly projectId: string;
      readonly environmentId: string;
      readonly localProjectId: string;
    },
    before: Pick<PlacementRow, "kind" | "revision"> | null,
    after: Pick<PlacementRow, "kind" | "revision"> | null,
  ) {
    yield* auditTeamChange({
      action: after ? "library.placement_set" : "library.placement_remove",
      targetType: "library_placement",
      targetId: input.localProjectId,
      details: { projectId: input.projectId, environmentId: input.environmentId, before, after },
    });
  });

  const putPlacement: ConnectRegistry["Service"]["putPlacement"] = Effect.fn(
    "relay.registry.put_placement",
  )(function* (input) {
    const { request } = input;
    const appliedSelection = request.observation?.appliedSelection;
    const checkObservation =
      input.requirePublishedSelection && appliedSelection
        ? checkPublishedSelection(input.userId, appliedSelection)
        : Effect.void;
    const at = yield* now;
    return yield* inAccountTransaction(
      input.userId,
      Effect.gen(function* () {
        if (!(yield* findProject(input.userId, input.projectId))) {
          return yield* notFound("project");
        }
        const [existing] = yield* db
          .select()
          .from(relayRegistryPlacements)
          .where(placementKey(input))
          .limit(1);
        if (request.expectedRevision === 0) {
          if (existing) {
            if (
              existing.kind === request.kind &&
              sameJson(existing.observation, request.observation)
            ) {
              return { placement: yield* toPlacement(existing), created: false };
            }
            return yield* conflict("placement_exists", { currentRevision: existing.revision });
          }
          yield* checkObservation;
          const [usage] = yield* db
            .select({ placements: count() })
            .from(relayRegistryPlacements)
            .where(
              and(
                eq(relayRegistryPlacements.userId, input.userId),
                eq(relayRegistryPlacements.projectId, input.projectId),
              ),
            );
          if (Number(usage?.placements ?? 0) >= CONNECT_REGISTRY_LIMITS.projectPlacements) {
            return yield* limitExceeded(
              "project_placements",
              CONNECT_REGISTRY_LIMITS.projectPlacements,
            );
          }
          const [row] = yield* db
            .insert(relayRegistryPlacements)
            .values({
              userId: input.userId,
              projectId: input.projectId,
              environmentId: input.environmentId,
              localProjectId: input.localProjectId,
              kind: request.kind,
              observation: request.observation,
              revision: yield* nextRevision(input.userId),
              linkedAt: at,
              updatedAt: at,
            })
            .returning();
          if (!row) return yield* Effect.die("PostgreSQL did not return the new Library placement");
          yield* auditPlacement(input, null, { kind: row.kind, revision: row.revision });
          return { placement: yield* toPlacement(row), created: true };
        }
        if (!existing) return yield* notFound("placement");
        if (existing.revision !== request.expectedRevision) {
          return yield* conflict("revision_mismatch", { currentRevision: existing.revision });
        }
        yield* checkObservation;
        const [row] = yield* db
          .update(relayRegistryPlacements)
          .set({
            kind: request.kind,
            observation: request.observation,
            revision: yield* nextRevision(input.userId),
            updatedAt: at,
          })
          .where(and(placementKey(input), eq(relayRegistryPlacements.revision, existing.revision)))
          .returning();
        if (!row) return yield* conflict("revision_mismatch");
        yield* auditPlacement(
          input,
          { kind: existing.kind, revision: existing.revision },
          { kind: row.kind, revision: row.revision },
        );
        return { placement: yield* toPlacement(row), created: false };
      }),
    ).pipe(persisted("put-placement"));
  });

  const removePlacement: ConnectRegistry["Service"]["removePlacement"] = Effect.fn(
    "relay.registry.remove_placement",
  )(function* (input) {
    return yield* inAccountTransaction(
      input.userId,
      Effect.gen(function* () {
        const [existing] = yield* db
          .select({
            revision: relayRegistryPlacements.revision,
            kind: relayRegistryPlacements.kind,
          })
          .from(relayRegistryPlacements)
          .where(placementKey(input))
          .limit(1);
        if (!existing) return { removed: false };
        if (input.expectedRevision !== undefined && existing.revision !== input.expectedRevision) {
          return yield* conflict("revision_mismatch", { currentRevision: existing.revision });
        }
        yield* db.delete(relayRegistryPlacements).where(placementKey(input));
        yield* auditPlacement(input, existing, null);
        return { removed: true };
      }),
    ).pipe(persisted("remove-placement"));
  });

  return ConnectRegistry.of({
    listBasePackages,
    listBaseRevisions,
    listPackages: Effect.fn("relay.registry.list_packages_by_query")(function* (input) {
      if (input.includeSkills === "true") {
        return yield* skillReads.listPackages(input).pipe(persisted("list-package-skills"));
      }
      return yield* listBasePackages(input);
    }),
    listRevisions: Effect.fn("relay.registry.list_revisions_by_query")(function* (input) {
      if (input.includeSkills === "true")
        return yield* skillReads.listRevisions(input).pipe(persisted("list-revision-skills"));
      if (input.revisionId !== undefined)
        return yield* new ConnectRegistrySkillQueryError({
          code: "registry_invalid_skill_query",
          reason: "revision-filter-requires-skills",
        });
      return yield* listBaseRevisions(input);
    }),
    publish,
    pull,
    removeRevision,
    listProjects,
    registerProject,
    getProject,
    updateProject,
    removeProject,
    putPlacement,
    removePlacement,
  });
});

export const layer = Layer.effect(ConnectRegistry, make);
