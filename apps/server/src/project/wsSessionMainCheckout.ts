// WS: which project owns the sessions of a linked worktree, on top of upstream's scanner.
import { isBareGitConfig } from "@t3tools/shared/git";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { makeReadGitEntry, resolveMainCheckout } from "../vcs/mainCheckout.ts";
import { T3_WORKTREE_MARKER } from "../worktreeOwnership.ts";
import { managedWorktreesDirectories } from "../worktreesDirectory.ts";

const RESOLVE_CONCURRENCY = 16;

/**
 * Resolves the scanner's repositories in one batch: `t3Owned` holds the linked worktree git dirs
 * T3 Code created (marked, or in a configured worktree folder), whose sessions are not imported;
 * `mainCheckouts` maps each other non-bare linked worktree to its proven main checkout
 * (separate git dir, submodule), else upstream's guess for a common dir named `.git`.
 */
export const makeResolveWsWorktreeOwners = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const homeDir = yield* HostProcess.HomeDirectory;
  const readGitEntry = yield* makeReadGitEntry;
  const realPathOr = (target: string) =>
    fileSystem.realPath(target).pipe(Effect.orElseSucceed(() => target));
  const isInside = (directory: string, candidate: string) => {
    const relative = path.relative(directory, candidate);
    return (
      relative !== "" &&
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative)
    );
  };

  return Effect.fn("wsSessionMainCheckout.resolveWorktreeOwners")(function* (input: {
    readonly repositories: ReadonlyArray<{
      readonly directory: string;
      readonly gitDir: string;
      readonly worktreeGitDir: string | null;
    }>;
    readonly configTexts: ReadonlyMap<string, string>;
    /** The scanner's batched reader of small Git files. */
    readonly readGitFiles: (
      filePaths: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyMap<string, string>>;
  }) {
    const linked = input.repositories.flatMap(({ directory, gitDir, worktreeGitDir }) =>
      worktreeGitDir === null ? [] : [{ directory, gitDir, worktreeGitDir }],
    );
    const t3Owned = new Set<string>();
    const mainCheckouts = new Map<string, string | null>();
    if (linked.length === 0) return { t3Owned, mainCheckouts };

    const markers = yield* input.readGitFiles(
      linked.map(({ worktreeGitDir }) => path.join(worktreeGitDir, T3_WORKTREE_MARKER)),
    );
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.orElseSucceed(() => ({ worktreesDirectory: "", previousWorktreesDirectories: [] })),
    );
    const managed = (yield* Effect.forEach(
      managedWorktreesDirectories(settings, serverConfig.worktreesDir, path, homeDir),
      (directory) => realPathOr(directory).pipe(Effect.map((real) => [directory, real])),
    )).flat();

    // Checkouts in the batch whose `.git` names a repository, such as a separate git dir's.
    const knownCheckouts = input.repositories.flatMap(({ directory, worktreeGitDir }) =>
      worktreeGitDir === null ? [directory] : [],
    );
    const gitEntries = new Map<string, string | null>();
    const cachedReadGitEntry = (directory: string) => {
      const known = gitEntries.get(directory);
      return known !== undefined
        ? Effect.succeed(known)
        : readGitEntry(directory).pipe(
            Effect.map((entry) => {
              gitEntries.set(directory, entry);
              return entry;
            }),
          );
    };

    yield* Effect.forEach(
      linked,
      ({ directory, gitDir, worktreeGitDir }) =>
        Effect.gen(function* () {
          const marked = (markers.get(path.join(worktreeGitDir, T3_WORKTREE_MARKER)) ?? "") !== "";
          const realDirectory = yield* realPathOr(directory);
          if (
            marked ||
            managed.some((root) => isInside(root, directory) || isInside(root, realDirectory))
          ) {
            t3Owned.add(worktreeGitDir);
            return;
          }
          const config = input.configTexts.get(path.join(gitDir, "config")) ?? "";
          // An unreadable config can't rule out a bare repository.
          if (config.length === 0 || isBareGitConfig(config)) return;
          const proven = yield* resolveMainCheckout({
            path,
            commonDir: yield* realPathOr(gitDir),
            config,
            checkout: directory,
            knownCheckouts,
            readGitEntry: cachedReadGitEntry,
          });
          mainCheckouts.set(
            directory,
            proven ?? (path.basename(gitDir) === ".git" ? path.dirname(gitDir) : null),
          );
        }),
      { concurrency: RESOLVE_CONCURRENCY, discard: true },
    );
    return { t3Owned, mainCheckouts };
  });
});
