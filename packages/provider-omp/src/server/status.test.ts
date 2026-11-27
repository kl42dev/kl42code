import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { OmpSettings } from "../settings.ts";
import { checkOmpProviderStatus } from "./status.ts";

it.effect("reports redacted stderr when the overall discovery deadline expires", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const spawner = ChildProcessSpawner.make((command) => {
      const version = ChildProcess.isStandardCommand(command) && command.args.includes("--version");
      return Effect.succeed(
        ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(999_999_999),
          exitCode: version ? Effect.succeed(ChildProcessSpawner.ExitCode(0)) : Effect.never,
          isRunning: Effect.succeed(!version),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout: version ? Stream.succeed(new TextEncoder().encode("18.18.3\n")) : Stream.never,
          stderr: version
            ? Stream.empty
            : Stream.succeed(
                new TextEncoder().encode(
                  "API_KEY=secret-value\nStill starting after 20s — phase: main > createAgentSession\n",
                ),
              ).pipe(Stream.tap(() => Deferred.succeed(started, undefined))),
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        }),
      );
    });
    const probing = yield* checkOmpProviderStatus(
      OmpSettings.make({ enabled: true, binaryPath: "omp", launchArgs: "", customModels: [] }),
      {},
    ).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.forkScoped,
    );
    yield* Deferred.await(started);
    yield* TestClock.adjust("30 seconds");
    const status = yield* Fiber.join(probing);
    assert.propertyVal(status, "skillsUnread", true);
    assert.include(status.message ?? "", "phase: main > createAgentSession");
    assert.notInclude(status.message ?? "", "secret-value");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
