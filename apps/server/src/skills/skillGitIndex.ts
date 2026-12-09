import { isMissingExecutable } from "@t3tools/source-control-core/server/discovery";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as VcsProcess from "../vcs/VcsProcess.ts";

const EMPTY_TREE_SHA1 = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const EMPTY_TREE_SHA256 = "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321";
const SKILL_GIT_SLOT_MAX_OUTPUT_BYTES = 8192;

function splitValidatedRelativePath(relative: string): ReadonlyArray<string> | null {
  if (relative.length === 0 || relative.includes("\0")) {
    return null;
  }
  const segments = relative.split("/");
  for (const segment of segments) {
    if (segment.length === 0 || segment === "." || segment === "..") {
      return null;
    }
  }
  return segments;
}

function escapeGitGlobPathspec(value: string): string {
  return value.replace(/[\\*?[\]]/gu, "\\$&");
}

function buildConflictPathspecQueries(
  segments: ReadonlyArray<string>,
): ReadonlyArray<ReadonlyArray<string>> {
  const queries: Array<ReadonlyArray<string>> = [];
  for (let index = 0; index < segments.length - 1; index += 1) {
    const ancestor = segments.slice(0, index + 1).join("/");
    queries.push([
      `:(icase,top,literal)${ancestor}`,
      `:(icase,top,exclude,glob)${escapeGitGlobPathspec(ancestor)}/**`,
    ]);
  }
  const slot = segments.join("/");
  queries.push([`:(icase,top,literal)${slot}`]);
  return queries;
}

function ownershipSkillGitEnv(
  git: SkillGitLocation,
  nullDevice: string,
  indexFile?: string,
): NodeJS.ProcessEnv {
  return {
    ...hardenedSkillGitEnv(git, indexFile),
    GIT_CONFIG_GLOBAL: nullDevice,
    GIT_CONFIG_NOSYSTEM: "1",
  };
}

function runOwnershipSkillGit(
  vcs: VcsProcess.VcsProcess["Service"],
  nullDevice: string,
  git: SkillGitLocation,
  options: {
    readonly operation: string;
    readonly args: ReadonlyArray<string>;
    readonly indexFile?: string;
    readonly allowNonZeroExit?: boolean;
    readonly maxOutputBytes: number;
  },
) {
  return vcs
    .runGit({
      operation: options.operation,
      executionClass: "automatic",
      checkout: git.repoRoot,
      cwd: git.repoRoot,
      args: [...hardenedSkillGitArgs(git, nullDevice), ...options.args],
      env: ownershipSkillGitEnv(git, nullDevice, options.indexFile),
      ...(options.allowNonZeroExit ? { allowNonZeroExit: true } : {}),
      timeoutMs: SKILL_GIT_READ_TIMEOUT_MS,
      maxOutputBytes: options.maxOutputBytes,
      outputMode: "error",
    })
    .pipe(Effect.mapError(() => "unreadable" as const));
}

export const makeReadSkillGitIndex = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const nullDevice = (yield* HostProcess.Platform) === "win32" ? "NUL" : "/dev/null";
  const vcs = yield* VcsProcess.resolveOrMake;
  return Effect.fn("SkillMutationTarget.readGitIndex")(function* (
    git: SkillGitLocation,
    relative: string,
  ) {
    const segments = splitValidatedRelativePath(relative);
    if (segments === null) return yield* Effect.fail("unreadable" as const);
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
    const queries = buildConflictPathspecQueries(segments);
    const chunks: Array<string> = [];
    let totalBytes = 0;
    for (const pathspecs of queries) {
      const result = yield* runOwnershipSkillGit(vcs, nullDevice, git, {
        operation: "SkillMutationTarget.readGitIndex",
        args: ["ls-files", "--stage", "-z", "--", ...pathspecs],
        indexFile: index,
        maxOutputBytes: SKILL_GIT_SLOT_MAX_OUTPUT_BYTES,
      });
      if (result.stdoutInvalidUtf8 || result.stdoutTruncated)
        return yield* Effect.fail("unreadable" as const);
      if (result.stdout !== "" && !result.stdout.endsWith("\0"))
        return yield* Effect.fail("unreadable" as const);
      totalBytes += Buffer.byteLength(result.stdout, "utf8");
      if (totalBytes > SKILL_GIT_SLOT_MAX_OUTPUT_BYTES)
        return yield* Effect.fail("unreadable" as const);
      if (result.stdout !== "") chunks.push(result.stdout);
    }
    return chunks.join("");
  });
});

export const makeReadSkillGitHead = Effect.gen(function* () {
  const nullDevice = (yield* HostProcess.Platform) === "win32" ? "NUL" : "/dev/null";
  const vcs = yield* VcsProcess.resolveOrMake;
  return Effect.fn("SkillMutationTarget.readGitHead")(function* (
    git: SkillGitLocation,
    relative: string,
  ) {
    const segments = splitValidatedRelativePath(relative);
    if (segments === null) return yield* Effect.fail("unreadable" as const);
    const runIsolated = (args: ReadonlyArray<string>) =>
      runOwnershipSkillGit(vcs, nullDevice, git, {
        operation: "SkillMutationTarget.readGitHead",
        args,
        allowNonZeroExit: true,
        maxOutputBytes: SKILL_GIT_SLOT_MAX_OUTPUT_BYTES,
      });

    const headTreeResult = yield* runIsolated(["rev-parse", "--verify", "--quiet", "HEAD^{tree}"]);
    if (headTreeResult.stdoutInvalidUtf8 || headTreeResult.stdoutTruncated) {
      return yield* Effect.fail("unreadable" as const);
    }
    if (headTreeResult.exitCode !== 0) {
      const symbolicRef = yield* runIsolated(["symbolic-ref", "--quiet", "HEAD"]);
      const headCommit = yield* runIsolated(["rev-parse", "--verify", "--quiet", "HEAD"]);
      const isUnbornHead =
        symbolicRef.exitCode === 0 &&
        !symbolicRef.stdoutInvalidUtf8 &&
        !symbolicRef.stdoutTruncated &&
        symbolicRef.stdout.trim().startsWith("refs/") &&
        headCommit.exitCode === 1 &&
        !headCommit.stdoutInvalidUtf8 &&
        !headCommit.stdoutTruncated &&
        headCommit.stdout === "" &&
        headCommit.stderr === "";
      if (isUnbornHead) {
        return "";
      }
      return yield* Effect.fail("unreadable" as const);
    }
    const headTree = headTreeResult.stdout.trim();
    if (!/^([0-9a-f]{40}|[0-9a-f]{64})$/u.test(headTree)) {
      return yield* Effect.fail("unreadable" as const);
    }
    const emptyTree = headTree.length === 40 ? EMPTY_TREE_SHA1 : EMPTY_TREE_SHA256;
    const queries = buildConflictPathspecQueries(segments);
    const chunks: Array<string> = [];
    let totalBytes = 0;
    for (const pathspecs of queries) {
      const result = yield* runIsolated([
        "diff-tree",
        "--no-commit-id",
        "--name-only",
        "--no-ext-diff",
        "--no-textconv",
        "--no-renames",
        "-r",
        "-z",
        emptyTree,
        headTree,
        "--",
        ...pathspecs,
      ]);
      if (result.exitCode !== 0 || result.stdoutInvalidUtf8 || result.stdoutTruncated) {
        return yield* Effect.fail("unreadable" as const);
      }
      if (result.stdout !== "" && !result.stdout.endsWith("\0")) {
        return yield* Effect.fail("unreadable" as const);
      }
      totalBytes += Buffer.byteLength(result.stdout, "utf8");
      if (totalBytes > SKILL_GIT_SLOT_MAX_OUTPUT_BYTES) {
        return yield* Effect.fail("unreadable" as const);
      }
      if (result.stdout !== "") chunks.push(result.stdout);
    }
    return chunks.join("");
  });
});

export const makeIsTrackedSkillName = Effect.gen(function* () {
  const readIndex = yield* makeReadSkillGitIndex;
  const readHead = yield* makeReadSkillGitHead;
  return Effect.fn("skillGitIndex.isTrackedSkillName")(
    function* (git: SkillGitLocation, relative: string) {
      return (yield* readIndex(git, relative)) !== "" || (yield* readHead(git, relative)) !== "";
    },
    Effect.orElseSucceed(() => true),
  );
});

export const makeIsInsideWorkTree = Effect.gen(function* () {
  const vcs = yield* VcsProcess.resolveOrMake;
  const nullDevice = (yield* HostProcess.Platform) === "win32" ? "NUL" : "/dev/null";
  const settings = ["core.fsmonitor=false", `core.hooksPath=${nullDevice}`, "core.pager=cat"];
  const args = settings.flatMap((setting) => ["-c", setting]);
  args.push("rev-parse", "--is-inside-work-tree");
  return Effect.fn("skillGitIndex.isInsideWorkTree")(
    function* (cwd: string) {
      const out = yield* vcs.runGit({
        operation: "skillGitIndex.isInsideWorkTree",
        executionClass: "automatic",
        cwd,
        args,
        env: {
          GIT_OPTIONAL_LOCKS: "0",
          GIT_NO_LAZY_FETCH: "1",
          GIT_CONFIG: undefined,
          GIT_CEILING_DIRECTORIES: undefined,
          LC_ALL: "C",
        },
        allowNonZeroExit: true,
        timeoutMs: SKILL_GIT_READ_TIMEOUT_MS,
        maxOutputBytes: SKILL_GIT_SLOT_MAX_OUTPUT_BYTES,
        outputMode: "error",
      });
      if (out.exitCode === 0) return out.stdout.trim() !== "false";
      return out.exitCode !== 128 || !/^fatal: not a git repository(?:[ (:]|$)/im.test(out.stderr);
    },
    Effect.catch((error) => Effect.succeed(!isMissingExecutable(error))),
  );
});

export const makeReadSkillGitCoreSymlinks = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  const nullDevice = platform === "win32" ? "NUL" : "/dev/null";
  const vcs = yield* VcsProcess.resolveOrMake;
  return Effect.fn("SkillMutationTarget.readGitCoreSymlinks")(function* (git: SkillGitLocation) {
    const result = yield* runOwnershipSkillGit(vcs, nullDevice, git, {
      operation: "SkillMutationTarget.readGitCoreSymlinks",
      args: ["config", "--local", "--no-includes", "--type=bool", "--get", "core.symlinks"],
      allowNonZeroExit: true,
      maxOutputBytes: 1024,
    });
    if (result.stdoutInvalidUtf8 || result.stdoutTruncated) {
      return yield* Effect.fail("unreadable" as const);
    }
    if (result.exitCode === 0) {
      const value = result.stdout.trim();
      if (value === "true") return true;
      if (value === "false") return false;
      return yield* Effect.fail("unreadable" as const);
    }
    if (result.exitCode === 1 && result.stdout === "" && result.stderr === "") {
      return platform === "darwin" || platform === "linux";
    }
    return yield* Effect.fail("unreadable" as const);
  });
});

export type SkillGitLocation = {
  readonly repoRoot: string;
  readonly gitDir: string;
  readonly commonDir: string;
};

export type SkillGitIgnoreMatch = {
  readonly source: string;
  readonly line: number | null;
  readonly pattern: string;
  readonly path: string;
};

const SKILL_GIT_READ_TIMEOUT_MS = 5_000;
const SKILL_GIT_READ_MAX_OUTPUT_BYTES = 65_536;

function hardenedSkillGitArgs(git: SkillGitLocation, nullDevice: string): ReadonlyArray<string> {
  return [
    "-c",
    "core.fsmonitor=false",
    "-c",
    `core.hooksPath=${nullDevice}`,
    "-c",
    "core.pager=cat",
    `--git-dir=${git.gitDir}`,
    `--work-tree=${git.repoRoot}`,
  ];
}

function hardenedSkillGitEnv(git: SkillGitLocation, indexFile?: string): NodeJS.ProcessEnv {
  return {
    ...(indexFile === undefined ? {} : { GIT_INDEX_FILE: indexFile }),
    GIT_COMMON_DIR: git.commonDir,
    GIT_OPTIONAL_LOCKS: "0",
    GIT_NO_LAZY_FETCH: "1",
    GIT_CONFIG: undefined,
    GIT_CONFIG_PARAMETERS: undefined,
    GIT_CONFIG_COUNT: undefined,
    GIT_PAGER: "cat",
    PAGER: "cat",
    GIT_EXTERNAL_DIFF: undefined,
    GIT_ALLOW_PROTOCOL: "",
    GIT_TERMINAL_PROMPT: "0",
    GIT_LITERAL_PATHSPECS: undefined,
    GIT_GLOB_PATHSPECS: undefined,
    GIT_NOGLOB_PATHSPECS: undefined,
    GIT_ICASE_PATHSPECS: undefined,
  };
}

export const makeCheckSkillGitIgnore = Effect.gen(function* () {
  const nullDevice = (yield* HostProcess.Platform) === "win32" ? "NUL" : "/dev/null";
  const vcs = yield* VcsProcess.resolveOrMake;
  return Effect.fn("GitSkillExcludes.checkIgnore")(function* (
    git: SkillGitLocation,
    paths: ReadonlyArray<string>,
  ) {
    if (paths.length === 0) return [] as ReadonlyArray<SkillGitIgnoreMatch>;
    if (paths.some((item) => item.length === 0 || item.includes("\0"))) {
      return yield* Effect.fail("unreadable" as const);
    }
    const result = yield* vcs
      .runGit({
        operation: "GitSkillExcludes.checkIgnore",
        executionClass: "automatic",
        checkout: git.repoRoot,
        cwd: git.repoRoot,
        args: [
          ...hardenedSkillGitArgs(git, nullDevice),
          "check-ignore",
          "--no-index",
          "-v",
          "-n",
          "-z",
          "--stdin",
        ],
        stdin: `${paths.join("\0")}\0`,
        allowNonZeroExit: true,
        env: hardenedSkillGitEnv(git),
        timeoutMs: SKILL_GIT_READ_TIMEOUT_MS,
        maxOutputBytes: SKILL_GIT_READ_MAX_OUTPUT_BYTES,
        outputMode: "error",
      })
      .pipe(Effect.mapError(() => "unreadable" as const));
    if (
      (result.exitCode !== 0 && result.exitCode !== 1) ||
      result.stdoutInvalidUtf8 ||
      result.stdoutTruncated ||
      !result.stdout.endsWith("\0")
    ) {
      return yield* Effect.fail("unreadable" as const);
    }
    const fields = result.stdout.slice(0, -1).split("\0");
    if (fields.length !== paths.length * 4) {
      return yield* Effect.fail("unreadable" as const);
    }
    const matches: SkillGitIgnoreMatch[] = [];
    for (let index = 0; index < paths.length; index += 1) {
      const offset = index * 4;
      const source = fields[offset]!;
      const lineRaw = fields[offset + 1]!;
      const pattern = fields[offset + 2]!;
      const pathname = fields[offset + 3]!;
      if (pathname !== paths[index]) {
        return yield* Effect.fail("unreadable" as const);
      }
      let line: number | null = null;
      if (lineRaw !== "") {
        if (!/^\d+$/u.test(lineRaw)) return yield* Effect.fail("unreadable" as const);
        line = Number.parseInt(lineRaw, 10);
      }
      matches.push({ source, line, pattern, path: pathname });
    }
    return matches as ReadonlyArray<SkillGitIgnoreMatch>;
  });
});

export const makeListSkillGitTrackedPaths = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const nullDevice = (yield* HostProcess.Platform) === "win32" ? "NUL" : "/dev/null";
  const vcs = yield* VcsProcess.resolveOrMake;
  return Effect.fn("GitSkillExcludes.listTrackedPaths")(function* (
    git: SkillGitLocation,
    pathspecs: { readonly globs: ReadonlyArray<string>; readonly literals: ReadonlyArray<string> },
  ) {
    if (pathspecs.globs.length === 0 && pathspecs.literals.length === 0) {
      return [] as ReadonlyArray<string>;
    }
    if (
      pathspecs.globs.some((item) => item.length === 0 || item.includes("\0")) ||
      pathspecs.literals.some((item) => item.length === 0 || item.includes("\0"))
    ) {
      return yield* Effect.fail("unreadable" as const);
    }
    const index = path.join(git.gitDir, "index");
    const stat = yield* fs.lstat(index).pipe(
      Effect.catchIf(
        (e) => e.reason._tag === "NotFound",
        () => Effect.succeed(null),
      ),
      Effect.mapError(() => "unreadable" as const),
    );
    if (stat !== null && stat.type !== "File") return yield* Effect.fail("unsafe-index" as const);
    // Git's shared-index mtime refresh on split-index reads is permitted.
    const specs = [
      ...pathspecs.globs.map((glob) => `:(top,glob)${glob}`),
      ...pathspecs.literals.map((literal) => `:(top,literal)${literal}`),
    ];
    const runGit = (
      args: ReadonlyArray<string>,
      options?: { readonly indexFile?: string; readonly allowNonZeroExit?: boolean },
    ) =>
      vcs
        .runGit({
          operation: "GitSkillExcludes.listTrackedPaths",
          executionClass: "automatic",
          checkout: git.repoRoot,
          cwd: git.repoRoot,
          args: [...hardenedSkillGitArgs(git, nullDevice), ...args],
          env: hardenedSkillGitEnv(git, options?.indexFile),
          ...(options?.allowNonZeroExit ? { allowNonZeroExit: true } : {}),
          timeoutMs: SKILL_GIT_READ_TIMEOUT_MS,
          maxOutputBytes: SKILL_GIT_READ_MAX_OUTPUT_BYTES,
          outputMode: "error",
        })
        .pipe(Effect.mapError(() => "unreadable" as const));

    let result = yield* runGit(["ls-files", "-z", "--with-tree=HEAD", "--", ...specs], {
      indexFile: index,
      allowNonZeroExit: true,
    });
    if (result.stdoutInvalidUtf8 || result.stdoutTruncated) {
      return yield* Effect.fail("unreadable" as const);
    }
    if (result.exitCode !== 0) {
      const symbolicRef = yield* runGit(["symbolic-ref", "--quiet", "HEAD"], {
        allowNonZeroExit: true,
      });
      const headCommit = yield* runGit(["rev-parse", "--verify", "--quiet", "HEAD"], {
        allowNonZeroExit: true,
      });
      const isUnbornHead =
        symbolicRef.exitCode === 0 &&
        !symbolicRef.stdoutInvalidUtf8 &&
        !symbolicRef.stdoutTruncated &&
        symbolicRef.stdout.trim().startsWith("refs/") &&
        headCommit.exitCode === 1 &&
        !headCommit.stdoutInvalidUtf8 &&
        !headCommit.stdoutTruncated &&
        headCommit.stdout === "" &&
        headCommit.stderr === "";
      if (!isUnbornHead) {
        return yield* Effect.fail("unreadable" as const);
      }
      if (stat === null) return [] as ReadonlyArray<string>;
      result = yield* runGit(["ls-files", "-z", "--", ...specs], { indexFile: index });
      if (result.stdoutInvalidUtf8 || result.stdoutTruncated) {
        return yield* Effect.fail("unreadable" as const);
      }
    }
    if (result.stdout === "") return [] as ReadonlyArray<string>;
    if (!result.stdout.endsWith("\0")) {
      return yield* Effect.fail("unreadable" as const);
    }
    const seen = new Set<string>();
    const tracked: string[] = [];
    for (const entry of result.stdout.slice(0, -1).split("\0")) {
      if (entry.length === 0) return yield* Effect.fail("unreadable" as const);
      if (!seen.has(entry)) {
        seen.add(entry);
        tracked.push(entry);
      }
    }
    return tracked as ReadonlyArray<string>;
  });
});
