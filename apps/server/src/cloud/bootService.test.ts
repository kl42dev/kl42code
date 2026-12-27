import { DESKTOP_UPDATE_RESTART_MARKER_FILE } from "@t3tools/contracts";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Cross-process launcher contention uses real filesystem leases and IPC barriers.
import * as NodeChildProcess from "node:child_process";
import * as NodeSqlite from "node:sqlite";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Exit from "effect/Exit";
import { acquireLayoutLock, secretStoreLockPath } from "../auth/SecretStoreLock.ts";
import { classifySecretStoreLayout } from "../auth/secretStoreLayout.ts";
import * as Path from "effect/Path";
import * as TestConsole from "effect/testing/TestConsole";
import { CliError } from "effect/cli";
import { HttpClient } from "effect/http";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { vi } from "vite-plus/test";

import {
  acquireIsolatedHomeFixture,
  buildSanitizedChildEnv,
} from "../auth/secretStoreIsolation.testkit.ts";
import * as ProcessRunner from "../processRunner.ts";
import { serviceMaintenanceLines } from "../cli/service.ts";
import { hostShellWord } from "../cli/invocation.ts";
import * as ServerOwnership from "../serverOwnership.ts";
import { serviceLauncherLockPath, writeServiceState } from "../serviceLauncher.ts";
import * as BootService from "./bootService.ts";
import { pinnedRuntimePaths } from "./pinnedRuntime.ts";
import { runStagedServicePreflight } from "./servicePreflight.ts";
import { runFixtureTransition } from "../auth/secretStoreConversion.testkit.ts";
import { serviceLauncherPaths } from "./wsServiceLauncher.ts";
import {
  decodeServiceUnit,
  disabledServiceTask,
  parseServiceState,
  serviceTaskIsDisabled,
  SERVICE_ENV_FILE,
  SERVICE_LAUNCHER_PROTOCOL,
  SERVICE_RESTART_PENDING_FILE,
  serviceStateHasPendingUpdate,
  serviceUnitLogPathOf,
} from "./serviceProtocol.ts";

const leaseObserver = vi.hoisted(() => ({ contended: (_destination: string) => {} }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    renameSync: (...args: Parameters<typeof actual.renameSync>) => {
      try {
        return actual.renameSync(...args);
      } catch (error) {
        if (["EEXIST", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "")) {
          leaseObserver.contended(String(args[1]));
        }
        throw error;
      }
    },
  };
});

const windowsTaskOptions = {
  userId: "PC\\theo",
  homeDir: "C:\\Users\\theo",
  conhostPath: "C:\\Windows\\System32\\conhost.exe",
};

it("reads the served T3 home and log back out of a rendered unit, plist, or task", () => {
  const plan = (baseDir: string) => ({
    program: [`${baseDir}/runtime/versions/1.2.3/t3`, "__service-launcher"],
    baseDir,
    logPath: `${baseDir}/userdata/logs/boot-service.log`,
    unitPath: "/home/theo/.config/systemd/user/kl42code.service",
  });

  expect(
    BootService.bootServiceBaseDirOf(BootService.renderBootServiceUnit(plan("/home/theo/.t3"))),
  ).toBe("/home/theo/.t3");
  expect(
    BootService.bootServiceBaseDirOf(
      BootService.renderBootServiceUnit(plan("/home/theo/T3 Data/100%")),
    ),
  ).toBe("/home/theo/T3 Data/100%");
  expect(
    serviceUnitLogPathOf(BootService.renderBootServiceUnit(plan("/home/theo/T3 Data/100%"))),
  ).toBe("/home/theo/T3 Data/100%/userdata/logs/boot-service.log");
  expect(
    serviceUnitLogPathOf(
      BootService.renderBootServicePlist(plan("/Users/theo/a&b"), {
        homeDir: "/Users/theo",
        environmentPath: "/usr/bin",
      }),
    ),
  ).toBe("/Users/theo/a&b/userdata/logs/boot-service.log");
  expect(
    BootService.bootServiceBaseDirOf(
      BootService.renderBootServicePlist(plan("/Users/theo/a&b"), {
        homeDir: "/Users/theo",
        environmentPath: "/usr/bin",
      }),
    ),
  ).toBe("/Users/theo/a&b");
  expect(
    BootService.bootServiceBaseDirOf(
      BootService.renderBootServiceTask(plan("C:\\Users\\theo\\T3 a&b\\"), windowsTaskOptions),
    ),
  ).toBe("C:\\Users\\theo\\T3 a&b\\");
  expect(BootService.bootServiceBaseDirOf("[Service]\nExecStart=/x\n")).toBeUndefined();
});

it("protects the server unit from agents under CPU and memory pressure", () => {
  const unit = BootService.renderBootServiceUnit({
    program: ["/home/theo/.t3/runtime/versions/1.2.3/t3", "__service-launcher"],
    baseDir: "/home/theo/.t3",
    logPath: "/home/theo/.t3/userdata/logs/boot-service.log",
    unitPath: "/home/theo/.config/systemd/user/kl42code.service",
  });
  const service = unit.slice(unit.indexOf("[Service]"), unit.indexOf("[Install]"));
  for (const line of [
    "CPUWeight=1000",
    "IOWeight=1000",
    "MemoryLow=1536M",
    "OOMScoreAdjust=100",
    "OOMPolicy=continue",
  ]) {
    expect(service.split("\n")).toContain(line);
  }
});

it.each([
  ["a unit", "/home/theo/T3 Data/100%$x", BootService.renderBootServiceUnit],
  [
    "a plist",
    "/Users/theo/a&b <c>",
    (plan: BootService.BootServicePlan) =>
      BootService.renderBootServicePlist(plan, { homeDir: "/Users/theo", environmentPath: "" }),
  ],
  [
    "a task",
    "C:\\Users\\theo\\T3 a&b <c>",
    (plan: BootService.BootServicePlan) =>
      BootService.renderBootServiceTask(plan, windowsTaskOptions),
  ],
] as const)("reads the launcher back out of %s", (_, baseDir, render) => {
  const program = `${baseDir}/runtime/versions/1.2.3/t3`;
  expect(
    BootService.bootServiceProgramOf(
      render({ program: [program, "__service-launcher"], baseDir, logPath: "/log", unitPath: "" }),
    ),
  ).toBe(program);
});

// systemd rejects a unit whose executable has a control character, quote or backslash, even quoted.
it.each([
  ["a double quote", '/home/theo/T3 "Data"'],
  ["a single quote", "/home/theo/Theo's T3"],
  ["a backslash", "/home/theo/T3\\Data"],
  ["a newline", "/home/theo/T3\nData"],
])("renders a loadable unit, or refuses, for a T3 home with %s", (_, baseDir) => {
  let unit: string;
  try {
    unit = BootService.renderBootServiceUnit({
      program: [`${baseDir}/runtime/versions/1.2.3/t3`, "__service-launcher"],
      baseDir,
      logPath: `${baseDir}/userdata/logs/boot-service.log`,
      unitPath: "/home/theo/.config/systemd/user/kl42code.service",
    });
  } catch {
    return;
  }
  for (const line of unit.split("\n")) {
    expect(line === "" || line.startsWith("[") || line.includes("=")).toBe(true);
  }
  const execStart = unit.split("\n").find((line) => line.startsWith("ExecStart="));
  const executable = execStart
    ?.slice("ExecStart=".length)
    .match(/^"((?:\\.|[^"\\])*)"|^(\S+)/)
    ?.slice(1)
    .find((group) => group !== undefined)
    ?.replace(/\\(.)/g, "$1");
  expect(executable).toBeDefined();
  const unsafe = [...(executable ?? "")].filter(
    (char) => char.charCodeAt(0) < 0x20 || `"'\\`.includes(char),
  );
  expect(unsafe).toEqual([]);
});

const macInstallerPath =
  "/opt/homebrew/bin:/Users/theo/.npm-global/bin:/Users/theo/.nvm/versions/node/v22.16.0/bin:/usr/bin:/bin";

const makeHarness = Effect.fn("test.make_boot_service_harness")(function* (
  platform: NodeJS.Platform = "linux",
  installerPath = macInstallerPath,
  xdgConfigHome?: string,
  managerXdgConfigHome = xdgConfigHome,
  installBinDir?: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-boot-service-test-" });
  const managerUnitDir = path.join(
    managerXdgConfigHome !== undefined && path.isAbsolute(managerXdgConfigHome)
      ? managerXdgConfigHome
      : path.join(home, ".config"),
    "systemd",
    "user",
  );
  const baseDir = path.join(home, ".t3");
  const statePath = path.join(baseDir, "runtime", "service-state.json");
  const runtime = pinnedRuntimePaths(path, baseDir, "1.2.3", platform);
  yield* fs.makeDirectory(path.dirname(runtime.entryPath), { recursive: true });
  yield* fs.writeFileString(runtime.entryPath, "#!/bin/sh\n");
  yield* fs.writeFileString(runtime.sentinelPath, "1.2.3\n");

  const markersAtStop: boolean[] = [];
  const markersAtPreparation: boolean[] = [];
  const commands: string[] = [];
  const invocations: ProcessRunner.ProcessRunInput[] = [];
  const timeouts = new Map<string, unknown>();
  const control: {
    failCommand: string | undefined;
    interruptCommand?: string;
    stateAfterStop?: string;
    afterStop?: Effect.Effect<void>;
    duringPreflight?: Effect.Effect<void>;
    duringHandoff?: Effect.Effect<void>;
    invalidPreflightUtf8?: boolean;
    runtimeReadVersions?: ReadonlyArray<number>;
    launcherProbe?: ProcessRunner.ProcessRunner["Service"]["run"];
    maintenanceActivity?: { readonly code: number; readonly stdout: string };
    /** `undefined` makes `loginctl show-user` fail, as when logind does not know the user. */
    linger: string | undefined;
    managerReachable: boolean;
    /** The user bus is found only through `XDG_RUNTIME_DIR`, as without a login session. */
    busNeedsRuntimeDir: boolean;
    lingerStartsManager: boolean;
    enabled: boolean;
    active: boolean;
    /** systemd refuses starts until `reset-failed`, as after `StartLimitBurst` trips. */
    startLimitHit: boolean;
    /** A Windows launcher: it holds its lock until its task ends. */
    launcher?: { readonly close: () => void };
    /** Task Scheduler's own copy of the task. */
    task?: { xml: string; enabled: boolean };
  } = {
    failCommand: undefined,
    linger: "yes",
    managerReachable: true,
    busNeedsRuntimeDir: false,
    lingerStartsManager: true,
    enabled: true,
    active: true,
    startLimitHit: false,
  };
  const runner = ProcessRunner.ProcessRunner.of({
    run: Effect.fn("test.run_boot_service_command")(function* (
      input: ProcessRunner.ProcessRunInput,
    ) {
      if (
        input.args.includes("--secret-store-capabilities") &&
        control.launcherProbe !== undefined
      ) {
        return yield* control.launcherProbe(input).pipe(Effect.orDie);
      }
      if (
        control.runtimeReadVersions !== undefined &&
        (input.args[0] === "secrets-store" || input.args.includes("--secret-store-capabilities"))
      ) {
        return {
          stdout: JSON.stringify(
            input.args[0] === "secrets-store"
              ? { secretStoreReadVersions: control.runtimeReadVersions }
              : {
                  secretStoreGuard: control.runtimeReadVersions.includes(2) ? 2 : 1,
                  executablePath: yield* fs.realPath(input.command),
                },
          ),
          stderr: "",
          code: ChildProcessSpawner.ExitCode(0),
          timedOut: false,
          stdoutTruncated: false,
          stderrTruncated: false,
          stdoutInvalidUtf8: false,
          stderrInvalidUtf8: false,
        };
      }
      if (["secrets-store", "__service-preflight"].includes(input.args[0] ?? "")) {
        if (input.args[0] === "__service-preflight") yield* control.duringPreflight ?? Effect.void;
        const version = /versions[\\/]([^\\/]+)[\\/]/.exec(input.command)?.[1];
        const stateDir = input.args[input.args.indexOf("--state-dir") + 1];
        const store =
          input.args.includes("--live-database-path") && stateDir !== undefined
            ? { layout: "stable-sealed", keyId: classifySecretStoreLayout(stateDir).keyId }
            : undefined;
        return {
          stdout:
            input.args[0] === "__service-preflight"
              ? JSON.stringify({
                  status: "ready",
                  version,
                  ...(store === undefined ? {} : { store }),
                  launcherProtocol: Number(
                    input.args[input.args.indexOf("--launcher-protocol") + 1],
                  ),
                })
              : "",
          stderr: "",
          code: ChildProcessSpawner.ExitCode(input.args[0] === "__service-preflight" ? 0 : 1),
          timedOut: false,
          stdoutTruncated: false,
          stderrTruncated: false,
          stdoutInvalidUtf8:
            input.args[0] === "__service-preflight" && control.invalidPreflightUtf8 === true,
          stderrInvalidUtf8: false,
        };
      }
      const command = `${input.command} ${input.args.join(" ")}`;
      if (
        input.command === "systemctl" &&
        input.args[1] === "is-active" &&
        control.maintenanceActivity !== undefined
      ) {
        return {
          ...control.maintenanceActivity,
          code: ChildProcessSpawner.ExitCode(control.maintenanceActivity.code),
          stderr: "",
          timedOut: false,
          stdoutTruncated: false,
          stderrTruncated: false,
          stdoutInvalidUtf8: false,
          stderrInvalidUtf8: false,
        };
      }
      commands.push(command);
      if (input.command === "systemd-run") yield* control.duringHandoff ?? Effect.void;
      const marker = path.join(baseDir, "runtime", DESKTOP_UPDATE_RESTART_MARKER_FILE);
      if (
        command === "systemctl --user stop kl42code.service" ||
        command === "systemctl --user disable --now kl42code.service" ||
        command === "systemctl --user restart --no-block kl42code.service" ||
        command.startsWith("launchctl bootout --wait ") ||
        (input.command === "schtasks" && input.args[0] === "/End")
      ) {
        markersAtStop.push(yield* fs.exists(marker));
      }
      if (
        command === "systemctl --user daemon-reload" ||
        (input.command === "schtasks" && input.args[0] === "/Create")
      ) {
        markersAtPreparation.push(yield* fs.exists(marker));
      }
      if (command === control.interruptCommand) return yield* Effect.interrupt;
      invocations.push(input);
      timeouts.set(command, input.timeout);
      if (command === "systemctl --user reset-failed kl42code.service")
        control.startLimitHit = false;
      const refusedStart = control.startLimitHit && command.startsWith("systemctl --user restart ");
      // `--no-block` only queues the job, so systemd reports success even when it refuses it.
      const failed =
        command === control.failCommand ||
        (refusedStart && command === "systemctl --user restart kl42code.service");
      if (!failed && command.startsWith("loginctl enable-linger --no-ask-password ")) {
        control.linger = "yes";
        control.managerReachable ||= control.lingerStartsManager;
      }
      if (!failed && command === "systemctl --user enable kl42code.service") control.enabled = true;
      const taskMissing =
        input.command === "schtasks" && input.args[0] !== "/Create" && control.task === undefined;
      if (input.command === "schtasks" && !failed) {
        if (input.args[0] === "/Create") {
          const xml = decodeServiceUnit(yield* fs.readFile(input.args[2] ?? ""));
          control.task = { xml, enabled: !serviceTaskIsDisabled(xml) };
        }
        if (control.task !== undefined && input.args[0] === "/Change") {
          control.task.enabled = input.args.includes("/ENABLE");
        }
        if (input.args[0] === "/Delete") delete control.task;
        if (input.args[0] === "/End") control.launcher?.close();
      }
      if (!refusedStart && !failed && command.startsWith("systemctl --user restart "))
        control.active = true;
      // The manager loads units only from its own unit directory.
      const unitOutsideManager =
        command === "systemctl --user enable kl42code.service" &&
        !(yield* fs.exists(path.join(managerUnitDir, "kl42code.service")));
      // A timed-out stop may still stop the service.
      if (command === "systemctl --user stop kl42code.service") {
        control.active = false;
        if (control.afterStop !== undefined) yield* control.afterStop;
      }
      if (
        control.stateAfterStop !== undefined &&
        (command === "systemctl --user stop kl42code.service" ||
          command.startsWith("launchctl bootout --wait "))
      ) {
        yield* fs.writeFileString(statePath, control.stateAfterStop);
      }
      return {
        stdout:
          input.command === "busctl"
            ? JSON.stringify({
                type: "as",
                data: [
                  "/usr/lib/systemd/user",
                  `${managerUnitDir}.control`,
                  "/run/user/501/systemd/transient",
                  managerUnitDir,
                  "/etc/systemd/user",
                ],
              })
            : input.args[0] === "--version"
              ? `t3 v${/versions[\\/]([^\\/]+)[\\/]/.exec(input.command)?.[1] ?? "1.2.3"}\n`
              : input.command === "schtasks" && input.args.includes("/XML")
                ? control.task?.enabled === false
                  ? disabledServiceTask(control.task.xml)
                  : (control.task?.xml ?? "")
                : input.command === "loginctl" && input.args[0] === "show-user"
                  ? `${control.linger ?? ""}\n`
                  : input.args[1] === "is-enabled"
                    ? control.enabled
                      ? "enabled\n"
                      : "disabled\n"
                    : "",
        stderr: "",
        code: ChildProcessSpawner.ExitCode(
          control.launcherProbe !== undefined &&
            command.startsWith("launchctl print ") &&
            !control.active
            ? 113
            : taskMissing && input.args.includes("/HRESULT")
              ? 0x80070002
              : failed ||
                  taskMissing ||
                  unitOutsideManager ||
                  ((command === "systemctl --user show-environment" ||
                    input.command === "busctl") &&
                    (!control.managerReachable ||
                      (control.busNeedsRuntimeDir && input.env?.XDG_RUNTIME_DIR === undefined))) ||
                  (input.command === "loginctl" &&
                    input.args[0] === "show-user" &&
                    control.linger === undefined) ||
                  (input.args[1] === "is-active" && !control.active) ||
                  (input.args[1] === "is-enabled" && !control.enabled)
                ? 1
                : 0,
        ),
        timedOut: false,
        stdoutTruncated: false,
        stderrTruncated: false,
        stdoutInvalidUtf8: false,
        stderrInvalidUtf8: false,
      };
    }, Effect.orDie),
  });
  const makeService = (
    environmentPath: string | undefined = installerPath,
    cliVersion = "1.2.3",
    serviceBaseDir = baseDir,
    insideService = false,
    hostExecPath = "/usr/bin/t3",
    underSudo = false,
    serviceInstallBinDir: string | null | undefined = installBinDir,
  ) =>
    Effect.gen(function* () {
      const paths = pinnedRuntimePaths(path, serviceBaseDir, cliVersion, platform);
      yield* fs.makeDirectory(path.dirname(paths.entryPath), { recursive: true });
      yield* fs.writeFileString(paths.entryPath, "#!/bin/sh\n");
      yield* fs.writeFileString(paths.sentinelPath, `${cliVersion}\n`);
      return yield* BootService.make({
        baseDir: serviceBaseDir,
        logsDir: path.join(serviceBaseDir, "userdata", "logs"),
        cliVersion,
        host: { execPath: hostExecPath },
      });
    }).pipe(
      Effect.provideService(ProcessRunner.ProcessRunner, runner),
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(HostProcess.Platform, platform),
          Layer.succeed(HostProcess.UserId, underSudo ? 0 : 501),
          Layer.succeed(HostProcess.ExecutablePath, hostExecPath),
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.die("no release download expected")),
          ),
          ConfigProvider.layer(
            ConfigProvider.fromEnv({
              env: {
                HOME: home,
                ...(serviceInstallBinDir === undefined || serviceInstallBinDir === null
                  ? {}
                  : { T3CODE_INSTALL_BIN_DIR: serviceInstallBinDir }),
                ...(xdgConfigHome === undefined ? {} : { XDG_CONFIG_HOME: xdgConfigHome }),
                USERPROFILE: home,
                LOCALAPPDATA: path.join(home, "AppData", "Local"),
                USERDOMAIN: "PC",
                USERNAME: "theo",
                ...(environmentPath === undefined || environmentPath === ""
                  ? {}
                  : { PATH: environmentPath }),
                ...(insideService
                  ? {
                      T3_BOOT_SERVICE_UNIT:
                        platform === "win32" ? "kl42code-task.xml" : "kl42code.service",
                    }
                  : {}),
                ...(underSudo ? { SUDO_USER: "julius" } : {}),
              },
            }),
          ),
        ),
      ),
    );
  const service = yield* makeService();
  return {
    service,
    makeService,
    fs,
    home,
    baseDir,
    statePath,
    commands,
    invocations,
    timeouts,
    markersAtStop,
    markersAtPreparation,
    control,
    runtime,
    runner,
  };
});

it.live.each(["home", "physical database"] as const)(
  "refuses sealed preflight and install before side effects while the %s layout lock is busy",
  (locked) =>
    Effect.gen(function* () {
      const { baseDir, home, fs, service, runtime, runner, control, commands } =
        yield* makeHarness();
      const path = yield* Path.Path;
      const stateDir = path.join(baseDir, "userdata");
      const databasePath = path.join(stateDir, "statev2.sqlite");
      yield* fs.makeDirectory(stateDir);
      yield* fs.makeDirectory(path.join(stateDir, "secrets"), { mode: 0o700 });
      yield* Effect.promise(async () => {
        const lease = acquireLayoutLock(stateDir, {
          mode: "exclusive",
          busyTimeoutMs: 0,
          createIfMissing: true,
        });
        try {
          await runFixtureTransition({ baseDir, stateDir, command: "upgrade", lease });
        } finally {
          lease.release();
        }
      });
      const otherStateDir = path.join(home, "database-target");
      if (locked === "physical database") {
        yield* fs.remove(secretStoreLockPath(stateDir));
        yield* fs.makeDirectory(otherStateDir);
        const physicalDb = path.join(otherStateDir, "statev2.sqlite");
        yield* fs.writeFileString(physicalDb, "");
        yield* fs.symlink(physicalDb, databasePath);
      }
      const lockedDirectory = locked === "home" ? stateDir : otherStateDir;
      const script = path.join(home, "hold-layout.mjs");
      yield* fs.writeFileString(
        script,
        `
import { acquireLayoutLock } from ${JSON.stringify(import.meta.resolve("../auth/SecretStoreLock.ts"))};
const lease = acquireLayoutLock(${JSON.stringify(lockedDirectory)}, {
  mode: "exclusive", busyTimeoutMs: 0, createIfMissing: true,
});
process.on("disconnect", () => { lease.release(); process.exit(0); });
process.on("SIGTERM", () => { lease.release(); process.exit(0); });
process.send("held");
`,
      );
      const holder = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const child = NodeChildProcess.fork(script, [], {
            execArgv: [],
            stdio: ["ignore", "ignore", "inherit", "ipc"],
            env: buildSanitizedChildEnv({ fixtureRoot: home, baseDir }),
          });
          const held = Promise.withResolvers<boolean>();
          const exited = Promise.withResolvers<void>();
          child.once("message", (value) => held.resolve(value === "held"));
          const finished = () => {
            held.resolve(false);
            exited.resolve();
          };
          child.once("error", finished);
          child.once("exit", finished);
          return { child, held: held.promise, exited: exited.promise };
        }),
        ({ child, exited }) =>
          Effect.promise(async () => {
            if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
            await exited;
          }),
      );
      expect(yield* Effect.promise(() => holder.held)).toBe(true);
      expect(() => {
        acquireLayoutLock(lockedDirectory, { mode: "shared", busyTimeoutMs: 0 }).release();
      }).toThrow(expect.objectContaining({ reason: "busy" }));
      const before = (yield* fs.readDirectory(baseDir, { recursive: true })).toSorted();
      control.runtimeReadVersions = [1, 2];
      control.linger = "no";
      commands.length = 0;
      const preflight = yield* runStagedServicePreflight({
        runner,
        runtime,
        targetVersion: "1.2.3",
        stateDir,
        databasePath,
        baseDir,
        launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
      }).pipe(Effect.result, Effect.provideService(HostProcess.Platform, "linux"));
      expect.soft(preflight._tag).toBe("Failure");
      if (preflight._tag === "Failure") {
        expect.soft(preflight.failure.message).toContain("The secret store is busy");
      }
      const install = yield* service.install({ start: false }).pipe(Effect.result);
      expect.soft(install._tag).toBe("Failure");
      if (install._tag === "Failure") {
        expect.soft(install.failure.message).toContain("The secret store is busy");
      }
      expect.soft(commands.some((line) => line.startsWith("loginctl enable-linger"))).toBe(false);
      expect.soft(yield* fs.exists(path.join(stateDir, "logs"))).toBe(false);
      expect.soft(yield* fs.exists(secretStoreLockPath(stateDir))).toBe(locked === "home");
      expect((yield* fs.readDirectory(baseDir, { recursive: true })).toSorted()).toEqual(before);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.layer(NodeServices.layer)("boot service install", (it) => {
  it.effect("rejects staged preflight with invalid UTF-8 even when decoded JSON looks ready", () =>
    Effect.gen(function* () {
      const { service, fs, statePath, control } = yield* makeHarness();
      control.invalidPreflightUtf8 = true;
      const error = yield* service.install().pipe(Effect.flip);
      expect(error.message).toContain("could not confirm");
      expect(yield* fs.exists(statePath)).toBe(false);
    }),
  );
  it.effect.each([
    ["unmanaged inactive", 4, "inactive", "unmanaged"],
    ["unmanaged unknown", 4, "unknown", "unmanaged"],
    ["installed inactive", 3, "inactive", "managed"],
    ["installed active", 0, "active", "service manager is stopped"],
    ["symlinked base", 3, "inactive", "managed"],
    ["another base", 0, "active", "unmanaged"],
    ["standalone other base", 0, "active", "standalone launcher"],
    ["database-only alias", 0, "active", "another T3 home"],
    ["dangling aliases in the same physical directory", 0, "active", "another T3 home"],
  ] as const)("proves stopped maintenance on Linux for %s", ([scenario, code, stdout, expected]) =>
    Effect.gen(function* () {
      const { service, fs, baseDir, home, statePath, control, makeService, runtime } =
        yield* makeHarness("linux");
      const path = yield* Path.Path;
      const stateDirectory = path.join(baseDir, "userdata");
      const database = path.join(stateDirectory, "statev2.sqlite");
      control.launcherProbe = (input) =>
        fs.realPath(input.command).pipe(
          Effect.map((executablePath) => ({
            stdout: JSON.stringify({ secretStoreGuard: 1, executablePath }),
            stderr: "",
            code: ChildProcessSpawner.ExitCode(0),
            timedOut: false,
            stdoutTruncated: false,
            stderrTruncated: false,
            stdoutInvalidUtf8: false,
            stderrInvalidUtf8: false,
          })),
          Effect.orDie,
        );
      if (!scenario.startsWith("unmanaged")) {
        yield* service.install();
        yield* fs.makeDirectory(stateDirectory, { recursive: true });
        yield* fs.writeFileString(database, "");
      }
      control.maintenanceActivity = { code, stdout };
      let selectedService = service;
      if (scenario === "symlinked base") {
        const alias = path.join(home, "alias");
        yield* fs.symlink(baseDir, alias);
        selectedService = yield* makeService(undefined, "1.2.3", alias);
      } else if (
        scenario.includes("other base") ||
        scenario === "another base" ||
        scenario === "database-only alias" ||
        scenario === "dangling aliases in the same physical directory"
      ) {
        const other = path.join(home, "other");
        selectedService = yield* makeService(undefined, "1.2.3", other);
        if (scenario === "standalone other base") {
          yield* fs.writeFileString(
            path.join(other, "runtime", "service-state.json"),
            yield* fs.readFileString(statePath),
          );
        }
        if (scenario === "database-only alias") {
          yield* fs.makeDirectory(path.join(other, "userdata"));
          yield* fs.symlink(database, path.join(other, "userdata", "statev2.sqlite"));
        }
        if (scenario === "dangling aliases in the same physical directory") {
          const shared = path.join(home, "physical");
          yield* fs.makeDirectory(shared);
          yield* fs.makeDirectory(path.join(other, "userdata"));
          yield* fs.remove(database);
          yield* fs.symlink(path.join(shared, "first.sqlite"), database);
          yield* fs.symlink(
            path.join(shared, "second.sqlite"),
            path.join(other, "userdata", "statev2.sqlite"),
          );
        }
      }
      if (expected === "unmanaged" || expected === "managed") {
        expect(yield* selectedService.assertStoppedForMaintenance).toMatchObject({
          kind: expected,
        });
        if (scenario === "installed inactive") {
          yield* fs.remove(runtime.sentinelPath);
          control.launcherProbe = () =>
            Effect.die(new Error("Recovery must not probe an artifact."));
          expect(yield* selectedService.assertStoppedForRecovery).toMatchObject({
            kind: "managed",
          });
        }
      } else {
        expect(
          (yield* selectedService.assertStoppedForMaintenance.pipe(Effect.flip)).message,
        ).toContain(expected);
      }
    }),
  );
  it.effect(
    "proves the stopped macOS unit's own launcher and its independent version witness",
    () =>
      Effect.gen(function* () {
        const fixture = yield* acquireIsolatedHomeFixture("t3-launcher-witness-");
        const { service, fs, baseDir, runtime, control, makeService } =
          yield* makeHarness("darwin");
        const path = yield* Path.Path;
        const direct = (version: string) => `#!${process.execPath}
const fs = require("node:fs");
console.log(JSON.stringify({ secretStoreGuard: 1, executablePath: fs.realpathSync(process.argv[1]) }));
// fixture version ${version}
`;
        yield* fs.writeFileString(runtime.entryPath, direct("1.2.3"));
        yield* fs.chmod(runtime.entryPath, 0o755);
        const plan = yield* service.install();
        control.active = false;
        const nodeRunner = yield* ProcessRunner.ProcessRunner.pipe(
          Effect.provide(ProcessRunner.layer),
        );
        control.launcherProbe = (input) =>
          nodeRunner.run({ ...input, env: fixture.childEnv(), extendEnv: false });

        const launcher = serviceLauncherPaths(path, baseDir, "kl42code");
        yield* makeService(undefined, "1.2.4");
        const selectedRuntime = pinnedRuntimePaths(path, baseDir, "1.2.4", "darwin");
        yield* fs.writeFileString(selectedRuntime.entryPath, direct("1.2.4"));
        yield* fs.chmod(selectedRuntime.entryPath, 0o755);
        const proof = yield* service.assertStoppedForMaintenance;
        expect(proof).toMatchObject({
          launcherPath: yield* fs.realPath(plan.program[0]!),
          activeVersion: "1.2.3",
        });

        yield* fs.writeFileString(launcher.versionPath, "1.2.4\n");
        expect((yield* service.assertStoppedForMaintenance.pipe(Effect.flip)).message).toContain(
          "install witness",
        );
        yield* fs.writeFileString(launcher.versionPath, "1.2.3\n");

        yield* fs.writeFileString(
          launcher.entryPath,
          `#!${process.execPath}
const child = require("node:child_process").spawnSync(${JSON.stringify(selectedRuntime.entryPath)}, process.argv.slice(2), { stdio: "inherit" });
process.exit(child.status ?? 1);
`,
        );
        expect((yield* service.assertStoppedForMaintenance.pipe(Effect.flip)).message).toContain(
          "own executable",
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    "install",
    "deferred install",
    "restart",
    "systemd handoff",
    "after stop",
  ] as const)("leaves selection and unit untouched when a fenced home refuses %s", (operation) =>
    Effect.gen(function* () {
      const { service, fs, baseDir, statePath, commands, makeService, control } =
        yield* makeHarness();
      const path = yield* Path.Path;
      const plan = yield* service.install();
      const state = yield* fs.readFileString(statePath);
      const unit = yield* fs.readFileString(plan.unitPath);
      const fence = path.join(baseDir, "userdata", "secret-store-layout.json.next");
      const newer = yield* makeService(
        undefined,
        "1.2.4",
        baseDir,
        operation === "systemd handoff",
      );
      if (operation === "after stop") {
        control.afterStop = fs.writeFileString(fence, "maintenance fence").pipe(Effect.orDie);
      } else {
        yield* fs.writeFileString(fence, "maintenance fence");
      }
      commands.length = 0;
      const result =
        operation === "restart"
          ? yield* newer.restart.pipe(Effect.exit)
          : yield* newer.install({ start: operation !== "deferred install" }).pipe(Effect.exit);

      expect(result._tag).toBe("Failure");
      const refusal = Option.getOrUndefined(
        Exit.findErrorOption<unknown, BootService.BootServiceError>(result),
      )?.message;
      expect(refusal).toContain("kl42code secrets-store status");
      expect(refusal).not.toContain("secret-store-maintenance");
      expect(yield* fs.readFileString(statePath)).toBe(state);
      expect(yield* fs.readFileString(plan.unitPath)).toBe(unit);
      expect(
        commands.filter((command) =>
          /^systemd-run |^systemctl --user (stop|restart|enable)/.test(command),
        ),
      ).toEqual(operation === "after stop" ? ["systemctl --user stop kl42code.service"] : []);
      if (operation === "after stop") {
        expect(control.active).toBe(false);
        const message = Option.getOrUndefined(
          Exit.findErrorOption<unknown, BootService.BootServiceError>(result),
        )?.message;
        expect(message).toContain("The service was stopped.");
        expect(message).toContain("kl42code service restart");
      }
    }),
  );
  it.effect.each(["V2", "V1", "unproved staged reply", "key replaced during proof"] as const)(
    "checks sealed service installation with %s",
    (scenario) =>
      Effect.gen(function* () {
        const { baseDir, fs, service, control, commands } = yield* makeHarness();
        const path = yield* Path.Path;
        const stateDir = path.join(baseDir, "userdata");
        const seal = (root: string) =>
          Effect.gen(function* () {
            const directory = path.join(root, "userdata");
            yield* fs.makeDirectory(directory, { recursive: true });
            yield* fs.makeDirectory(path.join(directory, "secrets"), { mode: 0o700 });
            yield* Effect.promise(async () => {
              const lease = acquireLayoutLock(directory, {
                mode: "exclusive",
                busyTimeoutMs: 0,
                createIfMissing: true,
              });
              try {
                await runFixtureTransition({
                  baseDir: root,
                  stateDir: directory,
                  command: "upgrade",
                  lease,
                });
              } finally {
                lease.release();
              }
            });
          });
        yield* seal(baseDir);
        if (scenario === "key replaced during proof") {
          const replacement = path.join(path.dirname(baseDir), "replacement");
          yield* seal(replacement);
          control.duringPreflight = Effect.gen(function* () {
            for (const file of [
              "private-keys/server-secret-store-key.v1",
              "userdata/secret-store-layout.json",
            ]) {
              yield* fs.copyFile(path.join(replacement, file), path.join(baseDir, file));
            }
          }).pipe(Effect.orDie);
        }
        yield* fs.remove(secretStoreLockPath(stateDir));
        const before = (yield* fs.readDirectory(baseDir, { recursive: true })).toSorted();
        control.runtimeReadVersions = scenario === "V1" ? [1] : [1, 2];
        control.invalidPreflightUtf8 = scenario === "unproved staged reply";
        commands.length = 0;
        const result = yield* service.install({ start: false }).pipe(Effect.result);
        if (scenario === "V2") {
          expect(result._tag).toBe("Success");
          if (result._tag === "Success")
            expect(yield* fs.exists(result.success.unitPath)).toBe(true);
          expect(yield* fs.exists(secretStoreLockPath(stateDir))).toBe(true);
        } else if (scenario === "V1") {
          expect(result._tag).toBe("Failure");
          if (result._tag === "Failure")
            expect(result.failure.message).toContain("sealed secret store");
          expect((yield* fs.readDirectory(baseDir, { recursive: true })).toSorted()).toEqual(
            before,
          );
          expect(commands.some((line) => /--user (stop|restart|enable)\b/.test(line))).toBe(false);
        } else if (scenario === "unproved staged reply") {
          expect(result._tag).toBe("Failure");
          expect((yield* fs.readDirectory(baseDir, { recursive: true })).toSorted()).toEqual(
            before,
          );
          expect(commands.some((line) => /--user (stop|restart|enable)\b/.test(line))).toBe(false);
        } else {
          expect(result._tag).toBe("Failure");
          expect(yield* fs.exists(path.join(stateDir, "logs"))).toBe(false);
          expect(yield* fs.exists(path.join(baseDir, "runtime", "service-state.json"))).toBe(false);
        }
      }),
  );

  it.effect.each(["restore journal", "invalid marker", "linked state", "linked base"] as const)(
    "refuses restart before locking a home with a %s",
    (blocker) =>
      Effect.gen(function* () {
        const { service, fs, baseDir, home, commands } = yield* makeHarness();
        const path = yield* Path.Path;
        yield* service.install();
        const stateDir = path.join(baseDir, "userdata");
        const lock = path.join(stateDir, "secret-store.lock");
        if (yield* fs.exists(lock)) yield* fs.rename(lock, path.join(baseDir, "fixture-lock"));
        if (blocker === "linked base") {
          const target = path.join(home, "fixture-target");
          yield* fs.rename(baseDir, target);
          yield* fs.symlink(target, baseDir);
        } else if (blocker === "linked state") {
          const target = path.join(baseDir, "fixture-target");
          yield* fs.rename(stateDir, target);
          yield* fs.symlink(target, stateDir);
        }
        const restore = blocker === "restore journal" || blocker === "linked state";
        const marker = restore ? "environment-restore-journal.json" : "secret-store-layout.json";
        yield* fs.writeFileString(path.join(stateDir, marker), "invalid image", { mode: 0o600 });
        const before = yield* fs.readDirectory(stateDir);
        commands.length = 0;
        const restart = yield* service.restart.pipe(Effect.result);
        expect.soft(restart._tag).toBe("Failure");
        if (restart._tag === "Failure") {
          if (restore) {
            expect.soft(restart.failure.message).toContain(baseDir);
            expect.soft(restart.failure.message).toContain("compatible maintenance build");
            expect.soft(restart.failure.message).toContain("kl42code backup recover");
          } else {
            expect.soft(restart.failure.message).toContain(`--base-dir ${baseDir}`);
          }
        }
        expect(
          commands.filter((command) =>
            /^systemd-run |^systemctl --user (stop|restart)/.test(command),
          ),
        ).toEqual([]);
        expect(yield* fs.readDirectory(stateDir)).toEqual(before);
      }),
  );

  it.effect.each(["install", "restart"] as const)(
    "releases the layout at stop and selection at preflight during %s",
    (operation) =>
      Effect.gen(function* () {
        const { service, fs, baseDir, statePath, control, makeService } = yield* makeHarness();
        const path = yield* Path.Path;
        const plan = yield* service.install();
        const stateDir = path.join(baseDir, "userdata");
        const initialLease = acquireLayoutLock(stateDir, {
          mode: "exclusive",
          busyTimeoutMs: 0,
          createIfMissing: true,
        });
        initialLease.release();
        const stopChecks: boolean[] = [];
        const probeChecks: Array<ReadonlyArray<boolean>> = [];
        control.afterStop = Effect.sync(() => {
          const lease = acquireLayoutLock(stateDir, { mode: "exclusive", busyTimeoutMs: 0 });
          stopChecks.push(true);
          lease.release();
        });
        control.duringPreflight = Effect.gen(function* () {
          probeChecks.push(
            yield* Effect.all([
              fs.exists(statePath + ".selection-lock"),
              fs.exists(plan.unitPath + ".selection-lock"),
            ]),
          );
        }).pipe(Effect.orDie);
        if (operation === "install") {
          const newer = yield* makeService(undefined, "1.2.4");
          yield* newer.install();
        } else {
          yield* service.restart;
        }
        expect(stopChecks).toEqual([true]);
        expect(probeChecks).toEqual([
          [false, false],
          [false, false],
        ]);
      }),
  );
  it.effect(
    "marks immediate and deferred service restarts without blocking on a marker error",
    () =>
      Effect.gen(function* () {
        const { service, fs, baseDir, control, markersAtStop, makeService } = yield* makeHarness();
        const path = yield* Path.Path;
        const marker = path.join(baseDir, "runtime", DESKTOP_UPDATE_RESTART_MARKER_FILE);
        yield* service.install();
        expect(markersAtStop).toEqual([]);
        expect(yield* fs.exists(marker)).toBe(false);

        const newer = yield* makeService(undefined, "1.2.4");
        yield* newer.install();
        expect(markersAtStop).toEqual([true]);
        expect(yield* fs.exists(marker)).toBe(false);

        const next = yield* makeService(undefined, "1.2.5");
        yield* next.install({ start: false });
        expect(markersAtStop).toEqual([true]);
        expect(yield* fs.exists(marker)).toBe(false);
        yield* next.restart;
        expect(markersAtStop).toEqual([true, true]);
        expect(yield* fs.exists(marker)).toBe(false);

        control.failCommand = "systemctl --user stop kl42code.service";
        const error = yield* next.restart.pipe(Effect.flip);
        expect(error._tag).toBe("BootServiceCommandError");
        expect(markersAtStop).toEqual([true, true, true]);
        expect(yield* fs.exists(marker)).toBe(false);

        control.failCommand = undefined;
        yield* fs.makeDirectory(marker);
        expect(yield* next.restart).toBe("restarted");
        expect((yield* fs.stat(marker)).type).toBe("Directory");
      }),
  );

  it.effect(
    "fails before installing files or validating a runtime when lingering needs an administrator",
    () =>
      Effect.gen(function* () {
        const { service, fs, statePath, commands, control, runtime } = yield* makeHarness();
        const before = yield* service.status;
        control.linger = "no";
        control.failCommand = "loginctl enable-linger --no-ask-password 501";
        yield* fs.remove(runtime.sentinelPath);

        const error = yield* service.install().pipe(Effect.flip);

        expect(error).toMatchObject({
          _tag: "BootServicePrerequisiteError",
          problem: "linger-disabled",
        });
        expect(error.message).toContain('sudo loginctl enable-linger "$(id -un)"');
        expect(error.message).toContain("last login session ends");
        expect(yield* fs.exists(before.unitPath)).toBe(false);
        expect(yield* fs.exists(statePath)).toBe(false);
        expect(commands.some((command) => command.includes("--version"))).toBe(false);
        expect(
          commands.some(
            (command) => command.includes("daemon-reload") || command.includes("restart"),
          ),
        ).toBe(false);
        expect(yield* fs.readFileString(before.logPath)).toContain("[linger-disabled]");
      }),
  );

  it.effect(
    "detects a partial install and preserves the running service when repair lacks permission",
    () =>
      Effect.gen(function* () {
        const { service, fs, statePath, commands, control } = yield* makeHarness();
        const plan = yield* service.install();
        const before = yield* fs.readFileString(statePath);
        const unit = yield* fs.readFileString(plan.unitPath);
        control.linger = "no";
        control.failCommand = "loginctl enable-linger --no-ask-password 501";

        expect(yield* service.status).toMatchObject({
          current: false,
          problems: ["linger-disabled"],
        });
        commands.length = 0;
        expect((yield* service.install().pipe(Effect.flip))._tag).toBe(
          "BootServicePrerequisiteError",
        );
        expect(yield* fs.readFileString(statePath)).toBe(before);
        expect(yield* fs.readFileString(plan.unitPath)).toBe(unit);
        expect(commands).not.toContain("systemctl --user stop kl42code.service");
      }),
  );

  it.effect("enables lingering before installing and repairs stopped or disabled services", () =>
    Effect.gen(function* () {
      const { service, commands, control } = yield* makeHarness();
      control.linger = "no";
      yield* service.install();
      expect(control.linger).toBe("yes");
      expect(commands.indexOf("loginctl enable-linger --no-ask-password 501")).toBeLessThan(
        commands.indexOf("systemctl --user daemon-reload"),
      );

      control.enabled = false;
      control.active = false;
      expect(yield* service.status).toMatchObject({
        current: false,
        problems: ["service-disabled", "service-stopped"],
      });
      yield* service.install();
      expect((yield* service.status).current).toBe(true);
    }),
  );

  // regression: #29881
  it.effect.each([
    { logind: "has lingering disabled", linger: "no" },
    { logind: "does not know the user", linger: undefined },
  ])(
    "enables lingering to bring up an unreachable user manager when logind $logind",
    ({ linger }) =>
      Effect.gen(function* () {
        const { service, commands, control } = yield* makeHarness();
        control.linger = linger;
        control.managerReachable = false;

        yield* service.install();

        expect(commands).toContain("loginctl enable-linger --no-ask-password 501");
        expect((yield* service.status).current).toBe(true);
      }),
  );

  it.effect("does not reach a running root user manager under sudo", () =>
    Effect.gen(function* () {
      const { makeService, commands, control } = yield* makeHarness();
      control.busNeedsRuntimeDir = true;
      const service = yield* makeService(undefined, "1.2.3", undefined, false, undefined, true);

      expect(yield* service.install().pipe(Effect.flip)).toMatchObject({
        _tag: "BootServicePrerequisiteError",
        problem: "user-manager-unavailable",
      });
      expect(commands).not.toContain("systemctl --user enable kl42code.service");
    }),
  );

  it.effect("does not enable lingering for root under sudo", () =>
    Effect.gen(function* () {
      const { makeService, commands, control } = yield* makeHarness();
      control.linger = undefined;
      control.managerReachable = false;
      const service = yield* makeService(undefined, "1.2.3", undefined, false, undefined, true);

      expect(yield* service.install().pipe(Effect.flip)).toMatchObject({
        _tag: "BootServicePrerequisiteError",
        problem: "user-manager-unavailable",
      });
      expect(commands.filter((command) => command.includes("enable-linger"))).toEqual([]);
    }),
  );

  // regression: #29881
  it.effect("installs into the unit directory of the user manager that lingering starts", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const shellConfigHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-xdg-config-" });
      const { makeService, home, control } = yield* makeHarness(
        "linux",
        undefined,
        shellConfigHome,
        "",
      );
      control.linger = "no";
      control.managerReachable = false;
      const service = yield* makeService();

      const plan = yield* service.install();

      const unitPath = path.join(home, ".config", "systemd", "user", "kl42code.service");
      expect(plan.unitPath).toBe(unitPath);
      expect(yield* service.status).toMatchObject({ current: true, unitPath });
    }),
  );

  // regression: #29881
  it.effect.each([
    { manager: "starts after three probes", upAfterPauses: 3, pauses: 3 },
    { manager: "never starts", upAfterPauses: undefined, pauses: 10 },
  ])(
    "waits a bounded time for the user manager lingering starts when it $manager",
    ({ upAfterPauses, pauses }) =>
      Effect.gen(function* () {
        const { service, fs, control } = yield* makeHarness();
        const { unitPath } = yield* service.status;
        control.linger = "no";
        control.managerReachable = false;
        control.lingerStartsManager = false;
        const clock = yield* Clock.Clock;
        const waited: number[] = [];

        const result = yield* service.install().pipe(
          Effect.provideService(Clock.Clock, {
            ...clock,
            sleep: (duration) =>
              Effect.sync(() => {
                if (waited.push(Duration.toMillis(duration)) === upAfterPauses) {
                  control.managerReachable = true;
                }
              }),
          }),
          Effect.result,
        );

        expect(waited).toEqual(Array.from({ length: pauses }, () => 500));
        if (upAfterPauses === undefined) {
          expect(result).toMatchObject({
            failure: { _tag: "BootServicePrerequisiteError", problem: "user-manager-unavailable" },
          });
          expect(yield* fs.exists(unitPath)).toBe(false);
        } else {
          expect(result._tag).toBe("Success");
          expect((yield* service.status).current).toBe(true);
        }
      }),
  );

  // regression: #29881
  it.effect("points systemd user commands at the user's runtime directory when none is set", () =>
    Effect.gen(function* () {
      const { service, invocations, makeService } = yield* makeHarness();
      yield* service.install();
      const inside = yield* makeService(undefined, "1.2.4", undefined, true);
      yield* inside.install({ allowDowngrade: true });

      const systemdCalls = invocations.filter(({ command }) =>
        ["systemctl", "busctl", "systemd-run", "loginctl"].includes(command),
      );
      expect(new Set(systemdCalls.map(({ command }) => command)).size).toBe(4);
      expect(
        systemdCalls
          .filter(({ env }) => env?.XDG_RUNTIME_DIR !== "/run/user/501")
          .map(({ command, args }) => `${command} ${args.join(" ")}`),
      ).toEqual([]);
    }),
  );

  it.effect.each([
    { command: "systemctl --user show-environment", problem: "user-manager-unavailable" },
    { command: "loginctl show-user 501 --property=Linger --value", problem: "linger-unavailable" },
  ])("reports failed prerequisite probes without installing: $command", ({ command, problem }) =>
    Effect.gen(function* () {
      const { service, fs, statePath, control } = yield* makeHarness();
      control.failCommand = command;
      expect(yield* service.install().pipe(Effect.flip)).toMatchObject({
        _tag: "BootServicePrerequisiteError",
        problem,
      });
      expect(yield* fs.exists(statePath)).toBe(false);
    }),
  );

  it.effect.each(["linux", "darwin"] as const)(
    "preserves the custom install bin directory in the installed service on %s",
    (platform) =>
      Effect.gen(function* () {
        const installBinDir = '/custom/T3\t& <100%>/"quoted"\\bin';
        const { service, makeService, fs } = yield* makeHarness(
          platform,
          "",
          undefined,
          undefined,
          installBinDir,
        );
        const plan = yield* service.install();
        const unit = yield* fs.readFileString(plan.unitPath);
        expect(unit).toContain(
          platform === "linux"
            ? 'Environment=T3CODE_INSTALL_BIN_DIR="/custom/T3\t& <100%%>/\\"quoted\\"\\\\bin"'
            : '<key>T3CODE_INSTALL_BIN_DIR</key>\n    <string>/custom/T3\t&amp; &lt;100%&gt;/"quoted"\\bin</string>',
        );
        expect((yield* service.status).current).toBe(true);

        const ordinaryCli = yield* makeService(
          "",
          "1.2.3",
          undefined,
          false,
          undefined,
          false,
          null,
        );
        expect((yield* ordinaryCli.status).current).toBe(true);
        expect((yield* ordinaryCli.install()).installBinDir).toBe(installBinDir);
        expect(yield* fs.readFileString(plan.unitPath)).toBe(unit);

        const updatedCli = yield* makeService(
          "",
          "1.2.4",
          undefined,
          false,
          undefined,
          false,
          null,
        );
        expect((yield* updatedCli.install({ start: false })).installBinDir).toBe(installBinDir);
        expect(yield* fs.readFileString(plan.unitPath)).toBe(unit.replaceAll("1.2.3", "1.2.4"));

        const replacementCli = yield* makeService(
          "",
          "1.2.4",
          undefined,
          false,
          undefined,
          false,
          "/replacement/bin",
        );
        expect((yield* replacementCli.status).current).toBe(false);
        expect((yield* replacementCli.install()).installBinDir).toBe("/replacement/bin");
        const laterCli = yield* makeService("", "1.2.4", undefined, false, undefined, false, "");
        expect((yield* laterCli.status).current).toBe(true);
        expect((yield* laterCli.install()).installBinDir).toBe("/replacement/bin");
      }),
  );

  it.effect.each([
    "unset",
    "empty",
    "relative",
    "relocated",
    "shell-only",
    "manager-only",
    "manager-unavailable",
  ] as const)("installs, discovers, restarts, and uninstalls with $XDG_CONFIG_HOME %s", (setting) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const configRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-xdg-config-" });
      const xdgConfigHome = {
        unset: undefined,
        empty: "",
        relative: "relative-config",
        relocated: path.join(configRoot, "config root"),
        "shell-only": path.join(configRoot, "config root"),
        "manager-only": undefined,
        "manager-unavailable": path.join(configRoot, "config root"),
      }[setting];
      const managerXdgConfigHome =
        setting === "shell-only"
          ? ""
          : setting === "manager-only"
            ? path.join(configRoot, "config root")
            : undefined;
      const { service, makeService, home, statePath, timeouts, runtime, control } =
        yield* makeHarness("linux", undefined, xdgConfigHome, managerXdgConfigHome);
      const unitPath = path.join(
        setting === "relocated" || setting === "manager-only" || setting === "manager-unavailable"
          ? path.join(configRoot, "config root")
          : path.join(home, ".config"),
        "systemd",
        "user",
        "kl42code.service",
      );
      expect(yield* service.status).toMatchObject({ installed: false, unitPath });
      const plan = yield* service.install();
      expect(plan.unitPath).toBe(unitPath);
      if (setting === "manager-unavailable") {
        control.failCommand =
          "busctl --user --json=short get-property org.freedesktop.systemd1 /org/freedesktop/systemd1 org.freedesktop.systemd1.Manager UnitPath";
      }
      const discoveredService = yield* makeService();

      expect(parseServiceState(yield* fs.readFileString(statePath))).toEqual({
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        activeVersion: "1.2.3",
      });
      expect(plan.program).toEqual([runtime.entryPath, "__service-launcher"]);
      expect(yield* fs.readFileString(plan.unitPath)).not.toContain("T3CODE_INSTALL_BIN_DIR");
      expect(yield* fs.readFileString(plan.unitPath)).toContain(
        `ExecStart=${runtime.entryPath} __service-launcher`,
      );
      expect(yield* service.status).toMatchObject({
        current: true,
        installedVersion: "1.2.3",
      });
      expect(yield* discoveredService.status).toMatchObject({
        installed: true,
        current: true,
        unitPath,
      });
      expect(yield* discoveredService.restart).toBe("restarted");
      const pendingState = JSON.stringify({
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        activeVersion: "1.2.3",
        update: {
          id: "u",
          fromVersion: "1.2.3",
          targetVersion: "1.2.4",
          dbPath: "/tmp/state.sqlite",
          status: "pending",
        },
      });
      yield* fs.writeFileString(statePath, pendingState);
      expect((yield* service.status).current).toBe(false);
      expect(yield* discoveredService.uninstall).toBe(true);
      expect(yield* fs.exists(unitPath)).toBe(false);
      expect((yield* discoveredService.status).installed).toBe(false);
      // systemd can take 90s to stop, exceeding the runner's 60s default.
      expect(timeouts.get("systemctl --user disable --now kl42code.service")).toEqual(
        Duration.seconds(120),
      );
    }),
  );

  it.effect.each(["linux", "darwin"] as const)(
    "reports the installed version across launcher protocols on %s",
    (platform) =>
      Effect.gen(function* () {
        const { service, fs, statePath } = yield* makeHarness(platform);
        yield* service.install();

        for (const protocol of [SERVICE_LAUNCHER_PROTOCOL - 1, SERVICE_LAUNCHER_PROTOCOL + 1]) {
          yield* fs.writeFileString(
            statePath,
            `{"protocol":${protocol},"activeVersion":"1.2.4-nightly.1","update":{"status":"unknown"}}`,
          );
          expect(yield* service.status).toMatchObject({
            current: false,
            installedVersion: "1.2.4-nightly.1",
          });
          yield* service.install({ allowDowngrade: true });
          expect(parseServiceState(yield* fs.readFileString(statePath))).toEqual({
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.2.3",
            previousVersion: "1.2.4-nightly.1",
          });
        }
      }),
  );

  // regression: #5302 prevent accidental service downgrades
  it.effect("reports an unknown version for invalid service state", () =>
    Effect.gen(function* () {
      const { service, fs, statePath } = yield* makeHarness();
      yield* service.install();

      for (const stateText of [
        "{",
        '{"activeVersion":"latest"}',
        '{"activeVersion":"1.2"}',
        '{"activeVersion":123}',
      ]) {
        yield* fs.writeFileString(statePath, stateText);
        const status = yield* service.status;
        expect(status.current).toBe(false);
        expect(status.installedVersion).toBeUndefined();
      }
    }),
  );

  it.effect.each(["linux", "darwin"] as const)(
    "preserves a newer version that finishes updating during stop on %s",
    (platform) =>
      Effect.gen(function* () {
        const { service, fs, statePath, commands, control } = yield* makeHarness(platform);
        const plan = yield* service.install();
        const unit = yield* fs.readFileString(plan.unitPath);
        control.stateAfterStop = `{"protocol":${SERVICE_LAUNCHER_PROTOCOL + 1},"activeVersion":"1.2.4"}`;
        commands.length = 0;

        const error = yield* service.install().pipe(Effect.flip);

        expect(error).toMatchObject({
          _tag: "BootServiceDowngradeRefusedError",
          installedVersion: "1.2.4",
          targetVersion: "1.2.3",
        });
        expect(yield* fs.readFileString(statePath)).toBe(control.stateAfterStop);
        expect(yield* fs.readFileString(plan.unitPath)).toBe(unit);
        expect(
          commands.filter(
            (command) =>
              command.startsWith(platform === "linux" ? "systemctl " : "launchctl ") &&
              !command.includes("show-environment"),
          ),
        ).toEqual(
          platform === "linux"
            ? [
                "systemctl --user stop kl42code.service",
                "systemctl --user reset-failed kl42code.service",
                "systemctl --user restart kl42code.service",
              ]
            : [
                "launchctl bootout --wait gui/501/dev.kl42.code.service",
                `launchctl bootstrap gui/501 ${plan.unitPath}`,
              ],
        );
      }),
  );

  // regression: #5302 prevent accidental service downgrades
  it.effect("allows an explicit downgrade", () =>
    Effect.gen(function* () {
      const { service, fs, statePath } = yield* makeHarness();
      yield* service.install();
      yield* fs.writeFileString(
        statePath,
        `{"protocol":${SERVICE_LAUNCHER_PROTOCOL},"activeVersion":"1.2.4"}`,
      );

      yield* service.install({ allowDowngrade: true });

      expect(parseServiceState(yield* fs.readFileString(statePath))?.activeVersion).toBe("1.2.3");
      expect((yield* service.status).current).toBe(true);
    }),
  );

  it.effect("retains only the previous selection across upgrades, reinstalls and rollbacks", () =>
    Effect.gen(function* () {
      const { service, fs, statePath, makeService } = yield* makeHarness();
      yield* service.install();
      const newer = yield* makeService(undefined, "1.2.4");
      const newest = yield* makeService(undefined, "1.2.5");
      for (const [target, options, activeVersion, previousVersion] of [
        [newer, undefined, "1.2.4", "1.2.3"],
        [newer, undefined, "1.2.4", "1.2.3"],
        [newest, { start: false }, "1.2.5", "1.2.4"],
        [newer, { allowDowngrade: true }, "1.2.4", "1.2.5"],
        [newest, undefined, "1.2.5", "1.2.4"],
      ] as const) {
        yield* target.install(options);
        expect(parseServiceState(yield* fs.readFileString(statePath))).toEqual({
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion,
          previousVersion,
        });
      }
    }),
  );

  it.effect("repairs versions with equal SemVer precedence without an override", () =>
    Effect.gen(function* () {
      const { service, fs, statePath } = yield* makeHarness();
      yield* service.install();
      yield* fs.writeFileString(
        statePath,
        `{"protocol":${SERVICE_LAUNCHER_PROTOCOL},"activeVersion":"1.2.3+previous-build"}`,
      );

      yield* service.install();

      expect((yield* service.status).current).toBe(true);
    }),
  );

  it.effect.each(["linux", "darwin"] as const)(
    "install with start=false rewrites files, preserves service.env, and marks a restart pending on %s",
    (platform) =>
      Effect.gen(function* () {
        const { service, fs, baseDir, statePath, commands, makeService } =
          yield* makeHarness(platform);
        const path = yield* Path.Path;
        const envPath = path.join(baseDir, SERVICE_ENV_FILE);
        const envBytes = new TextEncoder().encode(
          '# user configuration\r\nT3CODE_TOKEN="literal $HOME # token"',
        );
        yield* fs.writeFile(envPath, envBytes);
        yield* service.install();
        expect(new Uint8Array(yield* fs.readFile(envPath))).toEqual(envBytes);
        yield* service.install();
        expect(new Uint8Array(yield* fs.readFile(envPath))).toEqual(envBytes);
        commands.length = 0;

        const newer = yield* makeService(undefined, "1.2.4");
        const plan = yield* newer.install({ start: false });
        expect(new Uint8Array(yield* fs.readFile(envPath))).toEqual(envBytes);

        expect(parseServiceState(yield* fs.readFileString(statePath))).toEqual({
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.2.4",
          previousVersion: "1.2.3",
        });
        if (platform === "darwin") {
          const launcher = serviceLauncherPaths(path, baseDir, "kl42code");
          expect(plan.program[0]).toBe(launcher.entryPath);
          expect((yield* fs.readFileString(launcher.versionPath)).trim()).toBe("1.2.4");
        } else {
          expect(yield* fs.readFileString(plan.unitPath)).toContain("versions/1.2.4/t3");
        }
        expect(
          commands.filter(
            (command) =>
              /^(systemctl|launchctl) /.test(command) && !command.includes("show-environment"),
          ),
        ).toEqual([]);
        const status = yield* newer.status;
        expect(status.current).toBe(false);
        expect(status.problems).toContain("restart-pending");

        commands.length = 0;
        expect(yield* newer.restart).toBe("restarted");
        expect((yield* newer.status).problems).not.toContain("restart-pending");
        expect((yield* newer.status).current).toBe(true);

        const latest = yield* makeService(undefined, "1.2.5");
        yield* latest.install({ start: true });
        expect(parseServiceState(yield* fs.readFileString(statePath))).toEqual({
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.2.5",
          previousVersion: "1.2.4",
        });
        if (platform === "darwin") {
          const launcher = serviceLauncherPaths(path, baseDir, "kl42code");
          expect((yield* fs.readFileString(launcher.versionPath)).trim()).toBe("1.2.5");
        } else {
          expect(yield* fs.readFileString(plan.unitPath)).toContain("versions/1.2.5/t3");
        }
        expect((yield* latest.status).current).toBe(true);
        expect(
          yield* fs.exists(path.join(path.dirname(statePath), SERVICE_RESTART_PENDING_FILE)),
        ).toBe(false);
      }),
  );

  it.effect(
    "serializes a local install with another process reconciling an older unit snapshot",
    () =>
      Effect.gen(function* () {
        const { service, fs, home, statePath, makeService, runtime } = yield* makeHarness();
        const path = yield* Path.Path;
        const plan = yield* service.install();
        const unit = yield* fs.readFileString(plan.unitPath);
        yield* fs.writeFileString(
          plan.unitPath,
          unit.replace("versions/1.2.3/t3", "versions/1.2.2/t3"),
        );
        yield* fs.writeFileString(
          statePath,
          JSON.stringify({
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.2.3",
            update: {
              id: "committed",
              fromVersion: "1.2.2",
              targetVersion: "1.2.3",
              status: "committed",
            },
          }),
        );
        const rejection = path.join(plan.baseDir, "rejected-update");
        const databasePath = path.join(plan.baseDir, "userdata", "statev2.sqlite");
        yield* fs.writeFileString(databasePath, "database");
        yield* fs.writeFileString(
          runtime.entryPath,
          `#!${process.execPath}
import { writeFileSync } from "node:fs";
if (process.argv[2] === "secrets-store") process.exit(1);
if (process.argv[2] === "__service-preflight") {
  console.log(JSON.stringify({ status: "ready", version: "1.2.3", launcherProtocol: Number(process.argv[process.argv.indexOf("--launcher-protocol") + 1]) }));
  process.exit(0);
}
process.on("message", message => {
  if (message === "request-update") process.send({ type: "request-update", targetVersion: "1.2.5", dbPath: ${JSON.stringify(databasePath)} });
  if (message.type === "update-rejected") {
    writeFileSync(${JSON.stringify(rejection)}, message.reason);
    process.exit(0);
  }
});
`,
        );
        yield* fs.chmod(runtime.entryPath, 0o755);
        const newer = yield* makeService(undefined, "1.2.4");
        yield* makeService(undefined, "1.2.5");
        const snapshot = Promise.withResolvers<void>();
        const milestone = Promise.withResolvers<void>();
        const script = path.join(plan.baseDir, "launcher-contention.mjs");
        yield* fs.writeFileString(
          script,
          `
import fs from "node:fs/promises";
import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
const server = Promise.withResolvers();
const originalSpawn = cp.spawn;
cp.spawn = (...args) => { const child = originalSpawn(...args); server.resolve(child); return child; };
process.on("message", async message => {
  if (message === "installed") (await server.promise).send("request-update");
});
const originalRead = fs.readFile;
fs.readFile = async (...args) => {
  const contents = await originalRead(...args);
  if (args[0] === ${JSON.stringify(plan.unitPath)}) {
    fs.readFile = originalRead;
    syncBuiltinESMExports();
    const resume = new Promise(resolve => process.once("message", resolve));
    process.send("snapshot");
    await resume;
  }
  return contents;
};
syncBuiltinESMExports();
const { Launcher, readServiceState } = await import(${JSON.stringify(import.meta.resolve("../serviceLauncher.ts"))});
const launcher = new Launcher(${JSON.stringify(plan.baseDir)}, await readServiceState(${JSON.stringify(statePath)}), {
  serviceUnit: { path: ${JSON.stringify(plan.unitPath)}, reload: async () => {} },
});
try { await launcher.run(); throw Error("unexpected completion"); }
catch (error) {
  if (!error.message.includes("Active child exited unexpectedly (0)")) throw error;
}
const { acquireServiceSelectionLock } = await import(${JSON.stringify(import.meta.resolve("./serviceSelectionLock.ts"))});
// Exit owning the real lease, as a crashed process would.
await acquireServiceSelectionLock(${JSON.stringify(plan.unitPath)});
process.disconnect();
`,
        );
        const child = yield* Effect.acquireRelease(
          Effect.sync(() =>
            NodeChildProcess.fork(script, [], {
              execArgv: [],
              stdio: ["ignore", "inherit", "inherit", "ipc"],
              env: buildSanitizedChildEnv({
                fixtureRoot: home,
                baseDir: plan.baseDir,
              }),
            }),
          ),
          (child) =>
            Effect.sync(() => {
              if (child.exitCode === null && child.signalCode === null) child.kill();
            }),
        );
        const exited = new Promise<void>((resolve, reject) => {
          child.once("error", reject);
          child.once("exit", (code) =>
            code === 0 ? resolve() : reject(new Error(`launcher exited ${code}`)),
          );
        });
        child.on("message", (message) => {
          if (message === "snapshot") snapshot.resolve();
        });
        yield* Effect.promise(() =>
          Promise.race([
            snapshot.promise,
            exited.then(() => {
              throw new Error("launcher exited before snapshot");
            }),
          ]),
        );
        leaseObserver.contended = (destination) => {
          if (destination === statePath + ".selection-lock") milestone.resolve();
        };
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            leaseObserver.contended = () => {};
          }),
        );
        const installing = yield* newer
          .install({ start: false })
          .pipe(Effect.ensuring(Effect.sync(() => milestone.resolve())), Effect.forkChild);
        // Resume the launcher once the installer contends for the selection lease, or once an
        // uncoordinated installer has finished, which makes the stale snapshot win.
        yield* Effect.promise(() => milestone.promise);
        child.send("resume");
        yield* Fiber.join(installing);
        child.send("installed");
        yield* Effect.promise(() => exited);
        expect(yield* fs.readFileString(rejection)).toContain("Service selection changed");
        expect(parseServiceState(yield* fs.readFileString(statePath))).toEqual({
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.2.4",
          previousVersion: "1.2.3",
        });
        expect(yield* fs.readFileString(plan.unitPath)).toContain("versions/1.2.4/t3");
        expect(
          yield* fs.readFileString(
            path.join(path.dirname(statePath), SERVICE_RESTART_PENDING_FILE),
          ),
        ).toBe("1.2.4\n");
        // The next installer reclaims the dead owner and releases its own lease.
        yield* newer.install({ start: false });
        expect(yield* fs.exists(plan.unitPath + ".selection-lock")).toBe(false);
      }),
  );

  it.effect(
    "install with start=false refuses an unreadable existing service definition before writing the marker",
    () =>
      Effect.gen(function* () {
        const { service, fs, statePath, makeService } = yield* makeHarness();
        const path = yield* Path.Path;
        yield* service.install();
        const newer = yield* makeService(undefined, "1.2.4");
        const unitPath = (yield* service.status).unitPath;
        yield* fs.remove(unitPath);
        yield* fs.makeDirectory(unitPath);
        yield* fs.writeFileString(path.join(unitPath, "occupied"), "");

        const error = yield* newer.install({ start: false }).pipe(Effect.flip);
        expect(error._tag).toBe("BootServiceInstallError");
        expect(
          yield* fs.exists(path.join(path.dirname(statePath), SERVICE_RESTART_PENDING_FILE)),
        ).toBe(false);
      }),
  );

  it.effect("install with start=false refuses while a remote update is pending", () =>
    Effect.gen(function* () {
      const { service, fs, statePath } = yield* makeHarness();
      yield* service.install();
      const pendingState = JSON.stringify({
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        activeVersion: "1.2.3",
        update: {
          id: "u",
          fromVersion: "1.2.3",
          targetVersion: "1.2.4",
          dbPath: "/tmp/state.sqlite",
          status: "pending",
        },
      });
      yield* fs.writeFileString(statePath, pendingState);

      const error = yield* service.install({ start: false }).pipe(Effect.flip);
      expect(error._tag).toBe("BootServiceUpdatePendingError");
      expect(yield* fs.readFileString(statePath)).toBe(pendingState);
      yield* fs.remove((yield* service.status).unitPath);
      expect((yield* service.install({ start: false }).pipe(Effect.flip))._tag).toBe(
        "BootServiceUpdatePendingError",
      );
      expect(yield* fs.readFileString(statePath)).toBe(pendingState);
    }),
  );

  it.effect("pauses only this home's running service for maintenance, even when it fails", () =>
    Effect.gen(function* () {
      const { service, commands, control, makeService, markersAtStop } = yield* makeHarness();
      yield* service.install();
      const failure = yield* service
        .withStopped(Effect.failSync(() => (control.active ? "running" : "repair failed")))
        .pipe(Effect.flip);
      expect(failure).toBe("repair failed");
      expect(markersAtStop).toEqual([false]);
      expect(control.active).toBe(true);

      control.failCommand = "systemctl --user stop kl42code.service";
      let ran = false;
      const stopFailure = yield* service
        .withStopped(
          Effect.sync(() => {
            ran = true;
          }),
        )
        .pipe(Effect.flip);
      expect(stopFailure).toMatchObject({
        _tag: "BootServiceCommandError",
        step: "stopping the installed service",
      });
      expect(ran).toBe(false);
      expect(control.active).toBe(true);
      control.failCommand = undefined;

      control.active = false;
      commands.length = 0;
      yield* service.withStopped(Effect.sync(() => commands.push("repair")));
      expect(commands).toEqual([
        "systemctl --user is-enabled kl42code.service",
        "systemctl --user is-active kl42code.service",
        "systemctl --user stop kl42code.service",
        "repair",
        "systemctl --user reset-failed kl42code.service",
        "systemctl --user restart kl42code.service",
      ]);
      expect(control.active).toBe(true);
      control.enabled = false;
      yield* service.withStopped(Effect.void);
      expect(control).toMatchObject({ active: true, enabled: false });
      control.active = false;
      control.enabled = false;
      commands.length = 0;
      yield* service.withStopped(Effect.sync(() => commands.push("repair")));
      expect(commands).toContain("systemctl --user stop kl42code.service");
      expect(commands).not.toContain("systemctl --user restart kl42code.service");
      expect(control.active).toBe(false);
      control.enabled = true;
      control.active = true;

      const fs = yield* FileSystem.FileSystem;
      const otherHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-doctor-other-" });
      const other = yield* makeService(undefined, "1.2.3", otherHome);
      commands.length = 0;
      expect(yield* other.withStopped(Effect.sync(() => control.active))).toBe(true);
      expect(commands).toEqual([]);
    }),
  );

  it.effect.each(["layout refusal", "manager failure"] as const)(
    "keeps the maintenance failure and reports a failed restart after %s",
    (blockage) =>
      Effect.gen(function* () {
        const { baseDir, fs, service, control } = yield* makeHarness();
        const path = yield* Path.Path;
        yield* service.install();
        const operation = Effect.gen(function* () {
          if (blockage === "manager failure") {
            control.failCommand = "systemctl --user restart kl42code.service";
          } else {
            yield* fs.writeFileString(
              path.join(baseDir, "userdata", "environment-restore-journal.json"),
              '{"version":1}',
            );
          }
          return yield* Effect.fail("The database repair failed.");
        });
        const exit = yield* service.withStopped(operation).pipe(Effect.exit);
        if (Exit.isSuccess(exit)) throw new Error("Maintenance unexpectedly succeeded.");
        const failures = Cause.pretty(exit.cause);
        expect(failures).toContain("The database repair failed.");
        expect(failures).toContain("The service was stopped.");
        expect(failures).toContain(`kl42code service restart --base-dir '${baseDir}'`);
        expect((yield* TestConsole.errorLines).join("\n")).toContain("The service was stopped.");
        expect(control.active).toBe(false);
      }).pipe(Effect.provide(Layer.fresh(TestConsole.layer))),
  );

  it.effect.each(["online", "offline"] as const)(
    "reports the owning service and log through a database alias (%s owner archive)",
    (archive) =>
      Effect.gen(function* () {
        const { baseDir, fs, service, makeService } = yield* makeHarness();
        const path = yield* Path.Path;
        const plan = yield* service.install();
        const ownerDir = yield* fs.realPath(baseDir);
        const stateDir = path.join(ownerDir, "userdata");
        const database = path.join(stateDir, "statev2.sqlite");
        const alias = yield* fs.makeTempDirectoryScoped({ prefix: "t3-status-alias-" });
        yield* fs.makeDirectory(path.join(alias, "userdata"));
        yield* fs.writeFileString(database, "live image");
        yield* fs.symlink(database, path.join(alias, "userdata", "statev2.sqlite"));
        yield* fs.writeFileString(
          path.join(stateDir, ".service-update-pending"),
          JSON.stringify({ launcherBaseDir: ownerDir, updateId: "pending" }),
        );

        const aliasedService = yield* makeService(undefined, "1.2.3", alias);
        if (archive === "offline") {
          yield* fs.symlink(
            path.join(ownerDir, "offline-volume", "state.sqlite"),
            path.join(stateDir, "state.sqlite"),
          );
          yield* Effect.promise(() =>
            writeServiceState(path.join(ownerDir, "runtime", "service-state.json"), {
              protocol: SERVICE_LAUNCHER_PROTOCOL,
              activeVersion: "1.2.3",
              update: {
                id: "pending",
                status: "pending",
                fromVersion: "1.2.3",
                targetVersion: "1.2.4",
                dbPath: database,
              },
            }),
          );
        }
        const status = yield* aliasedService.status;
        expect(status.pendingUpdateBaseDir).toBe(ownerDir);
        expect(status.logPath).toBe(plan.logPath);
        if (archive === "offline") {
          expect(status.maintenanceReason).toBe("database-target-unproved");
          return;
        }
        const lines = (yield* serviceMaintenanceLines(status, alias)).join("\n");
        const ownerArgument = hostShellWord(yield* HostProcess.Platform, ownerDir);
        expect(lines).toContain(`kl42code service restart --base-dir ${ownerArgument}`);
        expect(lines).not.toContain("__service-launcher");

        yield* service.uninstall;
        const standalone = yield* aliasedService.status;
        expect(yield* fs.exists(path.join(stateDir, ".service-update-pending"))).toBe(true);
        expect((yield* serviceMaintenanceLines(standalone, alias)).join("\n")).toContain(
          `kl42code __service-launcher --base-dir ${ownerArgument}`,
        );
      }).pipe(Effect.provideService(HostProcess.IsExecutable, false)),
  );

  it.effect.each([false, true])(
    "reports the unreadable fence in service status with a live park marker: %s",
    (running) =>
      Effect.gen(function* () {
        const { baseDir, fs, service } = yield* makeHarness();
        const path = yield* Path.Path;
        const stateDir = path.join(baseDir, "userdata");
        yield* fs.makeDirectory(stateDir, { recursive: true });
        const fence = path.join(yield* fs.realPath(stateDir), ".service-update-pending");
        yield* fs.writeFileString(fence, "{bad-json");
        if (running) {
          const owner = yield* Effect.acquireRelease(
            Effect.sync(() => new NodeSqlite.DatabaseSync(serviceLauncherLockPath(baseDir))),
            (db) => Effect.sync(() => db.close()),
          );
          owner.exec("BEGIN EXCLUSIVE;");
          yield* fs.writeFileString(
            path.join(baseDir, "runtime", ".service-maintenance-parked"),
            "database-admission-changed\n",
          );
        }
        const status = yield* service.status;
        expect(status.maintenanceReason).toBe("update-fence-unreadable");
        expect(status).toHaveProperty("maintenancePath", fence);
      }),
  );

  it.effect.each(["stopped", "parked"] as const)(
    "names the missing selection file instead of treating its fence as orphaned (%s)",
    (activity) =>
      Effect.gen(function* () {
        const { baseDir, fs, service } = yield* makeHarness();
        const path = yield* Path.Path;
        const owner = yield* fs.realPath(baseDir);
        const stateDir = path.join(owner, "userdata");
        const selectionPath = path.join(owner, "runtime", "service-state.json");
        const fence = path.join(stateDir, ".service-update-pending");
        yield* fs.makeDirectory(stateDir, { mode: 0o700 });
        yield* fs.makeDirectory(path.join(stateDir, "secrets"), { mode: 0o700 });
        yield* Effect.promise(async () => {
          const lease = acquireLayoutLock(stateDir, {
            mode: "exclusive",
            busyTimeoutMs: 0,
            createIfMissing: true,
          });
          try {
            await runFixtureTransition({ baseDir: owner, stateDir, command: "upgrade", lease });
          } finally {
            lease.release();
          }
          await writeServiceState(selectionPath, {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.2.3",
            update: {
              id: "pending",
              status: "pending",
              fromVersion: "1.2.3",
              targetVersion: "1.2.4",
              dbPath: path.join(stateDir, "statev2.sqlite"),
            },
          });
        });
        const contents = JSON.stringify({ launcherBaseDir: owner, updateId: "pending" });
        yield* fs.writeFileString(fence, contents);
        yield* fs.rename(selectionPath, `${selectionPath}.saved`);
        if (activity === "parked") {
          const lifetime = yield* Effect.acquireRelease(
            Effect.sync(() => new NodeSqlite.DatabaseSync(serviceLauncherLockPath(owner))),
            (db) => Effect.sync(() => db.close()),
          );
          lifetime.exec("BEGIN EXCLUSIVE;");
          yield* fs.writeFileString(
            path.join(owner, "runtime", ".service-maintenance-parked"),
            "selection-unreadable\n",
          );
        }

        const lines = (yield* serviceMaintenanceLines(yield* service.status, baseDir)).join("\n");

        expect.soft(lines).toContain(`Recover the service selection at ${selectionPath}`);
        expect.soft(lines).not.toContain("no update is recorded as pending for it");
        expect.soft(lines).not.toContain("Removing it by hand");
        expect.soft(yield* fs.readFileString(fence)).toBe(contents);
        expect(yield* fs.exists(selectionPath)).toBe(false);
      }).pipe(Effect.provideService(HostProcess.IsExecutable, false)),
  );

  it.effect.each([
    ["restart", false],
    ["restart", true],
    ["install", false],
    ["install", true],
  ] as const)(
    "reports the physical path of an unreadable fence on %s (during preflight: %s)",
    ([operation, duringPreflight]) =>
      Effect.gen(function* () {
        const { baseDir, fs, service, control } = yield* makeHarness();
        const path = yield* Path.Path;
        yield* service.install();
        const stateDir = path.join(baseDir, "userdata");
        yield* fs.makeDirectory(stateDir, { recursive: true });
        const fence = path.join(yield* fs.realPath(stateDir), ".service-update-pending");
        const corrupt = fs.writeFileString(fence, "{bad-json").pipe(Effect.orDie);
        if (duringPreflight) control.duringPreflight = corrupt;
        else yield* corrupt;

        const refused =
          operation === "install"
            ? yield* service.install().pipe(Effect.flip)
            : yield* service.restart.pipe(Effect.flip);
        expect(refused._tag).toBe("BootServiceAdmissionError");
        expect(refused.message).toContain("Could not read the service update fence");
        expect(refused.message).not.toContain("update-fence-unreadable");
        expect(refused.message).toContain(fence);
      }),
  );

  it.effect("names the owning home when a foreign fence blocks restart and install", () =>
    Effect.gen(function* () {
      const { baseDir, fs, service } = yield* makeHarness();
      const path = yield* Path.Path;
      yield* service.install();
      const stateDir = path.join(baseDir, "userdata");
      yield* fs.makeDirectory(stateDir, { recursive: true });
      const ownerDir = path.join(path.dirname(baseDir), "launcher owner's home");
      yield* fs.makeDirectory(ownerDir);
      yield* fs.writeFileString(
        path.join(stateDir, ".service-update-pending"),
        JSON.stringify({ launcherBaseDir: ownerDir, updateId: "pending" }),
      );
      const command = `kl42code service status --base-dir ${hostShellWord("linux", ownerDir)}`;

      const refusedRestart = yield* service.restart.pipe(Effect.flip);
      const refusedInstall = yield* service.install().pipe(Effect.flip);
      expect(refusedRestart.message).toContain(command);
      expect(refusedInstall.message).toContain(command);
    }),
  );

  it.effect("restart and install leave a service that serves another T3 home alone", () =>
    Effect.gen(function* () {
      const { service, fs, baseDir, commands, makeService } = yield* makeHarness();
      const plan = yield* service.install();
      const unit = yield* fs.readFileString(plan.unitPath);
      const path = yield* Path.Path;
      const otherHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-other-home-" });

      const other = yield* makeService(undefined, "1.2.3", path.join(otherHome, ".t3"));
      commands.length = 0;
      expect(yield* other.restart).toBe("skipped");
      const refused = yield* other.install().pipe(Effect.flip);
      expect(refused._tag).toBe("BootServiceOtherBaseDirError");
      // The CLI prints a user message without a stack trace.
      expect(CliError.getUserMessage(refused)).toBe(refused.message);
      expect(yield* fs.readFileString(plan.unitPath)).toBe(unit);
      expect(commands).toEqual([]);
      expect((yield* other.status).otherBaseDir).toBe(baseDir);

      const quoted = yield* makeService(undefined, "1.2.3", path.join(otherHome, 'T3 "Data"'));
      commands.length = 0;
      const unloadable = yield* quoted.install().pipe(Effect.flip);
      expect(unloadable._tag).toBe("BootServiceBaseDirUnsupportedError");
      expect(CliError.getUserMessage(unloadable)).toBe(unloadable.message);
      expect(yield* fs.readFileString(plan.unitPath)).toBe(unit);
      expect(commands).toEqual([]);
    }),
  );

  it.effect.each(["linux", "darwin"] as const)(
    "keeps managing an installed T3 Code service in place on %s",
    (platform) =>
      Effect.gen(function* () {
        const { service, fs, baseDir, commands, makeService } = yield* makeHarness(platform);
        const path = yield* Path.Path;
        const [current, legacy, legacyName] =
          platform === "darwin"
            ? [
                "dev.kl42.code.service.plist",
                "com.t3tools.t3code.service.plist",
                "com.t3tools.t3code.service",
              ]
            : ["kl42code.service", "t3code.service", "t3code.service"];
        const plan = yield* service.install();
        expect(path.basename(plan.unitPath)).toBe(current);
        const legacyPath = path.join(path.dirname(plan.unitPath), legacy);
        yield* fs.rename(plan.unitPath, legacyPath);

        const upgraded = yield* makeService();
        commands.length = 0;
        const reinstalled = yield* upgraded.install();
        expect(reinstalled.unitPath).toBe(legacyPath);
        // A second unit would start a second server on the same machine.
        expect(yield* fs.exists(plan.unitPath)).toBe(false);
        expect(commands.some((command) => command.includes(legacyName))).toBe(true);
        expect(commands.filter((command) => command.includes("kl42"))).toEqual([]);

        const migrated = yield* makeService(undefined, "1.2.3", path.join(baseDir, "..", "new"));
        const refused = yield* migrated.install().pipe(Effect.flip);
        expect(refused._tag).toBe("BootServiceOtherBaseDirError");
        expect(yield* fs.exists(plan.unitPath)).toBe(false);

        // With both installed, each home manages the unit that serves it.
        yield* fs.writeFileString(plan.unitPath, "");
        expect((yield* (yield* makeService()).status).unitPath).toBe(legacyPath);
      }),
  );

  it.effect.each(["linux", "darwin"] as const)(
    "picks between two installed services by the real home on %s",
    (platform) =>
      Effect.gen(function* () {
        const { service, fs, baseDir, commands, makeService } = yield* makeHarness(platform);
        const path = yield* Path.Path;
        const plan = yield* service.install();
        const unit = yield* fs.readFileString(plan.unitPath);
        const legacyPath = path.join(
          path.dirname(plan.unitPath),
          platform === "darwin" ? "com.t3tools.t3code.service.plist" : "t3code.service",
        );
        yield* fs.writeFileString(legacyPath, unit);
        const other = yield* fs.makeTempDirectoryScoped({ prefix: "t3-other-home-" });
        yield* fs.writeFileString(plan.unitPath, unit.replaceAll(baseDir, other));

        const link = path.join(other, "link");
        yield* fs.symlink(baseDir, link);
        const linked = yield* makeService(undefined, "1.2.3", link);
        const status = yield* linked.status;
        expect(status.unitPath).toBe(legacyPath);
        expect(status.otherBaseDir).toBeUndefined();
        expect((yield* linked.install()).unitPath).toBe(legacyPath);

        yield* fs.writeFileString(plan.unitPath, unit);
        const ambiguous = yield* makeService(undefined, "1.2.3", link);
        expect((yield* ambiguous.status).problems).toContain("service-ambiguous");
        commands.length = 0;
        for (const refused of [
          yield* ambiguous.install().pipe(Effect.flip),
          yield* ambiguous.uninstall.pipe(Effect.flip),
        ]) {
          expect(refused.message).toContain(plan.unitPath);
          expect(refused.message).toContain(legacyPath);
        }
        expect(commands).toEqual([]);
        yield* fs.remove(plan.unitPath);

        expect(yield* (yield* makeService(undefined, "1.2.3", link)).uninstall).toBe(true);
        expect(yield* fs.exists(legacyPath)).toBe(false);
      }),
  );

  it.effect("hands the whole install to systemd without changing the running service", () =>
    Effect.gen(function* () {
      const { fs, commands, invocations, control, makeService } = yield* makeHarness();
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-handoff-" });
      const baseDir = path.join(home, "T3 Data 100%", "${UNSET}", "$literal");
      const outside = yield* makeService(undefined, "1.2.3", baseDir);
      const plan = yield* outside.install();
      const statePath = path.join(baseDir, "runtime", "service-state.json");
      const state = yield* fs.readFileString(statePath);
      const unit = yield* fs.readFileString(plan.unitPath);
      const inside = yield* makeService(undefined, "1.2.4", baseDir, true);
      control.duringHandoff = Effect.sync(() => {
        const lease = acquireLayoutLock(path.join(baseDir, "userdata"), {
          mode: "exclusive",
          busyTimeoutMs: 0,
          createIfMissing: true,
        });
        lease.release();
      });
      commands.length = 0;
      invocations.length = 0;

      const result = yield* inside.install({ allowDowngrade: true });

      expect(yield* fs.readFileString(statePath)).toBe(state);
      expect(yield* fs.readFileString(plan.unitPath)).toBe(unit);
      expect(commands).not.toContain("systemctl --user stop kl42code.service");
      expect(result).toMatchObject({ handedOff: true, logPath: plan.logPath });
      const handoffs = invocations.filter(({ command }) => command === "systemd-run");
      expect(handoffs).toHaveLength(1);
      expect(handoffs[0]?.args).toEqual([
        "--user",
        "--collect",
        "--quiet",
        `--property=StandardOutput=append:${plan.logPath}`,
        `--property=StandardError=append:${plan.logPath}`,
        "--setenv=T3_BOOT_SERVICE_UNIT=",
        pinnedRuntimePaths(path, baseDir, "1.2.4", "linux").entryPath,
        "service",
        "install",
        "--base-dir",
        path.join(home, "T3 Data 100%", "$${UNSET}", "$$literal"),
        "--allow-downgrade",
      ]);

      const handoff = handoffs[0]!;
      control.failCommand = `${handoff.command} ${handoff.args.join(" ")}`;
      const error = yield* inside.install({ allowDowngrade: true }).pipe(Effect.flip);
      expect(error).toMatchObject({ _tag: "BootServiceCommandError", exitCode: 1 });
      expect(yield* fs.readFileString(statePath)).toBe(state);
      expect(yield* fs.readFileString(plan.unitPath)).toBe(unit);
      expect(control.active).toBe(true);
      expect(commands).not.toContain("systemctl --user stop kl42code.service");
    }),
  );

  it.effect(
    "queues an in-service restart without stopping the caller, even on handoff failure",
    () =>
      Effect.gen(function* () {
        const {
          service,
          fs,
          statePath,
          commands,
          control,
          makeService,
          markersAtStop,
          markersAtPreparation,
        } = yield* makeHarness();
        const plan = yield* service.install();
        const state = yield* fs.readFileString(statePath);
        const relayMarker = `${plan.baseDir}/runtime/${DESKTOP_UPDATE_RESTART_MARKER_FILE}`;
        const marker = `${plan.baseDir}/runtime/${SERVICE_RESTART_PENDING_FILE}`;
        yield* fs.writeFileString(marker, "1.2.3\n");
        const inside = yield* makeService(undefined, "1.2.3", undefined, true);
        commands.length = 0;
        control.failCommand = "systemctl --user daemon-reload";

        const error = yield* inside.restart.pipe(Effect.flip);
        expect(error).toMatchObject({ _tag: "BootServiceCommandError", exitCode: 1 });
        expect(commands).toEqual(["systemctl --user daemon-reload"]);
        expect(control.active).toBe(true);
        expect(yield* fs.exists(relayMarker)).toBe(false);
        expect(markersAtPreparation.at(-1)).toBe(false);
        expect(markersAtStop).toEqual([]);

        const queueCommand = "systemctl --user restart --no-block kl42code.service";
        control.failCommand = queueCommand;
        expect((yield* inside.restart.pipe(Effect.flip))._tag).toBe("BootServiceCommandError");
        expect(markersAtStop).toEqual([true]);
        expect(yield* fs.exists(relayMarker)).toBe(false);

        control.failCommand = undefined;
        control.interruptCommand = queueCommand;
        const interrupted = yield* inside.restart.pipe(Effect.forkScoped);
        expect((yield* Fiber.await(interrupted))._tag).toBe("Failure");
        expect(markersAtStop).toEqual([true, true]);
        expect(yield* fs.exists(relayMarker)).toBe(false);
        delete control.interruptCommand;

        control.failCommand = undefined;
        commands.length = 0;
        const outcome = yield* inside.restart;
        expect(commands).toEqual([
          "systemctl --user daemon-reload",
          "systemctl --user enable kl42code.service",
          "systemctl --user reset-failed kl42code.service",
          "systemctl --user restart --no-block kl42code.service",
        ]);
        expect(outcome).toBe("queued");
        expect(markersAtStop).toEqual([true, true, true]);
        expect(markersAtPreparation).not.toContain(true);
        expect(yield* fs.exists(relayMarker)).toBe(true);
        expect(yield* fs.readFileString(statePath)).toBe(state);
        expect(yield* fs.readFileString(marker)).toBe("1.2.3\n");
      }),
  );

  // regression: #36319
  it.effect("starts a service whose systemd start limit tripped after repairing it", () =>
    Effect.gen(function* () {
      const { service, control, makeService } = yield* makeHarness();
      yield* service.install();
      control.active = false;
      control.startLimitHit = true;

      yield* service.install();
      expect(control.active).toBe(true);

      control.active = false;
      control.startLimitHit = true;
      const inside = yield* makeService(undefined, "1.2.3", undefined, true);
      expect(yield* inside.restart).toBe("queued");
      expect(control.active).toBe(true);
    }),
  );

  it.effect("restarts an installed service when repair fails", () =>
    Effect.gen(function* () {
      const { service, commands, control } = yield* makeHarness();
      yield* service.install();
      commands.length = 0;
      control.failCommand = "systemctl --user daemon-reload";

      const error = yield* service.install().pipe(Effect.flip);
      expect(error._tag).toBe("BootServiceCommandError");
      expect(
        commands.filter(
          (command) => command.startsWith("systemctl ") && !command.includes("show-environment"),
        ),
      ).toEqual([
        "systemctl --user stop kl42code.service",
        "systemctl --user daemon-reload",
        "systemctl --user reset-failed kl42code.service",
        "systemctl --user restart kl42code.service",
      ]);
    }),
  );

  it.effect("restarts without overwriting a pending remote update", () =>
    Effect.gen(function* () {
      const { service, fs, statePath, commands } = yield* makeHarness();
      yield* service.install();
      const pendingState = JSON.stringify({
        protocol: SERVICE_LAUNCHER_PROTOCOL - 1,
        activeVersion: "1.2.3",
        update: {
          id: "remote-update",
          fromVersion: "1.2.3",
          targetVersion: "1.2.4",
          status: "pending",
        },
      });
      yield* fs.writeFileString(statePath, pendingState);
      for (const allowDowngrade of [false, true]) {
        commands.length = 0;

        expect((yield* service.install({ allowDowngrade }).pipe(Effect.flip))._tag).toBe(
          "BootServiceUpdatePendingError",
        );
        expect(serviceStateHasPendingUpdate(yield* fs.readFileString(statePath))).toBe(true);
        expect(
          commands.filter(
            (command) => command.startsWith("systemctl ") && !command.includes("show-environment"),
          ),
        ).toEqual([
          "systemctl --user stop kl42code.service",
          "systemctl --user reset-failed kl42code.service",
          "systemctl --user restart kl42code.service",
        ]);
      }
    }),
  );

  it.effect("installs, reports current state, and uninstalls on macOS", () =>
    Effect.gen(function* () {
      const {
        service,
        makeService,
        fs,
        baseDir,
        statePath,
        commands,
        timeouts,
        runtime,
        markersAtStop,
      } = yield* makeHarness("darwin");
      const path = yield* Path.Path;
      const launcher = serviceLauncherPaths(path, baseDir, "kl42code");
      const plan = yield* service.install();

      expect(
        plan.unitPath.endsWith(path.join("Library", "LaunchAgents", "dev.kl42.code.service.plist")),
      ).toBe(true);
      expect(yield* fs.readFileString(plan.unitPath)).toContain(
        `    <key>PATH</key>\n    <string>${macInstallerPath}:/usr/local/bin:/usr/sbin:/sbin</string>`,
      );
      expect(parseServiceState(yield* fs.readFileString(statePath))).toEqual({
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        activeVersion: "1.2.3",
      });
      // launchd starts a copy at a fixed path, so macOS privacy grants survive updates.
      expect(yield* fs.readFileString(plan.unitPath)).toContain(
        `    <string>${launcher.entryPath}</string>\n    <string>__service-launcher</string>`,
      );
      expect(yield* fs.readFileString(launcher.entryPath)).toBe(
        yield* fs.readFileString(runtime.entryPath),
      );
      expect(yield* service.status).toMatchObject({
        current: true,
        installedVersion: "1.2.3",
      });
      const relayMarker = path.join(plan.baseDir, "runtime", DESKTOP_UPDATE_RESTART_MARKER_FILE);
      expect(yield* service.restart).toBe("restarted");
      expect(markersAtStop).toEqual([true]);
      expect(yield* fs.exists(relayMarker)).toBe(false);

      const updated = yield* makeService(macInstallerPath, "1.2.4");
      yield* fs.writeFileString(
        statePath,
        `${JSON.stringify({ protocol: SERVICE_LAUNCHER_PROTOCOL, activeVersion: "1.2.4" })}\n`,
      );
      // A remote update activated 1.2.4 under the 1.2.3 launcher.
      expect((yield* updated.status).current).toBe(false);
      const updatedPlan = yield* updated.install();
      expect(updatedPlan.program[0]).toBe(launcher.entryPath);
      expect((yield* fs.readFileString(launcher.versionPath)).trim()).toBe("1.2.4");
      expect((yield* updated.status).current).toBe(true);
      expect(markersAtStop).toEqual([true, true]);
      expect(yield* fs.exists(relayMarker)).toBe(false);

      expect(yield* service.uninstall).toBe(true);
      expect(markersAtStop).toEqual([true, true, false]);
      expect(yield* fs.exists(relayMarker)).toBe(false);
      expect((yield* service.status).installed).toBe(false);
      expect(yield* fs.exists(launcher.directory)).toBe(false);
      expect(commands.some((command) => command.startsWith("systemctl "))).toBe(false);
      // launchd can take 90s to bootout; the runner's 60s default could let bootstrap race it.
      expect(timeouts.get("launchctl bootout --wait gui/501/dev.kl42.code.service")).toEqual(
        Duration.seconds(120),
      );
    }),
  );

  it.effect("installs, reports a stopped launcher, and uninstalls on Windows", () =>
    Effect.gen(function* () {
      const { service, fs, statePath, commands, control, runtime } = yield* makeHarness("win32");
      const path = yield* Path.Path;
      const plan = yield* service.install();
      const task = decodeServiceUnit(yield* fs.readFile(plan.unitPath));

      expect(plan.unitPath).toBe(
        path.join(path.dirname(plan.baseDir), "AppData", "Local", "kl42code", "kl42code-task.xml"),
      );
      expect(BootService.bootServiceProgramOf(task)).toBe(runtime.entryPath);
      expect(BootService.bootServiceBaseDirOf(task)).toBe(plan.baseDir);
      expect(task).toContain("<UserId>PC\\theo</UserId>");
      expect(task).toContain("<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>");
      // schtasks decodes undeclared UTF-8 with the ANSI code page; UTF-16LE with a BOM is read as is.
      expect([...(yield* fs.readFile(plan.unitPath)).subarray(0, 2)]).toEqual([0xff, 0xfe]);
      expect(parseServiceState(yield* fs.readFileString(statePath))).toEqual({
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        activeVersion: "1.2.3",
      });
      expect(commands.filter((command) => command.startsWith("schtasks "))).toEqual([
        `schtasks /Create /XML ${plan.unitPath} /TN kl42code-PC-theo /F`,
        "schtasks /Run /TN kl42code-PC-theo",
      ]);
      // No launcher holds the lock here.
      expect(yield* service.status).toMatchObject({
        installed: true,
        current: false,
        problems: ["service-stopped"],
      });

      // A task that Task Scheduler refuses to delete stays installed, so a retry finds it.
      control.failCommand = "schtasks /Delete /TN kl42code-PC-theo /F";
      expect((yield* service.uninstall.pipe(Effect.flip))._tag).toBe("BootServiceCommandError");
      expect((yield* service.status).installed).toBe(true);
      control.failCommand = undefined;

      commands.length = 0;
      expect(yield* service.uninstall).toBe(true);
      expect(commands).toEqual([
        "schtasks /Change /TN kl42code-PC-theo /DISABLE",
        "schtasks /End /TN kl42code-PC-theo",
        "schtasks /Delete /TN kl42code-PC-theo /F",
      ]);
      expect(control.task).toBeUndefined();
      expect((yield* service.status).installed).toBe(false);

      // One removed by hand leaves nothing to disable or delete.
      yield* service.install();
      delete control.task;
      expect(yield* service.uninstall).toBe(true);
    }),
  );

  it.effect("stops a Windows launcher by ending its task, and restarts one left disabled", () =>
    Effect.gen(function* () {
      const { service, commands, control, makeService } = yield* makeHarness("win32");
      const plan = yield* service.install();
      const launcher = new NodeSqlite.DatabaseSync(serviceLauncherLockPath(plan.baseDir));
      launcher.exec("BEGIN EXCLUSIVE");
      control.launcher = launcher;

      // Task Scheduler runs its own copy of the task, so a deferred restart registers the new one.
      const newer = yield* makeService(undefined, "1.2.4");
      yield* newer.install({ start: false });
      const newerRuntime = pinnedRuntimePaths(yield* Path.Path, plan.baseDir, "1.2.4", "win32");
      expect(BootService.bootServiceProgramOf(control.task?.xml ?? "")).toBe(
        newerRuntime.entryPath,
      );
      expect(control.task?.enabled).toBe(true);

      // An interrupted stop disables the task and leaves its launcher running.
      yield* service.install({ start: false, allowDowngrade: true });
      control.task = { xml: control.task?.xml ?? "", enabled: false };
      yield* newer.install({ start: false });
      expect(control.task).toMatchObject({ enabled: false });
      expect(BootService.bootServiceProgramOf(control.task.xml)).toBe(newerRuntime.entryPath);
      expect((yield* service.status).problems).toEqual(["service-disabled", "restart-pending"]);

      commands.length = 0;
      yield* service.withStopped(Effect.sync(() => commands.push("repair")));
      expect(commands.filter((command) => !command.includes("/Query"))).toEqual([
        "schtasks /Change /TN kl42code-PC-theo /DISABLE",
        "schtasks /End /TN kl42code-PC-theo",
        "repair",
        "schtasks /Change /TN kl42code-PC-theo /ENABLE",
        "schtasks /Run /TN kl42code-PC-theo",
      ]);
    }),
  );

  it.effect("hands an in-service install and restart to Task Scheduler on Windows", () =>
    Effect.gen(function* () {
      const {
        service,
        fs,
        statePath,
        commands,
        control,
        makeService,
        markersAtStop,
        markersAtPreparation,
      } = yield* makeHarness("win32");
      const plan = yield* service.install();
      const inside = yield* makeService(undefined, "1.2.4", undefined, true);
      const relayMarker = `${plan.baseDir}/runtime/${DESKTOP_UPDATE_RESTART_MARKER_FILE}`;
      const handoff = [
        `schtasks /Create /XML ${plan.unitPath} /TN kl42code-PC-theo /F`,
        "schtasks /End /TN kl42code-PC-theo",
        "schtasks /Run /TN kl42code-PC-theo",
      ];
      commands.length = 0;

      expect(yield* inside.install()).toMatchObject({ handedOff: true, logPath: plan.logPath });
      expect(commands.filter((command) => command.startsWith("schtasks "))).toEqual(handoff);
      expect(parseServiceState(yield* fs.readFileString(statePath))?.activeVersion).toBe("1.2.4");
      expect(
        yield* fs.readFileString(`${plan.baseDir}/runtime/${SERVICE_RESTART_PENDING_FILE}`),
      ).toBe("1.2.4\n");

      expect(markersAtStop).toEqual([true]);
      expect(yield* fs.exists(relayMarker)).toBe(true);
      yield* fs.remove(relayMarker);

      commands.length = 0;
      expect(yield* inside.restart).toBe("queued");
      expect(commands).toEqual(handoff);
      expect(markersAtStop).toEqual([true, true]);
      expect(yield* fs.exists(relayMarker)).toBe(true);
      yield* fs.remove(relayMarker);

      expect(markersAtPreparation).not.toContain(true);
      control.failCommand = handoff[0];
      expect((yield* inside.restart.pipe(Effect.flip))._tag).toBe("BootServiceCommandError");
      expect(yield* fs.exists(relayMarker)).toBe(false);
      expect(markersAtPreparation.at(-1)).toBe(false);
      expect(markersAtStop).toEqual([true, true]);
    }),
  );

  // regression: #8173 keep provider CLIs available in the macOS service
  it.effect("reconstructs a launch agent search path when the installer has no PATH", () =>
    Effect.gen(function* () {
      const { service, fs } = yield* makeHarness("darwin", "");
      const plan = yield* service.install();

      expect(yield* fs.readFileString(plan.unitPath)).toContain(
        "    <key>PATH</key>\n    <string>/usr/bin:/opt/homebrew/bin:/usr/local/bin:/bin:/usr/sbin:/sbin</string>",
      );
      expect((yield* service.status).current).toBe(true);
    }),
  );

  it.effect("adds missing provider directories to a minimal installer PATH", () =>
    Effect.gen(function* () {
      const { service, fs } = yield* makeHarness("darwin", "/usr/bin:/bin");
      const plan = yield* service.install();

      expect(yield* fs.readFileString(plan.unitPath)).toContain(
        "    <key>PATH</key>\n    <string>/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin:/usr/sbin:/sbin</string>",
      );
      expect((yield* service.status).current).toBe(true);
    }),
  );

  it.effect("keeps an installed launch agent current when the process PATH changes", () =>
    Effect.gen(function* () {
      const { service, makeService } = yield* makeHarness("darwin");
      yield* service.install();

      const restartedService = yield* makeService("/usr/local/bin:/usr/bin:/bin");
      expect((yield* restartedService.status).current).toBe(true);
    }),
  );

  // regression: #17532
  it.effect("puts the runtime an update installs on the launch agent PATH", () =>
    Effect.gen(function* () {
      const { makeService, fs, baseDir, runtime } = yield* makeHarness("darwin");
      const path = yield* Path.Path;
      const previous = runtime.versionDir;
      const installed = pinnedRuntimePaths(path, baseDir, "1.2.4", "darwin").versionDir;
      // The 1.2.3 CLI, or the 1.2.3 service's own PATH, installs 1.2.4.
      const updated = yield* makeService(
        `/usr/bin:${previous}:/bin`,
        "1.2.4",
        undefined,
        false,
        runtime.entryPath,
      );
      const plan = yield* updated.install();

      expect(yield* fs.readFileString(plan.unitPath)).toContain(
        `    <key>PATH</key>\n    <string>/usr/bin:${installed}:/bin:/opt/homebrew/bin:/usr/local/bin:/usr/sbin:/sbin</string>`,
      );
    }),
  );

  it.effect("drops PATH directories that cannot be represented in a launch agent plist", () =>
    Effect.gen(function* () {
      const { service, fs } = yield* makeHarness(
        "darwin",
        "/opt/homebrew/bin:/Users/theo/\u0001invalid:/usr/bin",
      );
      const plan = yield* service.install();
      const plist = yield* fs.readFileString(plan.unitPath);

      expect(plist).toContain(
        "    <key>PATH</key>\n    <string>/opt/homebrew/bin:/usr/bin:/usr/local/bin:/bin:/usr/sbin:/sbin</string>",
      );
      expect(plist).not.toContain("\u0001");
      expect((yield* service.status).current).toBe(true);
    }),
  );

  it.effect("ignores a bootout for an agent that is not loaded", () =>
    Effect.gen(function* () {
      const { service, control } = yield* makeHarness("darwin");
      yield* service.install();
      control.failCommand = "launchctl bootout --wait gui/501/dev.kl42.code.service";

      yield* service.install();
      expect((yield* service.status).current).toBe(true);
    }),
  );

  it.effect("keeps failed launch agent installs pending until activation succeeds", () =>
    Effect.gen(function* () {
      const { service, fs, statePath, commands, control } = yield* makeHarness("darwin");
      const path = yield* Path.Path;
      const plan = yield* service.install();
      const markerPath = path.join(path.dirname(statePath), SERVICE_RESTART_PENDING_FILE);
      const bootstrap = `launchctl bootstrap gui/501 ${plan.unitPath}`;
      control.failCommand = bootstrap;

      expect((yield* service.install().pipe(Effect.flip))._tag).toBe("BootServiceCommandError");
      expect(yield* service.status).toMatchObject({
        current: false,
        problems: ["restart-pending"],
      });
      expect(yield* fs.readFileString(markerPath)).toBe("1.2.3\n");

      control.failCommand = undefined;
      commands.length = 0;
      yield* service.install();

      expect(commands).toContain(bootstrap);
      expect(yield* fs.exists(markerPath)).toBe(false);
      expect((yield* service.status).current).toBe(true);
    }),
  );

  it.effect(
    "withStopped authorizes older-service bypass only on verified same-home stop and withholds it on other-base, missing-unit, no-manager, and unverifiable-stop branches",
    () =>
      Effect.gen(function* () {
        const { service, fs, home, baseDir, statePath, control, makeService, runner } =
          yield* makeHarness("linux");
        const path = yield* Path.Path;
        const stateDir = path.join(baseDir, "userdata");
        const runtimePath = path.join(stateDir, "server-runtime.json");
        yield* fs.makeDirectory(stateDir, { recursive: true });
        yield* service.install();
        // Downgrade recorded active version to pre-lock 0.0.9 while unit remains enabled.
        yield* fs.writeFileString(
          statePath,
          `${JSON.stringify({ version: 1, activeVersion: "0.0.9" }, null, 2)}\n`,
        );

        const ownershipEnvLayer = Layer.mergeAll(
          Layer.succeed(ProcessRunner.ProcessRunner, runner),
          Layer.succeed(HostProcess.Platform, "linux"),
          Layer.succeed(HostProcess.UserId, 501),
          Layer.succeed(HostProcess.HomeDirectory, home),
          Layer.succeed(HostProcess.Environment, {}),
        );

        // Outside withStopped, enabled older service refuses maintenance ownership.
        const outsideErr = yield* Effect.scoped(
          ServerOwnership.acquireMaintenanceOwnership(runtimePath),
        ).pipe(Effect.provide(ownershipEnvLayer), Effect.flip);
        expect(outsideErr._tag).toBe("OlderBootServiceError");

        // 1. Verified same-home stop bypasses enabled-while-stopped inference for the matching unit.
        const insideOk = yield* service.withStopped(
          Effect.scoped(
            ServerOwnership.acquireMaintenanceOwnership(runtimePath).pipe(Effect.as("admitted")),
          ).pipe(Effect.provide(ownershipEnvLayer)),
        );
        expect(insideOk).toBe("admitted");
        expect(control.active).toBe(true);
        expect(control.enabled).toBe(true);

        // 2. Canonical symlink alias of baseDir still verifies as the same home.
        const aliasBase = path.join(home, "t3-home-alias");
        yield* fs.symlink(baseDir, aliasBase);
        const aliasService = yield* makeService(undefined, "1.2.3", aliasBase);
        const aliasOk = yield* aliasService.withStopped(
          Effect.scoped(
            ServerOwnership.acquireMaintenanceOwnership(runtimePath).pipe(
              Effect.as("admitted-alias"),
            ),
          ).pipe(Effect.provide(ownershipEnvLayer)),
        );
        expect(aliasOk).toBe("admitted-alias");

        // 3. Other-base branch supplies NO witness; older-service check still refuses.
        const otherBase = path.join(home, "other-home");
        yield* fs.makeDirectory(path.join(otherBase, "userdata"), { recursive: true });
        const otherService = yield* makeService(undefined, "1.2.3", otherBase);
        const otherErr = yield* otherService
          .withStopped(
            Effect.scoped(ServerOwnership.acquireMaintenanceOwnership(runtimePath)).pipe(
              Effect.provide(ownershipEnvLayer),
            ),
          )
          .pipe(Effect.flip);
        expect(otherErr._tag).toBe("OlderBootServiceError");

        // 4. Unverifiable stop (disabled + inactive, systemctl stop fails) supplies NO witness.
        control.active = false;
        control.enabled = false;
        control.failCommand = "systemctl --user stop kl42code.service";
        const unverifiableErr = yield* service
          .withStopped(
            Effect.gen(function* () {
              // Simulate enabled re-appearing or check directly once StoppedBootService is checked.
              control.enabled = true;
              return yield* Effect.scoped(
                ServerOwnership.acquireMaintenanceOwnership(runtimePath),
              ).pipe(Effect.provide(ownershipEnvLayer));
            }),
          )
          .pipe(Effect.flip);
        control.failCommand = undefined;
        expect(unverifiableErr._tag).toBe("OlderBootServiceError");

        // 5. Missing/unparseable unit and no-manager branches supply NO witness.
        const noManagerService = yield* BootService.make({
          baseDir,
          logsDir: path.join(stateDir, "logs"),
          cliVersion: "1.2.3",
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(ProcessRunner.ProcessRunner, runner),
              Layer.succeed(HostProcess.Platform, "linux"),
              Layer.succeed(HostProcess.UserId, 501),
              Layer.succeed(
                HttpClient.HttpClient,
                HttpClient.make(() => Effect.die("unused")),
              ),
              ConfigProvider.layer(ConfigProvider.fromEnv({ env: { HOME: "" } })),
            ),
          ),
        );
        const noManagerErr = yield* noManagerService
          .withStopped(
            Effect.scoped(ServerOwnership.acquireMaintenanceOwnership(runtimePath)).pipe(
              Effect.provide(ownershipEnvLayer),
            ),
          )
          .pipe(Effect.flip);
        expect(noManagerErr._tag).toBe("OlderBootServiceError");
      }),
  );

  it.effect(
    "fails withStopped without running maintenance or granting witness when stopping a loaded launchd agent fails",
    () =>
      Effect.gen(function* () {
        const { service, control } = yield* makeHarness("darwin");
        yield* service.install();
        control.failCommand = "launchctl bootout --wait gui/501/dev.kl42.code.service";

        let maintenanceRan = false;
        let sawWitness = false;
        const result = yield* service
          .withStopped(
            Effect.gen(function* () {
              maintenanceRan = true;
              sawWitness = Option.isSome(
                yield* Effect.serviceOption(BootService.StoppedBootService),
              );
            }),
          )
          .pipe(Effect.result);

        expect(maintenanceRan).toBe(false);
        expect(sawWitness).toBe(false);
        expect(result._tag).toBe("Failure");
        if (result._tag === "Failure") {
          expect(result.failure._tag).toBe("BootServiceCommandError");
        }
      }),
  );

  it.effect(
    "withholds StoppedBootService on darwin when launchctl print fails unexpectedly and bootout fails",
    () =>
      Effect.gen(function* () {
        const { service, runner, fs, baseDir, makeService } = yield* makeHarness("darwin");
        yield* service.install();
        const failingRunner = ProcessRunner.ProcessRunner.of({
          run: (input) => {
            if (
              input.command === "launchctl" &&
              (input.args[0] === "print" || input.args[0] === "bootout")
            ) {
              return Effect.succeed({
                stdout: "",
                stderr: "Operation not permitted",
                code: ChildProcessSpawner.ExitCode(1),
                timedOut: false,
                stdoutTruncated: false,
                stderrTruncated: false,
                stdoutInvalidUtf8: false,
                stderrInvalidUtf8: false,
              });
            }
            return runner.run(input);
          },
        });
        const checkedService = yield* BootService.make({
          baseDir,
          logsDir: `${baseDir}/userdata/logs`,
          cliVersion: "1.2.3",
          host: { execPath: "/usr/bin/t3" },
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(ProcessRunner.ProcessRunner, failingRunner),
              Layer.succeed(HostProcess.Platform, "darwin"),
              Layer.succeed(HostProcess.UserId, 501),
              Layer.succeed(
                HttpClient.HttpClient,
                HttpClient.make(() => Effect.die("unused")),
              ),
              ConfigProvider.layer(ConfigProvider.fromEnv({ env: { HOME: `${baseDir}/..` } })),
            ),
          ),
        );
        // Ensure the plist really exists under HOME before probing.
        expect(
          yield* fs.exists(`${baseDir}/../Library/LaunchAgents/dev.kl42.code.service.plist`),
        ).toBe(true);
        void makeService;

        let sawWitness = true;
        yield* checkedService.withStopped(
          Effect.gen(function* () {
            sawWitness = Option.isSome(yield* Effect.serviceOption(BootService.StoppedBootService));
          }),
        );
        expect(sawWitness).toBe(false);
      }),
  );

  it.effect(
    "resolves the same non-default Linux systemd unit directory in both withStopped witness and olderBootServiceHome",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const xdgRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-boot-custom-xdg-" });
        const { service, home, baseDir, statePath, runner } = yield* makeHarness(
          "linux",
          macInstallerPath,
          xdgRoot,
        );
        const stateDir = path.join(baseDir, "userdata");
        const runtimePath = path.join(stateDir, "server-runtime.json");
        yield* fs.makeDirectory(stateDir, { recursive: true });
        const plan = yield* service.install();
        expect(plan.unitPath).toBe(path.join(xdgRoot, "systemd", "user", "kl42code.service"));
        expect(
          yield* fs.exists(path.join(home, ".config", "systemd", "user", "kl42code.service")),
        ).toBe(false);
        yield* fs.writeFileString(
          statePath,
          `${JSON.stringify({ version: 1, activeVersion: "0.0.9" }, null, 2)}\n`,
        );

        const ownershipEnvLayer = Layer.mergeAll(
          Layer.succeed(ProcessRunner.ProcessRunner, runner),
          Layer.succeed(HostProcess.Platform, "linux"),
          Layer.succeed(HostProcess.UserId, 501),
          Layer.succeed(HostProcess.HomeDirectory, home),
          Layer.succeed(HostProcess.Environment, { XDG_CONFIG_HOME: xdgRoot }),
        );

        const outsideErr = yield* Effect.scoped(
          ServerOwnership.acquireMaintenanceOwnership(runtimePath),
        ).pipe(Effect.provide(ownershipEnvLayer), Effect.flip);
        expect(outsideErr._tag).toBe("OlderBootServiceError");

        const insideOk = yield* service.withStopped(
          Effect.scoped(
            ServerOwnership.acquireMaintenanceOwnership(runtimePath).pipe(Effect.as("admitted")),
          ).pipe(Effect.provide(ownershipEnvLayer)),
        );
        expect(insideOk).toBe("admitted");
      }),
  );
});
