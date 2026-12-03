import { DATABASE_COMPACTION_RECOMMENDED_BYTES } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { Command, Flag, GlobalFlag, Prompt } from "effect/cli";
import * as CliError from "effect/cli/CliError";

import * as SecretStoreAdmission from "../auth/SecretStoreAdmission.ts";
import { classifySecretStoreLayout } from "../auth/secretStoreLayout.ts";
import * as BootService from "../cloud/bootService.ts";
import * as DatabaseMaintenance from "../persistence/DatabaseMaintenance.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerOwnership from "../serverOwnership.ts";
import { isProcessAlive, readPersistedServerRuntimeState } from "../serverRuntimeState.ts";
import { projectLocationFlags, resolveCliLocationConfig } from "./config.ts";
import * as CliService from "./service.ts";

const formatBytes = (bytes: number) =>
  bytes >= 1024 ** 3
    ? `${(bytes / 1024 ** 3).toFixed(2)} GiB`
    : bytes >= 1024 ** 2
      ? `${(bytes / 1024 ** 2).toFixed(1)} MiB`
      : `${Math.ceil(bytes / 1024)} KiB`;

const formatElapsed = (nanos: bigint) => {
  const seconds = Number(nanos / 1_000_000_000n);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
};

const COMPACT_STEP_LABELS: Record<DatabaseMaintenance.DatabaseCompactStep, string> = {
  "prune-events": "Removing superseded events",
  vacuum: "Rewriting the database file",
  "rebuild-search": "Rebuilding the search index",
  checkpoint: "Flushing the write-ahead log",
};

const explicitNonBlankBaseDir = (value: Option.Option<string>): Option.Option<string> =>
  Option.filter(value, (raw) => raw.trim().length > 0);

const explicitBaseRequiredError = () =>
  new CliError.UserError({
    cause: "Missing explicit --base-dir for doctor repair.",
    userMessage:
      "Refusing to repair without an explicit --base-dir. Pass --base-dir <path> to run `t3 doctor --fix`.",
  });

const provideDefaultProcessRunner = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.serviceOption(ProcessRunner.ProcessRunner).pipe(
    Effect.flatMap((existing) =>
      Option.isSome(existing)
        ? effect.pipe(Effect.provideService(ProcessRunner.ProcessRunner, existing.value))
        : effect.pipe(Effect.provide(ProcessRunner.layer)),
    ),
  );

// Acquire maintenance owner (lock + legacy PID + older-service check respecting verified stopped witness).
const lockServerHome = Effect.fn("runDoctor.lockServerHome")(function* (paths: {
  readonly dbPath: string;
  readonly serverRuntimeStatePath: string;
}) {
  yield* ServerOwnership.acquireMaintenanceOwnership(paths.serverRuntimeStatePath).pipe(
    provideDefaultProcessRunner,
    Effect.catchTags({
      ServerAlreadyRunningError: Effect.fn("runDoctor.nameServerHolder")(function* (cause) {
        const owner = yield* readPersistedServerRuntimeState(paths.serverRuntimeStatePath).pipe(
          Effect.map(Option.filter((state) => isProcessAlive(state.pid))),
          Effect.orElseSucceed(() => Option.none()),
        );
        return yield* new DatabaseMaintenance.DatabaseInUseError({
          path: paths.dbPath,
          cause,
          ...(Option.isSome(owner) && {
            pid: owner.value.pid,
            serviceManaged: owner.value.serviceManaged === true,
          }),
        });
      }),
    }),
  );
});

type DatabaseInspectResult = Effect.Success<
  ReturnType<DatabaseMaintenance.DatabaseMaintenance["Service"]["inspect"]>
>;

const computeRepairs = (status: DatabaseInspectResult) => {
  const legacyRecords = status.legacyOnlyRecords;
  return [
    ...(status.incrementalVacuumEnabled && status.reclaimableBytes === 0
      ? []
      : [
          {
            id: "database" as const,
            title: "Reclaim database space",
            description: `${
              status.incrementalVacuumEnabled
                ? "Returns unused space to disk."
                : "Returns unused space to disk and turns on automatic shrinking."
            }\n  Rewrites the whole ${formatBytes(status.databaseBytes)} database, which can take more than an hour on a large database or slow disk.\n  Pauses the background service, if installed, while it runs and may need temporary disk space.`,
            recommended:
              !status.incrementalVacuumEnabled ||
              status.reclaimableBytes >= DATABASE_COMPACTION_RECOMMENDED_BYTES,
          },
        ]),
    ...(status.legacyDatabaseBytes === null ||
    legacyRecords === null ||
    legacyRecords.projects > 0 ||
    legacyRecords.threads > 0
      ? []
      : [
          {
            id: "legacy" as const,
            title: "Delete the database from before 0.1.0",
            description: `Frees ${formatBytes(status.legacyDatabaseBytes)}.\n  Warning: after this, a T3 Code version before 0.1.0 starts with no threads or settings, so you can no longer roll back.`,
            recommended: false,
          },
        ]),
  ];
};

export const runDoctor = Effect.fn("runDoctor")(function* (
  paths: {
    readonly baseDir?: string;
    readonly stateDir?: string;
    readonly dbPath: string;
    readonly serverRuntimeStatePath: string;
  },
  options: {
    readonly fix: boolean;
    readonly dryRun: boolean;
    readonly interactive?: boolean;
    readonly explicitBaseDir?: boolean;
  },
) {
  const path = yield* Path.Path;
  const explicitBase = options.explicitBaseDir ?? true;
  if (options.fix && !options.dryRun && !explicitBase) {
    return yield* explicitBaseRequiredError();
  }
  const databasePath = paths.dbPath;
  const stateDir = paths.stateDir ?? path.dirname(paths.serverRuntimeStatePath);
  const baseDir = paths.baseDir ?? path.dirname(stateDir);
  const maintenance = yield* DatabaseMaintenance.DatabaseMaintenance;
  const stateDirStatus = SecretStoreAdmission.probeStateDirectoryStatus(stateDir);
  if (stateDirStatus === "absent") {
    return yield* new DatabaseMaintenance.DatabaseMissingError({ path: databasePath });
  }
  if (stateDirStatus === "not_directory") {
    return yield* new SecretStoreAdmission.SecretStoreAdmissionError({
      reason: "unsafe_layout",
      baseDir,
      stateDir,
    });
  }
  if (stateDirStatus === "error") {
    return yield* new SecretStoreAdmission.SecretStoreAdmissionError({
      reason: "lock_io",
      baseDir,
      stateDir,
    });
  }

  if (classifySecretStoreLayout(stateDir, baseDir).status !== "legacy") {
    const { statusSecretStore } = yield* Effect.promise(
      () => import("../auth/SecretStoreMigration.ts"),
    );
    const { renderSecretStoreStatus } = yield* Effect.promise(() => import("./secretsStore.ts"));
    const platform = yield* HostProcess.Platform;
    const architecture = yield* HostProcess.Architecture;
    yield* renderSecretStoreStatus(
      yield* Effect.promise(() => statusSecretStore({ baseDir, stateDir, platform, architecture })),
      baseDir,
    );
  }
  const canCreateLock = explicitBase && !options.dryRun;
  // Short shared inspection scope closes completely before prompting or stopping the service.
  const inspected = yield* Effect.scoped(
    Effect.gen(function* () {
      yield* SecretStoreAdmission.acquireLayoutAdmission({
        baseDir,
        stateDir,
        mode: "shared",
        busyTimeoutMs: 250,
        createIfMissing: canCreateLock,
      });
      return yield* maintenance.inspect(databasePath);
    }),
  ).pipe(
    Effect.asSome,
    Effect.catchIf(
      (error) =>
        !canCreateLock &&
        SecretStoreAdmission.isSecretStoreAdmissionError(error) &&
        error.reason === "lock_missing",
      () =>
        SecretStoreAdmission.checkStableLayoutReadOnly(baseDir, stateDir).pipe(
          Effect.as(Option.none<DatabaseInspectResult>()),
        ),
    ),
  );

  if (Option.isNone(inspected)) {
    yield* Console.log(
      options.dryRun
        ? `Cannot inspect this T3 home without initializing its coordination lock. Run \`t3 doctor --base-dir ${baseDir}\` without \`--dry-run\` (or start T3 Code) to initialize it first.\n\nDry run: nothing changed.`
        : `Cannot inspect this T3 home without initializing its coordination lock. Pass --base-dir ${baseDir} to inspect or repair it (for example, \`t3 doctor --base-dir ${baseDir}\` or \`t3 doctor --fix --base-dir ${baseDir}\`).`,
    );
    return;
  }

  const status = inspected.value;
  yield* Console.log(
    `Database: ${formatBytes(status.databaseBytes)}, ${formatBytes(status.reclaimableBytes)} reclaimable.`,
  );
  const legacyRecords = status.legacyOnlyRecords;
  if (status.legacyDatabaseBytes !== null) {
    yield* Console.log(
      `Database from before 0.1.0: ${formatBytes(status.legacyDatabaseBytes)}, kept for rolling back.`,
    );
    if (legacyRecords === null) {
      yield* Console.log(
        "  Could not check for missing projects or threads. Keep the old database.",
      );
    } else if (legacyRecords.projects > 0 || legacyRecords.threads > 0) {
      yield* Console.log(
        `  The current database is missing legacy records. Projects missing: ${legacyRecords.projects}. Threads missing: ${legacyRecords.threads}. Keep the old database for recovery.`,
      );
    }
  }
  const repairs = computeRepairs(status);
  if (repairs.length === 0) {
    yield* Console.log("Nothing to repair.");
    return;
  }
  for (const repair of repairs) {
    yield* Console.log(
      `\n${repair.title}${repair.recommended ? " (recommended)" : ""}\n  ${repair.description}`,
    );
  }
  if (options.dryRun) {
    yield* Console.log("\nDry run: nothing changed.");
    return;
  }
  if (!explicitBase) {
    yield* Console.log(
      `\nPass --base-dir ${baseDir} to run repairs (for example, \`t3 doctor --base-dir ${baseDir}\` or \`t3 doctor --fix --base-dir ${baseDir}\`).`,
    );
    return;
  }
  const interactive = options.interactive ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  if (!options.fix && !interactive) {
    yield* Console.log(
      "\nRun in a terminal to choose repairs, or pass --fix for the recommended ones.",
    );
    return;
  }
  const selected = options.fix
    ? repairs.filter((repair) => repair.recommended).map((repair) => repair.id)
    : yield* Prompt.run(
        Prompt.MultiSelect({
          message: "Choose repairs to run",
          choices: repairs.map((repair) => ({
            title: repair.title + (repair.recommended ? " (recommended)" : ""),
            value: repair.id,
            selected: repair.recommended,
          })),
        }),
      ).pipe(Effect.catchTags({ QuitError: () => Effect.succeed([]) }));
  if (selected.length === 0) {
    yield* Console.log(
      options.fix
        ? "No recommended repairs; nothing changed."
        : "No repairs selected; nothing changed.",
    );
    return;
  }

  const service = yield* BootService.BootService;
  if (selected.includes("database")) {
    yield* Console.log("\nReclaiming database space. Each step is shown as it starts.");
  }
  const startedAt = yield* Clock.monotonicTimeNanos;
  const reportStep = (step: DatabaseMaintenance.DatabaseCompactStep) =>
    Clock.monotonicTimeNanos.pipe(
      Effect.flatMap((now) =>
        Console.log(`  [${formatElapsed(now - startedAt)}] ${COMPACT_STEP_LABELS[step]}`),
      ),
    );
  // Apply both chosen repairs inside one stopped service operation under owner -> exclusive layout,
  // releasing both locks before withStopped restarts the service.
  yield* service.withStopped(
    Effect.scoped(
      Effect.gen(function* () {
        yield* lockServerHome(paths);
        yield* SecretStoreAdmission.acquireLayoutAdmission({
          baseDir,
          stateDir,
          mode: "exclusive",
          busyTimeoutMs: 250,
          createIfMissing: true,
        });
        const rechecked = yield* maintenance.inspect(databasePath);
        const eligibleIds = new Set(computeRepairs(rechecked).map((repair) => repair.id));
        if (selected.includes("database") && eligibleIds.has("database")) {
          const result = yield* maintenance.compact(databasePath, reportStep);
          const now = yield* Clock.monotonicTimeNanos;
          yield* Console.log(
            `Done in ${formatElapsed(now - startedAt)}: ${formatBytes(result.beforeBytes)} -> ${formatBytes(result.afterBytes)}, ${result.deletedEventCount} superseded events removed.`,
          );
        }
        if (selected.includes("legacy") && eligibleIds.has("legacy")) {
          // Only pre-0.1.0 servers use this file; removal refuses while they hold it open.
          yield* maintenance.removeLegacyDatabase(databasePath);
          yield* Console.log("\nDeleted the database from before 0.1.0.");
        }
      }),
    ),
  );
});

export const doctorCommand = Command.make("doctor", {
  ...projectLocationFlags,
  fix: Flag.Boolean("fix").pipe(
    Flag.withDescription("Apply the recommended repairs without prompting."),
    Flag.withDefault(false),
  ),
  dryRun: Flag.Boolean("dry-run").pipe(
    Flag.withDescription("Show the repairs without changing anything, even with --fix."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Inspect this T3 Code data directory and repair it. Pauses and restarts the background service as needed.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const explicitBaseDir = explicitNonBlankBaseDir(flags.baseDir);
      if (flags.fix && !flags.dryRun && Option.isNone(explicitBaseDir)) {
        return yield* explicitBaseRequiredError();
      }
      const logLevel = yield* GlobalFlag.LogLevel;
      const hasExplicitBaseDir = Option.isSome(explicitBaseDir);
      const config = yield* resolveCliLocationConfig(
        { ...flags, baseDir: explicitBaseDir },
        logLevel,
      );
      yield* runDoctor(config, {
        fix: flags.fix,
        dryRun: flags.dryRun,
        explicitBaseDir: hasExplicitBaseDir,
      }).pipe(Effect.provide(Layer.merge(DatabaseMaintenance.layer, CliService.layer(config))));
    }),
  ),
);
