// @effect-diagnostics nodeBuiltinImport:off -- Exercises the standalone bootstrap in an installed layout.
import * as NodeChildProcess from "node:child_process";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { build } from "vite-plus/pack";
import type { TestContext } from "vite-plus/test";

import {
  isExternalCliDependency,
  shouldBundleCliDependency,
} from "../../../scripts/lib/cli-external-packages.ts";
import { acquireLayoutLocks } from "./auth/SecretStoreLock.ts";
import { runSecretStoreTransition } from "./auth/SecretStoreMigration.ts";
import {
  acquireIsolatedHomeFixture,
  buildSanitizedChildEnv,
} from "./auth/secretStoreIsolation.testkit.ts";
import { SERVICE_LAUNCHER_PROTOCOL } from "./cloud/serviceProtocol.ts";
import { makeWsServiceLauncher } from "./cloud/wsServiceLauncher.ts";
import { writeServiceState } from "./serviceLauncher.ts";

const collect = <E>(stream: Stream.Stream<Uint8Array, E>) =>
  stream.pipe(
    Stream.decodeText(),
    Stream.runCollect,
    Effect.map((chunks) => chunks.join("")),
  );

const requireSeaBuild = Effect.fn("test.requireSeaBuild")(function* (
  context: TestContext,
  root: string,
  env: NodeJS.ProcessEnv,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const probe = yield* spawner.spawn(
    ChildProcess.make(process.execPath, ["--build-sea", NodePath.join(root, "missing.json")], {
      cwd: root,
      env,
      extendEnv: false,
    }),
  );
  const stderr = yield* collect(probe.stderr);
  if (/Single executable application is disabled|bad option: --build-sea/.test(stderr)) {
    const reason = `This Node cannot build SEAs: ${stderr.trim()}`;
    process.stderr.write(`Skipping SEA regression: ${reason}\n`);
    return context.skip(reason);
  }
  assert.include(stderr, "Cannot read single executable configuration", stderr);
}, Effect.scoped);

it.live.runIf(HostProcess.Platform.defaultValue() !== "win32")(
  "runs CLI commands from the active runtime after installation, upgrade, and rollback",
  (context) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const root = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-launcher-cli-" }),
      );
      const run = (executable: string, args: ReadonlyArray<string>) =>
        Effect.gen(function* () {
          const child = yield* spawner.spawn(
            ChildProcess.make(executable, args, {
              cwd: root,
              env: buildSanitizedChildEnv({
                fixtureRoot: root,
                baseDir: NodePath.join(root, "other home"),
              }),
              extendEnv: false,
            }),
          );
          const [stdout, stderr, exitCode] = yield* Effect.all(
            [collect(child.stdout), collect(child.stderr), child.exitCode],
            { concurrency: "unbounded" },
          );
          return { stdout, stderr, exitCode: Number(exitCode) };
        }).pipe(Effect.scoped);
      yield* requireSeaBuild(
        context,
        root,
        buildSanitizedChildEnv({ fixtureRoot: root, baseDir: NodePath.join(root, "other home") }),
      );
      const launcherDir = NodePath.join(root, "runtime/launcher");
      const launcher = NodePath.join(launcherDir, "t3");
      const asset = NodePath.join(root, "binMain.mjs");
      yield* fs.writeFileString(
        asset,
        `import { createRequire } from "node:module";
import { basename, dirname } from "node:path";
createRequire(import.meta.url)("undici");
export function runCliCommand() {
  if (process.argv[2] === "--version") console.log("t3 v" + basename(dirname(process.execPath)));
  else {
    console.log(JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), home: process.env.T3CODE_HOME }));
    process.stderr.write("runtime stderr\\n");
    process.exitCode = 7;
  }
}
`,
      );
      yield* Effect.promise(() =>
        build({
          config: false,
          entry: [NodePath.join(import.meta.dirname, "bin.ts")],
          outDir: NodePath.join(root, "pack"),
          logLevel: "error",
          deps: {
            alwaysBundle: shouldBundleCliDependency,
            neverBundle: (id) => id === "./binMain.ts" || isExternalCliDependency(id),
            onlyBundle: false,
          },
          outputOptions: { codeSplitting: false },
          exe: {
            fileName: "t3",
            outDir: launcherDir,
            seaConfig: {
              useCodeCache: false,
              execArgv: ["--require-module"],
              assets: { "binMain.mjs": asset },
            },
          },
        }),
      );
      const undici = NodePath.dirname(
        NodeModule.createRequire(import.meta.url).resolve("undici/package.json"),
      );
      for (const version of ["1.0.0", "1.1.0"]) {
        const runtime = NodePath.join(root, "runtime/versions", version);
        yield* fs.makeDirectory(runtime, { recursive: true });
        yield* fs.copyFile(launcher, NodePath.join(runtime, "t3"));
        yield* fs.chmod(NodePath.join(runtime, "t3"), 0o755);
        yield* fs.copy(undici, NodePath.join(runtime, "node_modules/undici"));
        yield* fs.writeFileString(NodePath.join(runtime, ".install-complete"), version);
      }
      for (const [activeVersion, status] of [
        ["1.0.0", "pending"],
        ["1.1.0", "committed"],
        ["1.0.0", "rolled-back"],
      ] as const) {
        yield* fs.writeFileString(
          NodePath.join(root, "runtime/service-state.json"),
          JSON.stringify({
            protocol: 3,
            activeVersion,
            update: {
              id: "upgrade",
              fromVersion: "1.0.0",
              targetVersion: "1.1.0",
              status,
              ...(status === "pending" ? { dbPath: NodePath.join(root, "state.sqlite") } : {}),
            },
          }),
        );
        const direct = yield* run(NodePath.join(root, "runtime/versions", activeVersion, "t3"), [
          "--version",
        ]);
        assert.deepEqual(direct, { stdout: `t3 v${activeVersion}\n`, stderr: "", exitCode: 0 });
        assert.deepEqual(yield* run(launcher, ["--version"]), direct);
      }
      const args = ["pair", "--base-dir", NodePath.join(root, "other home"), "a b"];
      assert.deepEqual(yield* run(launcher, args), {
        stdout: `${JSON.stringify({ args, cwd: root, home: NodePath.join(root, "other home") })}\n`,
        stderr: "runtime stderr\n",
        exitCode: 7,
      });
      const link = NodePath.join(root, "t3");
      yield* fs.symlink(launcher, link);
      assert.deepEqual(yield* run(link, ["--version"]), {
        stdout: "t3 v1.0.0\n",
        stderr: "",
        exitCode: 0,
      });
      yield* fs.remove(NodePath.join(root, "runtime/versions/1.0.0/.install-complete"));
      const recovery = `Run '${NodePath.join(root, "runtime/versions/<version>/t3")}' service install --base-dir '${root}' (replace <version> with a complete installed version).`;
      const runtimeFailure = {
        stdout: "",
        stderr: `Selected t3@1.0.0 runtime is missing or incomplete. ${recovery}\n`,
        exitCode: 1,
      };
      assert.deepEqual(yield* run(launcher, ["--version"]), runtimeFailure);
      yield* fs.remove(NodePath.join(root, "runtime/versions/1.0.0"), { recursive: true });
      assert.deepEqual(yield* run(launcher, ["--version"]), runtimeFailure);
      const capableRuntime = NodePath.join(root, "runtime/versions/1.1.0/t3");
      const guard = ["__service-launcher", "--secret-store-capabilities"];
      const capabilities = ["secrets-store", "capabilities", "--json"];
      const platform = yield* HostProcess.Platform;
      const architecture = yield* HostProcess.Architecture;
      const hasSealedStore =
        ["darwin", "linux"].includes(platform) && ["arm64", "x64"].includes(architecture);
      for (const [command, realPath] of [
        [link, launcher],
        [capableRuntime, capableRuntime],
      ] as const) {
        assert.deepEqual(yield* run(command, guard), {
          stdout: `${JSON.stringify({ secretStoreGuard: 2, executablePath: realPath })}\n`,
          stderr: "",
          exitCode: 0,
        });
        assert.deepEqual(yield* run(command, capabilities), {
          stdout: `${JSON.stringify({ secretStoreReadVersions: hasSealedStore ? [1, 2] : [1] })}\n`,
          stderr: "",
          exitCode: 0,
        });
      }
      assert.isFalse(yield* fs.exists(NodePath.join(root, "other home")));
      const statePath = NodePath.join(root, "runtime/service-state.json");
      yield* fs.writeFileString(statePath, "{broken");
      assert.deepEqual(yield* run(launcher, ["--version"]), {
        stdout: "",
        stderr: `Service state at ${statePath} is invalid or unreadable. ${recovery}\n`,
        exitCode: 1,
      });
      yield* fs.remove(statePath);
      assert.deepEqual(yield* run(launcher, ["--version"]), {
        stdout: "",
        stderr: `Service state is missing at ${statePath}. ${recovery}\n`,
        exitCode: 1,
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live.runIf(HostProcess.Platform.defaultValue() === "darwin")(
  "starts a sealed home from the packed stable launcher without a native dependency",
  (context) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const fixture = yield* acquireIsolatedHomeFixture("t3-packed-sealed-", {
        createStateDir: true,
      });
      const { baseDir, stateDir, fixtureRoot } = fixture;
      yield* requireSeaBuild(context, fixtureRoot, fixture.childEnv());
      yield* Effect.promise(async () => {
        const lease = acquireLayoutLocks(stateDir, [], {
          mode: "exclusive",
          busyTimeoutMs: 0,
          createIfMissing: true,
        });
        try {
          await runSecretStoreTransition({ baseDir, stateDir, command: "upgrade", lease });
        } finally {
          lease.release();
        }
      });
      const version = "1.1.0";
      const runtimeDir = path.join(baseDir, "runtime", "versions", version);
      const executable = path.join(runtimeDir, "t3");
      const packDir = path.join(fixtureRoot, "pack");
      const asset = path.join(fixtureRoot, "binMain.mjs");
      yield* fs.makeDirectory(runtimeDir, { recursive: true });
      yield* fs.writeFileString(
        asset,
        `import { createRequire } from "node:module";
export function runCliCommand() {
  if (process.argv.includes("__service-preflight")) {
    console.log(JSON.stringify({ status: "ready", launcherProtocol: ${SERVICE_LAUNCHER_PROTOCOL}, version: "1.1.0" }));
    return;
  }
  createRequire(import.meta.url)("ffi-" + "rs");
  console.log("packed sealed runtime ready");
  process.exitCode = 79;
  process.send({ type: "secret-store-maintenance", reason: "record_corrupt" }, () => process.disconnect());
}
`,
      );
      yield* Effect.promise(() =>
        build({
          config: false,
          entry: [path.join(import.meta.dirname, "bin.ts")],
          outDir: packDir,
          logLevel: "error",
          deps: {
            alwaysBundle: shouldBundleCliDependency,
            neverBundle: (id) => id === "./binMain.ts" || isExternalCliDependency(id),
            onlyBundle: false,
          },
          outputOptions: { codeSplitting: false },
          exe: {
            fileName: "t3",
            outDir: runtimeDir,
            seaConfig: {
              useCodeCache: false,
              execArgv: ["--require-module"],
              assets: { "binMain.mjs": asset },
            },
          },
        }),
      );
      const require = NodeModule.createRequire(import.meta.url);
      const ffiManifest = require.resolve("ffi-rs/package.json");
      const nativePackage = `@yuuang/ffi-rs-darwin-${yield* HostProcess.Architecture}`;
      const nativeManifest = NodeModule.createRequire(ffiManifest).resolve(
        `${nativePackage}/package.json`,
      );
      yield* fs.makeDirectory(path.join(runtimeDir, "node_modules/@yuuang"), { recursive: true });
      yield* fs.copy(path.dirname(ffiManifest), path.join(runtimeDir, "node_modules/ffi-rs"));
      yield* fs.copy(
        path.dirname(nativeManifest),
        path.join(runtimeDir, "node_modules", nativePackage),
      );
      yield* fs.writeFileString(path.join(runtimeDir, ".install-complete"), version);
      yield* Effect.promise(() =>
        writeServiceState(path.join(baseDir, "runtime", "service-state.json"), {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: version,
        }),
      );
      const launcher = makeWsServiceLauncher({
        fs,
        path,
        platform: "darwin",
        baseDir,
        cliVersion: version,
        runtimeEntryPath: executable,
      });
      yield* launcher.install((file, contents) => fs.writeFileString(file, contents));
      assert.deepEqual((yield* fs.readDirectory(path.dirname(launcher.entryPath!))).toSorted(), [
        "t3",
        "version",
      ]);
      const { child, closed } = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const child = NodeChildProcess.spawn(
            launcher.entryPath!,
            ["__service-launcher", "--base-dir", baseDir],
            { cwd: fixtureRoot, env: fixture.childEnv(), stdio: ["ignore", "pipe", "pipe"] },
          );
          const closed = new Promise<string>((resolve) => {
            let output = "";
            child.on("error", (error) => (output += error.message));
            child.stdout.on("data", (chunk) => (output += String(chunk)));
            child.stderr.on("data", (chunk) => {
              output += String(chunk);
              if (output.includes("Parking without changing the database")) child.kill("SIGTERM");
            });
            child.on("close", () => resolve(output));
          });
          return { child, closed };
        }),
        ({ child, closed }) =>
          Effect.promise(async () => {
            if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
            await closed;
          }),
      );
      const output = yield* Effect.promise(() => closed);
      assert.isNotNull(child.pid);
      assert.include(output, "packed sealed runtime ready");
      const packed = yield* fs.readFile(launcher.entryPath!);
      assert.isFalse(Buffer.from(packed).includes("ffi-rs"), "packed launcher includes ffi-rs");
      assert.include(output, "parked for maintenance (record_corrupt)");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
