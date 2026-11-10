import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";

import * as ServerConfig from "./config.ts";
import { parseGitFile } from "./vcs/mainCheckout.ts";
import * as ServerSettings from "./serverSettings.ts";

/** Null for filesystem roots or settings not absolute on this host, including synced foreign-platform paths. */
export function resolveWorktreesDirectory(
  setting: string,
  defaultDir: string,
  path: Path.Path,
  home: string,
): string | null {
  if (setting === "") return defaultDir;
  const expanded = expandHomePath(setting, home);
  if (!path.isAbsolute(expanded)) return null;
  const resolved = path.resolve(expanded);
  return isFilesystemRoot(resolved, path) ? null : resolved;
}

/** Callers re-check after resolving symlinks: a link can point at a root. */
export function isFilesystemRoot(directory: string, path: Path.Path): boolean {
  return path.dirname(directory) === directory;
}

export function managedWorktreesDirectories(
  settings: {
    readonly worktreesDirectory: string;
    readonly previousWorktreesDirectories: ReadonlyArray<string>;
  },
  defaultDir: string,
  path: Path.Path,
  home: string,
): ReadonlyArray<string> {
  const directories = new Set([defaultDir]);
  for (const setting of [settings.worktreesDirectory, ...settings.previousWorktreesDirectories]) {
    const directory = resolveWorktreesDirectory(setting, defaultDir, path, home);
    if (directory !== null) directories.add(directory);
  }
  return [...directories];
}

/**
 * Registered worktrees that exist strictly inside `worktreePath`, or cannot be placed. Removing
 * or cleaning it recursively would delete them, whoever created them, so callers keep it instead.
 */
export const makeNestedWorktrees = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return Effect.fn("worktreesDirectory.nestedWorktrees")(function* (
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

/** Written into a worktree's private Git directory, so Git removes it with the worktree. */
export const T3_WORKTREE_MARKER = "t3code-created";

/**
 * Whether T3 Code created a worktree: it carries T3's marker, or it lies in the server-wide worktree
 * location or one of its previous locations. A project's `worktreesDirectory` alone never counts.
 * A missing worktree's marker is found through `projectRoot`'s registrations until Git prunes them.
 * Client paths are untrusted, so only absolute, normalized paths qualify.
 */
export const makeIsT3CreatedWorktree = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const serverSettings = yield* ServerSettings.ServerSettingsService;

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
  const readGitDir = (directory: string) =>
    fileSystem.readFileString(path.join(directory, ".git")).pipe(
      Effect.map((text) => parseGitFile(text, directory, path)),
      Effect.orElseSucceed(() => null),
    );

  const inServerLocation = Effect.fn("worktreesDirectory.inServerLocation")(function* (
    candidate: string,
  ) {
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.orElseSucceed(() => ({
        worktreesDirectory: "",
        previousWorktreesDirectories: [],
      })),
    );
    const roots = yield* Effect.forEach(
      managedWorktreesDirectories(
        settings,
        serverConfig.worktreesDir,
        path,
        yield* HostProcess.HomeDirectory,
      ),
      realLocation,
    );
    return roots.some((root) => {
      if (isFilesystemRoot(root, path)) return false;
      const relative = path.relative(root, candidate);
      const segments = relative.split(path.sep);
      return (
        !path.isAbsolute(relative) &&
        segments.length === 2 &&
        segments.every((segment) => segment !== "" && segment !== "..")
      );
    });
  });

  // A missing worktree has no `.git` file left; its registration still names it until pruned.
  const registeredGitDir = Effect.fn("worktreesDirectory.registeredGitDir")(function* (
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

  return Effect.fn("worktreesDirectory.isT3CreatedWorktree")(function* (
    worktreePath: string,
    projectRoot?: string,
  ) {
    // git resolves a relative path against the project, not the server cwd.
    if (!path.isAbsolute(worktreePath)) return false;
    // Require normalized paths; Git and realPath disagree on .. after symlink traversal.
    if (path.resolve(worktreePath) !== worktreePath) return false;
    const candidate = yield* realLocation(worktreePath);
    if (yield* inServerLocation(candidate)) return true;
    const gitDir =
      (yield* readGitDir(worktreePath)) ??
      (projectRoot === undefined ? null : yield* registeredGitDir(projectRoot, candidate));
    return gitDir === null
      ? false
      : yield* fileSystem
          .exists(path.join(gitDir, T3_WORKTREE_MARKER))
          .pipe(Effect.orElseSucceed(() => false));
  });
});
