import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import { VcsProcessExitError } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as GitProcess from "./GitProcess.ts";

const encodeExitError = Schema.encodeEffect(Schema.fromJsonString(VcsProcessExitError));

type RawChildCommand = {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly options: {
    readonly cwd?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly extendEnv?: boolean;
  };
};

function makeHandle(input: {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly code?: number;
}) {
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(input.code ?? 0)),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: input.stdout ? Stream.encodeText(Stream.make(input.stdout)) : Stream.empty,
    stderr: input.stderr ? Stream.encodeText(Stream.make(input.stderr)) : Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

const makeMockSpawner = (
  f: (command: RawChildCommand) => Effect.Effect<ChildProcessSpawner.ChildProcessHandle>,
) => ChildProcessSpawner.make((command) => f(command as unknown as RawChildCommand));

const layerLive = GitProcess.layer.pipe(Layer.provideMerge(NodeServices.layer));

describe("GitProcess", () => {
  it.effect("identifies git executable names and rejects non-git binaries", () =>
    Effect.sync(() => {
      expect(GitProcess.isGitExecutable("git")).toBe(true);
      expect(GitProcess.isGitExecutable("git.exe")).toBe(true);
      expect(GitProcess.isGitExecutable("/usr/bin/git")).toBe(true);
      expect(GitProcess.isGitExecutable("C:\\Program Files\\Git\\bin\\git.exe")).toBe(true);
      expect(GitProcess.isGitExecutable("gh")).toBe(false);
      expect(GitProcess.isGitExecutable("git-lfs")).toBe(false);
      expect(GitProcess.isGitExecutable("glab")).toBe(false);
      expect(GitProcess.isGitExecutable("tea")).toBe(false);
      expect(GitProcess.isGitExecutable("jj")).toBe(false);
    }),
  );

  it.effect(
    "records executionClass, operation, and checkout on spans and notifies GitProcessObserver across spawn, run, and runRaw",
    () =>
      Effect.gen(function* () {
        const spans: Array<{
          readonly name: string;
          readonly attributes: Record<string, unknown>;
        }> = [];
        const observed: Array<GitProcess.ObservedGitProcessStart> = [];
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (endTime, exit) => {
              spans.push({
                name: span.name,
                attributes: Object.fromEntries(span.attributes.entries()),
              });
              end(endTime, exit);
            };
            return span;
          },
        });
        const spawner = makeMockSpawner(() => Effect.succeed(makeHandle({ stdout: "ok\n" })));
        const gitProcess = yield* GitProcess.make().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );

        yield* Effect.gen(function* () {
          yield* Effect.scoped(
            gitProcess.spawn({
              operation: "test.spawn.explicit",
              executionClass: "explicit",
              checkout: "/repo/a",
              args: ["commit", "-m", "hi"],
              cwd: "/repo/a",
              resolveExecutable: false,
            }),
          );
          yield* gitProcess.run({
            operation: "test.run.automatic",
            executionClass: "automatic",
            checkout: "/repo/b",
            args: ["status"],
            cwd: "/repo/b",
          });
          yield* gitProcess.runRaw({
            operation: "test.runRaw.automatic",
            executionClass: "automatic",
            checkout: "/repo/c",
            args: ["rev-parse", "--show-toplevel"],
            cwd: "/repo/c",
            resolveExecutable: false,
          });
        }).pipe(
          Effect.provideService(GitProcess.GitProcessObserver, (event) => {
            observed.push(event);
          }),
          Effect.withTracer(tracer),
        );

        expect(
          observed.map((entry) => [entry.operation, entry.executionClass, entry.checkout]),
        ).toEqual([
          ["test.spawn.explicit", "explicit", "/repo/a"],
          ["test.run.automatic", "automatic", "/repo/b"],
          ["test.runRaw.automatic", "automatic", "/repo/c"],
        ]);

        const gitSpans = spans.filter((span) => span.name === "GitProcess.spawn");
        expect(gitSpans.map((span) => span.attributes)).toEqual([
          {
            "git.execution_class": "explicit",
            "git.operation": "test.spawn.explicit",
            "git.checkout": "/repo/a",
          },
          {
            "git.execution_class": "automatic",
            "git.operation": "test.run.automatic",
            "git.checkout": "/repo/b",
          },
          {
            "git.execution_class": "automatic",
            "git.operation": "test.runRaw.automatic",
            "git.checkout": "/repo/c",
          },
        ]);
      }),
  );

  it.effect("explains a locked Git index and allows restore after the lock is released", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const gitProcess = yield* GitProcess.GitProcess;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-git-index-lock-" });
      const git = (args: readonly string[]) =>
        gitProcess.run({
          operation: "test.checkpoint.restore",
          executionClass: "automatic",
          cwd,
          args,
        });
      yield* git(["init"]);
      const file = path.join(cwd, "README.md");
      yield* fs.writeFileString(file, "before\n");
      yield* git(["add", "README.md"]);
      yield* git([
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "-m",
        "initial",
      ]);
      yield* fs.writeFileString(file, "after\n");
      const lock = path.join(cwd, ".git", "index.lock");
      yield* fs.writeFileString(lock, "held by another process\n");
      const restore = ["restore", "--source=HEAD", "--worktree", "--staged", "--", "README.md"];

      const error = yield* Effect.flip(git(restore));
      expect(error).toBeInstanceOf(VcsProcessExitError);
      expect(error).toMatchObject({
        exitCode: 128,
        failureKind: "command-failed",
        detail: GitProcess.GIT_INDEX_LOCKED_DETAIL,
      });
      expect(error.message).not.toContain("index.lock");
      expect(yield* fs.readFileString(file)).toBe("after\n");

      yield* fs.remove(lock);
      yield* git(restore);
      expect(yield* fs.readFileString(file)).toBe("before\n");
    }).pipe(Effect.provide(layerLive)),
  );

  it.effect.each([
    {
      stderr: "fatal: Unable to create '/private/repo/index.lock': File exists",
      retryable: true,
      detail: GitProcess.GIT_INDEX_LOCKED_DETAIL,
    },
    {
      stderr: "fatal: Unable to create 'C:\\private\\repo\\.git\\index.lock': File exists.",
      retryable: true,
      detail: GitProcess.GIT_INDEX_LOCKED_DETAIL,
    },
    {
      stderr: "fatal: Unable to create '/private/repo/.git/config.lock': File exists.",
      retryable: true,
    },
    {
      stderr: "fatal: Unable to create '/private/repo/index.lock': Permission denied",
      retryable: false,
    },
    { stderr: 'error: open("/private/repo/file"): No such file or directory', retryable: true },
    {
      stderr: "fatal: unable to stat '/private/repo/file': No such file or directory",
      retryable: true,
    },
    { stderr: "fatal: index file corrupt", retryable: false },
  ])(
    "classifies Git exit retryability and safe detail without retaining stderr: $stderr",
    ({ stderr, retryable, detail = "Process exited with a non-zero status." }) =>
      Effect.gen(function* () {
        const spawner = makeMockSpawner(() => Effect.succeed(makeHandle({ code: 128, stderr })));
        const gitProcess = yield* GitProcess.make().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        const error = yield* Effect.flip(
          gitProcess.run({
            operation: "test.process-boundary",
            executionClass: "automatic",
            args: ["status", "--short"],
            cwd: "/workspace",
          }),
        );
        assert.instanceOf(error, VcsProcessExitError);
        expect(error.retryable === true).toBe(retryable);
        expect(error.detail).toBe(detail);
        const encoded = yield* encodeExitError(error);
        expect(encoded).not.toContain("private");
      }),
  );

  it.effect("reads Git failures in English and retries transient checkpoint failures", () =>
    Effect.gen(function* () {
      let attempts = 0;
      const spawner = makeMockSpawner((command) =>
        Effect.sync(() => {
          attempts += 1;
          return makeHandle({
            code: attempts % 2 === 0 ? 0 : 128,
            stderr:
              attempts % 2 === 0
                ? ""
                : command.options.env?.LANGUAGE === "C"
                  ? "fatal: Unable to create '/private/repo/.git/index.lock': File exists.\n"
                  : "致命錯誤: 無法建立「/private/repo/.git/index.lock」：File exists。\n",
          });
        }),
      );
      const gitProcess = yield* GitProcess.make().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );

      const capture = yield* gitProcess
        .run({
          operation: GitProcess.CHECKPOINT_CAPTURE_OPERATION,
          executionClass: "automatic",
          args: ["add", "--all"],
          cwd: "/workspace",
        })
        .pipe(Effect.exit, Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("1 second");
      expect(Exit.isSuccess(yield* Fiber.join(capture))).toBe(true);
      expect(attempts).toBe(2);

      attempts = 0;
      const error = yield* Effect.flip(
        gitProcess.run({
          operation: "test.process-boundary",
          executionClass: "automatic",
          args: ["status", "--short"],
          cwd: "/workspace",
        }),
      );
      assert.instanceOf(error, VcsProcessExitError);
      expect(error.detail).toBe(GitProcess.GIT_INDEX_LOCKED_DETAIL);
    }),
  );

  it.effect.each([
    {
      stderr: "fatal: fsync error on '.git/objects/a5/tmp_obj_Pseg66': Operation not supported",
      fsyncMethods: ["fsync", "writeout-only"],
    },
    {
      stderr:
        "fatal: update_ref failed for ref 'refs/t3/checkpoints/x': cannot update ref 'refs/t3/checkpoints/x': couldn't write '/Volumes/share/.git/refs/t3/checkpoints/x.lock'",
      fsyncMethods: ["fsync", "writeout-only"],
    },
    {
      platform: "linux",
      stderr: "fatal: fsync error on '.git/objects/a5/tmp_obj_Pseg66': Operation not supported",
      fsyncMethods: ["fsync"],
    },
    {
      stderr: "fatal: fsync error on '.git/objects/bulk_fsync_Pseg66': Operation not supported",
      fsyncMethods: ["batch", "writeout-only"],
    },
  ] as const)(
    "falls back to writeout-only only for unsupported flushes on macOS ($fsyncMethods): $stderr",
    ({ stderr, fsyncMethods, ...scenario }) =>
      Effect.gen(function* () {
        const seen: Array<ReadonlyArray<string>> = [];
        const spawner = makeMockSpawner((command) =>
          Effect.sync(() => {
            seen.push(command.args);
            const failed = command.args.includes(`core.fsyncMethod=${fsyncMethods[0]}`);
            return makeHandle({
              code: failed ? 128 : 0,
              stderr: failed ? stderr : "",
            });
          }),
        );
        const gitProcess = yield* GitProcess.make().pipe(
          Effect.provideService(
            HostProcess.Platform,
            "platform" in scenario ? scenario.platform : "darwin",
          ),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        const exit = yield* gitProcess
          .run({
            operation: GitProcess.CHECKPOINT_CAPTURE_OPERATION,
            executionClass: "automatic",
            cwd: "/workspace",
            args: [
              "-c",
              "core.fsync=objects,reference",
              "-c",
              ...(fsyncMethods[0] === "batch" ? ["core.fsyncMethod=fsync", "-c"] : []),
              `core.fsyncMethod=${fsyncMethods[0]}`,
              "add",
            ],
          })
          .pipe(Effect.exit);
        expect(seen).toEqual(
          fsyncMethods.map((method) => [
            "-c",
            "core.fsync=objects,reference",
            "-c",
            ...(fsyncMethods[0] === "batch"
              ? [`core.fsyncMethod=${method === "batch" ? "fsync" : method}`, "-c"]
              : []),
            `core.fsyncMethod=${method}`,
            "add",
          ]),
        );
        expect(Exit.isSuccess(exit)).toBe(fsyncMethods.length === 2);
        if (Exit.isFailure(exit)) {
          expect(Cause.findErrorOption(exit.cause)).toMatchObject({
            _tag: "Some",
            value: { _tag: "VcsProcessExitError", exitCode: 128 },
          });
        }
      }),
  );

  it.effect("keeps git from opening a folder laid out as a bare repository", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const gitProcess = yield* GitProcess.GitProcess;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-git-bare-" });
      yield* fileSystem.makeDirectory(path.join(cwd, "objects", "info"), { recursive: true });
      yield* fileSystem.makeDirectory(path.join(cwd, "refs", "heads"), { recursive: true });
      yield* fileSystem.writeFileString(path.join(cwd, "HEAD"), "ref: refs/heads/main\n");
      yield* fileSystem.writeFileString(
        path.join(cwd, "config"),
        '[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = .\n\tfsmonitor = "echo ran >> fsmonitor-runs; false"\n',
      );

      const result = yield* gitProcess.run({
        operation: "test.bare-repository",
        executionClass: "automatic",
        args: ["status"],
        cwd,
        allowNonZeroExit: true,
      });

      expect(result.exitCode).not.toBe(0);
      expect(yield* fileSystem.exists(path.join(cwd, "fsmonitor-runs"))).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(layerLive)),
  );

  it.effect("runRaw preserves inherited env when no env overlay is passed", () =>
    Effect.gen(function* () {
      let seen: RawChildCommand | undefined;
      const spawner = makeMockSpawner((command) => {
        seen = command;
        return Effect.succeed(makeHandle({ stdout: "/repo\n" }));
      });
      const gitProcess = yield* GitProcess.make().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      const output = yield* gitProcess.runRaw({
        operation: "test.raw",
        executionClass: "automatic",
        checkout: "/repo",
        args: ["rev-parse", "--show-toplevel"],
        cwd: "/repo",
        resolveExecutable: false,
      });
      expect(output.stdout).toBe("/repo\n");
      expect(seen?.command).toBe("git");
      expect(seen?.args).toEqual(["rev-parse", "--show-toplevel"]);
      expect(seen?.options.env).toBeUndefined();
      expect(seen?.options.extendEnv).toBeUndefined();
      expect(seen?.options.cwd).toBe("/repo");
    }),
  );

  it.effect(
    "resolveOrMake reuses a provided GitProcess or builds one from the ambient spawner",
    () =>
      Effect.gen(function* () {
        const spawner = makeMockSpawner(() => Effect.succeed(makeHandle({ stdout: "fallback\n" })));
        const constructed = yield* GitProcess.resolveOrMake.pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        const fromConstructed = yield* constructed.runRaw({
          operation: "test.resolveOrMake",
          executionClass: "automatic",
          checkout: "/repo",
          args: ["status"],
          cwd: "/repo",
          resolveExecutable: false,
        });
        expect(fromConstructed.stdout).toBe("fallback\n");

        const reused = yield* GitProcess.resolveOrMake.pipe(
          Effect.provideService(GitProcess.GitProcess, constructed),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        expect(reused).toBe(constructed);
      }),
  );
});
