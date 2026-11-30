// @effect-diagnostics nodeBuiltinImport:off - Bounded directory reads and nonblocking file opens need native flags.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import type { AuthSessionId } from "@t3tools/contracts";
import {
  LIBRARY_PACKAGE_MANIFEST_FILE,
  LibraryComponentId,
  LibraryPackageId,
  LibraryRevisionFile,
  LibraryRevisionId,
  LibraryRevisionLocalState,
} from "@t3tools/contracts/library";
import {
  LibraryOperationError,
  type LibraryListSkillSummariesInput,
  type LibrarySkillSummaryPage,
  type LibrarySkillSummaryRecord,
} from "@t3tools/contracts/libraryRpc";
import {
  isLibrarySummaryIsoDateTime,
  librarySkillDescriptionExcerpt,
  readVerifiedLibrarySkillManifest,
} from "@t3tools/shared/librarySkillManifest";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Scope from "effect/Scope";
import { computeRevisionId } from "./libraryRevision.ts";
import { isScannableFileTable } from "./librarySourceScan.ts";

const MAX_INDEXES = 8;
const MAX_SESSION_INDEXES = 2;
const INDEX_TTL_MS = 60_000;
const ENTRIES_PER_STEP = 2_048;
const MAX_IDENTITIES = 32_768;
const MIB = 1024 * 1024;
const MAX_INDEX_BYTES = 8 * MIB;
const PAGE_READ_BYTES = 4 * MIB;
const RECORD_BYTES = 16 * MIB;
const MANIFEST_BYTES = 32 * MIB;
const PROVENANCE_BYTES = 8 * 1024;
const COLD_READ_BYTES = RECORD_BYTES + MANIFEST_BYTES + PROVENANCE_BYTES + 3;
const PAGE_BYTES = 512 * 1024;
const DEFAULT_LIMIT = 100;
const CONTENT_BUDGET =
  PAGE_BYTES - Buffer.byteLength('{"status":"ready","items":[],"nextCursor":null}') - 512;
const FILE_FLAGS =
  NodeFS.constants.O_RDONLY | NodeFS.constants.O_NONBLOCK | NodeFS.constants.O_NOFOLLOW;

const isPackageId = Schema.is(LibraryPackageId);
const isRevisionId = Schema.is(LibraryRevisionId);
const isComponentId = Schema.is(LibraryComponentId);
const utf8 = new TextDecoder("utf-8", { fatal: true });
const decodeRecord = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      schemaVersion: Schema.Literal(1),
      packageId: LibraryPackageId,
      revisionId: LibraryRevisionId,
      files: Schema.Array(LibraryRevisionFile).check(Schema.isMaxLength(10_000)),
    }),
  ),
);
const decodeProvenance = Schema.decodeUnknownOption(
  Schema.fromJsonString(LibraryRevisionLocalState),
);

type Identity = { readonly packageId: LibraryPackageId; readonly revisionId: LibraryRevisionId };
type Directory = { readonly dir: NodeFS.Dir; readonly scope: Scope.Closeable };
type Enumeration = {
  packages?: Directory | undefined;
  packageId: LibraryPackageId | undefined;
  revisions?: Directory | undefined;
};
type Position = readonly [
  revisionIndex: number,
  lastComponentId: LibraryComponentId | null,
  revisionComplete: boolean,
];
type Cursor = readonly [1, string, "index", number] | readonly [1, string, "skills", ...Position];
type Index = {
  readonly id: string;
  readonly sessionId: AuthSessionId;
  readonly packageId: LibraryPackageId | undefined;
  readonly identities: Identity[];
  readonly scope: Scope.Closeable;
  readonly discarded: Deferred.Deferred<void>;
  identityBytes: number;
  expiresAt: number;
  scan: Enumeration | undefined;
  sequence: number;
  terminal?: true;
  replay?: { readonly sequence: number; readonly page: LibrarySkillSummaryPage } | undefined;
};
type ReadBudget = { remaining: number };
type FileRead =
  | { readonly kind: "read"; readonly bytes: Uint8Array }
  | { readonly kind: "missing" | "invalid" | "too-large" | "deferred" };

function parseCursor(value: string): Cursor | undefined {
  if (!/^[A-Za-z0-9_-]{1,512}$/u.test(value)) return undefined;
  const bytes = Buffer.from(value, "base64url");
  if (bytes.toString("base64url") !== value) return undefined;
  try {
    const json: unknown = JSON.parse(utf8.decode(bytes));
    if (!Array.isArray(json)) return undefined;
    const [version, id, mode, offset, componentId, complete] = json as readonly unknown[];
    if (
      version !== 1 ||
      typeof id !== "string" ||
      !/^[a-f0-9]{32}$/u.test(id) ||
      typeof offset !== "number" ||
      !Number.isSafeInteger(offset) ||
      offset < 0
    )
      return undefined;
    if (mode === "index" && json.length === 4) return [1, id, mode, offset];
    if (
      mode === "skills" &&
      json.length === 6 &&
      typeof complete === "boolean" &&
      (componentId === null || isComponentId(componentId)) &&
      (complete || componentId !== null)
    )
      return [1, id, mode, offset, componentId, complete];
  } catch {
    return undefined;
  }
  return undefined;
}

const encodeCursor = (cursor: Cursor) => Buffer.from(JSON.stringify(cursor)).toString("base64url");
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const byteLength = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const unavailable = () => new LibraryOperationError({ reason: "unavailable" });

function decodeText<A>(bytes: Uint8Array, decode: (text: string) => Option.Option<A>) {
  try {
    return Option.getOrUndefined(decode(utf8.decode(bytes)));
  } catch {
    return undefined;
  }
}

function storageCall<A>(run: () => Promise<A>) {
  return Effect.tryPromise({
    try: run,
    catch: (cause) => (cause instanceof Error ? (cause as NodeJS.ErrnoException).code : undefined),
  }).pipe(
    Effect.catch((code) => (code === "ENOENT" ? Effect.undefined : Effect.fail(unavailable()))),
  );
}

const close = (resource: NodeFS.Dir | NodeFSP.FileHandle | undefined) =>
  resource === undefined ? Effect.void : storageCall(() => resource.close()).pipe(Effect.ignore);

const openDirectory = Effect.fn("PackageLibrary.openSummaryDirectory")(function* (
  directory: string,
  owner: Scope.Scope,
  missingIsEmpty: boolean,
) {
  const stat = yield* storageCall(() => NodeFSP.lstat(directory));
  if (stat === undefined && missingIsEmpty) return undefined;
  if (!stat?.isDirectory()) return yield* unavailable();
  const scope = yield* Scope.fork(owner);
  // The default native read-ahead would fetch uncharged entries at a page boundary.
  const dir = yield* Scope.provide(
    Effect.acquireRelease(
      storageCall(() => NodeFSP.opendir(directory, { bufferSize: 1 })),
      close,
    ),
    scope,
  );
  if (dir === undefined) return yield* unavailable();
  return { dir, scope };
});

const closeDirectory = (directory: Directory | undefined) =>
  directory === undefined ? Effect.void : Scope.close(directory.scope, Exit.void);

const readFile = Effect.fn("PackageLibrary.readSummaryFile")(function* (
  target: string,
  maximum: number,
  budget: ReadBudget,
  expectedSize?: number,
): Effect.fn.Return<FileRead, LibraryOperationError, Scope.Scope> {
  const stat = yield* storageCall(() => NodeFSP.lstat(target));
  if (stat === undefined) return { kind: "missing" };
  if (!stat.isFile() || (expectedSize !== undefined && stat.size !== expectedSize)) {
    return { kind: "invalid" };
  }
  if (stat.size > maximum) return { kind: "too-large" };
  const reserved = stat.size + 1;
  if (reserved > budget.remaining) return { kind: "deferred" };
  const file = yield* Effect.acquireRelease(
    storageCall(() => NodeFSP.open(target, FILE_FLAGS)),
    close,
  );
  if (file === undefined) return { kind: "missing" };
  const opened = yield* storageCall(() => file.stat());
  if (
    !opened?.isFile() ||
    opened.size !== stat.size ||
    opened.ino !== stat.ino ||
    opened.dev !== stat.dev
  ) {
    return { kind: "invalid" };
  }
  const buffer = new Uint8Array(reserved);
  let length = 0;
  while (length < reserved) {
    const read = yield* storageCall(() => file.read(buffer, length, reserved - length, length));
    if (read === undefined) return yield* unavailable();
    if (read.bytesRead === 0) break;
    length += read.bytesRead;
    budget.remaining -= read.bytesRead;
  }
  return length === stat.size
    ? { kind: "read", bytes: buffer.subarray(0, length) }
    : { kind: "invalid" };
}, Effect.scoped);

export const makeListSkillSummaries = Effect.fn("PackageLibrary.makeListSkillSummaries")(
  function* (storage: {
    readonly revisionsDir: string;
    readonly recordPath: (packageId: string, revisionId: string) => string;
    readonly localStatePath: (packageId: string, revisionId: string) => string;
    readonly blobPath: (sha256: string) => string;
  }) {
    const path = yield* Path.Path;
    const random = yield* SecureRandom.SecureRandom;
    const admission = yield* Semaphore.make(MAX_INDEXES);
    const serial = yield* Semaphore.make(1);
    const indexes = new Map<string, Index>();

    const serviceScope = yield* Effect.scope;
    const discard = Effect.fn("PackageLibrary.discardSkillIndex")(function* (index: Index) {
      indexes.delete(index.id);
      index.replay = undefined;
      index.identities.length = 0;
      yield* Scope.close(index.scope, Exit.void);
      yield* Deferred.succeed(index.discarded, undefined);
    }, Effect.uninterruptible);

    const expire = Effect.fn("PackageLibrary.expireSkillIndex")(
      function* (index: Index) {
        for (;;) {
          const now = yield* Clock.currentTimeMillis;
          yield* Effect.sleep(Math.max(0, index.expiresAt - now));
          const expired = yield* serial.withPermit(
            Effect.gen(function* () {
              const now = yield* Clock.currentTimeMillis;
              if (index.expiresAt > now) return false;
              yield* discard(index);
              return true;
            }),
          );
          if (expired) return;
        }
      },
      (effect, index) => Effect.raceFirst(effect, Deferred.await(index.discarded)),
    );

    const enumerate = Effect.fn("PackageLibrary.enumerateSkillRevisions")(function* (
      index: Index,
      scan: Enumeration,
    ) {
      for (let remaining = ENTRIES_PER_STEP; remaining > 0; remaining--) {
        if (scan.packageId === undefined) {
          scan.packages ??= yield* openDirectory(storage.revisionsDir, index.scope, true);
          if (scan.packages === undefined) break;
          const entry = yield* storageCall(() => scan.packages!.dir.read());
          if (entry === undefined) return yield* unavailable();
          if (entry === null) break;
          if (entry.isDirectory() && isPackageId(entry.name)) scan.packageId = entry.name;
        } else {
          const packageId = scan.packageId;
          scan.revisions ??= yield* openDirectory(
            path.join(storage.revisionsDir, packageId),
            index.scope,
            index.packageId !== undefined,
          );
          if (scan.revisions === undefined) break;
          const entry = yield* storageCall(() => scan.revisions!.dir.read());
          if (entry === undefined) return yield* unavailable();
          if (entry === null) {
            yield* closeDirectory(scan.revisions);
            scan.revisions = undefined;
            if (index.packageId !== undefined) break;
            scan.packageId = undefined;
          } else if (entry.name.endsWith(".json")) {
            const revisionId = `sha256:${entry.name.slice(0, -5)}`;
            if (isRevisionId(revisionId)) {
              const bytes = packageId.length + revisionId.length + 16;
              if (
                index.identities.length === MAX_IDENTITIES ||
                index.identityBytes + bytes > MAX_INDEX_BYTES
              ) {
                return "index-too-large" as const;
              }
              index.identityBytes += bytes;
              index.identities.push({ packageId, revisionId });
            }
          }
        }
        if (remaining === 1) return "indexing" as const;
      }
      yield* closeDirectory(scan.packages);
      index.identities.sort(
        (a, b) => compare(a.packageId, b.packageId) || compare(a.revisionId, b.revisionId),
      );
      let unique = 0;
      for (const identity of index.identities) {
        const previous = index.identities[unique - 1];
        if (
          previous?.packageId === identity.packageId &&
          previous.revisionId === identity.revisionId
        )
          continue;
        index.identities[unique++] = identity;
      }
      index.identities.length = unique;
      index.scan = undefined;
      return "ready" as const;
    });

    const readCandidate = Effect.fn("PackageLibrary.readSkillCandidate")(function* (
      identity: Identity,
      budget: ReadBudget,
    ): Effect.fn.Return<readonly LibrarySkillSummaryRecord[] | undefined, LibraryOperationError> {
      const { packageId, revisionId } = identity;
      const opaqueStatus = (
        status: Extract<LibrarySkillSummaryRecord, { kind: "revision-status" }>["status"],
      ) =>
        [
          {
            ...identity,
            kind: "revision-status",
            status,
            packageName: null,
            version: null,
            importedAt: null,
          },
        ] as const;
      const recordRead = yield* readFile(
        storage.recordPath(packageId, revisionId),
        RECORD_BYTES,
        budget,
      );
      if (recordRead.kind === "deferred") return undefined;
      if (recordRead.kind === "missing") return opaqueStatus("manifest-missing");
      if (recordRead.kind === "too-large") return opaqueStatus("too-large");
      if (recordRead.kind !== "read") return opaqueStatus("manifest-invalid");
      const record = decodeText(recordRead.bytes, decodeRecord);
      if (
        !record ||
        record.packageId !== packageId ||
        record.revisionId !== revisionId ||
        computeRevisionId(record.files) !== revisionId
      ) {
        return opaqueStatus("manifest-invalid");
      }
      const descriptor = record.files.find((file) => file.path === LIBRARY_PACKAGE_MANIFEST_FILE);
      if (descriptor && descriptor.size > MANIFEST_BYTES) return opaqueStatus("too-large");
      if (!isScannableFileTable(record.files)) {
        return opaqueStatus("manifest-invalid");
      }
      if (descriptor === undefined) return opaqueStatus("manifest-missing");
      const blob = yield* readFile(
        storage.blobPath(descriptor.sha256),
        MANIFEST_BYTES,
        budget,
        descriptor.size,
      );
      if (blob.kind === "deferred") return undefined;
      if (blob.kind === "invalid") return opaqueStatus("manifest-invalid");
      const manifest = readVerifiedLibrarySkillManifest({
        packageId,
        descriptor,
        bytes: blob.kind === "read" ? blob.bytes : undefined,
        paths: record.files.map((file) => file.path),
      });
      if (Result.isFailure(manifest)) return opaqueStatus(manifest.failure);

      const provenanceRead = yield* readFile(
        storage.localStatePath(packageId, revisionId),
        PROVENANCE_BYTES,
        budget,
      );
      if (provenanceRead.kind === "deferred") return undefined;
      const provenance =
        provenanceRead.kind === "read"
          ? decodeText(provenanceRead.bytes, decodeProvenance)
          : undefined;
      const timestamp = provenance?.importedAt;
      const importedAt =
        provenance?.revisionId === revisionId && isLibrarySummaryIsoDateTime(timestamp)
          ? timestamp
          : null;
      const revision = {
        ...identity,
        packageName: manifest.success.name ?? null,
        version: manifest.success.version ?? null,
        importedAt,
      };
      const skills: LibrarySkillSummaryRecord[] = manifest.success.components
        .filter((component) => component.kind === "skill")
        .sort((a, b) => compare(a.id, b.id))
        .map((component) => {
          const description = librarySkillDescriptionExcerpt(component.description);
          return {
            ...revision,
            kind: "skill",
            componentId: component.id,
            skillName: component.name ?? component.id,
            ...(description ? { description } : {}),
          };
        });
      return skills.length === 0
        ? [{ ...revision, kind: "revision-status", status: "empty" }]
        : skills;
    });

    const readyPage = Effect.fn("PackageLibrary.pageSkillSummaries")(function* (
      index: Index,
      limit: number,
      position?: Position,
    ): Effect.fn.Return<LibrarySkillSummaryPage, LibraryOperationError> {
      let revisionIndex = position === undefined ? 0 : position[0] + Number(position[2]);
      if (position !== undefined && position[0] >= index.identities.length) {
        return yield* new LibraryOperationError({ reason: "cursor-invalid" });
      }
      const items: LibrarySkillSummaryRecord[] = [];
      let readBytes = 0;
      let itemBytes = 0;
      let last = position;
      while (revisionIndex < index.identities.length && items.length < limit) {
        if (readBytes >= PAGE_READ_BYTES) break;
        const allowance = items.length === 0 ? COLD_READ_BYTES : PAGE_READ_BYTES - readBytes;
        const budget = { remaining: allowance };
        const candidate = yield* readCandidate(index.identities[revisionIndex]!, budget);
        readBytes += allowance - budget.remaining;
        if (candidate === undefined) break;
        let start = 0;
        if (position?.[0] === revisionIndex && !position[2] && candidate[0]?.kind === "skill") {
          start =
            candidate.findIndex(
              (item) => item.kind === "skill" && item.componentId === position[1],
            ) + 1;
          if (start === 0 || start === candidate.length)
            return yield* new LibraryOperationError({ reason: "cursor-invalid" });
        }
        for (let offset = start; offset < candidate.length && items.length < limit; offset++) {
          const item = candidate[offset]!;
          const size = byteLength(item) + Number(items.length > 0);
          if (itemBytes + size > CONTENT_BUDGET) break;
          items.push(item);
          itemBytes += size;
          last = [
            revisionIndex,
            item.kind === "skill" ? item.componentId : null,
            offset === candidate.length - 1,
          ];
        }
        if (last?.[0] !== revisionIndex || !last[2]) break;
        revisionIndex++;
      }
      return {
        status: "ready",
        items,
        nextCursor:
          last !== undefined && revisionIndex < index.identities.length
            ? encodeCursor([1, index.id, "skills", ...last])
            : null,
      };
    });

    const serve = Effect.fn("PackageLibrary.serveSkillSummaryIndex")(function* (
      index: Index,
      limit: number,
      cursor: Cursor | undefined,
    ): Effect.fn.Return<LibrarySkillSummaryPage, LibraryOperationError> {
      if (index.terminal) return { status: "index-too-large", items: [], nextCursor: null };
      if (cursor?.[2] === "skills") {
        if (index.scan !== undefined)
          return yield* new LibraryOperationError({ reason: "cursor-invalid" });
        const page = yield* readyPage(index, limit, [cursor[3], cursor[4], cursor[5]]);
        index.replay = undefined;
        return page;
      }
      const sequence = cursor?.[3];
      if (sequence !== undefined) {
        if (index.replay?.sequence === sequence) return index.replay.page;
        if (sequence !== index.sequence) {
          return yield* new LibraryOperationError({
            reason: sequence < index.sequence ? "cursor-expired" : "cursor-invalid",
          });
        }
      }

      const scan = index.scan;
      const status =
        scan === undefined
          ? "ready"
          : yield* enumerate(index, scan).pipe(
              Effect.onExit((exit) => (Exit.isFailure(exit) ? discard(index) : Effect.void)),
            );
      const page: LibrarySkillSummaryPage =
        status === "ready"
          ? yield* readyPage(index, limit)
          : status === "index-too-large"
            ? { status, items: [], nextCursor: null }
            : {
                status,
                items: [],
                nextCursor: encodeCursor([1, index.id, "index", index.sequence + 1]),
              };
      if (status === "indexing" || sequence !== undefined) index.sequence++;
      if (status === "index-too-large") {
        yield* closeDirectory(scan?.revisions);
        yield* closeDirectory(scan?.packages);
        index.scan = undefined;
        index.terminal = true;
        index.replay = undefined;
        index.identities.length = 0;
        index.identityBytes = 0;
      }
      if (sequence !== undefined && page.nextCursor !== null) index.replay = { sequence, page };
      else index.replay = undefined;
      return page;
    });

    const list = Effect.fn("PackageLibrary.listSkillSummaries")(
      (input: LibraryListSkillSummariesInput, sessionId: AuthSessionId) =>
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;
            for (const index of indexes.values()) {
              if (index.expiresAt <= now) yield* discard(index);
            }
            const cursor = input.cursor === undefined ? undefined : parseCursor(input.cursor);
            if (input.cursor !== undefined && cursor === undefined) {
              return yield* new LibraryOperationError({ reason: "cursor-invalid" });
            }
            let index: Index;
            if (cursor === undefined) {
              index = {
                id: (yield* random.uuidV4()).replaceAll("-", ""),
                sessionId,
                packageId: input.packageId,
                identities: [],
                identityBytes: 0,
                scope: yield* Scope.fork(serviceScope),
                discarded: yield* Deferred.make<void>(),
                expiresAt: now + INDEX_TTL_MS,
                sequence: 0,
                scan: { packageId: input.packageId },
              };
            } else {
              const found = indexes.get(cursor[1]);
              if (found === undefined)
                return yield* new LibraryOperationError({ reason: "cursor-expired" });
              if (found.sessionId !== sessionId || found.packageId !== input.packageId) {
                return yield* new LibraryOperationError({ reason: "cursor-invalid" });
              }
              index = found;
            }
            const page = yield* restore(serve(index, input.limit ?? DEFAULT_LIMIT, cursor)).pipe(
              Effect.onExit((exit) =>
                Exit.isFailure(exit) && cursor === undefined ? discard(index) : Effect.void,
              ),
            );
            const retain =
              page.nextCursor !== null ||
              cursor?.[2] === "skills" ||
              (cursor !== undefined && index.terminal === true);
            if (!retain) {
              yield* discard(index);
              return page;
            }

            index.expiresAt = (yield* Clock.currentTimeMillis) + INDEX_TTL_MS;
            const retained = indexes.delete(index.id);
            if (!retained) {
              const owned = [...indexes.values()].filter(
                (candidate) => candidate.sessionId === sessionId,
              );
              if (owned.length >= MAX_SESSION_INDEXES) yield* discard(owned[0]!);
              if (indexes.size >= MAX_INDEXES) yield* discard(indexes.values().next().value!);
            }
            indexes.set(index.id, index);
            if (!retained)
              yield* Effect.forkIn(expire(index), serviceScope, { uninterruptible: false });
            return page;
          }),
        ),
      serial.withPermit,
    );

    const releaseSession = Effect.fn("PackageLibrary.releaseSkillSummaryIndexes")(function* (
      sessionId: AuthSessionId,
    ) {
      for (const index of indexes.values()) {
        if (index.sessionId === sessionId) yield* discard(index);
      }
    }, serial.withPermit);

    return {
      list: (input: LibraryListSkillSummariesInput, sessionId: AuthSessionId) =>
        admission
          .withPermitsIfAvailable(1)(list(input, sessionId))
          .pipe(
            Effect.flatMap(
              Option.match({ onNone: () => Effect.fail(unavailable()), onSome: Effect.succeed }),
            ),
          ),
      releaseSession,
    };
  },
);
