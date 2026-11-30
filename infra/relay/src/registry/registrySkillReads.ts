import { and, asc, desc, eq, gt, gte, lt, lte, or, sql, type SQLWrapper } from "drizzle-orm";
import {
  CONNECT_REGISTRY_LIMITS,
  ConnectRegistryNotFoundError,
  ConnectRegistryRevisionSummary,
  ConnectRegistrySkillQueryError,
  type ConnectRegistryListPackagesQuery,
  type ConnectRegistryListPackagesResponse,
  type ConnectRegistryListRevisionsQuery,
  type ConnectRegistryListRevisionsResponse,
  type ConnectRegistryPackageSummary,
  type ConnectRegistrySkillSummary,
  type ConnectRegistrySkillSummaryStatus,
} from "@t3tools/contracts/connectRegistry";
import {
  LIBRARY_PACKAGE_MANIFEST_FILE,
  LibraryComponentId,
  LibraryPackageId,
  LibraryRevisionFile,
  LibraryRevisionId,
  checkLibraryFileNamespace,
  isPortablePackagePath,
} from "@t3tools/contracts/library";
import { isForbiddenPortableName } from "@t3tools/contracts/libraryPortable";
import { WsConnectAccountIdentity } from "@t3tools/contracts/wsConnectAuth";
import { readVerifiedLibrarySkillManifest } from "@t3tools/shared/librarySkillManifest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as RelayDb from "../db.ts";
import {
  relayRegistryRevisionFiles as files,
  relayRegistryRevisions as revisions,
} from "../persistence/schema.ts";
import { wsConnectUsers } from "../persistence/wsConnectAuthSchema.ts";
import { sha256Digest } from "./portableRevision.ts";

const DEFAULT_SKILL_PAGE_SIZE = 25;
const PAGE_READ_BYTES = 4 * 1024 * 1024;
const COLD_READ_BYTES = CONNECT_REGISTRY_LIMITS.revisionDecodedBytes;
const PAGE_BYTES = 512 * 1024;
const CURSOR_BYTES = 512;
const PATH_BYTES = 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

const compare = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);
const jsonBytes = (value: unknown) => encoder.encode(JSON.stringify(value)).byteLength;
const isPackageId = Schema.is(LibraryPackageId);
const isRevisionId = Schema.is(LibraryRevisionId);
const isComponentId = Schema.is(LibraryComponentId);
const decodeFile = Schema.decodeUnknownOption(LibraryRevisionFile);
const decodePublisher = Schema.decodeUnknownOption(WsConnectAccountIdentity);
const isPublishedAt = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length <= 64 &&
  Option.exists(DateTime.make(value), (date) => DateTime.formatIso(date) === value);
const decodeSummary = Schema.decodeUnknownEffect(
  Schema.Struct({
    ...ConnectRegistryRevisionSummary.fields,
    publishedAt: Schema.String.check(
      Schema.makeFilter(isPublishedAt, { expected: "the stored ISO publication date" }),
    ),
  }),
);

type PackageCursor = readonly [1, "p", string, LibraryPackageId];
type RevisionCursor = readonly [
  1,
  "r",
  string,
  string,
  LibraryRevisionId,
  LibraryComponentId | null,
  boolean,
];
type Cursor = PackageCursor | RevisionCursor;
type BindingInput = readonly [
  namespace: string,
  packageId: LibraryPackageId | null,
  revisionId: LibraryRevisionId | null,
  mode: "packages" | "history" | "exact",
];
const bindingFor = (key: BindingInput) =>
  sha256Digest(encoder.encode(JSON.stringify(key))).slice(7, 39);
const encodeCursor = (cursor: Cursor) => Base64Url.encode(JSON.stringify(cursor));
const invalidCursor = () =>
  new ConnectRegistrySkillQueryError({
    code: "registry_invalid_skill_query",
    reason: "cursor-invalid",
  });

function parseCursor(value: string, binding: string): Cursor | undefined {
  if (!/^[A-Za-z0-9_-]{1,512}$/u.test(value)) return undefined;
  const bytes = Base64Url.decode(value);
  if (Result.isFailure(bytes) || Base64Url.encode(bytes.success) !== value) return undefined;
  try {
    const json: unknown = JSON.parse(decoder.decode(bytes.success));
    if (!Array.isArray(json)) return undefined;
    const [version, type, scope, key, revisionId, componentId, complete] =
      json as readonly unknown[];
    if (version !== 1 || scope !== binding) return undefined;
    if (type === "p" && json.length === 4 && isPackageId(key)) return [1, type, binding, key];
    if (
      type === "r" &&
      json.length === 7 &&
      isPublishedAt(key) &&
      isRevisionId(revisionId) &&
      (componentId === null || isComponentId(componentId)) &&
      typeof complete === "boolean"
    ) {
      return [1, type, binding, key, revisionId, componentId, complete];
    }
  } catch {
    return undefined;
  }
  return undefined;
}

type SkillManifest = {
  readonly name: string | null;
  readonly version: string | null;
  readonly summaryStatus: ConnectRegistrySkillSummaryStatus;
  readonly skills: readonly ConnectRegistrySkillSummary[];
};
const statusOnly = (
  summaryStatus: Exclude<ConnectRegistrySkillSummaryStatus, "ok">,
): SkillManifest => ({ name: null, version: null, skills: [], summaryStatus });
const manifestColumns = {
  manifestSize: files.size,
  manifestSha256: files.sha256,
  manifestExecutable: files.executable,
};
type StoredCandidate = Pick<
  typeof revisions.$inferSelect,
  | "packageId"
  | "revisionId"
  | "fileCount"
  | "totalBytes"
  | "sourceEnvironmentId"
  | "publishedAt"
  | "publisherUserId"
  | "publisherUsername"
> & {
  readonly publisherDisplayName: string | null;
  readonly manifestSize: number | null;
  readonly manifestSha256: string | null;
  readonly manifestExecutable: boolean | null;
};
type ReadBudget = { readonly cold: boolean; remaining: number };

function fitSkills(skills: readonly ConnectRegistrySkillSummary[], room: number) {
  const chunk: ConnectRegistrySkillSummary[] = [];
  for (const skill of skills) {
    room -= jsonBytes(skill) + Number(chunk.length > 0);
    if (room < 0) break;
    chunk.push(skill);
  }
  return chunk;
}

const revisionColumns = {
  packageId: revisions.packageId,
  revisionId: revisions.revisionId,
  fileCount: revisions.fileCount,
  totalBytes: revisions.totalBytes,
  sourceEnvironmentId: revisions.sourceEnvironmentId,
  publishedAt: revisions.publishedAt,
  publisherUserId: revisions.publisherUserId,
  publisherUsername: revisions.publisherUsername,
  publisherDisplayName: wsConnectUsers.displayName,
};
const publisherMatch = eq(revisions.publisherUserId, wsConnectUsers.userId);
const revisionKey = (
  userId: string,
  packageId: string | SQLWrapper,
  revisionId: string | SQLWrapper,
) =>
  and(eq(files.userId, userId), eq(files.packageId, packageId), eq(files.revisionId, revisionId));
const manifestKey = (
  userId: string,
  packageId: string | SQLWrapper,
  revisionId: string | SQLWrapper,
) => and(revisionKey(userId, packageId, revisionId), eq(files.path, LIBRARY_PACKAGE_MANIFEST_FILE));

export function makeRegistrySkillReads(db: RelayDb.RelayDb["Service"]) {
  const readManifest = Effect.fn("relay.registry.read_skill_manifest")(function* (
    userId: string,
    packageId: LibraryPackageId,
    revisionId: LibraryRevisionId,
    row: StoredCandidate,
    budget: ReadBudget,
  ) {
    if (row.manifestSize === null) return statusOnly("manifest-missing");
    const descriptor = decodeFile({
      path: LIBRARY_PACKAGE_MANIFEST_FILE,
      size: row.manifestSize,
      sha256: row.manifestSha256,
      executable: row.manifestExecutable,
    });
    if (Option.isNone(descriptor)) return statusOnly("manifest-invalid");
    const { size } = descriptor.value;
    if (size > COLD_READ_BYTES) return statusOnly("too-large");
    if (size > budget.remaining) return undefined;

    const boundedPaths = db
      .select({ path: files.path })
      .from(files)
      .where(revisionKey(userId, packageId, revisionId))
      .orderBy(asc(files.path))
      .limit(CONNECT_REGISTRY_LIMITS.revisionFiles + 1)
      .as("skill_paths");
    const pathLength = sql<number>`octet_length(${boundedPaths.path})`;
    const pathRoom = budget.remaining - size;
    const pathRows = yield* db
      .select({
        path: sql<string | null>`CASE WHEN sum(${pathLength}) OVER () <= ${pathRoom}
        AND ${pathLength} <= ${PATH_BYTES} THEN ${boundedPaths.path} END`,
        bytes: pathLength.mapWith(Number),
      })
      .from(boundedPaths);
    budget.remaining -= pathRows.reduce(
      (bytes, row) => bytes + (row.path === null ? 0 : row.bytes),
      0,
    );
    if (pathRows.length === 0) return statusOnly("manifest-missing");
    if (
      pathRows.length > CONNECT_REGISTRY_LIMITS.revisionFiles ||
      pathRows.length !== row.fileCount ||
      pathRows.some(({ bytes }) => bytes > PATH_BYTES)
    ) {
      return statusOnly("manifest-invalid");
    }
    const paths = pathRows.flatMap(({ path }) => (path === null ? [] : [path]));
    if (paths.length !== pathRows.length) return budget.cold ? statusOnly("too-large") : undefined;
    if (
      paths.some(
        (path) => !isPortablePackagePath(path) || path.split("/").some(isForbiddenPortableName),
      ) ||
      checkLibraryFileNamespace(paths.map((path) => ({ path }))) !== null
    ) {
      return statusOnly("manifest-invalid");
    }
    if (!paths.includes(LIBRARY_PACKAGE_MANIFEST_FILE)) return statusOnly("manifest-missing");

    const [manifest] = yield* db
      .select({
        bytes: sql<Uint8Array | null>`CASE WHEN octet_length(${files.content}) = ${size}
        THEN substring(${files.content} from 1 for ${size}) END`,
      })
      .from(files)
      .where(and(manifestKey(userId, packageId, revisionId), lte(files.size, size)))
      .limit(1);
    if (manifest === undefined) return statusOnly("manifest-missing");
    if (manifest.bytes === null) return statusOnly("manifest-invalid");
    budget.remaining -= manifest.bytes.byteLength;
    const verified = readVerifiedLibrarySkillManifest({
      packageId,
      descriptor: descriptor.value,
      bytes: manifest.bytes,
      paths,
    });
    if (Result.isFailure(verified)) return statusOnly(verified.failure);
    const skills = verified.success.components
      .filter((component) => component.kind === "skill")
      .sort((a, b) => compare(a.id, b.id))
      .map((component) => {
        const description = component.description
          ?.trim()
          .slice(0, 256)
          .replace(/[\uD800-\uDBFF]$/u, "")
          .trimEnd();
        return {
          componentId: component.id,
          name: component.name ?? component.id,
          ...(description ? { description } : {}),
        };
      });
    return {
      name: verified.success.name ?? null,
      version: verified.success.version ?? null,
      summaryStatus: "ok",
      skills,
    } satisfies SkillManifest;
  });

  const readCandidate = Effect.fn("relay.registry.read_skill_candidate")(function* (
    userId: string,
    row: StoredCandidate,
    budget: ReadBudget,
  ) {
    const publisherFields = { userId: row.publisherUserId, username: row.publisherUsername };
    const publisher = Option.getOrUndefined(
      decodePublisher({
        ...publisherFields,
        ...(row.publisherDisplayName === null ? {} : { displayName: row.publisherDisplayName }),
      }),
    );
    const summary = yield* decodeSummary({
      ...row,
      name: null,
      version: null,
      ...(publisher === undefined ? {} : { publisher }),
    });
    const manifest = yield* readManifest(
      userId,
      summary.packageId,
      summary.revisionId,
      row,
      budget,
    );
    return manifest === undefined ? undefined : { ...summary, ...manifest };
  });

  const listPackages = Effect.fn("relay.registry.list_package_skills")(function* (
    input: ConnectRegistryListPackagesQuery & { readonly userId: string },
  ) {
    const limit = input.limit ?? DEFAULT_SKILL_PAGE_SIZE;
    const binding = bindingFor([input.userId, null, null, "packages"]);
    const cursor = input.cursor === undefined ? undefined : parseCursor(input.cursor, binding);
    if (input.cursor !== undefined && cursor?.[1] !== "p") return yield* invalidCursor();
    const ranked = db
      .select({
        ...revisionColumns,
        revisionCount: sql<number>`count(*) OVER (PARTITION BY ${revisions.packageId})`.as(
          "revision_count",
        ),
        headRank: sql<number>`row_number() OVER (PARTITION BY ${revisions.packageId}
        ORDER BY ${desc(revisions.publishedAt)}, ${asc(revisions.revisionId)})`.as("head_rank"),
      })
      .from(revisions)
      .leftJoin(wsConnectUsers, publisherMatch)
      .where(
        and(
          eq(revisions.userId, input.userId),
          cursor?.[1] === "p" ? gt(revisions.packageId, cursor[3]) : undefined,
        ),
      )
      .as("ranked_registry_heads");
    const rows = yield* db
      .select({
        packageId: ranked.packageId,
        revisionId: ranked.revisionId,
        publishedAt: ranked.publishedAt,
        fileCount: ranked.fileCount,
        totalBytes: ranked.totalBytes,
        sourceEnvironmentId: ranked.sourceEnvironmentId,
        publisherUserId: ranked.publisherUserId,
        publisherUsername: ranked.publisherUsername,
        publisherDisplayName: ranked.publisherDisplayName,
        revisionCount: ranked.revisionCount,
        ...manifestColumns,
      })
      .from(ranked)
      .leftJoin(files, manifestKey(input.userId, ranked.packageId, ranked.revisionId))
      .where(eq(ranked.headRank, 1))
      .orderBy(asc(ranked.packageId))
      .limit(limit + 1);

    const packages: ConnectRegistryPackageSummary[] = [];
    let room = PAGE_BYTES - jsonBytes({ packages: [], nextCursor: null }) - CURSOR_BYTES;
    let readBytes = 0;
    for (const row of rows.slice(0, limit)) {
      if (readBytes >= PAGE_READ_BYTES) break;
      const cold = packages.length === 0;
      const allowance = cold ? COLD_READ_BYTES : PAGE_READ_BYTES - readBytes;
      const budget = { cold, remaining: allowance };
      const candidate = yield* readCandidate(input.userId, row, budget);
      readBytes += allowance - budget.remaining;
      if (candidate === undefined) break;
      const { packageId, revisionId, publishedAt, publisher, name, version, summaryStatus } =
        candidate;
      const base = {
        packageId,
        revisionCount: Number(row.revisionCount),
        latestPublishedAt: publishedAt,
        head: {
          revisionId,
          publishedAt,
          publisher: publisher ?? null,
          name,
          version,
          summaryStatus,
          skills: [],
          skillsComplete: false,
          skillsNextCursor: null,
        },
      } satisfies ConnectRegistryPackageSummary;
      const comma = Number(packages.length > 0);
      const continuationRoom = candidate.skills.length > 0 ? CURSOR_BYTES : 0;
      const skills = fitSkills(candidate.skills, room - comma - jsonBytes(base) - continuationRoom);
      const skillsComplete = summaryStatus === "ok" && skills.length === candidate.skills.length;
      const skillsNextCursor =
        summaryStatus === "ok" && !skillsComplete
          ? encodeCursor([
              1,
              "r",
              bindingFor([input.userId, packageId, revisionId, "exact"]),
              publishedAt,
              revisionId,
              skills.at(-1)?.componentId ?? null,
              false,
            ])
          : null;
      const item = { ...base, head: { ...base.head, skills, skillsComplete, skillsNextCursor } };
      const size = jsonBytes(item) + comma;
      if (size > room) break;
      packages.push(item);
      room -= size;
    }
    const last = packages.at(-1);
    return {
      packages,
      nextCursor:
        last && packages.length < rows.length
          ? encodeCursor([1, "p", binding, last.packageId])
          : null,
    } satisfies ConnectRegistryListPackagesResponse;
  });

  const listRevisions = Effect.fn("relay.registry.list_revision_skills")(function* (
    input: ConnectRegistryListRevisionsQuery & {
      readonly userId: string;
      readonly packageId: LibraryPackageId;
    },
  ) {
    const exact = input.revisionId;
    const limit = exact === undefined ? (input.limit ?? DEFAULT_SKILL_PAGE_SIZE) : 1;
    const binding = bindingFor([
      input.userId,
      input.packageId,
      exact ?? null,
      exact === undefined ? "history" : "exact",
    ]);
    const cursor = input.cursor === undefined ? undefined : parseCursor(input.cursor, binding);
    if (
      input.cursor !== undefined &&
      (cursor?.[1] !== "r" || (exact !== undefined && (cursor[4] !== exact || cursor[6])))
    )
      return yield* invalidCursor();
    const position = cursor?.[1] === "r" ? cursor : undefined;
    const after =
      position === undefined
        ? undefined
        : or(
            lt(revisions.publishedAt, position[3]),
            and(
              eq(revisions.publishedAt, position[3]),
              position[6]
                ? gt(revisions.revisionId, position[4])
                : gte(revisions.revisionId, position[4]),
            ),
          );
    const rows = yield* db
      .select({ ...revisionColumns, ...manifestColumns })
      .from(revisions)
      .leftJoin(wsConnectUsers, publisherMatch)
      .leftJoin(files, manifestKey(input.userId, revisions.packageId, revisions.revisionId))
      .where(
        and(
          eq(revisions.userId, input.userId),
          eq(revisions.packageId, input.packageId),
          exact === undefined ? after : eq(revisions.revisionId, exact),
        ),
      )
      .orderBy(desc(revisions.publishedAt), asc(revisions.revisionId))
      .limit(limit + 1);
    if (exact !== undefined && rows.length === 0) {
      return yield* new ConnectRegistryNotFoundError({
        code: "registry_not_found",
        resource: "revision",
      });
    }

    const page: ConnectRegistryRevisionSummary[] = [];
    let room = PAGE_BYTES - jsonBytes({ revisions: [], nextCursor: null }) - CURSOR_BYTES;
    let readBytes = 0;
    let nextCursor: string | null = null;
    for (const row of rows.slice(0, limit)) {
      if (readBytes >= PAGE_READ_BYTES) break;
      const cold = page.length === 0;
      const allowance = cold ? COLD_READ_BYTES : PAGE_READ_BYTES - readBytes;
      const budget = { cold, remaining: allowance };
      const candidate = yield* readCandidate(input.userId, row, budget);
      readBytes += allowance - budget.remaining;
      if (candidate === undefined) break;
      const lastComponent =
        position !== undefined &&
        !position[6] &&
        position[4] === row.revisionId &&
        (exact !== undefined || position[3] === row.publishedAt)
          ? position[5]
          : null;
      const remaining =
        lastComponent === null
          ? candidate.skills
          : candidate.skills.filter(({ componentId }) => componentId > lastComponent);
      const base = { ...candidate, skills: [], skillsComplete: false };
      const comma = Number(page.length > 0);
      const headerSize = jsonBytes(base) + comma;
      if (headerSize > room) break;
      const skills = fitSkills(remaining, room - headerSize);
      if (skills.length === 0 && remaining.length > 0) break;
      const skillsComplete = candidate.summaryStatus === "ok" && skills.length === remaining.length;
      const consumed = candidate.summaryStatus !== "ok" || skillsComplete;
      const item = { ...base, skills, skillsComplete };
      page.push(item);
      room -= jsonBytes(item) + comma;
      nextCursor =
        !consumed || page.length < rows.length
          ? encodeCursor([
              1,
              "r",
              binding,
              item.publishedAt,
              item.revisionId,
              skills.at(-1)?.componentId ?? lastComponent,
              consumed,
            ])
          : null;
      if (!consumed) break;
    }
    return { revisions: page, nextCursor } satisfies ConnectRegistryListRevisionsResponse;
  });

  return { listPackages, listRevisions };
}
