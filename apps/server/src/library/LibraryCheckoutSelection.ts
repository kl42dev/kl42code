import { T3_PROJECT_FILE_NAME, type ProjectId } from "@t3tools/contracts";
import {
  LIBRARY_REPOSITORY_LOCK_FILE,
  LibraryRepositoryDeclaration,
  LibraryRepositoryLock,
  type LibraryContentDigest,
  type LibraryLockedComponent,
  type LibrarySelectionEntry,
} from "@t3tools/contracts/library";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import {
  LibraryComponentNotFoundError,
  LibraryRepositoryLockError,
  LibraryRevisionCorruptError,
  LibraryRevisionNotFoundError,
  LibrarySelectionConflictError,
  LibraryStorageError,
} from "./libraryErrors.ts";
import { sha256Digest } from "./libraryRevision.ts";
import * as PackageLibrary from "./PackageLibrary.ts";

/**
 * The library selection a session in `cwd` starts with. File-backed semantics, as for t3.json
 * settings: a project selection saved in T3 Code wins, then the checkout's tracked declaration.
 */
export type CheckoutLibrarySelection =
  | { readonly source: "none" }
  | {
      readonly source: "environment";
      readonly generation: number;
      readonly locked: ReadonlyArray<LibraryLockedComponent>;
    }
  | {
      readonly source: "repository";
      readonly generation: number;
      readonly digest: LibraryContentDigest;
      readonly locked: ReadonlyArray<LibraryLockedComponent>;
    };

type ResolveError =
  | LibraryRepositoryLockError
  | LibrarySelectionConflictError
  | LibraryRevisionNotFoundError
  | LibraryRevisionCorruptError
  | LibraryComponentNotFoundError
  | LibraryStorageError;

export class LibraryCheckoutSelection extends Context.Service<
  LibraryCheckoutSelection,
  {
    /**
     * Read-only: never fetches, writes or runs package content. `projectId` is the thread's
     * project, `cwd` the checkout it works in (its worktree, or the project root).
     */
    readonly resolveForSession: (input: {
      readonly projectId: ProjectId;
      readonly cwd: string;
    }) => Effect.Effect<CheckoutLibrarySelection, ResolveError>;
    /**
     * Writes only the lock beside `cwd`'s t3.json, from its declaration and local revisions, and
     * only when the existing lock is at `expectedGeneration` (0 when absent). Never edits t3.json.
     */
    readonly writeRepositoryLock: (input: {
      readonly projectId: ProjectId;
      readonly cwd: string;
      readonly expectedGeneration: number;
    }) => Effect.Effect<LibraryRepositoryLock, ResolveError>;
  }
>()("t3/library/LibraryCheckoutSelection") {}

const compareCodeUnits = (left: string, right: string) =>
  left < right ? -1 : left > right ? 1 : 0;

/** Order-insensitive: entry and component order never changes what a declaration resolves to. */
const selectionDigest = (entries: ReadonlyArray<LibrarySelectionEntry>) =>
  sha256Digest(
    JSON.stringify([
      "t3-library-selection/v1",
      entries
        .map((entry) => [
          entry.packageId,
          entry.revisionId,
          entry.componentIds ? entry.componentIds.toSorted(compareCodeUnits) : null,
        ])
        .toSorted((left, right) => compareCodeUnits(JSON.stringify(left), JSON.stringify(right))),
    ]),
  );

const lockedTuples = (locked: ReadonlyArray<LibraryLockedComponent>) =>
  locked.map((item) => [
    item.packageId,
    item.revisionId,
    item.componentId,
    item.kind,
    item.exposedName,
    item.digest,
    item.via,
  ]);

const lockDigest = (lock: Omit<LibraryRepositoryLock, "digest">) =>
  sha256Digest(
    JSON.stringify([
      "t3-library-lock/v1",
      lock.schemaVersion,
      lock.generation,
      lock.selectionDigest,
      lockedTuples(lock.locked),
    ]),
  );

export function makeRepositoryLock(input: {
  readonly generation: number;
  readonly entries: ReadonlyArray<LibrarySelectionEntry>;
  readonly locked: ReadonlyArray<LibraryLockedComponent>;
}): LibraryRepositoryLock {
  const body = {
    schemaVersion: 1 as const,
    generation: input.generation,
    selectionDigest: selectionDigest(input.entries),
    locked: input.locked,
  };
  return { ...body, digest: lockDigest(body) };
}

const encodeLock = Schema.encodeSync(LibraryRepositoryLock);
export const encodeRepositoryLock = (lock: LibraryRepositoryLock) =>
  `${JSON.stringify(encodeLock(lock), null, 2)}\n`;

const decodeLock = Schema.decodeUnknownExit(Schema.fromJsonString(LibraryRepositoryLock), {
  onExcessProperty: "error",
});
const decodeT3Json = Schema.decodeUnknownExit(fromLenientJson(Schema.Unknown));
const decodeDeclaration = Schema.decodeUnknownExit(LibraryRepositoryDeclaration, {
  onExcessProperty: "error",
});

const sameLock = (
  left: ReadonlyArray<LibraryLockedComponent>,
  right: ReadonlyArray<LibraryLockedComponent>,
) => JSON.stringify(lockedTuples(left)) === JSON.stringify(lockedTuples(right));

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const library = yield* PackageLibrary.PackageLibrary;
  const writeMutex = yield* Semaphore.make(1);

  const lockError = (reason: LibraryRepositoryLockError["reason"], cause?: unknown) =>
    new LibraryRepositoryLockError({ reason, ...(cause === undefined ? {} : { cause }) });

  const readOptional = (target: string, onError: () => LibraryRepositoryLockError) =>
    fileSystem.readFileString(target).pipe(
      Effect.asSome,
      Effect.catchTags({
        PlatformError: (cause) =>
          cause.reason._tag === "NotFound"
            ? Effect.succeed(Option.none<string>())
            : Effect.fail(onError()),
      }),
    );

  /** None when t3.json is absent, unparsable (as T3ProjectFileLoader treats it) or has no `library`. */
  const readDeclaration = Effect.fn("LibraryCheckoutSelection.readDeclaration")(function* (
    checkout: string,
  ) {
    const raw = yield* readOptional(path.join(checkout, T3_PROJECT_FILE_NAME), () =>
      lockError("declaration-invalid"),
    );
    if (Option.isNone(raw)) return Option.none<LibraryRepositoryDeclaration>();
    const json = decodeT3Json(raw.value);
    if (Exit.isFailure(json)) {
      yield* Effect.logWarning("t3.json is invalid; ignoring its library declaration");
      return Option.none<LibraryRepositoryDeclaration>();
    }
    const value = json.value;
    if (typeof value !== "object" || value === null || !("library" in value)) {
      return Option.none<LibraryRepositoryDeclaration>();
    }
    const declaration = decodeDeclaration(value.library);
    if (Exit.isFailure(declaration)) {
      return yield* lockError("declaration-invalid", declaration.cause);
    }
    return Option.some(declaration.value);
  });

  const readLock = Effect.fn("LibraryCheckoutSelection.readLock")(function* (checkout: string) {
    const raw = yield* readOptional(path.join(checkout, LIBRARY_REPOSITORY_LOCK_FILE), () =>
      lockError("lock-invalid"),
    );
    if (Option.isNone(raw)) return Option.none<LibraryRepositoryLock>();
    const lock = decodeLock(raw.value);
    if (Exit.isFailure(lock)) return yield* lockError("lock-invalid", lock.cause);
    return Option.some(lock.value);
  });

  const resolveDeclared = Effect.fn("LibraryCheckoutSelection.resolveDeclared")(function* (
    projectId: ProjectId,
    entries: ReadonlyArray<LibrarySelectionEntry>,
  ) {
    const resolved = yield* library.resolveSelectionEntries({ entries });
    if (resolved.conflicts.length > 0) {
      return yield* new LibrarySelectionConflictError({ projectId, conflicts: resolved.conflicts });
    }
    return resolved.locked;
  });

  const realCheckout = (cwd: string) =>
    fileSystem
      .realPath(cwd)
      .pipe(
        Effect.mapError(
          (cause) => new LibraryStorageError({ operation: "read", path: cwd, cause }),
        ),
      );

  const resolveForSession: LibraryCheckoutSelection["Service"]["resolveForSession"] = Effect.fn(
    "LibraryCheckoutSelection.resolveForSession",
  )(function* ({ projectId, cwd }) {
    const saved = yield* library.getProjectSelection({ projectId });
    if (saved.entries.length > 0) {
      const locked = yield* resolveDeclared(projectId, saved.entries);
      return { source: "environment", generation: saved.generation, locked };
    }
    const checkout = yield* realCheckout(cwd);
    const declaration = yield* readDeclaration(checkout);
    if (Option.isNone(declaration)) return { source: "none" };
    const lock = yield* readLock(checkout);
    if (Option.isNone(lock)) return yield* lockError("lock-missing");
    const { digest, ...body } = lock.value;
    if (lockDigest(body) !== digest) return yield* lockError("lock-tampered");
    if (selectionDigest(declaration.value.selection) !== body.selectionDigest) {
      return yield* lockError("lock-stale");
    }
    const locked = yield* resolveDeclared(projectId, declaration.value.selection);
    if (!sameLock(locked, body.locked)) return yield* lockError("lock-mismatch");
    return { source: "repository", generation: body.generation, digest, locked };
  });

  const writeRepositoryLock: LibraryCheckoutSelection["Service"]["writeRepositoryLock"] = Effect.fn(
    "LibraryCheckoutSelection.writeRepositoryLock",
  )(
    function* ({ projectId, cwd, expectedGeneration }) {
      const checkout = yield* realCheckout(cwd);
      const target = path.join(checkout, LIBRARY_REPOSITORY_LOCK_FILE);
      const storageError = (cause: unknown) =>
        new LibraryStorageError({ operation: "write", path: target, cause });
      // One checkout can be registered by multiple T3 server processes.
      const writeLock = `${target}.write-lock`;
      yield* Effect.acquireRelease(
        fileSystem.open(writeLock, { flag: "wx", mode: 0o600 }).pipe(
          Effect.scoped,
          Effect.mapError((cause) =>
            cause.reason._tag === "AlreadyExists"
              ? lockError("write-in-progress")
              : storageError(cause),
          ),
        ),
        () => fileSystem.remove(writeLock).pipe(Effect.ignore({ log: true })),
      );
      const declaration = yield* readDeclaration(checkout);
      if (Option.isNone(declaration)) return yield* lockError("not-declared");
      const before = yield* readOptional(target, () => lockError("lock-invalid"));
      if (Option.isSome(before)) {
        // Replacing through a link could write outside the checkout.
        const resolvedTarget = yield* fileSystem
          .realPath(target)
          .pipe(Effect.mapError(() => lockError("lock-unsafe-path")));
        if (resolvedTarget !== target) return yield* lockError("lock-unsafe-path");
      }
      const current = Option.isSome(before) ? yield* readLock(checkout) : Option.none();
      const actualGeneration = Option.isSome(current) ? current.value.generation : 0;
      if (actualGeneration !== expectedGeneration) {
        return yield* new LibraryRepositoryLockError({
          reason: "generation-stale",
          actualGeneration,
        });
      }
      const entries = declaration.value.selection;
      const locked = yield* resolveDeclared(projectId, entries);
      const next = makeRepositoryLock({ generation: actualGeneration + 1, entries, locked });
      const stagingDir = yield* Effect.acquireRelease(
        fileSystem
          .makeTempDirectory({ directory: checkout, prefix: ".t3.library.lock-" })
          .pipe(Effect.mapError(storageError)),
        (directory) =>
          fileSystem
            .remove(directory, { recursive: true, force: true })
            .pipe(Effect.ignore({ log: true })),
      );
      const staged = path.join(stagingDir, LIBRARY_REPOSITORY_LOCK_FILE);
      yield* fileSystem
        .writeFileString(staged, encodeRepositoryLock(next))
        .pipe(Effect.mapError(storageError), Effect.uninterruptible);
      // A late native link or rename must finish before another writer acquires the lock.
      yield* Effect.gen(function* () {
        const latest = yield* readOptional(target, () => lockError("lock-invalid"));
        if (Option.getOrNull(latest) !== Option.getOrNull(before)) {
          return yield* lockError("generation-stale");
        }
        if (Option.isNone(before)) {
          // Exclusive create: a lock written concurrently by another process is never replaced.
          yield* fileSystem
            .link(staged, target)
            .pipe(
              Effect.mapError((cause) =>
                cause.reason._tag === "AlreadyExists"
                  ? lockError("generation-stale")
                  : storageError(cause),
              ),
            );
        } else {
          yield* fileSystem.rename(staged, target).pipe(Effect.mapError(storageError));
        }
      }).pipe(Effect.uninterruptible);
      return next;
    },
    Effect.scoped,
    writeMutex.withPermits(1),
  );

  return LibraryCheckoutSelection.of({ resolveForSession, writeRepositoryLock });
});

export const layer = Layer.effect(LibraryCheckoutSelection, make);
