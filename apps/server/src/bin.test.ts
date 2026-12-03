// @effect-diagnostics nodeBuiltinImport:off -- Exercises the standalone bootstrap in an installed layout.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "@effect/vitest";
import {
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION_TEXT,
  WS_METHODS,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { build } from "vite-plus/pack";
import type { TestContext } from "vite-plus/test";

import packageJson from "../package.json" with { type: "json" };
import {
  isExternalCliDependency,
  shouldBundleCliDependency,
} from "../../../scripts/lib/cli-external-packages.ts";
import { cliUndiciPlugin } from "../../../scripts/lib/cli-undici-plugin.ts";
import { acquireLayoutLocks, secretStoreLockPath } from "./auth/SecretStoreLock.ts";
import { runSecretStoreTransition } from "./auth/SecretStoreMigration.ts";
import {
  acquireIsolatedHomeFixture,
  buildSanitizedChildEnv,
} from "./auth/secretStoreIsolation.testkit.ts";
import { pinnedRuntimePaths } from "./cloud/pinnedRuntime.ts";
import { runStagedServicePreflight } from "./cloud/servicePreflight.ts";
import { SERVICE_LAUNCHER_PROTOCOL } from "./cloud/serviceProtocol.ts";
import { makeWsServiceLauncher } from "./cloud/wsServiceLauncher.ts";
import * as ProcessRunner from "./processRunner.ts";
import { writeServiceState } from "./serviceLauncher.ts";

const collect = <E>(stream: Stream.Stream<Uint8Array, E>) =>
  stream.pipe(
    Stream.decodeText(),
    Stream.runCollect,
    Effect.map((chunks) => chunks.join("")),
  );

function sealedStoreBytes(baseDir: string) {
  const stateDir = NodePath.join(baseDir, "userdata");
  const records = NodePath.join(stateDir, "secrets-v2");
  return new Map(
    [
      NodePath.join(baseDir, "private-keys", "server-secret-store-key.v1"),
      NodePath.join(stateDir, "secret-store-layout.json"),
      ...NodeFS.readdirSync(records).map((name) => NodePath.join(records, name)),
    ].map((file) => [file, NodeFS.readFileSync(file)] as const),
  );
}

const requestPackedSelfUpdate = Effect.fn("test.requestPackedSelfUpdate")(function* (
  origin: string,
  token: string,
  targetVersion: string,
) {
  const response = yield* HttpClient.post(`${origin}/api/auth/websocket-ticket/rpc`, {
    headers: { authorization: `Bearer ${token}` },
  });
  expect(response.status).toBe(200);
  const ticket = (yield* response.json) as { readonly ticket: string };
  const url = new URL("/ws", origin);
  url.protocol = "ws:";
  url.searchParams.set(ORCHESTRATION_PROTOCOL_QUERY_PARAM, ORCHESTRATION_PROTOCOL_VERSION_TEXT);
  url.searchParams.set("wsTicket", ticket.ticket);
  const socket = yield* Effect.acquireRelease(
    Effect.sync(() => new WebSocket(url)),
    (socket) => Effect.sync(() => socket.close()),
  );
  const reply = yield* Effect.promise(
    () =>
      new Promise<unknown>((resolve, reject) => {
        socket.addEventListener("error", () => reject(new Error("Fixture update socket failed.")), {
          once: true,
        });
        socket.addEventListener(
          "close",
          () => reject(new Error("Fixture update socket closed before its reply.")),
          { once: true },
        );
        socket.addEventListener("message", (event) => {
          const frame = JSON.parse(String(event.data));
          if (frame._tag === "Exit") resolve(frame.exit);
        });
        socket.addEventListener(
          "open",
          () =>
            socket.send(
              JSON.stringify({
                _tag: "Request",
                id: "sealed-update",
                tag: WS_METHODS.serverUpdateServer,
                payload: { targetVersion },
                headers: [],
              }),
            ),
          { once: true },
        );
      }),
  );
  expect(reply).toMatchObject({
    _tag: "Success",
    value: { targetVersion, method: "boot-service" },
  });
}, Effect.scoped);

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

it.live.runIf(HostProcess.Platform.defaultValue() === "darwin")(
  "starts legacy homes and installs and starts a sealed home with the real packed runtime",
  (context) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const runner = yield* ProcessRunner.ProcessRunner;
      const net = yield* NetService.NetService;
      const buildFixture = yield* acquireIsolatedHomeFixture("t3-packed-legacy-build-");
      const root = buildFixture.fixtureRoot;
      yield* requireSeaBuild(context, root, buildFixture.childEnv());

      const packOptions = {
        config: false as const,
        cwd: path.join(import.meta.dirname, ".."),
        logLevel: "error" as const,
        plugins: [cliUndiciPlugin()],
        alias: { "jsonc-parser": "jsonc-parser/lib/esm/main.js" },
        outputOptions: { codeSplitting: false },
        define: {
          __T3CODE_BUILD_CHANNEL__: '"dev"',
          __T3CODE_TELEMETRY_CHANNEL__: '"dev"',
          __T3CODE_PI_DURABLE_MANIFEST_SHA256__: '""',
          __T3CODE_BUILD_RELAY_URL__: '""',
          __T3CODE_BUILD_CLERK_PUBLISHABLE_KEY__: '""',
          __T3CODE_BUILD_CLERK_CLI_OAUTH_CLIENT_ID__: '""',
          __T3CODE_BUILD_RELAY_CLIENT_OTLP_TRACES_URL__: '""',
          __T3CODE_BUILD_RELAY_CLIENT_OTLP_TRACES_DATASET__: '""',
          __T3CODE_BUILD_RELAY_CLIENT_OTLP_TRACES_TOKEN__: '""',
        },
      };
      const pack = Effect.fn("test.packRuntime")(function* (root: string, version: string) {
        const assetDir = path.join(root, "asset");
        const exeDir = path.join(root, "exe");
        yield* Effect.promise(() =>
          build({
            ...packOptions,
            plugins: [
              ...packOptions.plugins,
              {
                name: "packed-test-runtime-version",
                load(id) {
                  if (id !== path.join(import.meta.dirname, "../package.json")) return;
                  return { code: JSON.stringify({ ...packageJson, version }), moduleType: "json" };
                },
              },
            ],
            entry: [path.join(import.meta.dirname, "binMain.ts")],
            outDir: assetDir,
            deps: {
              alwaysBundle: shouldBundleCliDependency,
              neverBundle: isExternalCliDependency,
              onlyBundle: false,
            },
          }),
        );
        yield* Effect.promise(() =>
          build({
            ...packOptions,
            plugins: [
              ...packOptions.plugins,
              {
                name: "packed-test-trial-interruption",
                load(id) {
                  if (
                    version === packageJson.version ||
                    id !== path.join(import.meta.dirname, "bin.ts")
                  )
                    return;
                  return `
import { DatabaseSync } from "node:sqlite";
const fixtureDatabase = process.env.T3_PACKED_TRIAL_DB;
const fixtureUpdate = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT ?? "{}").update;
if (process.argv[2] === "serve" && fixtureDatabase !== undefined &&
    fixtureUpdate?.status === "pending" && fixtureUpdate.dbPath === fixtureDatabase) {
  const db = new DatabaseSync(fixtureDatabase);
  db.exec("CREATE TABLE packed_trial_canary (id INTEGER);");
  db.close();
  process.exit(29);
}
${NodeFS.readFileSync(id, "utf8")}`;
                },
              },
            ],
            entry: [path.join(import.meta.dirname, "bin.ts")],
            outDir: path.join(root, "bootstrap"),
            deps: {
              alwaysBundle: shouldBundleCliDependency,
              neverBundle: (id) => id === "./binMain.ts" || isExternalCliDependency(id),
              onlyBundle: false,
            },
            exe: {
              fileName: "t3",
              outDir: exeDir,
              seaConfig: {
                useCodeCache: false,
                execArgv: ["--require-module"],
                assets: { "binMain.mjs": path.join(assetDir, "binMain.mjs") },
              },
            },
          }),
        );
        return path.join(exeDir, "t3");
      });
      const activeBinary = yield* pack(root, packageJson.version);
      const targetVersion = "0.1.12";
      const candidateBinary = yield* pack(path.join(root, "candidate"), targetVersion);

      for (const shape of [
        "plain",
        "linked",
        "sealed",
        "sealed-rollback",
        "sealed-local-update",
      ] as const) {
        yield* Effect.gen(function* () {
          const fixture = yield* acquireIsolatedHomeFixture(`t3-packed-legacy-${shape}-`, {
            createBaseDir: true,
          });
          const { baseDir, stateDir, fixtureRoot } = fixture;
          const sealed = shape !== "plain" && shape !== "linked";
          const rollback = shape === "sealed-rollback";
          const localUpdate = shape === "sealed-local-update";
          const physicalStateDir = shape === "linked" ? path.join(fixtureRoot, "state") : stateDir;
          yield* fs.makeDirectory(physicalStateDir);
          if (shape === "linked") yield* fs.symlink(physicalStateDir, stateDir);

          const version = packageJson.version;
          const runtime = pinnedRuntimePaths(path, baseDir, version, "darwin");
          yield* fs.makeDirectory(runtime.versionDir, { recursive: true });
          yield* fs.copyFile(activeBinary, runtime.entryPath);
          yield* fs.chmod(runtime.entryPath, 0o755);
          yield* fs.writeFileString(runtime.sentinelPath, version);
          yield* fs.symlink(
            path.join(import.meta.dirname, "../node_modules"),
            path.join(runtime.versionDir, "node_modules"),
          );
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
            runtimeEntryPath: runtime.entryPath,
          });
          yield* launcher.install((file, contents) => fs.writeFileString(file, contents));

          // Use a fixture login shell so PATH hydration cannot load a user profile or query launchd.
          const shell = path.join(fixtureRoot, "fixture-shell");
          yield* fs.writeFileString(
            shell,
            `#!/bin/sh\nprintf '%s\\n' '__T3CODE_ENV_PATH_START__' "$PATH" '__T3CODE_ENV_PATH_END__'\n`,
            { mode: 0o700 },
          );
          const port = yield* net.reserveLoopbackPort();
          const env = {
            HOME: fixture.homeDir,
            T3CODE_HOME: baseDir,
            XDG_CONFIG_HOME: fixture.xdgConfigHome,
            XDG_RUNTIME_DIR: fixture.xdgRuntimeDir,
            TMPDIR: fixture.tmpDir,
            PATH: fixtureRoot,
            SHELL: shell,
            NODE_DISABLE_COMPILE_CACHE: "1",
            T3CODE_HOST: "127.0.0.1",
            T3CODE_PORT: String(port),
            T3CODE_TAILSCALE_SERVE: "false",
            T3CODE_TELEMETRY_ENABLED: "false",
            ...(rollback ? { T3_PACKED_TRIAL_DB: path.join(stateDir, "statev2.sqlite") } : {}),
          };
          if (sealed) {
            const legacy = path.join(stateDir, "secrets");
            yield* fs.makeDirectory(legacy, { mode: 0o700 });
            yield* fs.writeFileString(path.join(legacy, "test.bin"), "packed fixture", {
              mode: 0o600,
            });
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
            const managerLog = path.join(fixtureRoot, "manager-log");
            yield* fs.writeFileString(
              path.join(fixtureRoot, "launchctl"),
              '#!/bin/sh\nprintf "%s\\n" "$1" >> "$T3_FIXTURE_MANAGER_LOG"\n',
              { mode: 0o700 },
            );
            const installed = yield* runner.run({
              command: runtime.entryPath,
              args: ["service", "install", "--base-dir", baseDir],
              env: { ...env, T3_FIXTURE_MANAGER_LOG: managerLog },
              extendEnv: false,
              cwd: fixtureRoot,
            });
            expect(installed.code).toBe(0);
            expect(yield* fs.readFileString(managerLog)).toContain("bootstrap\n");
            expect(yield* fs.readFileString(path.join(baseDir, "service.env"))).toContain(
              "T3CODE_LAN=false",
            );
            const candidate = pinnedRuntimePaths(path, baseDir, targetVersion, "darwin");
            yield* fs.makeDirectory(candidate.versionDir, { recursive: true });
            yield* fs.copyFile(candidateBinary, candidate.entryPath);
            yield* fs.chmod(candidate.entryPath, 0o755);
            yield* fs.symlink(
              path.join(import.meta.dirname, "../node_modules"),
              path.join(candidate.versionDir, "node_modules"),
            );
            yield* fs.writeFileString(candidate.sentinelPath, targetVersion);
            if (localUpdate) {
              const original = sealedStoreBytes(baseDir);
              const updated = yield* runner.run({
                command: runtime.entryPath,
                args: ["update", targetVersion, "--base-dir", baseDir, "--yes"],
                env: { ...env, T3_FIXTURE_MANAGER_LOG: managerLog },
                extendEnv: false,
                cwd: fixtureRoot,
              });
              expect(updated.code, updated.stderr).toBe(0);
              const selection = yield* fs.readFileString(
                path.join(baseDir, "runtime", "service-state.json"),
              );
              expect(JSON.parse(selection).activeVersion).toBe(targetVersion);
              const current = sealedStoreBytes(baseDir);
              expect(current.size).toBe(original.size);
              expect([...original].every(([file, bytes]) => current.get(file)?.equals(bytes))).toBe(
                true,
              );
            }
          }
          const preflight = yield* runStagedServicePreflight({
            runner: { run: (input) => runner.run({ ...input, env, extendEnv: false }) },
            runtime,
            targetVersion: version,
            databasePath: path.join(stateDir, "statev2.sqlite"),
            stateDir,
            baseDir,
            launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
          }).pipe(Effect.result);
          expect.soft(preflight, `${shape} staged preflight`).toMatchObject({ _tag: "Success" });
          yield* fs.remove(secretStoreLockPath(physicalStateDir), { force: true });

          const { ready, failed } = yield* Effect.acquireRelease(
            Effect.sync(() => {
              const { promise: ready, resolve } = Promise.withResolvers<string>();
              const { promise: failed, resolve: fail } = Promise.withResolvers<string>();
              const watcher = NodeFS.watch(physicalStateDir, (_event, file) => {
                if (file === "server-runtime.json") resolve("serving");
              });
              const child = NodeChildProcess.spawn(
                launcher.entryPath!,
                ["__service-launcher", "--base-dir", baseDir],
                { cwd: fixtureRoot, env, stdio: ["ignore", "ignore", "pipe"] },
              );
              let diagnostic = "";
              child.stderr.on("data", (chunk) => {
                diagnostic = (diagnostic + String(chunk)).slice(-4096);
                const parked = /parked for maintenance \(([\w-]+)\)/.exec(diagnostic);
                if (parked !== null) {
                  resolve(parked[1]!);
                  fail(parked[1]!);
                }
              });
              child.on("error", (error) => resolve(error.name));
              const closed = new Promise<void>((done) => {
                child.once("close", (code) => {
                  resolve(`launcher exited ${code}`);
                  fail(`launcher exited ${code}`);
                  done();
                });
              });
              return { child, closed, watcher, ready, failed };
            }),
            ({ child, closed, watcher }) =>
              Effect.promise(async () => {
                watcher.close();
                if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
                await closed;
              }),
          );
          const observed = yield* Effect.promise(() => ready);
          expect.soft(observed, `${shape} launcher`).toBe("serving");
          if (observed === "serving") {
            const origin = `http://127.0.0.1:${port}`;
            const state = yield* fs.readFileString(
              path.join(physicalStateDir, "server-runtime.json"),
            );
            expect(JSON.parse(state)).toMatchObject({ origin, serviceManaged: true });
            const response = yield* HttpClient.get(`${origin}/api/auth/session`);
            expect(response.status).toBe(200);
            expect(yield* response.json).toMatchObject({ authenticated: false });
            expect(yield* fs.exists(secretStoreLockPath(physicalStateDir))).toBe(true);
            if (sealed && !localUpdate) {
              const issued = yield* runner.run({
                command: runtime.entryPath,
                args: [
                  "auth",
                  "session",
                  "issue",
                  "--base-dir",
                  baseDir,
                  "--scope",
                  "environment:maintain",
                  "--token-only",
                ],
                env,
                extendEnv: false,
                cwd: fixtureRoot,
              });
              expect(issued.code).toBe(0);
              const original = sealedStoreBytes(baseDir);
              const selectionPath = path.join(baseDir, "runtime", "service-state.json");
              const currentPid = JSON.parse(state).pid;
              const { promise: outcome, resolve } = Promise.withResolvers<string>();
              yield* Effect.acquireRelease(
                Effect.sync(() =>
                  NodeFS.watch(stateDir, (_event, file) => {
                    if (file !== "server-runtime.json") return;
                    const selection = JSON.parse(NodeFS.readFileSync(selectionPath, "utf8"));
                    const publishedPath = path.join(stateDir, file);
                    if (
                      (selection.update?.status === "committed" ||
                        selection.update?.status === "rolled-back") &&
                      NodeFS.existsSync(publishedPath) &&
                      JSON.parse(NodeFS.readFileSync(publishedPath, "utf8")).pid !== currentPid
                    ) {
                      resolve(selection.update.status);
                    }
                  }),
                ),
                (watch) => Effect.sync(() => watch.close()),
              );
              yield* requestPackedSelfUpdate(origin, issued.stdout.trim(), targetVersion);
              expect(yield* Effect.promise(() => Promise.race([outcome, failed]))).toBe(
                rollback ? "rolled-back" : "committed",
              );
              const selection = JSON.parse(yield* fs.readFileString(selectionPath));
              expect(selection.activeVersion).toBe(rollback ? version : targetVersion);
              if (rollback) {
                expect(selection.update.reason).toBe("candidate-exited:29");
                using database = new NodeSqlite.DatabaseSync(
                  path.join(stateDir, "statev2.sqlite"),
                  {
                    readOnly: true,
                  },
                );
                expect(
                  database
                    .prepare("SELECT name FROM sqlite_schema WHERE name = 'packed_trial_canary'")
                    .get(),
                ).toBeUndefined();
              }
              const current = sealedStoreBytes(baseDir);
              expect(current.size).toBe(original.size);
              expect([...original].every(([file, bytes]) => current.get(file)?.equals(bytes))).toBe(
                true,
              );
            }
          }
        }).pipe(Effect.scoped);
      }
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(ProcessRunner.layer, NetService.layer, FetchHttpClient.layer).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
);
