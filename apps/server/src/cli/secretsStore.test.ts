// @effect-diagnostics nodeBuiltinImport:off - Snapshot the exact bytes and modes of disposable migration operands.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as EffectNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it, vi } from "@effect/vitest";
import { BOOT_SERVICE_SYSTEMD_UNIT } from "@t3tools/shared/brand";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import { Command } from "effect/cli";

import * as Native from "../skills/skillTreeNative.ts";
import * as Storage from "../auth/secretStoreConversionStorage.ts";
import { admitFixtureConversion } from "../auth/secretStoreConversion.testkit.ts";
import { StoreFile } from "../auth/secretStoreFiles.ts";
import { classifySecretStoreLayout } from "../auth/secretStoreLayout.ts";
import { acquireLayoutLock, secretStoreLockPath } from "../auth/SecretStoreLock.ts";
import {
  diskReason,
  finishOwnedSecretStoreCleanup,
  runSecretStoreTransition,
  statusSecretStore,
} from "../auth/SecretStoreMigration.ts";
import {
  acquireIsolatedHomeFixture,
  type IsolatedHomeFixture,
} from "../auth/secretStoreIsolation.testkit.ts";
import { resolveInstalledBootServiceUnitPath } from "../cloud/bootService.ts";
import * as Backup from "../backup/EnvironmentBackup.ts";
import { BACKUP_DATABASE, BACKUP_IDENTITY } from "../backup/backupLayout.ts";
import { holdServerOwnershipLock, ownershipLockPath } from "../serverOwnership.ts";
import { runSecretsStore, secretsStoreCommand } from "./secretsStore.ts";
import { fixtureCli, linuxUnitPathArgs } from "./secretsStore.testkit.ts";

function homeFingerprint(root: string) {
  const digest = NodeCrypto.createHash("sha256");
  for (const relative of [
    "",
    ...NodeFS.readdirSync(root, { recursive: true, encoding: "utf8" }).toSorted(),
  ]) {
    const path = NodePath.join(root, relative);
    const stat = NodeFS.lstatSync(path);
    const body = stat.isFile() ? NodeCrypto.hash("sha256", NodeFS.readFileSync(path)) : "";
    digest.update(JSON.stringify([relative, stat.mode, body]));
  }
  return digest.digest("hex");
}

it.effect.each(["upgrade", "downgrade"] as const)("requires a backup before %s", (command) =>
  Effect.gen(function* () {
    const fixture = yield* acquireIsolatedHomeFixture("t3-conversion-backup-", {
      createStateDir: true,
    });
    const before = homeFingerprint(fixture.baseDir);
    const { run, commands } = fixtureCli(fixture, { realBackup: true });
    const error = yield* Effect.flip(run(command));
    expect(error.message).toContain("t3 backup create <archive>");
    expect(commands).toEqual([]);
    expect(homeFingerprint(fixture.baseDir)).toBe(before);
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, EffectNodeCrypto.layer))),
);

it.effect.each(["status", "recover"] as const)(
  "rejects the conversion-only flags for %s",
  (command) =>
    Effect.gen(function* () {
      const fixture = yield* acquireIsolatedHomeFixture("t3-conversion-flags-", {
        createStateDir: true,
      });
      const run = Command.runWith(secretsStoreCommand, { version: "test" });
      for (const flag of ["--backup", "--passphrase-file"]) {
        const error = yield* Effect.flip(
          run([command, "--base-dir", fixture.baseDir, flag, "unused"]),
        );
        expect(
          error._tag === "ShowHelp" && error.errors.map((cause) => cause.message).join("\n"),
        ).toContain(flag);
      }
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, EffectNodeCrypto.layer))),
);

it.effect("verifies the matching archive before each CLI conversion", () =>
  Effect.gen(function* () {
    const fixture = yield* acquireIsolatedHomeFixture("t3-conversion-archive-", {
      createStateDir: true,
    });
    const fs = yield* FileSystem.FileSystem;
    const identity = NodePath.join(fixture.baseDir, BACKUP_IDENTITY);
    const legacy = NodePath.join(fixture.stateDir, "secrets");
    const passphrase = NodeCrypto.randomUUID();
    const passphraseFile = NodePath.join(fixture.fixtureRoot, "passphrase");
    const wrongPassphraseFile = NodePath.join(fixture.fixtureRoot, "wrong-passphrase");
    yield* fs.writeFileString(passphraseFile, passphrase, { mode: 0o600 });
    yield* fs.writeFileString(wrongPassphraseFile, NodeCrypto.randomUUID(), { mode: 0o600 });
    yield* fs.writeFileString(identity, "fixture-environment\n", { mode: 0o600 });
    yield* fs.makeDirectory(legacy, { mode: 0o700 });
    yield* fs.writeFileString(NodePath.join(legacy, "fixture.bin"), "fixture", { mode: 0o600 });
    {
      using db = new NodeSqlite.DatabaseSync(NodePath.join(fixture.baseDir, BACKUP_DATABASE));
      db.exec("CREATE TABLE fixture (id INTEGER)");
    }
    const backup = yield* Backup.EnvironmentBackup.pipe(
      Effect.provide(Layer.provide(Backup.layer, fixture.hostLayer)),
    );
    const makeBackup = (archivePath: string) =>
      backup.create({
        archivePath,
        baseDir: fixture.baseDir,
        includeAttachments: false,
        passphrase: Redacted.make(passphrase),
      });
    const v1 = NodePath.join(fixture.fixtureRoot, "legacy.t3backup");
    const v2 = NodePath.join(fixture.fixtureRoot, "sealed.t3backup");
    const corrupt = NodePath.join(fixture.fixtureRoot, "corrupt.t3backup");
    yield* fs.writeFileString(corrupt, "bad archive", { mode: 0o600 });
    expect(yield* makeBackup(v1)).toBe(1);

    const { run, commands } = fixtureCli(fixture, { realBackup: true });
    const output: string[] = [];
    const convert = (
      command: "upgrade" | "downgrade",
      archive: string,
      password = passphraseFile,
    ) =>
      run(command, { backup: Option.some(archive), passphraseFile: Option.some(password) }).pipe(
        Effect.provideService(Console.Console, {
          ...globalThis.console,
          log: (message) => output.push(String(message)),
        }),
      );
    const refuse = Effect.fn("test.refuseInvalidBackup")(function* (
      command: "upgrade" | "downgrade",
      archive: string,
      message: string,
      password?: string,
    ) {
      const before = homeFingerprint(fixture.baseDir);
      const managerCalls = commands.length;
      const messages = output.length;
      const result = yield* Effect.result(convert(command, archive, password));
      expect.soft(result._tag === "Failure" && result.failure.message).toContain(message);
      expect.soft(commands.length).toBe(managerCalls);
      expect.soft(output.length).toBe(messages);
      expect(homeFingerprint(fixture.baseDir)).toBe(before);
    });

    yield* refuse("upgrade", corrupt, "Could not verify the backup");
    yield* refuse("upgrade", v1, "Could not verify the backup", wrongPassphraseFile);
    yield* fs.writeFileString(identity, "another-environment\n");
    yield* refuse("upgrade", v1, "different T3 environment");
    yield* fs.writeFileString(identity, "fixture-environment\n");
    yield* refuse("downgrade", v1, "A V2 backup is required");
    yield* convert("upgrade", v1);
    expect(classifySecretStoreLayout(fixture.stateDir, fixture.baseDir).status).toBe("v2");
    expect(yield* makeBackup(v2)).toBe(2);

    yield* refuse("downgrade", v1, "A V2 backup is required");
    yield* convert("downgrade", v2);
    expect(classifySecretStoreLayout(fixture.stateDir, fixture.baseDir).status).toBe("legacy");
    yield* refuse("upgrade", v2, "A V1 backup is required");
    const warning = `Warning: Do not power off while conversion runs; if interrupted, run \`t3 secrets-store recover --base-dir ${fixture.baseDir}\`.`;
    expect(output.filter((message) => message.startsWith("Warning"))).toEqual([warning, warning]);
    expect(yield* fs.readFileString(NodePath.join(legacy, "fixture.bin"))).toBe("fixture");
    yield* run("recover");
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, EffectNodeCrypto.layer))),
);

it.effect("preserves legacy scratch if the CLI exchange probe is refused", () =>
  Effect.gen(function* () {
    const fixture = yield* acquireIsolatedHomeFixture("t3-cli-exchange-probe-", {
      createStateDir: true,
    });
    const legacy = NodePath.join(fixture.stateDir, "secrets");
    const scratch = NodePath.join(legacy, "fixture.bin.0e12fc08-6df3-4ccc-a4c1-10cd40322a2f.tmp");
    NodeFS.mkdirSync(legacy, 0o700);
    NodeFS.writeFileSync(scratch, "", { mode: 0o600 });
    const v2Fixture = yield* acquireIsolatedHomeFixture("t3-cli-exchange-probe-v2-", {
      createStateDir: true,
    });
    NodeFS.mkdirSync(NodePath.join(v2Fixture.stateDir, "secrets"), 0o700);
    {
      using _admit = admitFixtureConversion(v2Fixture.baseDir);
      yield* fixtureCli(v2Fixture).run("upgrade");
    }
    const beforeV2 = homeFingerprint(v2Fixture.baseDir);

    const open = Native.openSkillTreeNative;
    using _open = vi.spyOn(Native, "openSkillTreeNative").mockImplementation((...args) => {
      const library = open(...args);
      const rename = library.native.rename;
      library.native.rename = (...args) => {
        if (args[4] === "exchange")
          throw new Native.SkillTreeNativeError({
            call: "renameat2",
            code: "EINVAL",
            reason: "io",
          });
        rename(...args);
      };
      return library;
    });
    const runCaptured = (target: IsolatedHomeFixture, command: "upgrade" | "downgrade") => {
      const output: string[] = [];
      const { run } = fixtureCli(target);
      return Effect.gen(function* () {
        const failure = yield* Effect.flip(
          run(command).pipe(
            Effect.provideService(Console.Console, {
              ...globalThis.console,
              log: (message) => output.push(String(message)),
            }),
          ),
        );
        return { failure, output };
      });
    };
    const upgradeRefused = yield* runCaptured(fixture, "upgrade");
    expect(upgradeRefused.output.filter((line) => line.startsWith("Warning"))).toEqual([]);
    expect(upgradeRefused.failure.message).toBe(
      `Conversion refused (unsupported_filesystem). Conversion requires a writable local filesystem supporting atomic exchange. Leave the home as it is. Run \`t3 secrets-store status --base-dir ${fixture.baseDir}\`.`,
    );
    expect(NodeFS.existsSync(scratch)).toBe(true);
    expect((yield* Effect.promise(() => statusSecretStore(fixture))).action).toBe("legacy");

    const downgradeRefused = yield* runCaptured(v2Fixture, "downgrade");
    expect(downgradeRefused.output.filter((line) => line.startsWith("Warning"))).toEqual([]);
    expect(downgradeRefused.failure.message).toBe(
      `Conversion refused (unsupported_filesystem). Conversion requires a writable local filesystem supporting atomic exchange. Leave the home as it is. Run \`t3 secrets-store status --base-dir ${v2Fixture.baseDir}\`.`,
    );
    expect(homeFingerprint(v2Fixture.baseDir)).toBe(beforeV2);
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, EffectNodeCrypto.layer))),
);

const productionRefusalImages = [
  "absent userdata",
  "empty legacy store",
  "populated conversion source",
  "restore journal",
] as const;

it.effect.each(productionRefusalImages)(
  "refuses conversion on unsupported storage with %s on both entry points",
  (image) =>
    Effect.gen(function* () {
      for (const command of ["upgrade", "downgrade"] as const) {
        const fixture = yield* acquireIsolatedHomeFixture("t3-conversion-admission-", {
          createBaseDir: true,
          createStateDir: image !== "absent userdata",
        });
        const legacy = NodePath.join(fixture.stateDir, "secrets");
        if (image === "empty legacy store" || image === "populated conversion source")
          NodeFS.mkdirSync(legacy, 0o700);
        if (image === "populated conversion source") {
          NodeFS.writeFileSync(NodePath.join(legacy, "fixture.bin"), "fixture", { mode: 0o600 });
          if (command === "downgrade") {
            using _profile = admitFixtureConversion(fixture.baseDir);
            yield* fixtureCli(fixture).run("upgrade");
          }
        }
        if (image === "restore journal")
          NodeFS.writeFileSync(
            NodePath.join(fixture.stateDir, "environment-restore-journal.json"),
            "{}",
            { mode: 0o600 },
          );
        const open = Native.openSkillTreeNative;
        using _mount = vi.spyOn(Native, "openSkillTreeNative").mockImplementation((...args) => {
          const library = open(...args);
          library.native.storeMount = () => ({
            id: "remote",
            device: "remote",
            driver: "nfs",
            writableLocal: false,
          });
          return library;
        });
        const before = homeFingerprint(fixture.baseDir);
        const reason = image === "restore journal" ? "restore_journal" : "unsupported_filesystem";
        const { run, commands } = fixtureCli(fixture);
        const cli = yield* Effect.result(run(command));
        const message =
          image === "restore journal"
            ? `Secret-store ${command} refused (restore_journal). Keep the server stopped. Run \`t3 backup recover --base-dir ${fixture.baseDir}\`.`
            : `Conversion refused (unsupported_filesystem). Conversion requires a writable local filesystem supporting atomic exchange. Leave the home as it is. Run \`t3 secrets-store status --base-dir ${fixture.baseDir}\`.`;
        expect.soft(cli._tag === "Failure" && cli.failure.message).toBe(message);
        expect.soft(commands.length).toBe(0);
        expect.soft(homeFingerprint(fixture.baseDir)).toBe(before);
        const direct = yield* Effect.promise(() =>
          runSecretStoreTransition({
            ...fixture,
            command,
            lease: { mode: "exclusive", assertHeld() {} },
          }).catch((failure: unknown) => failure),
        );
        expect.soft(direct).toMatchObject({ reason });
        expect.soft(homeFingerprint(fixture.baseDir)).toBe(before);
      }
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, EffectNodeCrypto.layer))),
);

it.effect.each(["CLI", "direct"] as const)(
  "admits an existing empty store and rejects a known-new store at the %s entry",
  (entry) =>
    Effect.gen(function* () {
      const fixture = yield* acquireIsolatedHomeFixture("t3-conversion-initialization-", {
        createBaseDir: true,
      });
      using profile = admitFixtureConversion(fixture.baseDir);
      const { run, commands } = fixtureCli(fixture);
      for (const createState of [false, true]) {
        if (createState) NodeFS.mkdirSync(fixture.stateDir, 0o700);
        const before = homeFingerprint(fixture.baseDir);
        if (entry === "CLI") {
          const result = yield* Effect.result(run("upgrade"));
          expect
            .soft(result._tag === "Failure" && result.failure.message)
            .toBe(
              `Upgrade refused (legacy_store_uninitialized). Start the released V1 runtime once, stop it, then retry \`t3 secrets-store upgrade --base-dir ${fixture.baseDir} --backup <archive>\`.`,
            );
          expect.soft(commands.length).toBe(0);
        } else {
          const result = yield* Effect.promise(() =>
            runSecretStoreTransition({
              ...fixture,
              command: "upgrade",
              lease: { mode: "exclusive", assertHeld() {} },
            }).catch((failure: unknown) => failure),
          );
          expect.soft(result).toMatchObject({ reason: "legacy_store_uninitialized" });
        }
        expect(homeFingerprint(fixture.baseDir)).toBe(before);
      }
      NodeFS.mkdirSync(NodePath.join(fixture.stateDir, "secrets"), 0o700);
      if (entry === "CLI") yield* run("upgrade");
      else {
        const lease = acquireLayoutLock(fixture.stateDir, {
          mode: "exclusive",
          busyTimeoutMs: 0,
          createIfMissing: true,
        });
        try {
          yield* Effect.promise(() =>
            runSecretStoreTransition({ ...fixture, command: "upgrade", lease }),
          );
        } finally {
          lease.release();
        }
      }
      expect(classifySecretStoreLayout(fixture.stateDir, fixture.baseDir).status).toBe("v2");
      expect(profile).toHaveBeenCalled();
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, EffectNodeCrypto.layer))),
);

function rejectStoreBirths() {
  const open = Native.openSkillTreeNative;
  return vi.spyOn(Native, "openSkillTreeNative").mockImplementation((...args) => {
    const bundle = open(...args);
    bundle.native.checkStoreBirth = () => {
      throw new Native.SkillTreeNativeError({ call: "creation-mode", reason: "unsupported" });
    };
    return bundle;
  });
}

it.effect.each(["absent userdata", "missing locks"] as const)(
  "recovers %s with private coordination files",
  (image) =>
    Effect.gen(function* () {
      const fixture = yield* acquireIsolatedHomeFixture("t3-recovery-coordination-", {
        createBaseDir: true,
        createStateDir: image === "missing locks",
      });
      if (image === "absent userdata") {
        const keys = NodePath.join(fixture.baseDir, "private-keys");
        NodeFS.mkdirSync(keys, 0o700);
        NodeFS.writeFileSync(NodePath.join(keys, ".server-secret-store-key.v1.next"), "T3S", {
          mode: 0o600,
        });
      }
      const { run } = fixtureCli(fixture);
      using _native = rejectStoreBirths();
      const recovered = yield* Effect.result(run("recover"));
      expect(recovered._tag).toBe("Success");
      for (const lock of [
        ownershipLockPath(fixture.stateDir),
        secretStoreLockPath(fixture.stateDir),
      ])
        expect(NodeFS.statSync(lock).mode & 0o7777).toBe(0o600);
      expect(classifySecretStoreLayout(fixture.stateDir, fixture.baseDir).status).toBe("legacy");
      expect(
        NodeFS.existsSync(
          NodePath.join(fixture.baseDir, "private-keys", ".server-secret-store-key.v1.next"),
        ),
      ).toBe(false);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, EffectNodeCrypto.layer))),
);

it.effect.each(["upgrade", "recover", "startup cleanup"] as const)(
  "refuses a second SQLite lock directory before any birth during %s",
  (operation) =>
    Effect.gen(function* () {
      const fixture = yield* acquireIsolatedHomeFixture("t3-secondary-lock-birth-", {
        createStateDir: true,
      });
      NodeFS.mkdirSync(NodePath.join(fixture.stateDir, "secrets"), 0o700);
      using _profile = admitFixtureConversion(fixture.baseDir);
      if (operation === "startup cleanup") {
        yield* interruptTransition(fixture, "upgrade", "v2_cleanup:after-rename");
        yield* holdServerOwnershipLock(NodePath.join(fixture.stateDir, "server-runtime.json"));
      }
      const other = NodePath.join(fixture.baseDir, "auxiliary");
      NodeFS.mkdirSync(other, 0o700);
      const database = NodePath.join(other, "statev2.sqlite");
      NodeFS.writeFileSync(database, "", { mode: 0o600 });
      NodeFS.symlinkSync(database, NodePath.join(fixture.stateDir, "statev2.sqlite"));
      const before = homeFingerprint(fixture.baseDir);
      if (operation === "startup cleanup")
        expect((yield* Effect.flip(finishOwnedSecretStoreCleanup(fixture))).reason).toBe(
          "unsafe_home",
        );
      else
        expect((yield* Effect.flip(fixtureCli(fixture).run(operation))).message).toContain(
          "(unsafe_home)",
        );
      expect.soft(NodeFS.existsSync(secretStoreLockPath(other))).toBe(false);
      expect(homeFingerprint(fixture.baseDir)).toBe(before);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, EffectNodeCrypto.layer))),
);

it.effect.each(["state", "store", "key directory", "key file"] as const)(
  "rejects a same-device submount at the %s on both conversion entries before coordination",
  (slot) =>
    Effect.gen(function* () {
      const fixture = yield* acquireIsolatedHomeFixture("t3-storage-attachment-", {
        createStateDir: true,
      });
      const legacy = NodePath.join(fixture.stateDir, "secrets");
      NodeFS.mkdirSync(legacy, 0o700);
      using _profile = admitFixtureConversion(fixture.baseDir);
      const { run, commands } = fixtureCli(fixture);
      yield* run("upgrade");
      for (const command of ["downgrade", "upgrade"] as const) {
        if (command === "upgrade") yield* run("downgrade");
        const source =
          command === "upgrade" ? legacy : NodePath.join(fixture.stateDir, "secrets-v2");
        const keys = NodePath.join(fixture.baseDir, "private-keys");
        const target = {
          state: fixture.stateDir,
          store: source,
          "key directory": keys,
          "key file": NodePath.join(keys, "server-secret-store-key.v1"),
        }[slot];
        const ino = NodeFS.statSync(target, { bigint: true }).ino;
        const before = homeFingerprint(fixture.baseDir);
        const probes = commands.length;
        const open = Native.openSkillTreeNative;
        using _native = vi.spyOn(Native, "openSkillTreeNative").mockImplementation((...args) => {
          const bundle = open(...args);
          const n = bundle.native;
          const mount = n.storeMount;
          n.storeMount = (fd) => {
            const facts = mount(fd);
            return n.stat(fd).ino === ino ? { ...facts, id: facts.id + "-bind" } : facts;
          };
          return bundle;
        });
        const refused = yield* Effect.flip(run(command));
        expect(refused.message).toMatch(/Conversion refused \(unsupported_filesystem\)/);
        expect(commands.length).toBe(probes);
        yield* Effect.promise(() =>
          expect(
            runSecretStoreTransition({
              ...fixture,
              command,
              lease: { mode: "exclusive", assertHeld() {} },
            }),
          ).rejects.toMatchObject({ reason: "unsupported_filesystem" }),
        );
        expect(homeFingerprint(fixture.baseDir)).toBe(before);
      }
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, EffectNodeCrypto.layer))),
);

it.effect("reports a stopped conversion on a change of mount across the layout handoff", () =>
  Effect.gen(function* () {
    const fixture = yield* acquireIsolatedHomeFixture("t3-conversion-mount-handoff-", {
      createStateDir: true,
    });
    const source = NodePath.join(fixture.stateDir, "secrets");
    NodeFS.mkdirSync(source, 0o700);
    using profile = admitFixtureConversion(fixture.baseDir);
    profile
      .mockImplementationOnce((native, fd) => native.storeMount(fd).id)
      .mockReturnValue("another-mount");
    const result = yield* Effect.result(fixtureCli(fixture).run("upgrade"));
    expect.soft(result._tag === "Failure" && result.failure.message).toMatch(/Conversion stopped/);
    expect.soft(NodeFS.lstatSync(source).isDirectory()).toBe(true);
    expect.soft(NodeFS.existsSync(NodePath.join(fixture.baseDir, "private-keys"))).toBe(false);
    expect
      .soft(NodeFS.existsSync(NodePath.join(fixture.stateDir, "secret-store-layout.json")))
      .toBe(false);
    expect(NodeFS.existsSync(NodePath.join(fixture.stateDir, "server-owner.sqlite"))).toBe(true);
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, EffectNodeCrypto.layer))),
);

it.effect.each([
  ["recover", "upgrade", "upgrade_prepare:after-rename", "legacy"],
  ["startup", "upgrade", "v2_cleanup:after-rename", "v2"],
  ["recover", "upgrade", "upgrade_prepare-marker:after-sync", "legacy"],
  ["recover", "downgrade", "downgrade_prepare-marker:after-sync", "v2"],
  ["startup", "upgrade", "upgrade_prepare-marker:after-sync", "legacy"],
  ["startup", "downgrade", "downgrade_prepare-marker:after-sync", "v2"],
] as const)("%s recreates missing locks after %s at %s", ([entry, direction, cut, stable]) =>
  Effect.gen(function* () {
    const fixture = yield* acquireIsolatedHomeFixture("t3-owned-recovery-birth-", {
      createStateDir: true,
    });
    const legacy = NodePath.join(fixture.stateDir, "secrets");
    NodeFS.mkdirSync(legacy, 0o700);
    NodeFS.writeFileSync(
      NodePath.join(legacy, NodeCrypto.hash("sha256", "lock fixture") + ".bin"),
      NodeCrypto.randomBytes(17),
      { mode: 0o600 },
    );
    {
      using _profile = admitFixtureConversion(fixture.baseDir);
      if (direction === "downgrade")
        expect(yield* conversionResult(fixture, "direct", "upgrade")).toBe("converted");
      yield* interruptTransition(fixture, direction, cut);
    }
    const layoutLock = secretStoreLockPath(fixture.stateDir);
    const owner = ownershipLockPath(fixture.stateDir);
    NodeFS.unlinkSync(layoutLock);
    expect(NodeFS.existsSync(owner)).toBe(false);
    const next = NodePath.join(fixture.stateDir, "secret-store-layout.json.next");
    const scratch = cut.endsWith("-marker:after-sync");
    const source = stable === "legacy" ? legacy : NodePath.join(fixture.stateDir, "secrets-v2");
    const before = homeFingerprint(source);
    const acl = scratch && HostProcess.Platform.defaultValue() === "darwin";
    const options = { env: fixture.childEnv(), stdio: "pipe" as const };
    if (acl)
      NodeChildProcess.execFileSync(
        "/bin/chmod",
        ["+a", "everyone deny delete", fixture.stateDir],
        options,
      );
    try {
      using profile = vi.spyOn(Storage, "qualifyConversionVolume");
      if (scratch) {
        expect(NodeFS.existsSync(next)).toBe(true);
        expect((yield* Effect.promise(() => statusSecretStore(fixture))).action).toBe(
          "discard-marker-temp",
        );
        expect(NodeFS.existsSync(layoutLock)).toBe(false);
      }
      if (entry === "startup") {
        expect(classifySecretStoreLayout(fixture.stateDir, fixture.baseDir).status).toBe(
          `${stable}_cleanup`,
        );
        yield* holdServerOwnershipLock(NodePath.join(fixture.stateDir, "server-runtime.json"));
      }
      const recover =
        entry === "startup"
          ? finishOwnedSecretStoreCleanup(fixture).pipe(Effect.mapError((cause) => cause.reason))
          : fixtureCli(fixture)
              .run("recover")
              .pipe(
                Effect.asVoid,
                Effect.mapError((cause) => cause.message),
              );
      if (!scratch) {
        using _native = rejectStoreBirths();
        const blocked = yield* Effect.result(recover);
        expect(blocked._tag).toBe("Failure");
        expect(NodeFS.existsSync(layoutLock)).toBe(true);
        expect(homeFingerprint(source)).toBe(before);
      }
      const recovered = yield* Effect.result(recover);
      expect(recovered._tag === "Failure" ? recovered.failure : "recovered").toBe("recovered");
      if (entry === "recover") expect(NodeFS.statSync(owner).mode & 0o7777).toBe(0o600);
      expect(NodeFS.statSync(layoutLock).mode & 0o7777).toBe(0o600);
      expect(NodeFS.existsSync(next)).toBe(false);
      expect(homeFingerprint(source)).toBe(before);
      expect(classifySecretStoreLayout(fixture.stateDir, fixture.baseDir).status).toBe(stable);
      expect(profile).not.toHaveBeenCalled();
    } finally {
      if (acl) NodeChildProcess.execFileSync("/bin/chmod", ["-N", fixture.stateDir], options);
    }
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, EffectNodeCrypto.layer))),
);

const conversionEntries = (["upgrade", "downgrade"] as const).flatMap((command) =>
  (["CLI", "direct"] as const).map((entry) => ({ command, entry })),
);

const darwinRestrictions = {
  immutable: ["/usr/bin/chflags", ["uchg"], ["nouchg"]],
  append: ["/usr/bin/chflags", ["uappnd"], ["nouappnd"]],
  "delete ACL": ["/bin/chmod", ["+a", "everyone deny delete"], ["-N"]],
} as const;

it.effect.each(["futimens", "fstatfs", "fstatfs$INODE64", "fstatfs/private-label"])(
  "redacts the native staging diagnostic for %s",
  (call) =>
    Effect.gen(function* () {
      const fixture = yield* acquireIsolatedHomeFixture("t3-native-diagnostic-", {
        createStateDir: true,
      });
      using _profile = admitFixtureConversion(fixture.baseDir);
      const source = NodePath.join(fixture.stateDir, "secrets");
      NodeFS.mkdirSync(source, 0o700);
      NodeFS.writeFileSync(
        NodePath.join(source, NodeCrypto.hash("sha256", "mtime") + ".bin"),
        "record",
        { mode: 0o600 },
      );
      let staged = false,
        injected = false;
      const refuse = () => {
        injected = true;
        throw new Native.SkillTreeNativeError({ call, code: "EIO", reason: "io" });
      };
      const open = Native.openSkillTreeNative;
      using _open = vi.spyOn(Native, "openSkillTreeNative").mockImplementation((...args) => {
        const bundle = open(...args);
        const { setModifiedTime, storeMount } = bundle.native;
        bundle.native.setModifiedTime = (...args) => {
          staged = true;
          if (call === "futimens" && !injected) refuse();
          setModifiedTime(...args);
        };
        bundle.native.storeMount = (fd) => {
          if (staged && !injected) refuse();
          return storeMount(fd);
        };
        return bundle;
      });
      const { message } = yield* Effect.flip(fixtureCli(fixture).run("upgrade"));
      expect(injected).toBe(true);
      expect(message).toContain("EIO");
      if (call.includes("/")) expect(message).not.toContain(call);
      else expect(message).toContain(call + " EIO");
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, EffectNodeCrypto.layer))),
);

it.effect.each([
  ["upgrade", true],
  ["downgrade", true],
  ["upgrade", false],
  ["downgrade", false],
] as const)(
  "reports the original format and next command for %s when settlement is %s",
  ([direction, owned]) =>
    Effect.gen(function* () {
      const fixture = yield* acquireIsolatedHomeFixture("t3-prepare-cli-", {
        createStateDir: true,
      });
      using _profile = admitFixtureConversion(fixture.baseDir);
      const upgrade = direction === "upgrade";
      const legacy = NodePath.join(fixture.stateDir, "secrets");
      NodeFS.mkdirSync(legacy, 0o700);
      const record = NodeCrypto.hash("sha256", "settlement") + ".bin";
      NodeFS.writeFileSync(NodePath.join(legacy, record), "record", { mode: 0o600 });
      const { run } = fixtureCli(fixture);
      if (!upgrade) yield* run("upgrade");
      const source = upgrade ? legacy : NodePath.join(fixture.stateDir, "secrets-v2");
      const before = homeFingerprint(source);
      const token = "11111111-2222-4333-8444-555555555555.tmp";
      NodeFS.writeFileSync(
        NodePath.join(source, upgrade ? record + "." + token : ".record." + token),
        "",
        { mode: 0o600 },
      );
      const marker = NodePath.join(fixture.stateDir, "secret-store-layout.json");
      const open = Native.openSkillTreeNative;
      using _open = vi.spyOn(Native, "openSkillTreeNative").mockImplementation((...args) => {
        const library = open(...args);
        library.native.setModifiedTime = () => {
          if (!owned) {
            const { operationId } = JSON.parse(NodeFS.readFileSync(marker, "utf8"));
            NodeFS.writeFileSync(
              NodePath.join(fixture.stateDir, ".secret-store-transition", operationId, "foreign"),
              "",
              { mode: 0o600 },
            );
          }
          throw new Native.SkillTreeNativeError({ call: "futimens", reason: "io", code: "EPERM" });
        };
        return library;
      });
      const { message } = yield* Effect.flip(run(direction));
      expect(message).toContain("(unreadable_image)");
      expect(message).toContain("futimens EPERM");
      expect(message).toContain("t3 secrets-store status --base-dir " + fixture.baseDir);
      expect(message).toContain("Owned scratch sweep completed.");
      expect(homeFingerprint(source)).toBe(before);
      const retry = "t3 secrets-store " + direction + " --base-dir " + fixture.baseDir;
      const recover = "t3 secrets-store recover --base-dir " + fixture.baseDir;
      if (owned) {
        expect(message).toContain("Prepare aborted");
        expect(message).toContain("Original " + (upgrade ? "V1" : "V2") + " store is stable");
        expect(message).toContain("Key retained.");
        expect(message).toContain(retry);
        expect(message).not.toContain(recover);
        expect(JSON.parse(NodeFS.readFileSync(marker, "utf8")).phase).toBe(
          upgrade ? "legacy" : "v2",
        );
      } else {
        expect(message).toContain("Conversion stopped");
        expect(message).toContain(recover);
        expect(message).not.toContain(retry);
        expect(JSON.parse(NodeFS.readFileSync(marker, "utf8")).phase).toBe(direction + "_prepare");
      }
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, EffectNodeCrypto.layer))),
);

const conversionResult = Effect.fn("test.conversionResult")(function* (
  fixture: IsolatedHomeFixture,
  entry: "CLI" | "direct",
  command: "upgrade" | "downgrade",
  disposition?: "Conversion stopped" | "Prepare aborted",
) {
  if (entry === "CLI") {
    const result = yield* Effect.result(fixtureCli(fixture).run(command));
    if (result._tag === "Success") return "converted";
    if (disposition) expect(result.failure.message).toMatch(new RegExp("^" + disposition + " "));
    return /\((\w+)\)/.exec(result.failure.message)?.[1];
  }
  return yield* Effect.promise(async () => {
    const lease = acquireLayoutLock(fixture.stateDir, {
      mode: "exclusive",
      busyTimeoutMs: 0,
      createIfMissing: true,
    });
    try {
      await runSecretStoreTransition({ ...fixture, command, lease });
      return "converted";
    } catch (cause) {
      return diskReason(cause);
    } finally {
      lease.release();
    }
  });
});

it.effect.each([
  "immutable",
  "append",
  "delete ACL",
  "project",
  "submount",
  "unwritable directory",
] as const)(
  "preserves the original before commit for %s through CLI and direct conversion",
  (blocker) =>
    Effect.gen(function* () {
      for (const { command, entry } of conversionEntries) {
        const fixture = yield* acquireIsolatedHomeFixture("t3-conversion-blockers-", {
          createStateDir: true,
        });
        using _profile = admitFixtureConversion(fixture.baseDir);
        const legacy = NodePath.join(fixture.stateDir, "secrets");
        NodeFS.mkdirSync(legacy, 0o700);
        const name = NodeCrypto.hash("sha256", "conversion operand") + ".bin";
        NodeFS.writeFileSync(NodePath.join(legacy, name), "original", { mode: 0o600 });
        const { run } = fixtureCli(fixture);
        if (command === "downgrade") yield* run("upgrade");
        const source =
          command === "upgrade" ? legacy : NodePath.join(fixture.stateDir, "secrets-v2");
        const record = NodePath.join(source, name);
        let earlyHome;
        if (blocker === "unwritable directory") {
          if (entry === "direct")
            acquireLayoutLock(fixture.stateDir, {
              mode: "exclusive",
              busyTimeoutMs: 0,
              createIfMissing: true,
            }).release();
          NodeFS.chmodSync(source, 0o500);
          earlyHome = homeFingerprint(fixture.baseDir);
        }
        const original = homeFingerprint(source);
        const inode = NodeFS.statSync(record, { bigint: true }).ino;
        const physical =
          HostProcess.Platform.defaultValue() === "darwin" &&
          (blocker === "immutable" || blocker === "append" || blocker === "delete ACL")
            ? darwinRestrictions[blocker]
            : undefined;
        using restrictions = new DisposableStack();
        if (physical) {
          const [utility, apply, clear] = physical;
          const options = { env: fixture.childEnv(), stdio: "pipe" as const };
          NodeChildProcess.execFileSync(utility, [...apply, record], options);
          restrictions.defer(() => {
            // A regression can move the original into a parked directory before failing.
            const path = NodeFS.readdirSync(fixture.baseDir, { recursive: true, encoding: "utf8" })
              .map((member) => NodePath.join(fixture.baseDir, member))
              .find((member) => NodeFS.lstatSync(member, { bigint: true }).ino === inode);
            if (path) NodeChildProcess.execFileSync(utility, [...clear, path], options);
          });
        }
        const open = Native.openSkillTreeNative;
        using _native = vi.spyOn(Native, "openSkillTreeNative").mockImplementation((...args) => {
          const library = open(...args);
          const n = library.native;
          if (blocker === "submount") {
            const mount = n.storeMount;
            n.storeMount = (fd) => {
              const facts = mount(fd);
              return n.stat(fd).ino === inode ? { ...facts, id: facts.id + "-bind" } : facts;
            };
          } else if (!physical && blocker !== "unwritable directory") {
            const allowed = n.checkStoreOperand;
            n.checkStoreOperand = (fd, dir) => {
              if (n.stat(fd).ino === inode)
                throw new Native.SkillTreeNativeError({
                  call: blocker,
                  code: "EPERM",
                  reason: "io",
                });
              allowed(fd, dir);
            };
          }
          return library;
        });
        try {
          const settled = blocker !== "submount" && blocker !== "unwritable directory";
          const disposition = settled
            ? "Prepare aborted"
            : blocker === "submount"
              ? "Conversion stopped"
              : undefined;
          const result = yield* conversionResult(fixture, entry, command, disposition);
          const expected =
            blocker === "submount"
              ? "unsupported_filesystem"
              : blocker === "unwritable directory" && command === "downgrade"
                ? "unexpected_layout"
                : "unreadable_image";
          expect.soft(result).toBe(expected);
          if (earlyHome) expect(homeFingerprint(fixture.baseDir)).toBe(earlyHome);
          const sourceExists = NodeFS.lstatSync(source, { throwIfNoEntry: false })?.isDirectory();
          expect.soft(sourceExists).toBe(true);
          if (sourceExists) expect.soft(homeFingerprint(source)).toBe(original);
          const marker = NodePath.join(fixture.stateDir, "secret-store-layout.json");
          if (blocker !== "unwritable directory") {
            const stable = command === "upgrade" ? "legacy" : "v2";
            expect(JSON.parse(NodeFS.readFileSync(marker, "utf8")).phase).toBe(
              settled ? stable : `${command}_prepare`,
            );
            const qualifications = _profile.mock.calls.length;
            yield* run("recover");
            expect(_profile.mock.calls.length).toBe(qualifications);
            expect(homeFingerprint(source)).toBe(original);
          }
        } finally {
          if (
            blocker === "unwritable directory" &&
            NodeFS.statSync(source, { throwIfNoEntry: false })?.isDirectory()
          )
            NodeFS.chmodSync(source, 0o700);
        }
      }
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, EffectNodeCrypto.layer))),
);

it.effect.each([
  "base",
  "state",
  "retiring store",
  "transition root",
  "operation",
  "candidate",
  "key directory",
  "key file",
  "fence",
  "original inode",
  "original change time",
] as const)("rechecks %s at the commit-marker boundary", (slot) =>
  Effect.gen(function* () {
    for (const { command, entry } of conversionEntries) {
      if (slot === "fence" && command === "upgrade") continue;
      const fixture = yield* acquireIsolatedHomeFixture("t3-commit-endpoints-", {
        createStateDir: true,
      });
      using _profile = admitFixtureConversion(fixture.baseDir);
      const legacy = NodePath.join(fixture.stateDir, "secrets");
      NodeFS.mkdirSync(legacy, 0o700);
      const name = NodeCrypto.hash("sha256", "commit operand") + ".bin";
      const file = NodePath.join(legacy, name);
      NodeFS.writeFileSync(file, "original", { mode: 0o600 });
      NodeFS.utimesSync(file, 1700000000, 1700000000);
      if (command === "downgrade") yield* fixtureCli(fixture).run("upgrade");
      const source = command === "upgrade" ? legacy : NodePath.join(fixture.stateDir, "secrets-v2");
      const original = homeFingerprint(source);
      const marker = NodePath.join(fixture.stateDir, "secret-store-layout.json");
      let prepare: string | undefined;
      let blocked: bigint | undefined;
      const sync = StoreFile.prototype.sync;
      using _sync = vi.spyOn(StoreFile.prototype, "sync").mockImplementation(function (
        this: StoreFile,
        stage,
        fault,
      ) {
        sync.call(this, stage, (boundary) => {
          fault(boundary);
          if (boundary !== `${command}_commit-marker:after-sync`) return;
          const bytes = NodeFS.readFileSync(marker);
          const journal = JSON.parse(bytes.toString("utf8"));
          expect(journal.phase).toBe(`${command}_prepare`);
          prepare = NodeCrypto.hash("sha256", bytes);
          const root = NodePath.join(fixture.stateDir, ".secret-store-transition");
          const op = NodePath.join(root, journal.operationId);
          const keys = NodePath.join(fixture.baseDir, "private-keys");
          if (slot === "original inode" || slot === "original change time") {
            const leaf = NodePath.join(source, name);
            if (slot === "original inode") {
              const backup = NodePath.join(fixture.fixtureRoot, "prior");
              NodeFS.renameSync(leaf, backup);
              NodeFS.copyFileSync(backup, leaf);
              NodeFS.utimesSync(leaf, 1700000000, 1700000000);
            } else {
              NodeFS.chmodSync(leaf, 0o400);
              NodeFS.chmodSync(leaf, 0o600);
            }
          } else {
            const target = {
              base: fixture.baseDir,
              state: fixture.stateDir,
              "retiring store": source,
              "transition root": root,
              operation: op,
              candidate: NodePath.join(op, command === "upgrade" ? "v2.next" : "v1.next"),
              "key directory": keys,
              "key file": NodePath.join(keys, "server-secret-store-key.v1"),
              fence: legacy,
            }[slot];
            blocked = NodeFS.statSync(target, { bigint: true }).ino;
          }
        });
      });
      const open = Native.openSkillTreeNative;
      using _native = vi.spyOn(Native, "openSkillTreeNative").mockImplementation((...args) => {
        const bundle = open(...args);
        const n = bundle.native;
        const allowed = n.checkStoreOperand;
        n.checkStoreOperand = (fd, dir) => {
          if (blocked === n.stat(fd).ino)
            throw new Native.SkillTreeNativeError({
              call: "delete ACL",
              code: "EPERM",
              reason: "io",
            });
          allowed(fd, dir);
        };
        return bundle;
      });
      const changed = slot === "original inode" || slot === "original change time";
      const blockedCursor = slot === "base" || slot === "state";
      const settled = !changed && !blockedCursor;
      const disposition = changed ? undefined : settled ? "Prepare aborted" : "Conversion stopped";
      const reason = yield* conversionResult(fixture, entry, command, disposition);
      expect(prepare).toBeDefined();
      expect(reason).toBe(changed ? "manifest_mismatch" : "unreadable_image");
      const bytes = NodeFS.readFileSync(marker);
      const journal = JSON.parse(bytes.toString("utf8"));
      if (settled) expect(journal.phase).toBe(command === "upgrade" ? "legacy" : "v2");
      else expect(NodeCrypto.hash("sha256", bytes)).toBe(prepare);
      if (blockedCursor) {
        expect(JSON.parse(NodeFS.readFileSync(marker + ".next", "utf8"))).toMatchObject({
          ...journal,
          retirement: { digest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/) },
        });
        expect((yield* Effect.promise(() => statusSecretStore(fixture))).action).toBe(
          "discard-marker-temp",
        );
      } else expect(NodeFS.existsSync(marker + ".next")).toBe(false);
      expect(homeFingerprint(source)).toBe(original);
    }
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, EffectNodeCrypto.layer))),
);

const interruptTransition = (
  fixture: IsolatedHomeFixture,
  command: "upgrade" | "downgrade",
  boundary: string,
  previousBuild?: string,
) =>
  Effect.promise(async () => {
    const lease = acquireLayoutLock(fixture.stateDir, {
      mode: "exclusive",
      busyTimeoutMs: 0,
      createIfMissing: true,
    });
    const cut = new Error("fixture interrupted transition");
    try {
      await runSecretStoreTransition({
        ...fixture,
        command,
        lease,
        ...(previousBuild === undefined ? {} : { previousBuild }),
        fault: (step) => {
          if (step === boundary) throw cut;
        },
      });
      throw new Error("Expected a conversion cut.");
    } catch (cause) {
      if (cause !== cut) throw cause;
    } finally {
      lease.release();
    }
  });

it.effect.each(["wide key directory", "corrupt live key"] as const)(
  "legacy status names the upgrade refusal for %s without writing",
  (kind) =>
    Effect.gen(function* () {
      const fixture = yield* acquireIsolatedHomeFixture("t3-legacy-key-refusal-", {
        createStateDir: true,
      });
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      NodeFS.mkdirSync(NodePath.join(fixture.stateDir, "secrets"), 0o700);
      const keys = path.join(fixture.baseDir, "private-keys");
      yield* fs.makeDirectory(keys, { mode: kind === "wide key directory" ? 0o755 : 0o700 });
      if (kind === "corrupt live key") {
        yield* fs.writeFileString(path.join(keys, "server-secret-store-key.v1"), "invalid", {
          mode: 0o600,
        });
      }
      const before = (yield* fs.readDirectory(fixture.baseDir, { recursive: true })).toSorted();
      const output: string[] = [];
      using _profile = admitFixtureConversion(fixture.baseDir);
      const { run } = fixtureCli(fixture);
      yield* run("status").pipe(
        Effect.provideService(Console.Console, {
          ...console,
          log: (line) => output.push(String(line)),
        }),
      );
      expect.soft(output.join("\n")).toContain("Secret store: legacy (V1).");
      expect.soft(output.join("\n")).toContain("No recovery is needed.");
      expect.soft(output.join("\n")).toContain("Upgrade is blocked (key_unavailable).");
      const error = yield* Effect.flip(run("upgrade"));
      expect(error.message).toContain("(key_unavailable)");
      expect((yield* fs.readDirectory(fixture.baseDir, { recursive: true })).toSorted()).toEqual(
        before,
      );
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, EffectNodeCrypto.layer))),
);

it.effect(
  "known-new upgrade precedes rollback proof and an initialized store requires the pinned build",
  () =>
    Effect.gen(function* () {
      const fixture = yield* acquireIsolatedHomeFixture("t3-no-rollback-build-", {
        createBaseDir: true,
      });
      using _profile = admitFixtureConversion(fixture.baseDir);
      const { run } = fixtureCli(fixture);
      const fs = yield* FileSystem.FileSystem;
      const error = yield* Effect.flip(run("upgrade", { previousBuild: Option.some("0.1.999") }));
      expect(error.message).toContain("(legacy_store_uninitialized)");
      expect(yield* fs.readDirectory(fixture.baseDir)).toEqual([]);
      const path = yield* Path.Path;
      const keys = path.join(fixture.baseDir, "private-keys");
      yield* fs.makeDirectory(keys, { mode: 0o700 });
      const temp = path.join(keys, ".server-secret-store-key.v1.next");
      yield* fs.writeFileString(temp, "T3S", { mode: 0o600 });
      yield* run("recover");
      expect(yield* fs.exists(temp)).toBe(false);
      yield* fs.makeDirectory(path.join(fixture.stateDir, "secrets"), {
        mode: 0o700,
        recursive: true,
      });
      const before = homeFingerprint(fixture.baseDir);
      const missing = yield* Effect.flip(run("upgrade", { previousBuild: Option.some("0.1.999") }));
      expect(missing.message).toContain("The exact installed runtime is missing or incomplete");
      expect(homeFingerprint(fixture.baseDir)).toBe(before);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, EffectNodeCrypto.layer))),
);

it.effect(
  "an admitted conversion respects a busy owner and an interrupted conversion needs recovery",
  () =>
    Effect.gen(function* () {
      const fixture = yield* acquireIsolatedHomeFixture("t3-busy-conversion-", {
        createStateDir: true,
      });
      using _profile = admitFixtureConversion(fixture.baseDir);
      const { run } = fixtureCli(fixture);
      const path = yield* Path.Path;
      NodeFS.mkdirSync(NodePath.join(fixture.stateDir, "secrets"), 0o700);
      yield* holdServerOwnershipLock(path.join(fixture.stateDir, "server-runtime.json"));
      const error = yield* Effect.flip(run("upgrade"));
      expect(error.message).toContain("(busy)");
      yield* interruptTransition(fixture, "upgrade", "upgrade_commit:after-rename");
      expect((yield* Effect.flip(run("upgrade"))).message).toContain("(layout_recovery)");
      expect((yield* Effect.flip(run("recover"))).message).toContain("(busy)");
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, EffectNodeCrypto.layer))),
);

it.effect("upgrade names an unsafe home, unsupported filesystem and unproved legacy temp", () =>
  Effect.gen(function* () {
    const fixture = yield* acquireIsolatedHomeFixture("t3-conversion-refusals-", {
      createStateDir: true,
    });
    using _profile = admitFixtureConversion(fixture.baseDir);
    const { run } = fixtureCli(fixture);
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const alias = path.join(fixture.fixtureRoot, "alias");
    yield* fs.symlink(fixture.baseDir, alias);
    expect((yield* Effect.flip(run("upgrade", { baseDir: Option.some(alias) }))).message).toContain(
      "(unsafe_home)",
    );
    const unsupported = yield* Effect.flip(
      run("upgrade").pipe(Effect.provideService(HostProcess.Architecture, "arm")),
    );
    expect(unsupported.message).toContain("(unsupported_filesystem)");
    const legacy = path.join(fixture.stateDir, "secrets");
    const outside = path.join(fixture.fixtureRoot, "separate-fixture-file");
    yield* fs.makeDirectory(legacy, { mode: 0o700 });
    yield* fs.writeFileString(outside, "fixture", { mode: 0o600 });
    const unproved = path.join(legacy, "opaque.bin.0e12fc08-6df3-4ccc-a4c1-10cd40322a2f.tmp");
    yield* fs.link(outside, unproved);
    const cleanup = yield* Effect.flip(run("upgrade"));
    expect(cleanup.message).toContain("(unexpected_artifact)");
    expect(yield* fs.exists(unproved)).toBe(true);
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, EffectNodeCrypto.layer))),
);

it.effect("an owned 0775 home converts in both directions while store entries stay private", () =>
  Effect.gen(function* () {
    const fixture = yield* acquireIsolatedHomeFixture("t3-group-home-", { createStateDir: true });
    using _profile = admitFixtureConversion(fixture.baseDir);
    const { run } = fixtureCli(fixture);
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const output: string[] = [];
    yield* fs.chmod(fixture.baseDir, 0o775);
    yield* fs.chmod(fixture.stateDir, 0o775);
    const legacy = path.join(fixture.stateDir, "secrets");
    yield* fs.makeDirectory(legacy, { mode: 0o700 });
    yield* fs.writeFileString(path.join(legacy, "fixture.bin"), "fixture", { mode: 0o600 });
    yield* run("status").pipe(
      Effect.provideService(Console.Console, {
        ...globalThis.console,
        log: (...args) => {
          output.push(args.join(" "));
        },
      }),
    );
    expect(output.join("\n")).toContain("Secret store: legacy (V1)");
    yield* run("upgrade");
    const keys = path.join(fixture.baseDir, "private-keys");
    const sealed = path.join(fixture.stateDir, "secrets-v2");
    for (const [member, mode] of [
      [fixture.baseDir, 0o775],
      [fixture.stateDir, 0o775],
      [keys, 0o700],
      [sealed, 0o700],
      [legacy, 0o600],
      [path.join(keys, "server-secret-store-key.v1"), 0o600],
      [path.join(sealed, "fixture.bin"), 0o600],
    ] as const) {
      expect((yield* fs.stat(member)).mode & 0o7777).toBe(mode);
    }
    yield* fs.chmod(keys, 0o755);
    expect((yield* Effect.flip(run("downgrade"))).message).toContain("(key_unavailable)");
    yield* fs.chmod(keys, 0o700);
    yield* run("downgrade");
    expect(yield* fs.readFileString(path.join(legacy, "fixture.bin"))).toBe("fixture");
    expect((yield* fs.stat(fixture.stateDir)).mode & 0o7777).toBe(0o775);
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, EffectNodeCrypto.layer))),
);

it.effect.each(["status", "upgrade", "recover", "downgrade"] as const)(
  "rejects a missing or blank explicit --base-dir before resolving %s",
  (command) =>
    Effect.gen(function* () {
      for (const baseDir of [Option.none(), Option.some("   ")]) {
        const error = yield* Effect.flip(runSecretsStore(command, { baseDir }));
        expect(error.message).toContain("--base-dir");
      }
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, EffectNodeCrypto.layer))),
);

it.effect.each(["previousBuild", "desktopRollback"] as const)(
  "recover rejects a rollback override %s before resolving the home",
  (flag) =>
    Effect.gen(function* () {
      const fixture = yield* acquireIsolatedHomeFixture("t3-recover-flag-");
      const error = yield* Effect.flip(
        runSecretsStore("recover", {
          baseDir: Option.some(fixture.baseDir),
          [flag]: Option.some("2.1.0"),
        }),
      );
      expect(error.message).toContain("recover accepts only --base-dir");
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, EffectNodeCrypto.layer))),
);

it.effect("reads the Linux manager's UnitPath through the CLI fixture", () =>
  Effect.gen(function* () {
    const fixture = yield* acquireIsolatedHomeFixture("t3-store-unit-path-");
    const { runner, commands, managerUnitDir } = fixtureCli(fixture);
    const path = yield* Path.Path;
    const unitPath = yield* resolveInstalledBootServiceUnitPath({
      platform: "linux",
      path,
      homeDir: fixture.homeDir,
      uid: 501,
      env: { XDG_RUNTIME_DIR: fixture.xdgRuntimeDir, XDG_CONFIG_HOME: fixture.xdgConfigHome },
      runner,
    });
    expect(unitPath).toBe(path.join(managerUnitDir, BOOT_SERVICE_SYSTEMD_UNIT));
    expect(commands).toEqual([["busctl", ...linuxUnitPathArgs]]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("converts and downgrades through the CLI with only read-only fake manager probes", () =>
  Effect.gen(function* () {
    const fixture = yield* acquireIsolatedHomeFixture("t3-store-cli-", { createStateDir: true });
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    using _profile = admitFixtureConversion(fixture.baseDir);
    const { run, commands } = fixtureCli(fixture);
    yield* run("status");
    expect(yield* fs.readDirectory(fixture.stateDir)).toEqual([]);
    expect(commands).toEqual([]);

    const legacy = path.join(fixture.stateDir, "secrets");
    yield* fs.makeDirectory(legacy, { mode: 0o700 });
    const record = path.join(legacy, "opaque.bin");
    yield* fs.writeFile(record, Uint8Array.of(0, 0xff), { mode: 0o600 });
    const privateKeys = path.join(fixture.baseDir, "private-keys");
    yield* fs.makeDirectory(privateKeys, { mode: 0o700 });
    const unpublishedKey = path.join(privateKeys, ".server-secret-store-key.v1.next");
    yield* fs.writeFileString(unpublishedKey, "T3SK", { mode: 0o600 });
    yield* run("recover");
    expect(yield* fs.readDirectory(privateKeys)).toEqual([]);
    expect(yield* fs.exists(path.join(fixture.stateDir, "secret-store-layout.json"))).toBe(false);
    expect(Array.from(yield* fs.readFile(record))).toEqual([0, 0xff]);
    yield* fs.link(record, `${record}.0e12fc08-6df3-4ccc-a4c1-10cd40322a2f.tmp`);
    yield* run("upgrade");
    expect(classifySecretStoreLayout(fixture.stateDir).status).toBe("v2");
    const delivery = path.join(fixture.stateDir, "secret-request-files");
    yield* fs.makeDirectory(delivery, { mode: 0o700 });
    yield* fs.writeFileString(path.join(delivery, "synthetic"), "fixture", { mode: 0o600 });
    yield* run("downgrade");
    expect(classifySecretStoreLayout(fixture.stateDir).status).toBe("legacy");
    expect(Array.from(yield* fs.readFile(path.join(legacy, "opaque.bin")))).toEqual([0, 0xff]);
    expect(yield* fs.exists(path.join(delivery, "synthetic"))).toBe(true);
    expect(commands.length).toBeGreaterThan(0);

    yield* run("upgrade");
    yield* interruptTransition(fixture, "downgrade", "downgrade_commit:after-rename", "0.1.50");
    yield* run("recover");
    expect(classifySecretStoreLayout(fixture.stateDir).status).toBe("legacy");
    expect(Array.from(yield* fs.readFile(path.join(legacy, "opaque.bin")))).toEqual([0, 0xff]);
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, EffectNodeCrypto.layer))),
);
