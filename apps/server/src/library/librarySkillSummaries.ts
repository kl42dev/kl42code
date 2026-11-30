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
import { readVerifiedLibrarySkillManifest } from "@t3tools/shared/librarySkillManifest";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type * as Scope from "effect/Scope";
import { computeRevisionId } from "./libraryRevision.ts";
import { isScannableFileTable } from "./librarySourceScan.ts";

const MAX_INDEXES = 8;
const INDEX_TTL_MS = 60_000;
const ENTRIES_PER_STEP = 2_048;
const MAX_IDENTITIES = 32_768;
const MAX_DIRECTORY_NAMES = 2 * MAX_IDENTITIES;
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
type DirectoryNames = { readonly entries: readonly string[]; readonly bytes: number };
type Enumeration = {
  packages?: DirectoryNames | undefined;
  packageOffset: number;
  revisions?: DirectoryNames | undefined;
  revisionOffset: number;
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

// Node Dir has no seek token. Capture one bounded sorted name set and release its handle before paging.
const directoryNames = Effect.fn("PackageLibrary.snapshotSkillDirectory")(function* (
  directory: string,
  room: number,
  missingIsEmpty: boolean,
  entryName: (entry: NodeFS.Dirent) => string,
): Effect.fn.Return<DirectoryNames | undefined, LibraryOperationError, Scope.Scope> {
  const stat = yield* storageCall(() => NodeFSP.lstat(directory));
  if (stat === undefined && missingIsEmpty) return { entries: [], bytes: 0 };
  if (!stat?.isDirectory()) return yield* unavailable();
  const dir = yield* Effect.acquireRelease(
    storageCall(() => NodeFSP.opendir(directory)),
    close,
  );
  if (dir === undefined) return yield* unavailable();
  const entries: string[] = [];
  let bytes = 0;
  for (;;) {
    const entry = yield* storageCall(() => dir.read());
    if (entry === undefined) return yield* unavailable();
    if (entry === null) return { entries: entries.sort(compare), bytes };
    bytes += Buffer.byteLength(entry.name) + 8;
    if (entries.length >= MAX_DIRECTORY_NAMES || bytes > room) return undefined;
    entries.push(entryName(entry));
  }
}, Effect.scoped);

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

    const enumerate = Effect.fn("PackageLibrary.enumerateSkillRevisions")(function* (
      index: Index,
      current: Enumeration,
    ) {
      const progress = { ...current };
      const packages =
        progress.packages ??
        (yield* directoryNames(
          storage.revisionsDir,
          MAX_INDEX_BYTES - index.identityBytes,
          true,
          (entry) => (entry.isDirectory() ? entry.name : ""),
        ));
      if (packages === undefined) return "index-too-large" as const;
      progress.packages = packages;
      let entries = ENTRIES_PER_STEP;
      let identityBytes = index.identityBytes;
      const accepted: Identity[] = [];
      while (entries > 0 && progress.packageOffset < packages.entries.length) {
        const packageId = packages.entries[progress.packageOffset];
        if (!isPackageId(packageId)) {
          entries--;
          progress.packageOffset++;
          continue;
        }
        if (progress.revisions === undefined) {
          if (index.packageId === undefined) entries--;
          progress.revisions = yield* directoryNames(
            path.join(storage.revisionsDir, packageId),
            MAX_INDEX_BYTES - identityBytes - packages.bytes,
            index.packageId !== undefined,
            (entry) => entry.name,
          );
          if (progress.revisions === undefined) return "index-too-large" as const;
        }
        const names = progress.revisions;
        while (entries > 0 && progress.revisionOffset < names.entries.length) {
          const name = names.entries[progress.revisionOffset++]!;
          entries--;
          if (!name.endsWith(".json")) continue;
          const revisionId = `sha256:${name.slice(0, -5)}`;
          if (!isRevisionId(revisionId)) continue;
          identityBytes += packageId.length + revisionId.length + 16;
          if (
            index.identities.length + accepted.length >= MAX_IDENTITIES ||
            identityBytes + packages.bytes + names.bytes > MAX_INDEX_BYTES
          )
            return "index-too-large" as const;
          accepted.push({ packageId, revisionId });
        }
        if (progress.revisionOffset === names.entries.length) {
          progress.packageOffset++;
          progress.revisions = undefined;
          progress.revisionOffset = 0;
        }
      }

      index.identityBytes = identityBytes;
      index.identities.push(...accepted);
      if (progress.packageOffset < packages.entries.length) {
        index.scan = progress;
        return "indexing" as const;
      }
      index.identities.sort(
        (a, b) => compare(a.packageId, b.packageId) || compare(a.revisionId, b.revisionId),
      );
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
      const isoTimestamp =
        timestamp === undefined
          ? undefined
          : Option.getOrUndefined(Option.map(DateTime.make(timestamp), DateTime.formatIso));
      const importedAt =
        provenance?.revisionId === revisionId &&
        timestamp !== undefined &&
        timestamp.length <= 64 &&
        isoTimestamp === timestamp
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
          const description = component.description
            ?.trim()
            .slice(0, 256)
            .replace(/[\uD800-\uDBFF]$/u, "")
            .trimEnd();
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
        return yield* readyPage(index, limit, [cursor[3], cursor[4], cursor[5]]);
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

      const status = index.scan === undefined ? "ready" : yield* enumerate(index, index.scan);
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
      if (status === "indexing") index.sequence++;
      if (status === "index-too-large") {
        index.scan = undefined;
        index.terminal = true;
        index.replay = undefined;
        index.identities.length = 0;
        index.identityBytes = 0;
      }
      if (sequence !== undefined && !index.terminal) index.replay = { sequence, page };
      return page;
    });

    const list = Effect.fn("PackageLibrary.listSkillSummaries")(function* (
      input: LibraryListSkillSummariesInput,
      sessionId: AuthSessionId,
    ) {
      const now = yield* Clock.currentTimeMillis;
      for (const [id, index] of indexes) {
        if (index.expiresAt <= now) indexes.delete(id);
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
          expiresAt: now + INDEX_TTL_MS,
          sequence: 0,
          scan: {
            packageOffset: 0,
            revisionOffset: 0,
            packages:
              input.packageId === undefined
                ? undefined
                : { entries: [input.packageId], bytes: input.packageId.length },
          },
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
      const page = yield* serve(index, input.limit ?? DEFAULT_LIMIT, cursor);
      index.expiresAt = (yield* Clock.currentTimeMillis) + INDEX_TTL_MS;
      indexes.delete(index.id);
      if (page.nextCursor !== null || cursor !== undefined) {
        if (indexes.size === MAX_INDEXES) indexes.delete(indexes.keys().next().value!);
        indexes.set(index.id, index);
      }
      return page;
    }, serial.withPermit);

    return (input: LibraryListSkillSummariesInput, sessionId: AuthSessionId) =>
      admission
        .withPermitsIfAvailable(1)(list(input, sessionId))
        .pipe(
          Effect.flatMap(
            Option.match({ onNone: () => Effect.fail(unavailable()), onSome: Effect.succeed }),
          ),
        );
  },
);
