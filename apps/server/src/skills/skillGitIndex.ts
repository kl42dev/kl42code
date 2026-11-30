import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { VcsProcess } from "../vcs/VcsProcess.ts";

export const makeReadSkillGitIndex = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const nullDevice = (yield* HostProcess.Platform) === "win32" ? "NUL" : "/dev/null";
  const vcs = yield* VcsProcess;
  return Effect.fn("SkillMutationTarget.readGitIndex")(function* (
    git: { readonly repoRoot: string; readonly gitDir: string; readonly commonDir: string },
    relative: string,
  ) {
    const index = path.join(git.gitDir, "index");
    const stat = yield* fs.lstat(index).pipe(
      Effect.catchIf(
        (e) => e.reason._tag === "NotFound",
        () => Effect.succeed(null),
      ),
      Effect.mapError(() => "unreadable" as const),
    );
    if (stat === null) return "";
    if (stat.type !== "File") return yield* Effect.fail("unsafe-index" as const);
    // Git's shared-index mtime refresh on split-index reads is permitted.
    const result = yield* vcs
      .run({
        operation: "SkillMutationTarget.readGitIndex",
        command: "git",
        cwd: git.repoRoot,
        args: [
          "-c",
          "core.fsmonitor=false",
          "-c",
          `core.hooksPath=${nullDevice}`,
          "--literal-pathspecs",
          `--git-dir=${git.gitDir}`,
          `--work-tree=${git.repoRoot}`,
          "ls-files",
          "--stage",
          "-z",
          "--",
          relative,
        ],
        env: {
          GIT_INDEX_FILE: index,
          GIT_COMMON_DIR: git.commonDir,
          GIT_OPTIONAL_LOCKS: "0",
          GIT_NO_LAZY_FETCH: "1",
          GIT_CONFIG_GLOBAL: nullDevice,
          GIT_CONFIG_NOSYSTEM: "1",
        },
        timeoutMs: 5_000,
        maxOutputBytes: 8192,
        outputMode: "error",
      })
      .pipe(Effect.mapError(() => "unreadable" as const));
    if (result.stdoutInvalidUtf8 || result.stdoutTruncated)
      return yield* Effect.fail("unreadable" as const);
    return result.stdout;
  });
});

export type ReadSkillGitIndex = Effect.Success<typeof makeReadSkillGitIndex>;
