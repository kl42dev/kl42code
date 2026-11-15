import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Option from "effect/Option";

import { GitCommandError } from "@t3tools/contracts";

import * as T3ProjectFileLoader from "./project/T3ProjectFileLoader.ts";
import type * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import { makeReadGitEntry, resolveMainCheckout } from "./vcs/mainCheckout.ts";

/**
 * `t3.json` is repository content, so its location must stay a relative folder inside the
 * checkout: no absolute paths, `~`, `..`, backslashes, the root itself, or Git metadata.
 * Returns the normalized relative path, or null when the setting is not allowed.
 */
export function projectWorktreesDirectoryRelativePath(setting: string, path: Path.Path) {
  if (
    setting.trim() !== setting ||
    setting === "" ||
    setting.startsWith("~") ||
    setting.includes("\\") ||
    path.isAbsolute(setting) ||
    /^[A-Za-z]:/.test(setting)
  )
    return null;
  const segments = setting.split("/").filter((segment) => segment !== "" && segment !== ".");
  if (
    segments.length === 0 ||
    segments.some((segment) => segment === ".." || segment.toLowerCase() === ".git")
  )
    return null;
  return segments.join(path.sep);
}

/**
 * The configured worktree folder of the repository whose main checkout is `mainCheckout`:
 * undefined when `t3.json` does not set one, null when the value is not allowed or the folder
 * goes through a symlink. The result is a real path, so a checkout opened through a symlinked
 * path resolves to the same folder.
 */
export const makeReadProjectWorktreesDirectory = Effect.gen(function* () {
  const loader = yield* T3ProjectFileLoader.make;
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  // Nearest real ancestor plus the components that do not exist yet.
  const realLocation = (target: string): Effect.Effect<string> =>
    fs.realPath(target).pipe(
      Effect.catch(() => {
        const parent = path.dirname(target);
        return parent === target
          ? Effect.succeed(target)
          : realLocation(parent).pipe(Effect.map((real) => path.join(real, path.basename(target))));
      }),
    );
  return Effect.fn("worktreesDirectory.readProject")(function* (mainCheckout: string) {
    const config = yield* loader.load(mainCheckout);
    if (Option.isNone(config) || config.value.worktreesDirectory === undefined) return undefined;
    const relative = projectWorktreesDirectoryRelativePath(config.value.worktreesDirectory, path);
    if (relative === null) return null;
    const realRoot = yield* realLocation(mainCheckout);
    const directory = path.join(realRoot, relative);
    return (yield* realLocation(directory)) === directory ? directory : null;
  });
});

/**
 * Where a new worktree of the repository at `cwd` goes when its main checkout's `t3.json` sets
 * `worktreesDirectory`: undefined when it does not (the environment's location applies). Fails
 * when the setting is not allowed or Git does not ignore the folder.
 */
export const makeResolveNewWorktreeProjectDirectory = Effect.fn(
  "makeResolveNewWorktreeProjectDirectory",
)(function* (git: {
  readonly readGitCommonDir: (cwd: string) => Effect.Effect<string | null, GitCommandError>;
  readonly readWorktreeRoot: (cwd: string) => Effect.Effect<string | null, GitCommandError>;
  readonly execute: (
    operation: string,
    cwd: string,
    args: readonly string[],
    options: { readonly allowNonZeroExit: boolean },
  ) => Effect.Effect<GitVcsDriver.ExecuteGitResult, GitCommandError>;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const readProjectWorktreesDirectory = yield* makeReadProjectWorktreesDirectory;
  const readGitEntry = yield* makeReadGitEntry;
  return Effect.fn("worktreesDirectory.resolveNewWorktreeProjectDirectory")(function* (
    cwd: string,
  ) {
    // Every consumer reads the main checkout's t3.json, also for projects in a subfolder.
    const commonDir = yield* git.readGitCommonDir(cwd);
    const checkout = (yield* git.readWorktreeRoot(cwd)) ?? cwd;
    // An unknown main checkout (a bare repository, or one Git keeps no record of) has no
    // t3.json to follow; the environment's location applies.
    const mainCheckout =
      commonDir === null
        ? null
        : yield* resolveMainCheckout({
            path,
            commonDir,
            config: yield* fileSystem
              .readFileString(path.join(commonDir, "config"))
              .pipe(Effect.orElseSucceed(() => "")),
            checkout,
            readGitEntry,
          });
    if (mainCheckout === null) return undefined;
    const directory = yield* readProjectWorktreesDirectory(mainCheckout);
    if (directory === undefined) return undefined;
    if (directory === null) {
      return yield* new GitCommandError({
        operation: "GitVcsDriver.createWorktree",
        command: "git worktree add",
        cwd,
        detail:
          'The "worktreesDirectory" in t3.json must be a folder inside the repository, such as ".wt", without "~", "..", symlinks or Git metadata.',
      });
    }
    const ignored = yield* git.execute(
      "GitVcsDriver.createWorktree.checkIgnore",
      mainCheckout,
      [
        "check-ignore",
        "--quiet",
        "--no-index",
        "--",
        `${path.relative(
          yield* fileSystem.realPath(mainCheckout).pipe(Effect.orElseSucceed(() => mainCheckout)),
          directory,
        )}/`,
      ],
      { allowNonZeroExit: true },
    );
    if (ignored.exitCode !== 0) {
      return yield* new GitCommandError({
        operation: "GitVcsDriver.createWorktree",
        command: "git worktree add",
        cwd,
        detail:
          "The project worktree location is not ignored. Add it to the project's .gitignore before creating a worktree.",
      });
    }
    return directory;
  });
});
