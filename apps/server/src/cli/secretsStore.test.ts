// @effect-diagnostics nodeBuiltinImport:off - Snapshot the exact bytes and modes of disposable migration operands.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as EffectNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it, vi } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as Native from "../skills/skillTreeNative.ts";
import { admitFixtureConversion } from "../auth/secretStoreConversion.testkit.ts";
import { classifySecretStoreLayout } from "../auth/secretStoreLayout.ts";
import { acquireLayoutLock, secretStoreLockPath } from "../auth/SecretStoreLock.ts";
import {
  finishOwnedSecretStoreCleanup,
  runSecretStoreTransition,
} from "../auth/SecretStoreMigration.ts";
import {
  acquireIsolatedHomeFixture,
  type IsolatedHomeFixture,
} from "../auth/secretStoreIsolation.testkit.ts";
import {
  BOOT_SERVICE_UNIT_FILE,
  resolveInstalledBootServiceUnitPath,
} from "../cloud/bootService.ts";
import { holdServerOwnershipLock } from "../serverOwnership.ts";
import { runSecretsStore } from "./secretsStore.ts";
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

it.effect.each(["absent userdata", "empty legacy store", "restore journal"] as const)(
  "refuses production conversion read-only with %s on both entry points",
  (image) =>
    Effect.gen(function* () {
      for (const command of ["upgrade", "downgrade"] as const) {
        const fixture = yield* acquireIsolatedHomeFixture("t3-conversion-admission-", {
          createBaseDir: true,
          createStateDir: image !== "absent userdata",
        });
        if (image === "empty legacy store")
          NodeFS.mkdirSync(NodePath.join(fixture.stateDir, "secrets"), 0o700);
        if (image === "restore journal")
          NodeFS.writeFileSync(
            NodePath.join(fixture.stateDir, "environment-restore-journal.json"),
            "{}",
            { mode: 0o600 },
          );
        const before = homeFingerprint(fixture.baseDir);
        const reason = image === "restore journal" ? "restore_journal" : "unsupported_filesystem";
        const { run, commands } = fixtureCli(fixture);
        const cli = yield* Effect.result(run(command));
        const message =
          image === "restore journal"
            ? `Secret-store ${command} refused (restore_journal). Keep the server stopped. Run \`t3 backup recover --base-dir ${fixture.baseDir}\`.`
            : `Conversion refused (unsupported_filesystem). Qualified storage is macOS APFS or Linux ext4. Leave the home as it is. Run \`t3 secrets-store status --base-dir ${fixture.baseDir}\`.`;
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
              `Upgrade refused (legacy_store_uninitialized). Start the released V1 runtime once, stop it, then retry \`t3 secrets-store upgrade --base-dir ${fixture.baseDir}\`.`,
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

it.effect.each(["absent userdata", "missing locks"] as const)(
  "checks birth conditions before recovery creates %s",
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
      const before = homeFingerprint(fixture.baseDir);
      const open = Native.openSkillTreeNative;
      using _native = vi.spyOn(Native, "openSkillTreeNative").mockImplementation((...args) => {
        const library = open(...args);
        library.native.checkStoreBirth = () => {
          throw new Native.SkillTreeNativeError({ call: "creation-mode", reason: "unsupported" });
        };
        return library;
      });
      const result = yield* Effect.result(run("recover"));
      expect.soft(result._tag === "Failure").toBe(true);
      expect(homeFingerprint(fixture.baseDir)).toBe(before);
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

it.effect(
  "recovers an owned prepare with a missing lock independently of storage qualification",
  () =>
    Effect.gen(function* () {
      const fixture = yield* acquireIsolatedHomeFixture("t3-owned-recovery-birth-", {
        createStateDir: true,
      });
      NodeFS.mkdirSync(NodePath.join(fixture.stateDir, "secrets"), 0o700);
      {
        using _profile = admitFixtureConversion(fixture.baseDir);
        yield* interruptTransition(fixture, "upgrade", "upgrade_prepare:after-rename");
      }
      NodeFS.unlinkSync(secretStoreLockPath(fixture.stateDir));
      const before = homeFingerprint(fixture.baseDir);
      using profile = admitFixtureConversion(fixture.baseDir);
      profile.mockImplementation(() => {
        throw new Error("Recovery attempted conversion qualification.");
      });
      const { run } = fixtureCli(fixture);
      const open = Native.openSkillTreeNative;
      {
        using _native = vi.spyOn(Native, "openSkillTreeNative").mockImplementation((...args) => {
          const bundle = open(...args);
          bundle.native.checkStoreBirth = () => {
            throw new Native.SkillTreeNativeError({ call: "creation-mode", reason: "unsupported" });
          };
          return bundle;
        });
        const refused = yield* Effect.result(run("recover"));
        expect.soft(refused._tag).toBe("Failure");
        expect(homeFingerprint(fixture.baseDir)).toBe(before);
      }
      yield* run("recover");
      expect(profile).not.toHaveBeenCalled();
      expect(classifySecretStoreLayout(fixture.stateDir, fixture.baseDir).status).toBe("legacy");
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, EffectNodeCrypto.layer))),
);

it.effect("checks birth before owned startup cleanup creates a missing layout lock", () =>
  Effect.gen(function* () {
    const fixture = yield* acquireIsolatedHomeFixture("t3-startup-coordination-", {
      createStateDir: true,
    });
    NodeFS.mkdirSync(NodePath.join(fixture.stateDir, "secrets"), 0o700);
    {
      using _profile = admitFixtureConversion(fixture.baseDir);
      yield* interruptTransition(fixture, "upgrade", "v2_cleanup:after-rename");
    }
    yield* holdServerOwnershipLock(NodePath.join(fixture.stateDir, "server-runtime.json"));
    NodeFS.unlinkSync(secretStoreLockPath(fixture.stateDir));
    const before = homeFingerprint(fixture.baseDir);
    const open = Native.openSkillTreeNative;
    {
      using _native = vi.spyOn(Native, "openSkillTreeNative").mockImplementation((...args) => {
        const bundle = open(...args);
        bundle.native.checkStoreBirth = () => {
          throw new Native.SkillTreeNativeError({ call: "creation-mode", reason: "unsupported" });
        };
        return bundle;
      });
      const stopped = yield* Effect.result(finishOwnedSecretStoreCleanup(fixture));
      expect.soft(stopped._tag).toBe("Failure");
      expect(homeFingerprint(fixture.baseDir)).toBe(before);
    }
    yield* finishOwnedSecretStoreCleanup(fixture);
    expect(classifySecretStoreLayout(fixture.stateDir, fixture.baseDir).status).toBe("v2");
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
    }).pipe(Effect.provide(NodeServices.layer)),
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
    expect(unitPath).toBe(path.join(managerUnitDir, BOOT_SERVICE_UNIT_FILE));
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
