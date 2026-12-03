import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { GitCommandError } from "@t3tools/contracts";

import type * as GitVcsDriver from "./GitVcsDriver.ts";
import { gitConfigEnv } from "./GitProcess.ts";

interface WorktreeSubmoduleGitOptions {
  readonly allowNonZeroExit?: boolean;
  readonly maxOutputBytes?: number;
  readonly writesSharedConfig?: boolean;
  readonly timeoutMs?: number | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly appendTruncationMarker?: boolean;
  readonly keepLineCallbacksAfterTruncation?: boolean;
  readonly progress?: GitVcsDriver.ExecuteGitProgress;
}

type RunGit<A> = (
  operation: string,
  cwd: string,
  args: readonly string[],
  options?: WorktreeSubmoduleGitOptions,
) => Effect.Effect<A, GitCommandError>;

export interface WorktreeSubmoduleGit {
  /** Git with English diagnostics, never failing on a non-zero exit it was told to allow. */
  readonly execute: RunGit<GitVcsDriver.ExecuteGitResult>;
  readonly run: RunGit<void>;
  readonly readGitCommonDir: (cwd: string) => Effect.Effect<string | null, GitCommandError>;
  readonly readConfigValue: (
    cwd: string,
    key: string,
  ) => Effect.Effect<string | null, GitCommandError>;
}

const splitNullSeparated = (result: GitVcsDriver.ExecuteGitResult) =>
  result.stdout.split("\0").filter(Boolean);

/**
 * Initializes a new worktree's submodules one repository at a time. `git submodule update` aborts
 * on an orphan gitlink (no `.gitmodules` entry), so those are skipped and logged; inactive
 * submodules stay inactive; and objects of the source checkout's submodules are cloned locally
 * when they already contain the pinned commit.
 */
export const makeUpdateWorktreeSubmodules = Effect.fn("makeUpdateWorktreeSubmodules")(function* (
  git: WorktreeSubmoduleGit,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const hostPlatform = yield* HostProcess.Platform;

  return Effect.fn("GitVcsDriver.createWorktree.submodules")(function* (input: {
    readonly worktreePath: string;
    /** The checkout the worktree was created from; its submodule objects are reused. */
    readonly sourceCwd: string;
    readonly recursive: boolean;
    readonly onSubmoduleLine?: ((line: string) => Effect.Effect<void>) | undefined;
    readonly runMutation?: RunGit<void> | undefined;
  }) {
    const { worktreePath, onSubmoduleLine } = input;
    const runMutation = input.runMutation ?? git.run;
    const skipped: string[] = [];
    const updateSubmodules = Effect.fn("GitVcsDriver.createWorktree.updateSubmodules")(function* (
      cwd: string,
      referenceGitDir?: string | null,
    ): Effect.fn.Return<void, GitCommandError> {
      // Sparse worktrees can omit .gitmodules, but its HEAD entries still own the gitlinks.
      const configured = yield* git.execute(
        "GitVcsDriver.createWorktree.readSubmodules",
        cwd,
        [
          "config",
          "--blob",
          "HEAD:.gitmodules",
          "--null",
          "--get-regexp",
          "^submodule\\..*\\.path$",
        ],
        { allowNonZeroExit: true },
      );
      if (
        configured !== null &&
        configured.exitCode !== 0 &&
        configured.exitCode !== 1 &&
        configured.exitCode !== 128
      ) {
        return yield* new GitCommandError({
          operation: "GitVcsDriver.createWorktree.readSubmodules",
          command: "git config --file .gitmodules",
          cwd,
          detail: "Could not read configured submodule paths.",
        });
      }
      const configuredPaths = new Map(
        (configured?.stdout ?? "")
          .split("\0")
          .filter(Boolean)
          .map((entry) => {
            const newline = entry.indexOf("\n");
            return [
              entry.slice(newline + 1),
              entry.slice("submodule.".length, newline - ".path".length),
            ] as const;
          }),
      );
      const tree = yield* git.execute(
        "GitVcsDriver.createWorktree.listSubmodules",
        cwd,
        ["ls-tree", "-r", "-z", "HEAD"],
        { maxOutputBytes: 256 * 1024 * 1024 },
      );
      if (tree.stdoutTruncated || configured?.stdoutTruncated) {
        return yield* new GitCommandError({
          operation: "GitVcsDriver.createWorktree.listSubmodules",
          command: "git ls-tree",
          cwd,
          detail: "The submodule listing exceeded the output limit.",
        });
      }
      const activeOverrides = new Map<string, boolean>();
      let activePaths: Set<string> | null = null;
      if (configuredPaths.size > 0) {
        const overrides = yield* git.execute(
          "GitVcsDriver.createWorktree.readActiveSubmodules",
          cwd,
          ["config", "--null", "--type=bool", "--get-regexp", "^submodule\\..*\\.active$"],
          { allowNonZeroExit: true },
        );
        const patterns = yield* git.execute(
          "GitVcsDriver.createWorktree.readActiveSubmodules",
          cwd,
          ["config", "--null", "--get-all", "submodule.active"],
          { allowNonZeroExit: true },
        );
        if (
          overrides.exitCode > 1 ||
          patterns.exitCode > 1 ||
          overrides.stdoutTruncated ||
          patterns.stdoutTruncated
        ) {
          return yield* new GitCommandError({
            operation: "GitVcsDriver.createWorktree.readActiveSubmodules",
            command: "git config",
            cwd,
            detail: "Could not read active submodule configuration.",
          });
        }
        for (const entry of overrides.stdout.split("\0").filter(Boolean)) {
          const newline = entry.indexOf("\n");
          activeOverrides.set(
            entry.slice("submodule.".length, newline - ".active".length),
            entry.slice(newline + 1) === "true",
          );
        }
        if (patterns.exitCode === 0) {
          const selected = yield* git.execute(
            "GitVcsDriver.createWorktree.selectActiveSubmodules",
            cwd,
            ["ls-files", "-z", "--", ...patterns.stdout.split("\0").slice(0, -1)],
            { maxOutputBytes: 256 * 1024 * 1024 },
          );
          if (selected.stdoutTruncated) {
            return yield* new GitCommandError({
              operation: "GitVcsDriver.createWorktree.selectActiveSubmodules",
              command: "git ls-files",
              cwd,
              detail: "The active submodule listing exceeded the output limit.",
            });
          }
          activePaths = new Set(splitNullSeparated(selected));
        }
      }
      const paths: Array<{ path: string; name: string; commit: string }> = [];
      for (const entry of tree.stdout.split("\0")) {
        if (!entry.startsWith("160000 ")) continue;
        const submodulePath = entry.slice(entry.indexOf("\t") + 1);
        const name = configuredPaths.get(submodulePath);
        if (name === undefined)
          skipped.push(path.relative(worktreePath, path.join(cwd, submodulePath)));
        else if (activeOverrides.get(name) ?? activePaths?.has(submodulePath) ?? true) {
          paths.push({ path: submodulePath, name, commit: entry.slice(14, entry.indexOf("\t")) });
        }
      }
      if (paths.length === 0) return;
      const sourceGitDir =
        referenceGitDir === undefined
          ? yield* git.readGitCommonDir(input.sourceCwd).pipe(Effect.orElseSucceed(() => null))
          : referenceGitDir;
      // Registering URLs writes shared config; cloning and checkout do not.
      yield* runMutation(
        "GitVcsDriver.createWorktree.initSubmodules",
        cwd,
        ["submodule", "init", "--", ...paths.map((module) => module.path)],
        { writesSharedConfig: true, env: { GIT_LITERAL_PATHSPECS: "1" } },
      );
      let firstFailure: GitCommandError | undefined;
      for (const module of paths) {
        yield* Effect.gen(function* () {
          const source =
            sourceGitDir === null ? null : path.join(sourceGitDir, "modules", module.name);
          let localCloneEnv: NodeJS.ProcessEnv = {};
          if (
            source !== null &&
            sourceGitDir !== null &&
            path.relative(sourceGitDir, source).startsWith(`modules${path.sep}`) &&
            (yield* fileSystem
              .exists(path.join(source, "objects"))
              .pipe(Effect.orElseSucceed(() => false))) &&
            !(yield* fileSystem
              .exists(path.join(source, "objects", "info", "alternates"))
              .pipe(Effect.orElseSucceed(() => true)))
          ) {
            const pin = yield* git.execute(
              "GitVcsDriver.createWorktree.checkLocalSubmodule",
              cwd,
              ["--git-dir", source, "cat-file", "-e", `${module.commit}^{commit}`],
              { allowNonZeroExit: true },
            );
            const url = yield* git.readConfigValue(cwd, `submodule.${module.name}.url`);
            const environment = yield* HostProcess.Environment;
            if (
              pin.exitCode === 0 &&
              url !== null &&
              (environment.GIT_ALLOW_PROTOCOL === undefined ||
                environment.GIT_ALLOW_PROTOCOL.split(":").includes("file"))
            ) {
              // Local clones hardlink objects without alternates, so source GC cannot break the checkout.
              const rewrite = gitConfigEnv(
                environment,
                `url.${source}.insteadOf`,
                url,
                hostPlatform,
              );
              localCloneEnv = {
                ...rewrite,
                ...gitConfigEnv(
                  { ...environment, ...rewrite },
                  "protocol.file.allow",
                  "always",
                  hostPlatform,
                ),
              };
            }
          }
          const update = (env: NodeJS.ProcessEnv) =>
            runMutation(
              "GitVcsDriver.createWorktree.updateSubmodules",
              cwd,
              [
                "submodule",
                "update",
                "--init",
                // Git reports transfer progress to a pipe only when forced.
                ...(onSubmoduleLine ? ["--progress"] : []),
                "--",
                module.path,
              ],
              {
                // Cloning scales with remote size; let it finish or be cancelled, like worktree add.
                timeoutMs: null,
                env: { LANGUAGE: "C", GIT_LITERAL_PATHSPECS: "1", ...env },
                ...(onSubmoduleLine
                  ? {
                      progress: { onStdoutLine: onSubmoduleLine, onStderrLine: onSubmoduleLine },
                      // Progress for large submodules can pass the output cap; truncate instead of failing.
                      appendTruncationMarker: true,
                      keepLineCallbacksAfterTruncation: true,
                    }
                  : {}),
              },
            );
          yield* update(localCloneEnv).pipe(
            Effect.catch((cause) =>
              Object.keys(localCloneEnv).length === 0
                ? Effect.fail(cause)
                : Effect.logWarning(
                    "local submodule clone failed; retrying the configured remote",
                    {
                      source,
                      submodulePath: path.join(cwd, module.path),
                      cause,
                    },
                  ).pipe(Effect.andThen(update({}))),
            ),
          );
          // Git's --recursive also aborts on nested orphan gitlinks, so filter each repository.
          if (input.recursive) {
            const directory = path.join(cwd, module.path);
            if (
              yield* fileSystem
                .exists(path.join(directory, ".git"))
                .pipe(Effect.orElseSucceed(() => false))
            ) {
              yield* updateSubmodules(directory, source);
            }
          }
        }).pipe(
          Effect.catch((cause) =>
            Effect.sync(() => {
              firstFailure ??= cause;
            }),
          ),
        );
      }
      if (firstFailure !== undefined) return yield* firstFailure;
    });
    yield* updateSubmodules(worktreePath).pipe(
      Effect.ensuring(
        Effect.suspend(() =>
          skipped.length === 0
            ? Effect.void
            : Effect.logWarning("skipped orphan submodule gitlinks without .gitmodules entries", {
                worktreePath,
                paths: skipped,
              }),
        ),
      ),
    );
  });
});
