import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { parseGitFile } from "./vcs/mainCheckout.ts";
import { makeIsManagedWorktreePath } from "./worktreesDirectory.ts";

/** Written into a worktree's private Git directory, so Git removes it with the worktree. */
export const T3_WORKTREE_MARKER = "t3code-created";

/**
 * Registered worktrees that exist strictly inside `worktreePath`, or cannot be placed. Removing
 * or cleaning it recursively would delete them, whoever created them, so callers keep it instead.
 */
export const makeNestedWorktrees = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return Effect.fn("worktreeOwnership.nestedWorktrees")(function* (
    worktreePath: string,
    registered: ReadonlyArray<string>,
  ) {
    const parent = yield* fileSystem
      .realPath(worktreePath)
      .pipe(Effect.orElseSucceed(() => worktreePath));
    const nested: string[] = [];
    for (const candidate of registered) {
      const real = yield* fileSystem.realPath(candidate).pipe(Effect.orElseSucceed(() => null));
      if (real === null) {
        // A folder that exists but cannot be resolved might be inside, so it counts.
        const exists = yield* fileSystem.exists(candidate).pipe(Effect.orElseSucceed(() => true));
        if (exists) nested.push(candidate);
        continue;
      }
      const relative = path.relative(parent, real);
      if (
        relative !== "" &&
        relative !== ".." &&
        !relative.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(relative)
      )
        nested.push(candidate);
    }
    return nested;
  });
});

const makeReadGitDir = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return (directory: string) =>
    fileSystem.readFileString(path.join(directory, ".git")).pipe(
      Effect.map((text) => parseGitFile(text, directory, path)),
      Effect.orElseSucceed(() => null),
    );
});

/** Marks a worktree T3 Code just created, in the private Git directory `git rev-parse` names. */
export const makeMarkT3CreatedWorktree = Effect.fn("makeMarkT3CreatedWorktree")(function* <E>(
  execute: (
    operation: string,
    cwd: string,
    args: readonly string[],
    options: { readonly timeoutMs: number },
  ) => Effect.Effect<{ readonly stdout: string }, E>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return Effect.fn("worktreeOwnership.mark")(function* (worktreePath: string) {
    const result = yield* execute(
      "GitVcsDriver.createWorktree.markerPath",
      worktreePath,
      ["rev-parse", "--git-path", T3_WORKTREE_MARKER],
      { timeoutMs: 5_000 },
    );
    yield* fileSystem.writeFileString(
      path.resolve(worktreePath, result.stdout.trim()),
      "This worktree was created by T3 Code.\n",
    );
  });
});

/**
 * Whether T3 Code created a worktree: it lies in the server-wide worktree location or one of its
 * previous locations (upstream's managed check), or it carries T3's marker. A project's
 * `worktreesDirectory` alone never counts. A missing worktree's marker is found through
 * `projectRoot`'s registrations until Git prunes them.
 */
export const makeIsT3CreatedWorktree = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const isManagedWorktreePath = yield* makeIsManagedWorktreePath;
  const readGitDir = yield* makeReadGitDir;

  // Match Git's symlink-following location: nearest real ancestor plus missing path components.
  const realLocation = (target: string): Effect.Effect<string> =>
    fileSystem.realPath(target).pipe(
      Effect.catch(() => {
        const parent = path.dirname(target);
        return parent === target
          ? Effect.succeed(target)
          : Effect.map(realLocation(parent), (real) => path.join(real, path.basename(target)));
      }),
    );

  // A missing worktree has no `.git` file left; its registration still names it until pruned.
  const registeredGitDir = Effect.fn("worktreeOwnership.registeredGitDir")(function* (
    projectRoot: string,
    candidate: string,
  ) {
    // A project may sit in a subfolder of its checkout.
    let checkout = projectRoot;
    while (
      !(yield* fileSystem
        .exists(path.join(checkout, ".git"))
        .pipe(Effect.orElseSucceed(() => false)))
    ) {
      if (path.dirname(checkout) === checkout) return null;
      checkout = path.dirname(checkout);
    }
    const projectGitDir = (yield* readGitDir(checkout)) ?? path.join(checkout, ".git");
    const commonDir = yield* fileSystem.readFileString(path.join(projectGitDir, "commondir")).pipe(
      Effect.map((text) => path.resolve(projectGitDir, text.trim())),
      Effect.orElseSucceed(() => projectGitDir),
    );
    const registrations = path.join(commonDir, "worktrees");
    for (const name of yield* fileSystem
      .readDirectory(registrations)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))) {
      const gitDir = path.join(registrations, name);
      const gitFile = yield* fileSystem
        .readFileString(path.join(gitDir, "gitdir"))
        .pipe(Effect.orElseSucceed(() => ""));
      if (gitFile.trim() === "") continue;
      const registered = path.dirname(path.resolve(gitDir, gitFile.trim()));
      if ((yield* realLocation(registered)) === candidate) return gitDir;
    }
    return null;
  });

  return Effect.fn("worktreeOwnership.isT3CreatedWorktree")(function* (
    worktreePath: string,
    projectRoot?: string,
  ) {
    if (yield* isManagedWorktreePath(worktreePath)) return true;
    // Same untrusted-path rules as the managed check: absolute and normalized only.
    if (!path.isAbsolute(worktreePath) || path.resolve(worktreePath) !== worktreePath) return false;
    const gitDir =
      (yield* readGitDir(worktreePath)) ??
      (projectRoot === undefined
        ? null
        : yield* registeredGitDir(projectRoot, yield* realLocation(worktreePath)));
    return gitDir === null
      ? false
      : yield* fileSystem
          .exists(path.join(gitDir, T3_WORKTREE_MARKER))
          .pipe(Effect.orElseSucceed(() => false));
  });
});
