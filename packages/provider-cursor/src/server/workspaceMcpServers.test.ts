import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import type * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { PROBE_FORCE_KILL_AFTER } from "@t3tools/provider-core/server/snapshotProbe";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { cursorWorkspaceMcpServers } from "./workspaceMcpServers.ts";

const makeHandle = (input: {
  readonly code: number;
  readonly stdout?: Stream.Stream<Uint8Array, PlatformError.PlatformError>;
  readonly stderr?: Stream.Stream<Uint8Array, PlatformError.PlatformError>;
}) =>
  ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(42),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(input.code)),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: input.stdout ?? Stream.empty,
    stderr: input.stderr ?? Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });

const makeWorkspace = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "cursor-mcp-root-" }),
  );
  const home = path.join(root, "home");
  const repoRoot = path.join(root, "repo");
  const cwd = path.join(repoRoot, "packages", "app");
  yield* fs.makeDirectory(path.join(repoRoot, ".cursor"), { recursive: true });
  yield* fs.makeDirectory(path.join(cwd, ".cursor"), { recursive: true });
  yield* fs.makeDirectory(path.join(home, ".cursor"), { recursive: true });
  // Put an MCP config in both repoRoot and cwd with `${workspaceFolder}/server.mjs` so we can observe which root won.
  const configFor = (label: string) =>
    JSON.stringify({
      mcpServers: {
        probe: {
          command: "node",
          args: ["${workspaceFolder}/server.mjs", label],
        },
      },
    });
  yield* fs.writeFileString(path.join(repoRoot, ".cursor", "mcp.json"), configFor("repo"));
  yield* fs.writeFileString(path.join(cwd, ".cursor", "mcp.json"), configFor("cwd"));
  yield* fs.writeFileString(
    path.join(home, ".cursor", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        homeProbe: {
          command: "node",
          args: ["${workspaceFolder}/server.mjs"],
        },
      },
    }),
  );
  return { root, home, repoRoot, cwd };
});

describe("cursorWorkspaceMcpServers Git-root probe", () => {
  it.effect(
    "passes 1s forceKillAfter, imposes no 60s timeout, and emits snapshotProbe.spawnAndCollect span",
    () =>
      Effect.gen(function* () {
        const { home, repoRoot, cwd } = yield* makeWorkspace;
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const seen: Array<ProviderHost.ProviderHostGitSpawnInput> = [];
        const spans: Array<string> = [];
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (endTime, exit) => {
              spans.push(span.name);
              end(endTime, exit);
            };
            return span;
          },
        });

        const spawnGit: ProviderHost.ProviderHostSpawnGit = (input) => {
          seen.push(input);
          return Effect.succeed(
            makeHandle({
              code: 0,
              stdout: Stream.unwrap(
                Deferred.succeed(started, undefined).pipe(
                  Effect.andThen(Deferred.await(release)),
                  Effect.as(Stream.encodeText(Stream.make(`${repoRoot}\n`))),
                ),
              ),
            }),
          );
        };

        const fiber = yield* cursorWorkspaceMcpServers(cwd, {}, { spawnGit }).pipe(
          Effect.provideService(HostProcess.HomeDirectory, home),
          Effect.provideService(HostProcess.Environment, {}),
          Effect.withTracer(tracer),
          Effect.forkChild({ startImmediately: true }),
        );

        yield* Deferred.await(started);
        // Base snapshotProbe.spawnAndCollect has no 60s deadline of its own.
        yield* TestClock.adjust("65 seconds");
        yield* Deferred.succeed(release, undefined);

        const servers = yield* Fiber.join(fiber);
        expect(seen).toEqual([
          {
            operation: "cursorWorkspaceMcpServers.resolveGitTopLevel",
            checkout: cwd,
            args: ["rev-parse", "--show-toplevel"],
            cwd,
            forceKillAfter: PROBE_FORCE_KILL_AFTER,
          },
        ]);
        expect(spans).toContain("snapshotProbe.spawnAndCollect");
        expect(servers.probe).toMatchObject({
          args: [`${repoRoot}/server.mjs`, "repo"],
          cwd: repoRoot,
        });
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "preserves empty project root on exit 0 with blank stdout and falls back to cwd on non-zero exit or spawn error",
    () =>
      Effect.gen(function* () {
        const { home, cwd } = yield* makeWorkspace;

        // Exit 0 with blank stdout produces "" (matching base `root.value.stdout.trim()`).
        const blankServers = yield* cursorWorkspaceMcpServers(
          cwd,
          {},
          {
            spawnGit: () =>
              Effect.succeed(
                makeHandle({
                  code: 0,
                  stdout: Stream.encodeText(Stream.make("   \n")),
                }),
              ),
          },
        ).pipe(
          Effect.provideService(HostProcess.HomeDirectory, home),
          Effect.provideService(HostProcess.Environment, {}),
        );
        expect(blankServers.homeProbe).toMatchObject({ args: ["/server.mjs"], cwd: "" });

        // Non-zero exit falls back to cwd.
        const nonZeroServers = yield* cursorWorkspaceMcpServers(
          cwd,
          {},
          {
            spawnGit: () => Effect.succeed(makeHandle({ code: 128 })),
          },
        ).pipe(
          Effect.provideService(HostProcess.HomeDirectory, home),
          Effect.provideService(HostProcess.Environment, {}),
        );
        expect(nonZeroServers.probe).toMatchObject({ args: [`${cwd}/server.mjs`, "cwd"], cwd });

        // Spawn error falls back to cwd.
        const spawnErrorServers = yield* cursorWorkspaceMcpServers(
          cwd,
          {},
          {
            spawnGit: () =>
              Effect.fail(
                PlatformError.systemError({
                  _tag: "NotFound",
                  module: "ChildProcess",
                  method: "spawn",
                  syscall: "spawn git",
                }),
              ),
          },
        ).pipe(
          Effect.provideService(HostProcess.HomeDirectory, home),
          Effect.provideService(HostProcess.Environment, {}),
        );
        expect(spawnErrorServers.probe).toMatchObject({ args: [`${cwd}/server.mjs`, "cwd"], cwd });
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("drains both streams concurrently past 8 MiB before failing over to cwd", () =>
    Effect.gen(function* () {
      const { home, cwd } = yield* makeWorkspace;
      const stderrDrained = yield* Deferred.make<void>();
      const oversizedChunk = new Uint8Array(9 * 1024 * 1024);
      oversizedChunk.fill(65);

      const overflowServers = yield* cursorWorkspaceMcpServers(
        cwd,
        {},
        {
          spawnGit: () =>
            Effect.succeed(
              makeHandle({
                code: 0,
                stdout: Stream.make(oversizedChunk),
                stderr: Stream.unwrap(
                  Deferred.succeed(stderrDrained, undefined).pipe(
                    Effect.as(Stream.encodeText(Stream.make("warning\n"))),
                  ),
                ),
              }),
            ),
        },
      ).pipe(
        Effect.provideService(HostProcess.HomeDirectory, home),
        Effect.provideService(HostProcess.Environment, {}),
      );
      expect(yield* Deferred.isDone(stderrDrained)).toBe(true);
      expect(overflowServers.probe).toMatchObject({ args: [`${cwd}/server.mjs`, "cwd"], cwd });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "resolves repository root through the Git owner when host omits spawnGit but a spawner is present",
    () =>
      Effect.gen(function* () {
        const { home, repoRoot, cwd } = yield* makeWorkspace;
        const commands: Array<ChildProcess.StandardCommand> = [];
        const recordedSpans: Array<{
          readonly name: string;
          readonly attributes: ReadonlyMap<string, unknown>;
        }> = [];
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (endTime, exit) => {
              recordedSpans.push({ name: span.name, attributes: new Map(span.attributes) });
              end(endTime, exit);
            };
            return span;
          },
        });

        const noCallbackServers = yield* cursorWorkspaceMcpServers(cwd, {}).pipe(
          Effect.provide(TestProviderHost.layer({ cwd, spawnGit: undefined })),
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make((command) => {
              if (!ChildProcess.isStandardCommand(command)) {
                return Effect.die("expected standard command");
              }
              commands.push(command);
              return Effect.succeed(
                makeHandle({
                  code: 0,
                  stdout: Stream.encodeText(Stream.make(`${repoRoot}\n`)),
                }),
              );
            }),
          ),
          Effect.provideService(HostProcess.HomeDirectory, home),
          Effect.provideService(HostProcess.Environment, {}),
          Effect.withTracer(tracer),
        );

        expect(commands).toHaveLength(1);
        expect(commands[0]?.command).toBe("git");
        expect(commands[0]?.args).toEqual(["rev-parse", "--show-toplevel"]);
        expect(commands[0]?.options.cwd).toBe(cwd);
        expect(commands[0]?.options.forceKillAfter).toBe(PROBE_FORCE_KILL_AFTER);
        expect(noCallbackServers.probe).toMatchObject({
          args: [`${repoRoot}/server.mjs`, "repo"],
          cwd: repoRoot,
        });
        const probeSpan = recordedSpans.find(
          (span) => span.name === "snapshotProbe.spawnAndCollect",
        );
        expect(probeSpan?.attributes.get("git.execution_class")).toBe("automatic");
        expect(probeSpan?.attributes.get("git.operation")).toBe(
          "cursorWorkspaceMcpServers.resolveGitTopLevel",
        );
        expect(probeSpan?.attributes.get("git.checkout")).toBe(cwd);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
