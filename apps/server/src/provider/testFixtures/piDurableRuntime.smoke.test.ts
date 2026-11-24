import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { makeRuntimeFixture } from "../../../../../scripts/pi-durable/test-runtime.ts";
import { pruneOldServer, verifyStagedMacSignatures } from "./piDurableRuntime.smoke.ts";

it.layer(NodeServices.layer)("packaged Pi Durable smoke", (it) => {
  it.effect.each([
    { team: "5X68L55TNU", flags: "0x10000(runtime)", valid: true },
    { team: "DIFFERENT1", flags: "0x10000(runtime)", valid: false },
    { team: "5X68L55TNU", flags: "0x0(none)", valid: false },
  ])("checks staged signatures with team $team and flags $flags", ({ team, flags, valid }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-stage-signature-" });
      const digest = yield* makeRuntimeFixture(root, "darwin-arm64", true);
      const spawner = ChildProcessSpawner.make((command) => {
        assert(ChildProcess.isStandardCommand(command));
        assert.equal(command.command, "/usr/bin/codesign");
        const stderr =
          command.args[0] === "-dvv"
            ? Stream.encodeText(
                Stream.make(`TeamIdentifier=${team}\nCodeDirectory flags=${flags}\n`),
              )
            : Stream.empty;
        return Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(1),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.empty,
            stderr,
            all: stderr,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          }),
        );
      });
      const verify = verifyStagedMacSignatures(root, digest).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      if (valid) yield* verify;
      else assert.propertyVal(yield* Effect.flip(verify), "step", "team-and-runtime");
    }),
  );

  it.effect("keeps a Linux server pin when the smoke fixture finds its live executable", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-prune-platform-" });
      const old = path.join(root, "runtime/versions/1.0.0");
      const sentinel = path.join(old, ".install-complete");
      yield* fs.makeDirectory(old, { recursive: true });
      yield* fs.writeFileString(sentinel, "1.0.0\n");
      yield* fs.utimes(sentinel, 1, 1);
      const removed = yield* pruneOldServer(
        root,
        path.join(root, "runtime/pi-durable/pin/bin/node"),
      ).pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          readDirectory: (directory, options) =>
            directory === "/proc" ? Effect.succeed(["123"]) : fs.readDirectory(directory, options),
          readLink: (file) =>
            file === "/proc/123/exe" ? Effect.succeed(path.join(old, "t3")) : fs.readLink(file),
        }),
      );
      assert.deepEqual(removed, []);
      assert.isTrue(yield* fs.exists(old));
    }),
  );
});
