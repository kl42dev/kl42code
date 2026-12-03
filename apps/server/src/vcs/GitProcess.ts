import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  type VcsError,
  type VcsProcessErrorContext,
  VcsProcessExitError,
  type VcsProcessExitFailureKind,
  VcsProcessMissingExitCodeError,
  VcsProcessOutputLimitError,
  VcsProcessOutputReadError,
  VcsProcessSpawnError,
  VcsProcessStdinWriteError,
  VcsProcessTimeoutError,
} from "@t3tools/contracts";
import {
  collectUint8StreamText,
  decodeUtf8,
  type CollectedUint8StreamText,
} from "@t3tools/provider-core/server/collectStreamText";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSpawnCommand, runsGitWithoutConsole } from "@t3tools/shared/shell";
import type { SourceControlProcessInput } from "@t3tools/source-control-core/server/SourceControlHost";

import { gitCommandDuration, gitCommandsTotal, withMetrics } from "../observability/Metrics.ts";
import {
  ProcessOutputLimitError,
  ProcessReadError,
  type ProcessRunError,
  type ProcessRunInput,
  type ProcessRunOutput,
  ProcessSpawnError,
  ProcessStdinError,
  ProcessTimeoutError,
} from "../processRunner.ts";
import type { VcsProcessOutput } from "./VcsProcess.ts";

export type GitExecutionClass = "automatic" | "explicit";

export interface ObservedGitProcessStart {
  readonly operation: string;
  readonly executionClass: GitExecutionClass;
  readonly checkout: string | undefined;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string | undefined;
  readonly env: NodeJS.ProcessEnv | undefined;
  readonly extendEnv: boolean | undefined;
}

/** Optional test/diagnostic observer invoked synchronously right before every Git process start. */
export const GitProcessObserver = Context.Reference<
  ((event: ObservedGitProcessStart) => void) | undefined
>("t3/vcs/GitProcess/Observer", {
  defaultValue: () => undefined,
});

export interface GitProcessSpawnInput {
  readonly operation: string;
  readonly executionClass: GitExecutionClass;
  readonly checkout: string | undefined;
  readonly args: ReadonlyArray<string>;
  readonly cwd?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly extendEnv?: boolean | undefined;
  readonly forceKillAfter?: Duration.Input | undefined;
  /** Resolve the git executable via `resolveSpawnCommand` (default true). */
  readonly resolveExecutable?: boolean | undefined;
  /** Keep `"git"` when `resolveSpawnCommand` selects a shell wrapper (cmd truncates multiline args). */
  readonly shellFallbackToGit?: boolean | undefined;
  /** Pass `detached`/`windowsHide` when `runsGitWithoutConsole` applies on Windows. */
  readonly hideConsoleOnWindows?: boolean | undefined;
}

export interface GitProcessRunInput {
  readonly operation: string;
  readonly executionClass: GitExecutionClass;
  readonly checkout?: string | undefined;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly spawnCwd?: string | undefined;
  readonly stdin?: string | undefined;
  readonly onStdoutChunk?: ((chunk: Uint8Array) => void) | undefined;
  readonly onSpawn?: (() => void) | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly allowNonZeroExit?: boolean | undefined;
  readonly timeoutMs?: number | undefined;
  readonly maxOutputBytes?: number | undefined;
  readonly outputMode?: ProcessRunInput["outputMode"];
  readonly appendTruncationMarker?: boolean | undefined;
  readonly classifyFailure?: SourceControlProcessInput["classifyFailure"];
  readonly notFoundDetail?: string | undefined;
  readonly concurrency?: SourceControlProcessInput["concurrency"];
}

export interface GitProcessRawRunInput {
  readonly operation: string;
  readonly executionClass: GitExecutionClass;
  readonly checkout: string | undefined;
  readonly args: ReadonlyArray<string>;
  readonly cwd?: string | undefined;
  readonly spawnCwd?: string | undefined;
  readonly timeout?: Duration.Input | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly extendEnv?: boolean | undefined;
  readonly stdin?: string | undefined;
  readonly onStdoutChunk?: ((chunk: Uint8Array) => void) | undefined;
  readonly onSpawn?: (() => void) | undefined;
  readonly maxOutputBytes?: number | undefined;
  readonly outputMode?: "error" | "truncate" | undefined;
  readonly truncatedMarker?: string | undefined;
  readonly timeoutBehavior?: "error" | "timedOutResult" | undefined;
  /** Resolve the git executable via `resolveSpawnCommand` (default true). */
  readonly resolveExecutable?: boolean | undefined;
}

export interface GitProcessShape {
  readonly spawn: (
    input: GitProcessSpawnInput,
  ) => Effect.Effect<
    ChildProcessSpawner.ChildProcessHandle,
    PlatformError.PlatformError,
    Scope.Scope
  >;
  readonly run: (input: GitProcessRunInput) => Effect.Effect<VcsProcessOutput, VcsError>;
  readonly runRaw: (
    input: GitProcessRawRunInput,
  ) => Effect.Effect<ProcessRunOutput, ProcessRunError>;
}

export class GitProcess extends Context.Service<GitProcess, GitProcessShape>()(
  "t3/vcs/GitProcess",
) {}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_RAW_TIMEOUT = "60 seconds";
const FORCE_KILL_AFTER = "1 second";
const DEFAULT_MAX_OUTPUT_BYTES = 1_000_000;
const DEFAULT_RAW_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const OUTPUT_TRUNCATED_MARKER = "\n\n[truncated]";
const GIT_PROCESS_CONCURRENCY = 8;

/** Shown to users when a Git command fails because another process holds the index lock. */
export const GIT_INDEX_LOCKED_DETAIL =
  "Git's index is locked. Wait for other Git operations to finish, then try again.";

export const CHECKPOINT_CAPTURE_OPERATION = "GitVcsDriver.checkpoints.captureCheckpoint";

export const isGitExecutable = (command: string): boolean => {
  const base = command
    .trim()
    .replace(/^.*[\\/]/, "")
    .toLowerCase();
  return base === "git" || base === "git.exe";
};

// Caller operations are diagnostic strings; only known labels may become metric attributes.
const gitMetricOperations = new Set([
  CHECKPOINT_CAPTURE_OPERATION,
  "GitVcsDriver.checkpoints.deleteCheckpointRefs",
  "GitVcsDriver.checkpoints.diffCheckpoints",
  "GitVcsDriver.checkpoints.hasHeadCommit",
  "GitVcsDriver.checkpoints.listAuthoredPaths",
  "GitVcsDriver.checkpoints.resolveCheckpointCommit",
  "GitVcsDriver.checkpoints.resolveGitCommonDir",
  "GitVcsDriver.checkpoints.resolveHeadCommit",
  "GitVcsDriver.checkpoints.restoreCheckpoint",
  "GitVcsDriver.detectRepository",
  "GitVcsDriver.filterIgnoredPaths",
  "GitVcsDriver.initRepository",
  "GitVcsDriver.isInsideWorkTree",
  "GitVcsDriver.listRemotes",
  "GitVcsDriver.listWorkspaceFiles",
  "GitVcsDriver.resolveGitCommonDir",
]);

/**
 * Append after inherited entries without changing argv or the user's config.
 * Windows env keys ignore case: read the last spelling of the count so command overrides win,
 * then update every spelling because Node may keep any one.
 * Leave invalid counts untouched so Git reports them.
 */
export const gitConfigEnv = (
  env: NodeJS.ProcessEnv,
  key: string,
  value: string,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv => {
  const countKeys = Object.keys(env).filter((name) =>
    platform === "win32" ? name.toUpperCase() === "GIT_CONFIG_COUNT" : name === "GIT_CONFIG_COUNT",
  );
  const countKey = countKeys.at(-1) ?? "GIT_CONFIG_COUNT";
  const inherited = env[countKey];
  if (
    inherited !== undefined &&
    inherited !== "" &&
    // Match Git's strtoul count syntax, including whitespace, signs and non-negative -0.
    /^[ \t\r\n\v\f]*(?:\+?\d+|-0+)/.exec(inherited)?.[0] !== inherited
  ) {
    return {};
  }
  const count = inherited === undefined || inherited === "" ? 0 : Number.parseInt(inherited, 10);
  return {
    ...Object.fromEntries([...countKeys, countKey].map((name) => [name, String(count + 1)])),
    [`GIT_CONFIG_KEY_${count}`]: key,
    [`GIT_CONFIG_VALUE_${count}`]: value,
  };
};

/**
 * A project can contain a fake bare repository whose config runs commands such as `core.fsmonitor`.
 * Require `--git-dir` or `GIT_DIR` to open bare repositories; Git before 2.38 ignores this setting.
 */
export const explicitBareRepositoryEnv = (env: NodeJS.ProcessEnv, platform: NodeJS.Platform) =>
  gitConfigEnv(env, "safe.bareRepository", "explicit", platform);

const REPOSITORY_SELECTORS = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
]);

/**
 * Unsets repository selectors the server inherited, such as a Git hook's `GIT_DIR`, so Git finds
 * the repository from cwd. Spread it before a command's own env, which may still set them.
 */
export const unsetInheritedRepositoryEnv = (
  inherited: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv =>
  Object.fromEntries(
    Object.keys(inherited)
      .filter((name) => REPOSITORY_SELECTORS.has(platform === "win32" ? name.toUpperCase() : name))
      .map((name) => [name, undefined]),
  );

const classifyNonZeroExit = (
  stderr: string,
  classifyFailure: GitProcessRunInput["classifyFailure"],
): VcsProcessExitFailureKind => {
  const normalized = stderr.toLowerCase();
  const commandKind = classifyFailure?.(stderr) ?? null;

  if (
    commandKind === "authentication" ||
    normalized.includes("authentication failed") ||
    normalized.includes("not logged in") ||
    normalized.includes("no oauth token") ||
    normalized.includes("unauthorized")
  ) {
    return "authentication";
  }

  if (
    commandKind === "rate-limited" ||
    normalized.includes("api rate limit") ||
    normalized.includes("rate limit exceeded") ||
    normalized.includes("secondary rate limit") ||
    normalized.includes("too many requests") ||
    normalized.includes("http 429")
  ) {
    return "rate-limited";
  }

  return commandKind ?? "command-failed";
};

// Classify before discarding stderr; keep paths and process output out of errors.
const isTransientGitExit = (stderr: string) =>
  /unable to create [^\n]*\.lock['"]?: file exists/i.test(stderr) ||
  /(?:unable to stat|lstat\(|error: open\()[^\n]+: no such file or directory/i.test(stderr);

// On macOS, Git's fsync uses F_FULLFSYNC; writeout-only still uses fsync(2).
// Network mounts can reject F_FULLFSYNC. Ref writes omit errno, so retry their
// bare write error too; explicit unrelated errors remain failures.
// Linux writeout-only only starts writeback, so it must not use this fallback.
const FULL_FSYNC_ARG = "core.fsyncMethod=fsync";
const BATCH_FSYNC_ARG = "core.fsyncMethod=batch";
const WRITEOUT_ONLY_FSYNC_ARG = "core.fsyncMethod=writeout-only";
const canRetryFullFsync = (stderr: string) =>
  /fsync error on [^\r\n]+: operation not supported\r?$/im.test(stderr) ||
  /cannot update ref [^\r\n]+: couldn't write '[^\r\n]+\.lock'\r?$/im.test(stderr);

const collectText = Effect.fnUntraced(function* (input: {
  readonly args: ReadonlyArray<string>;
  readonly cwd?: string | undefined;
  readonly spawnCwd?: string | undefined;
  readonly streamName: "stdout" | "stderr";
  readonly stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>;
  readonly maxOutputBytes: number;
  readonly outputMode: "error" | "truncate";
  readonly truncatedMarker: string;
}) {
  const stream = input.stream.pipe(
    Stream.mapError(
      (cause) =>
        new ProcessReadError({
          command: "git",
          argumentCount: input.args.length,
          cwd: input.cwd,
          spawnCwd: input.spawnCwd,
          stream: input.streamName,
          cause,
        }),
    ),
  );

  if (input.outputMode === "truncate") {
    return yield* collectUint8StreamText({
      stream,
      maxBytes: input.maxOutputBytes,
      truncatedMarker: input.truncatedMarker,
    });
  }

  return yield* stream.pipe(
    Stream.runFoldEffect<
      {
        readonly chunks: Uint8Array<ArrayBufferLike>[];
        readonly bytes: number;
      },
      Uint8Array<ArrayBufferLike>,
      ProcessOutputLimitError | ProcessReadError,
      never
    >(
      () => ({ chunks: [], bytes: 0 }),
      (state, chunk) => {
        const remainingBytes = input.maxOutputBytes - state.bytes;
        if (chunk.byteLength > remainingBytes) {
          return Effect.fail(
            new ProcessOutputLimitError({
              command: "git",
              argumentCount: input.args.length,
              cwd: input.cwd,
              spawnCwd: input.spawnCwd,
              stream: input.streamName,
              maxBytes: input.maxOutputBytes,
              observedBytes: state.bytes + chunk.byteLength,
            }),
          );
        }

        state.chunks.push(chunk);
        return Effect.succeed({
          chunks: state.chunks,
          bytes: state.bytes + chunk.byteLength,
        });
      },
    ),
    Effect.map((state): CollectedUint8StreamText => ({
      ...decodeUtf8(Buffer.concat(state.chunks, state.bytes)),
      bytes: state.bytes,
      truncated: false,
    })),
  );
});

function finalizeRunProcess<R>(
  effect: Effect.Effect<ProcessRunOutput, ProcessRunError, R | Scope.Scope>,
  input: GitProcessRawRunInput,
): Effect.Effect<ProcessRunOutput, ProcessRunError, Exclude<R, Scope.Scope>> {
  const timeout = Duration.fromInputUnsafe(input.timeout ?? DEFAULT_RAW_TIMEOUT);
  const timeoutBehavior = input.timeoutBehavior ?? "error";

  return effect.pipe(
    Effect.scoped,
    Effect.timeoutOption(timeout),
    Effect.flatMap((result) => {
      if (Option.isSome(result)) {
        return Effect.succeed(result.value);
      }
      if (timeoutBehavior === "timedOutResult") {
        return Effect.succeed({
          stdout: "",
          stderr: "",
          code: null,
          timedOut: true,
          stdoutTruncated: false,
          stderrTruncated: false,
          stdoutInvalidUtf8: false,
          stderrInvalidUtf8: false,
        } satisfies ProcessRunOutput);
      }
      return Effect.fail(
        new ProcessTimeoutError({
          command: "git",
          argumentCount: input.args.length,
          cwd: input.cwd,
          spawnCwd: input.spawnCwd,
          timeoutMs: Duration.toMillis(timeout),
        }),
      );
    }),
  );
}

export const make = Effect.fn("GitProcess.make")(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const hostPlatform = yield* HostProcess.Platform;
  const gitProcesses = yield* Semaphore.make(GIT_PROCESS_CONCURRENCY);
  const keyedProcesses = new Map<string, Semaphore.Semaphore>();
  const keyedPermit = (concurrency: NonNullable<GitProcessRunInput["concurrency"]>) => {
    let semaphore = keyedProcesses.get(concurrency.key);
    if (semaphore === undefined) {
      semaphore = Semaphore.makeUnsafe(concurrency.limit);
      keyedProcesses.set(concurrency.key, semaphore);
    }
    return semaphore.withPermits(1);
  };

  /**
   * Single production spawn point for every Git OS process in T3 Code.
   * Slice 0 records `executionClass`, `checkout`, and `operation` on the span without altering
   * arguments, environment, or cwd.
   */
  const spawnGitProcess = Effect.fn("GitProcess.spawn")(function* (input: {
    readonly operation: string;
    readonly executionClass: GitExecutionClass;
    readonly checkout: string | undefined;
    readonly executable: string;
    readonly args: ReadonlyArray<string>;
    readonly cwd?: string | undefined;
    readonly env?: NodeJS.ProcessEnv | undefined;
    readonly extendEnv?: boolean | undefined;
    readonly shell?: boolean | string | undefined;
    readonly forceKillAfter?: Duration.Input | undefined;
    readonly detached?: boolean | undefined;
    readonly windowsHide?: boolean | undefined;
  }): Effect.fn.Return<
    ChildProcessSpawner.ChildProcessHandle,
    PlatformError.PlatformError,
    Scope.Scope
  > {
    yield* Effect.annotateCurrentSpan({
      "git.execution_class": input.executionClass,
      "git.operation": input.operation,
      ...(input.checkout === undefined ? {} : { "git.checkout": input.checkout }),
    });
    const observer = yield* GitProcessObserver;
    if (observer !== undefined) {
      observer({
        operation: input.operation,
        executionClass: input.executionClass,
        checkout: input.checkout,
        args: input.args,
        cwd: input.cwd,
        env: input.env,
        extendEnv: input.extendEnv,
      });
    }
    return yield* spawner.spawn(
      ChildProcess.make(input.executable, input.args, {
        ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
        ...(input.env !== undefined ? { env: input.env } : {}),
        ...(input.extendEnv !== undefined ? { extendEnv: input.extendEnv } : {}),
        ...(input.shell !== undefined ? { shell: input.shell } : {}),
        ...(input.forceKillAfter !== undefined ? { forceKillAfter: input.forceKillAfter } : {}),
        ...(input.detached !== undefined ? { detached: input.detached } : {}),
        ...(input.windowsHide !== undefined ? { windowsHide: input.windowsHide } : {}),
      }),
    );
  });

  const spawn: GitProcessShape["spawn"] = Effect.fnUntraced(function* (input) {
    let executable = "git";
    let args = input.args;
    let shell: boolean | undefined;
    if (input.resolveExecutable !== false) {
      const resolveOptions =
        input.env === undefined && input.extendEnv !== false
          ? {}
          : {
              ...(input.env !== undefined ? { env: input.env } : {}),
              ...(input.extendEnv !== undefined ? { extendEnv: input.extendEnv } : {}),
            };
      if (input.shellFallbackToGit) {
        const resolved = yield* resolveSpawnCommand("git", [], resolveOptions);
        executable = resolved.shell ? "git" : resolved.command;
      } else {
        const resolved = yield* resolveSpawnCommand("git", input.args, resolveOptions);
        executable = resolved.command;
        args = resolved.args;
        shell = resolved.shell;
      }
    }
    const noConsole =
      input.hideConsoleOnWindows === true && runsGitWithoutConsole(hostPlatform, executable, args);
    return yield* spawnGitProcess({
      operation: input.operation,
      executionClass: input.executionClass,
      checkout: input.checkout,
      executable,
      args,
      ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
      ...(input.env !== undefined ? { env: input.env } : {}),
      ...(input.extendEnv !== undefined ? { extendEnv: input.extendEnv } : {}),
      ...(shell !== undefined ? { shell } : {}),
      ...(input.forceKillAfter !== undefined ? { forceKillAfter: input.forceKillAfter } : {}),
      ...(noConsole ? { detached: true, windowsHide: true } : {}),
    });
  });

  const runRawCore = Effect.fn("GitProcess.runRawCore")(function* (
    input: GitProcessRawRunInput,
  ): Effect.fn.Return<ProcessRunOutput, ProcessRunError, Scope.Scope> {
    yield* Effect.annotateCurrentSpan("process.command", "git");
    const maxOutputBytes = input.maxOutputBytes ?? DEFAULT_RAW_MAX_OUTPUT_BYTES;
    const outputMode = input.outputMode ?? "error";
    const truncatedMarker = input.truncatedMarker ?? "";
    const hasEnvOverlay = input.env !== undefined || input.extendEnv === false;
    const env = hasEnvOverlay ? (input.env ?? {}) : undefined;
    const extendEnv = hasEnvOverlay ? (input.extendEnv ?? true) : undefined;
    const executionCwd = input.spawnCwd ?? input.cwd;

    let executable = "git";
    let resolvedArgs: ReadonlyArray<string> = input.args;
    let shell: boolean | undefined;
    if (input.resolveExecutable !== false) {
      const spawnCommand = yield* resolveSpawnCommand(
        "git",
        input.args,
        hasEnvOverlay ? { env: env!, extendEnv: extendEnv! } : {},
      );
      executable = spawnCommand.command;
      resolvedArgs = spawnCommand.args;
      shell = spawnCommand.shell;
    }

    const toSpawnError = (cause: unknown) =>
      new ProcessSpawnError({
        command: "git",
        argumentCount: input.args.length,
        cwd: input.cwd,
        spawnCwd: input.spawnCwd,
        resolvedCommand: executable,
        resolvedArgumentCount: resolvedArgs.length,
        ...(shell !== undefined ? { shell } : {}),
        cause,
      });

    const spawned = spawnGitProcess({
      operation: input.operation,
      executionClass: input.executionClass,
      checkout: input.checkout,
      executable,
      args: resolvedArgs,
      ...(executionCwd ? { cwd: executionCwd } : {}),
      ...(env !== undefined ? { env } : {}),
      ...(extendEnv !== undefined ? { extendEnv } : {}),
      ...(shell !== undefined ? { shell } : {}),
      ...(input.resolveExecutable !== false ? { forceKillAfter: FORCE_KILL_AFTER } : {}),
    }).pipe(
      Effect.mapError(toSpawnError),
      // Synchronous spawn throws arrive as defects; recover them too so callers see typed spawn failures.
      Effect.catchDefect((cause) => Effect.fail(toSpawnError(cause))),
    );
    const child = yield* input.onSpawn === undefined
      ? spawned
      : spawned.pipe(
          Effect.tap(() => Effect.sync(() => input.onSpawn?.())),
          Effect.uninterruptible,
        );

    const stdin = input.stdin;
    const onStdoutChunk = input.onStdoutChunk;
    const writeStdin =
      stdin === undefined
        ? Effect.void
        : Stream.run(Stream.encodeText(Stream.make(stdin)), child.stdin).pipe(
            Effect.mapError(
              (cause) =>
                new ProcessStdinError({
                  command: "git",
                  argumentCount: input.args.length,
                  cwd: input.cwd,
                  spawnCwd: input.spawnCwd,
                  stdinBytes: Buffer.byteLength(stdin),
                  cause,
                }),
            ),
          );

    const [stdout, stderr] = yield* Effect.all(
      [
        collectText({
          args: input.args,
          cwd: input.cwd,
          spawnCwd: input.spawnCwd,
          streamName: "stdout",
          stream: onStdoutChunk
            ? child.stdout.pipe(Stream.tap((chunk) => Effect.sync(() => onStdoutChunk(chunk))))
            : child.stdout,
          maxOutputBytes,
          outputMode,
          truncatedMarker,
        }),
        collectText({
          args: input.args,
          cwd: input.cwd,
          spawnCwd: input.spawnCwd,
          streamName: "stderr",
          stream: child.stderr,
          maxOutputBytes,
          outputMode,
          truncatedMarker,
        }),
        writeStdin,
      ],
      { concurrency: "unbounded" },
    );

    const exitCode = yield* child.exitCode.pipe(
      Effect.mapError(
        (cause) =>
          new ProcessReadError({
            command: "git",
            argumentCount: input.args.length,
            cwd: input.cwd,
            spawnCwd: input.spawnCwd,
            stream: "exitCode",
            cause,
          }),
      ),
    );

    return {
      stdout: stdout.text,
      stderr: stderr.text,
      code: exitCode,
      timedOut: false,
      stdoutTruncated: stdout.truncated,
      stderrTruncated: stderr.truncated,
      stdoutInvalidUtf8: stdout.invalidUtf8,
      stderrInvalidUtf8: stderr.invalidUtf8,
    } satisfies ProcessRunOutput;
  });

  const runRaw: GitProcessShape["runRaw"] = (input) => finalizeRunProcess(runRawCore(input), input);

  const runManagedSpawn = Effect.fn("GitProcess.runManagedSpawn")(function* (
    input: GitProcessRunInput,
    baseError: VcsProcessErrorContext,
  ) {
    let failedExit = false;
    const execution = runRaw({
      operation: input.operation,
      executionClass: input.executionClass,
      checkout: input.checkout ?? input.cwd,
      args: input.args,
      cwd: input.cwd,
      ...(input.spawnCwd !== undefined ? { spawnCwd: input.spawnCwd } : {}),
      ...(input.stdin !== undefined ? { stdin: input.stdin } : {}),
      ...(input.onStdoutChunk !== undefined ? { onStdoutChunk: input.onStdoutChunk } : {}),
      ...(input.onSpawn !== undefined ? { onSpawn: input.onSpawn } : {}),
      env: {
        ...unsetInheritedRepositoryEnv(process.env, hostPlatform),
        // Failures are read by English patterns; without LANG, macOS Git follows the system language.
        // LANGUAGE leaves LC_CTYPE, which hooks inherit, alone.
        LANGUAGE: "C",
        ...input.env,
        ...explicitBareRepositoryEnv({ ...process.env, ...input.env }, hostPlatform),
      },
      timeout: input.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      maxOutputBytes: input.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
      outputMode: input.outputMode ?? "truncate",
      truncatedMarker: input.appendTruncationMarker ? OUTPUT_TRUNCATED_MARKER : "",
      timeoutBehavior: "error",
    }).pipe(
      Effect.tap((result) => {
        failedExit = result.code === null || (!input.allowNonZeroExit && result.code !== 0);
        return Effect.void;
      }),
      Effect.mapError(
        Match.valueTags({
          ProcessSpawnError: (error) =>
            VcsProcessSpawnError.fromProcessSpawnError(baseError, error),
          ProcessOutputLimitError: (error) =>
            new VcsProcessOutputLimitError({
              ...baseError,
              stream: error.stream,
              maxBytes: error.maxBytes,
              observedBytes: error.observedBytes,
            }),
          ProcessTimeoutError: (error) =>
            VcsProcessTimeoutError.fromProcessTimeoutError(baseError, error),
          ProcessStdinError: (error) =>
            new VcsProcessStdinWriteError({
              ...baseError,
              stdinBytes: error.stdinBytes,
              cause: error.cause,
            }),
          ProcessReadError: (error) =>
            new VcsProcessOutputReadError({
              ...baseError,
              stream: error.stream,
              cause: error.cause,
            }),
        }),
      ),
    );

    return yield* execution.pipe(
      withMetrics({
        counter: gitCommandsTotal,
        timer: gitCommandDuration,
        attributes: {
          operation: gitMetricOperations.has(input.operation) ? input.operation : "other",
        },
        outcomeAttributes: (outcome) => ({
          outcome: outcome === "success" && failedExit ? "failure" : outcome,
        }),
      }),
    );
  });

  const runUnbounded = Effect.fn("GitProcess.runUnbounded")(function* (input: GitProcessRunInput) {
    const baseError: VcsProcessErrorContext = {
      operation: input.operation,
      command: "git",
      cwd: input.cwd,
      argumentCount: input.args.length,
    };

    let result = yield* runManagedSpawn(input, baseError);

    if (
      hostPlatform === "darwin" &&
      input.operation === CHECKPOINT_CAPTURE_OPERATION &&
      !input.allowNonZeroExit &&
      result.code !== null &&
      result.code !== 0 &&
      (input.args.includes(FULL_FSYNC_ARG) || input.args.includes(BATCH_FSYNC_ARG)) &&
      canRetryFullFsync(result.stderr)
    ) {
      result = yield* runManagedSpawn(
        {
          ...input,
          args: input.args.map((arg) =>
            arg === FULL_FSYNC_ARG || arg === BATCH_FSYNC_ARG ? WRITEOUT_ONLY_FSYNC_ARG : arg,
          ),
        },
        baseError,
      );
    }

    if (result.code === null) {
      return yield* new VcsProcessMissingExitCodeError(baseError);
    }

    if (!input.allowNonZeroExit && result.code !== 0) {
      const failureKind = classifyNonZeroExit(result.stderr, input.classifyFailure);
      const error = VcsProcessExitError.fromProcessExit(
        baseError,
        {
          exitCode: result.code,
          stderr: result.stderr,
          stderrTruncated: result.stderrTruncated,
        },
        failureKind,
        {
          retryable: failureKind === "command-failed" && isTransientGitExit(result.stderr),
          ...(input.notFoundDetail === undefined ? {} : { notFoundDetail: input.notFoundDetail }),
        },
      );
      if (
        /^fatal: unable to create ['"][^\r\n]*[/\\]index\.lock['"]: file exists\.?$/im.test(
          result.stderr,
        )
      ) {
        return yield* new VcsProcessExitError({
          ...error,
          detail: GIT_INDEX_LOCKED_DETAIL,
        });
      }
      return yield* error;
    }

    return {
      exitCode: result.code,
      stdout: result.stdout,
      stderr: result.stderr,
      stdoutTruncated: result.stdoutTruncated,
      stderrTruncated: result.stderrTruncated,
      stdoutInvalidUtf8: result.stdoutInvalidUtf8 ?? false,
      stderrInvalidUtf8: result.stderrInvalidUtf8 ?? false,
    } satisfies VcsProcessOutput;
  });

  const run: GitProcessShape["run"] = Effect.fn("GitProcess.run")(function* (input) {
    const bounded = gitProcesses.withPermits(1)(runUnbounded(input));
    if (input.operation === CHECKPOINT_CAPTURE_OPERATION && input.onStdoutChunk === undefined) {
      return yield* bounded.pipe(
        Effect.tapError((error) =>
          Effect.logDebug("checkpoint Git command failed", {
            operation: input.operation,
            errorTag: error._tag,
          }),
        ),
        Effect.retry({
          times: 2,
          while: (error) => error._tag === "VcsProcessExitError" && error.retryable === true,
          schedule: Schedule.spaced(Duration.millis(75)),
        }),
      );
    }
    return yield* input.concurrency === undefined
      ? bounded
      : keyedPermit(input.concurrency)(bounded);
  });

  return GitProcess.of({ spawn, run, runRaw });
});

export const layer = Layer.effect(GitProcess, make());

/** Reuses a provided `GitProcess` service or constructs one from the ambient `ChildProcessSpawner`. */
export const resolveOrMake = Effect.serviceOption(GitProcess).pipe(
  Effect.flatMap(
    Option.match({
      onSome: Effect.succeed,
      onNone: () => make(),
    }),
  ),
);

export const layerDefault = Layer.unwrap(
  Effect.serviceOption(GitProcess).pipe(
    Effect.map(
      Option.match({
        onNone: () => layer,
        onSome: (service) => Layer.succeed(GitProcess, service),
      }),
    ),
  ),
);
