import { T3_PROJECT_FILE_NAME, type ProjectId } from "@t3tools/contracts";
import {
  LIBRARY_REPOSITORY_LOCK_FILE,
  LibraryRepositoryDeclaration,
  LibraryRepositoryLock,
  type LibraryContentDigest,
  type LibraryLockedComponent,
  type LibrarySelectionEntry,
} from "@t3tools/contracts/library";
import type { LibraryCheckoutPin } from "@t3tools/contracts/libraryRpc";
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
 * The library selection a session in `cwd` starts with. The checkout's tracked declaration is
 * authoritative; the selection saved in T3 Code applies only where nothing is declared.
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
    /** Read-only: what `resolveForSession` would use in `cwd`, and why a declared lock is unusable. */
    readonly inspectCheckout: (input: {
      readonly projectId: ProjectId;
      readonly cwd: string;
    }) => Effect.Effect<LibraryCheckoutPin, LibraryStorageError>;
    /**
     * Writes only the lock beside `cwd`'s t3.json, from its declaration and local revisions, and
     * only while the existing lock is at `expectedGeneration` (0 when absent) and the declaration
     * still has the inspected `expectedSelectionDigest`. Never edits t3.json.
     */
    readonly writeRepositoryLock: (input: {
      readonly projectId: ProjectId;
      readonly cwd: string;
      readonly expectedGeneration: number;
      readonly expectedSelectionDigest: LibraryContentDigest;
    }) => Effect.Effect<LibraryRepositoryLock, ResolveError>;
  }
>()("t3/library/LibraryCheckoutSelection") {}

const compareCodeUnits = (left: string, right: string) =>
  left < right ? -1 : left > right ? 1 : 0;

/** Order-insensitive: entry and component order never changes what a declaration resolves to. */
export const selectionDigest = (entries: ReadonlyArray<LibrarySelectionEntry>) =>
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

  /** Unparsable JSON is not a declaration, as T3ProjectFileLoader treats it, but it may hide one. */
  const readDeclaration = Effect.fn("LibraryCheckoutSelection.readDeclaration")(function* (
    checkout: string,
  ) {
    const raw = yield* readOptional(path.join(checkout, T3_PROJECT_FILE_NAME), () =>
      lockError("declaration-invalid"),
    );
    if (Option.isNone(raw)) return { kind: "absent" } as const;
    const json = decodeT3Json(raw.value);
    if (Exit.isFailure(json)) {
      yield* Effect.logWarning("t3.json is invalid; ignoring its library declaration");
      return { kind: "unparsable" } as const;
    }
    const value = json.value;
    if (typeof value !== "object" || value === null || !("library" in value)) {
      return { kind: "absent" } as const;
    }
    const declaration = decodeDeclaration(value.library);
    if (Exit.isFailure(declaration)) {
      return yield* lockError("declaration-invalid", declaration.cause);
    }
    const activePrompts = declaration.value.activePrompts;
    if (declaration.value.selection === undefined) {
      return { kind: "absent", activePrompts } as const;
    }
    return { kind: "declared", selection: declaration.value.selection, activePrompts } as const;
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
    selectionSource?: "repository" | "environment",
  ) {
    const resolved = yield* library.resolveSelectionEntries({ entries });
    if (resolved.conflicts.length > 0 || resolved.blockedMcp.length > 0) {
      return yield* new LibrarySelectionConflictError({
        projectId,
        conflicts: resolved.conflicts,
        ...(resolved.blockedMcp.length > 0 ? { blockedMcp: resolved.blockedMcp } : {}),
        ...(selectionSource === undefined ? {} : { selectionSource }),
      });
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

  /** Every field of the result comes from the one `lock` snapshot it was given. */
  const verifyLock = Effect.fn("LibraryCheckoutSelection.verifyLock")(function* (
    projectId: ProjectId,
    selection: ReadonlyArray<LibrarySelectionEntry>,
    lock: LibraryRepositoryLock,
  ) {
    const { digest, ...body } = lock;
    if (lockDigest(body) !== digest) return yield* lockError("lock-tampered");
    if (selectionDigest(selection) !== body.selectionDigest) {
      return yield* lockError("lock-stale");
    }
    const locked = yield* resolveDeclared(projectId, selection, "repository");
    if (!sameLock(locked, body.locked)) return yield* lockError("lock-mismatch");
    return { source: "repository", generation: body.generation, digest, locked } as const;
  });

  const resolveRepository = Effect.fn("LibraryCheckoutSelection.resolveRepository")(function* (
    projectId: ProjectId,
    checkout: string,
    selection: ReadonlyArray<LibrarySelectionEntry>,
  ) {
    const lock = yield* readLock(checkout);
    if (Option.isNone(lock)) return yield* lockError("lock-missing");
    return yield* verifyLock(projectId, selection, lock.value);
  });

  const resolveForSession: LibraryCheckoutSelection["Service"]["resolveForSession"] = Effect.fn(
    "LibraryCheckoutSelection.resolveForSession",
  )(function* ({ projectId, cwd }) {
    const checkout = yield* realCheckout(cwd);
    const declared = yield* readDeclaration(checkout);
    if (declared.kind === "declared") {
      return yield* resolveRepository(projectId, checkout, declared.selection);
    }
    const saved = yield* library.getProjectSelection({ projectId });
    if (saved.entries.length === 0) return { source: "none" };
    if (declared.kind === "unparsable") return yield* lockError("declaration-invalid");
    const locked = yield* resolveDeclared(projectId, saved.entries, "environment");
    return { source: "environment", generation: saved.generation, locked };
  });

  const inspectPin: LibraryCheckoutSelection["Service"]["inspectCheckout"] = Effect.fn(
    "LibraryCheckoutSelection.inspectPin",
  )(function* ({ projectId, cwd }) {
    const checkout = yield* realCheckout(cwd);
    const saved = yield* library.getProjectSelection({ projectId });
    const declared = yield* readDeclaration(checkout).pipe(
      Effect.catchTags({
        LibraryRepositoryLockError: () => Effect.succeed({ kind: "invalid" } as const),
      }),
    );
    const empty = {
      ...("activePrompts" in declared && declared.activePrompts !== undefined
        ? { activePrompts: declared.activePrompts }
        : {}),
      selection: [],
      selectionDigest: null,
      lockGeneration: 0,
      lockDigest: null,
      locked: [],
      environmentGeneration: saved.generation,
    };
    const blockedMcpOf = Effect.fnUntraced(function* (
      entries: ReadonlyArray<LibrarySelectionEntry>,
    ) {
      return yield* resolveDeclared(projectId, entries).pipe(
        Effect.as<LibraryCheckoutPin["blockedMcp"]>(undefined),
        Effect.catchTags({
          LibrarySelectionConflictError: (error) =>
            Effect.succeed(
              error.blockedMcp !== undefined && error.blockedMcp.length > 0
                ? error.blockedMcp
                : undefined,
            ),
          LibraryRevisionNotFoundError: () => Effect.undefined,
          LibraryRevisionCorruptError: () => Effect.undefined,
          LibraryComponentNotFoundError: () => Effect.undefined,
          LibraryStorageError: () => Effect.undefined,
        }),
      );
    });
    if (declared.kind === "absent") {
      if (saved.entries.length === 0) {
        return { ...empty, applies: "none", status: "absent" };
      }
      const blockedMcp = yield* blockedMcpOf(saved.entries);
      if (blockedMcp !== undefined) {
        return {
          ...empty,
          applies: "environment",
          status: "conflict",
          locked: saved.locked,
          blockedMcp,
        };
      }
      return { ...empty, applies: "environment", status: "absent", locked: saved.locked };
    }
    if (declared.kind !== "declared") {
      return {
        ...empty,
        applies:
          declared.kind === "unparsable" && saved.entries.length === 0 ? "none" : "repository",
        status: "declaration-invalid",
      };
    }
    const base = {
      ...empty,
      applies: "repository",
      selection: declared.selection,
      selectionDigest: selectionDigest(declared.selection),
    } as const;
    const read = yield* readLock(checkout).pipe(Effect.option);
    if (Option.isNone(read)) return { ...base, status: "invalid", lockGeneration: null };
    if (Option.isNone(read.value)) {
      const blockedMcp = yield* blockedMcpOf(declared.selection);
      return blockedMcp !== undefined
        ? { ...base, status: "conflict", blockedMcp }
        : { ...base, status: "missing" };
    }
    const lock = read.value.value;
    const lockGeneration = lock.generation;
    const outcome = yield* verifyLock(projectId, declared.selection, lock).pipe(
      Effect.map((resolved) => ({ kind: "valid" as const, resolved })),
      Effect.catchTags({
        LibraryRepositoryLockError: (error) =>
          Effect.succeed({
            kind: "status" as const,
            status:
              error.reason === "lock-stale" || error.reason === "lock-mismatch"
                ? ("stale" as const)
                : ("invalid" as const),
          }),
        LibrarySelectionConflictError: (error) =>
          Effect.succeed({
            kind: "conflict" as const,
            ...(error.blockedMcp !== undefined && error.blockedMcp.length > 0
              ? { blockedMcp: error.blockedMcp }
              : {}),
          }),
        LibraryRevisionNotFoundError: () =>
          Effect.succeed({ kind: "status" as const, status: "unavailable" as const }),
        LibraryRevisionCorruptError: () =>
          Effect.succeed({ kind: "status" as const, status: "unavailable" as const }),
        LibraryComponentNotFoundError: () =>
          Effect.succeed({ kind: "status" as const, status: "unavailable" as const }),
      }),
    );
    if (outcome.kind === "conflict") {
      return {
        ...base,
        status: "conflict",
        lockGeneration,
        ...(outcome.blockedMcp === undefined ? {} : { blockedMcp: outcome.blockedMcp }),
      };
    }
    if (outcome.kind === "status") {
      if (outcome.status === "stale") {
        const blockedMcp = yield* blockedMcpOf(declared.selection);
        if (blockedMcp !== undefined) {
          return { ...base, status: "conflict", lockGeneration, blockedMcp };
        }
      }
      return { ...base, status: outcome.status, lockGeneration };
    }
    return {
      ...base,
      status: "valid",
      lockGeneration,
      lockDigest: outcome.resolved.digest,
      locked: outcome.resolved.locked,
    };
  });

  const inspectCheckout: LibraryCheckoutSelection["Service"]["inspectCheckout"] = Effect.fn(
    "LibraryCheckoutSelection.inspectCheckout",
  )(function* (input) {
    const pin = yield* inspectPin(input);
    if (pin.status === "valid" || pin.status === "absent") return pin;
    // Unverified names can prevent a provider substitution but never authorize delivery.
    const unavailable = new Set<string>();
    const reserve = (locked: readonly LibraryLockedComponent[]) => {
      for (const entry of locked)
        if (entry.kind === "instructions" || entry.kind === "skill")
          unavailable.add(entry.exposedName);
    };
    const previous = yield* readLock(input.cwd).pipe(
      Effect.orElseSucceed(() => Option.none<LibraryRepositoryLock>()),
    );
    if (Option.isSome(previous)) reserve(previous.value.locked);
    else reserve((yield* library.getProjectSelection(input)).locked);
    for (const entry of pin.selection) {
      const resolved = yield* library
        .resolveSelectionEntries({ entries: [entry] })
        .pipe(Effect.option);
      if (Option.isSome(resolved)) reserve(resolved.value.locked);
      else for (const id of entry.componentIds ?? []) unavailable.add(id);
    }
    return unavailable.size ? { ...pin, unavailablePromptNames: [...unavailable] } : pin;
  });

  const writeRepositoryLock: LibraryCheckoutSelection["Service"]["writeRepositoryLock"] = Effect.fn(
    "LibraryCheckoutSelection.writeRepositoryLock",
  )(
    function* ({ projectId, cwd, expectedGeneration, expectedSelectionDigest }) {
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
      if (declaration.kind === "absent") return yield* lockError("not-declared");
      if (declaration.kind === "unparsable") return yield* lockError("declaration-invalid");
      if (selectionDigest(declaration.selection) !== expectedSelectionDigest) {
        return yield* lockError("declaration-changed");
      }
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
      const entries = declaration.selection;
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
        // t3.json is edited outside this lock, so it can change while components resolve.
        const published = yield* readDeclaration(checkout).pipe(
          Effect.catchTags({ LibraryRepositoryLockError: () => Effect.succeed(null) }),
        );
        if (
          published?.kind !== "declared" ||
          selectionDigest(published.selection) !== expectedSelectionDigest
        ) {
          return yield* lockError("declaration-changed");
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

  return LibraryCheckoutSelection.of({ resolveForSession, inspectCheckout, writeRepositoryLock });
});

export const layer = Layer.effect(LibraryCheckoutSelection, make);
