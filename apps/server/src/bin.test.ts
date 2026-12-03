// @effect-diagnostics nodeBuiltinImport:off -- Exercises the standalone bootstrap in an installed layout.
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { build } from "vite-plus/pack";

import {
  isExternalCliDependency,
  shouldBundleCliDependency,
} from "../../../scripts/lib/cli-external-packages.ts";
import { buildSanitizedChildEnv } from "./auth/secretStoreIsolation.testkit.ts";

const collect = <E>(stream: Stream.Stream<Uint8Array, E>) =>
  stream.pipe(
    Stream.decodeText(),
    Stream.runCollect,
    Effect.map((chunks) => chunks.join("")),
  );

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
      // A missing config probes the build capability without generating another executable.
      const probe = yield* run(process.execPath, [
        "--build-sea",
        NodePath.join(root, "missing.json"),
      ]);
      if (/Single executable application is disabled|bad option: --build-sea/.test(probe.stderr)) {
        const reason = `This Node cannot build SEAs: ${probe.stderr.trim()}`;
        process.stderr.write(`Skipping SEA regression: ${reason}\n`);
        return context.skip(reason);
      }
      assert.include(probe.stderr, "Cannot read single executable configuration", probe.stderr);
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
