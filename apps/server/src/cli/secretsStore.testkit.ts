import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { IsolatedHomeFixture } from "../auth/secretStoreIsolation.testkit.ts";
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

export function fixtureCli(fixture: IsolatedHomeFixture) {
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
