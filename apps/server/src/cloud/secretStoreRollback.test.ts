// @effect-diagnostics nodeBuiltinImport:off - Rollback proof tests inspect the disposable SQLite ledger passed to each artifact.
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { acquireIsolatedHomeFixture } from "../auth/secretStoreIsolation.testkit.ts";
import * as ProcessRunner from "../processRunner.ts";
import { pinnedRuntimePaths } from "./pinnedRuntime.ts";
import { proveSecretStoreRollback } from "./secretStoreRollback.ts";
import { RUNTIME_CAPABILITIES_ARGS, servicePreflightArgs } from "./serviceArtifactProbe.ts";
import { SERVICE_LAUNCHER_PROTOCOL } from "./serviceProtocol.ts";

const activeVersion = "2.0.0";
const previousVersion = "1.2.3";
const migrations = [{ migration_id: 14, name: "FixtureLedger" }];

const probeOutput = (stdout: string): ProcessRunner.ProcessRunOutput => ({
  stdout,
  stderr: "",
  code: ChildProcessSpawner.ExitCode(0),
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

const setup = Effect.fn("SecretStoreRollbackTest.setup")(function* () {
  const fixture = yield* acquireIsolatedHomeFixture("t3-rollback-proof-", { createStateDir: true });
  const dbPath = NodePath.join(fixture.stateDir, "statev2.sqlite");
  using database = new NodeSqlite.DatabaseSync(dbPath);
  database.exec(`
    CREATE TABLE effect_sql_migrations (migration_id INTEGER PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE private_fixture (value TEXT NOT NULL);
    INSERT INTO private_fixture VALUES ('fixture');
  `);
  const entry = migrations[0]!;
  database
    .prepare("INSERT INTO effect_sql_migrations VALUES (?, ?)")
    .run(entry.migration_id, entry.name);
  return { fixture, dbPath };
});

function verifyPreflight(args: ReadonlyArray<string>, source: string, version: string) {
  const databasePath = args[2]!;
  expect(NodePath.dirname(databasePath)).not.toBe(NodePath.dirname(source));
  expect(args).toEqual(
    servicePreflightArgs({
      databasePath,
      stateDir: NodePath.dirname(databasePath),
      launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
      supportsStateDir: true,
    }),
  );
  using database = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
  expect(database.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()).toEqual([
    { name: "effect_sql_migrations" },
  ]);
  expect(database.prepare("SELECT * FROM effect_sql_migrations").all()).toEqual(migrations);
  return probeOutput(
    JSON.stringify({ status: "ready", version, launcherProtocol: SERVICE_LAUNCHER_PROTOCOL }),
  );
}

it.effect.each([
  { previousReads: [1], compatible: true },
  { previousReads: [2], compatible: false },
])(
  "proves --previous-build with exact managed artifacts ($compatible)",
  ({ previousReads, compatible }) =>
    Effect.gen(function* () {
      const { fixture, dbPath } = yield* setup();
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const active = pinnedRuntimePaths(path, fixture.baseDir, activeVersion, "darwin");
      const previous = pinnedRuntimePaths(path, fixture.baseDir, previousVersion, "darwin");
      for (const artifact of [active, previous]) {
        yield* fs.makeDirectory(artifact.versionDir, { recursive: true });
        yield* fs.writeFileString(artifact.entryPath, "runtime fixture", { mode: 0o700 });
        yield* fs.writeFileString(artifact.sentinelPath, `${path.basename(artifact.versionDir)}\n`);
      }
      const calls: string[][] = [];
      const runner = ProcessRunner.ProcessRunner.of({
        run: ({ command, args }) =>
          Effect.sync(() => {
            calls.push([command, args[0]!]);
            expect([active.entryPath, previous.entryPath]).toContain(command);
            const isActive = command === active.entryPath;
            if (args[0] === RUNTIME_CAPABILITIES_ARGS[0]) {
              expect(args).toEqual(RUNTIME_CAPABILITIES_ARGS);
              return probeOutput(
                JSON.stringify({ secretStoreReadVersions: isActive ? [1, 2] : previousReads }),
              );
            }
            return verifyPreflight(args, dbPath, isActive ? activeVersion : previousVersion);
          }),
      });
      const result = yield* proveSecretStoreRollback({
        ...fixture,
        dbPath,
        runner,
        platform: "darwin",
        operation: "downgrade",
        previousBuild: previousVersion,
        stopped: {
          kind: "managed",
          launcherPath: active.entryPath,
          secretStoreGuard: 2,
          activeVersion,
          activeRuntime: active,
          rollbackVersion: activeVersion,
          rollbackRuntime: active,
        },
      }).pipe(Effect.result);
      if (compatible) expect(result).toMatchObject({ _tag: "Success", success: previousVersion });
      else
        expect(result).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "SecretStoreRollbackError" },
        });
      expect(calls).toEqual([
        [active.entryPath, "secrets-store"],
        [active.entryPath, "__service-preflight"],
        [previous.entryPath, "secrets-store"],
        ...(compatible ? [[previous.entryPath, "__service-preflight"]] : []),
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each([
  { versionOutput: `t3 v${previousVersion}\n`, compatible: true },
  { versionOutput: `\x1b[1mt3\x1b[0m \x1b[2mv\x1b[0m${previousVersion}\n`, compatible: true },
  { versionOutput: `${previousVersion}\n`, compatible: true },
  { versionOutput: `t3 v${previousVersion}\nunexpected footer\n`, compatible: false },
])(
  "proves --desktop-rollback from the bundle's own version and backend ($compatible)",
  ({ versionOutput, compatible }) =>
    Effect.gen(function* () {
      const { fixture, dbPath } = yield* setup();
      const fs = yield* FileSystem.FileSystem;
      const bundle = NodePath.join(fixture.fixtureRoot, "Prior.app");
      const executable = NodePath.join(bundle, "Contents", "MacOS", "T3 Code");
      const asar = NodePath.join(bundle, "Contents", "Resources", "app.asar");
      const entry = NodePath.join(asar, "apps", "server", "dist", "bin.mjs");
      for (const artifact of [executable, asar]) {
        yield* fs.makeDirectory(NodePath.dirname(artifact), { recursive: true });
        yield* fs.writeFileString(artifact, "bundle fixture", { mode: 0o700 });
      }
      const calls: string[] = [];
      const runner = ProcessRunner.ProcessRunner.of({
        run: ({ command, env, args: [backend, ...args] }) =>
          Effect.sync(() => {
            expect(command).toBe(executable);
            expect(backend).toBe(entry);
            expect(env?.ELECTRON_RUN_AS_NODE).toBe("1");
            calls.push(args[0]!);
            if (args[0] === "--version") return probeOutput(versionOutput);
            if (args[0] === RUNTIME_CAPABILITIES_ARGS[0]) {
              expect(args).toEqual(RUNTIME_CAPABILITIES_ARGS);
              return probeOutput(JSON.stringify({ secretStoreReadVersions: [1] }));
            }
            return verifyPreflight(args, dbPath, previousVersion);
          }),
      });
      const result = yield* proveSecretStoreRollback({
        ...fixture,
        dbPath,
        runner,
        platform: "darwin",
        operation: "upgrade",
        desktopRollback: bundle,
        stopped: { kind: "unmanaged" },
      }).pipe(Effect.provide(fixture.hostLayer), Effect.result);
      if (compatible) expect(result).toMatchObject({ _tag: "Success", success: previousVersion });
      else
        expect(result).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "SecretStoreRollbackError" },
        });
      expect(calls).toEqual(
        compatible ? ["--version", "secrets-store", "__service-preflight"] : ["--version"],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);
