import * as NodeUtil from "node:util";

import { applyBrandEnvironment, CLI_NAME, PRODUCT_NAME } from "@t3tools/shared/brand";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { CliError, Command, Flag, GlobalFlag, Prompt } from "effect/cli";
import { FetchHttpClient } from "effect/http";

import packageJson from "../../package.json" with { type: "json" };
import * as SecretStoreAdmission from "../auth/SecretStoreAdmission.ts";
import * as BootService from "../cloud/bootService.ts";
import { localServiceDefaults, upsertServiceEnv } from "../cloud/serviceEnv.ts";
import { probeUntouchedSecretStore } from "../auth/secretStoreQuickProbe.ts";
import {
  SERVICE_PENDING_LAYOUT_MESSAGE,
  serviceLayoutMessage,
} from "../cloud/serviceLayoutAdmission.ts";
import * as ServiceProtection from "../cloud/serviceProtection.ts";
import { compareExactServiceVersions, SERVICE_ENV_FILE } from "../cloud/serviceProtocol.ts";
import { ServiceUpdateFenceReadError } from "../cloud/serviceUpdateFence.ts";
import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import { Launcher } from "../serviceLauncher.ts";
import { projectLocationFlags, resolveCliAuthConfig, resolveCliLocationConfig } from "./config.ts";
import { hostShellWord, resolveEntryPath, resolveHostCliHint } from "./invocation.ts";

const reportServiceAdmission = <A, E, R>(operation: Effect.Effect<A, E, R>) =>
  operation.pipe(
    Effect.catchIf(SecretStoreAdmission.isSecretStoreAdmissionError, (error) =>
      Effect.gen(function* () {
        const platform = yield* HostProcess.Platform;
        return yield* new BootService.BootServiceAdmissionError({
          reason:
            error.cause instanceof ServiceUpdateFenceReadError
              ? error.cause.message
              : serviceLayoutMessage(
                  error.reason,
                  hostShellWord(platform, error.launcherBaseDir ?? error.baseDir),
                ),
        });
      }),
    ),
  );

export const layer = (config: ServerConfig.ServerConfig["Service"]) =>
  BootService.layer({
    baseDir: config.baseDir,
    logsDir: config.logsDir,
    cliVersion: packageJson.version,
  }).pipe(Layer.provide(ProcessRunner.layer), Layer.provide(FetchHttpClient.layer));

export type ServiceReconcileResult =
  | {
      readonly changed: false;
      readonly status: BootService.BootServiceStatus;
    }
  | {
      readonly changed: true;
      readonly previouslyInstalled: boolean;
      readonly plan: BootService.BootServicePlan;
    };

const readServiceEnvRaw = Effect.fn("cli.service.read_env_raw")(function* (baseDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = (yield* Path.Path).join(baseDir, SERVICE_ENV_FILE);
  const contents = (yield* fs.exists(path)) ? yield* fs.readFileString(path) : "";
  const entries = Object.entries(applyBrandEnvironment(NodeUtil.parseEnv(contents))).flatMap(
    ([key, value]) => (value === undefined ? [] : [[key, value] as const]),
  );
  return { path, contents, entries: Object.fromEntries(entries) };
});

/** `service.env` under `baseDir`, parsed as the service launcher parses it. */
export const readServiceEnv = Effect.fn("cli.service.read_env")(function* (baseDir: string) {
  const derivedPaths = yield* ServerConfig.deriveServerPaths(baseDir, undefined);
  const read = readServiceEnvRaw(baseDir);
  return yield* SecretStoreAdmission.withManagedHomeAdmission(
    {
      baseDir,
      stateDir: derivedPaths.stateDir,
      mode: "shared",
      busyTimeoutMs: 250,
      createIfMissing: false,
      onAbsent: read,
      onLockMissing: read,
    },
    () => read,
  );
});

const updateServiceEnv = Effect.fn("cli.service.update_env")(function* (
  baseDir: string,
  selectEntries: (
    entries: Readonly<Record<string, string>>,
  ) => Readonly<Record<string, string | undefined>> | undefined,
) {
  const fs = yield* FileSystem.FileSystem;
  const derivedPaths = yield* ServerConfig.deriveServerPaths(baseDir, undefined);
  return yield* SecretStoreAdmission.withManagedHomeAdmission(
    {
      baseDir,
      stateDir: derivedPaths.stateDir,
      mode: "shared",
      busyTimeoutMs: 250,
      createIfMissing: true,
      bootstrapRuntimeStatePath: derivedPaths.serverRuntimeStatePath,
    },
    () =>
      Effect.gen(function* () {
        const current = yield* readServiceEnvRaw(baseDir);
        const entries = selectEntries(current.entries);
        if (entries !== undefined) {
          const next = upsertServiceEnv(current.contents, entries);
          if (next !== current.contents) {
            yield* fs.makeDirectory(baseDir, { recursive: true });
            yield* fs.writeFileString(current.path, next);
          }
        }
        return { previousEntries: current.entries };
      }),
  );
});

export const writeServiceEnv = Effect.fn("cli.service.write_env")(function* (
  baseDir: string,
  entries: Readonly<Record<string, string | undefined>>,
) {
  return yield* updateServiceEnv(baseDir, () => entries);
});

export const reconcileService = Effect.fn("cli.service.reconcile")(function* (options?: {
  readonly allowDowngrade?: boolean;
  readonly start?: boolean;
}) {
  const { baseDir, stateDir } = yield* ServerConfig.ServerConfig;
  const service = yield* BootService.BootService;
  const status = yield* service.status;
  // Before the downgrade check, which reads this home's state, not the service's.
  if (status.otherBaseDir !== undefined) {
    return yield* new BootService.BootServiceOtherBaseDirError({
      installedBaseDir: status.otherBaseDir,
      baseDir,
    });
  }
  if (status.installed && status.current) {
    return { changed: false, status } satisfies ServiceReconcileResult;
  }
  if (
    status.supported &&
    !status.installed &&
    probeUntouchedSecretStore(stateDir, baseDir) !== undefined
  ) {
    // A new service listens on this machine only, until `t3 up` opens the local network.
    yield* updateServiceEnv(baseDir, localServiceDefaults);
  }
  if (
    status.installedVersion !== undefined &&
    options?.allowDowngrade !== true &&
    compareExactServiceVersions(packageJson.version, status.installedVersion) < 0
  ) {
    return yield* new BootService.BootServiceDowngradeRefusedError({
      installedVersion: status.installedVersion,
      targetVersion: packageJson.version,
    });
  }
  const plan = yield* service.install(options);
  return {
    changed: true,
    previouslyInstalled: status.installed,
    plan,
  } satisfies ServiceReconcileResult;
});

export function formatServiceChange(
  result: Extract<ServiceReconcileResult, { readonly changed: true }>,
): string {
  if (result.plan.handedOff === true) {
    return `Service update to ${CLI_NAME}@${packageJson.version} queued. This session will disconnect.\nLog: ${result.plan.logPath}`;
  }
  return `Service ${result.previouslyInstalled ? "updated" : "installed"} · ${CLI_NAME}@${packageJson.version}\nLog: ${result.plan.logPath}`;
}

const MEMORY_CONTROLLER_DISABLED =
  "the kernel's memory cgroup controller is disabled. Add `cgroup_enable=memory` to the kernel command line and reboot.";

function formatProtection(
  protection: ServiceProtection.ServiceProtectionState | undefined,
): ReadonlyArray<string> {
  if (protection === undefined) return [];
  return [
    !protection.memoryControllerAvailable
      ? `  Memory protection: unavailable, ${MEMORY_CONTROLLER_DISABLED}`
      : protection.unprotected === undefined
        ? `  Memory protection: on${protection.setByProtect ? ` (${CLI_NAME} service protect)` : ""}`
        : `  Memory protection: off, ${protection.unprotected} grants none. Run \`${CLI_NAME} service protect\`.`,
    ...(protection.oomScoreAdj === undefined ? [] : [`  OOM score: ${protection.oomScoreAdj}`]),
  ];
}

function formatServiceStatus(
  status: BootService.BootServiceStatus,
  cliVersion: string,
  commands: { readonly install: string; readonly restart: string; readonly update: string },
  protection?: ServiceProtection.ServiceProtectionState,
): string {
  if (!status.supported) {
    return `${PRODUCT_NAME} service\n  Status: unavailable on this machine\n  Supported on: Linux with systemd, macOS with launchd, Windows with Task Scheduler`;
  }
  if (!status.installed) {
    return `${PRODUCT_NAME} service\n  Status: not installed\n  Next: Run \`${commands.install}\`.`;
  }
  if (status.otherBaseDir !== undefined) {
    return [
      `${PRODUCT_NAME} service`,
      "  Status: installed for another T3 home",
      `  Base dir: ${status.otherBaseDir}`,
      `  Next: Pass \`${BootService.formatBootServiceBaseDirOption(status.otherBaseDir)}\` to manage it.`,
    ].join("\n");
  }
  const installedVersion = status.installedVersion ?? cliVersion;
  const problems = (status.problems ?? []).map(
    (problem) => `  [${problem}] ${BootService.formatBootServiceProblem(problem, commands)}`,
  );
  if (
    !status.current &&
    status.installedVersion !== undefined &&
    compareExactServiceVersions(status.installedVersion, cliVersion) > 0
  ) {
    return [
      `${PRODUCT_NAME} service`,
      `  Status: installed · ${CLI_NAME}@${installedVersion} (newer than this ${CLI_NAME}@${cliVersion} CLI)`,
      `  Unit: ${status.unitPath}`,
      `  Logs: ${status.logPath}`,
      ...formatProtection(protection),
      ...problems,
      `  Next: Run \`${commands.update}\` to match it, or pass \`--allow-downgrade\` to \`${commands.install}\` explicitly.`,
    ].join("\n");
  }
  return [
    `${PRODUCT_NAME} service`,
    `  Status: ${status.current ? `installed · t3@${installedVersion}` : "needs an update or repair"}`,
    `  Unit: ${status.unitPath}`,
    `  Logs: ${status.logPath}`,
    ...formatProtection(protection),
    ...problems,
    ...(status.current ? [] : [`  Next: Run \`${commands.install}\` to repair it.`]),
  ].join("\n");
}

function formatServiceMaintenance(
  status: BootService.BootServiceStatus,
  commands: { readonly restart: string; readonly launcher: string; readonly abandon?: string },
  baseDirArgument: string,
): ReadonlyArray<string> {
  if (status.maintenanceReason === undefined && status.pendingUpdateBaseDir === undefined)
    return [];
  if (
    status.maintenanceMessage !== undefined ||
    status.maintenanceReason === "secret-store-maintenance"
  ) {
    return [
      `  ${status.maintenanceMessage ?? SERVICE_PENDING_LAYOUT_MESSAGE}`,
      `  Logs: ${status.logPath}`,
    ];
  }
  if (
    status.maintenanceReason === "restore_journal" ||
    status.maintenanceReason === "update-fence-unreadable"
  ) {
    return [
      `  ${serviceLayoutMessage(status.maintenanceReason, baseDirArgument, status.maintenancePath)}`,
      `  Logs: ${status.logPath}`,
    ];
  }
  const managed =
    status.maintenanceManaged ?? (status.installed && status.otherBaseDir === undefined);
  const next = managed ? commands.restart : commands.launcher;
  const reason = status.maintenanceReason;
  const heading = [
    reason === undefined
      ? "  Status: service update in progress"
      : `  Status: parked for maintenance (${reason})`,
    `  Logs: ${status.logPath}`,
  ];
  const snapshotCommand =
    status.acceptUnprovedSnapshot && commands.abandon !== undefined
      ? `verify the snapshot belongs to this database, stop the launcher, and run \`${commands.abandon} --accept-unproved-snapshot\`.`
      : undefined;
  if (status.restorePending && snapshotCommand !== undefined) {
    return [...heading, `  To finish the interrupted restore, ${snapshotCommand}`];
  }
  const recovery = (() => {
    switch (reason) {
      case "fallback-preflight-blocked":
        return "Repair the previous runtime so it can read the database.";
      case "candidate-preflight-blocked":
      case "candidate-runtime-changed":
        return "Repair the staged runtime, or abandon the update.";
      case "state-dir-owned":
      case "home-owned":
        return `Stop the other ${PRODUCT_NAME} server for this database.`;
      case "selection-unreadable":
        return "Restore a valid runtime/service-state.json from the service installation or a backup.";
      case "child-exit-79":
      case "layout_recovery":
        return "Read the log and finish the maintenance it names.";
      case "snapshot-unproved":
        if (status.restorePending)
          return "Check the snapshot and the previous runtime before retrying the restore.";
        return status.acceptUnprovedSnapshot
          ? "The previous runtime could read the snapshot but refused the live database."
          : "Inspect the update snapshot or use the abandon command below.";
      case "rollback-interrupted":
        return "Finish the interrupted restore.";
      default:
        return "Resolve the condition in the log.";
    }
  })();
  return [
    ...heading,
    ...(reason === "waiting-disk-space"
      ? [
          "  Next: Free disk space on the home and database volumes. The launcher retries automatically.",
        ]
      : reason === undefined
        ? [
            `  Next: Wait for the update, or run \`${next}\` to resume it if the launcher is stopped.`,
          ]
        : [`  Next: ${recovery} Then run \`${next}\`.`]),
    ...(snapshotCommand !== undefined
      ? [`  To replace the live database, ${snapshotCommand}`]
      : commands.abandon !== undefined && !status.restorePending
        ? [`  To give up the update, stop its launcher and run \`${commands.abandon}\`.`]
        : []),
  ];
}

export const serviceMaintenanceLines = Effect.fn("cli.service.maintenance_lines")(function* (
  status: BootService.BootServiceStatus,
  baseDir: string,
) {
  if (status.maintenanceReason === undefined && status.pendingUpdateBaseDir === undefined)
    return [];
  const home = status.pendingUpdateBaseDir ?? baseDir;
  const launcherBase = Option.some(home);
  return formatServiceMaintenance(
    status,
    {
      restart: yield* resolveHostCliHint("service restart", launcherBase),
      launcher: yield* resolveHostCliHint("__service-launcher", launcherBase),
      ...(status.pendingUpdateBaseDir === undefined
        ? {}
        : {
            abandon: yield* resolveHostCliHint("service abandon-update", launcherBase),
          }),
    },
    hostShellWord(yield* HostProcess.Platform, home),
  );
});

const runServiceCommand = Effect.fn("cli.service.run")(function* <A, E, R>(
  flags: { readonly baseDir: Parameters<typeof resolveCliAuthConfig>[0]["baseDir"] },
  run: Effect.Effect<A, E, R>,
  options?: { readonly locationOnly?: boolean },
) {
  const logLevel = yield* GlobalFlag.LogLevel;
  const config =
    options?.locationOnly === true
      ? yield* resolveCliLocationConfig(flags, logLevel)
      : yield* reportServiceAdmission(resolveCliAuthConfig(flags, logLevel));
  return yield* run.pipe(Effect.provide(Layer.merge(layer(config), ServerConfig.layer(config))));
});

const serviceReconcileFlags = {
  ...projectLocationFlags,
  allowDowngrade: Flag.Boolean("allow-downgrade").pipe(
    Flag.withDescription("Allow replacing a newer installed service with this older CLI version."),
    Flag.withDefault(false),
  ),
};

const serviceInstallCommand = Command.make("install", serviceReconcileFlags).pipe(
  Command.withDescription(
    `Install ${PRODUCT_NAME} as a background service for this user. \`${CLI_NAME} up\` also chooses how your other devices reach it.`,
  ),
  Command.withHandler((flags) =>
    runServiceCommand(
      flags,
      Effect.gen(function* () {
        const result = yield* reportServiceAdmission(
          reconcileService({ allowDowngrade: flags.allowDowngrade }),
        );
        if (!result.changed) {
          yield* Console.log(
            `${PRODUCT_NAME} service is already installed with ${CLI_NAME}@${packageJson.version} (${yield* resolveEntryPath}).`,
          );
          return;
        }
        yield* Console.log(formatServiceChange(result));
        if (!result.previouslyInstalled) {
          const upCommand = yield* resolveHostCliHint("up", flags.baseDir);
          yield* Console.log(`Run \`${upCommand}\` to choose how your other devices reach it.`);
        }
      }),
      { locationOnly: true },
    ),
  ),
);

const serviceUpdateCommand = Command.make("update", serviceReconcileFlags).pipe(
  Command.withDescription(`Deprecated. Run \`${CLI_NAME} update\` to move to a newer release.`),
  Command.unlisted,
  Command.withHandler((flags) =>
    runServiceCommand(
      flags,
      Effect.gen(function* () {
        yield* Console.log(
          `\`${CLI_NAME} service update\` is deprecated: run \`${CLI_NAME} update\` to move to a newer release, or \`${CLI_NAME} service install\` to repair the service. Repairing now.`,
        );
        const result = yield* reportServiceAdmission(
          reconcileService({ allowDowngrade: flags.allowDowngrade }),
        );
        if (!result.changed) {
          yield* Console.log(
            `${PRODUCT_NAME} service is already using ${CLI_NAME}@${packageJson.version} (${yield* resolveEntryPath}).`,
          );
          return;
        }
        yield* Console.log(formatServiceChange(result));
      }),
      { locationOnly: true },
    ),
  ),
);

const serviceRestartCommand = Command.make("restart", projectLocationFlags).pipe(
  Command.withDescription(
    `Restart the background service. Picks up a version installed by \`${CLI_NAME} update\` that was not restarted at the time.`,
  ),
  Command.withHandler((flags) =>
    runServiceCommand(
      flags,
      Effect.gen(function* () {
        const service = yield* BootService.BootService;
        const status = yield* service.status;
        const outcome = yield* service.restart;
        const onVersion =
          status.installedVersion === undefined ? "" : ` on ${CLI_NAME}@${status.installedVersion}`;
        yield* Console.log(
          outcome === "restarted"
            ? `Restarted the ${PRODUCT_NAME} service${onVersion}.`
            : outcome === "queued"
              ? `Queued a restart of the ${PRODUCT_NAME} service${onVersion}. This session runs inside the service and disconnects when it goes down.\nLogs: ${status.logPath}`
              : status.otherBaseDir !== undefined
                ? `The ${PRODUCT_NAME} service serves ${status.otherBaseDir}, so it was not restarted. Pass \`${BootService.formatBootServiceBaseDirOption(status.otherBaseDir)}\` to restart it.`
                : `${PRODUCT_NAME} service is not installed.`,
        );
      }),
      { locationOnly: true },
    ),
  ),
);

const serviceAbandonUpdateCommand = Command.make("abandon-update", {
  ...projectLocationFlags,
  acceptUnprovedSnapshot: Flag.Boolean("accept-unproved-snapshot").pipe(
    Flag.withDescription(
      "Use a snapshot you have verified for this database to finish an interrupted restore or replace an unreadable live database.",
    ),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription("Give up a pending update while its launcher is stopped."),
  Command.withHandler(
    Effect.fn("cli.service.abandon_update")(function* (flags) {
      const userError = (reason: string) =>
        new CliError.UserError({ cause: reason, userMessage: reason });
      if (Option.isNone(flags.baseDir)) {
        return yield* userError("Pass --base-dir explicitly to abandon a service update.");
      }
      const config = yield* resolveCliLocationConfig(flags, yield* GlobalFlag.LogLevel);
      const result = yield* Effect.tryPromise({
        try: () =>
          Launcher.abandonStoppedUpdate(config.baseDir, {
            acceptUnprovedSnapshot: flags.acceptUnprovedSnapshot,
          }),
        catch: (cause) => userError(cause instanceof Error ? cause.message : String(cause)),
      });
      yield* Console.log(
        result === "abandoned"
          ? "Abandoned the service update. The previous runtime is selected and any update snapshot was kept."
          : "This T3 home has no pending service update.",
      );
    }),
  ),
);

const serviceUninstallCommand = Command.make("uninstall", projectLocationFlags).pipe(
  Command.withDescription(`Stop and remove the ${PRODUCT_NAME} background service.`),
  Command.withHandler((flags) =>
    runServiceCommand(
      flags,
      Effect.gen(function* () {
        const service = yield* BootService.BootService;
        // An unreadable unit stays removable; only a unit known to serve another home is kept.
        const otherBaseDir = yield* service.status.pipe(
          Effect.map((status) => status.otherBaseDir),
          Effect.orElseSucceed(() => undefined),
        );
        if (otherBaseDir !== undefined) {
          yield* Console.log(
            `The ${PRODUCT_NAME} service serves ${otherBaseDir}, so it was not removed. Pass \`${BootService.formatBootServiceBaseDirOption(otherBaseDir)}\` to remove it.`,
          );
          return;
        }
        const removed = yield* service.uninstall;
        yield* Console.log(
          removed
            ? `Removed the ${PRODUCT_NAME} service.`
            : `${PRODUCT_NAME} service is not installed.`,
        );
      }),
      { locationOnly: true },
    ),
  ),
);

const serviceStatusCommand = Command.make("status", projectLocationFlags).pipe(
  Command.withDescription(`Show whether the ${PRODUCT_NAME} background service is installed.`),
  Command.withHandler((flags) =>
    runServiceCommand(
      flags,
      Effect.gen(function* () {
        const service = yield* BootService.BootService;
        const path = yield* Path.Path;
        const status = yield* service.status;
        const { baseDir } = yield* ServerConfig.ServerConfig;
        const maintenance = yield* serviceMaintenanceLines(status, baseDir);
        if (maintenance.length > 0) {
          yield* Console.log([`${PRODUCT_NAME} service`, ...maintenance].join("\n"));
          return;
        }
        const protection =
          status.installed && (yield* HostProcess.Platform) === "linux"
            ? yield* ServiceProtection.readProtection(
                path.dirname(status.unitPath),
                path.basename(status.unitPath),
              ).pipe(Effect.provide(ProcessRunner.layer))
            : undefined;
        const commands = {
          install: yield* resolveHostCliHint("service install", flags.baseDir),
          restart: yield* resolveHostCliHint("service restart", flags.baseDir),
          update: yield* resolveHostCliHint("update", flags.baseDir, [
            status.installedVersion ?? packageJson.version,
          ]),
        };
        yield* Console.log(formatServiceStatus(status, packageJson.version, commands, protection));
      }),
      { locationOnly: true },
    ),
  ),
);

const formatDropIns = (dropIns: ReadonlyArray<ServiceProtection.DropIn>) =>
  dropIns.map(
    ({ path, contents }) => `  ${path}: ${contents.trimEnd().split("\n").slice(1).join(" ")}`,
  );

const confirm = (yes: boolean, message: string) =>
  yes ? Effect.succeed(true) : Prompt.run(Prompt.Confirm({ message, initial: false }));

const serviceProtectCommand = Command.make("protect", {
  ...projectLocationFlags,
  undo: Flag.Boolean("undo").pipe(
    Flag.withDescription("Remove the protection this command set up."),
    Flag.withDefault(false),
  ),
  yes: Flag.Boolean("yes").pipe(
    Flag.withDescription("Answer yes to every question, including SSH and Tailscale."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    `Protect the ${PRODUCT_NAME} server from agents under memory pressure (Linux with systemd). Asks for sudo.`,
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const unsupported = "Service protection needs Linux with systemd.";
      if ((yield* HostProcess.Platform) !== "linux") return yield* Console.log(unsupported);
      // Before resolving config, which creates T3 directories that root would then own.
      if ((yield* HostProcess.UserId) === 0) {
        return yield* Console.log(
          `Run \`${CLI_NAME} service protect\` as the user that runs ${PRODUCT_NAME}, without sudo. It asks for sudo when it needs root.`,
        );
      }
      return yield* runServiceCommand(
        flags,
        Effect.gen(function* () {
          const uid = yield* HostProcess.UserId;
          const remote = yield* ServiceProtection.detectRemoteAccessUnits;
          const { unitPath } = yield* (yield* BootService.BootService).status;
          if (uid === undefined || remote === undefined || unitPath === "") {
            return yield* Console.log(unsupported);
          }
          const path = yield* Path.Path;
          const userUnitDir = path.dirname(unitPath);
          const serviceUnit = path.basename(unitPath);

          if (flags.undo) {
            const installed = yield* ServiceProtection.installedProtection(
              ServiceProtection.protectionPlan({
                uid,
                userUnitDir,
                serviceUnit,
                remoteAccessUnits: ServiceProtection.REMOTE_ACCESS_UNITS,
              }),
            );
            if (installed === undefined) {
              return yield* Console.log(`${PRODUCT_NAME} service protection is not set up.`);
            }
            yield* Console.log(
              [
                "Removes:",
                ...[...installed.system, ...installed.user, installed.managerDefaults].map(
                  ({ path, shared }) =>
                    `  ${path}${shared === true ? " (kept while another user is protected)" : ""}`,
                ),
              ].join("\n"),
            );
            if (!(yield* confirm(flags.yes, `Remove ${PRODUCT_NAME} service protection?`))) return;
            yield* ServiceProtection.removeProtection(installed);
            return yield* Console.log(
              `Removed ${PRODUCT_NAME} service protection. The server's OOM score returns to normal after \`${CLI_NAME} service restart\`.`,
            );
          }

          yield* Console.log(
            [
              `Keeps ${PRODUCT_NAME} running when agents fill this machine's memory:`,
              `  - reserves memory for the ${PRODUCT_NAME} server, so the kernel takes memory from agents first`,
              "  - makes the out-of-memory killer pick agents before the server",
              `It adds systemd drop-in files and changes nothing else. Undo with \`${CLI_NAME} service protect --undo\`.`,
            ].join("\n"),
          );
          const names = remote.map((unit) => unit.replace(/\.service$/, "")).join(" and ");
          const protectRemote =
            remote.length > 0 &&
            (yield* confirm(
              flags.yes,
              `Also protect ${names} so you can still reach this machine under memory pressure?`,
            ));
          const plan = ServiceProtection.protectionPlan({
            uid,
            userUnitDir,
            serviceUnit,
            remoteAccessUnits: protectRemote ? remote : [],
          });
          yield* Console.log(
            [
              "Drop-ins it writes, as root through sudo:",
              ...formatDropIns(plan.system),
              "As you:",
              ...formatDropIns([plan.managerDefaults, ...plan.user]),
            ].join("\n"),
          );
          const memoryController = yield* ServiceProtection.memoryControllerAvailable;
          if (!memoryController) {
            yield* Console.log(`Only the OOM scores can apply: ${MEMORY_CONTROLLER_DISABLED}`);
          }
          if (!(yield* confirm(flags.yes, "Apply these settings?"))) return;
          yield* ServiceProtection.applyProtection(plan);
          yield* Console.log(
            memoryController
              ? `Protected ${PRODUCT_NAME}. Memory protection applies now; the server takes its OOM score after \`${CLI_NAME} service restart\`. Undo with \`${CLI_NAME} service protect --undo\`.`
              : `Protected ${PRODUCT_NAME}'s OOM score; the server takes it after \`${CLI_NAME} service restart\`. Memory protection applies once the kernel's memory controller is enabled. Undo with \`${CLI_NAME} service protect --undo\`.`,
          );
        }).pipe(Effect.provide(ProcessRunner.layer)),
        { locationOnly: flags.undo },
      );
    }),
  ),
);

export const serviceCommand = Command.make("service").pipe(
  Command.withDescription(`Manage the ${PRODUCT_NAME} background service.`),
  Command.withSubcommands([
    serviceInstallCommand,
    serviceRestartCommand,
    serviceAbandonUpdateCommand,
    serviceUninstallCommand,
    serviceStatusCommand,
    serviceProtectCommand,
    serviceUpdateCommand,
  ]),
);
