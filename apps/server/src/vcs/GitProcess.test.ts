import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ThreadCli from "../cli/thread.ts";
import * as ServerConfig from "../config.ts";
import * as GitManager from "../git/GitManager.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitProcess from "./GitProcess.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import * as VcsDriverRegistry from "./VcsDriverRegistry.ts";
import * as VcsProcess from "./VcsProcess.ts";

type RawChildCommand = {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly options: {
    readonly cwd?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly extendEnv?: boolean;
    readonly forceKillAfter?: unknown;
    readonly shell?: boolean;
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

const makeSpanRecorder = () => {
  const spans: Array<{
    readonly name: string;
    readonly attributes: Record<string, unknown>;
  }> = [];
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
  return { spans, tracer };
};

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
    "annotates the active span without adding wrapper spans and preserves base span names across VCS and ProcessRunner",
    () =>
      Effect.gen(function* () {
        const { spans, tracer } = makeSpanRecorder();
        const spawner = makeMockSpawner(() => Effect.succeed(makeHandle({ stdout: "ok\n" })));
        const spawnerLayer = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner);
        const gitLayer = GitProcess.layer.pipe(Layer.provide(spawnerLayer));
        const vcsLayer = VcsProcess.layer.pipe(
          Layer.provide(gitLayer),
          Layer.provide(spawnerLayer),
        );

        yield* Effect.gen(function* () {
          const gitProcess = yield* GitProcess.GitProcess;
          const vcsProcess = yield* VcsProcess.VcsProcess;

          yield* Effect.scoped(
            gitProcess.spawn({
              operation: "test.spawn.explicit",
              executionClass: "explicit",
              checkout: "/repo/a",
              args: ["commit", "-m", "hi"],
              cwd: "/repo/a",
              resolveExecutable: false,
            }),
          ).pipe(Effect.withSpan("caller.spawn"));

          yield* vcsProcess.runGit({
            operation: "test.vcs.automatic",
            executionClass: "automatic",
            checkout: "/repo/b",
            args: ["status"],
            cwd: "/repo/b",
          });

          yield* ProcessRunner.runProcessWithSpawn(
            { command: "git", args: ["rev-parse", "--show-toplevel"], cwd: "/repo/c" },
            (options) =>
              gitProcess.prepare({
                ...options,
                operation: "test.raw.automatic",
                executionClass: "automatic",
                checkout: "/repo/c",
                resolveExecutable: false,
              }),
          );
        }).pipe(Effect.provide(Layer.mergeAll(gitLayer, vcsLayer)), Effect.withTracer(tracer));

        const spanNames = spans.map((span) => span.name);
        expect(spanNames).toContain("caller.spawn");
        expect(spanNames).toContain("VcsProcess.run");
        expect(spanNames).toContain("VcsProcess.runUnbounded");
        expect(spanNames).toContain("VcsProcess.spawn");
        expect(spanNames).toContain("processRunner.runProcessCore");
        expect(spanNames.some((name) => name.startsWith("GitProcess."))).toBe(false);

        const spawnSpan = spans.find((span) => span.name === "caller.spawn");
        expect(spawnSpan?.attributes).toMatchObject({
          "git.execution_class": "explicit",
          "git.operation": "test.spawn.explicit",
          "git.checkout": "/repo/a",
        });

        const coreSpans = spans.filter((span) => span.name === "processRunner.runProcessCore");
        expect(coreSpans).toHaveLength(2);
        expect(coreSpans[0]?.attributes).toMatchObject({
          "process.command": "git",
          "git.execution_class": "automatic",
          "git.operation": "test.vcs.automatic",
          "git.checkout": "/repo/b",
        });
        expect(coreSpans[1]?.attributes).toMatchObject({
          "process.command": "git",
          "git.execution_class": "automatic",
          "git.operation": "test.raw.automatic",
          "git.checkout": "/repo/c",
        });
      }),
  );

  it.effect(
    "preserves base GitWorkflowService span names on explicit WebSocket routes without an Explicit suffix",
    () =>
      Effect.gen(function* () {
        const { spans, tracer } = makeSpanRecorder();
        const workflow = yield* GitWorkflowService.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              ServerConfig.layerTest(process.cwd(), { prefix: "t3-git-wf-spans-" }),
              ServerSettings.layerTest(),
              Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
                resolve: () =>
                  Effect.succeed({
                    kind: "git" as const,
                    repository: {
                      kind: "git" as const,
                      rootPath: "/repo",
                      metadataPath: ".git",
                    },
                    driver: {} as never,
                  } as never),
              }),
              Layer.mock(GitVcsDriver.GitVcsDriver)({
                pullCurrentBranchExplicit: () =>
                  Effect.succeed({
                    status: "skipped_up_to_date" as const,
                    refName: "main",
                    upstreamRef: "origin/main",
                  }),
                fetchWorktreeBaseCommitExplicit: () => Effect.succeed(null),
                listWorktreePaths: () => Effect.succeed([]),
                removeWorktreeExplicit: () => Effect.void,
              }),
              Layer.mock(GitManager.GitManager)({
                createWorktreeExplicit: () =>
                  Effect.succeed({
                    worktree: { path: "/repo/.wt/a", refName: "t3/a" },
                  }),
              }),
            ).pipe(Layer.provideMerge(NodeServices.layer)),
          ),
        );

        yield* Effect.gen(function* () {
          yield* workflow.pullCurrentBranchExplicit("/repo");
          yield* workflow.createWorktreeExplicit({
            cwd: "/repo",
            refName: "main",
            newRefName: "t3/a",
            path: null,
          });
          yield* workflow.fetchWorktreeBaseCommitExplicit({ cwd: "/repo", refName: "main" });
          yield* workflow
            .removeWorktreeExplicit({ cwd: "/repo", path: "/repo/.wt/a" })
            .pipe(Effect.ignore);
        }).pipe(Effect.withTracer(tracer));

        const spanNames = spans.map((span) => span.name);
        expect(spanNames).toContain("GitWorkflowService.pullCurrentBranch");
        expect(spanNames).toContain("GitWorkflowService.createWorktree");
        expect(spanNames).toContain("GitWorkflowService.fetchWorktreeBaseCommit");
        expect(spanNames).toContain("GitWorkflowService.removeWorktree");
        expect(spanNames.some((name) => name.endsWith("Explicit"))).toBe(false);
      }),
  );

  it.effect(
    "keeps executable-resolution defects outside GitVcsDriverCore's spawn-error mapper",
    () =>
      Effect.gen(function* () {
        const resolverBoom = new Error("synthetic-resolver-defect");
        const failingGitProcessLayer = Layer.succeed(
          GitProcess.GitProcess,
          GitProcess.GitProcess.of({
            prepare: () => Effect.die(resolverBoom),
            spawn: () => Effect.die(resolverBoom),
          }),
        );
        const driverLayer = GitVcsDriver.layer.pipe(
          Layer.provide(failingGitProcessLayer),
          Layer.provide(VcsProcess.layer),
          Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-git-defect-" })),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );

        const exit = yield* Effect.flatMap(GitVcsDriver.GitVcsDriver, (driver) =>
          driver.execute({
            operation: "test.resolverDefect",
            cwd: process.cwd(),
            args: ["status"],
          }),
        ).pipe(Effect.provide(driverLayer), Effect.exit);

        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Cause.hasDies(exit.cause)).toBe(true);
        }
      }),
  );

  it.effect(
    "prepare preserves inherited env when no env overlay is passed and keeps forceKillAfter independent of resolveExecutable",
    () =>
      Effect.gen(function* () {
        let seen: RawChildCommand | undefined;
        const spawner = makeMockSpawner((command) => {
          seen = command;
          return Effect.succeed(makeHandle({ stdout: "/repo\n" }));
        });
        const gitProcess = yield* GitProcess.make.pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        const prepared = yield* gitProcess.prepare({
          operation: "test.raw",
          executionClass: "automatic",
          checkout: "/repo",
          args: ["rev-parse", "--show-toplevel"],
          cwd: "/repo",
          forceKillAfter: "1 second",
          resolveExecutable: false,
        });
        yield* Effect.scoped(prepared.spawn());

        expect(seen?.command).toBe("git");
        expect(seen?.args).toEqual(["rev-parse", "--show-toplevel"]);
        expect(seen?.options.env).toBeUndefined();
        expect(seen?.options.extendEnv).toBeUndefined();
        expect(seen?.options.cwd).toBe("/repo");
        expect(seen?.options.forceKillAfter).toBe("1 second");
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
        const output = yield* ProcessRunner.runProcessWithSpawn(
          { command: "git", args: ["status"], cwd: "/repo" },
          (options) =>
            constructed.prepare({
              ...options,
              operation: "test.resolveOrMake",
              executionClass: "automatic",
              checkout: "/repo",
              resolveExecutable: false,
            }),
        );
        expect(output.stdout).toBe("fallback\n");

        const reused = yield* GitProcess.resolveOrMake.pipe(
          Effect.provideService(GitProcess.GitProcess, constructed),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        expect(reused).toBe(constructed);
      }),
  );

  it.effect(
    "CLI checkout discovery emits ProcessRunner.make when resolving a project from a sibling worktree",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const parent = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-span-" }),
        );
        const root = `${parent}/repo`;
        const worktree = `${parent}/repo-wt`;
        yield* fs.makeDirectory(root, { recursive: true });
        yield* fs.makeDirectory(worktree, { recursive: true });
        const { spans, tracer } = makeSpanRecorder();
        const spawner = makeMockSpawner(() =>
          Effect.succeed(makeHandle({ stdout: `worktree ${worktree}\0\0worktree ${root}\0\0` })),
        );

        const project = yield* ThreadCli.resolveProject(
          {
            call: () =>
              Effect.succeed({
                projects: [
                  {
                    id: ProjectId.make("proj-cli-span"),
                    title: "Demo",
                    workspaceRoot: root,
                  },
                ],
                nextCursor: null,
              }),
          } as unknown as ThreadCli.ThreadTools,
          worktree,
        ).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.withTracer(tracer),
        );

        expect(project.id).toBe(ProjectId.make("proj-cli-span"));
        expect(spans.filter((span) => span.name === "ProcessRunner.make")).toHaveLength(1);
        expect(
          spans.some(
            (span) =>
              span.name === "processRunner.runProcessCore" &&
              span.attributes["process.command"] === "git",
          ),
        ).toBe(true);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "keeps synchronous throws directly from spawner.spawn as defects in GitVcsDriverCore while typing defects inside the returned Effect",
    () =>
      Effect.gen(function* () {
        const directBoom = new Error("sync-spawner-throw-r1");
        const directSpawnerLayer = Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() => {
            throw directBoom;
          }),
        );
        const directGitLayer = GitProcess.layer.pipe(Layer.provide(directSpawnerLayer));
        const directDriverLayer = GitVcsDriver.layer.pipe(
          Layer.provide(directGitLayer),
          Layer.provide(
            VcsProcess.layer.pipe(Layer.provide(directGitLayer), Layer.provide(directSpawnerLayer)),
          ),
          Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-git-sync-throw-" })),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );

        const directExit = yield* Effect.flatMap(GitVcsDriver.GitVcsDriver, (driver) =>
          driver.execute({
            operation: "test.syncSpawnerThrow",
            cwd: process.cwd(),
            args: ["status"],
          }),
        ).pipe(Effect.provide(directDriverLayer), Effect.exit);

        expect(Exit.isFailure(directExit)).toBe(true);
        if (Exit.isFailure(directExit)) {
          expect(Cause.hasDies(directExit.cause)).toBe(true);
          expect(Cause.squash(directExit.cause)).toBe(directBoom);
        }

        // A throw raised when running the returned Effect (like Node's ENOTDIR/E2BIG inside Effect.callback)
        // still reaches GitVcsDriverCore's catchDefect mapper and becomes a typed GitCommandError.
        const inEffectBoom = new Error("spawn git E2BIG");
        const inEffectSpawnerLayer = Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.callback<never, never>(() => {
              throw inEffectBoom;
            }),
          ),
        );
        const inEffectGitLayer = GitProcess.layer.pipe(Layer.provide(inEffectSpawnerLayer));
        const inEffectDriverLayer = GitVcsDriver.layer.pipe(
          Layer.provide(inEffectGitLayer),
          Layer.provide(
            VcsProcess.layer.pipe(
              Layer.provide(inEffectGitLayer),
              Layer.provide(inEffectSpawnerLayer),
            ),
          ),
          Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-git-effect-throw-" })),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );

        const typedError = yield* Effect.flatMap(GitVcsDriver.GitVcsDriver, (driver) =>
          driver.execute({
            operation: "test.inEffectSpawnerThrow",
            cwd: process.cwd(),
            args: ["status"],
          }),
        ).pipe(Effect.provide(inEffectDriverLayer), Effect.flip);

        expect(typedError._tag).toBe("GitCommandError");
        expect(typedError.cause).toBe(inEffectBoom);
      }),
  );
});
