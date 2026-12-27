import { DESKTOP_UPDATE_RESTART_MARKER_FILE } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  BOOT_SERVICE,
  bootServiceIdentityOf,
  CLI_NAME,
  LEGACY_BOOT_SERVICE,
  PRODUCT_NAME,
  type BootServiceIdentity,
} from "@t3tools/shared/brand";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import { CliError } from "effect/cli";
import { HttpClient } from "effect/http";
import * as Schema from "effect/Schema";

import { CLI_RELEASE_BASE_URL_ENV } from "@t3tools/shared/cliRelease";

import { hostShellWord } from "../cli/invocation.ts";
import { classifySecretStoreLayout } from "../auth/secretStoreLayout.ts";
import { defaultNewServiceEnv } from "./serviceEnv.ts";
import * as ProcessRunner from "../processRunner.ts";
import {
  acquireLiveServiceLayout,
  blockedStoreUpdateMessage,
  hasServiceRestoreJournal,
  orphanServiceUpdateMessage,
  readServiceLayout,
  serviceHomePathBlocker,
  serviceLayoutMessage,
} from "./serviceLayoutAdmission.ts";
import {
  inspectPinnedServiceExecutable,
  inspectServiceExecutable,
  serviceExecutableMatches,
} from "./serviceArtifactProbe.ts";
import {
  probeServiceLauncherCapabilities,
  runStagedServicePreflight,
  servicePreflightLayoutBlocker,
} from "./servicePreflight.ts";
import { replaceFileDurably } from "./serviceFiles.ts";
import { acquireServiceSelectionLock } from "./serviceSelectionLock.ts";
import {
  expectedServiceUpdateFencePath,
  readServiceUpdateFence,
  serviceDatabaseDirectories,
  serviceUpdateFencePath,
  ServiceUpdateFenceReadError,
} from "./serviceUpdateFence.ts";
import { inspectServiceDatabase, sameServiceDatabase } from "./serviceUpdateDatabase.ts";
import {
  readPendingServiceUpdateState,
  readServiceLauncherParkReason,
  readServiceState,
  serviceLauncherIsRunning,
  serviceLauncherLockPath,
  serviceServingLockPath,
  serviceTaskRegistrationPath,
  serviceTaskName,
  waitForServiceLauncherExit,
  writeServiceState,
  writeServiceUnit,
} from "../serviceLauncher.ts";
import {
  ensurePinnedRuntimeInstalled,
  launcherOwnsVersionsDir,
  pinnedRuntimeCommand,
  pinnedRuntimePaths,
  pinnedRuntimeVersionsDir,
  PinnedRuntimeInstallError,
} from "./pinnedRuntime.ts";
import { makeWsServiceLauncher, retainedPreviousVersion } from "./wsServiceLauncher.ts";
import {
  SERVICE_LAUNCHER_PROTOCOL,
  SERVICE_RESTART_PENDING_FILE,
  SERVICE_STATE_FILE,
  SERVICE_ENV_FILE,
  SERVICE_UNIT_ENV,
  compareExactServiceVersions,
  decodeServiceUnit,
  disabledServiceTask,
  encodeServiceTask,
  serviceTaskIsDisabled,
  serviceUnitBaseDirOf as bootServiceBaseDirOf,
  serviceUnitEnvironmentValueOf,
  serviceUnitLogPathOf,
  serviceUnitProgramOf,
  parseLegacyServiceState,
  parseServiceState,
  serviceStateActiveVersion,
  serviceStateHasPendingUpdate,
  systemdUnitDirectoryOf,
} from "./serviceProtocol.ts";

export {
  serviceUnitBaseDirOf as bootServiceBaseDirOf,
  serviceUnitProgramOf as bootServiceProgramOf,
} from "./serviceProtocol.ts";

export const BOOT_SERVICE_LOG_FILE = "boot-service.log";
/** `schtasks /Query /HRESULT` exits with this when the task is not registered. */
const WINDOWS_TASK_NOT_FOUND = 0x80070002;

const SERVICE_IDENTITIES = [BOOT_SERVICE, LEGACY_BOOT_SERVICE];
const identityOfUnitPath = (unitPath: string) =>
  bootServiceIdentityOf(
    unitPath.slice(Math.max(unitPath.lastIndexOf("/"), unitPath.lastIndexOf("\\")) + 1),
  );

/** systemd expands `%` specifiers, including in unquoted append-log paths. */
function escapeSystemdSpecifiers(value: string): string {
  return value.replaceAll("%", "%%");
}

function quoteSystemdValue(value: string): string {
  const escaped = escapeSystemdSpecifiers(value);
  return /[\s"'\\]/.test(escaped)
    ? `"${escaped.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`
    : escaped;
}

/** Windows paths cannot contain `"`; only backslashes before the closing quote need doubling. */
const quoteWindowsArgument = (value: string) => `"${value.replace(/(\\+)$/, "$1$1")}"`;

export interface BootServicePlan {
  readonly program: ReadonlyArray<string>;
  readonly baseDir: string;
  readonly logPath: string;
  readonly unitPath: string;
  readonly installBinDir?: string;
  /** The manager accepted a detached install; its outcome is written to `logPath`. */
  readonly handedOff?: boolean;
}

// systemd refuses an executable with a quote, backslash or control character even when
// quoted. The executable lives under the T3 home, so this also catches a home with a newline.
const systemdUnsafeValue = (plan: BootServicePlan) =>
  /[\x00-\x1f\x7f"'\\]/.test(plan.program[0] ?? "");

/** Service units cannot rely on the user's shell or PATH. */
export function renderBootServiceUnit(plan: BootServicePlan): string {
  if (systemdUnsafeValue(plan)) {
    throw new BootServiceBaseDirUnsupportedError({ baseDir: plan.baseDir });
  }
  const identity = identityOfUnitPath(plan.unitPath);
  // The user manager has no reliable network-online target; server networking retries itself.
  return [
    "[Unit]",
    `Description=${identity.description}`,
    "StartLimitIntervalSec=300",
    "StartLimitBurst=5",
    "",
    "[Service]",
    "Type=simple",
    "WorkingDirectory=%h",
    `Environment=T3CODE_HOME=${quoteSystemdValue(plan.baseDir)}`,
    ...(plan.installBinDir === undefined
      ? []
      : [`Environment=T3CODE_INSTALL_BIN_DIR=${quoteSystemdValue(plan.installBinDir)}`]),
    `Environment=${SERVICE_UNIT_ENV}=${identity.systemdUnit}`,
    `ExecStart=${plan.program.map(quoteSystemdValue).join(" ")}`,
    // Let the launcher mark an explicit stop before it signals the server.
    // systemd still SIGKILLs the whole cgroup if graceful shutdown times out.
    "KillMode=mixed",
    // Helpers share this cgroup; default OOMPolicy=stop would stop the unit if one is OOM-killed.
    "OOMPolicy=continue",
    "Restart=always",
    "RestartSec=5",
    // Weights favor the server over the sibling agents slice; IOWeight needs a delegated io controller.
    "CPUWeight=1000",
    "IOWeight=1000",
    // Reclaim takes the agents' unprotected pages first. The kernel caps this at the
    // protection of user.slice and user@.service, which only root can grant.
    "MemoryLow=1536M",
    // A user manager's own score, the lowest it may set: below its other services (200) and agents (300).
    // `t3 service protect` lowers it further through a drop-in.
    "OOMScoreAdjust=100",
    // systemd-oomd ignores this preference when the watched cgroup is root-owned, as user-1000.slice usually is.
    "ManagedOOMPreference=avoid",
    `StandardOutput=append:${escapeSystemdSpecifiers(plan.logPath)}`,
    `StandardError=append:${escapeSystemdSpecifiers(plan.logPath)}`,
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

function escapeXmlText(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/** Launch agents cannot rely on the user's shell or PATH. */
export function renderBootServicePlist(
  plan: BootServicePlan,
  options: { readonly homeDir: string; readonly environmentPath: string },
): string {
  const identity = identityOfUnitPath(plan.unitPath);
  // Allow 90s stops for update handoffs.
  // Interactive avoids background throttling.
  // AbandonProcessGroup=false reaps agents only on launcher exit, preserving them across child updates.
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">`,
    `<plist version="1.0">`,
    `<dict>`,
    `  <key>Label</key>`,
    `  <string>${identity.launchdLabel}</string>`,
    `  <key>ProgramArguments</key>`,
    `  <array>`,
    ...plan.program.map((argument) => `    <string>${escapeXmlText(argument)}</string>`),
    `  </array>`,
    `  <key>EnvironmentVariables</key>`,
    `  <dict>`,
    `    <key>PATH</key>`,
    `    <string>${escapeXmlText(options.environmentPath)}</string>`,
    `    <key>T3CODE_HOME</key>`,
    `    <string>${escapeXmlText(plan.baseDir)}</string>`,
    ...(plan.installBinDir === undefined
      ? []
      : [
          `    <key>T3CODE_INSTALL_BIN_DIR</key>`,
          `    <string>${escapeXmlText(plan.installBinDir)}</string>`,
        ]),
    `    <key>${SERVICE_UNIT_ENV}</key>`,
    `    <string>${identity.launchdPlist}</string>`,
    `  </dict>`,
    `  <key>WorkingDirectory</key>`,
    `  <string>${escapeXmlText(options.homeDir)}</string>`,
    `  <key>RunAtLoad</key>`,
    `  <true/>`,
    `  <key>KeepAlive</key>`,
    `  <true/>`,
    `  <key>ThrottleInterval</key>`,
    `  <integer>5</integer>`,
    `  <key>ExitTimeOut</key>`,
    `  <integer>90</integer>`,
    `  <key>ProcessType</key>`,
    `  <string>Interactive</string>`,
    `  <key>StandardOutPath</key>`,
    `  <string>${escapeXmlText(plan.logPath)}</string>`,
    `  <key>StandardErrorPath</key>`,
    `  <string>${escapeXmlText(plan.logPath)}</string>`,
    `</dict>`,
    `</plist>`,
    ``,
  ].join("\n");
}

/**
 * Task Scheduler can neither set variables nor redirect output, so the launcher takes them as
 * flags. A console program started by a task opens a window unless a headless console hosts it.
 * No XML declaration: the file is written as UTF-16LE with a BOM (see `encodeServiceTask`).
 */
export function renderBootServiceTask(
  plan: BootServicePlan,
  options: { readonly userId: string; readonly homeDir: string; readonly conhostPath: string },
): string {
  const identity = identityOfUnitPath(plan.unitPath);
  const launcherArguments = [
    ...plan.program,
    "--base-dir",
    plan.baseDir,
    "--log-file",
    plan.logPath,
    "--service-unit",
    identity.windowsTaskFile,
  ]
    .map(quoteWindowsArgument)
    .join(" ");
  // conhost reports exit code 0 whatever the launcher returns, so restart-on-failure never
  // fires. A repeating trigger with IgnoreNew starts the task again within a minute instead.
  // Priority 5 is normal; the default 7 runs below it.
  return [
    `<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">`,
    `  <RegistrationInfo>`,
    `    <Description>${identity.description}</Description>`,
    `  </RegistrationInfo>`,
    `  <Triggers>`,
    `    <LogonTrigger>`,
    `      <UserId>${escapeXmlText(options.userId)}</UserId>`,
    `    </LogonTrigger>`,
    `    <TimeTrigger>`,
    `      <StartBoundary>2000-01-01T00:00:00</StartBoundary>`,
    `      <Repetition>`,
    `        <Interval>PT1M</Interval>`,
    `      </Repetition>`,
    `    </TimeTrigger>`,
    `  </Triggers>`,
    `  <Principals>`,
    `    <Principal id="Author">`,
    `      <UserId>${escapeXmlText(options.userId)}</UserId>`,
    `      <LogonType>InteractiveToken</LogonType>`,
    `      <RunLevel>LeastPrivilege</RunLevel>`,
    `    </Principal>`,
    `  </Principals>`,
    `  <Settings>`,
    `    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>`,
    `    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>`,
    `    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>`,
    `    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>`,
    `    <Priority>5</Priority>`,
    `  </Settings>`,
    `  <Actions Context="Author">`,
    `    <Exec>`,
    `      <Command>${escapeXmlText(options.conhostPath)}</Command>`,
    `      <Arguments>--headless ${escapeXmlText(launcherArguments)}</Arguments>`,
    `      <WorkingDirectory>${escapeXmlText(options.homeDir)}</WorkingDirectory>`,
    `    </Exec>`,
    `  </Actions>`,
    `</Task>`,
    ``,
  ].join("\n");
}

export type BootServiceStep = {
  readonly step: string;
  /** Non-zero exit is logged and ignored. */
  readonly optional?: boolean;
  readonly timeout?: Duration.Input;
} & (
  | { readonly command: string; readonly args: ReadonlyArray<string> }
  /** A step no command can do, such as waiting for the Windows launcher to exit. */
  | { readonly run: Effect.Effect<void, BootServiceCommandError> }
);

/** Must exceed systemd TimeoutStopSec and launchd ExitTimeOut (both 90s) to avoid shutdown races. */
const STOP_STEP_TIMEOUT = Duration.seconds(120);

interface BootServiceHandoff {
  readonly prepare: ReadonlyArray<BootServiceStep>;
  readonly restart: ReadonlyArray<BootServiceStep>;
}

export interface BootServiceManager {
  readonly kind: "systemd" | "launchd" | "schtasks";
  readonly unitPath: string;
  readonly render: (plan: BootServicePlan) => string;
  readonly stop: ReadonlyArray<BootServiceStep>;
  readonly activate: ReadonlyArray<BootServiceStep>;
  readonly restart: ReadonlyArray<BootServiceStep>;
  /** Queue a restart owned by the manager, since stopping would kill the caller. */
  readonly handoff?: BootServiceHandoff;
  readonly deactivate: ReadonlyArray<BootServiceStep>;
  readonly finalize: ReadonlyArray<BootServiceStep>;
}

const defaultSystemdUnitDir = (
  path: Pick<Path.Path, "join" | "isAbsolute">,
  homeDir: string,
  xdgConfigHome: string,
) =>
  path.join(
    path.isAbsolute(xdgConfigHome) ? xdgConfigHome : path.join(homeDir, ".config"),
    "systemd",
    "user",
  );

const scheduledTaskPath = (
  path: Pick<Path.Path, "join">,
  localAppData: string,
  identity: BootServiceIdentity,
) => path.join(localAppData, identity.name, identity.windowsTaskFile);

const launchdPlistPath = (
  path: Pick<Path.Path, "join">,
  homeDir: string,
  identity: BootServiceIdentity,
) => path.join(homeDir, "Library", "LaunchAgents", identity.launchdPlist);

/** One spelling per directory, so a home reached through a link is not taken for another one. */
const canonicalHome = Effect.fn("cloud.boot_service.canonical_home")(function* (
  path: Pick<Path.Path, "join" | "dirname" | "basename" | "resolve">,
  target: string,
) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.realPath(target).pipe(
    Effect.catch(() =>
      fs.realPath(path.dirname(target)).pipe(
        Effect.map((parent) => path.join(parent, path.basename(target))),
        Effect.orElseSucceed(() => path.resolve(target)),
      ),
    ),
  );
});

/**
 * One background service per user, under either name. A legacy unit keeps being managed under its
 * own name, so an upgraded host never gains a second service; only a fresh install gets the new one.
 * With both installed, the unit that serves this home is managed; `ambiguous` when both do.
 */
const selectServiceIdentity = Effect.fn("cloud.boot_service.select_identity")(function* (input: {
  readonly path: Pick<Path.Path, "join" | "dirname" | "basename" | "resolve">;
  readonly unitPathOf: (identity: BootServiceIdentity) => string;
  readonly baseDir?: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  // An unit that cannot be inspected still counts as installed.
  const installed = (identity: BootServiceIdentity) =>
    fs.exists(input.unitPathOf(identity)).pipe(Effect.orElseSucceed(() => true));
  if (!(yield* installed(LEGACY_BOOT_SERVICE))) return { identity: BOOT_SERVICE, ambiguous: false };
  if (!(yield* installed(BOOT_SERVICE))) return { identity: LEGACY_BOOT_SERVICE, ambiguous: false };
  const { baseDir } = input;
  if (baseDir === undefined) return { identity: BOOT_SERVICE, ambiguous: false };
  const requested = yield* canonicalHome(input.path, baseDir);
  const serves = (identity: BootServiceIdentity) =>
    fs.readFile(input.unitPathOf(identity)).pipe(
      Effect.map((unit) => bootServiceBaseDirOf(decodeServiceUnit(unit))),
      Effect.orElseSucceed(() => undefined),
      Effect.flatMap((home) =>
        home === undefined
          ? Effect.succeed(false)
          : canonicalHome(input.path, home).pipe(Effect.map((actual) => actual === requested)),
      ),
    );
  const [legacy, current] = yield* Effect.all([serves(LEGACY_BOOT_SERVICE), serves(BOOT_SERVICE)]);
  return { identity: legacy ? LEGACY_BOOT_SERVICE : BOOT_SERVICE, ambiguous: legacy && current };
});

function systemdManager(input: {
  readonly path: Path.Path;
  readonly unitDir: string;
  readonly identity: BootServiceIdentity;
}): BootServiceManager {
  const unitFile = input.identity.systemdUnit;
  const unitPath = input.path.join(input.unitDir, unitFile);
  // Once StartLimitBurst trips, systemd refuses every start until the failed state is cleared.
  const resetFailed = {
    step: "clearing the service's failed state",
    optional: true,
    command: "systemctl",
    args: ["--user", "reset-failed", unitFile],
  };
  const prepareActivation = [
    {
      step: "reloading systemd user units",
      command: "systemctl",
      args: ["--user", "daemon-reload"],
    },
    {
      step: "enabling the service",
      command: "systemctl",
      args: ["--user", "enable", unitFile],
    },
    resetFailed,
  ];
  return {
    kind: "systemd",
    unitPath,
    render: renderBootServiceUnit,
    stop: [
      {
        step: "stopping the installed service",
        command: "systemctl",
        args: ["--user", "stop", unitFile],
        timeout: STOP_STEP_TIMEOUT,
      },
    ],
    activate: [
      ...prepareActivation,
      {
        step: "starting the service",
        command: "systemctl",
        args: ["--user", "restart", unitFile],
      },
    ],
    restart: [
      resetFailed,
      {
        step: "restarting the service after a failed update",
        command: "systemctl",
        args: ["--user", "restart", unitFile],
      },
    ],
    handoff: {
      prepare: prepareActivation,
      restart: [
        {
          step: "restarting the service",
          command: "systemctl",
          args: ["--user", "restart", "--no-block", unitFile],
        },
      ],
    },
    deactivate: [
      {
        step: "stopping the service",
        command: "systemctl",
        args: ["--user", "disable", "--now", unitFile],
        timeout: STOP_STEP_TIMEOUT,
      },
    ],
    finalize: [
      {
        step: "reloading systemd user units",
        command: "systemctl",
        args: ["--user", "daemon-reload"],
      },
    ],
  };
}

function launchdManager(input: {
  readonly path: Path.Path;
  readonly homeDir: string;
  readonly uid: number;
  readonly environmentPath: string;
  readonly identity: BootServiceIdentity;
}): BootServiceManager {
  const unitPath = launchdPlistPath(input.path, input.homeDir, input.identity);
  const domainTarget = `gui/${input.uid}`;
  const serviceTarget = `${domainTarget}/${input.identity.launchdLabel}`;
  // Unloaded jobs may reject bootout/enable. Bootstrap starts RunAtLoad/KeepAlive jobs; kickstart would restart them.
  return {
    kind: "launchd",
    unitPath,
    render: (plan) =>
      renderBootServicePlist(plan, {
        homeDir: input.homeDir,
        environmentPath: input.environmentPath,
      }),
    // bootout --wait is undocumented but waits through ExitTimeOut, preventing bootstrap EIO races.
    stop: [
      {
        step: "stopping the installed launch agent",
        command: "launchctl",
        args: ["bootout", "--wait", serviceTarget],
        optional: true,
        timeout: STOP_STEP_TIMEOUT,
      },
    ],
    activate: [
      // A persisted `launchctl disable` override refuses bootstrap; clear it.
      {
        step: "enabling the launch agent",
        command: "launchctl",
        args: ["enable", serviceTarget],
        optional: true,
      },
      {
        step: "starting the service",
        command: "launchctl",
        args: ["bootstrap", domainTarget, unitPath],
      },
    ],
    restart: [
      {
        step: "restarting the service after a failed update",
        command: "launchctl",
        args: ["bootstrap", domainTarget, unitPath],
      },
    ],
    // Persisted launchctl disable overrides would block reinstall.
    deactivate: [
      {
        step: "stopping the service",
        command: "launchctl",
        args: ["bootout", "--wait", serviceTarget],
        optional: true,
        timeout: STOP_STEP_TIMEOUT,
      },
    ],
    finalize: [],
  };
}

export interface WindowsSession {
  readonly localAppData: string;
  /** `DOMAIN\user`, the account whose logon starts the task. */
  readonly userId: string;
  readonly taskName: string;
  readonly systemRoot: string;
}

/** The steps one `schtasks` command cannot do. */
interface WindowsTaskSteps {
  /** Disables the task, or the repeating trigger restarts a service that should stay stopped. */
  readonly disable: Effect.Effect<void, BootServiceCommandError>;
  /** Ends the task and waits for its launcher to exit; Task Scheduler does not wait. */
  readonly stopLauncher: Effect.Effect<void, BootServiceCommandError>;
  readonly remove: Effect.Effect<void, BootServiceCommandError>;
}

function schtasksManager(input: {
  readonly path: Path.Path;
  readonly homeDir: string;
  readonly session: WindowsSession;
  readonly steps: WindowsTaskSteps;
  readonly identity: BootServiceIdentity;
}): BootServiceManager {
  const unitPath = scheduledTaskPath(input.path, input.session.localAppData, input.identity);
  const task = ["/TN", input.session.taskName];
  const register = {
    step: "registering the scheduled task",
    command: "schtasks",
    args: ["/Create", "/XML", unitPath, ...task, "/F"],
  };
  const run = { step: "starting the service", command: "schtasks", args: ["/Run", ...task] };
  const stop: ReadonlyArray<BootServiceStep> = [
    { step: "disabling the scheduled task", run: input.steps.disable },
    {
      step: "stopping the installed service",
      run: input.steps.stopLauncher,
      timeout: STOP_STEP_TIMEOUT,
    },
  ];
  return {
    kind: "schtasks",
    unitPath,
    render: (plan) =>
      renderBootServiceTask(plan, {
        userId: input.session.userId,
        homeDir: input.homeDir,
        conhostPath: input.path.join(input.session.systemRoot, "System32", "conhost.exe"),
      }),
    stop,
    // Registration also enables the task.
    activate: [register, run],
    restart: [
      {
        step: "enabling the scheduled task",
        command: "schtasks",
        args: ["/Change", ...task, "/ENABLE"],
      },
      { ...run, step: "restarting the service after a failed update" },
    ],
    // Ending the task kills only its console host; the launcher sees the console close and
    // stops gracefully while the replacement waits for its lock.
    handoff: {
      prepare: [register],
      restart: [
        {
          step: "ending the scheduled task",
          command: "schtasks",
          args: ["/End", ...task],
          optional: true,
        },
        { ...run, step: "restarting the service" },
      ],
    },
    deactivate: [...stop, { step: "removing the scheduled task", run: input.steps.remove }],
    finalize: [],
  };
}

function selectBootServiceManager(input: {
  readonly platform: NodeJS.Platform;
  readonly homeDir: string;
  readonly xdgConfigHome: string;
  readonly systemdUnitDir: string | undefined;
  readonly uid: number | undefined;
  readonly path: Path.Path;
  readonly environmentPath: string;
  readonly windows?: { readonly session: WindowsSession; readonly steps: WindowsTaskSteps };
  readonly identity: BootServiceIdentity;
}): BootServiceManager | undefined {
  const { identity } = input;
  if (input.homeDir === "") {
    return undefined;
  }
  if (input.platform === "win32" && input.windows !== undefined) {
    return schtasksManager({
      path: input.path,
      homeDir: input.homeDir,
      identity,
      ...input.windows,
    });
  }
  if (input.platform === "linux") {
    return systemdManager({
      path: input.path,
      identity,
      unitDir:
        input.systemdUnitDir ??
        defaultSystemdUnitDir(input.path, input.homeDir, input.xdgConfigHome),
    });
  }
  if (input.platform === "darwin" && input.uid !== undefined) {
    return launchdManager({
      path: input.path,
      identity,
      homeDir: input.homeDir,
      uid: input.uid,
      environmentPath: input.environmentPath,
    });
  }
  return undefined;
}

const decodeSystemdUnitPaths = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ data: Schema.Array(Schema.String) })),
);

// The manager may not share the installer's environment; JSON preserves spaces in its paths.
const readSystemdUnitDirectory = Effect.fn("cloud.boot_service.read_systemd_unit_directory")(
  function* (runner: ProcessRunner.ProcessRunner["Service"]) {
    const result = yield* runner.run({
      command: "busctl",
      args: [
        "--user",
        "--json=short",
        "get-property",
        "org.freedesktop.systemd1",
        "/org/freedesktop/systemd1",
        "org.freedesktop.systemd1.Manager",
        "UnitPath",
      ],
      timeout: Duration.seconds(5),
    });
    if (result.code !== 0) return undefined;
    const { data } = yield* decodeSystemdUnitPaths(result.stdout);
    return systemdUnitDirectoryOf(data);
  },
  Effect.orElseSucceed(() => undefined),
);

export function withLinuxUserManagerEnv(
  runner: ProcessRunner.ProcessRunner["Service"],
  input: {
    readonly platform: string;
    readonly uid: number | undefined;
    readonly xdgRuntimeDir: string;
    readonly rootUnderSudo: boolean;
  },
): ProcessRunner.ProcessRunner["Service"] {
  if (
    input.platform !== "linux" ||
    input.xdgRuntimeDir !== "" ||
    input.uid === undefined ||
    input.rootUnderSudo
  ) {
    return runner;
  }
  const userManagerEnv = { XDG_RUNTIME_DIR: `/run/user/${input.uid}` };
  return {
    run: (request) => runner.run({ ...request, env: { ...userManagerEnv, ...request.env } }),
  };
}

/** Resolve the unit path the manager uses, shared by `BootService` and `olderBootServiceHome`. */
export const resolveInstalledBootServiceUnitPath = Effect.fn(
  "cloud.boot_service.resolve_installed_unit_path",
)(function* (input: {
  readonly path: Pick<Path.Path, "join" | "isAbsolute" | "dirname" | "basename" | "resolve">;
  readonly platform: string;
  readonly homeDir: string;
  readonly uid: number | undefined;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly runner: ProcessRunner.ProcessRunner["Service"];
  /** Decides between two installed units; see `selectServiceIdentity`. */
  readonly baseDir?: string;
}) {
  if (input.homeDir === "") return undefined;
  const select = (unitPathOf: (identity: BootServiceIdentity) => string) =>
    selectServiceIdentity({
      path: input.path,
      unitPathOf,
      ...(input.baseDir === undefined ? {} : { baseDir: input.baseDir }),
    }).pipe(Effect.map(({ identity }) => unitPathOf(identity)));
  if (input.platform === "darwin") {
    return yield* select((identity) => launchdPlistPath(input.path, input.homeDir, identity));
  }
  if (input.platform === "win32") {
    const localAppData = input.env.LOCALAPPDATA ?? "";
    return localAppData === ""
      ? undefined
      : yield* select((identity) => scheduledTaskPath(input.path, localAppData, identity));
  }
  if (input.platform !== "linux") return undefined;
  const effectiveRunner = withLinuxUserManagerEnv(input.runner, {
    platform: input.platform,
    uid: input.uid,
    xdgRuntimeDir: input.env.XDG_RUNTIME_DIR ?? "",
    rootUnderSudo: input.uid === 0 && (input.env.SUDO_USER ?? "") !== "",
  });
  const unitDir =
    (yield* readSystemdUnitDirectory(effectiveRunner)) ??
    defaultSystemdUnitDir(input.path, input.homeDir, input.env.XDG_CONFIG_HOME ?? "");
  return yield* select((identity) => input.path.join(unitDir, identity.systemdUnit));
});

/** Where this platform's service manager keeps the unit, whether or not one is installed. */
export const bootServiceUnitPath = Effect.fn("cloud.boot_service.unit_path")(function* (
  baseDir?: string,
) {
  return yield* resolveInstalledBootServiceUnitPath({
    path: yield* Path.Path,
    platform: yield* HostProcess.Platform,
    homeDir: yield* HostProcess.HomeDirectory,
    uid: yield* HostProcess.UserId,
    env: yield* HostProcess.Environment,
    runner: yield* ProcessRunner.ProcessRunner,
    ...(baseDir === undefined ? {} : { baseDir }),
  });
});

export class BootServiceUnsupportedError extends Schema.TaggedError<BootServiceUnsupportedError>()(
  "BootServiceUnsupportedError",
  { platform: Schema.String },
) {
  override get message(): string {
    return `Background setup supports Linux with systemd, macOS with launchd, and Windows with Task Scheduler; this machine reports '${this.platform}'.`;
  }
}

export class BootServiceCommandError extends Schema.TaggedError<BootServiceCommandError>()(
  "BootServiceCommandError",
  {
    step: Schema.String,
    exitCode: Schema.optional(Schema.Number),
    stdoutLength: Schema.optional(Schema.Number),
    stderrLength: Schema.optional(Schema.Number),
    recovery: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    const failure =
      this.exitCode === undefined
        ? `Background setup failed while ${this.step}.`
        : `Background setup failed while ${this.step} (exit code ${this.exitCode}).`;
    return this.recovery === undefined ? failure : `${failure} ${this.recovery}`;
  }
}

export class BootServiceInstallError extends Schema.TaggedError<BootServiceInstallError>()(
  "BootServiceInstallError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not set up the ${PRODUCT_NAME} background service.`;
  }
}

const BootServiceProblem = Schema.Literals([
  "user-manager-unavailable",
  "linger-unavailable",
  "linger-disabled",
  "service-disabled",
  "service-stopped",
  "service-ambiguous",
  "restart-pending",
  "maintenance-parked",
]);
type BootServiceProblem = typeof BootServiceProblem.Type;

export function formatBootServiceProblem(
  problem: BootServiceProblem,
  commands: { readonly install: string; readonly restart: string; readonly unit?: string } = {
    install: `${CLI_NAME} service install`,
    restart: `${CLI_NAME} service restart`,
  },
): string {
  switch (problem) {
    case "user-manager-unavailable":
      return `Cannot reach the systemd user manager. Run \`systemctl --user status\` in a login session for the service user. Install your distribution's systemd user-session support if it is missing; do not run ${PRODUCT_NAME} with sudo.`;
    case "linger-unavailable":
      return 'Cannot check whether this user can run services after logout. Run `loginctl show-user "$(id -un)" --property=Linger` and check that systemd-logind is available.';
    case "linger-disabled":
      return `Lingering is disabled. ${PRODUCT_NAME} will stop when your last login session ends and will not start at boot. Run \`sudo loginctl enable-linger "$(id -un)"\` on this machine, then retry the service command as your normal user.`;
    case "service-disabled":
      return `The service is not enabled to start automatically. Run \`${commands.install}\` to repair it.`;
    case "service-stopped":
      return `The service is not running. Check the service log (on Linux, also \`systemctl --user status ${commands.unit ?? BOOT_SERVICE.systemdUnit}\`), then run \`${commands.install}\`.`;
    case "service-ambiguous":
      return `Both a ${PRODUCT_NAME} and a T3 Code service are installed for this data directory. Stop one of them and delete its service file, then retry.`;
    case "maintenance-parked":
      return `The launcher is parked for maintenance. Check the service log, resolve the reported condition, then run \`${commands.restart}\`.`;
    case "restart-pending":
      return `A newer version is installed but the service is still running the previous one. Run \`${commands.restart}\` to switch.`;
  }
}

export class BootServicePrerequisiteError extends Schema.TaggedError<BootServicePrerequisiteError>()(
  "BootServicePrerequisiteError",
  { problem: BootServiceProblem, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return `[${this.problem}] ${formatBootServiceProblem(this.problem)}`;
  }
}

export class BootServiceUpdatePendingError extends Schema.TaggedError<BootServiceUpdatePendingError>()(
  "BootServiceUpdatePendingError",
  { recoveryCommand: Schema.optional(Schema.String) },
) {
  override get message(): string {
    if (this.recoveryCommand !== undefined) {
      return `A remote server update is still pending, but its service definition is missing. With the service stopped, run this on the server machine: ${this.recoveryCommand}\nWait for the update to finish or roll back, stop the foreground launcher with Ctrl-C, then retry the install.`;
    }
    return "A remote server update is still pending. Wait for it to finish, then retry.";
  }
}

export class BootServiceDowngradeRefusedError extends Schema.TaggedError<BootServiceDowngradeRefusedError>()(
  "BootServiceDowngradeRefusedError",
  {
    installedVersion: Schema.String,
    targetVersion: Schema.String,
  },
) {
  override get message(): string {
    return `Refusing to replace ${CLI_NAME}@${this.installedVersion} with older ${CLI_NAME}@${this.targetVersion}. Run the command again with --allow-downgrade to continue.`;
  }
}

export const formatBootServiceBaseDirOption = (baseDir: string) =>
  `--base-dir '${baseDir.replaceAll("'", `'"'"'`)}'`;

export class BootServiceOtherBaseDirError extends Schema.TaggedError<BootServiceOtherBaseDirError>()(
  "BootServiceOtherBaseDirError",
  {
    installedBaseDir: Schema.String,
    baseDir: Schema.String,
  },
) {
  override get message(): string {
    return `The ${PRODUCT_NAME} service on this machine serves ${this.installedBaseDir}, not ${this.baseDir}. Pass ${formatBootServiceBaseDirOption(this.installedBaseDir)} to manage it, or run \`${CLI_NAME} service uninstall ${formatBootServiceBaseDirOption(this.installedBaseDir)}\` first to move it; both data directories are kept.`;
  }

  // A refusal the user fixes by rerunning, so the CLI prints the message, not a stack trace.
  override get [CliError.userMessage]() {
    return this.message;
  }
}

export class BootServiceBaseDirUnsupportedError extends Schema.TaggedError<BootServiceBaseDirUnsupportedError>()(
  "BootServiceBaseDirUnsupportedError",
  { baseDir: Schema.String },
) {
  override get message(): string {
    return `systemd cannot run ${PRODUCT_NAME} from ${JSON.stringify(this.baseDir)}: the path contains a quote, backslash or control character. Choose another data directory with --base-dir.`;
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

export class BootServiceAdmissionError extends Schema.TaggedError<BootServiceAdmissionError>()(
  "BootServiceAdmissionError",
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

const isBootServiceAdmissionError = Schema.is(BootServiceAdmissionError);

export type BootServiceError =
  | BootServiceUnsupportedError
  | BootServiceBaseDirUnsupportedError
  | BootServiceOtherBaseDirError
  | BootServiceCommandError
  | BootServiceInstallError
  | BootServiceAdmissionError
  | BootServicePrerequisiteError
  | BootServiceUpdatePendingError
  | BootServiceDowngradeRefusedError;

export interface BootServiceStatus {
  readonly supported: boolean;
  readonly installed: boolean;
  readonly current: boolean;
  readonly installedVersion?: string;
  readonly installedBaseDir?: string;
  /** Set when the installed unit serves a different T3 home than this CLI. */
  readonly otherBaseDir?: string;
  readonly problems?: ReadonlyArray<BootServiceProblem>;
  readonly maintenanceReason?: string;
  readonly maintenancePath?: string;
  readonly maintenanceMessage?: string;
  readonly maintenanceManaged?: boolean;
  readonly pendingUpdateBaseDir?: string;
  readonly restorePending?: true;
  readonly acceptUnprovedSnapshot?: true;
  readonly unitPath: string;
  readonly logPath: string;
}

export interface StoppedBootServiceWitness {
  readonly canonicalBaseDir: string;
  readonly canonicalStateDir: string;
  readonly canonicalUnitPath: string;
  readonly managerKind: "systemd" | "launchd" | "schtasks";
}

/**
 * Scoped witness provided by `BootService.withStopped` only on the verified
 * same-home branch after confirmed manager quiescence.
 */
export class StoppedBootService extends Context.Service<
  StoppedBootService,
  StoppedBootServiceWitness
>()("t3/cloud/bootService/StoppedBootService") {}

export class BootService extends Context.Service<
  BootService,
  {
    readonly install: (options?: {
      readonly allowDowngrade?: boolean;
      readonly start?: boolean;
    }) => Effect.Effect<BootServicePlan, BootServiceError>;
    /**
     * Only when the unit serves this base dir: the unit name is per user, so
     * another home's service is left alone, which resolves `skipped`. From
     * inside the service the restart can only be `queued` with the service
     * manager, since the stop ends this process.
     */
    readonly restart: Effect.Effect<"restarted" | "queued" | "skipped", BootServiceError>;
    /**
     * Runs the operation with this home's service stopped; other homes are left alone.
     * Restores a previously enabled or loaded service even if stopping failed.
     * The operation's failure takes precedence over a restart failure.
     */
    readonly withStopped: <A, E, R>(
      operation: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | BootServiceError, R>;
    readonly uninstall: Effect.Effect<boolean, BootServiceError>;
    readonly status: Effect.Effect<BootServiceStatus, BootServiceError>;
  }
>()("t3/cloud/bootService") {}

export interface BootServiceHost {
  readonly execPath: string;
}

export const make = Effect.fn("cloud.boot_service.make")(function* (input: {
  readonly baseDir: string;
  readonly logsDir: string;
  readonly cliVersion: string;
  readonly host?: BootServiceHost;
}) {
  const hostExecPath = yield* HostProcess.ExecutablePath;
  const platform = yield* HostProcess.Platform;
  const arch = yield* HostProcess.Architecture;
  const uid = yield* HostProcess.UserId;
  const httpClient = yield* HttpClient.HttpClient;
  const releaseBaseUrl = Option.getOrUndefined(
    yield* Config.String(CLI_RELEASE_BASE_URL_ENV).pipe(Config.option),
  );
  const homeDir = yield* Config.String(platform === "win32" ? "USERPROFILE" : "HOME").pipe(
    Config.withDefault(""),
  );
  const xdgConfigHome = yield* Config.String("XDG_CONFIG_HOME").pipe(Config.withDefault(""));
  const installerPath = yield* Config.String("PATH").pipe(Config.withDefault(""));
  const installBinDir = Option.getOrUndefined(
    yield* Config.String("T3CODE_INSTALL_BIN_DIR").pipe(Config.option),
  );
  const xdgRuntimeDir = yield* Config.String("XDG_RUNTIME_DIR").pipe(Config.withDefault(""));
  // Root under sudo must not reach or start a separate root service.
  const rootUnderSudo =
    uid === 0 && (yield* Config.String("SUDO_USER").pipe(Config.withDefault(""))) !== "";
  const runningInsideService = SERVICE_IDENTITIES.flatMap((candidate) => [
    candidate.systemdUnit,
    candidate.windowsTaskFile,
  ]).includes(yield* Config.String(SERVICE_UNIT_ENV).pipe(Config.withDefault("")));
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const processRunner = yield* ProcessRunner.ProcessRunner;
  // Without a login session nothing sets this, so `--user` commands cannot find the user bus.
  // The directory only appears once lingering starts the manager, so it need not exist yet.
  const runner = withLinuxUserManagerEnv(processRunner, {
    platform,
    uid,
    xdgRuntimeDir,
    rootUnderSudo,
  });
  const host = input.host ?? { execPath: hostExecPath };
  const windowsVariable = (name: string) =>
    platform === "win32" ? Config.String(name).pipe(Config.withDefault("")) : Config.succeed("");
  const localAppData = yield* windowsVariable("LOCALAPPDATA");
  const unitPathOf = (unitDir: string | undefined) => (candidate: BootServiceIdentity) =>
    platform === "win32"
      ? scheduledTaskPath(path, localAppData, candidate)
      : platform === "darwin"
        ? launchdPlistPath(path, homeDir, candidate)
        : path.join(
            unitDir ?? defaultSystemdUnitDir(path, homeDir, xdgConfigHome),
            candidate.systemdUnit,
          );
  const selectIdentity = (unitDir: string | undefined) =>
    selectServiceIdentity({
      path,
      baseDir: input.baseDir,
      unitPathOf: unitPathOf(unitDir),
    }).pipe(Effect.provideService(FileSystem.FileSystem, fs));
  let systemdUnitDir = platform === "linux" ? yield* readSystemdUnitDirectory(runner) : undefined;
  let { identity, ambiguous } = yield* selectIdentity(systemdUnitDir);
  const runtimePaths = pinnedRuntimePaths(path, input.baseDir, input.cliVersion, platform);
  const versionsDir = pinnedRuntimeVersionsDir(path, input.baseDir);
  const wsLauncher = makeWsServiceLauncher({
    fs,
    path,
    platform,
    baseDir: input.baseDir,
    cliVersion: input.cliVersion,
    runtimeEntryPath: runtimePaths.entryPath,
    launcherName: identity.launcherName,
  });
  const xmlSafeInstallerDirectories = installerPath.split(":").filter(
    (directory) =>
      directory.length > 0 &&
      Array.from(directory).every((character) => {
        const code = character.charCodeAt(0);
        return code >= 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
      }),
  );
  // During an update, the running CLI and a PATH inherited from the service name the runtime
  // being replaced. The service and its agent shells should find the runtime it starts.
  const environmentPath = Array.from(
    new Set(
      [
        ...xmlSafeInstallerDirectories,
        path.dirname(host.execPath),
        "/opt/homebrew/bin",
        "/usr/local/bin",
        "/usr/bin",
        "/bin",
        "/usr/sbin",
        "/sbin",
      ].map((directory) =>
        launcherOwnsVersionsDir(path, versionsDir, directory) ? runtimePaths.versionDir : directory,
      ),
    ),
  ).join(":");

  const windowsSession: WindowsSession = {
    localAppData,
    userId: `${yield* windowsVariable("USERDOMAIN")}\\${yield* windowsVariable("USERNAME")}`,
    taskName: serviceTaskName(
      identity,
      yield* windowsVariable("USERDOMAIN"),
      yield* windowsVariable("USERNAME"),
    ),
    systemRoot: (yield* windowsVariable("SystemRoot")) || "C:\\Windows",
  };
  // The unit is per user, so the launcher to stop is the one serving the installed unit's home.
  const launcherLockPath = (unit: Option.Option<string>) =>
    serviceLauncherLockPath(
      Option.getOrUndefined(Option.flatMapNullishOr(unit, bootServiceBaseDirOf)) ?? input.baseDir,
    );
  const windowsTask = ["/TN", windowsSession.taskName];
  /** Runs a command that changes the task; a task that is not registered has nothing to change. */
  const changeWindowsTask = Effect.fn("cloud.boot_service.change_windows_task")(function* (
    step: string,
    verb: string,
    flag: string,
  ) {
    const toError = (cause: unknown) => new BootServiceCommandError({ step, cause });
    const changed = yield* runner
      .run({ command: "schtasks", args: [verb, ...windowsTask, flag] })
      .pipe(Effect.mapError(toError));
    if (changed.code === 0) return;
    const queried = yield* runner
      .run({
        command: "schtasks",
        args: ["/Query", ...windowsTask, "/HRESULT"],
        timeout: Duration.seconds(5),
      })
      .pipe(Effect.mapError(toError));
    if (Number(queried.code) >>> 0 === WINDOWS_TASK_NOT_FOUND) return;
    return yield* new BootServiceCommandError({
      step,
      exitCode: Number(changed.code),
      stdoutLength: changed.stdout.length,
      stderrLength: changed.stderr.length,
    });
  });
  // Under the registration lease: a launcher registering its task again reads whether it is disabled
  // first, and must not do that around this.
  const disableWindowsTask = Effect.suspend(() =>
    Effect.acquireUseRelease(
      Effect.tryPromise({
        try: () => acquireServiceSelectionLock(serviceTaskRegistrationPath(unitPath)),
        catch: (cause) =>
          new BootServiceCommandError({ step: "disabling the scheduled task", cause }),
      }),
      () => changeWindowsTask("disabling the scheduled task", "/Change", "/DISABLE"),
      (release) => Effect.sync(release),
    ),
  );
  const readUnit = () => fs.readFile(unitPath).pipe(Effect.map(decodeServiceUnit));
  /**
   * Task Scheduler runs its own copy of the task, so an install that starts nothing still
   * registers the new one. A task that was disabled or absent stays stopped.
   */
  const refreshWindowsTask = Effect.fn("cloud.boot_service.refresh_windows_task")(function* (
    unit: string,
  ) {
    const register = (xmlPath: string) =>
      runStep("registering the scheduled task", "schtasks", [
        "/Create",
        "/XML",
        xmlPath,
        ...windowsTask,
        "/F",
      ]);
    const registered = yield* probe("schtasks", ["/Query", ...windowsTask, "/XML"]);
    if (
      Option.isSome(registered) &&
      registered.value.code === 0 &&
      !serviceTaskIsDisabled(registered.value.stdout)
    ) {
      return yield* register(unitPath);
    }
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const disabledPath = yield* fs.makeTempFileScoped({
          directory: path.dirname(unitPath),
          prefix: ".service-task-",
        });
        yield* fs.writeFile(disabledPath, encodeServiceTask(disabledServiceTask(unit)));
        yield* register(disabledPath);
      }),
    );
  });
  // Ending the task closes the launcher's console, which the launcher takes as its SIGTERM.
  // Task Scheduler then reports the task stopped at once, so the lock says when it really is.
  const stopWindowsLauncher = Effect.gen(function* () {
    const unit = yield* readUnit().pipe(Effect.option);
    yield* runner.run({ command: "schtasks", args: ["/End", ...windowsTask] }).pipe(Effect.ignore);
    yield* Effect.tryPromise({
      try: (signal) => waitForServiceLauncherExit(launcherLockPath(unit), signal),
      catch: (cause) =>
        new BootServiceCommandError({ step: "stopping the installed service", cause }),
    });
  });
  const logPath = path.join(input.logsDir, BOOT_SERVICE_LOG_FILE);
  const resolveTarget = () => {
    const manager = selectBootServiceManager({
      identity,
      platform,
      homeDir,
      xdgConfigHome,
      systemdUnitDir,
      uid,
      path,
      environmentPath,
      ...(windowsSession.localAppData === "" || windowsSession.userId === "\\"
        ? {}
        : {
            windows: {
              session: windowsSession,
              steps: {
                disable: disableWindowsTask,
                stopLauncher: stopWindowsLauncher,
                remove: changeWindowsTask("removing the scheduled task", "/Delete", "/F"),
              },
            },
          }),
    });
    const unitPath = manager?.unitPath ?? "";
    const plan: BootServicePlan = {
      program: [wsLauncher.entryPath ?? runtimePaths.entryPath, "__service-launcher"],
      baseDir: input.baseDir,
      logPath,
      unitPath,
    };
    return { manager, unitPath, plan };
  };
  let { manager: detectedManager, unitPath, plan } = resolveTarget();
  const statePath = path.join(input.baseDir, "runtime", SERVICE_STATE_FILE);
  const restartPendingPath = path.join(input.baseDir, "runtime", SERVICE_RESTART_PENDING_FILE);
  const canonicalizePath = (target: string) =>
    canonicalHome(path, target).pipe(Effect.provideService(FileSystem.FileSystem, fs));
  const otherBaseDirOf = Effect.fn("cloud.boot_service.other_base_dir")(function* (unit: string) {
    const installedBaseDir = bootServiceBaseDirOf(unit);
    return installedBaseDir !== undefined &&
      (yield* canonicalizePath(installedBaseDir)) !== (yield* canonicalizePath(input.baseDir))
      ? installedBaseDir
      : undefined;
  });
  const publishFile = (write: () => Promise<void>) =>
    Effect.tryPromise({
      try: write,
      catch: (cause) =>
        isBootServiceAdmissionError(cause) ? cause : new BootServiceInstallError({ cause }),
    });
  const stateDir = path.join(input.baseDir, "userdata");
  const baseDirArgument = hostShellWord(platform, input.baseDir);
  const databasePath = path.join(stateDir, "statev2.sqlite");
  const admissionFailure = (reason: string) => new BootServiceAdmissionError({ reason });
  const withLayout = <A, E, R>(
    work: (assertHeld: () => void) => Effect.Effect<A, E, R>,
    launcherBaseDir?: string,
    allowOwnedStart = false,
    sealedKeyId?: string,
    createIfMissing = true,
  ) =>
    Effect.acquireUseRelease(
      Effect.sync(() =>
        acquireLiveServiceLayout(
          stateDir,
          databasePath,
          launcherBaseDir,
          allowOwnedStart || sealedKeyId !== undefined
            ? (directory) =>
                servicePreflightLayoutBlocker(
                  directory,
                  allowOwnedStart,
                  directory === stateDir ? input.baseDir : undefined,
                  sealedKeyId,
                )
            : "legacy",
          createIfMissing,
        ),
      ),
      (admission): Effect.Effect<A, E | BootServiceAdmissionError, R> =>
        admission.ok && (sealedKeyId === undefined || admission.version === 2)
          ? work(() => {
              try {
                admission.assertHeld();
              } catch (cause) {
                throw admissionFailure(
                  cause instanceof ServiceUpdateFenceReadError
                    ? cause.message
                    : serviceLayoutMessage("layout-changed", baseDirArgument),
                );
              }
            })
          : admissionFailure(
              serviceLayoutMessage(
                admission.ok ? "layout-changed" : admission.reason,
                "launcherBaseDir" in admission
                  ? hostShellWord(platform, admission.launcherBaseDir)
                  : baseDirArgument,
                "path" in admission ? admission.path : undefined,
              ),
            ),
      (admission) =>
        Effect.sync(() => {
          if (admission.ok) admission.release();
        }),
    );
  const checkLayout = withLayout(() => Effect.void);
  const stagedPreflight = (
    runtime: ReturnType<typeof pinnedRuntimePaths>,
    version: string,
    allowOwnedCleanup = false,
    sealedKeyId?: string,
  ) =>
    runStagedServicePreflight({
      runner,
      runtime,
      targetVersion: version,
      allowOwnedCleanup,
      ...(sealedKeyId === undefined ? {} : { sealedKeyId }),
      databasePath,
      stateDir,
      baseDir: input.baseDir,
      launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
      legacyLauncherProtocol: 3,
    });
  const targetPreflight = Effect.fn("cloud.boot_service.target_preflight")(function* (
    runtime: ReturnType<typeof pinnedRuntimePaths>,
    version: string,
    allowOwnedCleanup = false,
    sealedKeyId?: string,
  ) {
    const inspectDatabase = Effect.gen(function* () {
      if (!(yield* fs.exists(stateDir))) return undefined;
      return yield* Effect.try({
        try: () => inspectServiceDatabase(input.baseDir, databasePath),
        catch: () =>
          admissionFailure("Could not verify the physical database for service preflight."),
      });
    }).pipe(
      Effect.catchTags({
        PlatformError: (cause) => Effect.fail(new BootServiceInstallError({ cause })),
      }),
    );
    const database = yield* inspectDatabase;
    const executable = yield* Effect.tryPromise({
      try: () => inspectPinnedServiceExecutable(runtime),
      catch: () => admissionFailure("The staged runtime could not be verified."),
    });
    yield* stagedPreflight(runtime, version, allowOwnedCleanup, sealedKeyId).pipe(
      Effect.mapError((error) =>
        admissionFailure(
          error._tag === "PinnedRuntimePreflightBlockedError"
            ? error.reason
            : `t3@${version} could not confirm it supports this T3 home. Check the service log and the installed runtime.`,
        ),
      ),
    );
    const verify = Effect.gen(function* () {
      const current = yield* inspectDatabase;
      const sameDatabase =
        database === undefined
          ? current === undefined
          : current !== undefined && sameServiceDatabase(database, current);
      if (
        !sameDatabase ||
        !(yield* Effect.promise(() => serviceExecutableMatches(runtime.entryPath, executable)))
      ) {
        return yield* admissionFailure(
          "The runtime or physical database changed during service preflight. Retry.",
        );
      }
    });
    yield* verify;
    return verify;
  });
  const stoppedRecovery = `The service was stopped. After resolving the reported condition, run \`${CLI_NAME} service restart ${formatBootServiceBaseDirOption(input.baseDir)}\` to start it again.`;
  const postStopFailure = (reason: string) => admissionFailure(`${reason} ${stoppedRecovery}`);
  const failedToRestart = (cause: BootServiceError) =>
    cause._tag === "BootServiceCommandError"
      ? new BootServiceCommandError({ ...cause, recovery: stoppedRecovery })
      : postStopFailure(cause.message);
  const readSelectionText = () =>
    fs.readFileString(statePath).pipe(
      Effect.asSome,
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeedNone),
    );

  const planForUnit = (unit: string): BootServicePlan => {
    const effectiveInstallBinDir =
      installBinDir || serviceUnitEnvironmentValueOf(unit, "T3CODE_INSTALL_BIN_DIR");
    return effectiveInstallBinDir ? { ...plan, installBinDir: effectiveInstallBinDir } : plan;
  };
  const requireManager = Effect.gen(function* () {
    if (detectedManager === undefined) return yield* new BootServiceUnsupportedError({ platform });
    if (ambiguous) {
      return yield* admissionFailure(
        `Two services are installed for ${input.baseDir}: ${SERVICE_IDENTITIES.map(unitPathOf(systemdUnitDir)).join(" and ")}. Stop one of them and delete its service file, then retry.`,
      );
    }
    return detectedManager;
  });

  const logFailure = (error: { readonly message: string }) =>
    DateTime.now.pipe(
      Effect.flatMap((now) =>
        fs.writeFileString(logPath, `${DateTime.formatIso(now)} ${error.message}\n`, { flag: "a" }),
      ),
      Effect.ignore,
    );

  const runStep = Effect.fn("cloud.boot_service.run_step")(function* (
    step: string,
    command: string,
    args: ReadonlyArray<string>,
    options?: { readonly timeout?: Duration.Input },
  ) {
    return yield* runner.run({ command, args, timeout: options?.timeout }).pipe(
      Effect.mapError((cause) => new BootServiceCommandError({ step, cause })),
      Effect.filterOrFail(
        (result) => result.code === 0,
        (result) =>
          new BootServiceCommandError({
            step,
            exitCode: Number(result.code),
            stdoutLength: result.stdout.length,
            stderrLength: result.stderr.length,
          }),
      ),
      Effect.tapError(logFailure),
    );
  });

  const runSteps = (steps: ReadonlyArray<BootServiceStep>) =>
    Effect.forEach(
      steps,
      (entry) => {
        const run =
          "run" in entry
            ? entry.run.pipe(
                Effect.timeoutOrElse({
                  duration: entry.timeout ?? Duration.seconds(60),
                  orElse: () => Effect.fail(new BootServiceCommandError({ step: entry.step })),
                }),
                Effect.tapError(logFailure),
              )
            : runStep(
                entry.step,
                entry.command,
                entry.args,
                entry.timeout === undefined ? undefined : { timeout: entry.timeout },
              );
        return entry.optional === true ? run.pipe(Effect.ignore) : run.pipe(Effect.asVoid);
      },
      { discard: true },
    );

  const probe = (command: string, args: ReadonlyArray<string>) =>
    runner.run({ command, args, timeout: Duration.seconds(5) }).pipe(Effect.option);
  const succeeded = (result: Option.Option<ProcessRunner.ProcessRunOutput>) =>
    Option.isSome(result) && result.value.code === 0;
  const lingerArgs = [
    "show-user",
    ...(uid === undefined ? [] : [String(uid)]),
    "--property=Linger",
    "--value",
  ];
  const readSystemdProblems = Effect.fn("cloud.boot_service.read_systemd_problems")(function* (
    includeService: boolean,
  ) {
    const [manager, linger] = yield* Effect.all(
      [probe("systemctl", ["--user", "show-environment"]), probe("loginctl", lingerArgs)],
      { concurrency: "unbounded" },
    );
    const problems: BootServiceProblem[] = [];
    if (!succeeded(manager)) problems.push("user-manager-unavailable");
    const lingering = succeeded(linger) && Option.isSome(linger) ? linger.value.stdout.trim() : "";
    if (lingering !== "yes") {
      problems.push(lingering === "no" ? "linger-disabled" : "linger-unavailable");
    }
    if (includeService && succeeded(manager)) {
      const [enabled, active] = yield* Effect.all(
        [
          probe("systemctl", ["--user", "is-enabled", identity.systemdUnit]),
          probe("systemctl", ["--user", "is-active", identity.systemdUnit]),
        ],
        { concurrency: "unbounded" },
      );
      if (
        !succeeded(enabled) ||
        (Option.isSome(enabled) && enabled.value.stdout.trim() !== "enabled")
      ) {
        problems.push("service-disabled");
      }
      if (!succeeded(active)) problems.push("service-stopped");
    }
    return problems;
  });

  const requireSystemdPrerequisites = Effect.gen(function* () {
    const problems = yield* readSystemdProblems(false);
    const firstProblem = problems[0];
    if (firstProblem === undefined) return;
    // Logind reports a user without a session, whose manager is not running yet, as linger-unavailable.
    const withoutSession =
      problems.includes("linger-unavailable") && problems.includes("user-manager-unavailable");
    const lingerDisabled = problems.includes("linger-disabled");
    if (rootUnderSudo || (!lingerDisabled && !withoutSession)) {
      return yield* new BootServicePrerequisiteError({ problem: firstProblem });
    }
    yield* runStep("enabling lingering for this user", "loginctl", [
      "enable-linger",
      "--no-ask-password",
      ...(uid === undefined ? [] : [String(uid)]),
    ]).pipe(
      Effect.mapError(
        // Without a session this also fails on hosts that do not run systemd at all.
        (cause) =>
          new BootServicePrerequisiteError({
            problem: lingerDisabled ? "linger-disabled" : firstProblem,
            cause,
          }),
      ),
    );
    // Lingering starts the user manager asynchronously.
    const remaining = yield* readSystemdProblems(false).pipe(
      Effect.repeat({
        schedule: Schedule.spaced("500 millis"),
        times: 10,
        while: (current) => current.includes("user-manager-unavailable"),
      }),
    );
    if (remaining[0]) return yield* new BootServicePrerequisiteError({ problem: remaining[0] });
  });

  const withSelectionLock = <A, E, R>(selectionPath: string, operation: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.tryPromise({
        try: () => acquireServiceSelectionLock(selectionPath),
        catch: (cause) => new BootServiceInstallError({ cause }),
      }),
      () => operation,
      (release) => Effect.sync(release),
    );

  // Running means the launcher holds its lock: a task can stay running after the
  // launcher exits, while agents it left behind hold the console host open.
  const readSchtasksProblems = Effect.fn("cloud.boot_service.read_schtasks_problems")(function* (
    unit: Option.Option<string>,
  ) {
    const [task, running] = yield* Effect.all(
      [
        probe("schtasks", ["/Query", "/TN", windowsSession.taskName, "/XML"]),
        Effect.promise(() => serviceLauncherIsRunning(launcherLockPath(unit))),
      ],
      { concurrency: "unbounded" },
    );
    const problems: BootServiceProblem[] = [];
    if (Option.isNone(task) || task.value.code !== 0 || serviceTaskIsDisabled(task.value.stdout)) {
      problems.push("service-disabled");
    }
    if (!running) problems.push("service-stopped");
    return problems;
  });

  // Reuse the desktop marker so already released servers recognize the restart.
  const restartMarker = path.join(input.baseDir, "runtime", DESKTOP_UPDATE_RESTART_MARKER_FILE);
  const markRestart = fs.writeFileString(restartMarker, "", { mode: 0o600 }).pipe(
    Effect.as(true),
    Effect.catch((error) =>
      Effect.logWarning("Could not mark the service restart to preserve its relay tunnel", {
        errorTag: error._tag,
      }).pipe(Effect.as(false)),
    ),
  );
  const stopForRestart = (steps: ReadonlyArray<BootServiceStep>, queued = false) =>
    Effect.acquireUseRelease(
      markRestart,
      () => runSteps(steps),
      (marked, exit) =>
        // When a restart is queued, the outgoing server still needs to read the marker.
        marked && (!queued || Exit.isFailure(exit))
          ? fs.remove(restartMarker, { force: true }).pipe(Effect.ignore)
          : Effect.void,
    );
  const handOffRestart = (handoff: BootServiceHandoff) =>
    runSteps(handoff.prepare).pipe(Effect.andThen(stopForRestart(handoff.restart, true)));

  const install = Effect.fn("cloud.boot_service.install")(function* (options?: {
    readonly allowDowngrade?: boolean;
    readonly start?: boolean;
  }) {
    let manager = yield* requireManager;
    if (manager.kind === "systemd" && systemdUnsafeValue(plan)) {
      return yield* new BootServiceBaseDirUnsupportedError({ baseDir: input.baseDir });
    }
    // The unit is per user. Rewriting one that serves another home moves the
    // service onto this home's data, which looks like every thread vanished.
    const refuseOtherBaseDir = Effect.gen(function* () {
      const existingUnit = yield* readUnit().pipe(
        Effect.asSome,
        Effect.catchReason("PlatformError", "NotFound", () =>
          Effect.succeed(Option.none<string>()),
        ),
        Effect.mapError((cause) => new BootServiceInstallError({ cause })),
      );
      const installedBaseDir = Option.isSome(existingUnit)
        ? yield* otherBaseDirOf(existingUnit.value)
        : undefined;
      if (installedBaseDir !== undefined) {
        return yield* new BootServiceOtherBaseDirError({
          installedBaseDir,
          baseDir: input.baseDir,
        });
      }
    });
    yield* refuseOtherBaseDir;
    const sealed = readServiceLayout(stateDir) === "unproved";
    let sealedKeyId: string | undefined;
    if (sealed) {
      const blocker =
        serviceHomePathBlocker(input.baseDir, stateDir) ??
        servicePreflightLayoutBlocker(stateDir, false, input.baseDir);
      if (blocker !== undefined) {
        return yield* admissionFailure(serviceLayoutMessage(blocker, baseDirArgument));
      }
      sealedKeyId = classifySecretStoreLayout(stateDir, input.baseDir).keyId;
      if (sealedKeyId === undefined)
        return yield* admissionFailure(serviceLayoutMessage("layout-changed", baseDirArgument));
      yield* withLayout(() => Effect.void, undefined, false, sealedKeyId, false);
    } else {
      yield* checkLayout;
    }
    const checkInstallLayout = sealed
      ? withLayout(() => Effect.void, undefined, false, sealedKeyId)
      : checkLayout;
    const prepareManager = Effect.gen(function* () {
      yield* fs
        .makeDirectory(input.logsDir, { recursive: true })
        .pipe(Effect.mapError((cause) => new BootServiceInstallError({ cause })));

      if (manager.kind === "systemd") {
        yield* requireSystemdPrerequisites.pipe(Effect.tapError(logFailure));
        // Without a session the manager was unreachable at construction, and the one lingering
        // started may use another config root than this shell's XDG_CONFIG_HOME.
        if (systemdUnitDir === undefined) {
          systemdUnitDir = yield* readSystemdUnitDirectory(runner);
          ({ identity, ambiguous } = yield* selectIdentity(systemdUnitDir));
          ({ manager: detectedManager, unitPath, plan } = resolveTarget());
          manager = yield* requireManager;
          yield* refuseOtherBaseDir;
        }
      }
    });
    if (!sealed) yield* prepareManager;

    yield* ensurePinnedRuntimeInstalled({
      baseDir: input.baseDir,
      version: input.cliVersion,
      fs,
      path,
      runner,
      httpClient,
      platform,
      arch,
      releaseBaseUrl,
      validate: (runtime) => {
        const checkVersion = runner
          .run({
            command: pinnedRuntimeCommand(runtime).command,
            args: [...pinnedRuntimeCommand(runtime).args, "--version"],
            timeout: Duration.seconds(30),
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new PinnedRuntimeInstallError({
                  step: "verifying the pinned t3 runtime",
                  cause,
                }),
            ),
            Effect.flatMap((result) => {
              const reportedVersion = /\bv(\S+)\s*$/.exec(result.stdout)?.[1];
              return result.code === 0 && reportedVersion === input.cliVersion
                ? Effect.void
                : Effect.fail(
                    new PinnedRuntimeInstallError({
                      step: "verifying the pinned t3 runtime",
                      exitCode: Number(result.code),
                      stdoutLength: result.stdout.length,
                      stderrLength: result.stderr.length,
                    }),
                  );
            }),
          );
        return sealed
          ? Effect.andThen(
              checkVersion,
              stagedPreflight(runtime, input.cliVersion, false, sealedKeyId).pipe(Effect.asVoid),
            )
          : checkVersion;
      },
    }).pipe(
      Effect.mapError((error) =>
        error._tag === "PinnedRuntimeInstallError"
          ? new BootServiceCommandError({
              step:
                error.instructions === undefined
                  ? error.step
                  : `${error.step}: ${error.instructions.replace(/\.$/, "")}`,
              exitCode: error.exitCode,
              stdoutLength: error.stdoutLength,
              stderrLength: error.stderrLength,
              cause: error,
            })
          : error._tag === "PinnedRuntimePreflightBlockedError"
            ? admissionFailure(error.reason)
            : new BootServiceInstallError({ cause: error }),
      ),
    );
    yield* targetPreflight(runtimePaths, input.cliVersion, false, sealedKeyId).pipe(Effect.asVoid);
    if (sealed) yield* withLayout(() => prepareManager, undefined, false, sealedKeyId);
    const installed = yield* fs
      .exists(unitPath)
      .pipe(Effect.mapError((cause) => new BootServiceInstallError({ cause })));
    // Stop outside the selection lock: the launcher may be waiting to acquire it.
    const start = options?.start !== false;
    if (installed && start && runningInsideService && manager.kind === "systemd") {
      // Stopping the unit from inside it kills this process before the start.
      // A transient unit runs the same install from outside, stop first, so it
      // still serialises with a remote update the launcher may be starting.
      yield* checkInstallLayout;
      yield* runStep("handing the install to a transient unit", "systemd-run", [
        "--user",
        "--collect",
        "--quiet",
        // Transient properties reach systemd literally, unlike unit-file specifiers.
        `--property=StandardOutput=append:${logPath}`,
        `--property=StandardError=append:${logPath}`,
        `--setenv=${SERVICE_UNIT_ENV}=`,
        runtimePaths.entryPath,
        "service",
        "install",
        "--base-dir",
        // systemd expands $VAR in arguments (not in the executable path).
        input.baseDir.replaceAll("$", () => "$$"),
        ...(options?.allowDowngrade === true ? ["--allow-downgrade"] : []),
      ]);
      const unit = yield* readUnit().pipe(
        Effect.mapError((cause) => new BootServiceInstallError({ cause })),
      );
      return { ...planForUnit(unit), handedOff: true };
    }
    // Task Scheduler restarts the task itself, so the files are written as for a deferred
    // restart while this launcher keeps running, then the restart is handed to the manager.
    const handoff =
      installed && start && runningInsideService && manager.kind === "schtasks"
        ? manager.handoff
        : undefined;
    const stopped = installed && start && handoff === undefined;
    if (stopped) {
      yield* checkInstallLayout;
      yield* stopForRestart(manager.stop);
    }

    const publishInstallation = Effect.gen(function* () {
      const expectedState = yield* readSelectionText();
      const expectedUnit = yield* readUnit().pipe(
        Effect.asSome,
        Effect.catchReason("PlatformError", "NotFound", () => Effect.succeedNone),
      );
      const verifyTarget = yield* targetPreflight(
        runtimePaths,
        input.cliVersion,
        false,
        sealedKeyId,
      );
      // State first, then unit. The launcher acquires only one at a time, and a
      // failure to lock the unit must never prevent its durable update commit.
      return yield* withSelectionLock(
        statePath,
        withSelectionLock(
          unitPath,
          withLayout(
            (assertHeld) =>
              Effect.gen(function* () {
                const currentlyInstalled = yield* fs.exists(unitPath);
                const previousStateText = yield* readSelectionText();
                const previousUnit = currentlyInstalled ? yield* readUnit() : undefined;
                if (
                  Option.getOrUndefined(previousStateText) !==
                    Option.getOrUndefined(expectedState) ||
                  previousUnit !== Option.getOrUndefined(expectedUnit)
                ) {
                  return yield* admissionFailure(
                    "The service selection or definition changed during preflight. Retry the install.",
                  );
                }
                if (Option.isSome(previousStateText)) {
                  const installedVersion = serviceStateActiveVersion(previousStateText.value);
                  if (serviceStateHasPendingUpdate(previousStateText.value)) {
                    const windows = platform === "win32";
                    const quote = (word: string) =>
                      `'${word.replaceAll("'", windows ? "''" : "'\\''")}'`;
                    const launcher = (version: string) =>
                      quote(pinnedRuntimePaths(path, input.baseDir, version, platform).entryPath);
                    return yield* new BootServiceUpdatePendingError(
                      !currentlyInstalled && installedVersion !== undefined
                        ? {
                            // PowerShell has no inline variable assignment; the launcher takes a flag.
                            recoveryCommand: windows
                              ? `& ${launcher(installedVersion)} __service-launcher --base-dir ${quote(input.baseDir)}`
                              : `T3CODE_HOME=${quote(input.baseDir)} ${launcher(installedVersion)} __service-launcher`,
                          }
                        : {},
                    );
                  }
                  // Read the final version after stopping the launcher; a remote update may finish after the status check.
                  if (
                    installedVersion !== undefined &&
                    options?.allowDowngrade !== true &&
                    compareExactServiceVersions(input.cliVersion, installedVersion) < 0
                  ) {
                    return yield* new BootServiceDowngradeRefusedError({
                      installedVersion,
                      targetVersion: input.cliVersion,
                    });
                  }
                }
                if (currentlyInstalled) {
                  const other = yield* otherBaseDirOf(previousUnit ?? "");
                  if (other !== undefined)
                    return yield* new BootServiceOtherBaseDirError({
                      installedBaseDir: other,
                      baseDir: input.baseDir,
                    });
                }
                yield* verifyTarget;
                if (sealed && !currentlyInstalled) {
                  const envPath = path.join(input.baseDir, SERVICE_ENV_FILE);
                  const contents = yield* fs
                    .readFileString(envPath)
                    .pipe(
                      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("")),
                    );
                  const next = defaultNewServiceEnv(contents);
                  if (next !== contents) {
                    yield* publishFile(() => replaceFileDurably(envPath, next, assertHeld));
                  }
                }
                yield* fs
                  .makeDirectory(path.dirname(unitPath), { recursive: true })
                  .pipe(Effect.mapError((cause) => new BootServiceInstallError({ cause })));
                // Files can match the new version even when activation fails; keep that install retryable.
                yield* fs.writeFileString(restartPendingPath, `${input.cliVersion}\n`, {
                  mode: 0o600,
                });
                const plan = planForUnit(previousUnit ?? "");
                yield* publishFile(() =>
                  writeServiceState(
                    statePath,
                    {
                      protocol: SERVICE_LAUNCHER_PROTOCOL,
                      activeVersion: input.cliVersion,
                      ...retainedPreviousVersion(previousStateText, input.cliVersion),
                    },
                    assertHeld,
                  ),
                );
                if (
                  (!start || handoff !== undefined) &&
                  (currentlyInstalled || Option.isSome(previousStateText))
                ) {
                  const written = yield* fs.readFileString(statePath);
                  if (serviceStateActiveVersion(written) !== input.cliVersion) {
                    return yield* new BootServiceUpdatePendingError();
                  }
                }
                const unit = manager.render(plan);
                yield* wsLauncher.install((filePath, contents) =>
                  publishFile(() => replaceFileDurably(filePath, contents, assertHeld)),
                );
                yield* publishFile(() => writeServiceUnit(unitPath, unit, assertHeld));
                return { plan, unit };
              }),
            undefined,
            false,
            sealedKeyId,
          ),
        ),
      );
    });
    const installedPlan = yield* publishInstallation.pipe(
      Effect.tap(({ unit }) =>
        Effect.gen(function* () {
          if (!start && manager.kind === "schtasks") {
            yield* withSelectionLock(
              serviceTaskRegistrationPath(unitPath),
              refreshWindowsTask(unit),
            );
          }
          if (handoff !== undefined) {
            yield* checkInstallLayout;
            yield* handOffRestart(handoff);
          } else if (start) {
            yield* checkInstallLayout;
            yield* runSteps(manager.activate);
            yield* withSelectionLock(
              statePath,
              Effect.gen(function* () {
                // A concurrent deferred install may now be waiting for a newer restart.
                const selected = parseServiceState(yield* fs.readFileString(statePath));
                if (selected?.activeVersion === input.cliVersion && selected.update === undefined) {
                  yield* fs.remove(restartPendingPath, { force: true });
                }
              }),
            );
          }
        }),
      ),
      Effect.mapError((cause) =>
        cause._tag === "PlatformError" ? new BootServiceInstallError({ cause }) : cause,
      ),
      Effect.catch((cause) => {
        if (!stopped) return Effect.fail(cause);
        if (cause._tag === "BootServiceAdmissionError")
          return Effect.fail(postStopFailure(cause.message));
        return checkInstallLayout.pipe(
          Effect.andThen(runSteps(manager.restart)),
          Effect.result,
          Effect.flatMap((restart) =>
            Effect.fail(restart._tag === "Success" ? cause : failedToRestart(cause)),
          ),
        );
      }),
    );
    return handoff !== undefined ? { ...installedPlan.plan, handedOff: true } : installedPlan.plan;
  });

  const restart: BootService["Service"]["restart"] = Effect.gen(function* () {
    const manager = yield* requireManager;
    const unit = yield* readUnit().pipe(Effect.option);
    if (Option.isNone(unit)) return "skipped" as const;
    if (
      bootServiceBaseDirOf(unit.value) === undefined ||
      (yield* otherBaseDirOf(unit.value)) !== undefined
    ) {
      return "skipped" as const;
    }
    const launcherBaseDir = yield* fs
      .realPath(input.baseDir)
      .pipe(Effect.orElseSucceed(() => path.resolve(input.baseDir)));
    const preflightRestart = Effect.gen(function* () {
      const blocker =
        serviceHomePathBlocker(input.baseDir, stateDir) ??
        servicePreflightLayoutBlocker(stateDir, true, input.baseDir);
      if (blocker !== undefined)
        return yield* admissionFailure(serviceLayoutMessage(blocker, baseDirArgument));
      const selection = yield* fs
        .readFileString(statePath)
        .pipe(
          Effect.mapError(() =>
            admissionFailure("The selected service runtime could not be verified."),
          ),
        );
      const selected = parseServiceState(selection) ?? parseLegacyServiceState(selection);
      if (selected === undefined)
        return yield* admissionFailure("The selected service runtime could not be verified.");
      const executablePath = serviceUnitProgramOf(unit.value);
      if (executablePath === undefined || !path.isAbsolute(executablePath)) {
        return yield* admissionFailure("The installed service launcher could not be verified.");
      }
      const executable = yield* Effect.tryPromise({
        try: () => inspectServiceExecutable(executablePath),
        catch: () => admissionFailure("The installed service launcher could not be verified."),
      });
      const ownsFence = yield* Effect.try({
        try: () =>
          serviceDatabaseDirectories(stateDir).some(
            (directory) => readServiceUpdateFence(directory)?.launcherBaseDir === launcherBaseDir,
          ),
        catch: (cause) =>
          admissionFailure(
            cause instanceof ServiceUpdateFenceReadError
              ? cause.message
              : serviceLayoutMessage("database-target-unproved", baseDirArgument),
          ),
      });
      const verifyRuntime = yield* Effect.gen(function* () {
        if (("update" in selected && selected.update?.status === "pending") || ownsFence)
          return Effect.void;
        const runtime = pinnedRuntimePaths(path, input.baseDir, selected.activeVersion, platform);
        if (
          (yield* fs
            .readFileString(runtime.sentinelPath)
            .pipe(Effect.orElseSucceed(() => ""))).trim() !== selected.activeVersion
        ) {
          return yield* admissionFailure("The selected service runtime is missing or incomplete.");
        }
        return yield* targetPreflight(runtime, selected.activeVersion, true);
      });
      yield* withSelectionLock(
        statePath,
        withLayout(
          (assertHeld) =>
            Effect.gen(function* () {
              if (
                (yield* readUnit()) !== unit.value ||
                (yield* fs.readFileString(statePath)) !== selection
              ) {
                return yield* admissionFailure(
                  "The service selection or definition changed. Retry the restart.",
                );
              }
              if (
                !(yield* Effect.promise(() => serviceExecutableMatches(executablePath, executable)))
              ) {
                return yield* admissionFailure(
                  "The installed service launcher changed. Retry the restart.",
                );
              }
              yield* verifyRuntime;
              yield* Effect.try({
                try: assertHeld,
                catch: (cause) =>
                  isBootServiceAdmissionError(cause)
                    ? cause
                    : admissionFailure(serviceLayoutMessage("layout-changed", baseDirArgument)),
              });
            }),
          launcherBaseDir,
          true,
        ),
      );
    });
    yield* preflightRestart;
    if (runningInsideService && manager.handoff !== undefined) {
      yield* handOffRestart(manager.handoff);
      return "queued" as const;
    }
    yield* withLayout(() => Effect.void, launcherBaseDir, true);
    yield* stopForRestart(manager.stop);
    yield* preflightRestart.pipe(Effect.mapError((cause) => postStopFailure(cause.message)));
    yield* runSteps(manager.activate).pipe(
      Effect.catch((cause) =>
        withLayout(() => Effect.void, launcherBaseDir, true).pipe(
          Effect.andThen(runSteps(manager.restart)),
          Effect.result,
          Effect.flatMap((result) =>
            Effect.fail(result._tag === "Success" ? cause : failedToRestart(cause)),
          ),
        ),
      ),
    );
    yield* fs.remove(restartPendingPath, { force: true });
    return "restarted" as const;
  }).pipe(
    Effect.mapError((cause) =>
      cause._tag === "PlatformError" ? new BootServiceInstallError({ cause }) : cause,
    ),
    Effect.withSpan("cloud.boot_service.restart"),
  );

  const launchdVerifiedUnloaded = (result: Option.Option<ProcessRunner.ProcessRunOutput>) =>
    Option.isSome(result) &&
    (result.value.code === 113 ||
      /could not find service/i.test(`${result.value.stderr}\n${result.value.stdout}`));

  // L4 calls this read-only proof around owner → exclusive admission. It never stops or starts a unit.
  const checkStoppedForMaintenance = Effect.fn("cloud.boot_service.assert_stopped_for_maintenance")(
    function* (proveArtifacts: boolean) {
      const manager = yield* requireManager;
      const pending = yield* Effect.promise(() => readPendingServiceUpdateState(input.baseDir));
      if (pending !== undefined || (yield* fs.exists(restartPendingPath))) {
        return yield* admissionFailure(
          "The service has an unresolved update or restart. Settle it before maintenance.",
        );
      }
      const assertLauncherStopped = Effect.tryPromise({
        try: async () => {
          if (
            (await serviceLauncherIsRunning(serviceLauncherLockPath(input.baseDir))) ||
            (await serviceLauncherIsRunning(serviceServingLockPath(input.baseDir)))
          )
            throw new Error("The launcher is active.");
        },
        catch: () =>
          admissionFailure("Stop the service launcher and verify its locks before maintenance."),
      });
      yield* assertLauncherStopped;
      const managerIsStopped = Effect.fn("cloud.boot_service.maintenance_manager_stopped")(
        function* (unitExists: boolean) {
          if (manager.kind === "systemd") {
            const active = yield* probe("systemctl", ["--user", "is-active", identity.systemdUnit]);
            return Option.exists(
              active,
              (result) =>
                (result.code === 3 && result.stdout.trim() === "inactive") ||
                (!unitExists &&
                  result.code === 4 &&
                  ["inactive", "unknown"].includes(result.stdout.trim())),
            );
          }
          if (manager.kind === "launchd") {
            return launchdVerifiedUnloaded(
              yield* probe("launchctl", ["print", `gui/${uid}/${identity.launchdLabel}`]),
            );
          }
          return false;
        },
      );
      const assertNoStandaloneLauncher = Effect.gen(function* () {
        if (yield* fs.exists(statePath)) {
          return yield* admissionFailure(
            "Service selection exists without an installed unit for this home. Verify the standalone launcher before maintenance.",
          );
        }
      });
      const unit = yield* readUnit().pipe(
        Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
      );
      if (unit === undefined) {
        yield* assertNoStandaloneLauncher;
        if (!(yield* managerIsStopped(false))) {
          return yield* admissionFailure(
            "Could not verify the service manager has no running T3 Code service.",
          );
        }
        return { kind: "unmanaged" } as const;
      }
      const installedBaseDir = bootServiceBaseDirOf(unit);
      const selectedBaseDir = yield* canonicalizePath(input.baseDir);
      if (
        installedBaseDir !== undefined &&
        (yield* canonicalizePath(installedBaseDir)) !== selectedBaseDir
      ) {
        const installedState = path.join(installedBaseDir, "userdata");
        const reachesDatabase = yield* Effect.try({
          try: () => {
            const selectedDirectories = serviceDatabaseDirectories(stateDir);
            return serviceDatabaseDirectories(installedState).some((directory) =>
              selectedDirectories.includes(directory),
            );
          },
          catch: () =>
            admissionFailure(
              "Could not compare the installed service's physical database with this T3 home.",
            ),
        });
        if (!reachesDatabase) {
          yield* assertNoStandaloneLauncher;
          return { kind: "unmanaged" } as const;
        }
        return yield* admissionFailure(
          "The installed service reaches this database through another T3 home. Stop it and resolve the alias before maintenance.",
        );
      }
      const program = serviceUnitProgramOf(unit);
      if (installedBaseDir === undefined || program === undefined || !path.isAbsolute(program)) {
        return yield* admissionFailure("Could not identify the installed service launcher.");
      }
      if (!(yield* managerIsStopped(true))) {
        return yield* admissionFailure(
          "Could not verify the service manager is stopped for this T3 home.",
        );
      }
      const launcher = proveArtifacts
        ? yield* probeServiceLauncherCapabilities(runner, {
            command: program,
            args: [],
            entryPath: program,
          }).pipe(Effect.mapError((error) => admissionFailure(error.message)))
        : undefined;
      const pinned = (version: string) =>
        pinnedRuntimePaths(path, input.baseDir, version, platform);
      if (launcher !== undefined && !(yield* wsLauncher.verifyInstallWitness(launcher, pinned))) {
        return yield* admissionFailure(
          "The installed launcher does not match its install witness. Reinstall it before maintenance.",
        );
      }
      const selection = yield* Effect.tryPromise({
        try: () => readServiceState(statePath),
        catch: () => admissionFailure("The selected service runtime could not be verified."),
      });
      const rollbackVersion = selection.previousVersion ?? selection.activeVersion;
      const artifacts = proveArtifacts ? new Set([selection.activeVersion, rollbackVersion]) : [];
      for (const version of artifacts) {
        const runtime = pinned(version);
        if (
          (yield* fs
            .readFileString(runtime.sentinelPath)
            .pipe(Effect.orElseSucceed(() => ""))).trim() !== version
        ) {
          return yield* admissionFailure(
            "The active or previous service runtime is missing or incomplete.",
          );
        }
        yield* Effect.tryPromise({
          try: () => inspectPinnedServiceExecutable(runtime),
          catch: () =>
            admissionFailure("The active or previous service runtime is missing or incomplete."),
        });
      }
      const currentSelection = yield* Effect.tryPromise({
        try: () => readServiceState(statePath),
        catch: () => admissionFailure("The selected service runtime could not be verified."),
      });
      if (
        (yield* readUnit()) !== unit ||
        currentSelection.activeVersion !== selection.activeVersion ||
        currentSelection.previousVersion !== selection.previousVersion ||
        currentSelection.update?.id !== selection.update?.id ||
        currentSelection.update?.status !== selection.update?.status ||
        currentSelection.update?.status === "pending" ||
        (yield* canonicalizePath(input.baseDir)) !== selectedBaseDir ||
        (yield* canonicalizePath(installedBaseDir)) !== selectedBaseDir ||
        (yield* fs.exists(restartPendingPath)) ||
        !(yield* managerIsStopped(true))
      ) {
        return yield* admissionFailure(
          "Service selection changed while proving maintenance. Retry with the service stopped.",
        );
      }
      yield* assertLauncherStopped;
      return {
        kind: "managed",
        launcherPath: launcher?.path ?? program,
        secretStoreGuard: launcher?.secretStoreGuard,
        activeVersion: selection.activeVersion,
        activeRuntime: pinned(selection.activeVersion),
        rollbackVersion,
        rollbackRuntime: pinned(rollbackVersion),
      } as const;
    },
    Effect.catchTags({ PlatformError: (cause) => new BootServiceInstallError({ cause }) }),
  );

  const withStopped = Effect.fn("cloud.boot_service.with_stopped")(function* <A, E, R>(
    operation: Effect.Effect<A, E, R>,
  ): Effect.fn.Return<A, E | BootServiceError, R> {
    if (detectedManager === undefined) return yield* operation;
    const manager = detectedManager;
    const unit = yield* readUnit().pipe(Effect.option);
    if (Option.isNone(unit)) return yield* operation;
    const installedBaseDir = bootServiceBaseDirOf(unit.value);
    if (installedBaseDir === undefined) {
      return yield* operation;
    }
    const [canonicalInstalledBase, canonicalSelectedBase] = yield* Effect.all([
      canonicalizePath(installedBaseDir),
      canonicalizePath(input.baseDir),
    ]);
    if (canonicalInstalledBase !== canonicalSelectedBase) {
      return yield* operation;
    }
    // `is-active` misses crash-looping systemd units; launchd can be loaded without a pid.
    // Always stop; restore only if previously active, enabled, or loaded,
    // so disabled crash loops stay stopped.
    let restore = false;
    let alreadyVerifiedQuiescent = false;
    if (manager.kind === "systemd") {
      const [enabled, active] = yield* Effect.all(
        [
          probe("systemctl", ["--user", "is-enabled", identity.systemdUnit]),
          probe("systemctl", ["--user", "is-active", identity.systemdUnit]),
        ],
        { concurrency: "unbounded" },
      );
      restore = succeeded(active) || succeeded(enabled);
      alreadyVerifiedQuiescent =
        !restore &&
        Option.isSome(active) &&
        !succeeded(active) &&
        active.value.stdout.trim() !== "activating";
    } else if (manager.kind === "schtasks") {
      // A task disabled while its launcher runs was left that way by an interrupted stop.
      const problems = yield* readSchtasksProblems(unit);
      restore = !problems.includes("service-disabled") || !problems.includes("service-stopped");
      alreadyVerifiedQuiescent = !restore;
    } else {
      const launchdPrint = yield* probe("launchctl", [
        "print",
        `gui/${uid}/${identity.launchdLabel}`,
      ]);
      restore = succeeded(launchdPrint);
      alreadyVerifiedQuiescent = !restore && launchdVerifiedUnloaded(launchdPrint);
    }

    const [canonicalStateDir, canonicalUnitPath] = yield* Effect.all([
      canonicalizePath(path.join(canonicalSelectedBase, "userdata")),
      canonicalizePath(unitPath),
    ]);
    const witness: StoppedBootServiceWitness = {
      canonicalBaseDir: canonicalSelectedBase,
      canonicalStateDir,
      canonicalUnitPath,
      managerKind: manager.kind,
    };

    const requiredStopSteps = manager.stop.map((entry) => ({ ...entry, optional: false }));

    return yield* Effect.acquireUseRelease(
      // Require every stop step to succeed on the loaded branch so quiescence is proved before maintenance.
      // On the unloaded branch, accept only a proved stopped or unloaded outcome for the witness.
      Effect.gen(function* () {
        if (restore) {
          const stopped = yield* runSteps(requiredStopSteps).pipe(Effect.exit);
          return { stopped, verifiedQuiescent: Exit.isSuccess(stopped) };
        }
        const bestEffortStop = yield* runSteps(requiredStopSteps).pipe(Effect.exit);
        const verifiedQuiescent =
          manager.kind === "systemd"
            ? Exit.isSuccess(bestEffortStop) && alreadyVerifiedQuiescent
            : Exit.isSuccess(bestEffortStop) || alreadyVerifiedQuiescent;
        return { stopped: Exit.void, verifiedQuiescent };
      }),
      ({ stopped, verifiedQuiescent }): Effect.Effect<A, E | BootServiceError, R> => {
        if (Exit.isFailure(stopped)) return Effect.failCause(stopped.cause);
        const use = verifiedQuiescent
          ? operation.pipe(Effect.provideService(StoppedBootService, witness))
          : operation;
        return restore
          ? use.pipe(
              Effect.mapError((error) => {
                if (
                  typeof error === "object" &&
                  error !== null &&
                  "_tag" in error &&
                  "message" in error &&
                  typeof error.message === "string" &&
                  [
                    "SecretStoreAdmissionError",
                    "ServerSecretStoreMaintenanceError",
                    "BootServiceAdmissionError",
                  ].some((tag) => tag === error._tag)
                ) {
                  return postStopFailure(error.message);
                }
                return error;
              }),
            )
          : use;
      },
      (_, exit) => {
        if (!restore) return Effect.void;
        const error: unknown = Option.getOrUndefined(Exit.findErrorOption(exit));
        if (
          typeof error === "object" &&
          error !== null &&
          "_tag" in error &&
          (error._tag === "SecretStoreAdmissionError" ||
            error._tag === "ServerSecretStoreMaintenanceError" ||
            error._tag === "BootServiceAdmissionError")
        )
          return Effect.void;
        // Start only: `activate` would also enable a unit the user disabled.
        const start = checkLayout.pipe(
          Effect.andThen(runSteps(manager.restart)),
          Effect.mapError(failedToRestart),
        );
        // CLI error rendering can select the operation error from a composite cause.
        return Exit.isFailure(exit)
          ? start.pipe(Effect.tapError((failure) => Console.error(failure.message)))
          : start;
      },
    );
  });

  const uninstall: BootService["Service"]["uninstall"] = Effect.gen(function* () {
    const manager = yield* requireManager;
    if (
      !(yield* fs
        .exists(unitPath)
        .pipe(Effect.mapError((cause) => new BootServiceInstallError({ cause }))))
    )
      return false;
    yield* runSteps(manager.deactivate);
    yield* fs
      .remove(unitPath)
      .pipe(Effect.mapError((cause) => new BootServiceInstallError({ cause })));
    yield* wsLauncher.remove.pipe(
      Effect.mapError((cause) => new BootServiceInstallError({ cause })),
    );
    yield* runSteps(manager.finalize);
    return true;
  }).pipe(Effect.withSpan("cloud.boot_service.uninstall"));

  const status: BootService["Service"]["status"] = Effect.gen(function* () {
    const manager = detectedManager;
    const fence = yield* Effect.try({
      try: () =>
        serviceDatabaseDirectories(stateDir)
          .map((directory) => ({ directory, record: readServiceUpdateFence(directory) }))
          .find(({ record }) => record !== undefined),
      catch: (cause) =>
        cause instanceof ServiceUpdateFenceReadError
          ? cause
          : admissionFailure("Could not verify the physical database for service status."),
    }).pipe(Effect.result);
    const foundFence = fence._tag === "Success" ? fence.success : undefined;
    const fenceRecord = foundFence?.record;
    const maintenanceBaseDir = fenceRecord?.launcherBaseDir ?? input.baseDir;
    const maintenanceStateDir = path.join(maintenanceBaseDir, "userdata");
    const parkReason =
      fence._tag === "Failure"
        ? undefined
        : yield* Effect.tryPromise({
            try: () => readServiceLauncherParkReason(maintenanceBaseDir),
            catch: () => admissionFailure("Could not read the launcher's maintenance status."),
          });
    const pending = yield* Effect.promise(() =>
      readPendingServiceUpdateState(maintenanceBaseDir, fenceRecord?.updateId),
    );
    const maintenanceSelectionPath = path.join(maintenanceBaseDir, "runtime", SERVICE_STATE_FILE);
    const ownFence =
      fenceRecord !== undefined &&
      fenceRecord.launcherBaseDir === (yield* canonicalizePath(input.baseDir));
    const selection =
      pending !== undefined || ownFence
        ? yield* Effect.promise(() =>
            readServiceState(maintenanceSelectionPath).catch((cause: unknown) =>
              (cause as NodeJS.ErrnoException).code === "ENOENT" ? null : undefined,
            ),
          )
        : undefined;
    const update = selection?.update;
    const restoreJournal =
      pending !== undefined && update?.status === "pending" && fence._tag === "Success"
        ? yield* Effect.try({
            try: () => hasServiceRestoreJournal(maintenanceStateDir),
            catch: () =>
              admissionFailure("Could not verify the physical database for service status."),
          }).pipe(Effect.result)
        : undefined;
    const restorePending = pending?.kind === "rollback_pending";
    const pendingLayoutBlocked =
      pending !== undefined &&
      pending.kind !== "unreadable_state" &&
      (parkReason === undefined || parkReason === "layout_recovery") &&
      readServiceLayout(maintenanceStateDir) === "unproved";
    const acceptUnprovedSnapshot =
      fenceRecord !== undefined &&
      pending?.kind !== "unreadable_state" &&
      pending?.acceptUnprovedSnapshot === true;
    const unreadableFence =
      fence._tag === "Failure" && fence.failure instanceof ServiceUpdateFenceReadError
        ? fence.failure
        : undefined;
    const maintenanceReason =
      fence._tag === "Failure"
        ? (unreadableFence?.reason ?? "database-target-unproved")
        : restoreJournal?._tag === "Failure"
          ? "database-target-unproved"
          : restoreJournal?.success
            ? "restore_journal"
            : pendingLayoutBlocked
              ? "secret-store-maintenance"
              : (parkReason ??
                (acceptUnprovedSnapshot
                  ? "snapshot-unproved"
                  : restorePending
                    ? "rollback-interrupted"
                    : undefined));
    const pendingUpdateBaseDir =
      fenceRecord?.launcherBaseDir ??
      (pending !== undefined && pending.kind !== "unreadable_state" ? input.baseDir : undefined);
    const fencePath =
      foundFence === undefined ? undefined : serviceUpdateFencePath(foundFence.directory);
    const maintenancePath =
      maintenanceReason === "secret-store-maintenance"
        ? (fencePath ??
          expectedServiceUpdateFencePath(
            maintenanceStateDir,
            update?.status === "pending" ? update.dbPath : databasePath,
          ))
        : unreadableFence?.path;
    const maintenanceMessage =
      ownFence && selection === null
        ? `Recover the service selection at ${maintenanceSelectionPath} from the service installation or a backup before trying again.`
        : ownFence &&
            foundFence !== undefined &&
            fencePath !== undefined &&
            selection !== undefined &&
            fenceRecord.updateId !== update?.id &&
            (readServiceLayout(stateDir) === "unproved" ||
              readServiceLayout(foundFence.directory) === "unproved")
          ? orphanServiceUpdateMessage(fencePath)
          : maintenanceReason === "secret-store-maintenance" &&
              maintenancePath !== undefined &&
              update?.status === "pending"
            ? blockedStoreUpdateMessage(
                maintenanceStateDir,
                maintenanceSelectionPath,
                maintenancePath,
                fencePath !== undefined,
              )
            : undefined;
    const maintenance = {
      ...(maintenanceReason === undefined ? {} : { maintenanceReason }),
      ...(maintenancePath === undefined ? {} : { maintenancePath }),
      ...(maintenanceMessage === undefined ? {} : { maintenanceMessage }),
      ...(pendingUpdateBaseDir === undefined ? {} : { pendingUpdateBaseDir }),
      ...(restorePending ? { restorePending: true as const } : {}),
      ...(acceptUnprovedSnapshot ? { acceptUnprovedSnapshot: true as const } : {}),
    };
    const ownerLogPath =
      fenceRecord === undefined
        ? logPath
        : path.join(maintenanceBaseDir, "userdata", "logs", BOOT_SERVICE_LOG_FILE);
    if (manager === undefined) {
      return {
        supported: false,
        installed: false,
        current: false,
        unitPath,
        logPath: ownerLogPath,
        ...maintenance,
      };
    }
    if (!(yield* fs.exists(unitPath))) {
      return {
        supported: true,
        installed: false,
        current: false,
        unitPath,
        logPath: ownerLogPath,
        ...maintenance,
      };
    }
    const [unit, runtimeEntryExists, runtimeSentinel, stateText] = yield* Effect.all([
      readUnit(),
      fs.exists(runtimePaths.entryPath),
      fs.readFileString(runtimePaths.sentinelPath).pipe(Effect.option),
      fs.readFileString(statePath).pipe(Effect.option),
    ]);
    const state = Option.isSome(stateText) ? parseServiceState(stateText.value) : undefined;
    const installedVersion = Option.isSome(stateText)
      ? serviceStateActiveVersion(stateText.value)
      : undefined;
    const installedBaseDir = bootServiceBaseDirOf(unit);
    const otherBaseDir = yield* otherBaseDirOf(unit);
    const needsRecovery = maintenanceReason !== undefined || pendingUpdateBaseDir !== undefined;
    const maintenanceManaged =
      needsRecovery &&
      installedBaseDir !== undefined &&
      (yield* canonicalizePath(installedBaseDir)) === (yield* canonicalizePath(maintenanceBaseDir));
    const normalizeUnit = (contents: string) =>
      manager.kind === "launchd"
        ? contents.replace(/(<key>PATH<\/key>\n\s*<string>)[^<]*(<\/string>)/, "$1$2")
        : contents;
    const problems: BootServiceProblem[] =
      manager.kind === "systemd"
        ? [...(yield* readSystemdProblems(true))]
        : manager.kind === "schtasks"
          ? [...(yield* readSchtasksProblems(Option.some(unit)))]
          : [];
    if (ambiguous) problems.push("service-ambiguous");
    if (yield* fs.exists(restartPendingPath)) problems.push("restart-pending");
    if (maintenanceReason !== undefined && maintenanceManaged) problems.push("maintenance-parked");
    return {
      supported: true,
      installed: true,
      ...(installedVersion === undefined ? {} : { installedVersion }),
      ...(installedBaseDir === undefined ? {} : { installedBaseDir }),
      ...(otherBaseDir === undefined ? {} : { otherBaseDir }),
      problems,
      ...maintenance,
      ...(needsRecovery ? { maintenanceManaged } : {}),
      current:
        problems.length === 0 &&
        !(manager.kind === "systemd" && systemdUnsafeValue(planForUnit(unit))) &&
        normalizeUnit(unit) === normalizeUnit(manager.render(planForUnit(unit))) &&
        runtimeEntryExists &&
        (yield* wsLauncher.isCurrent) &&
        Option.isSome(runtimeSentinel) &&
        runtimeSentinel.value.trim() === input.cliVersion &&
        state?.activeVersion === input.cliVersion &&
        state?.update?.status !== "pending",
      unitPath,
      logPath: maintenanceManaged ? (serviceUnitLogPathOf(unit) ?? ownerLogPath) : ownerLogPath,
    };
  }).pipe(
    Effect.catchTags({ PlatformError: (cause) => new BootServiceInstallError({ cause }) }),
    Effect.withSpan("cloud.boot_service.status"),
  );

  return {
    ...BootService.of({ install, restart, withStopped, uninstall, status }),
    assertStoppedForMaintenance: checkStoppedForMaintenance(true),
    assertStoppedForRecovery: checkStoppedForMaintenance(false),
  };
});

export const layer = (input: {
  readonly baseDir: string;
  readonly logsDir: string;
  readonly cliVersion: string;
  readonly host?: BootServiceHost;
}) => Layer.effect(BootService, make(input));
