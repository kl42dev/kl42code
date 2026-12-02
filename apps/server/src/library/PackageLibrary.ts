import {
  LIBRARY_PACKAGE_MANIFEST_FILE,
  LibraryPackageId,
  LibraryPackageRevision,
  LibraryProjectSelection,
  LibraryRevisionLocalState,
  type LibraryBlockedMcpComponent,
  type LibraryIngestResult,
  type LibraryLockedComponent,
  type LibraryPackageSummary,
  type LibraryRevisionFile,
  type LibraryRevisionId,
  type LibraryRevisionSummary,
  type LibrarySelectionEntry,
  type LibrarySelectionPreview,
  type LibrarySourceInspection,
} from "@t3tools/contracts/library";
import type { LibraryPortableRevision } from "@t3tools/contracts/libraryPortable";
import type {
  LibraryListSkillSummariesInput,
  LibraryOperationError,
  LibrarySkillSummaryPage,
} from "@t3tools/contracts/libraryRpc";
import {
  checkPortableFiles,
  LibraryPortableInvalidError,
  verifyPortableRevision,
} from "./libraryPortable.ts";
import type { AuthSessionId, ProjectId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import {
  LibraryComponentNotFoundError,
  LibraryManifestInvalidError,
  LibraryRevisionCorruptError,
  LibraryRevisionFileNotFoundError,
  LibraryRevisionNotFoundError,
  LibrarySelectionConflictError,
  LibrarySelectionStaleError,
  LibrarySourceChangedError,
  LibraryStorageError,
  type LibraryScanError,
} from "./libraryErrors.ts";
import {
  collectBlockedMcpComponents,
  type LibraryMcpAdmissionCandidate,
} from "./libraryMcpAdmission.ts";
import { buildRevision, computeRevisionId, sha256Digest } from "./libraryRevision.ts";
import { diffLocks, resolveSelection } from "./librarySelection.ts";
import { makeListSkillSummaries } from "./librarySkillSummaries.ts";
import {
  isScannableFileTable,
  scanSourceDirectory,
  type ScannedSource,
} from "./librarySourceScan.ts";

type RevisionReadError =
  | LibraryRevisionNotFoundError
  | LibraryRevisionCorruptError
  | LibraryStorageError;
type SelectionResolveError = RevisionReadError | LibraryComponentNotFoundError;
type RevisionFileReadError =
  | LibraryRevisionFileNotFoundError
  | LibraryRevisionCorruptError
  | LibraryStorageError;

/** A verified revision record and reads of its member files. Held by the caller, not cached. */
export interface LibraryOpenedRevision {
  readonly revision: LibraryPackageRevision;
  /** Absolute directory storing verified CAS blobs (`<blobsDir>/<hex[0..2]>/<hex>`). */
  readonly blobsDir: string;
  /** `path` must equal a member path exactly; bytes are returned only when size and SHA-256 match. */
  readonly readFile: (path: string) => Effect.Effect<Uint8Array, RevisionFileReadError>;
}

/** One file of a remote source held in memory; `file` was computed from `bytes`. */
export interface LibrarySourceFile {
  readonly file: LibraryRevisionFile;
  readonly bytes: Uint8Array;
}

/** A project's lock recomputed from its saved entries and verified manifests. */
export interface LibraryResolvedProjectSelection {
  readonly projectId: ProjectId;
  readonly generation: number;
  readonly locked: ReadonlyArray<LibraryLockedComponent>;
}

/**
 * The environment's package library: immutable, content-addressed package revisions and per-project
 * staged selections. Nothing here executes package content or writes native harness settings.
 */
export class PackageLibrary extends Context.Service<
  PackageLibrary,
  {
    /** Reads and hashes an explicit source directory without storing anything. */
    readonly inspectDirectory: (input: {
      readonly sourcePath: string;
    }) => Effect.Effect<LibrarySourceInspection, LibraryScanError | LibraryStorageError>;
    /**
     * Stores the source as a revision. `expectedRevisionId` rejects a source changed since
     * inspection. Re-importing an existing revision restores missing or corrupt stored bytes.
     */
    readonly importDirectory: (input: {
      readonly sourcePath: string;
      readonly expectedRevisionId?: LibraryRevisionId;
    }) => Effect.Effect<
      LibraryIngestResult,
      | LibraryScanError
      | LibrarySourceChangedError
      | LibraryRevisionCorruptError
      | LibraryStorageError
    >;
    readonly exportPortable: (input: {
      readonly packageId: LibraryPackageId;
      readonly revisionId: LibraryRevisionId;
    }) => Effect.Effect<
      LibraryPortableRevision,
      RevisionReadError | RevisionFileReadError | LibraryPortableInvalidError
    >;
    readonly importPortable: (input: {
      readonly packageId: LibraryPackageId;
      readonly revisionId: LibraryRevisionId;
      readonly revision: LibraryPortableRevision;
    }) => Effect.Effect<
      LibraryIngestResult,
      | LibraryPortableInvalidError
      | LibraryScanError
      | LibrarySourceChangedError
      | LibraryRevisionCorruptError
      | LibraryStorageError
    >;
    /**
     * Builds the revision for in-memory files from a remote source without storing anything. The
     * table must already be portable; `t3-package.json` must be one of the files.
     */
    readonly inspectFiles: (input: {
      readonly files: ReadonlyArray<LibrarySourceFile>;
    }) => Effect.Effect<
      Omit<LibrarySourceInspection, "sourcePath">,
      LibraryPortableInvalidError | LibraryManifestInvalidError | LibraryStorageError
    >;
    /** Stores in-memory files as a revision, recording `source` as its local provenance. */
    readonly importFiles: (input: {
      readonly files: ReadonlyArray<LibrarySourceFile>;
      readonly expectedRevisionId: LibraryRevisionId;
      readonly source: LibraryRevisionLocalState["source"];
    }) => Effect.Effect<
      LibraryIngestResult,
      | LibraryPortableInvalidError
      | LibraryScanError
      | LibrarySourceChangedError
      | LibraryRevisionCorruptError
      | LibraryStorageError
    >;
    readonly listPackages: () => Effect.Effect<
      ReadonlyArray<LibraryPackageSummary>,
      LibraryStorageError
    >;
    readonly listSkillSummaries: (
      input: LibraryListSkillSummariesInput,
      sessionId: AuthSessionId,
    ) => Effect.Effect<LibrarySkillSummaryPage, LibraryOperationError>;
    readonly releaseSkillSummaryIndexes: (sessionId: AuthSessionId) => Effect.Effect<void>;
    readonly getRevision: (input: {
      readonly packageId: LibraryPackageId;
      readonly revisionId: LibraryRevisionId;
    }) => Effect.Effect<
      { readonly revision: LibraryPackageRevision; readonly summary: LibraryRevisionSummary },
      RevisionReadError
    >;
    /** Re-hashes every stored byte of a revision against its record. Reads verify the manifest. */
    readonly verifyRevision: (input: {
      readonly packageId: LibraryPackageId;
      readonly revisionId: LibraryRevisionId;
    }) => Effect.Effect<void, RevisionReadError>;
    /**
     * Verifies the revision record once; the handle's reads then re-hash each blob. Open once per
     * revision for many reads; nothing is cached beyond the handle.
     */
    readonly openRevision: (input: {
      readonly portable?: boolean;
      readonly packageId: LibraryPackageId;
      readonly revisionId: LibraryRevisionId;
    }) => Effect.Effect<LibraryOpenedRevision, RevisionReadError>;
    readonly readRevisionFile: (input: {
      readonly packageId: LibraryPackageId;
      readonly revisionId: LibraryRevisionId;
      readonly path: string;
    }) => Effect.Effect<Uint8Array, RevisionReadError | RevisionFileReadError>;
    readonly getProjectSelection: (input: {
      readonly projectId: ProjectId;
    }) => Effect.Effect<LibraryProjectSelection, LibraryStorageError>;
    /**
     * The lock to deliver: recomputed from the saved entries and verified revisions, never read
     * from the saved lock. Conflicting entries fail; the saved selection is not rewritten.
     */
    readonly resolveProjectSelection: (input: {
      readonly projectId: ProjectId;
    }) => Effect.Effect<
      LibraryResolvedProjectSelection,
      SelectionResolveError | LibrarySelectionConflictError
    >;
    readonly previewProjectSelection: (input: {
      readonly projectId: ProjectId;
      readonly entries: ReadonlyArray<LibrarySelectionEntry>;
    }) => Effect.Effect<LibrarySelectionPreview, SelectionResolveError>;
    /** Resolves entries not stored here, such as a repository declaration, against local revisions. */
    readonly resolveSelectionEntries: (input: {
      readonly entries: ReadonlyArray<LibrarySelectionEntry>;
    }) => Effect.Effect<
      ReturnType<typeof resolveSelection> & {
        readonly blockedMcp: ReadonlyArray<LibraryBlockedMcpComponent>;
      },
      SelectionResolveError
    >;
    /** Replaces the selection only when `expectedGeneration` is current and nothing conflicts. */
    readonly applyProjectSelection: (input: {
      readonly projectId: ProjectId;
      readonly entries: ReadonlyArray<LibrarySelectionEntry>;
      readonly expectedGeneration: number;
    }) => Effect.Effect<
      LibraryProjectSelection,
      SelectionResolveError | LibrarySelectionStaleError | LibrarySelectionConflictError
    >;
  }
>()("t3/library/PackageLibrary") {}

const encodeRevision = Schema.encodeSync(Schema.fromJsonString(LibraryPackageRevision));
const encodeLocalState = Schema.encodeSync(Schema.fromJsonString(LibraryRevisionLocalState));
const encodeSelection = Schema.encodeSync(Schema.fromJsonString(LibraryProjectSelection));
const decodeRevision = Schema.decodeUnknownOption(Schema.fromJsonString(LibraryPackageRevision));
const decodeLocalState = Schema.decodeUnknownOption(
  Schema.fromJsonString(LibraryRevisionLocalState),
);
const decodeSelection = Schema.decodeUnknownEffect(Schema.fromJsonString(LibraryProjectSelection));
const isPackageId = Schema.is(LibraryPackageId);

const prettyJson = (json: string) => `${JSON.stringify(JSON.parse(json), null, 2)}\n`;
const digestHex = (digest: string) => digest.slice("sha256:".length);
const compareCodeUnits = (left: string, right: string) =>
  left < right ? -1 : left > right ? 1 : 0;

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const random = yield* SecureRandom.SecureRandom;
  const mutex = yield* Semaphore.make(1);

  const root = path.join(config.stateDir, "library");
  const blobsDir = path.join(root, "blobs", "sha256");
  const revisionsDir = path.join(root, "revisions");
  const selectionsDir = path.join(root, "selections");
  const tmpDir = path.join(root, "tmp");

  const blobPath = (sha256: string) => {
    const hex = digestHex(sha256);
    return path.join(blobsDir, hex.slice(0, 2), hex);
  };
  const recordPath = (packageId: string, revisionId: string) =>
    path.join(revisionsDir, packageId, `${digestHex(revisionId)}.json`);
  const localStatePath = (packageId: string, revisionId: string) =>
    path.join(revisionsDir, packageId, `${digestHex(revisionId)}.local.json`);
  const skillSummaries = yield* makeListSkillSummaries({
    revisionsDir,
    recordPath,
    localStatePath,
    blobPath,
  });
  // Project IDs are not path-safe; hash them into the file name and keep the ID inside.
  const selectionPath = (projectId: ProjectId) =>
    path.join(selectionsDir, `${digestHex(sha256Digest(projectId))}.json`);

  const storageError =
    (operation: LibraryStorageError["operation"], target: string) => (cause: unknown) =>
      new LibraryStorageError({ operation, path: target, cause });

  /** Missing files read as `None`; other failures are storage errors. */
  const readOptional = (target: string) =>
    fileSystem.readFile(target).pipe(
      Effect.asSome,
      Effect.catchTags({
        PlatformError: (cause) =>
          cause.reason._tag === "NotFound"
            ? Effect.succeed(Option.none<Uint8Array>())
            : Effect.fail(storageError("read", target)(cause)),
      }),
    );

  const removeBestEffort = (target: string) =>
    fileSystem
      .remove(target, { recursive: true, force: true })
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not clean up library files", { reason: error.reason._tag }),
        ),
      );

  const writeAtomic = Effect.fn("PackageLibrary.writeAtomic")(function* (
    target: string,
    contents: Uint8Array | string,
  ) {
    yield* fileSystem
      .makeDirectory(path.dirname(target), { recursive: true })
      .pipe(Effect.mapError(storageError("create-directory", path.dirname(target))));
    yield* fileSystem
      .makeDirectory(tmpDir, { recursive: true, mode: 0o700 })
      .pipe(Effect.mapError(storageError("create-directory", tmpDir)));
    const temporary = path.join(tmpDir, yield* random.uuidV4());
    const bytes = typeof contents === "string" ? new TextEncoder().encode(contents) : contents;
    yield* Effect.gen(function* () {
      yield* fileSystem
        .writeFile(temporary, bytes, { mode: 0o600 })
        .pipe(Effect.mapError(storageError("write", temporary)));
      yield* fileSystem
        .rename(temporary, target)
        .pipe(Effect.mapError(storageError("write", target)));
    }).pipe(Effect.ensuring(removeBestEffort(temporary)), Effect.uninterruptible);
  });

  // The enclosing revision or import span covers the per-file reads.
  const readStoredBlob = Effect.fnUntraced(function* (file: LibraryRevisionFile) {
    const target = blobPath(file.sha256);
    return yield* Effect.gen(function* () {
      const entry = yield* fileSystem.stat(target);
      if (entry.type !== "File") return { _tag: "Corrupt" } as const;
      const handle = yield* fileSystem.open(target, { flag: "r" });
      const stat = yield* handle.stat;
      if (stat.type !== "File" || stat.size !== BigInt(file.size))
        return { _tag: "Corrupt" } as const;

      // A sentinel byte catches growth after the opened handle's size check.
      const buffer = new Uint8Array(file.size + 1);
      let length = 0;
      while (length < buffer.length) {
        const count = yield* handle.read(buffer.subarray(length));
        if (count === 0) break;
        length += count;
      }
      const bytes = buffer.subarray(0, length);
      return length === file.size && sha256Digest(bytes) === file.sha256
        ? ({ _tag: "Verified", bytes } as const)
        : ({ _tag: "Corrupt" } as const);
    }).pipe(
      Effect.scoped,
      Effect.catchTags({
        PlatformError: (cause) =>
          cause.reason._tag === "NotFound"
            ? Effect.succeed({ _tag: "Missing" } as const)
            : Effect.fail(storageError("read", target)(cause)),
      }),
    );
  });

  const toInspection = Effect.fn("PackageLibrary.buildFromScan")(function* (
    sourcePath: string,
    scanned: ScannedSource,
  ) {
    const built = buildRevision({ files: scanned.files, manifestBytes: scanned.manifestBytes });
    if (!built.ok) {
      return yield* new LibraryManifestInvalidError({ sourcePath, ...built.problem });
    }
    return built.revision;
  });

  const readLocalState = Effect.fn("PackageLibrary.readLocalState")(function* (
    revision: LibraryPackageRevision,
  ) {
    const bytes = yield* readOptional(localStatePath(revision.packageId, revision.revisionId));
    return Option.flatMap(bytes, (value) => decodeLocalState(new TextDecoder().decode(value)));
  });

  const summarize = (
    revision: LibraryPackageRevision,
    local: Option.Option<LibraryRevisionLocalState>,
  ): LibraryRevisionSummary => ({
    packageId: revision.packageId,
    revisionId: revision.revisionId,
    version: revision.manifest.version ?? null,
    name: revision.manifest.name ?? null,
    componentCount: revision.components.length,
    fileCount: revision.files.length,
    totalBytes: revision.files.reduce((total, file) => total + file.size, 0),
    importedAt: Option.match(local, { onNone: () => null, onSome: (state) => state.importedAt }),
  });

  const loadRevision = Effect.fn("PackageLibrary.loadRevision")(function* (
    packageId: LibraryPackageId,
    revisionId: LibraryRevisionId,
    scannedRevision?: LibraryPackageRevision,
    portable = false,
  ) {
    const bytes = yield* readOptional(recordPath(packageId, revisionId));
    if (Option.isNone(bytes)) {
      return yield* new LibraryRevisionNotFoundError({ packageId, revisionId });
    }
    const decoded = decodeRevision(new TextDecoder().decode(bytes.value));
    if (Option.isNone(decoded)) {
      return yield* new LibraryRevisionCorruptError({ packageId, revisionId, reason: "record" });
    }
    const revision = decoded.value;
    if (!isScannableFileTable(revision.files)) {
      return yield* new LibraryRevisionCorruptError({ packageId, revisionId, reason: "record" });
    }
    if (
      revision.packageId !== packageId ||
      revision.revisionId !== revisionId ||
      computeRevisionId(revision.files) !== revisionId
    ) {
      return yield* new LibraryRevisionCorruptError({ packageId, revisionId, reason: "digest" });
    }
    if (portable)
      yield* checkPortableFiles(revision.files).pipe(
        Effect.mapError(
          () => new LibraryRevisionCorruptError({ packageId, revisionId, reason: "record" }),
        ),
      );
    if (scannedRevision !== undefined) {
      // Re-import can validate the record using the scanned source if the stored manifest is damaged.
      if (encodeRevision(scannedRevision) !== encodeRevision(revision)) {
        return yield* new LibraryRevisionCorruptError({ packageId, revisionId, reason: "record" });
      }
      return scannedRevision;
    }
    // The revision ID covers file tuples only; the manifest, components and closures are derived,
    // so rebuild them from the hashed manifest bytes before any caller trusts them.
    const manifestFile = revision.files.find((file) => file.path === LIBRARY_PACKAGE_MANIFEST_FILE);
    if (manifestFile === undefined) {
      return yield* new LibraryRevisionCorruptError({ packageId, revisionId, reason: "record" });
    }
    const manifestBlob = yield* readStoredBlob(manifestFile);
    if (manifestBlob._tag !== "Verified") {
      return yield* new LibraryRevisionCorruptError({
        packageId,
        revisionId,
        reason: "blob",
        entryPath: manifestFile.path,
      });
    }
    const rebuilt = buildRevision({
      files: revision.files,
      manifestBytes: manifestBlob.bytes,
    });
    if (!rebuilt.ok || encodeRevision(rebuilt.revision) !== encodeRevision(revision)) {
      return yield* new LibraryRevisionCorruptError({ packageId, revisionId, reason: "record" });
    }
    return rebuilt.revision;
  });

  const listRevisionsOf = Effect.fn("PackageLibrary.listRevisionsOf")(function* (
    packageId: LibraryPackageId,
  ) {
    const directory = path.join(revisionsDir, packageId);
    const names = yield* fileSystem.readDirectory(directory).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          cause.reason._tag === "NotFound"
            ? Effect.succeed<Array<string>>([])
            : Effect.fail(storageError("list", directory)(cause)),
      }),
    );
    const summaries: Array<LibraryRevisionSummary> = [];
    for (const name of names.toSorted(compareCodeUnits)) {
      if (!name.endsWith(".json") || name.endsWith(".local.json")) continue;
      const revisionId = `sha256:${name.slice(0, -".json".length)}` as LibraryRevisionId;
      const loaded = yield* loadRevision(packageId, revisionId).pipe(
        Effect.asSome,
        Effect.catchTags({
          LibraryRevisionNotFoundError: () => Effect.succeedNone,
          LibraryRevisionCorruptError: (error) =>
            Effect.logWarning("Skipping unreadable library revision", {
              packageId,
              revisionId,
              reason: error.reason,
            }).pipe(Effect.as(Option.none())),
        }),
      );
      if (Option.isNone(loaded)) continue;
      summaries.push(summarize(loaded.value, yield* readLocalState(loaded.value)));
    }
    return summaries.toSorted(
      (left, right) =>
        compareCodeUnits(left.importedAt ?? "", right.importedAt ?? "") ||
        compareCodeUnits(left.revisionId, right.revisionId),
    );
  });

  const sameVersionRevisions = Effect.fn("PackageLibrary.sameVersionRevisions")(function* (
    revision: LibraryPackageRevision,
  ) {
    const version = revision.manifest.version;
    if (version === undefined) return [];
    return (yield* listRevisionsOf(revision.packageId))
      .filter((other) => other.version === version && other.revisionId !== revision.revisionId)
      .map((other) => other.revisionId);
  });

  const recordExists = (revision: LibraryPackageRevision) =>
    readOptional(recordPath(revision.packageId, revision.revisionId)).pipe(
      Effect.map(Option.isSome),
    );

  const inspectDirectory: PackageLibrary["Service"]["inspectDirectory"] = Effect.fn(
    "PackageLibrary.inspectDirectory",
  )(function* ({ sourcePath }) {
    const scanned = yield* scanSourceDirectory(sourcePath);
    const revision = yield* toInspection(sourcePath, scanned);
    return {
      sourcePath: scanned.root,
      revision,
      totalBytes: scanned.totalBytes,
      excluded: scanned.excluded,
      alreadyImported: yield* recordExists(revision),
      sameVersionRevisions: yield* sameVersionRevisions(revision),
    };
  });

  const ingest = Effect.fn("PackageLibrary.ingest")(function* (
    sourcePath: string,
    expectedRevisionId: LibraryRevisionId | undefined,
    scan: (
      stage: (
        file: LibraryRevisionFile,
        bytes: Uint8Array,
      ) => Effect.Effect<void, LibraryStorageError>,
    ) => Effect.Effect<ScannedSource, LibraryScanError | LibraryStorageError>,
    source: LibraryRevisionLocalState["source"],
  ) {
    // Every write below holds the mutex, so anything left in tmp is from an interrupted earlier run.
    yield* removeBestEffort(tmpDir);
    const staging = path.join(tmpDir, yield* random.uuidV4());

    return yield* Effect.gen(function* () {
      yield* fileSystem
        .makeDirectory(staging, { recursive: true, mode: 0o700 })
        .pipe(Effect.mapError(storageError("create-directory", staging)));
      // Bytes stay in staging until the whole scan matches; blobs already stored are re-hashed.
      const staged = new Map<string, { readonly source: string; readonly corrupt: boolean }>();
      const verified = new Set<string>();
      // Untraced: runs once per file inside the import span.
      const stage = Effect.fnUntraced(function* (file: LibraryRevisionFile, bytes: Uint8Array) {
        if (verified.has(file.sha256) || staged.has(file.sha256)) return;
        const existing = yield* readStoredBlob(file);
        if (existing._tag === "Verified") {
          verified.add(file.sha256);
          return;
        }
        const source = path.join(staging, digestHex(file.sha256));
        yield* fileSystem
          .writeFile(source, bytes, { mode: 0o600 })
          .pipe(Effect.mapError(storageError("write", source)));
        staged.set(file.sha256, { source, corrupt: existing._tag === "Corrupt" });
      });

      const revision = yield* toInspection(sourcePath, yield* scan(stage));
      if (expectedRevisionId !== undefined && revision.revisionId !== expectedRevisionId) {
        return yield* new LibrarySourceChangedError({
          sourcePath,
          expectedRevisionId,
          actualRevisionId: revision.revisionId,
        });
      }
      // An existing record must itself verify before its bytes are reported as repaired.
      const exists = yield* loadRevision(revision.packageId, revision.revisionId, revision).pipe(
        Effect.as(true),
        Effect.catchTags({ LibraryRevisionNotFoundError: () => Effect.succeed(false) }),
      );

      const added: Array<string> = [];
      let published = false;
      const commit = Effect.gen(function* () {
        for (const [sha256, { source }] of staged) {
          const target = blobPath(sha256);
          const replacing = yield* fileSystem
            .exists(target)
            .pipe(Effect.mapError(storageError("read", target)));
          yield* fileSystem
            .makeDirectory(path.dirname(target), { recursive: true })
            .pipe(Effect.mapError(storageError("create-directory", path.dirname(target))));
          // The rename can finish before its callback. Register rollback before observing cancellation.
          yield* Effect.gen(function* () {
            yield* fileSystem
              .rename(source, target)
              .pipe(Effect.mapError(storageError("write", target)));
            if (!replacing) added.push(target);
          }).pipe(Effect.uninterruptible);
        }
        if (exists) return;

        const local = localStatePath(revision.packageId, revision.revisionId);
        yield* Effect.gen(function* () {
          yield* writeAtomic(
            local,
            prettyJson(
              encodeLocalState({
                revisionId: revision.revisionId,
                source,
                importedAt: DateTime.formatIso(yield* DateTime.now),
              }),
            ),
          );
          added.push(local);
          // The record is published last so readers only see complete revisions.
          yield* writeAtomic(
            recordPath(revision.packageId, revision.revisionId),
            prettyJson(encodeRevision(revision)),
          );
          published = true;
        }).pipe(Effect.uninterruptible);
      });
      yield* commit.pipe(
        Effect.onError(() =>
          published ? Effect.void : Effect.forEach(added, removeBestEffort, { discard: true }),
        ),
      );

      return {
        revision: summarize(revision, yield* readLocalState(revision)),
        created: !exists,
        // For a new revision a missing blob is expected; only an existing one was repaired.
        repairedPaths: revision.files
          .filter((file) => {
            const restored = staged.get(file.sha256);
            return restored !== undefined && (exists || restored.corrupt);
          })
          .map((file) => file.path),
        sameVersionRevisions: yield* sameVersionRevisions(revision),
      };
    }).pipe(Effect.ensuring(removeBestEffort(staging)));
  }, mutex.withPermits(1));

  const importDirectory: PackageLibrary["Service"]["importDirectory"] = Effect.fn(
    "PackageLibrary.importDirectory",
  )(({ sourcePath, expectedRevisionId }) =>
    ingest(sourcePath, expectedRevisionId, (stage) => scanSourceDirectory(sourcePath, stage), {
      kind: "directory",
      path: sourcePath,
    }),
  );

  const exportPortable: PackageLibrary["Service"]["exportPortable"] = Effect.fn(
    "PackageLibrary.exportPortable",
  )(function* (input) {
    const opened = yield* openRevision({ ...input, portable: true });
    yield* checkPortableFiles(opened.revision.files);
    const files: Array<LibraryPortableRevision["files"][number]> = [];
    for (const file of opened.revision.files) {
      files.push({
        file,
        contentBase64: Buffer.from(yield* opened.readFile(file.path)).toString("base64"),
      });
    }
    const revision = {
      schemaVersion: 1 as const,
      packageId: input.packageId,
      revisionId: input.revisionId,
      files,
    };
    yield* verifyPortableRevision({ ...input, revision });
    return revision;
  });

  const importPortable: PackageLibrary["Service"]["importPortable"] = Effect.fn(
    "PackageLibrary.importPortable",
  )(function* (input) {
    const verified = yield* verifyPortableRevision(input);
    const revision = verified.revision;
    return yield* ingest(
      "portable",
      revision.revisionId,
      Effect.fn("PackageLibrary.scanPortable")(function* (stage) {
        for (const entry of verified.envelope.files) {
          yield* stage(entry.file, Buffer.from(entry.contentBase64, "base64"));
        }
        const manifest = verified.envelope.files.find(
          (entry) => entry.file.path === LIBRARY_PACKAGE_MANIFEST_FILE,
        )!;
        return {
          root: "portable",
          files: revision.files,
          manifestBytes: Buffer.from(manifest.contentBase64, "base64"),
          totalBytes: revision.files.reduce((sum, file) => sum + file.size, 0),
          excluded: [],
        };
      }),
      { kind: "portable" },
    );
  });

  // Every member's record must describe its bytes, and the table must be portable, before any
  // revision is derived from it.
  const checkSourceFiles = Effect.fn("PackageLibrary.checkSourceFiles")(function* (
    files: ReadonlyArray<LibrarySourceFile>,
  ) {
    yield* checkPortableFiles(files.map((entry) => entry.file));
    for (const { file, bytes } of files) {
      if (bytes.byteLength !== file.size || sha256Digest(bytes) !== file.sha256)
        return yield* new LibraryPortableInvalidError({ reason: "digest" });
    }
    const manifest = files.find((entry) => entry.file.path === LIBRARY_PACKAGE_MANIFEST_FILE);
    return {
      root: "remote",
      files: files.map((entry) => entry.file),
      manifestBytes: manifest?.bytes ?? null,
      totalBytes: files.reduce((sum, entry) => sum + entry.file.size, 0),
      excluded: [],
    } satisfies ScannedSource;
  });

  const inspectFiles: PackageLibrary["Service"]["inspectFiles"] = Effect.fn(
    "PackageLibrary.inspectFiles",
  )(function* ({ files }) {
    const scanned = yield* checkSourceFiles(files);
    const revision = yield* toInspection("remote", scanned);
    return {
      revision,
      totalBytes: scanned.totalBytes,
      excluded: [],
      alreadyImported: yield* recordExists(revision),
      sameVersionRevisions: yield* sameVersionRevisions(revision),
    };
  });

  const importFiles: PackageLibrary["Service"]["importFiles"] = Effect.fn(
    "PackageLibrary.importFiles",
  )(function* ({ files, expectedRevisionId, source }) {
    const scanned = yield* checkSourceFiles(files);
    return yield* ingest(
      "remote",
      expectedRevisionId,
      Effect.fn("PackageLibrary.stageSourceFiles")(function* (stage) {
        for (const { file, bytes } of files) yield* stage(file, bytes);
        return scanned;
      }),
      source,
    );
  });

  const listPackages: PackageLibrary["Service"]["listPackages"] = Effect.fn(
    "PackageLibrary.listPackages",
  )(function* () {
    const names = yield* fileSystem.readDirectory(revisionsDir).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          cause.reason._tag === "NotFound"
            ? Effect.succeed<Array<string>>([])
            : Effect.fail(storageError("list", revisionsDir)(cause)),
      }),
    );
    const packages: Array<LibraryPackageSummary> = [];
    for (const name of names.toSorted(compareCodeUnits)) {
      if (!isPackageId(name)) continue;
      const revisions = yield* listRevisionsOf(name);
      if (revisions.length > 0) packages.push({ packageId: name, revisions });
    }
    return packages;
  });

  const getRevision: PackageLibrary["Service"]["getRevision"] = Effect.fn(
    "PackageLibrary.getRevision",
  )(function* ({ packageId, revisionId }) {
    const revision = yield* loadRevision(packageId, revisionId);
    return { revision, summary: summarize(revision, yield* readLocalState(revision)) };
  });

  const verifyRevision: PackageLibrary["Service"]["verifyRevision"] = Effect.fn(
    "PackageLibrary.verifyRevision",
  )(function* ({ packageId, revisionId }) {
    const revision = yield* loadRevision(packageId, revisionId);
    for (const file of revision.files) {
      const blob = yield* readStoredBlob(file);
      if (blob._tag !== "Verified") {
        return yield* new LibraryRevisionCorruptError({
          packageId,
          revisionId,
          reason: "blob",
          entryPath: file.path,
        });
      }
    }
  });

  const openRevision: PackageLibrary["Service"]["openRevision"] = Effect.fn(
    "PackageLibrary.openRevision",
  )(function* ({ packageId, revisionId, portable }) {
    const revision = yield* loadRevision(packageId, revisionId, undefined, portable);
    const members = new Map(revision.files.map((file) => [file.path, file]));
    const readFile = Effect.fn("PackageLibrary.readRevisionFile")(function* (path: string) {
      const file = members.get(path);
      if (file === undefined) {
        return yield* new LibraryRevisionFileNotFoundError({ packageId, revisionId, path });
      }
      const blob = yield* readStoredBlob(file);
      if (blob._tag !== "Verified") {
        return yield* new LibraryRevisionCorruptError({
          packageId,
          revisionId,
          reason: "blob",
          entryPath: file.path,
        });
      }
      return blob.bytes;
    });
    return { revision, blobsDir, readFile } satisfies LibraryOpenedRevision;
  });

  const readRevisionFile: PackageLibrary["Service"]["readRevisionFile"] = ({
    packageId,
    revisionId,
    path,
  }) =>
    openRevision({ packageId, revisionId }).pipe(Effect.flatMap((opened) => opened.readFile(path)));

  const readSelection = Effect.fn("PackageLibrary.readSelection")(function* (projectId: ProjectId) {
    const target = selectionPath(projectId);
    const bytes = yield* readOptional(target);
    if (Option.isNone(bytes)) {
      return {
        schemaVersion: 1,
        projectId,
        generation: 0,
        entries: [],
        locked: [],
        updatedAt: null,
      } satisfies LibraryProjectSelection;
    }
    const saved = yield* decodeSelection(new TextDecoder().decode(bytes.value)).pipe(
      Effect.mapError(storageError("read", target)),
    );
    // The file name is a hash of the ID; a copied file must not hand over another project's pins.
    if (saved.projectId !== projectId) {
      return yield* storageError(
        "read",
        target,
      )(new Error("The saved selection belongs to another project."));
    }
    return saved;
  });

  const resolveEntries = Effect.fn("PackageLibrary.resolveEntries")(function* (
    entries: ReadonlyArray<LibrarySelectionEntry>,
  ) {
    const revisions = new Map<string, LibraryPackageRevision>();
    const mcpCandidates: Array<LibraryMcpAdmissionCandidate> = [];
    for (const entry of entries) {
      const key = `${entry.packageId}\u0000${entry.revisionId}`;
      const revision =
        revisions.get(key) ?? (yield* loadRevision(entry.packageId, entry.revisionId));
      revisions.set(key, revision);
      const byId = new Map(revision.components.map((component) => [component.id, component]));
      for (const componentId of entry.componentIds ?? []) {
        if (!byId.has(componentId)) {
          return yield* new LibraryComponentNotFoundError({
            packageId: entry.packageId,
            revisionId: entry.revisionId,
            componentId,
          });
        }
      }
      const selectedIds =
        entry.componentIds ?? revision.components.map((component) => component.id);
      for (const selectedId of selectedIds) {
        for (const memberId of byId.get(selectedId)!.closure) {
          if (byId.get(memberId)?.kind === "mcp-server") {
            mcpCandidates.push({
              packageId: revision.packageId,
              revisionId: revision.revisionId,
              componentId: memberId,
            });
          }
        }
      }
    }
    const resolved = resolveSelection(entries, (entry) =>
      revisions.get(`${entry.packageId}\u0000${entry.revisionId}`)!,
    );
    const blockedMcp = yield* collectBlockedMcpComponents({
      candidates: mcpCandidates,
      resolveRevision: (ref) => revisions.get(`${ref.packageId}\u0000${ref.revisionId}`)!,
      readDefinitionBytes: Effect.fnUntraced(function* (ref, file) {
        const blob = yield* readStoredBlob(file);
        if (blob._tag !== "Verified") {
          return yield* new LibraryRevisionCorruptError({
            packageId: ref.packageId,
            revisionId: ref.revisionId,
            reason: "blob",
            entryPath: file.path,
          });
        }
        return blob.bytes;
      }),
    });
    return { ...resolved, blockedMcp };
  });

  const getProjectSelection: PackageLibrary["Service"]["getProjectSelection"] = Effect.fn(
    "PackageLibrary.getProjectSelection",
  )(function* ({ projectId }) {
    return yield* readSelection(projectId);
  });

  const resolveProjectSelection: PackageLibrary["Service"]["resolveProjectSelection"] = Effect.fn(
    "PackageLibrary.resolveProjectSelection",
  )(function* ({ projectId }) {
    const saved = yield* readSelection(projectId);
    const resolved = yield* resolveEntries(saved.entries);
    if (resolved.conflicts.length > 0 || resolved.blockedMcp.length > 0) {
      return yield* new LibrarySelectionConflictError({
        projectId,
        conflicts: resolved.conflicts,
        ...(resolved.blockedMcp.length > 0 ? { blockedMcp: resolved.blockedMcp } : {}),
        selectionSource: "environment",
      });
    }
    return { projectId, generation: saved.generation, locked: resolved.locked };
  });

  const previewProjectSelection: PackageLibrary["Service"]["previewProjectSelection"] = Effect.fn(
    "PackageLibrary.previewProjectSelection",
  )(function* ({ projectId, entries }) {
    const current = yield* readSelection(projectId);
    const resolved = yield* resolveEntries(entries);
    return {
      projectId,
      baseGeneration: current.generation,
      locked: resolved.locked,
      changes: diffLocks(current.locked, resolved.locked),
      conflicts: resolved.conflicts,
      ...(resolved.blockedMcp.length > 0 ? { blockedMcp: resolved.blockedMcp } : {}),
    };
  });

  const applyProjectSelection: PackageLibrary["Service"]["applyProjectSelection"] = Effect.fn(
    "PackageLibrary.applyProjectSelection",
  )(function* ({ projectId, entries, expectedGeneration }) {
    const current = yield* readSelection(projectId);
    if (current.generation !== expectedGeneration) {
      return yield* new LibrarySelectionStaleError({
        projectId,
        expectedGeneration,
        actualGeneration: current.generation,
      });
    }
    const resolved = yield* resolveEntries(entries);
    if (resolved.conflicts.length > 0 || resolved.blockedMcp.length > 0) {
      return yield* new LibrarySelectionConflictError({
        projectId,
        conflicts: resolved.conflicts,
        ...(resolved.blockedMcp.length > 0 ? { blockedMcp: resolved.blockedMcp } : {}),
        selectionSource: "environment",
      });
    }
    const next: LibraryProjectSelection = {
      schemaVersion: 1,
      projectId,
      generation: current.generation + 1,
      entries,
      locked: resolved.locked,
      updatedAt: DateTime.formatIso(yield* DateTime.now),
    };
    yield* writeAtomic(selectionPath(projectId), prettyJson(encodeSelection(next)));
    return next;
  }, mutex.withPermits(1));

  return PackageLibrary.of({
    exportPortable,
    importPortable,
    inspectFiles,
    importFiles,
    inspectDirectory,
    importDirectory,
    listPackages,
    listSkillSummaries: skillSummaries.list,
    releaseSkillSummaryIndexes: skillSummaries.releaseSession,
    getRevision,
    verifyRevision,
    openRevision,
    readRevisionFile,
    getProjectSelection,
    resolveProjectSelection,
    previewProjectSelection,
    resolveSelectionEntries: Effect.fn("PackageLibrary.resolveSelectionEntries")(({ entries }) =>
      resolveEntries(entries),
    ),
    applyProjectSelection,
  });
});

export const layer = Layer.effect(PackageLibrary, make);
