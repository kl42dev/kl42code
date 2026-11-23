import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { Command } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  encodeRuntimeManifest,
  IMAGE_WORKER_FILE,
  LINUX_LIBATOMIC_FILE,
  PHOTON_WASM_FILE,
  sha256,
} from "../../../packages/provider-pi-durable/runtime/format.ts";
import pin from "../../../packages/provider-pi-durable/runtime/pin.json" with { type: "json" };
import { cli } from "./cli.ts";

const runCli = Command.runWith(cli, { version: "0.0.0" });

const linuxRuntime = Effect.fn("test.linuxRuntime")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const elf = Buffer.alloc(20);
  elf.writeUInt32BE(0x7f454c46, 0);
  elf[4] = 2;
  elf[5] = 1;
  elf.writeUInt16LE(3, 16);
  elf.writeUInt16LE(62, 18);
  const files = [];
  for (const [file, bytes] of Object.entries({
    "bin/node": elf,
    "host.mjs": Buffer.from("export {};\n"),
    [IMAGE_WORKER_FILE]: Buffer.from("worker"),
    [PHOTON_WASM_FILE]: Buffer.from("wasm"),
    [LINUX_LIBATOMIC_FILE]: elf,
    [`${LINUX_LIBATOMIC_FILE}.LICENSE`]: Buffer.from("libatomic notice"),
    "licenses/Node.LICENSE": Buffer.from("Node notice"),
  })) {
    const destination = path.join(root, file);
    const executable = file === "bin/node";
    yield* fs.makeDirectory(path.dirname(destination), { recursive: true, mode: 0o755 });
    yield* fs.writeFile(destination, bytes, { mode: executable ? 0o755 : 0o644 });
    files.push({ path: file, bytes: bytes.length, sha256: sha256(bytes), executable });
  }
  const manifest = encodeRuntimeManifest({
    version: 1,
    target: "linux-x64",
    sourceCommit: "a".repeat(40),
    nodeVersion: pin.node,
    nodeInputSha256: sha256(elf),
    protocol: pin.protocol,
    libraries: Object.entries(pin.libraries).map(([name, version]) => ({
      name,
      version,
      snapshot: `${name}@${version}`,
      integrity: "fixture",
    })),
    files,
  });
  yield* fs.writeFile(path.join(root, "manifest.json"), manifest, { mode: 0o644 });
  return sha256(manifest);
});

it.layer(NodeServices.layer)("server package build", (it) => {
  it.effect.each([
    { target: "linux-x64", envTarget: "darwin-arm64", want: "bundle" },
    { target: undefined, envTarget: "linux-x64", want: "bundle" },
    { target: "darwin-arm64", envTarget: "linux-x64", want: "wrong-target" },
    { target: "darwin-x64", envTarget: "linux-x64", want: "omit" },
    { target: "linux-x64", envTarget: undefined, noRuntime: true, want: "omit" },
    {
      target: "linux-x64",
      envTarget: undefined,
      noRuntime: true,
      required: "1",
      want: "missing-resource",
    },
  ])(
    "plans $want for target $target with fallback $envTarget",
    ({ target, envTarget, noRuntime, required, want }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-build-target-" });
        const resource = noRuntime ? undefined : path.join(root, "input");
        const digest = resource === undefined ? "" : yield* linuxRuntime(resource);
        const dist = path.join(root, "apps/server/dist");
        const bundle = path.join(dist, "bin.mjs");
        yield* fs.makeDirectory(dist, { recursive: true });
        const bundler = ChildProcessSpawner.make((command) => {
          assert(ChildProcess.isStandardCommand(command));
          const embedded = command.options.env?.T3CODE_BUILD_PI_DURABLE_MANIFEST_SHA256 ?? "";
          assert(typeof embedded === "string");
          return fs.writeFileString(bundle, embedded).pipe(
            Effect.as(
              ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(1),
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
                isRunning: Effect.succeed(false),
                kill: () => Effect.void,
                unref: Effect.succeed(Effect.void),
                stdin: Sink.drain,
                stdout: Stream.empty,
                stderr: Stream.empty,
                all: Stream.empty,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
              }),
            ),
          );
        });
        const build = runCli(["build", ...(target === undefined ? [] : ["--target", target])]).pipe(
          Effect.provideService(Path.Path, { ...path, fromFileUrl: () => Effect.succeed(root) }),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, bundler),
          Effect.provideService(HostProcess.Platform, "darwin"),
          Effect.provideService(HostProcess.Architecture, "arm64"),
          Effect.provide(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({
                env: {
                  ...(resource === undefined
                    ? {}
                    : { T3CODE_BUILD_PI_DURABLE_RUNTIME_DIR: resource }),
                  ...(envTarget === undefined ? {} : { T3CODE_BUILD_PI_DURABLE_TARGET: envTarget }),
                  ...(required === undefined ? {} : { T3CODE_BUILD_REQUIRE_PI_DURABLE: required }),
                },
              }),
            ),
          ),
        );
        if (want === "wrong-target") {
          assert.match(String(yield* Effect.flip(build)), /Pi Durable build input: wrong-target/);
          assert.isFalse(yield* fs.exists(bundle));
          return;
        }
        if (want === "missing-resource") {
          assert.match(
            String(yield* Effect.flip(build)),
            /Set T3CODE_BUILD_PI_DURABLE_RUNTIME_DIR/,
          );
          assert.isFalse(yield* fs.exists(bundle));
          return;
        }
        yield* build;
        assert.equal(yield* fs.readFileString(bundle), want === "bundle" ? digest : "");
        assert.equal(
          yield* fs.exists(path.join(dist, "pi-durable/manifest.json")),
          want === "bundle",
        );
      }),
  );
});
