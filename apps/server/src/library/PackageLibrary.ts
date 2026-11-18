import {
  LIBRARY_PACKAGE_MANIFEST_FILE,
  LibraryPackageId,
  LibraryPackageRevision,
  LibraryProjectSelection,
  LibraryRevisionLocalState,
  type LibraryIngestResult,
  type LibraryPackageSummary,
  type LibraryRevisionFile,
  type LibraryRevisionId,
  type LibraryRevisionSummary,
  type LibrarySelectionEntry,
  type LibrarySelectionPreview,
  type LibrarySourceInspection,
} from "@t3tools/contracts/library";
import type { ProjectId } from "@t3tools/contracts";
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
  LibraryRevisionNotFoundError,
  LibrarySelectionConflictError,
  LibrarySelectionStaleError,
  LibrarySourceChangedError,
  LibraryStorageError,
  type LibraryScanError,
} from "./libraryErrors.ts";
import { buildRevision, computeRevisionId, sha256Digest } from "./libraryRevision.ts";
import { diffLocks, resolveSelection } from "./librarySelection.ts";
import { scanSourceDirectory, type ScannedSource } from "./librarySourceScan.ts";

type RevisionReadError =
  | LibraryRevisionNotFoundError
  | LibraryRevisionCorruptError
  | LibraryStorageError;
type SelectionResolveError = RevisionReadError | LibraryComponentNotFoundError;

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
    /** Stores the source as a revision. `expectedRevisionId` rejects a source changed since inspection. */
    readonly importDirectory: (input: {
      readonly sourcePath: string;
      readonly expectedRevisionId?: LibraryRevisionId;
    }) => Effect.Effect<
      LibraryIngestResult,
      LibraryScanError | LibrarySourceChangedError | LibraryStorageError
    >;
    readonly listPackages: () => Effect.Effect<
      ReadonlyArray<LibraryPackageSummary>,
      LibraryStorageError
    >;
    readonly getRevision: (input: {
      readonly packageId: LibraryPackageId;
      readonly revisionId: LibraryRevisionId;
    }) => Effect.Effect<
      { readonly revision: LibraryPackageRevision; readonly summary: LibraryRevisionSummary },
      RevisionReadError
    >;
    /** Re-hashes every stored byte of a revision against its record. */
    readonly verifyRevision: (input: {
      readonly packageId: LibraryPackageId;
      readonly revisionId: LibraryRevisionId;
    }) => Effect.Effect<void, RevisionReadError>;
    readonly getProjectSelection: (input: {
      readonly projectId: ProjectId;
    }) => Effect.Effect<LibraryProjectSelection, LibraryStorageError>;
    readonly previewProjectSelection: (input: {
      readonly projectId: ProjectId;
      readonly entries: ReadonlyArray<LibrarySelectionEntry>;
    }) => Effect.Effect<LibrarySelectionPreview, SelectionResolveError>;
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

  const writeAtomic = Effect.fn("PackageLibrary.writeAtomic")(function* (
    target: string,
    contents: Uint8Array | string,
  ) {
    yield* fileSystem
      .makeDirectory(path.dirname(target), { recursive: true })
      .pipe(Effect.mapError(storageError("create-directory", path.dirname(target))));
    yield* fileSystem
      .makeDirectory(tmpDir, { recursive: true })
      .pipe(Effect.mapError(storageError("create-directory", tmpDir)));
    const temporary = path.join(tmpDir, yield* random.uuidV4());
    const bytes = typeof contents === "string" ? new TextEncoder().encode(contents) : contents;
    yield* fileSystem
      .writeFile(temporary, bytes)
      .pipe(Effect.mapError(storageError("write", temporary)));
    yield* fileSystem
      .rename(temporary, target)
      .pipe(Effect.mapError(storageError("write", target)));
  });

  // Untraced: runs once per file inside the import span.
  const storeBlob = Effect.fnUntraced(function* (file: LibraryRevisionFile, bytes: Uint8Array) {
    const target = blobPath(file.sha256);
    const existing = yield* readOptional(target);
    if (Option.isSome(existing) && sha256Digest(existing.value) === file.sha256) return;
    yield* writeAtomic(target, bytes);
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
    if (
      revision.packageId !== packageId ||
      revision.revisionId !== revisionId ||
      computeRevisionId(revision.files) !== revisionId
    ) {
      return yield* new LibraryRevisionCorruptError({ packageId, revisionId, reason: "digest" });
    }
    return revision;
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

  const importDirectory: PackageLibrary["Service"]["importDirectory"] = Effect.fn(
    "PackageLibrary.importDirectory",
  )(function* ({ sourcePath, expectedRevisionId }) {
    // Validate everything before storing a byte, then store exactly the bytes a second pass hashes.
    const inspected = yield* toInspection(sourcePath, yield* scanSourceDirectory(sourcePath));
    if (expectedRevisionId !== undefined && inspected.revisionId !== expectedRevisionId) {
      return yield* new LibrarySourceChangedError({
        sourcePath,
        expectedRevisionId,
        actualRevisionId: inspected.revisionId,
      });
    }
    let created = false;
    if (!(yield* recordExists(inspected))) {
      const stored = yield* toInspection(
        sourcePath,
        yield* scanSourceDirectory(sourcePath, storeBlob),
      );
      if (stored.revisionId !== inspected.revisionId) {
        return yield* new LibrarySourceChangedError({
          sourcePath,
          expectedRevisionId: inspected.revisionId,
          actualRevisionId: stored.revisionId,
        });
      }
      const importedAt = DateTime.formatIso(yield* DateTime.now);
      // The record is written last: its presence marks the revision as complete.
      yield* writeAtomic(
        localStatePath(stored.packageId, stored.revisionId),
        prettyJson(
          encodeLocalState({
            revisionId: stored.revisionId,
            source: { kind: "directory", path: sourcePath },
            importedAt,
          }),
        ),
      );
      yield* writeAtomic(
        recordPath(stored.packageId, stored.revisionId),
        prettyJson(encodeRevision(stored)),
      );
      created = true;
    }
    return {
      revision: summarize(inspected, yield* readLocalState(inspected)),
      created,
      sameVersionRevisions: yield* sameVersionRevisions(inspected),
    };
  }, mutex.withPermits(1));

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
    let manifestBytes: Uint8Array | null = null;
    for (const file of revision.files) {
      const bytes = yield* readOptional(blobPath(file.sha256));
      if (
        Option.isNone(bytes) ||
        bytes.value.byteLength !== file.size ||
        sha256Digest(bytes.value) !== file.sha256
      ) {
        return yield* new LibraryRevisionCorruptError({
          packageId,
          revisionId,
          reason: "blob",
          entryPath: file.path,
        });
      }
      if (file.path === LIBRARY_PACKAGE_MANIFEST_FILE) manifestBytes = bytes.value;
    }
    const rebuilt = buildRevision({ files: revision.files, manifestBytes });
    if (!rebuilt.ok || encodeRevision(rebuilt.revision) !== encodeRevision(revision)) {
      return yield* new LibraryRevisionCorruptError({ packageId, revisionId, reason: "record" });
    }
  });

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
    return yield* decodeSelection(new TextDecoder().decode(bytes.value)).pipe(
      Effect.mapError(storageError("read", target)),
    );
  });

  const resolveEntries = Effect.fn("PackageLibrary.resolveEntries")(function* (
    entries: ReadonlyArray<LibrarySelectionEntry>,
  ) {
    const revisions = new Map<string, LibraryPackageRevision>();
    for (const entry of entries) {
      const key = `${entry.packageId}\u0000${entry.revisionId}`;
      const revision =
        revisions.get(key) ?? (yield* loadRevision(entry.packageId, entry.revisionId));
      revisions.set(key, revision);
      for (const componentId of entry.componentIds ?? []) {
        if (!revision.components.some((component) => component.id === componentId)) {
          return yield* new LibraryComponentNotFoundError({
            packageId: entry.packageId,
            revisionId: entry.revisionId,
            componentId,
          });
        }
      }
    }
    return resolveSelection(entries, (entry) =>
      revisions.get(`${entry.packageId}\u0000${entry.revisionId}`)!,
    );
  });

  const getProjectSelection: PackageLibrary["Service"]["getProjectSelection"] = Effect.fn(
    "PackageLibrary.getProjectSelection",
  )(function* ({ projectId }) {
    return yield* readSelection(projectId);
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
    if (resolved.conflicts.length > 0) {
      return yield* new LibrarySelectionConflictError({ projectId, conflicts: resolved.conflicts });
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
    inspectDirectory,
    importDirectory,
    listPackages,
    getRevision,
    verifyRevision,
    getProjectSelection,
    previewProjectSelection,
    applyProjectSelection,
  });
});

export const layer = Layer.effect(PackageLibrary, make);
