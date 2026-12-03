import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { classifySecretStoreLayout } from "../auth/secretStoreLayout.ts";
import { acquireLayoutLock } from "../auth/SecretStoreLock.ts";
import { runSecretStoreTransition } from "../auth/SecretStoreMigration.ts";
import { acquireIsolatedHomeFixture } from "../auth/secretStoreIsolation.testkit.ts";
import * as ProcessRunner from "../processRunner.ts";
import { runSecretsStore } from "./secretsStore.ts";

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

it.effect("converts and downgrades through the CLI with only read-only fake manager probes", () =>
  Effect.gen(function* () {
    const fixture = yield* acquireIsolatedHomeFixture("t3-store-cli-", { createStateDir: true });
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const commands: Array<ReadonlyArray<string>> = [];
    const runner = ProcessRunner.ProcessRunner.of({
      run: ({ command, args }) => {
        commands.push([command, ...args]);
        const mac = command === "launchctl" && args[0] === "print";
        const linux = command === "systemctl" && args[0] === "--user" && args[1] === "is-active";
        if (!mac && !linux)
          return Effect.die(new Error("An unexpected manager command was requested."));
        return Effect.succeed({
          stdout: linux ? "inactive" : "",
          stderr: mac ? "Could not find service" : "",
          code: ChildProcessSpawner.ExitCode(mac ? 113 : 3),
          timedOut: false,
          stdoutTruncated: false,
          stderrTruncated: false,
          stdoutInvalidUtf8: false,
          stderrInvalidUtf8: false,
        });
      },
    });
    const run = (command: "status" | "upgrade" | "recover" | "downgrade") =>
      runSecretsStore(command, { baseDir: Option.some(fixture.baseDir) }).pipe(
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
    const cut = new Error("fixture interrupted after downgrade commit");
    yield* Effect.promise(async () => {
      const lease = acquireLayoutLock(fixture.stateDir, { mode: "exclusive", busyTimeoutMs: 0 });
      try {
        await runSecretStoreTransition({
          ...fixture,
          command: "downgrade",
          previousBuild: "0.1.50",
          lease,
          fault: (boundary) => {
            if (boundary === "downgrade_commit:after-rename") throw cut;
          },
        });
        throw new Error("Expected a downgrade cut.");
      } catch (cause) {
        if (cause !== cut) throw cause;
      } finally {
        lease.release();
      }
    });
    yield* run("recover");
    expect(classifySecretStoreLayout(fixture.stateDir).status).toBe("legacy");
    expect(Array.from(yield* fs.readFile(path.join(legacy, "opaque.bin")))).toEqual([0, 0xff]);
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
