import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import {
  collectSpawnedCommand,
  PROBE_FORCE_KILL_AFTER,
} from "@t3tools/provider-core/server/snapshotProbe";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ThreadCli from "../cli/thread.ts";
import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupService from "../project/ProjectSetupService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as WorktreeContainer from "../project/worktreeContainer.ts";
import * as ProviderHostLive from "../provider/ProviderHostLive.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ServerSourceControlHost from "../sourceControl/ServerSourceControlHost.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as GitProcess from "./GitProcess.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import * as VcsDriverRegistry from "./VcsDriverRegistry.ts";
import * as VcsProcess from "./VcsProcess.ts";

interface RawChildCommand {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly options: {
    readonly cwd?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly extendEnv?: boolean;
    readonly forceKillAfter?: unknown;
    readonly shell?: boolean;
    readonly detached?: boolean;
    readonly windowsHide?: boolean;
  };
}

interface RecordedSpawn {
  readonly executable: string;
  readonly args: ReadonlyArray<string>;
  readonly shell: boolean | undefined;
  readonly cwd: string | undefined;
  readonly extendEnv: boolean | undefined;
  readonly forceKillAfter: unknown;
  readonly detached: boolean | undefined;
  readonly windowsHide: boolean | undefined;
  readonly env: NodeJS.ProcessEnv | undefined;
  readonly gitConfigEntries: ReadonlyArray<readonly [string, string]>;
}

const REPO_SELECTOR_ENV_KEYS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
  "GIT_SUPER_PREFIX",
] as const;

const extractGitConfigEntries = (
  env: NodeJS.ProcessEnv | undefined,
): ReadonlyArray<readonly [string, string]> => {
  if (env === undefined) return [];
  const count = Number(env.GIT_CONFIG_COUNT ?? "0");
  if (!Number.isInteger(count) || count <= 0) return [];
  const entries: Array<readonly [string, string]> = [];
  for (let index = 0; index < count; index += 1) {
    const key = env[`GIT_CONFIG_KEY_${index}`];
    if (key === undefined) continue;
    entries.push([key, env[`GIT_CONFIG_VALUE_${index}`] ?? ""]);
  }
  return entries;
};

const toRecordedSpawn = (command: RawChildCommand): RecordedSpawn => ({
  executable: command.command,
  args: [...command.args],
  shell: command.options.shell,
  cwd: command.options.cwd,
  extendEnv: command.options.extendEnv,
  forceKillAfter: command.options.forceKillAfter,
  detached: command.options.detached,
  windowsHide: command.options.windowsHide,
  env: command.options.env === undefined ? undefined : { ...command.options.env },
  gitConfigEntries: extractGitConfigEntries(command.options.env),
});

const makeHandle = (input?: {
  readonly stdout?: string | Stream.Stream<Uint8Array>;
  readonly stderr?: string | Stream.Stream<Uint8Array>;
  readonly code?: number;
  readonly exitCode?: Effect.Effect<ChildProcessSpawner.ExitCode>;
}) => {
  const stdout =
    input?.stdout === undefined
      ? Stream.empty
      : typeof input.stdout === "string"
        ? Stream.encodeText(Stream.make(input.stdout))
        : input.stdout;
  const stderr =
    input?.stderr === undefined
      ? Stream.empty
      : typeof input.stderr === "string"
        ? Stream.encodeText(Stream.make(input.stderr))
        : input.stderr;
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: input?.exitCode ?? Effect.succeed(ChildProcessSpawner.ExitCode(input?.code ?? 0)),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout,
    stderr,
    all: Stream.merge(stdout, stderr),
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
};

const makeRecordingSpawner = (
  handler?: (
    command: RawChildCommand,
    recorded: RecordedSpawn,
  ) => Effect.Effect<ChildProcessSpawner.ChildProcessHandle>,
) => {
  const spawns: Array<RecordedSpawn> = [];
  const spawner = ChildProcessSpawner.make((raw) => {
    const command = raw as unknown as RawChildCommand;
    const recorded = toRecordedSpawn(command);
    spawns.push(recorded);
    return handler ? handler(command, recorded) : Effect.succeed(makeHandle());
  });
  return { spawns, spawner };
};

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

const assertRepoSelectorsCleared = (
  env: NodeJS.ProcessEnv | undefined,
  expectedUnsetKeys: ReadonlyArray<string> = [],
) => {
  expect(env).toBeDefined();
  for (const key of REPO_SELECTOR_ENV_KEYS) {
    expect(env![key]).toBeUndefined();
  }
  for (const key of expectedUnsetKeys) {
    expect(key in env!).toBe(true);
    expect(env![key]).toBeUndefined();
  }
};

/**
 * Repeatable spawn-option, collector, and span parity suite pinned against base
 * commit `10460d75b9` across all eight Git spawn routes (R1-R8).
 */
describe("GitProcess route parity against base 10460d75b9", () => {
  it.effect("R1 (GitVcsDriverCore.executeRaw) pins POSIX and Windows spawn options and spans", () =>
    Effect.gen(function* () {
      // POSIX check with inherited repo selectors present in ambient HostProcess.Environment
      const posix = makeRecordingSpawner(() => Effect.succeed(makeHandle({ stdout: "ok\n" })));
      const posixSpans = makeSpanRecorder();
      const posixSpawnerLayer = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        posix.spawner,
      );
      const posixEnvLayer = Layer.mergeAll(
        Layer.succeed(HostProcess.Platform, "darwin"),
        Layer.succeed(HostProcess.Environment, {
          PATH: "/usr/bin:/bin",
          GIT_DIR: "/ambient/.git",
          GIT_WORK_TREE: "/ambient",
          GIT_INDEX_FILE: "/ambient/index",
        }),
      );
      const posixGitLayer = GitProcess.layer.pipe(
        Layer.provide(posixSpawnerLayer),
        Layer.provide(posixEnvLayer),
      );
      const posixVcsLayer = VcsProcess.layer.pipe(
        Layer.provide(posixGitLayer),
        Layer.provide(posixSpawnerLayer),
        Layer.provide(posixEnvLayer),
      );
      const posixDriverLayer = GitVcsDriver.layer.pipe(
        Layer.provide(posixGitLayer),
        Layer.provide(posixVcsLayer),
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-parity-r1-posix-" })),
        Layer.provide(posixEnvLayer),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );

      yield* Effect.flatMap(GitVcsDriver.GitVcsDriver, (driver) =>
        driver.execute({
          operation: "parity.r1.posix",
          cwd: "/repo/r1",
          args: ["status", "--short"],
        }),
      ).pipe(
        Effect.provide(Layer.mergeAll(posixDriverLayer, posixEnvLayer)),
        Effect.withTracer(posixSpans.tracer),
      );

      expect(posix.spawns).toHaveLength(1);
      const r1Posix = posix.spawns[0]!;
      expect(GitProcess.isGitExecutable(r1Posix.executable)).toBe(true);
      expect(r1Posix.args).toEqual(["status", "--short"]);
      expect(r1Posix.shell).toBeUndefined();
      expect(r1Posix.cwd).toBe("/repo/r1");
      expect(r1Posix.forceKillAfter).toBe("1 second");
      expect(r1Posix.detached).toBeUndefined();
      expect(r1Posix.windowsHide).toBeUndefined();
      expect(r1Posix.env?.GIT_OPTIONAL_LOCKS).toBe("0");
      expect(r1Posix.env?.LANGUAGE).toBeUndefined();
      assertRepoSelectorsCleared(r1Posix.env, ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]);
      expect(r1Posix.gitConfigEntries).toEqual([["safe.bareRepository", "explicit"]]);
      expect(
        posixSpans.spans.some(
          (span) =>
            span.name === "runGitCommand" && span.attributes["git.execution_class"] === "automatic",
        ),
      ).toBe(true);
      expect(posixSpans.spans.some((span) => span.name.startsWith("GitProcess."))).toBe(false);

      // Windows check: core.longpaths=true and detached/windowsHide flags match base 10460d75b9
      const win = makeRecordingSpawner(() => Effect.succeed(makeHandle({ stdout: "ok\n" })));
      const winSpawnerLayer = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, win.spawner);
      const winEnvLayer = Layer.mergeAll(
        Layer.succeed(HostProcess.Platform, "win32"),
        Layer.succeed(
          SpawnExecutableResolution,
          () => "C:\\Program Files\\Git\\mingw64\\bin\\git.exe",
        ),
        Layer.succeed(HostProcess.Environment, {
          PATH: "C:\\Program Files\\Git\\mingw64\\bin",
          PATHEXT: ".EXE;.CMD;.BAT",
          GIT_DIR: "C:\\ambient\\.git",
        }),
      );
      const winGitLayer = GitProcess.layer.pipe(
        Layer.provide(winSpawnerLayer),
        Layer.provide(winEnvLayer),
      );
      const winVcsLayer = VcsProcess.layer.pipe(
        Layer.provide(winGitLayer),
        Layer.provide(winSpawnerLayer),
        Layer.provide(winEnvLayer),
      );
      const winDriverLayer = GitVcsDriver.layer.pipe(
        Layer.provide(winGitLayer),
        Layer.provide(winVcsLayer),
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-parity-r1-win-" })),
        Layer.provide(winEnvLayer),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );

      yield* Effect.flatMap(GitVcsDriver.GitVcsDriver, (driver) =>
        driver.execute({
          operation: "parity.r1.win32",
          cwd: "C:\\repo\\r1",
          args: ["rev-parse", "--show-toplevel"],
        }),
      ).pipe(Effect.provide(Layer.mergeAll(winDriverLayer, winEnvLayer)));

      expect(win.spawns).toHaveLength(1);
      const r1Win = win.spawns[0]!;
      expect(r1Win.executable).toBe("C:\\Program Files\\Git\\mingw64\\bin\\git.exe");
      expect(r1Win.forceKillAfter).toBe("1 second");
      expect(r1Win.detached).toBe(true);
      expect(r1Win.windowsHide).toBe(true);
      expect(r1Win.env?.GIT_OPTIONAL_LOCKS).toBe("0");
      expect(r1Win.gitConfigEntries).toEqual([
        ["safe.bareRepository", "explicit"],
        ["core.longpaths", "true"],
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "R2 (VcsProcess.runGit) and R3 (ServerSourceControlHost.git) pin base env, limits, kill policy, and spans",
    () =>
      Effect.gen(function* () {
        const { spawns, spawner } = makeRecordingSpawner(() =>
          Effect.succeed(makeHandle({ stdout: "origin\thttps://example.test/repo.git (fetch)\n" })),
        );
        const { spans, tracer } = makeSpanRecorder();
        const spawnerLayer = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner);
        const gitLayer = GitProcess.layer.pipe(Layer.provide(spawnerLayer));
        const vcsLayer = VcsProcess.layer.pipe(
          Layer.provide(gitLayer),
          Layer.provide(spawnerLayer),
        );
        const serverSettingsLayer = ServerSettings.layerTest();
        const serverConfigLayer = ServerConfig.layerTest(process.cwd(), {
          prefix: "t3-parity-r3-",
        });
        const driverLayer = GitVcsDriver.layer.pipe(
          Layer.provide(gitLayer),
          Layer.provide(vcsLayer),
          Layer.provide(serverConfigLayer),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const hostLayer = ServerSourceControlHost.layer.pipe(
          Layer.provide(serverSettingsLayer),
          Layer.provide(vcsLayer),
          Layer.provide(driverLayer),
          Layer.provide(
            Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
              resolve: () => Effect.die("unused"),
            }),
          ),
          Layer.provide(Layer.mock(ServerSecretStore.ServerSecretStore)({})),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );

        yield* Effect.gen(function* () {
          const vcs = yield* VcsProcess.VcsProcess;
          const host = yield* SourceControlHost.SourceControlHost;

          // R2 direct
          yield* vcs.runGit({
            operation: "parity.r2",
            executionClass: "automatic",
            checkout: "/repo/r2",
            cwd: "/repo/r2",
            args: ["remote", "-v"],
          });

          // R3 via ServerSourceControlHost (explicit branch)
          yield* host.git.runExplicitProcess({
            operation: "parity.r3",
            cwd: "/repo/r3",
            args: ["fetch", "origin"],
          });
        }).pipe(Effect.provide(Layer.mergeAll(vcsLayer, hostLayer)), Effect.withTracer(tracer));

        expect(spawns).toHaveLength(2);
        for (const [index, expectedCwd, expectedArgs] of [
          [0, "/repo/r2", ["remote", "-v"]],
          [1, "/repo/r3", ["fetch", "origin"]],
        ] as const) {
          const spawn = spawns[index]!;
          expect(GitProcess.isGitExecutable(spawn.executable)).toBe(true);
          expect(spawn.args).toEqual(expectedArgs);
          expect(spawn.cwd).toBe(expectedCwd);
          expect(spawn.extendEnv).toBe(true);
          expect(spawn.forceKillAfter).toBe("1 second");
          expect(spawn.env?.LANGUAGE).toBe("C");
          expect(spawn.env?.GIT_OPTIONAL_LOCKS).toBeUndefined();
          assertRepoSelectorsCleared(spawn.env);
          expect(spawn.gitConfigEntries).toEqual([["safe.bareRepository", "explicit"]]);
        }

        const coreSpans = spans.filter((span) => span.name === "processRunner.runProcessCore");
        expect(coreSpans).toHaveLength(2);
        expect(coreSpans[0]?.attributes).toMatchObject({
          "process.command": "git",
          "git.execution_class": "automatic",
          "git.operation": "parity.r2",
        });
        expect(coreSpans[1]?.attributes).toMatchObject({
          "process.command": "git",
          "git.execution_class": "explicit",
          "git.operation": "parity.r3",
        });
        expect(spans.filter((span) => span.name === "VcsProcess.run")).toHaveLength(2);
        expect(spans.filter((span) => span.name === "VcsProcess.spawn")).toHaveLength(2);
        expect(spans.some((span) => span.name.startsWith("GitProcess."))).toBe(false);
      }),
  );

  it.effect(
    "R4 (worktreeContainer) and R5 (RepositoryIdentityResolver) pin base ProcessRunner options and timedOutResult policy",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
        // A gitfile pointing inside the folder triggers worktreeContainer's Git probes.
        yield* fs.makeDirectory(`${root}/.bare`, { recursive: true });
        yield* fs.writeFileString(`${root}/.git`, "gitdir: ./.bare\n");
        const r4Started = yield* Deferred.make<void>();
        const { spawns, spawner } = makeRecordingSpawner((command) => {
          if (command.args.includes("--is-bare-repository")) {
            return Deferred.succeed(r4Started, undefined).pipe(
              Effect.as(makeHandle({ exitCode: Effect.never })),
            );
          }
          if (command.args.includes("--show-toplevel")) {
            return Effect.succeed(makeHandle({ stdout: `${root}\n` }));
          }
          if (command.args.includes("remote")) {
            return Effect.succeed(
              makeHandle({ stdout: "origin\thttps://github.com/acme/demo.git (fetch)\n" }),
            );
          }
          return Effect.succeed(makeHandle({ code: 1 }));
        });
        const { spans, tracer } = makeSpanRecorder();
        const spawnerLayer = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner);
        const gitLayer = GitProcess.layer.pipe(Layer.provide(spawnerLayer));
        const sharedLayer = Layer.mergeAll(
          gitLayer,
          spawnerLayer,
          ProcessRunner.layer.pipe(Layer.provide(spawnerLayer)),
          NodeServices.layer,
        );

        // R4: verify timedOutResult at 60 s (ProcessRunner default) + spawn options
        const r4Result = yield* Effect.gen(function* () {
          const isWorktreeContainer = yield* WorktreeContainer.makeIsWorktreeContainer;
          const fiber = yield* isWorktreeContainer(root).pipe(
            Effect.forkChild({ startImmediately: true }),
          );
          yield* Deferred.await(r4Started);
          yield* TestClock.adjust("61 seconds");
          return yield* Fiber.join(fiber);
        }).pipe(Effect.provide(sharedLayer), Effect.withTracer(tracer));
        expect(r4Result).toBe(false);

        const r4Spawn = spawns[0]!;
        expect(GitProcess.isGitExecutable(r4Spawn.executable)).toBe(true);
        expect(r4Spawn.args).toEqual(["-C", root, "rev-parse", "--is-bare-repository"]);
        expect(r4Spawn.cwd).toBeUndefined();
        expect(r4Spawn.extendEnv).toBe(true);
        expect(r4Spawn.forceKillAfter).toBe("1 second");
        expect(r4Spawn.env?.LANGUAGE).toBeUndefined();
        expect(r4Spawn.env?.GIT_OPTIONAL_LOCKS).toBeUndefined();
        assertRepoSelectorsCleared(r4Spawn.env);
        expect(r4Spawn.gitConfigEntries).toEqual([["safe.bareRepository", "explicit"]]);

        // R5: RepositoryIdentityResolver
        const r5StartIndex = spawns.length;
        const identity = yield* Effect.flatMap(RepositoryIdentityResolver.make(), (resolver) =>
          resolver.resolve(root),
        ).pipe(Effect.provide(sharedLayer), Effect.withTracer(tracer));
        expect(identity?.canonicalKey).toBe("github.com/acme/demo");

        const r5Spawns = spawns.slice(r5StartIndex);
        expect(r5Spawns.length).toBeGreaterThanOrEqual(2);
        expect(r5Spawns[0]?.args).toEqual(["-C", root, "rev-parse", "--show-toplevel"]);
        for (const spawn of r5Spawns) {
          expect(GitProcess.isGitExecutable(spawn.executable)).toBe(true);
          expect(spawn.cwd).toBeUndefined();
          expect(spawn.extendEnv).toBe(true);
          expect(spawn.forceKillAfter).toBe("1 second");
          expect(spawn.env?.LANGUAGE).toBeUndefined();
          assertRepoSelectorsCleared(spawn.env);
          expect(spawn.gitConfigEntries).toEqual([["safe.bareRepository", "explicit"]]);
        }

        const coreSpans = spans.filter((span) => span.name === "processRunner.runProcessCore");
        expect(coreSpans.length).toBe(spawns.length);
        expect(
          coreSpans.every(
            (span) =>
              span.attributes["process.command"] === "git" &&
              span.attributes["git.execution_class"] === "automatic",
          ),
        ).toBe(true);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("R6 (cli/thread.ts listGitCheckouts) pins inherited env and cwd spawn options", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const worktree = `${root}-wt`;
      yield* fs.makeDirectory(worktree, { recursive: true });
      const { spawns, spawner } = makeRecordingSpawner(() =>
        Effect.succeed(makeHandle({ stdout: `worktree ${worktree}\0\0worktree ${root}\0\0` })),
      );
      const { spans, tracer } = makeSpanRecorder();
      const spawnerLayer = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner);
      const gitLayer = GitProcess.layer.pipe(Layer.provide(spawnerLayer));

      const project = yield* ThreadCli.resolveProject(
        {
          call: () =>
            Effect.succeed({
              projects: [
                {
                  id: ProjectId.make("proj-1"),
                  title: "Demo",
                  workspaceRoot: root,
                },
              ],
              nextCursor: null,
            }),
        } as unknown as ThreadCli.ThreadTools,
        worktree,
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            gitLayer,
            spawnerLayer,
            ProcessRunner.layer.pipe(Layer.provide(spawnerLayer)),
            NodeServices.layer,
          ),
        ),
        Effect.withTracer(tracer),
      );

      expect(project.id).toBe(ProjectId.make("proj-1"));
      expect(spawns).toHaveLength(1);
      const r6 = spawns[0]!;
      expect(GitProcess.isGitExecutable(r6.executable)).toBe(true);
      expect(r6.args).toEqual(["worktree", "list", "--porcelain", "-z"]);
      expect(r6.cwd).toBe(worktree);
      expect(r6.extendEnv).toBeUndefined();
      expect(r6.env).toBeUndefined();
      expect(r6.forceKillAfter).toBe("1 second");
      expect(
        spans.some(
          (span) =>
            span.name === "processRunner.runProcessCore" &&
            span.attributes["process.command"] === "git" &&
            span.attributes["git.execution_class"] === "automatic",
        ),
      ).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "R7 (ProjectSetupService) pins literal git, pure inherited env, no forceKillAfter/timeout, and stdout-only collector",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
        yield* fs.makeDirectory(`${root}/.git`, { recursive: true });
        yield* fs.writeFileString(`${root}/package.json`, '{"packageManager":"npm@10.0.0"}');
        yield* fs.writeFileString(`${root}/package-lock.json`, "{}");

        const { spawns, spawner } = makeRecordingSpawner((command) => {
          if (command.args[0] === "rev-parse") {
            return Effect.succeed(makeHandle({ stdout: `${root}/.git\n${root}\n`, code: 1 }));
          }
          return Effect.succeed(makeHandle({ stdout: ".gitignore:1:.wt/\t.wt/\n", code: 0 }));
        });
        const { spans, tracer } = makeSpanRecorder();
        const spawnerLayer = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner);
        const gitLayer = GitProcess.layer.pipe(Layer.provide(spawnerLayer));

        const setupLayer = ProjectSetupService.layer.pipe(
          Layer.provide(
            Layer.mock(ProjectService.ProjectService)({
              getById: () =>
                Effect.succeedSome({
                  id: ProjectId.make("parity-r7"),
                  title: "Fixture",
                  workspaceRoot: root,
                  scripts: [],
                  defaultModelSelection: null,
                  createdAt: "2026-01-01T00:00:00Z",
                  updatedAt: "2026-01-01T00:00:00Z",
                  deletedAt: null,
                }),
            }),
          ),
          Layer.provide(gitLayer),
          Layer.provide(spawnerLayer),
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(
            Layer.mock(TextGeneration.TextGeneration)({
              listProjectSetupProviders: () => Effect.succeed([]),
            }),
          ),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );

        yield* Effect.gen(function* () {
          const setup = yield* ProjectSetupService.ProjectSetupService;
          const inventory = yield* setup.inspect({ projectId: ProjectId.make("parity-r7") });
          yield* setup.preview({
            projectId: ProjectId.make("parity-r7"),
            inventoryRevision: inventory.inventoryRevision,
            command: "npm ci",
            envFiles: [],
            activation: "repositoryOnly",
            worktreesDirectory: ".wt",
          });
        }).pipe(Effect.provide(setupLayer), Effect.withTracer(tracer));

        expect(spawns).toHaveLength(2);
        for (const spawn of spawns) {
          expect(spawn.executable).toBe("git");
          expect(spawn.cwd).toBe(root);
          expect(spawn.env).toBeUndefined();
          expect(spawn.extendEnv).toBeUndefined();
          expect(spawn.forceKillAfter).toBeUndefined();
          expect(spawn.shell).toBeUndefined();
        }
        expect(spawns[0]?.args).toEqual([
          "rev-parse",
          "--path-format=absolute",
          "--git-common-dir",
          "--show-toplevel",
        ]);
        expect(spawns[1]?.args).toEqual(["check-ignore", "--verbose", "--no-index", "--", ".wt/"]);
        expect(
          spans.some(
            (span) =>
              span.name === "ProjectSetupService.preview" &&
              span.attributes["git.execution_class"] === "automatic",
          ),
        ).toBe(true);
        expect(spans.some((span) => span.name.startsWith("GitProcess."))).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "R8 (ProviderHostLive.spawnGit + snapshotProbe collector) pins literal git, 1 s forceKillAfter, pure inherited env, and snapshotProbe.spawnAndCollect span",
    () =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const { spawns, spawner } = makeRecordingSpawner(() =>
          Deferred.succeed(started, undefined).pipe(
            Effect.as(
              makeHandle({
                stdout: Stream.unwrap(
                  Deferred.await(release).pipe(
                    Effect.as(Stream.encodeText(Stream.make("/repo/r8\n"))),
                  ),
                ),
                exitCode: Deferred.await(release).pipe(Effect.as(ChildProcessSpawner.ExitCode(0))),
              }),
            ),
          ),
        );
        const { spans, tracer } = makeSpanRecorder();
        const spawnerLayer = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner);
        const gitLayer = GitProcess.layer.pipe(Layer.provide(spawnerLayer));
        const hostLayer = ProviderHostLive.layer.pipe(
          Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-parity-r8-" })),
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(Layer.mock(BackgroundPolicy.BackgroundPolicy)({})),
          Layer.provide(Layer.mock(ServerSecretStore.ServerSecretStore)({})),
          Layer.provide(gitLayer),
          Layer.provide(spawnerLayer),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );

        const result = yield* Effect.gen(function* () {
          const host = yield* ProviderHost.ProviderHost;
          expect(host.spawnGit).toBeDefined();
          const fiber = yield* collectSpawnedCommand(
            "git",
            host.spawnGit!({
              operation: "cursor.workspaceMcp.gitTopLevel",
              checkout: "/repo/r8",
              args: ["rev-parse", "--show-toplevel"],
              cwd: "/repo/r8",
              forceKillAfter: PROBE_FORCE_KILL_AFTER,
            }),
          ).pipe(Effect.forkChild({ startImmediately: true }));
          yield* Deferred.await(started);
          // Base snapshotProbe has no 60 s timeout of its own.
          yield* TestClock.adjust("65 seconds");
          yield* Deferred.succeed(release, undefined);
          return yield* Fiber.join(fiber);
        }).pipe(Effect.provide(hostLayer), Effect.withTracer(tracer));

        expect(result).toEqual({ stdout: "/repo/r8\n", stderr: "", code: 0 });
        expect(spawns).toHaveLength(1);
        const r8 = spawns[0]!;
        expect(r8.executable).toBe("git");
        expect(r8.args).toEqual(["rev-parse", "--show-toplevel"]);
        expect(r8.cwd).toBe("/repo/r8");
        expect(r8.env).toBeUndefined();
        expect(r8.extendEnv).toBeUndefined();
        expect(r8.shell).toBeUndefined();
        expect(r8.forceKillAfter).toBe("1 second");
        expect(
          spans.some(
            (span) =>
              span.name === "snapshotProbe.spawnAndCollect" &&
              span.attributes["git.execution_class"] === "automatic",
          ),
        ).toBe(true);
        expect(spans.some((span) => span.name.startsWith("GitProcess."))).toBe(false);

        // Verify base 8 MiB stream cap in snapshotProbe collector fails cleanly on overflow
        const overflow = makeRecordingSpawner(() =>
          Effect.succeed(
            makeHandle({
              stdout: Stream.make(new Uint8Array(8 * 1024 * 1024 + 1)),
            }),
          ),
        );
        const overflowHostLayer = ProviderHostLive.layer.pipe(
          Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-parity-r8-cap-" })),
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(Layer.mock(BackgroundPolicy.BackgroundPolicy)({})),
          Layer.provide(Layer.mock(ServerSecretStore.ServerSecretStore)({})),
          Layer.provide(
            GitProcess.layer.pipe(
              Layer.provide(
                Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, overflow.spawner),
              ),
            ),
          ),
          Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, overflow.spawner)),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const overflowExit = yield* Effect.flatMap(ProviderHost.ProviderHost, (host) =>
          collectSpawnedCommand(
            "git",
            host.spawnGit!({
              operation: "cursor.workspaceMcp.gitTopLevel",
              checkout: "/repo/r8",
              args: ["rev-parse", "--show-toplevel"],
              cwd: "/repo/r8",
              forceKillAfter: PROBE_FORCE_KILL_AFTER,
            }),
          ),
        ).pipe(Effect.provide(overflowHostLayer), Effect.exit);
        expect(Exit.isFailure(overflowExit)).toBe(true);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
