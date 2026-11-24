// @effect-diagnostics-next-line nodeBuiltinImport:off -- The preview confirmation is a digest of the locked state.
import * as NodeCrypto from "node:crypto";

import {
  CONNECT_REGISTRY_LIMITS,
  type ConnectRegistryLimitExceededError,
  ConnectRegistrySpaceForbiddenError,
  WsConnectClosedLibrary,
  WsConnectClosedLibraryDeletePreview,
  WsConnectClosedLibraryError,
  type WsConnectClosedLibraryListQuery,
  type WsConnectClosedLibraryListResponse,
  WsConnectClosedLibraryTransferPreview,
} from "@t3tools/contracts/connectRegistry";
import type { LibraryPackageId, LibraryRevisionId } from "@t3tools/contracts/library";
import type { WsConnectTeamRole } from "@t3tools/contracts/wsConnectAuth";
import { asc, eq } from "drizzle-orm";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as RelayDb from "../db.ts";
import {
  relayRegistryAccounts as accounts,
  relayRegistryPlacements as placements,
  relayRegistryProjects as projects,
  relayRegistryRevisionFiles as files,
  relayRegistryRevisions as revisions,
} from "../persistence/schema.ts";
import { type LockedAccount, requireInstallationAdmin } from "../selfHosted/AdminGuard.ts";
import { persisted } from "../selfHosted/AuthErrors.ts";
import { appendAuditEvent } from "../selfHosted/AuditRecord.ts";
import { lockActiveMembership } from "../selfHosted/LegacyTeam.ts";
import * as LocalAuth from "../selfHosted/LocalAuth.ts";
import { limitExceeded } from "./ConnectRegistry.ts";
import {
  lockRegistryNamespaces,
  privateRegistryNamespace,
  reserveRegistryRevisions,
  teamRegistryNamespace,
} from "./RegistryStorage.ts";

type Bearer = Redacted.Redacted<string>;
type Owner = { readonly userId: string };
type Destination = Owner & { readonly teamId: string };
type Confirmation = { readonly confirmation: string };
type LibraryRead =
  | { readonly collection: "packages" | "projects" | "transfer_preview" }
  | { readonly collection: "revisions"; readonly packageId: LibraryPackageId }
  | { readonly packageId: LibraryPackageId; readonly revisionId: LibraryRevisionId };
type Failure =
  | LocalAuth.Failure
  | WsConnectClosedLibraryError
  | ConnectRegistrySpaceForbiddenError
  | ConnectRegistryLimitExceededError;
type Operation<I, A> = (token: Bearer, input: I) => Effect.Effect<A, Failure>;

export class ClosedLibraries extends Context.Service<
  ClosedLibraries,
  {
    readonly list: Operation<WsConnectClosedLibraryListQuery, WsConnectClosedLibraryListResponse>;
    readonly getLibrary: Operation<Owner, WsConnectClosedLibrary>;
    readonly readLibrary: <A, E, R>(
      token: Bearer,
      userId: string,
      details: LibraryRead,
      read: (namespace: string) => Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | Failure, R>;
    readonly authorizeDisposition: Operation<Owner & { readonly teamId?: string }, void>;
    readonly previewTransfer: Operation<Destination, WsConnectClosedLibraryTransferPreview>;
    readonly confirmTransfer: Operation<Destination & Confirmation, WsConnectClosedLibrary>;
    readonly previewDelete: Operation<Owner, WsConnectClosedLibraryDeletePreview>;
    readonly confirmDelete: Operation<Owner & Confirmation, WsConnectClosedLibrary>;
  }
>()("t3code-relay/registry/ClosedLibraries") {}

const decodeClosedLibrary = Schema.decodeUnknownEffect(WsConnectClosedLibrary);
const decodeTransferPreview = Schema.decodeUnknownEffect(WsConnectClosedLibraryTransferPreview);
const decodeDeletePreview = Schema.decodeUnknownEffect(WsConnectClosedLibraryDeletePreview);
type Tombstone = Omit<WsConnectClosedLibrary, "closedAt" | "displayName"> & {
  readonly closedAt: Date;
  readonly displayName: string | null;
};
const toLibrary = (row: Tombstone) =>
  decodeClosedLibrary({
    ...LocalAuth.accountIdentityView(row),
    closedAt: row.closedAt.toISOString(),
    disposition: row.disposition,
  });
const libraryForConfirmation = ({ displayName: _displayName, ...owner }: WsConnectClosedLibrary) =>
  owner;
const revisionKey = (row: { readonly packageId: string; readonly revisionId: string }) =>
  `${row.packageId}/${row.revisionId}`;
const confirmationFor = (state: unknown) =>
  NodeCrypto.createHash("sha256").update(JSON.stringify(state)).digest("base64url");

const make = Effect.gen(function* () {
  const db = yield* RelayDb.RelayDb;
  const auth = yield* LocalAuth.LocalAuth;
  const sql = db.$client;
  // Package 3 installs the tombstone columns before the relay starts.
  const [storage] = yield* sql<{ ready: boolean }>`
    SELECT count(*) = 3 AS ready FROM pg_catalog.pg_attribute
    WHERE attrelid = 'ws_connect_users'::regclass AND NOT attisdropped
      AND attname IN ('state', 'closed_at', 'library_disposition')
  `.pipe(persisted("closedLibrariesStorage"));
  const requireStorage = storage?.ready
    ? Effect.void
    : Effect.fail(new WsConnectClosedLibraryError({ code: "closed_libraries_unavailable" }));

  const withOwner = Effect.fn("relay.closedLibraries.withOwner")(function* <A, E, R>(
    token: Bearer,
    userId: string,
    lock: "share" | "update",
    use: (
      actor: LockedAccount,
      library: WsConnectClosedLibrary,
      namespace: string,
    ) => Effect.Effect<A, E, R>,
  ) {
    return yield* auth.withAccountSession(
      token,
      { lock, subjectId: userId },
      ({ actor, subject }) =>
        Effect.gen(function* () {
          yield* requireInstallationAdmin(actor);
          yield* requireStorage;
          if (!subject)
            return yield* new WsConnectClosedLibraryError({ code: "closed_library_not_found" });
          const [row] = yield* sql<Tombstone>`
          SELECT user_id AS "userId", username, display_name AS "displayName",
                 closed_at AS "closedAt", library_disposition AS disposition
          FROM ws_connect_users WHERE user_id = ${subject.userId} AND state = 'closed'
        `.pipe(persisted("closedLibrariesOwner"));
          if (!row)
            return yield* new WsConnectClosedLibraryError({ code: "closed_library_not_found" });
          const library = yield* toLibrary(row).pipe(persisted("closedLibrariesOwner"));
          return yield* use(actor, library, privateRegistryNamespace(library.userId));
        }),
    );
  });

  const list = Effect.fn("relay.closedLibraries.list")(function* (
    token: Bearer,
    { cursor, limit = 50 }: WsConnectClosedLibraryListQuery,
  ) {
    return yield* auth.withAccountSession(token, { lock: "share" }, ({ actor }) =>
      Effect.gen(function* () {
        yield* requireInstallationAdmin(actor);
        yield* requireStorage;
        const rows = yield* sql<Tombstone>`
          SELECT user_id AS "userId", username, display_name AS "displayName",
                 closed_at AS "closedAt", library_disposition AS disposition
          FROM ws_connect_users
          WHERE state = 'closed' AND (${cursor ?? null}::uuid IS NULL OR user_id > ${cursor ?? null}::uuid)
          ORDER BY user_id LIMIT ${limit + 1}
        `.pipe(persisted("closedLibrariesList"));
        const libraries = yield* Effect.forEach(rows.slice(0, limit), toLibrary).pipe(
          persisted("closedLibrariesList"),
        );
        return { libraries, nextCursor: rows.length > limit ? libraries.at(-1)!.userId : null };
      }),
    );
  });

  const getLibrary = Effect.fn("relay.closedLibraries.getLibrary")(function* (
    token: Bearer,
    { userId }: Owner,
  ) {
    return yield* withOwner(token, userId, "share", (_actor, library) => Effect.succeed(library));
  });

  const recordRead = Effect.fn("relay.closedLibraries.recordRead")(
    (actor: LockedAccount, userId: string, details: LibraryRead) =>
      appendAuditEvent(db, {
        actor,
        action: "revisionId" in details ? "library.pull" : "library.inspect",
        targetType: "closed_library",
        targetId: userId,
        details,
      }),
    persisted("closedLibrariesRecordRead"),
  );

  const readLibrary = Effect.fn("relay.closedLibraries.readLibrary")(function* <A, E, R>(
    token: Bearer,
    userId: string,
    details: LibraryRead,
    read: (namespace: string) => Effect.Effect<A, E, R>,
  ) {
    return yield* withOwner(token, userId, "share", (actor, library, namespace) =>
      read(namespace).pipe(
        Effect.tap(() =>
          library.disposition === "kept" || "revisionId" in details
            ? recordRead(actor, library.userId, details)
            : Effect.void,
        ),
      ),
    );
  });

  const requireDestination = Effect.fn("relay.closedLibraries.requireDestination")(function* (
    actor: LockedAccount,
    teamId: string,
  ) {
    const membership = yield* lockActiveMembership(db, actor.userId, teamId).pipe(
      persisted("closedLibrariesDestination"),
    );
    if (membership?.role !== "admin") {
      return yield* new ConnectRegistrySpaceForbiddenError({ code: "registry_space_forbidden" });
    }
    return { teamId: membership.teamId, name: membership.name };
  });

  const requireKept = (library: WsConnectClosedLibrary) =>
    library.disposition === "kept"
      ? Effect.void
      : Effect.fail(new WsConnectClosedLibraryError({ code: "closed_library_disposed" }));

  const authorizeDisposition = Effect.fn("relay.closedLibraries.authorizeDisposition")(function* (
    token: Bearer,
    { userId, teamId }: Owner & { readonly teamId?: string },
  ) {
    yield* withOwner(token, userId, "share", (actor, library) =>
      Effect.gen(function* () {
        yield* requireKept(library);
        if (teamId !== undefined) yield* requireDestination(actor, teamId);
      }),
    );
  });

  const inventory = Effect.fn("relay.closedLibraries.inventory")(function* (namespace: string) {
    const storedRevisions = yield* db
      .select()
      .from(revisions)
      .where(eq(revisions.userId, namespace))
      .orderBy(asc(revisions.packageId), asc(revisions.revisionId));
    const storedProjects = yield* db
      .select({ projectId: projects.projectId, name: projects.name, revision: projects.revision })
      .from(projects)
      .where(eq(projects.userId, namespace))
      .orderBy(asc(projects.projectId));
    const [clock] = yield* db
      .select({ value: accounts.revisionClock })
      .from(accounts)
      .where(eq(accounts.userId, namespace));
    return { revisions: storedRevisions, projects: storedProjects, clock: clock?.value ?? 0 };
  });

  const sourceInventory = Effect.fn("relay.closedLibraries.sourceInventory")(function* (
    namespace: string,
  ) {
    const source = yield* inventory(namespace);
    const storedPlacements = yield* db
      .select({
        projectId: placements.projectId,
        environmentId: placements.environmentId,
        localProjectId: placements.localProjectId,
        kind: placements.kind,
        revision: placements.revision,
      })
      .from(placements)
      .where(eq(placements.userId, namespace))
      .orderBy(
        asc(placements.projectId),
        asc(placements.environmentId),
        asc(placements.localProjectId),
      );
    return { ...source, placements: storedPlacements };
  });

  const differingFiles = (source: string, destination: string) => sql`
    WITH shared AS (
      SELECT private.package_id, private.revision_id
      FROM relay_registry_revisions private JOIN relay_registry_revisions team
        USING (package_id, revision_id)
      WHERE private.user_id = ${source} AND team.user_id = ${destination}
    ), source_files AS (
      SELECT package_id, revision_id, path, size, executable, sha256, content
      FROM relay_registry_revision_files JOIN shared USING (package_id, revision_id)
      WHERE user_id = ${source}
    ), destination_files AS (
      SELECT package_id, revision_id, path, size, executable, sha256, content
      FROM relay_registry_revision_files JOIN shared USING (package_id, revision_id)
      WHERE user_id = ${destination}
    )
    SELECT 1 FROM source_files s FULL JOIN destination_files d USING (package_id, revision_id, path)
    WHERE s.path IS NULL OR d.path IS NULL OR
      ROW(s.size, s.executable, s.sha256, s.content) IS DISTINCT FROM
      ROW(d.size, d.executable, d.sha256, d.content)
    LIMIT 1
  `;

  const unpublishedPins = (source: string, destination: string) => sql`
    SELECT 1 FROM relay_registry_projects project
    CROSS JOIN LATERAL jsonb_to_recordset(project.desired_selection) AS pin("packageId" text, "revisionId" text)
    WHERE project.user_id = ${source} AND NOT EXISTS (
      SELECT 1 FROM relay_registry_revisions revision
      WHERE revision.user_id IN (${source}, ${destination})
        AND revision.package_id = pin."packageId" AND revision.revision_id = pin."revisionId"
    ) LIMIT 1
  `;

  const getTransferPlan = Effect.fn("relay.closedLibraries.transferPlan")(function* (
    actor: LockedAccount,
    library: WsConnectClosedLibrary,
    namespace: string,
    team: { readonly teamId: string; readonly name: string },
  ) {
    const destination = teamRegistryNamespace(team.teamId);
    yield* lockRegistryNamespaces(db, [namespace, destination]).pipe(
      persisted("closedLibrariesLock"),
    );
    const source = yield* sourceInventory(namespace).pipe(persisted("closedLibrariesInventory"));
    const target = yield* inventory(destination).pipe(persisted("closedLibrariesInventory"));
    const existingProjects = new Set(target.projects.map(({ projectId }) => projectId));
    if (source.projects.some(({ projectId }) => existingProjects.has(projectId))) {
      return yield* new WsConnectClosedLibraryError({ code: "closed_library_project_collision" });
    }
    const existingRevisions = new Map(target.revisions.map((row) => [revisionKey(row), row]));
    const unique = source.revisions.filter((row) => !existingRevisions.has(revisionKey(row)));
    const deduplicatedRevisions = source.revisions.length - unique.length;
    if (deduplicatedRevisions > 0) {
      for (const row of source.revisions) {
        const existing = existingRevisions.get(revisionKey(row));
        if (
          existing &&
          (row.name !== existing.name ||
            row.version !== existing.version ||
            row.totalBytes !== existing.totalBytes ||
            row.fileCount !== existing.fileCount)
        ) {
          return yield* new WsConnectClosedLibraryError({
            code: "closed_library_revision_collision",
          });
        }
      }
      const [difference] = yield* differingFiles(namespace, destination).pipe(
        persisted("closedLibrariesCompareFiles"),
      );
      if (difference)
        return yield* new WsConnectClosedLibraryError({
          code: "closed_library_revision_collision",
        });
    }
    const limits = CONNECT_REGISTRY_LIMITS;
    if (target.revisions.length + unique.length > limits.accountRevisions) {
      return yield* limitExceeded("account_revisions", limits.accountRevisions);
    }
    const totalBytes = [...target.revisions, ...unique].reduce(
      (sum, row) => sum + row.totalBytes,
      0,
    );
    if (totalBytes > limits.accountStoredBytes) {
      return yield* limitExceeded("account_bytes", limits.accountStoredBytes);
    }
    if (target.projects.length + source.projects.length > limits.accountProjects) {
      return yield* limitExceeded("account_projects", limits.accountProjects);
    }
    const [missingPin] = yield* unpublishedPins(namespace, destination).pipe(
      persisted("closedLibrariesCheckPins"),
    );
    if (missingPin)
      return yield* new WsConnectClosedLibraryError({
        code: "closed_library_unpublished_selection",
      });
    const members = yield* sql<{ userId: string; role: WsConnectTeamRole }>`
      SELECT member.user_id AS "userId", member.role FROM ws_connect_team_members member
      JOIN ws_connect_users account ON account.user_id = member.user_id
      WHERE member.team_id = ${team.teamId} AND account.enabled ORDER BY member.user_id
    `.pipe(persisted("closedLibrariesAudience"));
    return {
      destination,
      source,
      deduplicatedRevisions,
      preview: yield* decodeTransferPreview({
        library,
        visibility: { ...team, audience: "active_team_members", memberCount: members.length },
        revisions: source.revisions.map(({ packageId, revisionId, version, name }) => ({
          packageId,
          revisionId,
          version,
          name,
          action: existingRevisions.has(revisionKey({ packageId, revisionId }))
            ? "deduplicate"
            : "move",
        })),
        projects: source.projects,
        placementsToUnlink: source.placements,
        confirmation: confirmationFor([
          "transfer",
          actor.userId,
          libraryForConfirmation(library),
          team,
          members,
          source,
          target,
        ]),
      }).pipe(persisted("closedLibrariesTransferPreview")),
    };
  });

  const previewTransfer = Effect.fn("relay.closedLibraries.previewTransfer")(function* (
    token: Bearer,
    { userId, teamId }: Destination,
  ) {
    return yield* withOwner(token, userId, "share", (actor, library, namespace) =>
      Effect.gen(function* () {
        yield* requireKept(library);
        const team = yield* requireDestination(actor, teamId);
        const { preview } = yield* getTransferPlan(actor, library, namespace, team);
        yield* recordRead(actor, library.userId, { collection: "transfer_preview" });
        return preview;
      }),
    );
  });

  const copyRevisions = (source: string, destination: string) => sql`
    WITH copied AS (
      INSERT INTO relay_registry_revisions
        (user_id, package_id, revision_id, version, name, file_count, total_bytes,
         source_environment_id, published_at, publisher_user_id, publisher_username)
      SELECT ${destination}, package_id, revision_id, version, name, file_count, total_bytes,
             source_environment_id, published_at, publisher_user_id, publisher_username
      FROM relay_registry_revisions WHERE user_id = ${source}
      ON CONFLICT (user_id, package_id, revision_id) DO NOTHING
      RETURNING package_id, revision_id
    )
    INSERT INTO relay_registry_revision_files
      (user_id, package_id, revision_id, path, size, executable, sha256, content)
    SELECT ${destination}, package_id, revision_id, path, size, executable, sha256, content
    FROM relay_registry_revision_files JOIN copied USING (package_id, revision_id)
    WHERE user_id = ${source}
  `;

  const copyProjects = Effect.fn("relay.closedLibraries.copyProjects")(function* (
    namespace: string,
    destination: string,
    count: number,
    floor: number,
  ) {
    if (count === 0) return;
    // Stale compare-and-set writes from either namespace must miss the moved projects.
    const last = yield* reserveRegistryRevisions(db, destination, count, floor);
    const at = DateTime.formatIso(yield* DateTime.now);
    yield* sql`
      INSERT INTO relay_registry_projects
        (user_id, project_id, name, git_reference, desired_selection, revision, created_at, updated_at)
      SELECT ${destination}, project_id, name, git_reference, desired_selection,
             ${last - count}::integer + row_number() OVER (ORDER BY project_id), created_at, ${at}
      FROM relay_registry_projects WHERE user_id = ${namespace}
    `;
  });

  const purge = Effect.fn("relay.closedLibraries.purge")(function* (namespace: string) {
    yield* db.delete(placements).where(eq(placements.userId, namespace));
    yield* db.delete(projects).where(eq(projects.userId, namespace));
    yield* db.delete(files).where(eq(files.userId, namespace));
    yield* db.delete(revisions).where(eq(revisions.userId, namespace));
    yield* db.delete(accounts).where(eq(accounts.userId, namespace));
  });

  const recordDisposition = Effect.fn("relay.closedLibraries.recordDisposition")(function* (
    actor: LockedAccount,
    library: WsConnectClosedLibrary,
    source: Effect.Success<ReturnType<typeof sourceInventory>>,
    transfer?: { readonly teamId: string; readonly deduplicatedRevisions: number },
  ) {
    const disposition = transfer ? ("transferred" as const) : ("deleted" as const);
    yield* sql`UPDATE ws_connect_users SET library_disposition = ${disposition} WHERE user_id = ${library.userId}`;
    yield* appendAuditEvent(db, {
      actor,
      ...(transfer ? { teamId: transfer.teamId } : {}),
      action: transfer ? "library.transfer" : "library.delete",
      targetType: "closed_library",
      targetId: library.userId,
      details: {
        before: { libraryDisposition: library.disposition },
        after: { libraryDisposition: disposition },
        revisions: source.revisions.length,
        projects: source.projects.length,
        placementsUnlinked: source.placements.length,
        ...(transfer ? { deduplicatedRevisions: transfer.deduplicatedRevisions } : {}),
      },
    });
    return { ...library, disposition };
  });

  const confirmTransfer = Effect.fn("relay.closedLibraries.confirmTransfer")(function* (
    token: Bearer,
    input: Destination & Confirmation,
  ) {
    return yield* withOwner(token, input.userId, "update", (actor, library, namespace) =>
      Effect.gen(function* () {
        yield* requireKept(library);
        const team = yield* requireDestination(actor, input.teamId);
        const { preview, source, destination, deduplicatedRevisions } = yield* getTransferPlan(
          actor,
          library,
          namespace,
          team,
        );
        if (preview.confirmation !== input.confirmation) {
          return yield* new WsConnectClosedLibraryError({ code: "closed_library_preview_stale" });
        }
        yield* copyRevisions(namespace, destination).pipe(
          persisted("closedLibrariesCopyRevisions"),
        );
        yield* copyProjects(namespace, destination, source.projects.length, source.clock).pipe(
          persisted("closedLibrariesCopyProjects"),
        );
        yield* purge(namespace).pipe(persisted("closedLibrariesPurge"));
        return yield* recordDisposition(actor, library, source, {
          teamId: team.teamId,
          deduplicatedRevisions,
        }).pipe(persisted("closedLibrariesRecordTransfer"));
      }),
    );
  });

  const getDeletePlan = Effect.fn("relay.closedLibraries.deletePlan")(function* (
    actor: LockedAccount,
    library: WsConnectClosedLibrary,
    namespace: string,
  ) {
    yield* requireKept(library);
    yield* lockRegistryNamespaces(db, [namespace]).pipe(persisted("closedLibrariesLock"));
    const source = yield* sourceInventory(namespace).pipe(persisted("closedLibrariesInventory"));
    return {
      source,
      preview: yield* decodeDeletePreview({
        library,
        revisions: source.revisions.length,
        projects: source.projects.length,
        placementsToUnlink: source.placements.length,
        confirmation: confirmationFor([
          "delete",
          actor.userId,
          libraryForConfirmation(library),
          source,
        ]),
      }).pipe(persisted("closedLibrariesDeletePreview")),
    };
  });

  const previewDelete = Effect.fn("relay.closedLibraries.previewDelete")(function* (
    token: Bearer,
    { userId }: Owner,
  ) {
    return yield* withOwner(token, userId, "share", (actor, library, namespace) =>
      getDeletePlan(actor, library, namespace).pipe(Effect.map(({ preview }) => preview)),
    );
  });

  const confirmDelete = Effect.fn("relay.closedLibraries.confirmDelete")(function* (
    token: Bearer,
    { userId, confirmation }: Owner & Confirmation,
  ) {
    return yield* withOwner(token, userId, "update", (actor, library, namespace) =>
      Effect.gen(function* () {
        const { preview, source } = yield* getDeletePlan(actor, library, namespace);
        if (preview.confirmation !== confirmation)
          return yield* new WsConnectClosedLibraryError({ code: "closed_library_preview_stale" });
        yield* purge(namespace).pipe(persisted("closedLibrariesPurge"));
        return yield* recordDisposition(actor, library, source).pipe(
          persisted("closedLibrariesRecordDelete"),
        );
      }),
    );
  });

  return ClosedLibraries.of({
    list,
    getLibrary,
    readLibrary,
    authorizeDisposition,
    previewTransfer,
    confirmTransfer,
    previewDelete,
    confirmDelete,
  });
});

export const layer = Layer.effect(ClosedLibraries, make);
