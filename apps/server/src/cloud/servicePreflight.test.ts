// @effect-diagnostics nodeBuiltinImport:off -- Runs the real static CLI entry in an isolated child.
import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";
import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { expect, it } from "@effect/vitest";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { Command } from "effect/cli";
import { ExitCode } from "effect/process/ChildProcessSpawner";

import {
  BUILD_MIGRATION_HEAD,
  databaseMigrationHead,
} from "../persistence/databaseMigrationHead.ts";
import { acquireIsolatedHomeFixture } from "../auth/secretStoreIsolation.testkit.ts";
import { hostShellWord } from "../cli/invocation.ts";
import { servicePreflightCommand } from "../cli/servicePreflight.ts";
import { migrationManifest } from "../persistence/Migrations.ts";

import { pinnedRuntimePaths } from "./pinnedRuntime.ts";
import { acquireServiceLayout } from "./serviceLayoutAdmission.ts";
import {
  runServicePreflight,
  runStagedServicePreflight,
  servicePreflightLayoutBlocker,
} from "./servicePreflight.ts";
import { SERVICE_LAUNCHER_PROTOCOL } from "./serviceProtocol.ts";

it.effect("runs the service preflight command with the cleanup flag omitted", () =>
  Effect.gen(function* () {
    const fixture = yield* acquireIsolatedHomeFixture("t3-cli-preflight-", {
      createStateDir: true,
    });
    const path = yield* Path.Path;
    const output: Array<unknown> = [];
    yield* Command.runWith(servicePreflightCommand, { version: "test" })([
      "--database-path",
      path.join(fixture.stateDir, "statev2.sqlite"),
      "--launcher-protocol",
      String(SERVICE_LAUNCHER_PROTOCOL),
    ]).pipe(
      Effect.provide(fixture.hostLayer),
      Effect.provideService(Console.Console, {
        ...globalThis.console,
        log: (line) => output.push(line),
      }),
    );
    expect(JSON.parse(String(output[0]))).toMatchObject({
      status: "ready",
      launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
    });
  }).pipe(Effect.provide(NodeServices.layer)),
);

// regression: #13239 a stale CLI shadowing the updated one kept "updating" to itself
it.each([1])("blocks legacy launcher protocol %i with exact recovery steps", (launcherProtocol) => {
  const result = runServicePreflight({
    databasePath: "/missing/state.sqlite",
    platform: "linux",
    launcherProtocol,
    version: "9.8.7",
  });

  expect(result).toMatchObject({ status: "blocked", version: "9.8.7" });
  const reason = result.status === "blocked" ? result.reason : "";
  expect(reason).toMatch(new RegExp(`\\b${launcherProtocol}\\b`));
  expect(reason).toMatch(new RegExp(`\\b${SERVICE_LAUNCHER_PROTOCOL}\\b`));
  expect(reason).toContain("curl -fsSL https://t3.codes/install.sh | T3CODE_VERSION=9.8.7 sh");
  expect(reason).toContain("~/.local/bin/kl42code service install");
  expect(reason).toContain("kl42code --version");
  expect(reason).toContain("which -a kl42code");
});

// regression: #34502 every installed launcher was protocol 3, so protocol 4 blocked every remote update
it.each([3, SERVICE_LAUNCHER_PROTOCOL])(
  "is ready under launcher protocol %i and reports it back",
  (launcherProtocol) => {
    // A released server accepts a ready result only when it names that server's own protocol.
    expect(
      runServicePreflight({
        databasePath: "/missing/state.sqlite",
        platform: "linux",
        launcherProtocol,
        version: "9.8.7",
      }),
    ).toEqual({ status: "ready", version: "9.8.7", launcherProtocol });
  },
);

it.live("answers both static queries from the real entry without opening the configured home", () =>
  Effect.gen(function* () {
    const fixture = yield* acquireIsolatedHomeFixture("t3-guard-entry-");
    const fs = yield* FileSystem.FileSystem;
    const entry = NodeURL.fileURLToPath(new URL("../bin.ts", import.meta.url));
    const canonicalEntry = yield* fs.realPath(entry);
    const run = (
      args: ReadonlyArray<string>,
      host?: { readonly platform: NodeJS.Platform; readonly architecture: NodeJS.Architecture },
    ) => {
      const preloader =
        host === undefined
          ? []
          : [
              "--import",
              `data:text/javascript,${encodeURIComponent(
                `Object.defineProperties(process, ${JSON.stringify({
                  platform: { value: host.platform },
                  arch: { value: host.architecture },
                })})`,
              )}`,
            ];
      return NodeUtil.promisify(NodeChildProcess.execFile)(
        process.execPath,
        [...preloader, entry, ...args],
        { env: fixture.childEnv() },
      );
    };

    const launcher = yield* Effect.promise(() =>
      run(["__service-launcher", "--secret-store-capabilities"]),
    );
    expect(JSON.parse(launcher.stdout)).toEqual({
      secretStoreGuard: 2,
      executablePath: canonicalEntry,
    });
    const capabilityArgs = ["secrets-store", "capabilities", "--json"];
    for (const [platform, architecture, expected] of [
      ["darwin", "arm64", [1, 2]],
      ["linux", "x64", [1, 2]],
      ["win32", "x64", [1]],
      ["linux", "arm", [1]],
    ] as const) {
      const runtime = yield* Effect.promise(() => run(capabilityArgs, { platform, architecture }));
      expect(JSON.parse(runtime.stdout)).toEqual({ secretStoreReadVersions: expected });
    }
    expect(yield* fs.exists(fixture.baseDir)).toBe(false);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.layer(NodeServices.layer)("service preflight database", (it) => {
  it.effect.each([undefined, 1, 2] as const)(
    "passes cleanup to a staged runtime with launcher guard %s only if it supports the flag",
    (guard) =>
      Effect.gen(function* () {
        const fixture = yield* acquireIsolatedHomeFixture("t3-preflight-cleanup-flag-", {
          createStateDir: true,
        });
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const platform = yield* HostProcess.Platform;
        const version = "1.2.3";
        const databasePath = path.join(fixture.stateDir, "statev2.sqlite");
        const runtime = pinnedRuntimePaths(path, fixture.baseDir, version, platform);
        yield* fs.makeDirectory(runtime.versionDir, { recursive: true });
        yield* fs.writeFileString(runtime.entryPath, "fixture");
        const reply = (code: number, body: object) => ({
          code: ExitCode(code),
          stdout: JSON.stringify(body),
          stderr: "",
          timedOut: false,
          stdoutTruncated: false,
          stderrTruncated: false,
          stdoutInvalidUtf8: false,
          stderrInvalidUtf8: false,
        });
        const args: Array<ReadonlyArray<string>> = [];
        yield* runStagedServicePreflight({
          runner: {
            run: (input) =>
              Effect.sync(() => {
                if (input.args[0] === "secrets-store")
                  return guard === undefined
                    ? reply(1, {})
                    : reply(0, { secretStoreReadVersions: guard === 1 ? [1] : [1, 2] });
                if (input.args[0] === "__service-launcher")
                  return reply(0, { secretStoreGuard: guard, executablePath: runtime.entryPath });
                args.push(input.args);
                return reply(0, {
                  status: "ready",
                  version,
                  launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
                });
              }),
          },
          runtime,
          targetVersion: version,
          databasePath,
          stateDir: fixture.stateDir,
          launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
          allowOwnedCleanup: true,
        });
        expect(args).toEqual([
          [
            "__service-preflight",
            "--database-path",
            databasePath,
            "--launcher-protocol",
            String(SERVICE_LAUNCHER_PROTOCOL),
            ...(guard === undefined ? [] : ["--state-dir", fixture.stateDir]),
            ...(guard === 2 ? ["--allow-owned-cleanup"] : []),
          ],
        ]);
      }),
  );

  it.effect.each(["restore journal", "invalid marker", "linked base", "linked state"] as const)(
    "refuses to lock a home with a %s in service preflight",
    (blocker) =>
      Effect.gen(function* () {
        const fixture = yield* acquireIsolatedHomeFixture("t3-preflight-no-lock-");
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const platform = yield* HostProcess.Platform;
        const { baseDir, stateDir, fixtureRoot } = fixture;
        const target = path.join(fixtureRoot, "link-target");
        if (blocker === "linked base") {
          yield* fs.makeDirectory(path.join(target, "userdata"), { recursive: true });
          yield* fs.symlink(target, baseDir);
        } else if (blocker === "linked state") {
          yield* fs.makeDirectory(target);
          yield* fs.makeDirectory(baseDir);
          yield* fs.symlink(target, stateDir);
        } else {
          yield* fs.makeDirectory(stateDir, { recursive: true });
        }
        const marker =
          blocker === "restore journal" || blocker === "linked state"
            ? "environment-restore-journal.json"
            : "secret-store-layout.json";
        yield* fs.writeFileString(path.join(stateDir, marker), "invalid image", { mode: 0o600 });
        const input = {
          stateDir,
          databasePath: path.join(stateDir, "statev2.sqlite"),
          launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
        };
        const before = yield* fs.readDirectory(stateDir);
        const command = {
          "restore journal": "compatible maintenance build",
          "invalid marker": "kl42code secrets-store status",
          "linked base": "kl42code secrets-store status",
          "linked state": "compatible maintenance build",
        }[blocker];
        const direct = runServicePreflight({ ...input, platform });
        expect.soft(direct.status).toBe("blocked");
        if (direct.status === "blocked") {
          expect.soft(direct.reason).toContain(command);
          expect
            .soft(direct.reason)
            .not.toMatch(/\((restore_journal|invalid_journal|unsafe_home)\)/);
        }
        expect.soft(yield* fs.readDirectory(stateDir)).toEqual(before);

        const staged = yield* runStagedServicePreflight({
          ...input,
          targetVersion: "1.2.3",
          runtime: pinnedRuntimePaths(path, baseDir, "1.2.3", platform),
          runner: { run: () => Effect.die("staged runtime started on a blocked home") },
        }).pipe(Effect.flip);
        expect.soft(staged._tag).toBe("PinnedRuntimePreflightBlockedError");
        expect.soft(staged.message).toContain(command);
        expect
          .soft(staged.message)
          .not.toMatch(/\((restore_journal|invalid_journal|unsafe_home)\)/);
        expect.soft(yield* fs.readDirectory(stateDir)).toEqual(before);
        const lease = acquireServiceLayout(stateDir, [stateDir], "shared", (directory) =>
          servicePreflightLayoutBlocker(directory, false),
        );
        if (lease.ok) lease.release();
        expect.soft(lease.ok).toBe(false);
        expect(yield* fs.readDirectory(stateDir)).toEqual(before);
      }),
  );

  it.effect.each([
    ["unreadable", "direct"],
    ["unreadable", "staged"],
    ["foreign", "direct"],
    ["foreign", "staged"],
  ] as const)("describes a %s update fence in %s preflight", ([kind, preflight]) =>
    Effect.gen(function* () {
      const fixture = yield* acquireIsolatedHomeFixture("t3-preflight-fence-", {
        createStateDir: true,
      });
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const platform = yield* HostProcess.Platform;
      const ownerDir = path.join(fixture.fixtureRoot, "launcher owner's home");
      const databasePath = path.join(fixture.stateDir, "statev2.sqlite");
      const physicalDir = path.join(fixture.fixtureRoot, "physical");
      const physicalDatabase = path.join(physicalDir, "actual.sqlite");
      const fence = path.join(physicalDir, ".service-update-pending");
      const version = "1.2.3";
      const input = {
        stateDir: fixture.stateDir,
        databasePath,
        launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
      };
      yield* fs.makeDirectory(physicalDir);
      yield* fs.writeFileString(physicalDatabase, "");
      yield* fs.symlink(physicalDatabase, databasePath);
      yield* fs.writeFileString(
        fence,
        kind === "foreign"
          ? JSON.stringify({ launcherBaseDir: ownerDir, updateId: "pending" })
          : "{bad-json",
      );

      let reason: string;
      if (preflight === "direct") {
        const direct = runServicePreflight({ ...input, version, platform });
        expect(direct.status).toBe("blocked");
        reason = direct.status === "blocked" ? direct.reason : "";
        if (kind === "foreign") {
          expect(
            runServicePreflight({ ...input, version, platform, updateId: "pending" }).status,
          ).toBe("ready");
        }
      } else {
        const staged = yield* runStagedServicePreflight({
          ...input,
          targetVersion: version,
          runtime: pinnedRuntimePaths(path, fixture.baseDir, version, platform),
          runner: { run: () => Effect.die("staged runtime started despite update fence") },
        }).pipe(Effect.flip);
        expect(staged._tag).toBe("PinnedRuntimePreflightBlockedError");
        reason = staged.message;
      }
      if (kind === "unreadable") {
        expect(reason).toContain("Could not read the service update fence");
        expect(reason).not.toContain("update-fence-unreadable");
        expect(reason).toContain(fence);
      } else {
        expect(reason).toContain(
          `kl42code service status --base-dir ${hostShellWord(platform, ownerDir)}`,
        );
      }
    }),
  );

  it.effect.each([
    "secrets-v2",
    "environment-restore-journal.json",
    "secret-store-layout.json.next",
  ])("checks the live %s even when SQLite comes from a backup directory", (artifact) =>
    Effect.gen(function* () {
      const fixture = yield* acquireIsolatedHomeFixture("t3-guard-live-layout-", {
        createStateDir: true,
      });
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const backup = path.join(fixture.fixtureRoot, "backup");
      yield* fs.makeDirectory(backup);
      const databasePath = path.join(backup, "database");
      const database = new NodeSqlite.DatabaseSync(databasePath);
      database.close();

      const check = () =>
        runServicePreflight({
          databasePath,
          platform: "linux",
          stateDir: fixture.stateDir,
          launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
        });
      expect(check().status).toBe("ready");
      yield* fs.writeFileString(path.join(fixture.stateDir, artifact), "fixture fence");
      expect(check().status).toBe("blocked");
    }),
  );

  it.effect("blocks a database that a newer build migrated", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const databasePath = path.join(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-preflight-" }),
        "state.sqlite",
      );
      const db = new NodeSqlite.DatabaseSync(databasePath);
      db.exec("CREATE TABLE effect_sql_migrations (migration_id INTEGER PRIMARY KEY, name TEXT)");
      const insert = db.prepare("INSERT INTO effect_sql_migrations VALUES (?, ?)");
      for (const [id, name] of migrationManifest) insert.run(id, name);
      const preflight = () =>
        runServicePreflight({
          databasePath,
          platform: "linux",
          launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
        });

      expect(preflight().status).toBe("ready");
      expect(databaseMigrationHead(databasePath)).toBe(BUILD_MIGRATION_HEAD);

      db.prepare("UPDATE effect_sql_migrations SET name = ? WHERE migration_id = ?").run(
        "ForkMigration",
        BUILD_MIGRATION_HEAD,
      );
      const conflict = preflight();
      expect(conflict.status).toBe("blocked");
      expect(conflict.status === "blocked" ? conflict.reason : "").toContain("ForkMigration");
      db.prepare("UPDATE effect_sql_migrations SET name = ? WHERE migration_id = ?").run(
        migrationManifest.at(-1)![1],
        BUILD_MIGRATION_HEAD,
      );

      // Startup reconciles this V2 preview history, so it must not block an update.
      const preview = path.join(path.dirname(databasePath), "preview.sqlite");
      const previewDb = new NodeSqlite.DatabaseSync(preview);
      previewDb.exec(
        "CREATE TABLE effect_sql_migrations (migration_id INTEGER PRIMARY KEY, name TEXT)",
      );
      const insertPreview = previewDb.prepare("INSERT INTO effect_sql_migrations VALUES (?, ?)");
      for (const [id, name] of migrationManifest.filter(([id]) => id < 53)) {
        insertPreview.run(id, name);
      }
      insertPreview.run(53, "PullRequestFilesViewed");
      insertPreview.run(54, "OrchestrationV2");
      insertPreview.run(55, "RemoveRedundantProjectionIndexes");
      previewDb.close();
      expect(
        runServicePreflight({
          databasePath: preview,
          platform: "linux",
          launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
        }).status,
      ).toBe("ready");

      const newerId = Math.max(...migrationManifest.map(([id]) => id)) + 1;
      insert.run(newerId, "FromNightly");
      db.close();
      const result = preflight();
      expect(result.status).toBe("blocked");
      expect(result.status === "blocked" ? result.reason : "").toContain(`${newerId}_FromNightly`);
      // Servers report this head, so clients see a database a newer build migrated.
      expect(databaseMigrationHead(databasePath)).toBe(newerId);

      // A database that exists but cannot be read has an unknown history, so it blocks.
      const unreadable = path.join(path.dirname(databasePath), "unreadable.sqlite");
      yield* fs.writeFileString(unreadable, "not a database");
      expect(databaseMigrationHead(unreadable)).toBeUndefined();
      expect(
        runServicePreflight({
          databasePath: unreadable,
          platform: "linux",
          launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
        }).status,
      ).toBe("blocked");
      // A missing database is a fresh install.
      expect(databaseMigrationHead(path.join(path.dirname(databasePath), "missing.sqlite"))).toBe(
        BUILD_MIGRATION_HEAD,
      );
    }),
  );
});
