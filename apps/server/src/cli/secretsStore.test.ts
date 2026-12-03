import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { classifySecretStoreLayout } from "../auth/secretStoreLayout.ts";
import { acquireLayoutLock } from "../auth/SecretStoreLock.ts";
import { runSecretStoreTransition } from "../auth/SecretStoreMigration.ts";
import {
  acquireIsolatedHomeFixture,
  type IsolatedHomeFixture,
} from "../auth/secretStoreIsolation.testkit.ts";
import {
  BOOT_SERVICE_UNIT_FILE,
  resolveInstalledBootServiceUnitPath,
} from "../cloud/bootService.ts";
import { holdServerOwnershipLock } from "../serverOwnership.ts";
import * as ProcessRunner from "../processRunner.ts";
import { runSecretsStore } from "./secretsStore.ts";

const linuxUnitPathArgs = [
  "--user",
  "--json=short",
  "get-property",
  "org.freedesktop.systemd1",
  "/org/freedesktop/systemd1",
  "org.freedesktop.systemd1.Manager",
  "UnitPath",
] as const;

function fixtureCli(fixture: IsolatedHomeFixture) {
  const managerUnitDir = `${fixture.xdgConfigHome}/manager/systemd/user`;
  const commands: Array<ReadonlyArray<string>> = [];
  const runner = ProcessRunner.ProcessRunner.of({
    run: ({ command, args }) => {
      commands.push([command, ...args]);
      const mac = command === "launchctl" && args[0] === "print";
      const linux = command === "systemctl" && args[0] === "--user" && args[1] === "is-active";
      const unitPath =
        command === "busctl" &&
        args.length === linuxUnitPathArgs.length &&
        linuxUnitPathArgs.every((arg, index) => arg === args[index]);
      if (!mac && !linux && !unitPath)
        return Effect.die(new Error("An unexpected manager command was requested."));
      return Effect.succeed({
        stdout: unitPath
          ? JSON.stringify({ type: "as", data: [`${managerUnitDir}.control`, managerUnitDir] })
          : linux
            ? "inactive"
            : "",
        stderr: mac ? "Could not find service" : "",
        code: ChildProcessSpawner.ExitCode(unitPath ? 0 : mac ? 113 : 3),
        timedOut: false,
        stdoutTruncated: false,
        stderrTruncated: false,
        stdoutInvalidUtf8: false,
        stderrInvalidUtf8: false,
      });
    },
  });
  const run = (
    command: Parameters<typeof runSecretsStore>[0],
    flags: Partial<Parameters<typeof runSecretsStore>[1]> = {},
  ) =>
    runSecretsStore(command, { baseDir: Option.some(fixture.baseDir), ...flags }).pipe(
      Effect.provide(
        Layer.mergeAll(
          fixture.hostLayer,
          ConfigProvider.layer(
            ConfigProvider.fromEnv({
              env: {
                HOME: fixture.homeDir,
                T3CODE_HOME: fixture.baseDir,
                XDG_CONFIG_HOME: fixture.xdgConfigHome,
                XDG_RUNTIME_DIR: fixture.xdgRuntimeDir,
                TMPDIR: fixture.tmpDir,
              },
            }),
          ),
          Layer.succeed(ProcessRunner.ProcessRunner, runner),
          Layer.succeed(HostProcess.UserId, 501),
        ),
      ),
    );
  return { run, commands, runner, managerUnitDir };
}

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

it.effect("a missing pinned rollback refuses an upgrade without creating userdata", () =>
  Effect.gen(function* () {
    const fixture = yield* acquireIsolatedHomeFixture("t3-no-rollback-build-", {
      createBaseDir: true,
    });
    const { run } = fixtureCli(fixture);
    const fs = yield* FileSystem.FileSystem;
    const error = yield* Effect.flip(run("upgrade", { previousBuild: Option.some("0.1.999") }));
    expect(error.message).toContain("The exact installed runtime is missing or incomplete");
    expect(yield* fs.readDirectory(fixture.baseDir)).toEqual([]);
    const path = yield* Path.Path;
    const keys = path.join(fixture.baseDir, "private-keys");
    yield* fs.makeDirectory(keys, { mode: 0o700 });
    const temp = path.join(keys, ".server-secret-store-key.v1.next");
    yield* fs.writeFileString(temp, "T3S", { mode: 0o600 });
    yield* run("recover");
    expect(yield* fs.exists(temp)).toBe(false);
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("a second maintenance command reports a busy owner before reading the journal", () =>
  Effect.gen(function* () {
    const fixture = yield* acquireIsolatedHomeFixture("t3-busy-conversion-", {
      createStateDir: true,
    });
    const { run } = fixtureCli(fixture);
    const path = yield* Path.Path;
    yield* interruptTransition(fixture, "upgrade", "upgrade_commit:after-rename");
    yield* holdServerOwnershipLock(path.join(fixture.stateDir, "server-runtime.json"));
    const error = yield* Effect.flip(run("upgrade"));
    expect(error.message).toContain("(busy)");
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("upgrade names an unsafe home, unsupported filesystem and unproved legacy temp", () =>
  Effect.gen(function* () {
    const fixture = yield* acquireIsolatedHomeFixture("t3-conversion-refusals-", {
      createStateDir: true,
    });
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
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("an owned 0775 home converts in both directions while store entries stay private", () =>
  Effect.gen(function* () {
    const fixture = yield* acquireIsolatedHomeFixture("t3-group-home-", { createStateDir: true });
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
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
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
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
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
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
