import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { IsolatedHomeFixture } from "../auth/secretStoreIsolation.testkit.ts";
import { EnvironmentBackup } from "../backup/EnvironmentBackup.ts";
import * as ProcessRunner from "../processRunner.ts";
import { runSecretsStore } from "./secretsStore.ts";

export const linuxUnitPathArgs = [
  "--user",
  "--json=short",
  "get-property",
  "org.freedesktop.systemd1",
  "/org/freedesktop/systemd1",
  "org.freedesktop.systemd1.Manager",
  "UnitPath",
] as const;

export function fixtureCli(fixture: IsolatedHomeFixture, { realBackup = false } = {}) {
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
    Effect.gen(function* () {
      const base = { baseDir: Option.some(fixture.baseDir) };
      if (realBackup || command === "status" || command === "recover")
        return yield* runSecretsStore(command, { ...base, ...flags });

      // Layout fault tests use a verified manifest fixture. Backup tests use real archives.
      const fs = yield* FileSystem.FileSystem;
      const passphraseFile = fixture.fixtureRoot + "/fixture-passphrase";
      yield* fs.writeFileString(passphraseFile, "fixture", { mode: 0o600 });
      const unexpected = () => Effect.die("Unexpected fixture backup operation");
      const manifest = {
        environmentId: "fixture-environment",
        serverVersion: "fixture",
        maxMigrationId: 0,
        migrations: [],
        sha256: [],
      };
      return yield* runSecretsStore(command, {
        ...base,
        backup: Option.some(fixture.fixtureRoot + "/fixture.t3backup"),
        passphraseFile: Option.some(passphraseFile),
        ...flags,
      }).pipe(
        Effect.provideService(
          EnvironmentBackup,
          EnvironmentBackup.of({
            create: unexpected,
            restore: unexpected,
            recover: unexpected,
            verify: () =>
              Effect.succeed(
                command === "upgrade"
                  ? { ...manifest, formatVersion: 1 }
                  : { ...manifest, formatVersion: 2, secretStoreFormat: 2 },
              ),
          }),
        ),
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          readFileString: (path, encoding) =>
            path.endsWith("/userdata/environment-id")
              ? Effect.succeed(manifest.environmentId)
              : fs.readFileString(path, encoding),
        }),
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          fixture.hostLayer,
          NodeCrypto.layer,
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
