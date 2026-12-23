// @effect-diagnostics nodeBuiltinImport:off -- Inject a fault only after the commit journal is published.
import * as NodeFS from "node:fs";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ConfigProvider from "effect/ConfigProvider";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestConsole from "effect/testing/TestConsole";
import { vi } from "vite-plus/test";
import { Command } from "effect/cli";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as SqlClient from "effect/sql/SqlClient";

import {
  acquireIsolatedHomeFixture,
  type IsolatedHomeFixture,
} from "../auth/secretStoreIsolation.testkit.ts";
import {
  RESTORE_JOURNAL_FILENAME,
  RESTORE_JOURNAL_NEXT_FILENAME,
} from "../auth/secretStoreJournal.ts";
import * as BootService from "../cloud/bootService.ts";
import { pinnedRuntimePaths } from "../cloud/pinnedRuntime.ts";
import { acquireLayoutLock } from "../auth/SecretStoreLock.ts";
import * as Native from "../skills/skillTreeNative.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as ProcessRunner from "../processRunner.ts";
import { fixtureCli } from "./secretsStore.testkit.ts";
import { backupCommand } from "./backup.ts";

const cliFixtureLayer = (fixture: IsolatedHomeFixture, runner = fixtureCli(fixture).runner) =>
  Layer.mergeAll(
    fixture.hostLayer,
    ConfigProvider.layer(
      ConfigProvider.fromEnv({
        env: {
          HOME: fixture.homeDir,
          T3CODE_HOME: fixture.baseDir,
          TMPDIR: fixture.tmpDir,
          XDG_CONFIG_HOME: fixture.xdgConfigHome,
          XDG_RUNTIME_DIR: fixture.xdgRuntimeDir,
        },
      }),
    ),
    Layer.succeed(ProcessRunner.ProcessRunner, runner),
  );

const runBackup = Command.runWith(backupCommand, { version: "test" });
const setupCliArchive = Effect.fn("BackupTest.setupCliArchive")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const fixture = yield* acquireIsolatedHomeFixture("t3-backup-cli-test-");
  const root = fixture.fixtureRoot;
  const source = path.join(root, "source");
  const archive = path.join(root, "archive.t3backup");
  const passphraseFile = path.join(root, "passphrase");
  const state = path.join(source, "userdata");
  yield* fs.makeDirectory(state, { recursive: true });
  yield* fs.writeFileString(path.join(state, "environment-id"), "fixture-environment\n");
  yield* fs.writeFileString(passphraseFile, (yield* random.uuidV4()) + "\n", { mode: 0o600 });
  yield* runMigrations().pipe(
    Effect.andThen(SqlClient.SqlClient.use((sql) => sql`CREATE TABLE fixture (title TEXT)`)),
    Effect.provide(NodeSqliteClient.layer({ filename: path.join(state, "statev2.sqlite") })),
  );

  yield* runBackup([
    "create",
    archive,
    "--base-dir",
    source,
    "--passphrase-file",
    passphraseFile,
  ]).pipe(Effect.provide(cliFixtureLayer(fixture)));
  return { fixture, archive, passphraseFile };
});

it.effect.each(["empty", "recover original", "recover clone"] as const)(
  "restores a backup for %s",
  (scenario) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { fixture, archive, passphraseFile } = yield* setupCliArchive();
      const target = fixture.baseDir;
      const { runner, commands } = fixtureCli(fixture);
      yield* runBackup([
        "restore",
        archive,
        "--base-dir",
        target,
        "--passphrase-file",
        passphraseFile,
      ]).pipe(Effect.provide(cliFixtureLayer(fixture, runner)));
      const managerChecks = () =>
        commands.filter(([command]) => command === "launchctl" || command === "systemctl");
      assert.lengthOf(managerChecks(), 3);

      assert.equal(
        yield* fs.readFileString(path.join(target, "userdata", "environment-id")),
        "fixture-environment\n",
      );
      if (scenario === "empty") return;

      const journal = path.join(target, "userdata", RESTORE_JOURNAL_FILENAME);
      const open = Native.openSkillTreeNative;
      {
        using _interrupt = vi.spyOn(Native, "openSkillTreeNative").mockImplementation((...args) => {
          const handle = open(...args);
          const rename = handle.native.rename;
          handle.native.rename = (...operands) => {
            if (
              operands[4] === "exclusive" &&
              NodeFS.existsSync(journal) &&
              NodeFS.readFileSync(journal, "utf8").includes('"phase":"commit"')
            ) {
              throw new Native.SkillTreeNativeError({ call: "rename", code: "EIO", reason: "io" });
            }
            rename(...operands);
          };
          return handle;
        });

        const clone = scenario === "recover clone";
        const error = yield* runBackup([
          "restore",
          archive,
          "--base-dir",
          target,
          "--passphrase-file",
          passphraseFile,
          "--replace",
          ...(clone ? ["--new-identity"] : []),
        ]).pipe(Effect.provide(cliFixtureLayer(fixture, runner)), Effect.flip);
        assert.include(error.message, `t3 backup recover --base-dir ${target}`);
        assert.equal(error.message.includes("--new-identity"), clone);
      }

      assert.isTrue(yield* fs.exists(journal));
      commands.length = 0;
      const output = yield* runBackup(["recover", "--base-dir", target]).pipe(
        Effect.andThen(TestConsole.logLines),
        Effect.provide(
          Layer.mergeAll(cliFixtureLayer(fixture, runner), Layer.fresh(TestConsole.layer)),
        ),
      );
      assert.lengthOf(managerChecks(), 2);
      assert.include(output, "Recovered the backup restore.");
      const rollbacks = (yield* fs.readDirectory(target)).filter((name) =>
        name.startsWith("backup-rollback-"),
      );
      assert.lengthOf(rollbacks, 1);
      assert.include(output, `Previous state moved to ${path.join(target, rollbacks[0]!)}.`);
      assert.isFalse(yield* fs.exists(journal));
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "restore refuses omitted or blank --base-dir before reading passphrase or archive even with T3CODE_HOME set",
  () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fixture = yield* acquireIsolatedHomeFixture("t3-backup-cli-explicit-base-", {
        createStateDir: false,
      });
      const missingArchive = path.join(fixture.fixtureRoot, "missing.t3backup");
      const missingPassphrase = path.join(fixture.fixtureRoot, "missing.passphrase");
      const envLayer = Layer.mergeAll(
        fixture.hostLayer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_HOME: fixture.baseDir } })),
      );
      const run = Command.runWith(backupCommand, { version: "test" });

      for (const args of [
        ["restore", missingArchive, "--passphrase-file", missingPassphrase],
        ["restore", missingArchive, "--base-dir", "", "--passphrase-file", missingPassphrase],
        ["restore", missingArchive, "--base-dir", "   ", "--passphrase-file", missingPassphrase],
      ] as const) {
        const error = yield* run(args).pipe(Effect.provide(envLayer), Effect.flip);
        assert.include(
          error.message,
          "--base-dir",
          `expected explicit --base-dir refusal for args ${JSON.stringify(args)}, got: ${error.message}`,
        );
        assert.notInclude(error.message, "passphrase");
      }
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect.each(["none", "aborted"] as const)("reports %s for backup recover", (status) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const pending = status === "aborted";
    const fixture = yield* acquireIsolatedHomeFixture("t3-backup-cli-recover-", {
      createStateDir: pending,
    });
    const journal = `${fixture.stateDir}/${RESTORE_JOURNAL_NEXT_FILENAME}`;
    if (pending) {
      acquireLayoutLock(fixture.stateDir, {
        mode: "exclusive",
        busyTimeoutMs: 0,
        createIfMissing: true,
      }).release();
      yield* fs.writeFileString(journal, "interrupted journal write", { mode: 0o600 });
    }
    const output = yield* Command.runWith(backupCommand, { version: "test" })([
      "recover",
      "--base-dir",
      fixture.baseDir,
    ]).pipe(
      Effect.andThen(TestConsole.logLines),
      Effect.provide(Layer.mergeAll(cliFixtureLayer(fixture), Layer.fresh(TestConsole.layer))),
    );
    assert.include(
      output,
      pending ? "Aborted the unfinished backup restore." : "No pending backup restore found.",
    );
    assert.isFalse(yield* fs.exists(journal));
    if (!pending) {
      const winOutput = yield* Command.runWith(backupCommand, { version: "test" })([
        "recover",
        "--base-dir",
        fixture.baseDir,
      ]).pipe(
        Effect.andThen(TestConsole.logLines),
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provide(
          Layer.mergeAll(
            cliFixtureLayer(fixture, {
              run: (input) =>
                Effect.die(new Error(`Unexpected command on win32: ${input.command}`)),
            }),
            Layer.fresh(TestConsole.layer),
          ),
        ),
      );
      assert.include(winOutput, "No pending backup restore found.");
    }
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("requires an explicit recovery home and rejects archive and passphrase inputs", () =>
  Effect.gen(function* () {
    const fixture = yield* acquireIsolatedHomeFixture("t3-backup-cli-recover-args-");
    const run = Command.runWith(backupCommand, { version: "test" });
    for (const flags of [[], ["--base-dir", ""], ["--base-dir", "  "]]) {
      const error = yield* run(["recover", ...flags]).pipe(
        Effect.provide(cliFixtureLayer(fixture)),
        Effect.flip,
      );
      assert.include(error.message, "Pass an explicit --base-dir");
    }
    for (const flags of [
      ["archive.t3backup"],
      ["--archive", "archive.t3backup"],
      ["--passphrase-file", "passphrase"],
    ]) {
      yield* run(["recover", "--base-dir", fixture.baseDir, ...flags]).pipe(
        Effect.provide(cliFixtureLayer(fixture)),
        Effect.flip,
      );
    }
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("rejects an archive inside the target before reading the passphrase", () =>
  Effect.gen(function* () {
    const fixture = yield* acquireIsolatedHomeFixture("t3-backup-cli-archive-inside-");
    const error = yield* Command.runWith(backupCommand, { version: "test" })([
      "restore",
      `${fixture.baseDir}/backup.t3backup`,
      "--base-dir",
      fixture.baseDir,
      "--passphrase-file",
      `${fixture.fixtureRoot}/missing`,
    ]).pipe(Effect.provide(cliFixtureLayer(fixture)), Effect.flip);
    assert.include(error.message, "Move the backup archive outside the restore target");
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect.each(["running", "old launcher"] as const)("refuses restore for %s", (condition) =>
  Effect.gen(function* () {
    const { fixture, archive } = yield* setupCliArchive();
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const runtime = pinnedRuntimePaths(path, fixture.baseDir, "1.0.0", yield* HostProcess.Platform);
    const { runner } = fixtureCli(fixture);
    const make = BootService.make;
    using _manager = vi.spyOn(BootService, "make").mockImplementation((input) =>
      make(input).pipe(
        Effect.map((service) =>
          condition === "running"
            ? service
            : {
                ...service,
                assertStoppedForMaintenance: Effect.succeed({
                  kind: "managed",
                  launcherPath: "/fixture/t3",
                  secretStoreGuard: 1,
                  activeVersion: "1.0.0",
                  rollbackVersion: "1.0.0",
                  activeRuntime: runtime,
                  rollbackRuntime: runtime,
                }),
              },
        ),
      ),
    );
    const error = yield* runBackup([
      "restore",
      archive,
      "--base-dir",
      fixture.baseDir,
      "--passphrase-file",
      path.join(fixture.fixtureRoot, "missing-passphrase"),
    ]).pipe(
      Effect.provide(
        cliFixtureLayer(fixture, {
          run: (input) =>
            runner.run(input).pipe(
              Effect.map((result) =>
                condition === "running" && ["launchctl", "systemctl"].includes(input.command)
                  ? {
                      ...result,
                      code: ChildProcessSpawner.ExitCode(0),
                      stdout: "active",
                      stderr: "",
                    }
                  : result,
              ),
            ),
        }),
      ),
      Effect.flip,
    );
    assert.include(
      error.message,
      condition === "running"
        ? "Could not verify the service manager"
        : "The installed launcher cannot start a sealed secret store",
    );
    assert.include(error.message, `t3 service status --base-dir ${fixture.baseDir}`);
    assert.isFalse(yield* fs.exists(fixture.baseDir));
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("warns about the separate backup needed for --replace in restore help", () =>
  Effect.gen(function* () {
    const output = yield* Command.runWith(backupCommand, { version: "test" })([
      "restore",
      "--help",
    ]).pipe(Effect.andThen(TestConsole.logLines), Effect.provide(Layer.fresh(TestConsole.layer)));
    assert.match(output.join(" "), /Create and verify a separate backup\s+first/);
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
