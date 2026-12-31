import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts";
import {
  LIBRARY_REPOSITORY_LOCK_FILE,
  type LibraryComponentId,
  type LibraryPackageId,
  type LibraryRevisionId,
  type LibrarySelectionEntry,
} from "@t3tools/contracts/library";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as LibraryCheckoutSelection from "./LibraryCheckoutSelection.ts";
import * as PackageLibrary from "./PackageLibrary.ts";
import { LibraryRevisionNotFoundError, LibraryStorageError } from "./libraryErrors.ts";
import { sha256Digest } from "./libraryRevision.ts";

const testLayer = LibraryCheckoutSelection.layer.pipe(
  Layer.provideMerge(PackageLibrary.layer),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-library-checkout-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const PACKAGE_ID = "acme.review-kit" as LibraryPackageId;
const REVIEW = "review" as LibraryComponentId;
const projectA = ProjectId.make("project-a");
const projectB = ProjectId.make("project-b");

/** Inert package: the hook would leave `marker` behind if anything ever executed it. */
const packageTree = (version: string, marker: string): Record<string, string> => ({
  "t3-package.json": JSON.stringify({
    schemaVersion: 1,
    packageId: PACKAGE_ID,
    version,
    components: [
      { id: "review", kind: "skill", path: "skills/review" },
      { id: "on-start", kind: "hook", path: "hooks/on-start.sh" },
    ],
  }),
  "skills/review/SKILL.md": `---\nname: review\n---\nReview the diff (${version}).\n`,
  "hooks/on-start.sh": `#!/bin/sh\ntouch '${marker}'\n`,
});

const writeFiles = Effect.fn("writeFiles")(function* (root: string, files: Record<string, string>) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const [relative, contents] of Object.entries(files)) {
    const target = path.join(root, relative);
    yield* fileSystem.makeDirectory(path.dirname(target), { recursive: true });
    yield* fileSystem.writeFileString(target, contents);
  }
});

/** Two imported revisions and three checkouts: a project root, its worktree and another project. */
const setup = Effect.fn("setup")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const library = yield* PackageLibrary.PackageLibrary;
  const scratch = yield* fileSystem.realPath(
    yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-library-checkout-src-" }),
  );
  const marker = path.join(scratch, "executed");
  const revisions: Array<LibraryRevisionId> = [];
  for (const version of ["1.0.0", "2.0.0"]) {
    const source = path.join(scratch, `package-${version}`);
    yield* writeFiles(source, packageTree(version, marker));
    revisions.push((yield* library.importDirectory({ sourcePath: source })).revision.revisionId);
  }
  const root = path.join(scratch, "repo");
  const worktree = path.join(scratch, "repo", ".wt", "feature");
  const other = path.join(scratch, "other");
  for (const directory of [root, worktree, other]) {
    yield* fileSystem.makeDirectory(directory, { recursive: true });
  }
  return { scratch, marker, r1: revisions[0]!, r2: revisions[1]!, root, worktree, other };
});

const declare = (checkout: string, selection: ReadonlyArray<LibrarySelectionEntry>) =>
  writeFiles(checkout, {
    "t3.json": `{\n  // team config\n  "defaultThreadEnvMode": "worktree",\n  "library": ${JSON.stringify({ selection })},\n}\n`,
  });

const copyCheckoutConfig = Effect.fn("copyCheckoutConfig")(function* (from: string, to: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const name of ["t3.json", LIBRARY_REPOSITORY_LOCK_FILE]) {
    yield* fileSystem.copyFile(path.join(from, name), path.join(to, name));
  }
});

const isolatedResolver = (
  fileSystem: FileSystem.FileSystem,
  library: PackageLibrary.PackageLibrary["Service"],
) =>
  LibraryCheckoutSelection.LibraryCheckoutSelection.pipe(
    Effect.provide(Layer.fresh(LibraryCheckoutSelection.layer)),
    Effect.provideService(FileSystem.FileSystem, fileSystem),
    Effect.provideService(PackageLibrary.PackageLibrary, library),
  );

describe("LibraryCheckoutSelection", () => {
  it.effect("serializes repository lock publication across service instances", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const library = yield* PackageLibrary.PackageLibrary;
      const checkouts = yield* LibraryCheckoutSelection.LibraryCheckoutSelection;
      const { r1, root } = yield* setup();
      const entries = [{ packageId: PACKAGE_ID, revisionId: r1 }];
      yield* declare(root, entries);
      const input = {
        projectId: projectA,
        cwd: root,
        expectedGeneration: 1,
        expectedSelectionDigest: LibraryCheckoutSelection.selectionDigest(entries),
      };
      yield* checkouts.writeRepositoryLock({ ...input, expectedGeneration: 0 });
      const publishing = yield* Deferred.make<void>();
      const proceed = yield* Deferred.make<void>();
      const firstService = yield* isolatedResolver(
        {
          ...fs,
          rename: (from, to) =>
            Deferred.succeed(publishing, undefined).pipe(
              Effect.andThen(Deferred.await(proceed)),
              Effect.andThen(fs.rename(from, to)),
            ),
        },
        library,
      );
      const first = yield* Effect.forkChild(firstService.writeRepositoryLock(input));
      yield* Deferred.await(publishing);
      const competing = yield* checkouts.writeRepositoryLock(input).pipe(Effect.result);
      yield* Deferred.succeed(proceed, undefined);
      expect((yield* Fiber.join(first)).generation).toBe(2);
      expect(competing).toMatchObject({
        _tag: "Failure",
        failure: { reason: "write-in-progress" },
      });
      expect(
        (yield* checkouts.writeRepositoryLock({ ...input, expectedGeneration: 2 })).generation,
      ).toBe(3);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("uses one saved selection snapshot when a concurrent clear changes precedence", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const library = yield* PackageLibrary.PackageLibrary;
      const checkouts = yield* LibraryCheckoutSelection.LibraryCheckoutSelection;
      const { r2, root } = yield* setup();
      const saved = yield* library.applyProjectSelection({
        projectId: projectA,
        entries: [{ packageId: PACKAGE_ID, revisionId: r2, componentIds: [REVIEW] }],
        expectedGeneration: 0,
      });
      const resolver = yield* isolatedResolver(fs, {
        ...library,
        getProjectSelection: (input) =>
          library.getProjectSelection(input).pipe(
            Effect.tap(() =>
              library
                .applyProjectSelection({
                  ...input,
                  entries: [],
                  expectedGeneration: saved.generation,
                })
                .pipe(Effect.orDie),
            ),
          ),
      });
      const input = { projectId: projectA, cwd: root };
      expect(yield* resolver.resolveForSession(input)).toEqual({
        source: "environment",
        generation: saved.generation,
        locked: saved.locked,
      });
      expect(yield* checkouts.resolveForSession(input)).toEqual({ source: "none" });
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("cleans a staging directory acquired while a lock write is cancelled", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const library = yield* PackageLibrary.PackageLibrary;
      const { r1, root } = yield* setup();
      yield* declare(root, [{ packageId: PACKAGE_ID, revisionId: r1 }]);
      const initialFiles = yield* fs.readDirectory(root);
      const staged = yield* Deferred.make<string>();
      const proceed = yield* Deferred.make<void>();
      const resolver = yield* isolatedResolver(
        {
          ...fs,
          makeTempDirectory: (options) =>
            fs.makeTempDirectory(options).pipe(
              Effect.tap((directory) => Deferred.succeed(staged, directory)),
              Effect.tap(() => Deferred.await(proceed)),
            ),
        },
        library,
      );
      const writer = yield* Effect.forkChild(
        resolver.writeRepositoryLock({
          projectId: projectA,
          cwd: root,
          expectedGeneration: 0,
          expectedSelectionDigest: LibraryCheckoutSelection.selectionDigest([
            { packageId: PACKAGE_ID, revisionId: r1 },
          ]),
        }),
      );
      const directory = yield* Deferred.await(staged);
      const cancel = yield* Fiber.interrupt(writer).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Deferred.succeed(proceed, undefined);
      yield* Fiber.join(cancel);
      expect(Exit.hasInterrupts(yield* Fiber.await(writer))).toBe(true);
      expect(yield* fs.exists(directory)).toBe(false);
      expect(yield* fs.readDirectory(root)).toEqual(initialFiles);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("keys a session's saved selection by project, whichever checkout it runs in", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const library = yield* PackageLibrary.PackageLibrary;
      const checkouts = yield* LibraryCheckoutSelection.LibraryCheckoutSelection;
      const { marker, r1, r2, root, worktree, other } = yield* setup();

      const saved = yield* library.applyProjectSelection({
        projectId: projectA,
        entries: [{ packageId: PACKAGE_ID, revisionId: r1, componentIds: [REVIEW] }],
        expectedGeneration: 0,
      });
      yield* writeFiles(root, {
        "t3.json": JSON.stringify({ library: { activePrompts: ["review"] } }),
      });
      expect(yield* checkouts.inspectCheckout({ projectId: projectA, cwd: root })).toMatchObject({
        activePrompts: ["review"],
        locked: saved.locked,
      });
      const atRoot = yield* checkouts.resolveForSession({ projectId: projectA, cwd: root });
      const inWorktree = yield* checkouts.resolveForSession({ projectId: projectA, cwd: worktree });
      expect(atRoot).toEqual({ source: "environment", generation: 1, locked: saved.locked });
      expect(inWorktree).toEqual(atRoot);

      // Another project never inherits it, even in a checkout of the same directory tree.
      expect(yield* checkouts.resolveForSession({ projectId: projectB, cwd: worktree })).toEqual({
        source: "none",
      });
      expect(yield* checkouts.resolveForSession({ projectId: projectB, cwd: other })).toEqual({
        source: "none",
      });

      // A tracked declaration is authoritative for its own checkout only, whatever was saved.
      yield* declare(worktree, [{ packageId: PACKAGE_ID, revisionId: r2 }]);
      yield* checkouts.writeRepositoryLock({
        projectId: projectB,
        cwd: worktree,
        expectedGeneration: 0,
        expectedSelectionDigest: LibraryCheckoutSelection.selectionDigest([
          { packageId: PACKAGE_ID, revisionId: r2 },
        ]),
      });
      expect(yield* checkouts.resolveForSession({ projectId: projectA, cwd: root })).toEqual(
        atRoot,
      );
      for (const projectId of [projectA, projectB]) {
        const declared = yield* checkouts.resolveForSession({ projectId, cwd: worktree });
        expect(declared).toMatchObject({ source: "repository", generation: 1 });
        expect(
          declared.source === "repository" && declared.locked.map((c) => c.revisionId),
        ).toEqual([r2, r2]);
      }
      expect(yield* fileSystem.exists(marker)).toBe(false);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("reproduces a declared selection in a new worktree from local revisions", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const checkouts = yield* LibraryCheckoutSelection.LibraryCheckoutSelection;
      const { scratch, marker, r1, root, worktree } = yield* setup();
      const entries = [{ packageId: PACKAGE_ID, revisionId: r1, componentIds: [REVIEW] }];
      yield* declare(root, entries);
      const t3Json = yield* fileSystem.readFileString(path.join(root, "t3.json"));

      const lock = yield* checkouts.writeRepositoryLock({
        projectId: projectA,
        cwd: root,
        expectedGeneration: 0,
        expectedSelectionDigest: LibraryCheckoutSelection.selectionDigest(entries),
      });
      expect(lock.generation).toBe(1);
      expect(lock.locked).toEqual([
        expect.objectContaining({ componentId: REVIEW, revisionId: r1, via: "selected" }),
      ]);
      expect(yield* fileSystem.readFileString(path.join(root, "t3.json"))).toBe(t3Json);
      const written = yield* fileSystem.readFileString(
        path.join(root, LIBRARY_REPOSITORY_LOCK_FILE),
      );
      expect(written).toBe(LibraryCheckoutSelection.encodeRepositoryLock(lock));
      expect(written).not.toContain(scratch);
      expect(written).not.toContain(projectA);
      expect(yield* fileSystem.readDirectory(root)).toEqual(
        expect.not.arrayContaining([expect.stringMatching(/^\.t3\.library\.lock-/)]),
      );

      // A new worktree checks out the tracked files; the lock reproduces the same components.
      yield* copyCheckoutConfig(root, worktree);
      expect(yield* checkouts.resolveForSession({ projectId: projectA, cwd: worktree })).toEqual({
        source: "repository",
        generation: 1,
        digest: lock.digest,
        locked: lock.locked,
      });
      expect(yield* fileSystem.exists(marker)).toBe(false);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("refuses an absent, damaged, stale or unreproducible lock instead of guessing", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const checkouts = yield* LibraryCheckoutSelection.LibraryCheckoutSelection;
      const { r1, r2, root, worktree } = yield* setup();
      const lockPath = path.join(worktree, LIBRARY_REPOSITORY_LOCK_FILE);
      const resolveError = checkouts
        .resolveForSession({ projectId: projectA, cwd: worktree })
        .pipe(Effect.flip);
      const entries = [{ packageId: PACKAGE_ID, revisionId: r1 }];
      yield* declare(root, entries);
      const lock = yield* checkouts.writeRepositoryLock({
        projectId: projectA,
        cwd: root,
        expectedGeneration: 0,
        expectedSelectionDigest: LibraryCheckoutSelection.selectionDigest(entries),
      });
      const encoded = LibraryCheckoutSelection.encodeRepositoryLock(lock);

      yield* declare(worktree, entries);
      expect(yield* resolveError).toMatchObject({ reason: "lock-missing" });

      yield* fileSystem.writeFileString(lockPath, "{ not json");
      expect(yield* resolveError).toMatchObject({ reason: "lock-invalid" });

      yield* fileSystem.writeFileString(lockPath, encoded.replace('"review"', '"reviewer"'));
      expect(yield* resolveError).toMatchObject({ reason: "lock-tampered" });

      yield* fileSystem.writeFileString(lockPath, encoded);
      yield* declare(worktree, [{ packageId: PACKAGE_ID, revisionId: r2 }]);
      expect(yield* resolveError).toMatchObject({ reason: "lock-stale" });

      // A self-consistent lock that local revisions do not reproduce.
      yield* declare(worktree, entries);
      const forged = LibraryCheckoutSelection.makeRepositoryLock({
        generation: 1,
        entries,
        locked: lock.locked.filter((component) => component.componentId === REVIEW),
      });
      yield* fileSystem.writeFileString(
        lockPath,
        LibraryCheckoutSelection.encodeRepositoryLock(forged),
      );
      expect(yield* resolveError).toMatchObject({ reason: "lock-mismatch" });

      // A revision this environment does not hold is reported, never fetched.
      const absent = [
        { packageId: PACKAGE_ID, revisionId: sha256Digest("not imported") as LibraryRevisionId },
      ];
      yield* declare(worktree, absent);
      yield* fileSystem.writeFileString(
        lockPath,
        LibraryCheckoutSelection.encodeRepositoryLock(
          LibraryCheckoutSelection.makeRepositoryLock({
            generation: 1,
            entries: absent,
            locked: [],
          }),
        ),
      );
      expect(yield* resolveError).toMatchObject({ _tag: "LibraryRevisionNotFoundError" });

      yield* writeFiles(worktree, { "t3.json": `{ "library": { "selection": "all" } }` });
      expect(yield* resolveError).toMatchObject({ reason: "declaration-invalid" });
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("writes only a declared lock, at the expected generation, never through a link", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const checkouts = yield* LibraryCheckoutSelection.LibraryCheckoutSelection;
      const { scratch, r1, root, worktree, other } = yield* setup();
      const expectedSelectionDigest = LibraryCheckoutSelection.selectionDigest([
        { packageId: PACKAGE_ID, revisionId: r1 },
      ]);
      const write = (cwd: string, expectedGeneration: number) =>
        checkouts.writeRepositoryLock({
          projectId: projectA,
          cwd,
          expectedGeneration,
          expectedSelectionDigest,
        });

      expect(yield* write(other, 0).pipe(Effect.flip)).toMatchObject({ reason: "not-declared" });
      expect(yield* fileSystem.exists(path.join(other, LIBRARY_REPOSITORY_LOCK_FILE))).toBe(false);

      yield* declare(root, [{ packageId: PACKAGE_ID, revisionId: r1 }]);
      expect((yield* write(root, 0)).generation).toBe(1);
      expect(yield* write(root, 0).pipe(Effect.flip)).toMatchObject({
        reason: "generation-stale",
        actualGeneration: 1,
      });
      expect((yield* write(root, 1)).generation).toBe(2);

      const outside = path.join(scratch, "outside.json");
      yield* fileSystem.writeFileString(outside, "keep");
      yield* declare(worktree, [{ packageId: PACKAGE_ID, revisionId: r1 }]);
      yield* fileSystem.symlink(outside, path.join(worktree, LIBRARY_REPOSITORY_LOCK_FILE));
      expect(yield* write(worktree, 0).pipe(Effect.flip)).toMatchObject({
        reason: "lock-unsafe-path",
      });
      expect(yield* fileSystem.readFileString(outside)).toBe("keep");
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("prefers the declaration and falls back only when it is removed", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const library = yield* PackageLibrary.PackageLibrary;
      const checkouts = yield* LibraryCheckoutSelection.LibraryCheckoutSelection;
      const { r1, r2, worktree } = yield* setup();
      const resolve = checkouts.resolveForSession({ projectId: projectA, cwd: worktree });
      yield* declare(worktree, [{ packageId: PACKAGE_ID, revisionId: r1 }]);
      yield* checkouts.writeRepositoryLock({
        projectId: projectA,
        cwd: worktree,
        expectedGeneration: 0,
        expectedSelectionDigest: LibraryCheckoutSelection.selectionDigest([
          { packageId: PACKAGE_ID, revisionId: r1 },
        ]),
      });
      yield* library.applyProjectSelection({
        projectId: projectA,
        entries: [{ packageId: PACKAGE_ID, revisionId: r2 }],
        expectedGeneration: 0,
      });
      expect(yield* resolve).toMatchObject({ source: "repository", generation: 1 });

      // A broken declared lock is an error even though a saved selection exists.
      yield* fileSystem.remove(path.join(worktree, LIBRARY_REPOSITORY_LOCK_FILE));
      expect(yield* resolve.pipe(Effect.flip)).toMatchObject({ reason: "lock-missing" });

      // An unparsable t3.json might declare a selection, so the saved one is not substituted.
      yield* writeFiles(worktree, { "t3.json": `{ "library": ` });
      expect(yield* resolve.pipe(Effect.flip)).toMatchObject({ reason: "declaration-invalid" });

      // Removing the declaration hands the checkout to the environment selection, then to none.
      yield* writeFiles(worktree, { "t3.json": `{ "defaultThreadEnvMode": "worktree" }` });
      expect(yield* resolve).toMatchObject({ source: "environment", generation: 1 });
      yield* library.applyProjectSelection({
        projectId: projectA,
        entries: [],
        expectedGeneration: 1,
      });
      expect(yield* resolve).toEqual({ source: "none" });
      yield* writeFiles(worktree, { "t3.json": `{ "library": ` });
      expect(yield* resolve).toEqual({ source: "none" });
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("inspects which selection a checkout uses and why a declared lock is unusable", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const library = yield* PackageLibrary.PackageLibrary;
      const checkouts = yield* LibraryCheckoutSelection.LibraryCheckoutSelection;
      const { r1, r2, root, worktree } = yield* setup();
      const lockPath = path.join(root, LIBRARY_REPOSITORY_LOCK_FILE);
      const inspect = checkouts.inspectCheckout({ projectId: projectA, cwd: root });
      const entries = [{ packageId: PACKAGE_ID, revisionId: r1, componentIds: [REVIEW] }];

      expect(yield* inspect).toEqual({
        applies: "none",
        status: "absent",
        selection: [],
        selectionDigest: null,
        lockGeneration: 0,
        lockDigest: null,
        locked: [],
        environmentGeneration: 0,
      });
      const saved = yield* library.applyProjectSelection({
        projectId: projectA,
        entries: [{ packageId: PACKAGE_ID, revisionId: r2 }],
        expectedGeneration: 0,
      });
      expect(yield* inspect).toMatchObject({
        applies: "environment",
        status: "absent",
        locked: saved.locked,
        environmentGeneration: 1,
      });

      yield* declare(root, entries);
      expect(yield* inspect).toMatchObject({
        applies: "repository",
        status: "missing",
        selection: entries,
        lockGeneration: 0,
        locked: [],
      });
      const lock = yield* checkouts.writeRepositoryLock({
        projectId: projectA,
        cwd: root,
        expectedGeneration: 0,
        expectedSelectionDigest: LibraryCheckoutSelection.selectionDigest(entries),
      });
      expect(yield* inspect).toEqual({
        applies: "repository",
        status: "valid",
        selection: entries,
        selectionDigest: LibraryCheckoutSelection.selectionDigest(entries),
        lockGeneration: 1,
        lockDigest: lock.digest,
        locked: lock.locked,
        environmentGeneration: 1,
      });
      // The worktree has its own checkout state.
      expect(
        yield* checkouts.inspectCheckout({ projectId: projectA, cwd: worktree }),
      ).toMatchObject({ applies: "environment", status: "absent" });

      yield* declare(root, [{ packageId: PACKAGE_ID, revisionId: r2 }]);
      expect(yield* inspect).toMatchObject({ status: "stale", lockGeneration: 1, locked: [] });
      yield* fileSystem.writeFileString(
        lockPath,
        LibraryCheckoutSelection.encodeRepositoryLock(lock).replace('"review"', '"reviewer"'),
      );
      expect(yield* inspect).toMatchObject({ status: "invalid", lockGeneration: 1 });
      yield* fileSystem.writeFileString(lockPath, "{ not json");
      expect(yield* inspect).toMatchObject({ status: "invalid", lockGeneration: null });
      const absent = [
        { packageId: PACKAGE_ID, revisionId: sha256Digest("not imported") as LibraryRevisionId },
      ];
      yield* declare(root, absent);
      yield* fileSystem.writeFileString(
        lockPath,
        LibraryCheckoutSelection.encodeRepositoryLock(
          LibraryCheckoutSelection.makeRepositoryLock({
            generation: 3,
            entries: absent,
            locked: [],
          }),
        ),
      );
      expect(yield* inspect).toMatchObject({ status: "unavailable", lockGeneration: 3 });
      yield* writeFiles(root, { "t3.json": `{ "library": { "selection": "all" } }` });
      expect(yield* inspect).toMatchObject({
        applies: "repository",
        status: "declaration-invalid",
        selection: [],
        selectionDigest: null,
      });
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("refuses a lock for a declaration other than the inspected one", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const checkouts = yield* LibraryCheckoutSelection.LibraryCheckoutSelection;
      const { r1, r2, root } = yield* setup();
      const inspect = checkouts.inspectCheckout({ projectId: projectA, cwd: root });
      yield* declare(root, [{ packageId: PACKAGE_ID, revisionId: r1 }]);
      const reviewed = yield* inspect;
      yield* declare(root, [{ packageId: PACKAGE_ID, revisionId: r2 }]);
      const t3Json = yield* fs.readFileString(path.join(root, "t3.json"));

      expect(
        yield* checkouts
          .writeRepositoryLock({
            projectId: projectA,
            cwd: root,
            expectedGeneration: reviewed.lockGeneration ?? -1,
            expectedSelectionDigest: reviewed.selectionDigest ?? "",
          })
          .pipe(Effect.flip),
      ).toMatchObject({ _tag: "LibraryRepositoryLockError", reason: "declaration-changed" });
      expect(yield* fs.exists(path.join(root, LIBRARY_REPOSITORY_LOCK_FILE))).toBe(false);
      expect(yield* fs.readFileString(path.join(root, "t3.json"))).toBe(t3Json);

      // Locking the new declaration takes another inspection and another explicit write.
      const refreshed = yield* inspect;
      expect(refreshed.selectionDigest).not.toBe(reviewed.selectionDigest);
      const written = yield* checkouts.writeRepositoryLock({
        projectId: projectA,
        cwd: root,
        expectedGeneration: refreshed.lockGeneration ?? -1,
        expectedSelectionDigest: refreshed.selectionDigest ?? "",
      });
      expect(written.locked.map((component) => component.revisionId)).toEqual([r2, r2]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("refuses to publish a lock when the declaration changes while it resolves", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const library = yield* PackageLibrary.PackageLibrary;
      const checkouts = yield* LibraryCheckoutSelection.LibraryCheckoutSelection;
      const { r1, r2, root, marker } = yield* setup();
      yield* declare(root, [{ packageId: PACKAGE_ID, revisionId: r1 }]);
      const reviewed = yield* checkouts.inspectCheckout({ projectId: projectA, cwd: root });
      const redeclare = declare(root, [{ packageId: PACKAGE_ID, revisionId: r2 }]).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.orDie,
      );
      const resolver = yield* isolatedResolver(fs, {
        ...library,
        resolveSelectionEntries: (input) =>
          library.resolveSelectionEntries(input).pipe(Effect.tap(() => redeclare)),
      });
      const before = yield* fs.readDirectory(root);

      expect(
        yield* resolver
          .writeRepositoryLock({
            projectId: projectA,
            cwd: root,
            expectedGeneration: 0,
            expectedSelectionDigest: reviewed.selectionDigest ?? "",
          })
          .pipe(Effect.flip),
      ).toMatchObject({ _tag: "LibraryRepositoryLockError", reason: "declaration-changed" });
      expect(yield* fs.exists(path.join(root, LIBRARY_REPOSITORY_LOCK_FILE))).toBe(false);
      expect(yield* fs.readDirectory(root)).toEqual(before);
      expect(yield* checkouts.inspectCheckout({ projectId: projectA, cwd: root })).toMatchObject({
        status: "missing",
        lockGeneration: 0,
      });
      expect(yield* fs.exists(marker)).toBe(false);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("inspects generation, digest and components from one lock snapshot", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const library = yield* PackageLibrary.PackageLibrary;
      const checkouts = yield* LibraryCheckoutSelection.LibraryCheckoutSelection;
      const { r1, root } = yield* setup();
      const entries = [{ packageId: PACKAGE_ID, revisionId: r1 }];
      yield* declare(root, entries);
      const reviewed = yield* checkouts.inspectCheckout({ projectId: projectA, cwd: root });
      const first = yield* checkouts.writeRepositoryLock({
        projectId: projectA,
        cwd: root,
        expectedGeneration: 0,
        expectedSelectionDigest: reviewed.selectionDigest ?? "",
      });
      const second = LibraryCheckoutSelection.makeRepositoryLock({
        generation: 2,
        entries,
        locked: first.locked,
      });
      let reads = 0;
      // A concurrent regeneration lands right after the inspection's first lock read.
      const resolver = yield* isolatedResolver(
        {
          ...fs,
          readFileString: (target, ...rest) =>
            fs
              .readFileString(target, ...rest)
              .pipe(
                Effect.tap(() =>
                  target.endsWith(LIBRARY_REPOSITORY_LOCK_FILE) && ++reads === 1
                    ? fs.writeFileString(
                        target,
                        LibraryCheckoutSelection.encodeRepositoryLock(second),
                      )
                    : Effect.void,
                ),
              ),
        },
        library,
      );

      expect(yield* resolver.inspectCheckout({ projectId: projectA, cwd: root })).toMatchObject({
        status: "valid",
        lockGeneration: 1,
        lockDigest: first.digest,
        locked: first.locked,
      });
      expect(yield* checkouts.inspectCheckout({ projectId: projectA, cwd: root })).toMatchObject({
        status: "valid",
        lockGeneration: 2,
        lockDigest: second.digest,
      });
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "blocks hand-written locks, stale/missing locks, and saved selections referencing broker MCPs until repaired",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const config = yield* ServerConfig.ServerConfig;
        const library = yield* PackageLibrary.PackageLibrary;
        const checkouts = yield* LibraryCheckoutSelection.LibraryCheckoutSelection;
        const { scratch, r1, root, worktree } = yield* setup();

        // Import a package containing a broker HTTP MCP and a broker stdio MCP.
        const brokerDir = path.join(scratch, "broker-pkg");
        yield* writeFiles(brokerDir, {
          "t3-package.json": JSON.stringify({
            schemaVersion: 1,
            packageId: "acme.broker-mcp",
            version: "1.0.0",
            components: [
              { id: "http-srv", kind: "mcp-server", path: "mcp/http.json" },
              { id: "stdio-srv", kind: "mcp-server", path: "mcp/stdio.json" },
            ],
          }),
          "mcp/http.json": JSON.stringify({
            type: "http",
            url: "https://mcp.example.com/v1",
            auth: "none",
          }),
          "mcp/stdio.json": JSON.stringify({
            type: "stdio",
            activation: "broker",
            command: "linear-mcp",
          }),
        });
        const imported = yield* library.importDirectory({ sourcePath: brokerDir });
        const brokerPkgId = imported.revision.packageId;
        const brokerRevId = imported.revision.revisionId;
        const brokerEntries: ReadonlyArray<LibrarySelectionEntry> = [
          { packageId: brokerPkgId, revisionId: brokerRevId },
        ];
        const expectedBlocked = [
          {
            packageId: brokerPkgId,
            revisionId: brokerRevId,
            componentId: "http-srv",
            reason: "broker-required",
          },
          {
            packageId: brokerPkgId,
            revisionId: brokerRevId,
            componentId: "stdio-srv",
            reason: "broker-required",
          },
        ];

        // 1. Repository declaration with missing lock surfaces conflict + blockedMcp and blocks write.
        yield* declare(root, brokerEntries);
        expect(yield* checkouts.inspectCheckout({ projectId: projectA, cwd: root })).toMatchObject({
          applies: "repository",
          status: "conflict",
          blockedMcp: expectedBlocked,
        });
        expect(
          yield* checkouts
            .writeRepositoryLock({
              projectId: projectA,
              cwd: root,
              expectedGeneration: 0,
              expectedSelectionDigest: LibraryCheckoutSelection.selectionDigest(brokerEntries),
            })
            .pipe(Effect.flip),
        ).toMatchObject({
          _tag: "LibrarySelectionConflictError",
          blockedMcp: expectedBlocked,
        });

        // 2. Hand-written / pre-V1 valid-digest lock still fails resolveForSession and inspectCheckout.
        const { revision: brokerRevision } = yield* library.getRevision({
          packageId: brokerPkgId,
          revisionId: brokerRevId,
        });
        const lockedComponents = brokerRevision.components.map((component) => ({
          packageId: brokerPkgId,
          revisionId: brokerRevId,
          componentId: component.id,
          kind: component.kind,
          exposedName: component.exposedName,
          digest: component.digest,
          via: "selected" as const,
        }));
        const handWrittenLock = LibraryCheckoutSelection.makeRepositoryLock({
          generation: 1,
          entries: brokerEntries,
          locked: lockedComponents,
        });
        yield* fs.writeFileString(
          path.join(root, LIBRARY_REPOSITORY_LOCK_FILE),
          LibraryCheckoutSelection.encodeRepositoryLock(handWrittenLock),
        );
        expect(yield* checkouts.inspectCheckout({ projectId: projectA, cwd: root })).toMatchObject({
          applies: "repository",
          status: "conflict",
          lockGeneration: 1,
          blockedMcp: expectedBlocked,
        });
        expect(
          yield* checkouts.resolveForSession({ projectId: projectA, cwd: root }).pipe(Effect.flip),
        ).toMatchObject({
          _tag: "LibrarySelectionConflictError",
          blockedMcp: expectedBlocked,
        });

        // 3. Stale lock pointing at an older selection while declaration points at broker MCP surfaces conflict.
        const oldLock = LibraryCheckoutSelection.makeRepositoryLock({
          generation: 1,
          entries: [{ packageId: PACKAGE_ID, revisionId: r1 }],
          locked: [],
        });
        yield* fs.writeFileString(
          path.join(root, LIBRARY_REPOSITORY_LOCK_FILE),
          LibraryCheckoutSelection.encodeRepositoryLock(oldLock),
        );
        expect(yield* checkouts.inspectCheckout({ projectId: projectA, cwd: root })).toMatchObject({
          applies: "repository",
          status: "conflict",
          blockedMcp: expectedBlocked,
        });

        // 4. Repairing t3.json to remove blocked entries and regenerating the lock succeeds cleanly.
        const repairedEntries: ReadonlyArray<LibrarySelectionEntry> = [
          { packageId: PACKAGE_ID, revisionId: r1 },
        ];
        yield* declare(root, repairedEntries);
        const repairedLock = yield* checkouts.writeRepositoryLock({
          projectId: projectA,
          cwd: root,
          expectedGeneration: 1,
          expectedSelectionDigest: LibraryCheckoutSelection.selectionDigest(repairedEntries),
        });
        expect(repairedLock.generation).toBe(2);
        expect(yield* checkouts.inspectCheckout({ projectId: projectA, cwd: root })).toMatchObject({
          applies: "repository",
          status: "valid",
          lockGeneration: 2,
        });

        // 5. Absent t3.json with a pre-existing saved environment selection containing a blocked MCP surfaces conflict.
        yield* library.applyProjectSelection({
          projectId: projectB,
          entries: repairedEntries,
          expectedGeneration: 0,
        });
        const selectionFile = `${config.stateDir}/library/selections/${sha256Digest(projectB).slice(7)}.json`;
        const saved = JSON.parse(yield* fs.readFileString(selectionFile));
        saved.entries = brokerEntries;
        saved.locked = lockedComponents;
        yield* fs.writeFileString(selectionFile, JSON.stringify(saved));

        expect(
          yield* checkouts.inspectCheckout({ projectId: projectB, cwd: worktree }),
        ).toMatchObject({
          applies: "environment",
          status: "conflict",
          blockedMcp: expectedBlocked,
        });
        expect(
          yield* checkouts
            .resolveForSession({ projectId: projectB, cwd: worktree })
            .pipe(Effect.flip),
        ).toMatchObject({
          _tag: "LibrarySelectionConflictError",
          blockedMcp: expectedBlocked,
        });
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "keeps missing, stale, and absent inspection answers intact when best-effort blocker lookup hits storage or missing-revision errors",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const library = yield* PackageLibrary.PackageLibrary;
        const { r1, r2, root, worktree } = yield* setup();

        const entries: ReadonlyArray<LibrarySelectionEntry> = [
          { packageId: PACKAGE_ID, revisionId: r1, componentIds: [REVIEW] },
        ];
        const expectedDigest = LibraryCheckoutSelection.selectionDigest(entries);
        const storageFailure = new LibraryStorageError({
          operation: "read",
          path: "/synthetic/revision-record",
          cause: new Error("synthetic read failure"),
        });

        const failingResolver = yield* isolatedResolver(fs, {
          ...library,
          resolveSelectionEntries: () => Effect.fail(storageFailure),
        });

        // 1. Missing lock + storage read failure preserves `status: "missing"`, digest, and generation 0.
        yield* declare(root, entries);
        expect(
          yield* failingResolver.inspectCheckout({ projectId: projectA, cwd: root }),
        ).toMatchObject({
          applies: "repository",
          status: "missing",
          selectionDigest: expectedDigest,
          lockGeneration: 0,
        });

        // Lock write and session resolution remain strict and propagate storage errors.
        expect(
          yield* failingResolver
            .writeRepositoryLock({
              projectId: projectA,
              cwd: root,
              expectedGeneration: 0,
              expectedSelectionDigest: expectedDigest,
            })
            .pipe(Effect.flip),
        ).toMatchObject({ _tag: "LibraryStorageError", operation: "read" });

        // 2. Stale lock + storage read failure preserves `status: "stale"`, lockGeneration, and digest.
        const staleLock = LibraryCheckoutSelection.makeRepositoryLock({
          generation: 3,
          entries: [{ packageId: PACKAGE_ID, revisionId: r2, componentIds: [REVIEW] }],
          locked: [],
        });
        yield* fs.writeFileString(
          path.join(root, LIBRARY_REPOSITORY_LOCK_FILE),
          LibraryCheckoutSelection.encodeRepositoryLock(staleLock),
        );
        expect(
          yield* failingResolver.inspectCheckout({ projectId: projectA, cwd: root }),
        ).toMatchObject({
          applies: "repository",
          status: "stale",
          selectionDigest: expectedDigest,
          lockGeneration: 3,
        });

        // 3. No declaration + saved environment selection with a missing revision restores base `absent` + saved lock view.
        const saved = yield* library.applyProjectSelection({
          projectId: projectB,
          entries,
          expectedGeneration: 0,
        });
        const missingRevisionResolver = yield* isolatedResolver(fs, {
          ...library,
          resolveSelectionEntries: () =>
            Effect.fail(
              new LibraryRevisionNotFoundError({ packageId: PACKAGE_ID, revisionId: r1 }),
            ),
        });
        expect(
          yield* missingRevisionResolver.inspectCheckout({ projectId: projectB, cwd: worktree }),
        ).toMatchObject({
          applies: "environment",
          status: "absent",
          locked: saved.locked,
          environmentGeneration: saved.generation,
        });
        // Session resolution still fails strictly on the missing revision.
        expect(
          yield* missingRevisionResolver
            .resolveForSession({ projectId: projectB, cwd: worktree })
            .pipe(Effect.flip),
        ).toMatchObject({
          _tag: "LibraryRevisionNotFoundError",
          packageId: PACKAGE_ID,
          revisionId: r1,
        });
      }).pipe(Effect.provide(testLayer)),
  );
});
